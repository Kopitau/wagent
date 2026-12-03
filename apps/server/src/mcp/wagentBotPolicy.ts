import type { ThreadId } from "@t3tools/contracts";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";

/**
 * Tools dedicated exclusively to Wagent Bot threads backed by `BotToolCore`.
 * Regular coding threads and outside MCP clients never list or invoke these.
 */
export const WAGENT_BOT_ONLY_TOOLS: ReadonlySet<string> = new Set([
  "wagent_bot_library_search",
  "wagent_bot_library_read",
  "wagent_bot_intel_get_brief",
  "wagent_bot_convert_to_doc",
  "wagent_bot_send_file",
  "wagent_bot_append_daily_note",
  "wagent_bot_ask_user",
  "wagent_bot_propose_skill",
  "wagent_bot_handoff",
]);

/**
 * All Bot-only MCP tools are stripped from delegated subagents and coding workers at discovery
 * (`EnabledWhen`), call-policy (`McpToolAccess`), and service (`executeBotToolFromMcp`) layers.
 */
export const WAGENT_BOT_SUBAGENT_BLOCKED_TOOLS: ReadonlySet<string> = new Set(
  WAGENT_BOT_ONLY_TOOLS,
);

/**
 * Narrow base upstream tool allowlist for Bot threads: read-only own-Bot introspection plus
 * `tool_search`.
 */
export const WAGENT_BOT_ALLOWED_UPSTREAM_TOOLS: ReadonlySet<string> = new Set([
  "t3_thread_list",
  "t3_thread_read",
  "t3_thread_search",
  "t3_project_read",
  "t3_project_list",
  "tool_search",
]);

/**
 * M4 isolated server-browser tools unlocked ONLY when `enableBrowser === true` on a
 * `t3_provider` + `full` preset Bot's own orchestrator thread (never subagents or coding workers).
 */
export const WAGENT_BOT_BROWSER_TOOLS: ReadonlySet<string> = new Set([
  "preview_status",
  "preview_open",
  "preview_navigate",
  "preview_resize",
  "preview_set_appearance",
  "preview_snapshot",
  "preview_act",
  "preview_evaluate",
  "preview_wait_for",
  "preview_recording_start",
  "preview_recording_stop",
  "t3_preview_list",
  "t3_preview_close",
]);

/**
 * M4 cross-project worktree coding tools unlocked ONLY when `allowedProjectIds.length > 0`
 * on a `t3_provider` + `full` preset Bot's own orchestrator thread.
 */
export const WAGENT_BOT_CODING_TOOLS: ReadonlySet<string> = new Set([
  "t3_thread_launch",
  "t3_thread_wait",
  "t3_thread_send",
  "t3_thread_interrupt",
  "t3_worktree_list",
  "orchestrator_capabilities",
]);

/**
 * Narrow read-only upstream tools permitted inside a delegated cross-project coding worker
 * (`linkOrigin = wagent-bot:<botId>` running inside an authorized user coding project).
 * Delegated coding workers NEVER receive any `wagent_bot_*` tool, `preview_*`, or thread spawning.
 */
export const WAGENT_BOT_CODING_WORKER_ALLOWED_TOOLS: ReadonlySet<string> = new Set([
  "t3_project_read",
  "t3_thread_read",
  "t3_worktree_list",
  "t3_worktree_status",
  "tool_search",
]);

export interface WagentBotM4Policy {
  readonly enableBrowser: boolean;
  readonly allowedProjectIds: ReadonlyArray<string>;
}

export interface WagentBotCodingThreadLaunchEvent {
  readonly botId: string;
  readonly callerThreadId?: ThreadId | undefined;
  readonly threadId: ThreadId;
  readonly projectId: string;
  readonly title: string;
  readonly branch: string | null;
  readonly worktreePath: string | null;
  readonly resumeUrl: string;
}

export function isWagentBotOnlyTool(name: string): boolean {
  return WAGENT_BOT_ONLY_TOOLS.has(name);
}

export function isToolAllowedForWagentBot(
  name: string,
  options: {
    readonly isSubagent: boolean;
    readonly isDelegatedCodingThread?: boolean | undefined;
    readonly enableBrowser?: boolean | undefined;
    readonly hasAllowedProjects?: boolean | undefined;
  },
): boolean {
  if (options.isDelegatedCodingThread === true) {
    return WAGENT_BOT_CODING_WORKER_ALLOWED_TOOLS.has(name);
  }
  if (WAGENT_BOT_ONLY_TOOLS.has(name)) {
    return !options.isSubagent;
  }
  if (WAGENT_BOT_ALLOWED_UPSTREAM_TOOLS.has(name)) {
    return true;
  }
  if (!options.isSubagent && options.enableBrowser === true && WAGENT_BOT_BROWSER_TOOLS.has(name)) {
    return true;
  }
  if (
    !options.isSubagent &&
    options.hasAllowedProjects === true &&
    WAGENT_BOT_CODING_TOOLS.has(name)
  ) {
    return true;
  }
  return false;
}

export interface WagentBotThreadBinding {
  readonly botId: string;
  readonly sessionKey: string;
  readonly runId: string;
  readonly trust: "owner" | "paired" | "group" | "subrun";
  readonly managedProjectId: string;
}

/**
 * Server-authoritative thread-to-Bot lookup and live M4 capability policy registered by
 * `WagentService` / `T3ProviderExecutor` and queried by `McpHttpServer`, `McpToolAccess`,
 * and cross-project/browser MCP handlers.
 */
export class WagentBotThreadBindings extends Context.Service<
  WagentBotThreadBindings,
  {
    readonly resolveThreadBinding: (
      threadId: ThreadId,
    ) => Effect.Effect<WagentBotThreadBinding | undefined>;
    readonly resolveBotPolicy?: (botId: string) => Effect.Effect<WagentBotM4Policy | undefined>;
    readonly recordCodingThreadLaunch?: (
      event: WagentBotCodingThreadLaunchEvent,
    ) => Effect.Effect<void>;
  }
>()("t3/mcp/wagentBotPolicy/WagentBotThreadBindings") {}
