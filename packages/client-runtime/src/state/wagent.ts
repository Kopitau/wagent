import {
  type EnvironmentId,
  WS_METHODS,
  type WagentBotEvent,
  type WagentBotSessionSnapshot,
  type WagentBotsSnapshot,
  type WagentEvent,
  type WagentStatusResult,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { Atom, type AtomRegistry } from "effect/reactivity";
import * as Stream from "effect/Stream";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import { request } from "../rpc/client.ts";
import { createCommandPermissions } from "./commandPermissions.ts";
import {
  createEnvironmentRpcCommand,
  createEnvironmentRpcQueryAtomFamily,
  createEnvironmentRpcSubscriptionAtomFamily,
} from "./runtime.ts";

const WAGENT_QUERY_IDLE_TTL_MS = 15_000;

export function detectWagentSeqGap(
  previousSeq: number | undefined,
  nextSeq: number | undefined,
): boolean {
  return previousSeq !== undefined && nextSeq !== undefined && nextSeq > previousSeq + 1;
}

function resolveIncomingSeq(event: WagentEvent): number | undefined {
  if (event.seq !== undefined) return event.seq;
  if (event.type === "snapshot" || event.type === "status_changed") {
    return event.status.seq;
  }
  return undefined;
}

export function applyWagentEvent(
  current: WagentStatusResult | null,
  event: WagentEvent,
  options?: { readonly authoritative?: boolean | undefined },
): WagentStatusResult | null {
  const incomingSeq = resolveIncomingSeq(event);
  if (current !== null && current.seq !== undefined && incomingSeq !== undefined) {
    const isAuthoritativeFullStatus =
      options?.authoritative === true &&
      (event.type === "snapshot" || event.type === "status_changed");
    const isStale = isAuthoritativeFullStatus
      ? incomingSeq < current.seq
      : incomingSeq <= current.seq;
    if (isStale) {
      // Drop stale snapshots/events arriving out of order behind a newer sequence number.
      return current;
    }
  }
  const nextSeq = incomingSeq ?? current?.seq;
  const withSeq = (status: WagentStatusResult): WagentStatusResult =>
    nextSeq !== undefined ? { ...status, seq: nextSeq } : status;

  switch (event.type) {
    case "snapshot":
    case "status_changed":
      return withSeq(event.status);
    case "run_started":
      if (!current) return current;
      return withSeq({
        ...current,
        running: true,
        activeRun: event.run,
        queuedRuns: current.queuedRuns.filter((run) => run.id !== event.run.id),
      });
    case "run_step":
      if (!current || !current.activeRun || current.activeRun.id !== event.runId) return current;
      return withSeq({
        ...current,
        activeRun: {
          ...current.activeRun,
          updatedAt: event.step.timestamp,
          steps: [...current.activeRun.steps.slice(-79), event.step],
        },
      });
    case "run_finished":
      if (!current) return current;
      return withSeq({
        ...current,
        running: false,
        activeRun: current.activeRun?.id === event.run.id ? null : current.activeRun,
        queuedRuns: current.queuedRuns.filter((run) => run.id !== event.run.id),
        recentRuns: [event.run, ...current.recentRuns.filter((r) => r.id !== event.run.id)].slice(
          0,
          50,
        ),
      });
    case "approval_requested":
      if (!current) return current;
      return withSeq({
        ...current,
        pendingApprovals: [
          ...current.pendingApprovals.filter((item) => item.id !== event.approval.id),
          event.approval,
        ],
        activeRun:
          current.activeRun && current.activeRun.id === event.approval.runId
            ? { ...current.activeRun, status: "awaiting_approval" }
            : current.activeRun,
      });
    case "approval_resolved":
      if (!current) return current;
      return withSeq({
        ...current,
        pendingApprovals: current.pendingApprovals.filter((item) => item.id !== event.approval.id),
        activeRun:
          current.activeRun &&
          current.activeRun.id === event.approval.runId &&
          current.activeRun.status === "awaiting_approval"
            ? { ...current.activeRun, status: "running" }
            : current.activeRun,
      });
    case "session_reset":
      if (!current) return current;
      return withSeq({
        ...current,
        sessionId: event.sessionId,
      });
  }
}

/**
 * Folds live Wagent events with monotonic sequence checks and automatic authoritative snapshot
 * recovery whenever a delta event detects a sequence gap (e.g. after PubSub.sliding overflow).
 */
export function foldWagentEventStream<E, EFetch, R>(
  stream: Stream.Stream<WagentEvent, E, R>,
  fetchAuthoritativeStatus: () => Effect.Effect<WagentStatusResult, EFetch, R>,
): Stream.Stream<WagentStatusResult, E, R> {
  interface FoldState {
    readonly status: WagentStatusResult | null;
    readonly needsResync: boolean;
  }

  return stream.pipe(
    Stream.mapAccumEffect(
      (): FoldState => ({ status: null, needsResync: false }),
      (state, event) =>
        Effect.gen(function* () {
          const current = state.status;
          const incomingSeq = resolveIncomingSeq(event);
          const isFullStatusEvent = event.type === "snapshot" || event.type === "status_changed";

          if (current !== null && current.seq !== undefined && incomingSeq !== undefined) {
            const allowSameSeqHeal = state.needsResync && isFullStatusEvent;
            const isStale = allowSameSeqHeal
              ? incomingSeq < current.seq
              : incomingSeq <= current.seq;
            if (isStale) {
              return [state, [] as ReadonlyArray<WagentStatusResult>] as const;
            }
          }

          if (isFullStatusEvent) {
            const next = applyWagentEvent(
              current,
              event,
              state.needsResync ? { authoritative: true } : undefined,
            );
            return [
              { status: next, needsResync: false },
              next !== null ? ([next] as const) : ([] as const),
            ] as const;
          }

          const needsRecovery =
            state.needsResync || current === null || detectWagentSeqGap(current.seq, incomingSeq);

          if (needsRecovery) {
            const recoveredOpt = yield* fetchAuthoritativeStatus().pipe(Effect.option);
            if (Option.isSome(recoveredOpt)) {
              const recoveredSnapshot: WagentEvent = {
                type: "snapshot",
                ...(recoveredOpt.value.seq !== undefined ? { seq: recoveredOpt.value.seq } : {}),
                status: recoveredOpt.value,
              };
              const afterSnapshot = applyWagentEvent(current, recoveredSnapshot, {
                authoritative: true,
              });
              const snapshotSeq = afterSnapshot?.seq;
              let finalState = afterSnapshot;
              let stillDirty = false;
              if (
                afterSnapshot !== null &&
                snapshotSeq !== undefined &&
                incomingSeq !== undefined
              ) {
                if (incomingSeq === snapshotSeq + 1) {
                  finalState = applyWagentEvent(afterSnapshot, event);
                } else if (incomingSeq > snapshotSeq + 1) {
                  stillDirty = true;
                }
              }
              return [
                { status: finalState, needsResync: stillDirty },
                finalState !== null ? ([finalState] as const) : ([] as const),
              ] as const;
            }

            // Recovery RPC failed: retain dirty flag so subsequent events keep retrying resync.
            const fallback = applyWagentEvent(current, event);
            return [
              { status: fallback, needsResync: true },
              fallback !== null ? ([fallback] as const) : ([] as const),
            ] as const;
          }

          const next = applyWagentEvent(current, event);
          return [
            { status: next, needsResync: false },
            next !== null ? ([next] as const) : ([] as const),
          ] as const;
        }),
    ),
  );
}

function upsertBotSession(
  sessions: ReadonlyArray<WagentBotSessionSnapshot>,
  botId: string,
  sessionKey: string,
  updater: (existing: WagentBotSessionSnapshot) => WagentBotSessionSnapshot,
): Array<WagentBotSessionSnapshot> {
  let found = false;
  const next = sessions.map((session) => {
    if (session.botId === botId && session.sessionKey === sessionKey) {
      found = true;
      return updater(session);
    }
    return session;
  });
  return found ? next : [...sessions];
}

export function applyWagentBotEvent(
  current: WagentBotsSnapshot | null,
  event: WagentBotEvent,
  options?: { readonly authoritative?: boolean | undefined },
): WagentBotsSnapshot | null {
  if (current !== null) {
    const isAuthoritativeFull =
      options?.authoritative === true &&
      (event.type === "snapshot" || event.type === "bots_changed");
    const isStale = isAuthoritativeFull ? event.seq < current.seq : event.seq <= current.seq;
    if (isStale) {
      return current;
    }
  }

  switch (event.type) {
    case "snapshot":
    case "bots_changed":
      return { ...event.snapshot, seq: event.seq };
    case "run_started":
      if (!current) return current;
      return {
        ...current,
        seq: event.seq,
        sessions: upsertBotSession(current.sessions, event.botId, event.sessionKey, (s) => ({
          ...s,
          running: true,
          activeRun: event.run,
          queuedRuns: s.queuedRuns.filter((r) => r.id !== event.run.id),
          updatedAt: event.run.updatedAt,
        })),
      };
    case "run_step":
      if (!current) return current;
      return {
        ...current,
        seq: event.seq,
        sessions: upsertBotSession(current.sessions, event.botId, event.sessionKey, (s) =>
          s.activeRun && s.activeRun.id === event.runId
            ? {
                ...s,
                activeRun: {
                  ...s.activeRun,
                  updatedAt: event.step.timestamp,
                  steps: [...s.activeRun.steps.slice(-79), event.step],
                },
                updatedAt: event.step.timestamp,
              }
            : s,
        ),
      };
    case "run_finished":
      if (!current) return current;
      return {
        ...current,
        seq: event.seq,
        sessions: upsertBotSession(current.sessions, event.botId, event.sessionKey, (s) => ({
          ...s,
          running: s.activeRun?.id === event.run.id ? false : s.running,
          activeRun: s.activeRun?.id === event.run.id ? null : s.activeRun,
          queuedRuns: s.queuedRuns.filter((r) => r.id !== event.run.id),
          recentRuns: [event.run, ...s.recentRuns.filter((r) => r.id !== event.run.id)].slice(
            0,
            50,
          ),
          updatedAt: event.run.updatedAt,
        })),
      };
    case "session_reset":
      if (!current) return current;
      return {
        ...current,
        seq: event.seq,
        sessions: upsertBotSession(current.sessions, event.botId, event.sessionKey, (s) => ({
          ...s,
          sessionId: event.sessionId,
        })),
      };
    case "interaction_requested":
      if (!current) return current;
      return {
        ...current,
        seq: event.seq,
        pendingInteractions: [
          ...current.pendingInteractions.filter((i) => i.id !== event.interaction.id),
          event.interaction,
        ],
        sessions: upsertBotSession(current.sessions, event.botId, event.sessionKey, (s) => ({
          ...s,
          pendingInteractions: [
            ...s.pendingInteractions.filter((i) => i.id !== event.interaction.id),
            event.interaction,
          ],
        })),
      };
    case "interaction_resolved":
      if (!current) return current;
      return {
        ...current,
        seq: event.seq,
        pendingInteractions: current.pendingInteractions.filter(
          (i) => i.id !== event.interaction.id,
        ),
        sessions: upsertBotSession(current.sessions, event.botId, event.sessionKey, (s) => ({
          ...s,
          pendingInteractions: s.pendingInteractions.filter((i) => i.id !== event.interaction.id),
        })),
      };
    case "approval_requested":
      if (!current) return current;
      return {
        ...current,
        seq: event.seq,
        pendingApprovals: [
          ...current.pendingApprovals.filter((a) => a.id !== event.approval.id),
          event.approval,
        ],
      };
    case "approval_resolved":
      if (!current) return current;
      return {
        ...current,
        seq: event.seq,
        pendingApprovals: current.pendingApprovals.filter((a) => a.id !== event.approval.id),
      };
  }
}

export function foldWagentBotEventStream<E, EFetch, R>(
  stream: Stream.Stream<WagentBotEvent, E, R>,
  fetchAuthoritativeSnapshot: () => Effect.Effect<WagentBotsSnapshot, EFetch, R>,
): Stream.Stream<WagentBotsSnapshot, E, R> {
  interface FoldState {
    readonly snapshot: WagentBotsSnapshot | null;
    readonly needsResync: boolean;
  }

  return stream.pipe(
    Stream.mapAccumEffect(
      (): FoldState => ({ snapshot: null, needsResync: false }),
      (state, event) =>
        Effect.gen(function* () {
          const current = state.snapshot;
          const isFull = event.type === "snapshot" || event.type === "bots_changed";

          if (current !== null) {
            const allowSameSeqHeal = state.needsResync && isFull;
            const isStale = allowSameSeqHeal ? event.seq < current.seq : event.seq <= current.seq;
            if (isStale) {
              return [state, [] as ReadonlyArray<WagentBotsSnapshot>] as const;
            }
          }

          if (isFull) {
            const next = applyWagentBotEvent(
              current,
              event,
              state.needsResync ? { authoritative: true } : undefined,
            );
            return [
              { snapshot: next, needsResync: false },
              next !== null ? ([next] as const) : ([] as const),
            ] as const;
          }

          const needsRecovery =
            state.needsResync || current === null || detectWagentSeqGap(current.seq, event.seq);
          if (needsRecovery) {
            const recoveredOpt = yield* fetchAuthoritativeSnapshot().pipe(Effect.option);
            if (Option.isSome(recoveredOpt)) {
              const recoveredEvent: WagentBotEvent = {
                type: "snapshot",
                seq: recoveredOpt.value.seq,
                snapshot: recoveredOpt.value,
              };
              const afterSnap = applyWagentBotEvent(current, recoveredEvent, {
                authoritative: true,
              });
              let finalState = afterSnap;
              let stillDirty = false;
              if (afterSnap !== null) {
                if (event.seq === afterSnap.seq + 1) {
                  finalState = applyWagentBotEvent(afterSnap, event);
                } else if (event.seq > afterSnap.seq + 1) {
                  stillDirty = true;
                }
              }
              return [
                { snapshot: finalState, needsResync: stillDirty },
                finalState !== null ? ([finalState] as const) : ([] as const),
              ] as const;
            }
            const fallback = applyWagentBotEvent(current, event);
            return [
              { snapshot: fallback, needsResync: true },
              fallback !== null ? ([fallback] as const) : ([] as const),
            ] as const;
          }

          const next = applyWagentBotEvent(current, event);
          return [
            { snapshot: next, needsResync: false },
            next !== null ? ([next] as const) : ([] as const),
          ] as const;
        }),
    ),
  );
}

export function createWagentEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
  options?: {
    readonly onExportImported?: (
      registry: AtomRegistry.AtomRegistry,
      environmentId: EnvironmentId,
    ) => void;
  },
) {
  const revisionAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make(0).pipe(Atom.withLabel(`environment-data:wagent:revision:${environmentId}`)),
  );

  const bumpRevision = (registry: AtomRegistry.AtomRegistry, environmentId: EnvironmentId) => {
    registry.update(revisionAtom(environmentId), (current) => current + 1);
  };

  const readPermissions = createCommandPermissions(runtime, WS_METHODS.subscribeWagentEvents);

  return {
    revisionAtom,
    invalidate: bumpRevision,
    readPermissionAtom: readPermissions.permissionAtom,
    status: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:wagent:status",
      tag: WS_METHODS.wagentStatus,
      staleTimeMs: 0,
      idleTtlMs: WAGENT_QUERY_IDLE_TTL_MS,
      refreshTrigger: ({ environmentId }) => revisionAtom(environmentId),
    }),
    liveStatus: createEnvironmentRpcSubscriptionAtomFamily(runtime, {
      label: "environment-data:wagent:events",
      tag: WS_METHODS.subscribeWagentEvents,
      idleTtlMs: WAGENT_QUERY_IDLE_TTL_MS,
      transform: (stream) =>
        foldWagentEventStream(stream, () => request(WS_METHODS.wagentStatus, undefined)),
    }),
    refreshStatus: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:wagent:refresh-status",
      tag: WS_METHODS.wagentStatus,
      onSuccess: ({ environmentId }, registry) =>
        Effect.sync(() => {
          bumpRevision(registry, environmentId);
        }),
    }),
    send: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:wagent:send",
      tag: WS_METHODS.wagentSend,
      onSuccess: ({ environmentId }, registry) =>
        Effect.sync(() => {
          bumpRevision(registry, environmentId);
        }),
    }),
    abort: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:wagent:abort",
      tag: WS_METHODS.wagentAbort,
      onSuccess: ({ environmentId }, registry) =>
        Effect.sync(() => {
          bumpRevision(registry, environmentId);
        }),
    }),
    newSession: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:wagent:new-session",
      tag: WS_METHODS.wagentNewSession,
      onSuccess: ({ environmentId }, registry) =>
        Effect.sync(() => {
          bumpRevision(registry, environmentId);
        }),
    }),
    decideApproval: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:wagent:decide-approval",
      tag: WS_METHODS.wagentDecideApproval,
      onSuccess: ({ environmentId }, registry) =>
        Effect.sync(() => {
          bumpRevision(registry, environmentId);
        }),
    }),
    importExportToLibrary: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:wagent:import-export-to-library",
      tag: WS_METHODS.wagentImportExportToLibrary,
      onSuccess: ({ environmentId }, registry) =>
        Effect.sync(() => {
          bumpRevision(registry, environmentId);
          options?.onExportImported?.(registry, environmentId);
        }),
    }),
    convertToDoc: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:wagent:convert-to-doc",
      tag: WS_METHODS.wagentConvertToDoc,
      onSuccess: ({ environmentId }, registry) =>
        Effect.sync(() => {
          bumpRevision(registry, environmentId);
        }),
    }),
    updateConfig: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:wagent:update-config",
      tag: WS_METHODS.wagentUpdateConfig,
      onSuccess: ({ environmentId }, registry) =>
        Effect.sync(() => {
          bumpRevision(registry, environmentId);
        }),
    }),
    botsQuery: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:wagent:bots-query",
      tag: WS_METHODS.wagentBotsQuery,
      staleTimeMs: 0,
      idleTtlMs: WAGENT_QUERY_IDLE_TTL_MS,
      refreshTrigger: ({ environmentId }) => revisionAtom(environmentId),
    }),
    liveBots: createEnvironmentRpcSubscriptionAtomFamily(runtime, {
      label: "environment-data:wagent:bot-events",
      tag: WS_METHODS.subscribeWagentBotEvents,
      idleTtlMs: WAGENT_QUERY_IDLE_TTL_MS,
      transform: (stream) =>
        foldWagentBotEventStream(stream, () =>
          request(WS_METHODS.wagentBotsQuery, { action: "getBotsSnapshot" }).pipe(
            Effect.map((res) => {
              if (res.action !== "getBotsSnapshot") {
                throw new Error("Unexpected botsQuery action for snapshot recovery.");
              }
              return res.snapshot;
            }),
          ),
        ),
    }),
    botsMutate: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:wagent:bots-mutate",
      tag: WS_METHODS.wagentBotsMutate,
      onSuccess: ({ environmentId }, registry) =>
        Effect.sync(() => {
          bumpRevision(registry, environmentId);
        }),
    }),
    answerInteraction: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:wagent:answer-interaction",
      tag: WS_METHODS.wagentAnswerInteraction,
      onSuccess: ({ environmentId }, registry) =>
        Effect.sync(() => {
          bumpRevision(registry, environmentId);
        }),
    }),
  };
}
