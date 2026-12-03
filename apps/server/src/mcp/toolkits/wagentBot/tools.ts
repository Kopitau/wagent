import {
  IntelCategory,
  OrchestratorMcpFailure,
  TrimmedNonEmptyString,
  WagentSafeEntityId,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { McpSchema, Tool, Toolkit } from "effect/ai";

import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as WagentService from "../../../wagent/WagentService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

const shared = {
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: [
    WagentService.WagentService,
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
  ],
};

const BotToolTextResult = Schema.Struct({
  result: Schema.String,
});

// Parameter schemas intentionally omit botId/sessionKey/trust/runId (v7 §0.2 hard rule).
const WagentBotLibrarySearchTool = Tool.make("wagent_bot_library_search", {
  ...shared,
  description:
    "Search the local Research Library for saved papers, web articles, and notes (output wrapped as untrusted content).",
  parameters: Schema.Struct({
    query: TrimmedNonEmptyString.check(Schema.isMaxLength(400)),
    limit: Schema.optional(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 20 }))),
  }),
  success: BotToolTextResult,
})
  .annotate(Tool.Title, "Search Research Library (Wagent Bot)")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.visibleOnlyToWagentBots);

const WagentBotLibraryReadTool = Tool.make("wagent_bot_library_read", {
  ...shared,
  description:
    "Read bounded text content (<= 16 KiB UTF-8) from a Research Library entry by ID (output wrapped as untrusted content).",
  parameters: Schema.Struct({
    id: TrimmedNonEmptyString.check(Schema.isMaxLength(128)),
    maxChars: Schema.optional(
      Schema.Int.check(Schema.isBetween({ minimum: 256, maximum: 16_000 })),
    ),
  }),
  success: BotToolTextResult,
})
  .annotate(Tool.Title, "Read Research Library entry (Wagent Bot)")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.visibleOnlyToWagentBots);

const WagentBotIntelGetBriefTool = Tool.make("wagent_bot_intel_get_brief", {
  ...shared,
  description:
    "Read the latest stored Timely Intel brief digest (pure read-only, bounded output wrapped as untrusted content).",
  parameters: Schema.Struct({
    category: Schema.optional(IntelCategory),
    maxItems: Schema.optional(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 20 }))),
  }),
  success: BotToolTextResult,
})
  .annotate(Tool.Title, "Read Timely Intel brief (Wagent Bot)")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.visibleOnlyToWagentBots);

const WagentBotConvertToDocTool = Tool.make("wagent_bot_convert_to_doc", {
  ...shared,
  description:
    "Convert a public webpage/article URL or allowed local file into Markdown (and optional PDF) inside Wagent exports.",
  parameters: Schema.Struct({
    source: TrimmedNonEmptyString.check(Schema.isMaxLength(2_048)),
    pdf: Schema.optional(Schema.Boolean),
  }),
  success: BotToolTextResult,
})
  .annotate(Tool.Title, "Convert source to doc (Wagent Bot)")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.visibleOnlyToWagentBots);

const WagentBotSendFileTool = Tool.make("wagent_bot_send_file", {
  ...shared,
  description:
    "Send a file inside allowed Wagent exports/inbox directories back to the active requester.",
  parameters: Schema.Struct({
    path: TrimmedNonEmptyString.check(Schema.isMaxLength(1_024)),
    caption: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(500))),
  }),
  success: BotToolTextResult,
})
  .annotate(Tool.Title, "Send file to requester (Wagent Bot)")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.visibleOnlyToWagentBotNonSubagent);

const WagentBotAppendDailyNoteTool = Tool.make("wagent_bot_append_daily_note", {
  ...shared,
  description:
    "Append a concise working note to today's Bot daily log (never modifies MEMORY.md; Owner main only).",
  parameters: Schema.Struct({
    note: TrimmedNonEmptyString.check(Schema.isMaxLength(1_024)),
  }),
  success: BotToolTextResult,
})
  .annotate(Tool.Title, "Append daily note (Wagent Bot)")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.visibleOnlyToWagentBotNonSubagent);

const WagentBotAskUserTool = Tool.make("wagent_bot_ask_user", {
  ...shared,
  description:
    "Ask the user a clarifying question (with optional 1..6 short choice buttons) and wait for their reply.",
  parameters: Schema.Struct({
    question: TrimmedNonEmptyString.check(Schema.isMaxLength(1_000)),
    options: Schema.optional(
      Schema.Array(TrimmedNonEmptyString.check(Schema.isMaxLength(64))).check(
        Schema.isMaxLength(6),
      ),
    ),
  }),
  success: BotToolTextResult,
})
  .annotate(Tool.Title, "Ask user a question (Wagent Bot)")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.visibleOnlyToWagentBotNonSubagent);

const WagentBotProposeSkillTool = Tool.make("wagent_bot_propose_skill", {
  ...shared,
  description:
    "Submit a draft reusable skill proposal for Owner review. Drafts NEVER take effect until the Owner explicitly approves them in the desktop UI.",
  parameters: Schema.Struct({
    skillId: WagentSafeEntityId,
    name: TrimmedNonEmptyString.check(Schema.isMaxLength(80)),
    description: TrimmedNonEmptyString.check(Schema.isMaxLength(240)),
    triggerHint: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(240))),
    content: TrimmedNonEmptyString.check(Schema.isMaxLength(16_384)),
    rationale: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(500))),
  }),
  success: BotToolTextResult,
})
  .annotate(Tool.Title, "Propose draft Bot skill (Wagent Bot)")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.visibleOnlyToWagentBotNonSubagent);

const WagentBotHandoffTool = Tool.make("wagent_bot_handoff", {
  ...shared,
  description:
    "Delegate a bounded, isolated sub-task to an authorized direct_api peer Bot with stripped control-plane tools and strict capability intersection. Returned output is untrusted data.",
  parameters: Schema.Struct({
    targetBotId: WagentSafeEntityId,
    task: TrimmedNonEmptyString.check(Schema.isMaxLength(8_000)),
    context: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(8_000))),
    runTimeoutSeconds: Schema.optional(
      Schema.Int.check(Schema.isBetween({ minimum: 5, maximum: 300 })),
    ),
  }),
  success: BotToolTextResult,
})
  .annotate(Tool.Title, "Hand off task to peer Bot (Wagent Bot)")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.visibleOnlyToWagentBotNonSubagent);

export const WagentBotToolkit = Toolkit.make(
  WagentBotLibrarySearchTool,
  WagentBotLibraryReadTool,
  WagentBotIntelGetBriefTool,
  WagentBotConvertToDocTool,
  WagentBotSendFileTool,
  WagentBotAppendDailyNoteTool,
  WagentBotAskUserTool,
  WagentBotProposeSkillTool,
  WagentBotHandoffTool,
);
