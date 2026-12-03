import {
  isWagentBotLinkOrigin,
  isWagentBotProjectId,
  wagentBotIdFromLinkOrigin,
  wagentBotIdFromProjectId,
  type OrchestrationV2LinkOrigin,
  type ProjectId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import * as Semaphore from "effect/Semaphore";

export interface WagentBotInternalAccessScope {
  readonly botId: string;
  readonly allowedProjectIds?: ReadonlyArray<string> | undefined;
  readonly isDelegatedCodingThread?: boolean | undefined;
  readonly callerThreadId?: string | undefined;
  /** Re-evaluated inside `withWagentBotThreadCreateLock` immediately before committing writes. */
  readonly resolveLiveAllowedProjectIds?: (() => Effect.Effect<ReadonlyArray<string>>) | undefined;
}

export interface WagentBotThreadBoundaryInfo {
  readonly id?: string | undefined;
  readonly projectId: ProjectId;
  readonly linkOrigin?: Pick<OrchestrationV2LinkOrigin, "sessionId"> | undefined;
  readonly deletedAt: string | null;
}

/** Hard ceiling on non-archived, non-deleted threads per Wagent Bot (including subagents). */
export const WAGENT_BOT_MAX_ACTIVE_THREADS = 32;

const wagentBotThreadCreateLocks = new Map<string, Semaphore.Semaphore>();

/**
 * Shared per-Bot creation/unarchive lock used across BOTH `ThreadManagementService.dispatch`
 * and `ProviderEventIngestor` (`app_thread.created`) so the 32 active-thread cap is enforced
 * atomically across normal commands and native provider subagent creation.
 */
export function withWagentBotThreadCreateLock<A, E, R>(
  botId: string,
  effect: Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R> {
  let lock = wagentBotThreadCreateLocks.get(botId);
  if (lock === undefined) {
    lock = Semaphore.makeUnsafe(1);
    wagentBotThreadCreateLocks.set(botId, lock);
  }
  return lock.withPermits(1)(effect);
}

/**
 * Fiber-scoped marker provided ONLY by in-process Wagent Bot execution (`T3ProviderExecutor`)
 * and `McpToolAccess` when a verified `wagent-bot:` thread invokes an allowlisted MCP tool.
 * Non-Bot callers always see `undefined` and are blocked from mutating or listing Bot threads.
 */
export const WagentBotInternalAccess = Context.Reference<WagentBotInternalAccessScope | undefined>(
  "t3/orchestration-v2/WagentBotInternalAccess",
  { defaultValue: () => undefined },
);

/**
 * Internal-only fiber marker used by `ws.ts` shell-stream batching so a single `getShellSnapshot`
 * call can identify and drop hidden Bot threads without emitting spurious `thread.removed` events.
 */
export const WagentBotShellStreamInspection = Context.Reference<boolean>(
  "t3/orchestration-v2/WagentBotShellStreamInspection",
  { defaultValue: () => false },
);

export function wagentBotIdOfThreadShell(
  thread:
    | {
        readonly projectId?: string | null | undefined;
        readonly linkOrigin?: Pick<OrchestrationV2LinkOrigin, "sessionId"> | null | undefined;
      }
    | null
    | undefined,
): string | undefined {
  if (!thread) return undefined;
  return wagentBotIdFromLinkOrigin(thread.linkOrigin) ?? wagentBotIdFromProjectId(thread.projectId);
}

/**
 * Private Bot threads inside `project:wagent-bot:<botId>` (or partial payloads with unknown projectId
 * carrying a `wagent-bot:` linkOrigin) stay hidden from non-Bot UI/RPCs.
 * Cross-project coding threads launched into an authorized real user project (`!isWagentBotProjectId`)
 * remain visible to the human Owner in T3 Code so Resume links open cleanly.
 */
export function isHiddenWagentBotThread(
  thread:
    | {
        readonly projectId?: string | null | undefined;
        readonly linkOrigin?: Pick<OrchestrationV2LinkOrigin, "sessionId"> | null | undefined;
      }
    | null
    | undefined,
): boolean {
  if (!thread) return false;
  if (isWagentBotProjectId(thread.projectId)) return true;
  if (thread.projectId === undefined || thread.projectId === null) {
    return isWagentBotLinkOrigin(thread.linkOrigin);
  }
  return false;
}

export function isWagentBotDelegatedCodingThread(
  thread:
    | {
        readonly projectId?: string | null | undefined;
        readonly linkOrigin?: Pick<OrchestrationV2LinkOrigin, "sessionId"> | null | undefined;
      }
    | null
    | undefined,
): boolean {
  if (!thread) return false;
  return (
    isWagentBotLinkOrigin(thread.linkOrigin) &&
    typeof thread.projectId === "string" &&
    thread.projectId.length > 0 &&
    !isWagentBotProjectId(thread.projectId)
  );
}

export function isHiddenWagentBotProject(
  project: { readonly id: string } | null | undefined,
): boolean {
  return project !== null && project !== undefined && isWagentBotProjectId(project.id);
}

/** Bidirectional visibility check: non-Bots skip hidden Bot threads; coding workers see only themselves; Bots see own threads in own or allowed projects. */
export function canScopeAccessThreadShell(
  botAccess: WagentBotInternalAccessScope | undefined,
  thread:
    | {
        readonly id?: string | null | undefined;
        readonly projectId?: string | null | undefined;
        readonly linkOrigin?: Pick<OrchestrationV2LinkOrigin, "sessionId"> | null | undefined;
      }
    | null
    | undefined,
): boolean {
  if (botAccess === undefined) {
    return !isHiddenWagentBotThread(thread);
  }
  if (!thread) return false;
  if (botAccess.isDelegatedCodingThread === true) {
    return (
      typeof thread.id === "string" &&
      botAccess.callerThreadId !== undefined &&
      thread.id === botAccess.callerThreadId
    );
  }
  const targetBotId = wagentBotIdOfThreadShell(thread);
  if (targetBotId !== botAccess.botId) {
    return false;
  }
  if (isWagentBotProjectId(thread.projectId)) {
    return true;
  }
  return (
    typeof thread.projectId === "string" &&
    botAccess.allowedProjectIds !== undefined &&
    botAccess.allowedProjectIds.includes(thread.projectId)
  );
}
