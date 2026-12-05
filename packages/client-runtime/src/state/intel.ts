import { type EnvironmentId, WS_METHODS } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import { Atom, type AtomRegistry } from "effect/reactivity";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import { createEnvironmentRpcCommand, createEnvironmentRpcQueryAtomFamily } from "./runtime.ts";

const INTEL_QUERY_IDLE_TTL_MS = 15_000;

export function createIntelEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
) {
  const revisionAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make(0).pipe(Atom.withLabel(`environment-data:intel:revision:${environmentId}`)),
  );

  const bumpRevision = (registry: AtomRegistry.AtomRegistry, environmentId: EnvironmentId) => {
    registry.update(revisionAtom(environmentId), (current) => current + 1);
  };

  return {
    revisionAtom,
    invalidate: bumpRevision,
    bootstrap: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:intel:bootstrap",
      tag: WS_METHODS.intelGetBootstrap,
      staleTimeMs: 0,
      idleTtlMs: INTEL_QUERY_IDLE_TTL_MS,
      refreshTrigger: ({ environmentId }) => revisionAtom(environmentId),
    }),
    refresh: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:intel:refresh",
      tag: WS_METHODS.intelRefresh,
      onSuccess: ({ environmentId }, registry) =>
        Effect.sync(() => {
          bumpRevision(registry, environmentId);
        }),
    }),
    upsertPortal: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:intel:upsert-portal",
      tag: WS_METHODS.intelUpsertPortal,
      onSuccess: ({ environmentId }, registry) =>
        Effect.sync(() => {
          bumpRevision(registry, environmentId);
        }),
    }),
    togglePortal: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:intel:toggle-portal",
      tag: WS_METHODS.intelTogglePortal,
      onSuccess: ({ environmentId }, registry) =>
        Effect.sync(() => {
          bumpRevision(registry, environmentId);
        }),
    }),
    deletePortal: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:intel:delete-portal",
      tag: WS_METHODS.intelDeletePortal,
      onSuccess: ({ environmentId }, registry) =>
        Effect.sync(() => {
          bumpRevision(registry, environmentId);
        }),
    }),
    directorSend: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:intel:director-send",
      tag: WS_METHODS.intelDirectorSend,
      onSuccess: ({ environmentId }, registry) =>
        Effect.sync(() => {
          bumpRevision(registry, environmentId);
        }),
    }),
    applyPatch: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:intel:apply-patch",
      tag: WS_METHODS.intelApplyPatch,
      onSuccess: ({ environmentId }, registry) =>
        Effect.sync(() => {
          bumpRevision(registry, environmentId);
        }),
    }),
    ignoreProposal: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:intel:ignore-proposal",
      tag: WS_METHODS.intelIgnoreProposal,
      onSuccess: ({ environmentId }, registry) =>
        Effect.sync(() => {
          bumpRevision(registry, environmentId);
        }),
    }),
    rollbackProfile: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:intel:rollback-profile",
      tag: WS_METHODS.intelRollbackProfile,
      onSuccess: ({ environmentId }, registry) =>
        Effect.sync(() => {
          bumpRevision(registry, environmentId);
        }),
    }),
    updateItemState: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:intel:update-item-state",
      tag: WS_METHODS.intelUpdateItemState,
      onSuccess: ({ environmentId }, registry) =>
        Effect.sync(() => {
          bumpRevision(registry, environmentId);
        }),
    }),
    openInDeepRead: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:intel:open-in-deep-read",
      tag: WS_METHODS.intelOpenInDeepRead,
      onSuccess: ({ environmentId }, registry) =>
        Effect.sync(() => {
          bumpRevision(registry, environmentId);
        }),
    }),
    vpsSyncStatus: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:intel:vps-sync-status",
      tag: WS_METHODS.intelVpsSyncGetStatus,
      staleTimeMs: 0,
      idleTtlMs: INTEL_QUERY_IDLE_TTL_MS,
      refreshTrigger: ({ environmentId }) => revisionAtom(environmentId),
    }),
    vpsSyncUpdateConfig: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:intel:vps-sync-update-config",
      tag: WS_METHODS.intelVpsSyncUpdateConfig,
      onSuccess: ({ environmentId }, registry) =>
        Effect.sync(() => {
          bumpRevision(registry, environmentId);
        }),
    }),
    vpsSyncTest: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:intel:vps-sync-test",
      tag: WS_METHODS.intelVpsSyncTest,
    }),
    vpsSyncRunNow: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:intel:vps-sync-run-now",
      tag: WS_METHODS.intelVpsSyncRunNow,
      onSuccess: ({ environmentId }, registry) =>
        Effect.sync(() => {
          bumpRevision(registry, environmentId);
        }),
    }),
  };
}
