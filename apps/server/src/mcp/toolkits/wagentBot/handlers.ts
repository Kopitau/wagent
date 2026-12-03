import { OrchestratorMcpFailure, type WagentRpcError } from "@t3tools/contracts";
import type { BotToolName } from "@t3tools/wagent-bridge";
import * as Effect from "effect/Effect";

import * as WagentService from "../../../wagent/WagentService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { WagentBotToolkit } from "./tools.ts";

function toMcpFailure(error: WagentRpcError): OrchestratorMcpFailure {
  switch (error._tag) {
    case "WagentValidationError":
    case "WagentApprovalNotFoundError":
    case "WagentExportNotFoundError":
      return new OrchestratorMcpFailure({
        code: "invalid_request",
        message: error.message,
      });
    case "WagentUnavailableError":
      return new OrchestratorMcpFailure({
        code: "provider_unavailable",
        message: error.message,
      });
    case "WagentRuntimeError":
      return new OrchestratorMcpFailure({
        code: "orchestration_error",
        message: error.message,
      });
  }
}

const invokeBotTool = Effect.fn("invokeBotTool")(function* (
  toolName: BotToolName,
  args: Readonly<Record<string, unknown>>,
) {
  const scope = yield* McpInvocationContext.McpInvocationContext;
  if (scope.thread === undefined || scope.wagentBotId === undefined) {
    return yield* new OrchestratorMcpFailure({
      code: "capability_denied",
      message: `Tool 'wagent_bot_${toolName}' requires an active Wagent Bot thread.`,
    });
  }
  const wagent = yield* WagentService.WagentService;
  const result = yield* wagent
    .executeBotToolFromMcp({
      threadId: scope.thread.threadId,
      wagentBotId: scope.wagentBotId,
      isSubagent: scope.thread.subagent === true,
      toolName,
      args,
    })
    .pipe(Effect.mapError(toMcpFailure));
  return { result };
});

export const layer = McpToolAccess.toLayer(WagentBotToolkit, {
  wagent_bot_library_search: McpToolAccess.readsAsCaller((input) =>
    invokeBotTool("library_search", {
      query: input.query,
      ...(input.limit === undefined ? {} : { limit: input.limit }),
    }),
  ),
  wagent_bot_library_read: McpToolAccess.readsAsCaller((input) =>
    invokeBotTool("library_read", {
      id: input.id,
      ...(input.maxChars === undefined ? {} : { maxChars: input.maxChars }),
    }),
  ),
  wagent_bot_intel_get_brief: McpToolAccess.readsAsCaller((input) =>
    invokeBotTool("intel_get_brief", {
      ...(input.category === undefined ? {} : { category: input.category }),
      ...(input.maxItems === undefined ? {} : { maxItems: input.maxItems }),
    }),
  ),
  wagent_bot_convert_to_doc: McpToolAccess.actsAsCaller((input) =>
    invokeBotTool("convert_to_doc", {
      source: input.source,
      ...(input.pdf === undefined ? {} : { pdf: input.pdf }),
    }),
  ),
  wagent_bot_send_file: McpToolAccess.actsAsCaller((input) =>
    invokeBotTool("send_file", {
      path: input.path,
      ...(input.caption === undefined ? {} : { caption: input.caption }),
    }),
  ),
  wagent_bot_append_daily_note: McpToolAccess.actsAsCaller((input) =>
    invokeBotTool("append_daily_note", {
      note: input.note,
    }),
  ),
  wagent_bot_ask_user: McpToolAccess.actsAsCaller((input) =>
    invokeBotTool("ask_user", {
      question: input.question,
      ...(input.options === undefined ? {} : { options: input.options }),
    }),
  ),
  wagent_bot_propose_skill: McpToolAccess.actsAsCaller((input) =>
    invokeBotTool("propose_skill", {
      skillId: input.skillId,
      name: input.name,
      description: input.description,
      ...(input.triggerHint === undefined ? {} : { triggerHint: input.triggerHint }),
      content: input.content,
      ...(input.rationale === undefined ? {} : { rationale: input.rationale }),
    }),
  ),
  wagent_bot_handoff: McpToolAccess.actsAsCaller((input) =>
    invokeBotTool("bot_handoff", {
      targetBotId: input.targetBotId,
      task: input.task,
      ...(input.context === undefined ? {} : { context: input.context }),
      ...(input.runTimeoutSeconds === undefined
        ? {}
        : { runTimeoutSeconds: input.runTimeoutSeconds }),
    }),
  ),
});
