import * as Schema from "effect/Schema";

import { IsoDateTime, NonNegativeInt, TrimmedNonEmptyString } from "./baseSchemas.ts";
import { LibraryEntry, LibraryEntryKind } from "./library.ts";
import { ModelSelection } from "./modelSelection.ts";
import { ScheduledTaskSchedule, ScheduledTaskUpsertSchedule } from "./scheduledTask.ts";

export const WagentThinkingLevel = Schema.Literals([
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
]);
export type WagentThinkingLevel = typeof WagentThinkingLevel.Type;

export const WagentDispatchSource = Schema.Literals(["ui", "mcp", "telegram", "feishu", "subrun"]);
export type WagentDispatchSource = typeof WagentDispatchSource.Type;

export const WagentSafeEntityId = TrimmedNonEmptyString.check(
  Schema.isPattern(/^[a-z0-9][a-z0-9-]{0,47}$/),
);
export type WagentSafeEntityId = typeof WagentSafeEntityId.Type;

export const WagentBotTrustLevel = Schema.Literals(["owner", "paired", "group", "subrun"]);
export type WagentBotTrustLevel = typeof WagentBotTrustLevel.Type;

export const WagentBotRunPriority = Schema.Literals(["recovery", "normal"]);
export type WagentBotRunPriority = typeof WagentBotRunPriority.Type;

export const WagentApprovalDecisionSource = Schema.Literals([
  "ui",
  "telegram",
  "feishu",
  "timeout",
  "cancelled",
]);
export type WagentApprovalDecisionSource = typeof WagentApprovalDecisionSource.Type;

export const WagentApprovalStatus = Schema.Literals([
  "pending",
  "approved",
  "denied",
  "timed_out",
  "cancelled",
]);
export type WagentApprovalStatus = typeof WagentApprovalStatus.Type;

export const WagentRunStatus = Schema.Literals([
  "queued",
  "running",
  "awaiting_approval",
  "completed",
  "cancelled",
  "failed",
]);
export type WagentRunStatus = typeof WagentRunStatus.Type;

export const WagentExportKind = Schema.Literals(["pdf", "markdown", "text", "other"]);
export type WagentExportKind = typeof WagentExportKind.Type;

export const WagentModelConfig = Schema.Struct({
  provider: TrimmedNonEmptyString.check(Schema.isMaxLength(120)),
  id: TrimmedNonEmptyString.check(Schema.isMaxLength(200)),
  thinking: WagentThinkingLevel,
});
export type WagentModelConfig = typeof WagentModelConfig.Type;

export const WagentBotToolPreset = Schema.Literals(["research", "full"]);
export type WagentBotToolPreset = typeof WagentBotToolPreset.Type;

export const WagentBotT3RuntimeMode = Schema.Literals([
  "approval-required",
  "auto-accept-edits",
  "full-access",
]);
export type WagentBotT3RuntimeMode = typeof WagentBotT3RuntimeMode.Type;

export const WagentBotBrainDirectApiConfig = Schema.Struct({
  kind: Schema.Literal("direct_api"),
  connectionId: TrimmedNonEmptyString.check(Schema.isMaxLength(120)),
  modelId: TrimmedNonEmptyString.check(Schema.isMaxLength(200)),
  thinking: Schema.optional(WagentThinkingLevel),
});
export type WagentBotBrainDirectApiConfig = typeof WagentBotBrainDirectApiConfig.Type;

export const WagentBotBrainT3ProviderConfig = Schema.Struct({
  kind: Schema.Literal("t3_provider"),
  modelSelection: ModelSelection,
  runtimeMode: WagentBotT3RuntimeMode,
});
export type WagentBotBrainT3ProviderConfig = typeof WagentBotBrainT3ProviderConfig.Type;

export const WagentBotBrainConfig = Schema.Union([
  WagentBotBrainDirectApiConfig,
  WagentBotBrainT3ProviderConfig,
]);
export type WagentBotBrainConfig = typeof WagentBotBrainConfig.Type;

export const WagentBotResearchExecutionPolicy = Schema.Struct({
  toolPreset: Schema.Literal("research"),
  brain: WagentBotBrainDirectApiConfig,
});
export type WagentBotResearchExecutionPolicy = typeof WagentBotResearchExecutionPolicy.Type;

export const WagentBotFullExecutionPolicy = Schema.Struct({
  toolPreset: Schema.Literal("full"),
  brain: WagentBotBrainConfig,
});
export type WagentBotFullExecutionPolicy = typeof WagentBotFullExecutionPolicy.Type;

export const WagentBotExecutionPolicy = Schema.Union([
  WagentBotResearchExecutionPolicy,
  WagentBotFullExecutionPolicy,
]);
export type WagentBotExecutionPolicy = typeof WagentBotExecutionPolicy.Type;

/**
 * Fail-closed enforcement of M0 dual-engine security invariants:
 * - `research` preset MUST use `direct_api` (constructively safe, zero bash/filesystem tools).
 * - `t3_provider` requires `full` preset, verified Owner `main` session, and M2b feature gate.
 */
export function validateBotBrainPolicy(input: {
  readonly toolPreset: WagentBotToolPreset;
  readonly brain: WagentBotBrainConfig;
  readonly isOwnerMainSession?: boolean | undefined;
  readonly t3ProviderEnabled?: boolean | undefined;
}): string | null {
  if (input.toolPreset === "research" && input.brain.kind !== "direct_api") {
    return "Research preset bots must use the 'direct_api' brain for filesystem isolation.";
  }
  if (input.brain.kind === "t3_provider") {
    if (input.toolPreset !== "full") {
      return "The 't3_provider' brain is only permitted for 'full' preset bots.";
    }
    if (input.isOwnerMainSession !== true) {
      return "The 't3_provider' brain is restricted to verified Owner main sessions.";
    }
    if (input.t3ProviderEnabled !== true) {
      return "The 't3_provider' brain is disabled until M2b is explicitly enabled.";
    }
  }
  return null;
}

export const WagentConfigView = Schema.Struct({
  workspace: Schema.String.check(Schema.isMaxLength(1024)),
  model: WagentModelConfig,
  kbUrl: Schema.String.check(Schema.isMaxLength(2048)),
  kbDir: Schema.String.check(Schema.isMaxLength(1024)),
  confirmTimeoutSec: Schema.Int.check(Schema.isBetween({ minimum: 10, maximum: 3600 })),
  telegramEnabled: Schema.Boolean,
  allowedUserIds: Schema.Array(Schema.Int),
  proxy: Schema.String.check(Schema.isMaxLength(1024)),
  agentDir: Schema.String.check(Schema.isMaxLength(1024)),
  hasTelegramBotToken: Schema.Boolean,
  hasDeepseekApiKey: Schema.Boolean,
  hasWkbToken: Schema.Boolean,
  hasProxyCredentials: Schema.optional(Schema.Boolean),
  channelsRevision: Schema.optional(NonNegativeInt),
});
export type WagentConfigView = typeof WagentConfigView.Type;

export const WagentRunStep = Schema.Struct({
  timestamp: IsoDateTime,
  kind: Schema.Literals(["tool", "text", "error", "approval"]),
  text: Schema.String,
});
export type WagentRunStep = typeof WagentRunStep.Type;

export const WagentRunRecord = Schema.Struct({
  id: TrimmedNonEmptyString.check(Schema.isMaxLength(128)),
  prompt: Schema.String,
  source: WagentDispatchSource,
  status: WagentRunStatus,
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
  completedAt: Schema.NullOr(IsoDateTime),
  output: Schema.String,
  error: Schema.NullOr(Schema.String),
  steps: Schema.Array(WagentRunStep),
});
export type WagentRunRecord = typeof WagentRunRecord.Type;

export const WagentPendingApproval = Schema.Struct({
  id: TrimmedNonEmptyString.check(Schema.isMaxLength(128)),
  runId: TrimmedNonEmptyString.check(Schema.isMaxLength(128)),
  reason: Schema.String,
  command: Schema.String,
  createdAt: IsoDateTime,
  expiresAt: IsoDateTime,
  status: WagentApprovalStatus,
  decidedBy: Schema.optional(WagentApprovalDecisionSource),
  decidedAt: Schema.optional(IsoDateTime),
});
export type WagentPendingApproval = typeof WagentPendingApproval.Type;

export const WagentExportFile = Schema.Struct({
  name: TrimmedNonEmptyString.check(Schema.isMaxLength(255)),
  relativePath: TrimmedNonEmptyString.check(Schema.isMaxLength(512)),
  bytes: NonNegativeInt,
  updatedAt: IsoDateTime,
  kind: WagentExportKind,
});
export type WagentExportFile = typeof WagentExportFile.Type;

export const WagentStatusResult = Schema.Struct({
  seq: Schema.optional(NonNegativeInt),
  running: Schema.Boolean,
  sessionId: TrimmedNonEmptyString.check(Schema.isMaxLength(128)),
  activeRun: Schema.NullOr(WagentRunRecord),
  queuedRuns: Schema.Array(WagentRunRecord),
  recentRuns: Schema.Array(WagentRunRecord),
  pendingApprovals: Schema.Array(WagentPendingApproval),
  exports: Schema.Array(WagentExportFile),
  config: WagentConfigView,
  telegramConnected: Schema.Boolean,
  agentDirReady: Schema.Boolean,
  kbDirReady: Schema.Boolean,
});
export type WagentStatusResult = typeof WagentStatusResult.Type;

export const WagentSendInput = Schema.Struct({
  prompt: TrimmedNonEmptyString.check(Schema.isMaxLength(32_000)),
  botId: Schema.optional(WagentSafeEntityId),
});
export type WagentSendInput = typeof WagentSendInput.Type;

export const WagentSendResult = Schema.Struct({
  run: WagentRunRecord,
});
export type WagentSendResult = typeof WagentSendResult.Type;

export const WagentAbortInput = Schema.Struct({
  runId: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(128))),
  botId: Schema.optional(WagentSafeEntityId),
  sessionKey: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(256))),
});
export type WagentAbortInput = typeof WagentAbortInput.Type;

export const WagentAbortResult = Schema.Struct({
  aborted: Schema.Boolean,
});
export type WagentAbortResult = typeof WagentAbortResult.Type;

export const WagentNewSessionResult = Schema.Struct({
  sessionId: TrimmedNonEmptyString.check(Schema.isMaxLength(128)),
});
export type WagentNewSessionResult = typeof WagentNewSessionResult.Type;

export const WagentDecideApprovalInput = Schema.Struct({
  approvalId: TrimmedNonEmptyString.check(Schema.isMaxLength(128)),
  allow: Schema.Boolean,
});
export type WagentDecideApprovalInput = typeof WagentDecideApprovalInput.Type;

export const WagentDecideApprovalResult = Schema.Struct({
  approval: WagentPendingApproval,
});
export type WagentDecideApprovalResult = typeof WagentDecideApprovalResult.Type;

export const WagentImportExportToLibraryInput = Schema.Struct({
  relativePath: TrimmedNonEmptyString.check(Schema.isMaxLength(512)),
  title: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(300))),
  tags: Schema.optional(
    Schema.Array(TrimmedNonEmptyString.check(Schema.isMaxLength(64))).check(Schema.isMaxLength(32)),
  ),
});
export type WagentImportExportToLibraryInput = typeof WagentImportExportToLibraryInput.Type;

export const WagentImportExportToLibraryResult = Schema.Struct({
  entry: LibraryEntry,
  exportFile: WagentExportFile,
});
export type WagentImportExportToLibraryResult = typeof WagentImportExportToLibraryResult.Type;

export const WagentConvertToDocInput = Schema.Struct({
  source: TrimmedNonEmptyString.check(Schema.isMaxLength(2048)),
  pdf: Schema.optional(Schema.Boolean),
});
export type WagentConvertToDocInput = typeof WagentConvertToDocInput.Type;

export const WagentConvertToDocResult = Schema.Struct({
  title: Schema.String,
  inferredKind: LibraryEntryKind,
  warnings: Schema.Array(Schema.String),
  savedFiles: Schema.Array(WagentExportFile),
});
export type WagentConvertToDocResult = typeof WagentConvertToDocResult.Type;

export const WagentUpdateConfigInput = Schema.Struct({
  workspace: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(1024))),
  model: Schema.optional(
    Schema.Struct({
      provider: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(120))),
      id: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(200))),
      thinking: Schema.optional(WagentThinkingLevel),
    }),
  ),
  kbUrl: Schema.optional(Schema.String.check(Schema.isMaxLength(2048))),
  kbDir: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(1024))),
  confirmTimeoutSec: Schema.optional(
    Schema.Int.check(Schema.isBetween({ minimum: 10, maximum: 3600 })),
  ),
  telegramEnabled: Schema.optional(Schema.Boolean),
  allowedUserIds: Schema.optional(Schema.Array(Schema.Int).check(Schema.isMaxLength(64))),
  proxy: Schema.optional(Schema.String.check(Schema.isMaxLength(1024))),
  agentDir: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(1024))),
  telegramBotToken: Schema.optional(Schema.NullOr(Schema.String.check(Schema.isMaxLength(512)))),
  deepseekApiKey: Schema.optional(Schema.NullOr(Schema.String.check(Schema.isMaxLength(512)))),
  wkbToken: Schema.optional(Schema.NullOr(Schema.String.check(Schema.isMaxLength(512)))),
  expectedKbUrl: Schema.optional(Schema.String.check(Schema.isMaxLength(2048))),
  expectedChannelsRevision: Schema.optional(NonNegativeInt),
});
export type WagentUpdateConfigInput = typeof WagentUpdateConfigInput.Type;

export const WagentUpdateConfigResult = Schema.Struct({
  status: WagentStatusResult,
});
export type WagentUpdateConfigResult = typeof WagentUpdateConfigResult.Type;

export const WagentChannelKind = Schema.Literals(["telegram", "feishu"]);
export type WagentChannelKind = typeof WagentChannelKind.Type;

export const WagentChannelStatus = Schema.Literals([
  "disabled",
  "stopped",
  "starting",
  "connected",
  "error",
  "standby_other_host",
]);
export type WagentChannelStatus = typeof WagentChannelStatus.Type;

export const WagentChannelDmPolicy = Schema.Literals(["pairing", "allowlist"]);
export type WagentChannelDmPolicy = typeof WagentChannelDmPolicy.Type;

export const WagentChannelGroupPolicy = Schema.Literals(["mention", "allowlist", "disabled"]);
export type WagentChannelGroupPolicy = typeof WagentChannelGroupPolicy.Type;

export const WagentChannelStreamMode = Schema.Literals(["edit", "draft", "off"]);
export type WagentChannelStreamMode = typeof WagentChannelStreamMode.Type;

export const WagentFeishuDomain = Schema.Literals(["feishu", "lark"]);
export type WagentFeishuDomain = typeof WagentFeishuDomain.Type;

export const WagentOwnerIdentity = Schema.Struct({
  channelId: WagentSafeEntityId,
  kind: WagentChannelKind,
  userId: TrimmedNonEmptyString.check(Schema.isMaxLength(128)),
  dmChatId: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(128))),
});
export type WagentOwnerIdentity = typeof WagentOwnerIdentity.Type;

export const WagentChannelRecord = Schema.Struct({
  id: WagentSafeEntityId,
  kind: WagentChannelKind,
  label: TrimmedNonEmptyString.check(Schema.isMaxLength(120)),
  enabled: Schema.Boolean,
  defaultBotId: WagentSafeEntityId,
  hostEnvironmentId: Schema.NullOr(TrimmedNonEmptyString.check(Schema.isMaxLength(128))),
  allowedUserIds: Schema.Array(TrimmedNonEmptyString.check(Schema.isMaxLength(128))),
  approverUserIds: Schema.Array(TrimmedNonEmptyString.check(Schema.isMaxLength(128))),
  proxy: Schema.String.check(Schema.isMaxLength(1024)),
  appId: Schema.optional(Schema.String.check(Schema.isMaxLength(128))),
  feishuDomain: Schema.optional(WagentFeishuDomain),
  dmPolicy: WagentChannelDmPolicy,
  groupPolicy: WagentChannelGroupPolicy,
  streamMode: WagentChannelStreamMode,
  status: WagentChannelStatus,
  lastError: Schema.NullOr(Schema.String.check(Schema.isMaxLength(500))),
  hasBotToken: Schema.Boolean,
  hasAppSecret: Schema.Boolean,
  hasProxyCredentials: Schema.Boolean,
  updatedAt: IsoDateTime,
});
export type WagentChannelRecord = typeof WagentChannelRecord.Type;

export const WagentPendingPairingRecord = Schema.Struct({
  id: TrimmedNonEmptyString.check(Schema.isMaxLength(128)),
  channelId: WagentSafeEntityId,
  kind: WagentChannelKind,
  userId: TrimmedNonEmptyString.check(Schema.isMaxLength(128)),
  username: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(128))),
  chatId: TrimmedNonEmptyString.check(Schema.isMaxLength(128)),
  createdAt: IsoDateTime,
  expiresAt: IsoDateTime,
});
export type WagentPendingPairingRecord = typeof WagentPendingPairingRecord.Type;

export const WagentBotRecord = Schema.Struct({
  id: WagentSafeEntityId,
  name: TrimmedNonEmptyString.check(Schema.isMaxLength(120)),
  description: Schema.String.check(Schema.isMaxLength(500)),
  timezone: TrimmedNonEmptyString.check(Schema.isMaxLength(100)),
  toolPreset: WagentBotToolPreset,
  brain: WagentBotBrainConfig,
  enabled: Schema.Boolean,
  allowMcpDispatch: Schema.optional(Schema.Boolean),
  allowedProjectIds: Schema.optional(
    Schema.Array(TrimmedNonEmptyString.check(Schema.isMaxLength(128))).check(
      Schema.isMaxLength(32),
    ),
  ),
  enableBrowser: Schema.optional(Schema.Boolean),
  handoffAllowedBotIds: Schema.optional(
    Schema.Array(WagentSafeEntityId).check(Schema.isMaxLength(32)),
  ),
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
});
export type WagentBotRecord = typeof WagentBotRecord.Type;

const WagentGroupRoomStatus = Schema.Literals([
  "idle",
  "running",
  "completed",
  "stopped",
  "failed",
  "budget_exhausted",
]);
export type WagentGroupRoomStatus = typeof WagentGroupRoomStatus.Type;

const WagentGroupRoomMessage = Schema.Struct({
  id: TrimmedNonEmptyString.check(Schema.isMaxLength(128)),
  runId: TrimmedNonEmptyString.check(Schema.isMaxLength(128)),
  turnIndex: NonNegativeInt,
  role: Schema.Literals(["owner", "bot", "system"]),
  botId: Schema.NullOr(WagentSafeEntityId),
  botName: TrimmedNonEmptyString.check(Schema.isMaxLength(120)),
  content: Schema.String.check(Schema.isMaxLength(16_384)),
  tokensUsed: NonNegativeInt,
  createdAt: IsoDateTime,
});
export type WagentGroupRoomMessage = typeof WagentGroupRoomMessage.Type;

const WagentGroupRoomRecord = Schema.Struct({
  id: WagentSafeEntityId,
  name: TrimmedNonEmptyString.check(Schema.isMaxLength(120)),
  topic: Schema.String.check(Schema.isMaxLength(2_000)),
  memberBotIds: Schema.Array(WagentSafeEntityId).check(
    Schema.isMinLength(2),
    Schema.isMaxLength(8),
  ),
  maxTurns: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 24 })),
  maxTotalTokens: Schema.Int.check(Schema.isBetween({ minimum: 500, maximum: 200_000 })),
  perTurnMaxTokens: Schema.Int.check(Schema.isBetween({ minimum: 256, maximum: 16_384 })),
  turnTimeoutSeconds: Schema.Int.check(Schema.isBetween({ minimum: 5, maximum: 300 })),
  status: WagentGroupRoomStatus,
  activeRunId: Schema.NullOr(TrimmedNonEmptyString.check(Schema.isMaxLength(128))),
  turnsCompleted: NonNegativeInt,
  totalTokensUsed: NonNegativeInt,
  lastError: Schema.NullOr(Schema.String.check(Schema.isMaxLength(500))),
  messages: Schema.Array(WagentGroupRoomMessage).check(Schema.isMaxLength(200)),
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
});
export type WagentGroupRoomRecord = typeof WagentGroupRoomRecord.Type;

const WagentUpsertGroupRoomPayload = Schema.Struct({
  id: WagentSafeEntityId,
  name: TrimmedNonEmptyString.check(Schema.isMaxLength(120)),
  topic: Schema.optional(Schema.String.check(Schema.isMaxLength(2_000))),
  memberBotIds: Schema.Array(WagentSafeEntityId).check(
    Schema.isMinLength(2),
    Schema.isMaxLength(8),
  ),
  maxTurns: Schema.optional(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 24 }))),
  maxTotalTokens: Schema.optional(
    Schema.Int.check(Schema.isBetween({ minimum: 500, maximum: 200_000 })),
  ),
  perTurnMaxTokens: Schema.optional(
    Schema.Int.check(Schema.isBetween({ minimum: 256, maximum: 16_384 })),
  ),
  turnTimeoutSeconds: Schema.optional(
    Schema.Int.check(Schema.isBetween({ minimum: 5, maximum: 300 })),
  ),
});

export const WagentAssignableProject = Schema.Struct({
  id: TrimmedNonEmptyString.check(Schema.isMaxLength(128)),
  title: TrimmedNonEmptyString.check(Schema.isMaxLength(200)),
  workspaceRoot: TrimmedNonEmptyString.check(Schema.isMaxLength(1024)),
});
export type WagentAssignableProject = typeof WagentAssignableProject.Type;

export const WagentCodingThreadLink = Schema.Struct({
  threadId: TrimmedNonEmptyString.check(Schema.isMaxLength(256)),
  projectId: TrimmedNonEmptyString.check(Schema.isMaxLength(128)),
  title: TrimmedNonEmptyString.check(Schema.isMaxLength(200)),
  branch: Schema.NullOr(TrimmedNonEmptyString.check(Schema.isMaxLength(256))),
  worktreePath: Schema.NullOr(TrimmedNonEmptyString.check(Schema.isMaxLength(1024))),
  resumeUrl: TrimmedNonEmptyString.check(Schema.isMaxLength(1024)),
  createdAt: IsoDateTime,
});
export type WagentCodingThreadLink = typeof WagentCodingThreadLink.Type;

export const WagentTopicBindingRecord = Schema.Struct({
  id: TrimmedNonEmptyString.check(Schema.isMaxLength(256)),
  channelId: WagentSafeEntityId,
  chatId: TrimmedNonEmptyString.check(Schema.isMaxLength(128)),
  threadId: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(128))),
  botId: WagentSafeEntityId,
  projectId: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(128))),
  label: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(120))),
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
});
export type WagentTopicBindingRecord = typeof WagentTopicBindingRecord.Type;

export const WagentUpsertTopicBindingPayload = Schema.Struct({
  channelId: WagentSafeEntityId,
  chatId: TrimmedNonEmptyString.check(Schema.isMaxLength(128)),
  threadId: Schema.optional(Schema.NullOr(TrimmedNonEmptyString.check(Schema.isMaxLength(128)))),
  botId: WagentSafeEntityId,
  projectId: Schema.optional(Schema.NullOr(TrimmedNonEmptyString.check(Schema.isMaxLength(128)))),
  label: Schema.optional(Schema.NullOr(TrimmedNonEmptyString.check(Schema.isMaxLength(120)))),
});
export type WagentUpsertTopicBindingPayload = typeof WagentUpsertTopicBindingPayload.Type;

export const WagentMemoryDocument = Schema.Struct({
  content: Schema.String.check(Schema.isMaxLength(262_144)),
  hash: Schema.String.check(Schema.isMaxLength(128)),
  bytes: NonNegativeInt,
  exists: Schema.Boolean,
  updatedAt: Schema.NullOr(IsoDateTime),
});
export type WagentMemoryDocument = typeof WagentMemoryDocument.Type;

export const WagentDailyNoteItem = Schema.Struct({
  date: TrimmedNonEmptyString.check(Schema.isPattern(/^\d{4}-\d{2}-\d{2}$/)),
  bytes: NonNegativeInt,
  archived: Schema.Boolean,
  updatedAt: IsoDateTime,
});
export type WagentDailyNoteItem = typeof WagentDailyNoteItem.Type;

export const WagentInteractionStatus = Schema.Literals([
  "pending",
  "answered",
  "timed_out",
  "cancelled",
]);
export type WagentInteractionStatus = typeof WagentInteractionStatus.Type;

export const WagentInteractionAnswerSource = Schema.Literals([
  "ui",
  "telegram",
  "feishu",
  "timeout",
  "cancelled",
]);
export type WagentInteractionAnswerSource = typeof WagentInteractionAnswerSource.Type;

export const WagentPendingInteractionOption = Schema.Struct({
  id: TrimmedNonEmptyString.check(Schema.isMaxLength(32)),
  label: TrimmedNonEmptyString.check(Schema.isMaxLength(64)),
});
export type WagentPendingInteractionOption = typeof WagentPendingInteractionOption.Type;

export const WagentPendingInteraction = Schema.Struct({
  id: TrimmedNonEmptyString.check(Schema.isMaxLength(128)),
  shortCode: TrimmedNonEmptyString.check(Schema.isPattern(/^[A-Z0-9]{4}$/)),
  botId: WagentSafeEntityId,
  sessionKey: TrimmedNonEmptyString.check(Schema.isMaxLength(256)),
  runId: TrimmedNonEmptyString.check(Schema.isMaxLength(128)),
  question: TrimmedNonEmptyString.check(Schema.isMaxLength(1_000)),
  options: Schema.Array(WagentPendingInteractionOption).check(Schema.isMaxLength(6)),
  channelId: Schema.optional(WagentSafeEntityId),
  channelKind: Schema.optional(WagentChannelKind),
  chatId: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(128))),
  createdAt: IsoDateTime,
  expiresAt: IsoDateTime,
  status: WagentInteractionStatus,
  answer: Schema.optional(Schema.String.check(Schema.isMaxLength(4_000))),
  optionId: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(32))),
  answeredBy: Schema.optional(WagentInteractionAnswerSource),
  answeredAt: Schema.optional(IsoDateTime),
});
export type WagentPendingInteraction = typeof WagentPendingInteraction.Type;

export const WagentBotRunRecord = Schema.Struct({
  id: TrimmedNonEmptyString.check(Schema.isMaxLength(128)),
  botId: WagentSafeEntityId,
  sessionKey: TrimmedNonEmptyString.check(Schema.isMaxLength(256)),
  trust: WagentBotTrustLevel,
  priority: WagentBotRunPriority,
  recoveryAttempt: NonNegativeInt,
  prompt: Schema.String,
  source: WagentDispatchSource,
  status: WagentRunStatus,
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
  completedAt: Schema.NullOr(IsoDateTime),
  output: Schema.String,
  error: Schema.NullOr(Schema.String),
  steps: Schema.Array(WagentRunStep),
});
export type WagentBotRunRecord = typeof WagentBotRunRecord.Type;

export const WagentBotSessionSnapshot = Schema.Struct({
  botId: WagentSafeEntityId,
  sessionKey: TrimmedNonEmptyString.check(Schema.isMaxLength(256)),
  sessionId: TrimmedNonEmptyString.check(Schema.isMaxLength(128)),
  trust: WagentBotTrustLevel,
  running: Schema.Boolean,
  activeRun: Schema.NullOr(WagentBotRunRecord),
  queuedRuns: Schema.Array(WagentBotRunRecord),
  recentRuns: Schema.Array(WagentBotRunRecord),
  pendingInteractions: Schema.Array(WagentPendingInteraction),
  updatedAt: IsoDateTime,
});
export type WagentBotSessionSnapshot = typeof WagentBotSessionSnapshot.Type;

export const WagentAnswerInteractionInput = Schema.Struct({
  interactionId: TrimmedNonEmptyString.check(Schema.isMaxLength(128)),
  answer: TrimmedNonEmptyString.check(Schema.isMaxLength(4_000)),
  optionId: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(32))),
});
export type WagentAnswerInteractionInput = typeof WagentAnswerInteractionInput.Type;

export const WagentAnswerInteractionResult = Schema.Struct({
  interaction: WagentPendingInteraction,
});
export type WagentAnswerInteractionResult = typeof WagentAnswerInteractionResult.Type;

const WagentCalendarDate = TrimmedNonEmptyString.check(Schema.isPattern(/^\d{4}-\d{2}-\d{2}$/));

export const WagentRoutineDeliveryMode = Schema.Literals(["none", "owner_im"]);
export type WagentRoutineDeliveryMode = typeof WagentRoutineDeliveryMode.Type;

export const WagentRoutineMissedPolicy = Schema.Literals(["skip", "coalesce_latest"]);
export type WagentRoutineMissedPolicy = typeof WagentRoutineMissedPolicy.Type;

export const WagentRoutineRunTrigger = Schema.Literals(["scheduled", "webhook", "manual"]);
export type WagentRoutineRunTrigger = typeof WagentRoutineRunTrigger.Type;

export const WagentRoutineRunStatus = Schema.Literals([
  "running",
  "completed",
  "failed",
  "cancelled",
  "skipped_missed",
  "filtered",
  "duplicate",
]);
export type WagentRoutineRunStatus = typeof WagentRoutineRunStatus.Type;

export const WagentRoutineRecord = Schema.Struct({
  id: WagentSafeEntityId,
  botId: WagentSafeEntityId,
  name: TrimmedNonEmptyString.check(Schema.isMaxLength(120)),
  prompt: TrimmedNonEmptyString.check(Schema.isMaxLength(16_000)),
  enabled: Schema.Boolean,
  timezone: TrimmedNonEmptyString.check(Schema.isMaxLength(100)),
  schedule: ScheduledTaskSchedule,
  missedPolicy: WagentRoutineMissedPolicy,
  delivery: WagentRoutineDeliveryMode,
  deliveryChannelId: Schema.optional(WagentSafeEntityId),
  hookId: Schema.NullOr(TrimmedNonEmptyString.check(Schema.isMaxLength(128))),
  webhookPathMasked: Schema.NullOr(TrimmedNonEmptyString.check(Schema.isMaxLength(256))),
  hasWebhookSecret: Schema.Boolean,
  nextRunAt: Schema.NullOr(IsoDateTime),
  lastRunAt: Schema.NullOr(IsoDateTime),
  lastRunStatus: Schema.NullOr(WagentRoutineRunStatus),
  lastError: Schema.NullOr(Schema.String.check(Schema.isMaxLength(500))),
  coalescedCount: NonNegativeInt,
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
});
export type WagentRoutineRecord = typeof WagentRoutineRecord.Type;

export const WagentRoutineRunRecord = Schema.Struct({
  id: TrimmedNonEmptyString.check(Schema.isMaxLength(128)),
  routineId: WagentSafeEntityId,
  botId: WagentSafeEntityId,
  subrunSessionKey: Schema.NullOr(TrimmedNonEmptyString.check(Schema.isMaxLength(256))),
  trigger: WagentRoutineRunTrigger,
  status: WagentRoutineRunStatus,
  coalescedCount: NonNegativeInt,
  scheduledFor: Schema.NullOr(IsoDateTime),
  startedAt: IsoDateTime,
  completedAt: Schema.NullOr(IsoDateTime),
  outputPreview: Schema.String.check(Schema.isMaxLength(4_096)),
  error: Schema.NullOr(Schema.String.check(Schema.isMaxLength(500))),
  deliveredToChannels: Schema.Array(WagentSafeEntityId),
});
export type WagentRoutineRunRecord = typeof WagentRoutineRunRecord.Type;

export const WagentUpsertRoutinePayload = Schema.Struct({
  id: WagentSafeEntityId,
  botId: WagentSafeEntityId,
  name: TrimmedNonEmptyString.check(Schema.isMaxLength(120)),
  prompt: TrimmedNonEmptyString.check(Schema.isMaxLength(16_000)),
  enabled: Schema.optional(Schema.Boolean),
  timezone: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(100))),
  schedule: ScheduledTaskUpsertSchedule,
  missedPolicy: Schema.optional(WagentRoutineMissedPolicy),
  delivery: Schema.optional(WagentRoutineDeliveryMode),
  deliveryChannelId: Schema.optional(Schema.NullOr(WagentSafeEntityId)),
});
export type WagentUpsertRoutinePayload = typeof WagentUpsertRoutinePayload.Type;

export const WagentSkillProposalStatus = Schema.Literals(["pending", "approved", "rejected"]);
export type WagentSkillProposalStatus = typeof WagentSkillProposalStatus.Type;

export const WagentBotSkillRecord = Schema.Struct({
  id: WagentSafeEntityId,
  botId: WagentSafeEntityId,
  name: TrimmedNonEmptyString.check(Schema.isMaxLength(80)),
  description: TrimmedNonEmptyString.check(Schema.isMaxLength(240)),
  triggerHint: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(240))),
  enabled: Schema.Boolean,
  content: Schema.String.check(Schema.isMaxLength(16_384)),
  contentHash: Schema.String.check(Schema.isMaxLength(128)),
  bytes: NonNegativeInt,
  sourceProposalId: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(128))),
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
});
export type WagentBotSkillRecord = typeof WagentBotSkillRecord.Type;

export const WagentBotSkillProposalRecord = Schema.Struct({
  id: TrimmedNonEmptyString.check(Schema.isMaxLength(128)),
  botId: WagentSafeEntityId,
  skillId: WagentSafeEntityId,
  name: TrimmedNonEmptyString.check(Schema.isMaxLength(80)),
  description: TrimmedNonEmptyString.check(Schema.isMaxLength(240)),
  triggerHint: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(240))),
  content: Schema.String.check(Schema.isMaxLength(16_384)),
  contentHash: Schema.String.check(Schema.isMaxLength(128)),
  bytes: NonNegativeInt,
  rationale: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(500))),
  proposedByRunId: TrimmedNonEmptyString.check(Schema.isMaxLength(128)),
  proposedFromTaintedRun: Schema.Boolean,
  status: WagentSkillProposalStatus,
  rejectionReason: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(500))),
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
  reviewedAt: Schema.optional(IsoDateTime),
});
export type WagentBotSkillProposalRecord = typeof WagentBotSkillProposalRecord.Type;

export const WagentBotsQueryInput = Schema.Union([
  Schema.Struct({
    action: Schema.Literal("listChannels"),
  }),
  Schema.Struct({
    action: Schema.Literal("listPendingPairings"),
    channelId: Schema.optional(WagentSafeEntityId),
  }),
  Schema.Struct({
    action: Schema.Literal("listBots"),
  }),
  Schema.Struct({
    action: Schema.Literal("getBotDetail"),
    botId: WagentSafeEntityId,
    includeArchivedNotes: Schema.optional(Schema.Boolean),
  }),
  Schema.Struct({
    action: Schema.Literal("getDailyNote"),
    botId: WagentSafeEntityId,
    date: WagentCalendarDate,
    archived: Schema.optional(Schema.Boolean),
  }),
  Schema.Struct({
    action: Schema.Literal("listPendingInteractions"),
    botId: Schema.optional(WagentSafeEntityId),
    sessionKey: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(256))),
  }),
  Schema.Struct({
    action: Schema.Literal("getBotsSnapshot"),
  }),
  Schema.Struct({
    action: Schema.Literal("listRoutines"),
    botId: Schema.optional(WagentSafeEntityId),
  }),
  Schema.Struct({
    action: Schema.Literal("listSkills"),
    botId: WagentSafeEntityId,
  }),
  Schema.Struct({
    action: Schema.Literal("listTopicBindings"),
    botId: Schema.optional(WagentSafeEntityId),
    channelId: Schema.optional(WagentSafeEntityId),
  }),
  Schema.Struct({
    action: Schema.Literal("listAssignableProjects"),
  }),
  Schema.Struct({
    action: Schema.Literal("listGroupRooms"),
  }),
  Schema.Struct({
    action: Schema.Literal("getGroupRoom"),
    roomId: WagentSafeEntityId,
  }),
]);
export type WagentBotsQueryInput = typeof WagentBotsQueryInput.Type;

export const WagentBotsSnapshot = Schema.Struct({
  seq: NonNegativeInt,
  botRevision: NonNegativeInt,
  t3ProviderEnabled: Schema.optional(Schema.Boolean),
  bots: Schema.Array(WagentBotRecord),
  sessions: Schema.Array(WagentBotSessionSnapshot),
  pendingInteractions: Schema.Array(WagentPendingInteraction),
  pendingApprovals: Schema.Array(WagentPendingApproval),
});
export type WagentBotsSnapshot = typeof WagentBotsSnapshot.Type;

export const WagentBotsQueryResult = Schema.Union([
  Schema.Struct({
    action: Schema.Literal("listChannels"),
    revision: NonNegativeInt,
    hostEnvironmentId: TrimmedNonEmptyString.check(Schema.isMaxLength(128)),
    ownerIdentities: Schema.Array(WagentOwnerIdentity),
    channels: Schema.Array(WagentChannelRecord),
  }),
  Schema.Struct({
    action: Schema.Literal("listPendingPairings"),
    pairings: Schema.Array(WagentPendingPairingRecord),
  }),
  Schema.Struct({
    action: Schema.Literal("listBots"),
    revision: NonNegativeInt,
    t3ProviderEnabled: Schema.optional(Schema.Boolean),
    bots: Schema.Array(WagentBotRecord),
  }),
  Schema.Struct({
    action: Schema.Literal("getBotDetail"),
    revision: NonNegativeInt,
    t3ProviderEnabled: Schema.optional(Schema.Boolean),
    bot: WagentBotRecord,
    soul: WagentMemoryDocument,
    memory: WagentMemoryDocument,
    dailyNotes: Schema.Array(WagentDailyNoteItem),
    sessions: Schema.Array(WagentBotSessionSnapshot),
    pendingInteractions: Schema.Array(WagentPendingInteraction),
    codingThreads: Schema.optional(Schema.Array(WagentCodingThreadLink)),
  }),
  Schema.Struct({
    action: Schema.Literal("getDailyNote"),
    botId: WagentSafeEntityId,
    date: WagentCalendarDate,
    archived: Schema.Boolean,
    doc: WagentMemoryDocument,
  }),
  Schema.Struct({
    action: Schema.Literal("listPendingInteractions"),
    interactions: Schema.Array(WagentPendingInteraction),
  }),
  Schema.Struct({
    action: Schema.Literal("getBotsSnapshot"),
    snapshot: WagentBotsSnapshot,
  }),
  Schema.Struct({
    action: Schema.Literal("listRoutines"),
    revision: NonNegativeInt,
    routines: Schema.Array(WagentRoutineRecord),
    recentRuns: Schema.Array(WagentRoutineRunRecord),
  }),
  Schema.Struct({
    action: Schema.Literal("listSkills"),
    botId: WagentSafeEntityId,
    revision: NonNegativeInt,
    skills: Schema.Array(WagentBotSkillRecord),
    proposals: Schema.Array(WagentBotSkillProposalRecord),
  }),
  Schema.Struct({
    action: Schema.Literal("listTopicBindings"),
    revision: NonNegativeInt,
    bindings: Schema.Array(WagentTopicBindingRecord),
  }),
  Schema.Struct({
    action: Schema.Literal("listAssignableProjects"),
    projects: Schema.Array(WagentAssignableProject),
  }),
  Schema.Struct({
    action: Schema.Literal("listGroupRooms"),
    revision: NonNegativeInt,
    rooms: Schema.Array(WagentGroupRoomRecord),
  }),
  Schema.Struct({
    action: Schema.Literal("getGroupRoom"),
    revision: NonNegativeInt,
    room: WagentGroupRoomRecord,
  }),
]);
export type WagentBotsQueryResult = typeof WagentBotsQueryResult.Type;

const WagentUpsertChannelPayload = Schema.Struct({
  id: WagentSafeEntityId,
  kind: WagentChannelKind,
  label: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(120))),
  enabled: Schema.Boolean,
  defaultBotId: Schema.optional(WagentSafeEntityId),
  hostEnvironmentId: Schema.optional(
    Schema.NullOr(TrimmedNonEmptyString.check(Schema.isMaxLength(128))),
  ),
  allowedUserIds: Schema.optional(
    Schema.Array(TrimmedNonEmptyString.check(Schema.isMaxLength(128))).check(
      Schema.isMaxLength(128),
    ),
  ),
  approverUserIds: Schema.optional(
    Schema.Array(TrimmedNonEmptyString.check(Schema.isMaxLength(128))).check(
      Schema.isMaxLength(64),
    ),
  ),
  proxy: Schema.optional(Schema.String.check(Schema.isMaxLength(1024))),
  appId: Schema.optional(Schema.String.check(Schema.isMaxLength(128))),
  feishuDomain: Schema.optional(WagentFeishuDomain),
  dmPolicy: Schema.optional(WagentChannelDmPolicy),
  groupPolicy: Schema.optional(WagentChannelGroupPolicy),
  streamMode: Schema.optional(WagentChannelStreamMode),
  botToken: Schema.optional(Schema.NullOr(Schema.String.check(Schema.isMaxLength(512)))),
  appSecret: Schema.optional(Schema.NullOr(Schema.String.check(Schema.isMaxLength(512)))),
});

const WagentUpsertBotPayload = Schema.Struct({
  id: WagentSafeEntityId,
  name: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(120))),
  description: Schema.optional(Schema.String.check(Schema.isMaxLength(500))),
  timezone: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(100))),
  toolPreset: Schema.optional(WagentBotToolPreset),
  brain: Schema.optional(WagentBotBrainConfig),
  enabled: Schema.optional(Schema.Boolean),
  allowMcpDispatch: Schema.optional(Schema.Boolean),
  allowedProjectIds: Schema.optional(
    Schema.Array(TrimmedNonEmptyString.check(Schema.isMaxLength(128))).check(
      Schema.isMaxLength(32),
    ),
  ),
  enableBrowser: Schema.optional(Schema.Boolean),
  handoffAllowedBotIds: Schema.optional(
    Schema.Array(WagentSafeEntityId).check(Schema.isMaxLength(32)),
  ),
});

export const WagentBotsMutateInput = Schema.Union([
  Schema.Struct({
    action: Schema.Literal("upsertChannel"),
    expectedRevision: NonNegativeInt,
    channel: WagentUpsertChannelPayload,
  }),
  Schema.Struct({
    action: Schema.Literal("deleteChannel"),
    expectedRevision: NonNegativeInt,
    channelId: WagentSafeEntityId,
  }),
  Schema.Struct({
    action: Schema.Literal("testChannel"),
    channelId: Schema.optional(WagentSafeEntityId),
    kind: Schema.optional(WagentChannelKind),
    botToken: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(512))),
    appId: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(128))),
    appSecret: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(512))),
    feishuDomain: Schema.optional(WagentFeishuDomain),
    proxy: Schema.optional(Schema.String.check(Schema.isMaxLength(1024))),
  }),
  Schema.Struct({
    action: Schema.Literal("resolvePairing"),
    expectedRevision: NonNegativeInt,
    channelId: WagentSafeEntityId,
    decision: Schema.Literals(["approve", "reject"]),
    code: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(32))),
    pairingId: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(128))),
  }),
  Schema.Struct({
    action: Schema.Literal("setOwnerIdentities"),
    expectedRevision: NonNegativeInt,
    ownerIdentities: Schema.Array(WagentOwnerIdentity).check(Schema.isMaxLength(64)),
  }),
  Schema.Struct({
    action: Schema.Literal("upsertBot"),
    expectedRevision: NonNegativeInt,
    bot: WagentUpsertBotPayload,
  }),
  Schema.Struct({
    action: Schema.Literal("deleteBot"),
    expectedRevision: NonNegativeInt,
    botId: WagentSafeEntityId,
  }),
  Schema.Struct({
    action: Schema.Literal("updateBotSoul"),
    botId: WagentSafeEntityId,
    content: Schema.String.check(Schema.isMaxLength(16_384)),
    expectedHash: Schema.String.check(Schema.isMaxLength(128)),
  }),
  Schema.Struct({
    action: Schema.Literal("updateBotMemory"),
    botId: WagentSafeEntityId,
    content: Schema.String.check(Schema.isMaxLength(32_768)),
    expectedHash: Schema.String.check(Schema.isMaxLength(128)),
  }),
  Schema.Struct({
    action: Schema.Literal("distillDailyNotes"),
    botId: WagentSafeEntityId,
    dates: Schema.Array(WagentCalendarDate).check(Schema.isMinLength(1), Schema.isMaxLength(7)),
    expectedMemoryHash: Schema.String.check(Schema.isMaxLength(128)),
    customSummary: Schema.optional(Schema.String.check(Schema.isMaxLength(16_384))),
  }),
  Schema.Struct({
    action: Schema.Literal("resetBotSession"),
    botId: WagentSafeEntityId,
    sessionKey: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(256))),
  }),
  Schema.Struct({
    action: Schema.Literal("upsertRoutine"),
    expectedRevision: NonNegativeInt,
    routine: WagentUpsertRoutinePayload,
  }),
  Schema.Struct({
    action: Schema.Literal("deleteRoutine"),
    expectedRevision: NonNegativeInt,
    routineId: WagentSafeEntityId,
  }),
  Schema.Struct({
    action: Schema.Literal("runRoutineNow"),
    routineId: WagentSafeEntityId,
  }),
  Schema.Struct({
    action: Schema.Literal("rotateRoutineWebhookToken"),
    expectedRevision: NonNegativeInt,
    routineId: WagentSafeEntityId,
  }),
  Schema.Struct({
    action: Schema.Literal("reviewSkillProposal"),
    botId: WagentSafeEntityId,
    proposalId: TrimmedNonEmptyString.check(Schema.isMaxLength(128)),
    decision: Schema.Literals(["approve", "reject"]),
    expectedHash: Schema.String.check(Schema.isMaxLength(128)),
    editedName: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(80))),
    editedDescription: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(240))),
    editedTriggerHint: Schema.optional(Schema.String.check(Schema.isMaxLength(240))),
    editedContent: Schema.optional(Schema.String.check(Schema.isMaxLength(16_384))),
    rejectionReason: Schema.optional(Schema.String.check(Schema.isMaxLength(500))),
  }),
  Schema.Struct({
    action: Schema.Literal("upsertSkill"),
    botId: WagentSafeEntityId,
    skillId: WagentSafeEntityId,
    expectedRevision: Schema.optional(NonNegativeInt),
    expectedHash: Schema.optional(Schema.String.check(Schema.isMaxLength(128))),
    name: TrimmedNonEmptyString.check(Schema.isMaxLength(80)),
    description: TrimmedNonEmptyString.check(Schema.isMaxLength(240)),
    triggerHint: Schema.optional(Schema.String.check(Schema.isMaxLength(240))),
    content: Schema.String.check(Schema.isMaxLength(16_384)),
    enabled: Schema.optional(Schema.Boolean),
  }),
  Schema.Struct({
    action: Schema.Literal("deleteSkill"),
    botId: WagentSafeEntityId,
    skillId: WagentSafeEntityId,
    expectedRevision: Schema.optional(NonNegativeInt),
  }),
  Schema.Struct({
    action: Schema.Literal("upsertTopicBinding"),
    expectedRevision: NonNegativeInt,
    binding: WagentUpsertTopicBindingPayload,
  }),
  Schema.Struct({
    action: Schema.Literal("deleteTopicBinding"),
    expectedRevision: NonNegativeInt,
    bindingId: TrimmedNonEmptyString.check(Schema.isMaxLength(256)),
  }),
  Schema.Struct({
    action: Schema.Literal("upsertGroupRoom"),
    expectedRevision: NonNegativeInt,
    room: WagentUpsertGroupRoomPayload,
  }),
  Schema.Struct({
    action: Schema.Literal("deleteGroupRoom"),
    expectedRevision: NonNegativeInt,
    roomId: WagentSafeEntityId,
  }),
  Schema.Struct({
    action: Schema.Literal("startGroupRoom"),
    roomId: WagentSafeEntityId,
    prompt: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(4_000))),
  }),
  Schema.Struct({
    action: Schema.Literal("stopGroupRoom"),
    roomId: WagentSafeEntityId,
  }),
]);
export type WagentBotsMutateInput = typeof WagentBotsMutateInput.Type;

export const WagentBotsMutateResult = Schema.Union([
  Schema.Struct({
    action: Schema.Literal("upsertChannel"),
    revision: NonNegativeInt,
    channel: WagentChannelRecord,
  }),
  Schema.Struct({
    action: Schema.Literal("deleteChannel"),
    revision: NonNegativeInt,
    channelId: WagentSafeEntityId,
  }),
  Schema.Struct({
    action: Schema.Literal("testChannel"),
    ok: Schema.Boolean,
    kind: WagentChannelKind,
    botUsername: Schema.optional(Schema.String),
    supportsDraftStreaming: Schema.optional(Schema.Boolean),
    supportsCardKit: Schema.optional(Schema.Boolean),
    errorCode: Schema.optional(
      Schema.Literals(["unauthorized", "conflict", "rate_limited", "network", "validation"]),
    ),
    message: Schema.String,
  }),
  Schema.Struct({
    action: Schema.Literal("resolvePairing"),
    revision: NonNegativeInt,
    status: Schema.Literals(["approved", "rejected"]),
    channelId: WagentSafeEntityId,
    userId: TrimmedNonEmptyString.check(Schema.isMaxLength(128)),
  }),
  Schema.Struct({
    action: Schema.Literal("setOwnerIdentities"),
    revision: NonNegativeInt,
    ownerIdentities: Schema.Array(WagentOwnerIdentity),
  }),
  Schema.Struct({
    action: Schema.Literal("upsertBot"),
    revision: NonNegativeInt,
    bot: WagentBotRecord,
  }),
  Schema.Struct({
    action: Schema.Literal("deleteBot"),
    revision: NonNegativeInt,
    botId: WagentSafeEntityId,
    deleted: Schema.Boolean,
  }),
  Schema.Struct({
    action: Schema.Literal("updateBotSoul"),
    botId: WagentSafeEntityId,
    doc: WagentMemoryDocument,
  }),
  Schema.Struct({
    action: Schema.Literal("updateBotMemory"),
    botId: WagentSafeEntityId,
    doc: WagentMemoryDocument,
  }),
  Schema.Struct({
    action: Schema.Literal("distillDailyNotes"),
    botId: WagentSafeEntityId,
    dates: Schema.Array(WagentCalendarDate),
    doc: WagentMemoryDocument,
  }),
  Schema.Struct({
    action: Schema.Literal("resetBotSession"),
    botId: WagentSafeEntityId,
    sessionKey: TrimmedNonEmptyString.check(Schema.isMaxLength(256)),
    sessionId: TrimmedNonEmptyString.check(Schema.isMaxLength(128)),
  }),
  Schema.Struct({
    action: Schema.Literal("upsertRoutine"),
    revision: NonNegativeInt,
    routine: WagentRoutineRecord,
    webhookUrl: Schema.NullOr(TrimmedNonEmptyString.check(Schema.isMaxLength(512))),
    webhookPath: Schema.NullOr(TrimmedNonEmptyString.check(Schema.isMaxLength(256))),
  }),
  Schema.Struct({
    action: Schema.Literal("deleteRoutine"),
    revision: NonNegativeInt,
    routineId: WagentSafeEntityId,
    deleted: Schema.Boolean,
  }),
  Schema.Struct({
    action: Schema.Literal("runRoutineNow"),
    run: WagentRoutineRunRecord,
  }),
  Schema.Struct({
    action: Schema.Literal("rotateRoutineWebhookToken"),
    revision: NonNegativeInt,
    routine: WagentRoutineRecord,
    webhookUrl: Schema.NullOr(TrimmedNonEmptyString.check(Schema.isMaxLength(512))),
    webhookPath: TrimmedNonEmptyString.check(Schema.isMaxLength(256)),
  }),
  Schema.Struct({
    action: Schema.Literal("reviewSkillProposal"),
    revision: NonNegativeInt,
    proposal: WagentBotSkillProposalRecord,
    skill: Schema.optional(WagentBotSkillRecord),
  }),
  Schema.Struct({
    action: Schema.Literal("upsertSkill"),
    revision: NonNegativeInt,
    skill: WagentBotSkillRecord,
  }),
  Schema.Struct({
    action: Schema.Literal("deleteSkill"),
    revision: NonNegativeInt,
    botId: WagentSafeEntityId,
    skillId: WagentSafeEntityId,
    deleted: Schema.Boolean,
  }),
  Schema.Struct({
    action: Schema.Literal("upsertTopicBinding"),
    revision: NonNegativeInt,
    binding: WagentTopicBindingRecord,
  }),
  Schema.Struct({
    action: Schema.Literal("deleteTopicBinding"),
    revision: NonNegativeInt,
    bindingId: TrimmedNonEmptyString.check(Schema.isMaxLength(256)),
    deleted: Schema.Boolean,
  }),
  Schema.Struct({
    action: Schema.Literal("upsertGroupRoom"),
    revision: NonNegativeInt,
    room: WagentGroupRoomRecord,
  }),
  Schema.Struct({
    action: Schema.Literal("deleteGroupRoom"),
    revision: NonNegativeInt,
    roomId: WagentSafeEntityId,
    deleted: Schema.Boolean,
  }),
  Schema.Struct({
    action: Schema.Literal("startGroupRoom"),
    room: WagentGroupRoomRecord,
    runId: TrimmedNonEmptyString.check(Schema.isMaxLength(128)),
  }),
  Schema.Struct({
    action: Schema.Literal("stopGroupRoom"),
    room: WagentGroupRoomRecord,
    stopped: Schema.Boolean,
  }),
]);
export type WagentBotsMutateResult = typeof WagentBotsMutateResult.Type;

export const WagentBotEvent = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("snapshot"),
    seq: NonNegativeInt,
    snapshot: WagentBotsSnapshot,
  }),
  Schema.Struct({
    type: Schema.Literal("bots_changed"),
    seq: NonNegativeInt,
    snapshot: WagentBotsSnapshot,
  }),
  Schema.Struct({
    type: Schema.Literal("run_started"),
    seq: NonNegativeInt,
    botId: WagentSafeEntityId,
    sessionKey: TrimmedNonEmptyString.check(Schema.isMaxLength(256)),
    run: WagentBotRunRecord,
  }),
  Schema.Struct({
    type: Schema.Literal("run_step"),
    seq: NonNegativeInt,
    botId: WagentSafeEntityId,
    sessionKey: TrimmedNonEmptyString.check(Schema.isMaxLength(256)),
    runId: TrimmedNonEmptyString.check(Schema.isMaxLength(128)),
    step: WagentRunStep,
  }),
  Schema.Struct({
    type: Schema.Literal("run_finished"),
    seq: NonNegativeInt,
    botId: WagentSafeEntityId,
    sessionKey: TrimmedNonEmptyString.check(Schema.isMaxLength(256)),
    run: WagentBotRunRecord,
  }),
  Schema.Struct({
    type: Schema.Literal("session_reset"),
    seq: NonNegativeInt,
    botId: WagentSafeEntityId,
    sessionKey: TrimmedNonEmptyString.check(Schema.isMaxLength(256)),
    sessionId: TrimmedNonEmptyString.check(Schema.isMaxLength(128)),
  }),
  Schema.Struct({
    type: Schema.Literal("interaction_requested"),
    seq: NonNegativeInt,
    botId: WagentSafeEntityId,
    sessionKey: TrimmedNonEmptyString.check(Schema.isMaxLength(256)),
    interaction: WagentPendingInteraction,
  }),
  Schema.Struct({
    type: Schema.Literal("interaction_resolved"),
    seq: NonNegativeInt,
    botId: WagentSafeEntityId,
    sessionKey: TrimmedNonEmptyString.check(Schema.isMaxLength(256)),
    interaction: WagentPendingInteraction,
  }),
  Schema.Struct({
    type: Schema.Literal("approval_requested"),
    seq: NonNegativeInt,
    botId: WagentSafeEntityId,
    sessionKey: TrimmedNonEmptyString.check(Schema.isMaxLength(256)),
    approval: WagentPendingApproval,
  }),
  Schema.Struct({
    type: Schema.Literal("approval_resolved"),
    seq: NonNegativeInt,
    botId: WagentSafeEntityId,
    sessionKey: TrimmedNonEmptyString.check(Schema.isMaxLength(256)),
    approval: WagentPendingApproval,
  }),
]);
export type WagentBotEvent = typeof WagentBotEvent.Type;

export const WagentEvent = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("snapshot"),
    seq: Schema.optional(NonNegativeInt),
    status: WagentStatusResult,
  }),
  Schema.Struct({
    type: Schema.Literal("run_started"),
    seq: Schema.optional(NonNegativeInt),
    run: WagentRunRecord,
  }),
  Schema.Struct({
    type: Schema.Literal("run_step"),
    seq: Schema.optional(NonNegativeInt),
    runId: TrimmedNonEmptyString.check(Schema.isMaxLength(128)),
    step: WagentRunStep,
  }),
  Schema.Struct({
    type: Schema.Literal("run_finished"),
    seq: Schema.optional(NonNegativeInt),
    run: WagentRunRecord,
  }),
  Schema.Struct({
    type: Schema.Literal("approval_requested"),
    seq: Schema.optional(NonNegativeInt),
    approval: WagentPendingApproval,
  }),
  Schema.Struct({
    type: Schema.Literal("approval_resolved"),
    seq: Schema.optional(NonNegativeInt),
    approval: WagentPendingApproval,
  }),
  Schema.Struct({
    type: Schema.Literal("session_reset"),
    seq: Schema.optional(NonNegativeInt),
    sessionId: TrimmedNonEmptyString.check(Schema.isMaxLength(128)),
  }),
  Schema.Struct({
    type: Schema.Literal("status_changed"),
    seq: Schema.optional(NonNegativeInt),
    status: WagentStatusResult,
  }),
]);
export type WagentEvent = typeof WagentEvent.Type;

export class WagentValidationError extends Schema.TaggedError<WagentValidationError>()(
  "WagentValidationError",
  {
    reason: TrimmedNonEmptyString.check(Schema.isMaxLength(400)),
  },
) {
  override get message(): string {
    return this.reason;
  }
}

export class WagentUnavailableError extends Schema.TaggedError<WagentUnavailableError>()(
  "WagentUnavailableError",
  {
    reason: TrimmedNonEmptyString.check(Schema.isMaxLength(400)),
  },
) {
  override get message(): string {
    return this.reason;
  }
}

export class WagentApprovalNotFoundError extends Schema.TaggedError<WagentApprovalNotFoundError>()(
  "WagentApprovalNotFoundError",
  {
    approvalId: TrimmedNonEmptyString.check(Schema.isMaxLength(128)),
  },
) {
  override get message(): string {
    return `Wagent deletion approval '${this.approvalId}' was not found or already resolved.`;
  }
}

export class WagentExportNotFoundError extends Schema.TaggedError<WagentExportNotFoundError>()(
  "WagentExportNotFoundError",
  {
    relativePath: TrimmedNonEmptyString.check(Schema.isMaxLength(512)),
  },
) {
  override get message(): string {
    return `Wagent export file '${this.relativePath}' was not found.`;
  }
}

export class WagentRuntimeError extends Schema.TaggedError<WagentRuntimeError>()(
  "WagentRuntimeError",
  {
    reason: TrimmedNonEmptyString.check(Schema.isMaxLength(400)),
  },
) {
  override get message(): string {
    return this.reason;
  }
}

export const WagentRpcError = Schema.Union([
  WagentValidationError,
  WagentUnavailableError,
  WagentApprovalNotFoundError,
  WagentExportNotFoundError,
  WagentRuntimeError,
]);
export type WagentRpcError = typeof WagentRpcError.Type;
