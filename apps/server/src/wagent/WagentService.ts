// @effect-diagnostics globalTimers:off -- Wall-clock 150ms status_changed coalesce timer is cleared on shutdown so TestClock tests never deadlock.
import {
  IntelCategory,
  isWagentBotProjectId,
  PositiveInt,
  ProjectId,
  ProviderInstanceId,
  type ThreadId,
  textGeneratorForSelection,
  validateBotBrainPolicy,
  wagentBotBrowserProfileId,
  type WagentAbortInput,
  type WagentAbortResult,
  type WagentAnswerInteractionInput,
  type WagentAnswerInteractionResult,
  WagentApprovalNotFoundError,
  type WagentAssignableProject,
  type WagentBotBrainConfig,
  type WagentBotEvent,
  WagentBotExecutionPolicy,
  type WagentBotRecord,
  type WagentBotRunRecord,
  type WagentBotSessionSnapshot,
  type WagentBotsSnapshot,
  type WagentBotToolPreset,
  type WagentBotsMutateInput,
  type WagentBotsMutateResult,
  type WagentBotsQueryInput,
  type WagentBotsQueryResult,
  type WagentChannelRecord,
  type WagentCodingThreadLink,
  type WagentConfigView,
  type WagentConvertToDocInput,
  type WagentConvertToDocResult,
  type WagentDecideApprovalInput,
  type WagentDecideApprovalResult,
  type WagentDispatchSource,
  type WagentEvent,
  WagentExportNotFoundError,
  type WagentGroupRoomRecord,
  type WagentImportExportToLibraryInput,
  type WagentImportExportToLibraryResult,
  type WagentNewSessionResult,
  type WagentOwnerIdentity,
  type WagentPendingInteraction,
  type WagentPendingPairingRecord,
  type WagentRoutineDeliveryMode,
  type WagentRpcError,
  WagentRuntimeError,
  type WagentSendInput,
  type WagentSendResult,
  type WagentStatusResult,
  type WagentTopicBindingRecord,
  WagentUnavailableError,
  type WagentUpdateConfigInput,
  type WagentUpdateConfigResult,
  WagentValidationError,
} from "@t3tools/contracts";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import {
  BotHandoffCoordinator,
  BotOrchestrator,
  BotRegistry,
  ChannelManager,
  ChannelsStore,
  DEFAULT_BOT_ID,
  DEFAULT_TELEGRAM_CHANNEL_ID,
  FeishuApiError,
  FeishuChannel,
  FeishuClient,
  FileWriteQueue,
  GroupRoomRunner,
  GroupRoomStore,
  InteractionHub,
  MemoryStore,
  MessageBus,
  PairingStore,
  SkillStore,
  TelegramApiError,
  TelegramChannel,
  TelegramClient,
  TopicBindingsStore,
  WagentBridgeError,
  WagentRuntime,
  atomicWriteJson,
  buildTopicBindingId,
  channelSecretKey,
  createBotToolCore,
  createBotToolRunQuotaState,
  createDirectApiExecutor,
  defaultBaseToolsForBot,
  deriveSessionKey,
  isContainedFileSendSupported,
  isOwnerIdentityMatch,
  redactFeishuSecrets,
  redactImIdentifier,
  redactTelegramSecrets,
  sanitizeProxyUrl,
  validateFeishuAppId,
  type BotBrainConfig as BridgeBotBrainConfig,
  type BotHandoffLimits,
  type BotOrchestratorEvent,
  type BotOrchestratorOptions,
  type BotRunRecord,
  type BotSessionSnapshot,
  type BotToolName,
  type BotToolPreset,
  type BotTrustLevel,
  type DirectApiConnection,
  type DirectApiFetchFn,
  type FeishuDomain,
  type FeishuPort,
  type PendingInteraction,
  type StoredBotConfig,
  type StoredChannelConfig,
  type StoredGroupRoom,
  type StoredTopicBinding,
  type TelegramPort,
  type WagentBridgeEvent,
  type WagentExecutor,
  type WagentRunRecord,
  type WagentSecrets,
} from "@t3tools/wagent-bridge";
import { WkbBridgeError, canonicalizeWkbEndpointUrl, type runWkbExport } from "@t3tools/wkb-bridge";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FiberSet from "effect/FiberSet";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as GitWorkflowService from "../git/GitWorkflowService.ts";
import * as IntelService from "../intel/IntelService.ts";
import * as LibraryService from "../library/LibraryService.ts";
import {
  WagentBotThreadBindings,
  type WagentBotCodingThreadLaunchEvent,
  type WagentBotM4Policy,
  type WagentBotThreadBinding,
} from "../mcp/wagentBotPolicy.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import { withWagentBotThreadCreateLock } from "../orchestration-v2/WagentBotAccess.ts";
import * as ServerBrowser from "../preview/ServerBrowser.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ProjectService from "../project/ProjectService.ts";
import { requireSettingsSecret } from "../secrets/settingsSecretValue.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as WkbBridgeService from "../wkb/WkbBridgeService.ts";
import {
  DEFAULT_CHANNEL_HTTP_TIMEOUT_MS,
  createWagentUndiciFetch,
  validateHttpProxyUrl,
  type WagentUndiciFetchHandle,
} from "./channelHttp.ts";
import { createT3ProviderExecutor } from "./T3ProviderExecutor.ts";

const SECRET_LEGACY_TELEGRAM_BOT_TOKEN = "wagent-telegram-bot-token";
const SECRET_DEFAULT_TELEGRAM_BOT_TOKEN = channelSecretKey(
  DEFAULT_TELEGRAM_CHANNEL_ID,
  "bot-token",
);
const SECRET_DEEPSEEK_API_KEY = "wagent-deepseek-api-key";
const SECRET_WKB_TOKEN = "wagent-wkb-token";
const SECRET_PROXY_URL = "wagent-proxy-url";

const MAX_CACHED_UNDICI_HANDLES = 16;

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

const BoundWkbSecretJson = Schema.fromJsonString(
  Schema.Struct({
    token: Schema.String,
    kbUrl: Schema.String,
  }),
);
const encodeBoundWkbSecret = Schema.encodeSync(BoundWkbSecretJson);
const decodeBoundWkbSecret = Schema.decodeOption(BoundWkbSecretJson);
const decodeBotExecutionPolicy = Schema.decodeUnknownSync(WagentBotExecutionPolicy);
const decodeIntelCategory = Schema.decodeUnknownOption(IntelCategory);
const MAX_CALLER_BOT_SELECTIONS = 2_048;

const PersistedPendingCleanupsSchema = Schema.fromJsonString(
  Schema.Struct({
    version: Schema.Literal(1),
    botIds: Schema.Array(Schema.String),
    botHookIds: Schema.optional(Schema.Array(Schema.String)),
    channelIds: Schema.Array(Schema.String),
  }),
);
const decodePersistedPendingCleanups = Schema.decodeUnknownOption(PersistedPendingCleanupsSchema);

function parsePersistedPendingCleanupsStrict(raw: string):
  | {
      readonly ok: true;
      readonly botIds: Set<string>;
      readonly botHookIds: Set<string>;
      readonly channelIds: Set<string>;
    }
  | { readonly ok: false; readonly error: string } {
  const botIds = new Set<string>();
  const botHookIds = new Set<string>();
  const channelIds = new Set<string>();
  if (!raw.trim()) {
    return { ok: false, error: "pending-cleanups.json is empty" };
  }
  const decoded = decodePersistedPendingCleanups(raw);
  if (Option.isNone(decoded)) {
    return { ok: false, error: "pending-cleanups.json failed JSON or schema validation" };
  }
  for (const id of decoded.value.botIds) {
    const trimmed = id.trim();
    if (trimmed) botIds.add(trimmed);
  }
  for (const id of decoded.value.botHookIds ?? []) {
    const trimmed = id.trim();
    if (trimmed) {
      botHookIds.add(trimmed);
      botIds.add(trimmed);
    }
  }
  for (const id of decoded.value.channelIds) {
    const trimmed = id.trim();
    if (trimmed) channelIds.add(trimmed);
  }
  return { ok: true, botIds, botHookIds, channelIds };
}

function formatCauseDetail(cause: Cause.Cause<unknown>): string {
  const squashed = Cause.squash(cause);
  if (squashed instanceof Error && squashed.message) {
    return squashed.message.replace(/\s+/gu, " ").trim();
  }
  return String(squashed).replace(/\s+/gu, " ").trim();
}

async function sha256Hex(input: string): Promise<string> {
  const digest = await globalThis.crypto.subtle.digest("SHA-256", textEncoder.encode(input));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

function parseTelegramNumericIds(rawIds: ReadonlyArray<string>): Array<number> {
  const out: Array<number> = [];
  for (const raw of rawIds) {
    const parsed = Number(raw);
    if (Number.isSafeInteger(parsed) && parsed > 0) {
      out.push(parsed);
    }
  }
  return out;
}

export interface WagentServiceTestOverrides {
  readonly executor?: WagentExecutor | undefined;
  readonly directApiFetch?: DirectApiFetchFn | undefined;
  readonly botExecutionPolicy?:
    | {
        readonly toolPreset: WagentBotToolPreset;
        readonly brain: WagentBotBrainConfig;
        readonly isOwnerMainSession?: boolean | undefined;
      }
    | undefined;
  readonly telegramFactory?:
    | ((
        token: string,
        meta?: { readonly channelId?: string | undefined; readonly proxyUrl?: string | undefined },
      ) => TelegramPort)
    | undefined;
  readonly feishuFactory?:
    | ((config: {
        readonly channelId?: string | undefined;
        readonly appId: string;
        readonly appSecret: string;
        readonly domain: FeishuDomain;
      }) => FeishuPort)
    | undefined;
  readonly hostEnvironmentId?: string | undefined;
  readonly pairingTtlMs?: number | undefined;
  readonly progressThrottleMs?: number | undefined;
  readonly feishuCardKitThrottleMs?: number | undefined;
  readonly feishuFallbackThrottleMs?: number | undefined;
  readonly feishuStreamingRenewIntervalMs?: number | undefined;
  readonly feishuEventDedupTtlMs?: number | undefined;
  readonly approvalTimeoutOverrideMs?: number | undefined;
  readonly interactionTimeoutOverrideMs?: number | undefined;
  readonly autoRecoverInterrupted?: boolean | undefined;
  readonly t3ProviderEnabled?: boolean | undefined;
  readonly wkbExportImpl?: typeof runWkbExport | undefined;
  readonly handoffLimits?: BotHandoffLimits | undefined;
  readonly maxConcurrentGroupRooms?: number | undefined;
}

function mapWagentError(
  error: unknown,
  context?: { readonly approvalId?: string; readonly relativePath?: string },
): WagentRpcError {
  if (error instanceof WagentBridgeError) {
    switch (error.code) {
      case "validation":
        return new WagentValidationError({
          reason: error.message.slice(0, 400) || "Invalid input.",
        });
      case "unavailable":
        return new WagentUnavailableError({
          reason: error.message.slice(0, 400) || "Wagent runtime is unavailable.",
        });
      case "approval_not_found":
        return new WagentApprovalNotFoundError({
          approvalId: context?.approvalId ?? "unknown",
        });
      case "export_not_found":
        return new WagentExportNotFoundError({
          relativePath: context?.relativePath ?? "unknown",
        });
      case "aborted":
      case "runtime_failed":
        return new WagentRuntimeError({
          reason: error.message.slice(0, 400) || "Wagent operation failed.",
        });
    }
  }
  if (error instanceof WkbBridgeError) {
    if (error.code === "unavailable") {
      return new WagentUnavailableError({ reason: error.message.slice(0, 400) });
    }
    if (error.code === "invalid_source") {
      return new WagentValidationError({ reason: error.message.slice(0, 400) });
    }
    return new WagentRuntimeError({ reason: error.message.slice(0, 400) });
  }
  const message =
    error instanceof Error && error.message ? error.message : String(error ?? "Wagent error");
  return new WagentRuntimeError({
    reason: redactFeishuSecrets(redactTelegramSecrets(message)).slice(0, 400),
  });
}

function redactStatusImIdentifiers(status: WagentStatusResult): WagentStatusResult {
  return {
    ...status,
    config: {
      ...status.config,
      allowedUserIds: [],
    },
  };
}

function redactSessionKeyImIdentifiers(sessionKey: string): string {
  const parts = sessionKey.split(":");
  if (parts.length >= 5 && parts[0] === "bot" && parts[2] === "dm") {
    return `${parts[0]}:${parts[1]}:dm:${parts[3]}:${redactImIdentifier(parts.slice(4).join(":"))}`;
  }
  if (parts.length >= 6 && parts[0] === "bot" && parts[2] === "thread") {
    const chatRedacted = redactImIdentifier(parts[4]!);
    const threadRaw = parts.slice(5).join(":");
    const threadRedacted = threadRaw === "root" ? "root" : redactImIdentifier(threadRaw);
    return `${parts[0]}:${parts[1]}:thread:${parts[3]}:${chatRedacted}:${threadRedacted}`;
  }
  return sessionKey;
}

function toContractInteraction(
  interaction: PendingInteraction,
  redactIds: boolean,
): WagentPendingInteraction {
  const target = interaction.channelBinding ?? interaction.channelTarget;
  return {
    id: interaction.id,
    shortCode: interaction.shortCode,
    botId: interaction.botId,
    sessionKey: redactIds
      ? redactSessionKeyImIdentifiers(interaction.sessionKey)
      : interaction.sessionKey,
    runId: interaction.runId,
    question: interaction.question,
    options: interaction.options.map((o) => ({ ...o })),
    ...(target
      ? {
          channelId: target.channelId,
          channelKind: target.kind,
          chatId: redactIds ? redactImIdentifier(target.chatId) : target.chatId,
        }
      : {}),
    createdAt: interaction.createdAt,
    expiresAt: interaction.expiresAt,
    status: interaction.status,
    ...(interaction.answer !== undefined ? { answer: interaction.answer } : {}),
    ...(interaction.optionId !== undefined ? { optionId: interaction.optionId } : {}),
    ...(interaction.answeredBy !== undefined ? { answeredBy: interaction.answeredBy } : {}),
    ...(interaction.answeredAt !== undefined ? { answeredAt: interaction.answeredAt } : {}),
  };
}

function toContractBotRun(run: BotRunRecord, redactIds: boolean): WagentBotRunRecord {
  return {
    id: run.id,
    botId: run.botId,
    sessionKey: redactIds ? redactSessionKeyImIdentifiers(run.sessionKey) : run.sessionKey,
    trust: run.trust,
    priority: run.priority,
    recoveryAttempt: run.recoveryAttempt,
    prompt: run.prompt,
    source: run.source,
    status: run.status,
    createdAt: run.createdAt,
    updatedAt: run.updatedAt,
    completedAt: run.completedAt,
    output: run.output,
    error: run.error,
    steps: run.steps.map((s) => ({ ...s })),
  };
}

function toLegacyRunRecord(run: BotRunRecord): WagentRunRecord {
  return {
    id: run.id,
    prompt: run.prompt,
    source: run.source,
    status: run.status,
    createdAt: run.createdAt,
    updatedAt: run.updatedAt,
    completedAt: run.completedAt,
    output: run.output,
    error: run.error,
    steps: run.steps.map((s) => ({ ...s })),
  };
}

function toContractBotSession(
  session: BotSessionSnapshot,
  redactIds: boolean,
): WagentBotSessionSnapshot {
  return {
    botId: session.botId,
    sessionKey: redactIds ? redactSessionKeyImIdentifiers(session.sessionKey) : session.sessionKey,
    sessionId: session.sessionId,
    trust: session.trust,
    running: session.running,
    activeRun: session.activeRun ? toContractBotRun(session.activeRun, redactIds) : null,
    queuedRuns: session.queuedRuns.map((r) => toContractBotRun(r, redactIds)),
    recentRuns: session.recentRuns.map((r) => toContractBotRun(r, redactIds)),
    pendingInteractions: session.pendingInteractions.map((i) =>
      toContractInteraction(i, redactIds),
    ),
    updatedAt: session.updatedAt,
  };
}

const MAX_CODING_THREADS_PER_BOT = 20;

const decodeUnknownJsonString = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));

function parsePersistedCodingThreads(raw: string): Map<string, Array<WagentCodingThreadLink>> {
  const result = new Map<string, Array<WagentCodingThreadLink>>();
  if (!raw.trim()) return result;
  const decodedOpt = decodeUnknownJsonString(raw);
  if (Option.isNone(decodedOpt)) return result;
  const parsed = decodedOpt.value as { byBot?: Record<string, unknown> } | null;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return result;
  if (!parsed.byBot || typeof parsed.byBot !== "object" || Array.isArray(parsed.byBot)) {
    return result;
  }
  for (const [botId, rawList] of Object.entries(parsed.byBot)) {
    if (!Array.isArray(rawList)) continue;
    const validEntries: Array<WagentCodingThreadLink> = [];
    const seenIds = new Set<string>();
    for (const item of rawList) {
      if (!item || typeof item !== "object" || Array.isArray(item)) continue;
      const obj = item as Record<string, unknown>;
      if (
        typeof obj.threadId !== "string" ||
        !obj.threadId.trim() ||
        typeof obj.projectId !== "string" ||
        !obj.projectId.trim() ||
        typeof obj.title !== "string" ||
        !obj.title.trim() ||
        typeof obj.resumeUrl !== "string" ||
        !obj.resumeUrl.trim() ||
        typeof obj.createdAt !== "string" ||
        !obj.createdAt.trim()
      ) {
        continue;
      }
      if (seenIds.has(obj.threadId)) continue;
      seenIds.add(obj.threadId);
      validEntries.push({
        threadId: obj.threadId.slice(0, 256),
        projectId: obj.projectId.slice(0, 128),
        title: obj.title.slice(0, 200),
        branch:
          typeof obj.branch === "string" && obj.branch.trim() ? obj.branch.slice(0, 256) : null,
        worktreePath:
          typeof obj.worktreePath === "string" && obj.worktreePath.trim()
            ? obj.worktreePath.slice(0, 1024)
            : null,
        resumeUrl: obj.resumeUrl.slice(0, 1024),
        createdAt: obj.createdAt,
      });
      if (validEntries.length >= MAX_CODING_THREADS_PER_BOT) break;
    }
    if (validEntries.length > 0) {
      result.set(botId, validEntries);
    }
  }
  return result;
}

function toContractBotRecord(bot: StoredBotConfig): WagentBotRecord {
  return {
    id: bot.id,
    name: bot.name,
    description: bot.description,
    timezone: bot.timezone,
    toolPreset: bot.toolPreset,
    brain: bot.brain as WagentBotBrainConfig,
    enabled: bot.enabled,
    allowMcpDispatch: bot.allowMcpDispatch,
    allowedProjectIds: [...bot.allowedProjectIds],
    enableBrowser: bot.enableBrowser,
    handoffAllowedBotIds: [...bot.handoffAllowedBotIds],
    createdAt: bot.createdAt,
    updatedAt: bot.updatedAt,
  };
}

function toContractGroupRoom(room: StoredGroupRoom): WagentGroupRoomRecord {
  return {
    id: room.id,
    name: room.name,
    topic: room.topic,
    memberBotIds: [...room.memberBotIds],
    maxTurns: room.maxTurns,
    maxTotalTokens: room.maxTotalTokens,
    perTurnMaxTokens: room.perTurnMaxTokens,
    turnTimeoutSeconds: room.turnTimeoutSeconds,
    status: room.status,
    activeRunId: room.activeRunId,
    turnsCompleted: room.turnsCompleted,
    totalTokensUsed: room.totalTokensUsed,
    lastError: room.lastError,
    messages: room.messages.map((msg) => ({ ...msg })),
    createdAt: room.createdAt,
    updatedAt: room.updatedAt,
  };
}

function toContractTopicBinding(
  binding: StoredTopicBinding,
  redactIds: boolean,
): WagentTopicBindingRecord {
  const maskedChat = redactIds ? redactImIdentifier(binding.chatId) : binding.chatId;
  const maskedThread =
    binding.threadId !== undefined
      ? redactIds
        ? redactImIdentifier(binding.threadId)
        : binding.threadId
      : undefined;
  return {
    id: redactIds ? `${binding.channelId}:${maskedChat}:${maskedThread ?? "*"}` : binding.id,
    channelId: binding.channelId,
    chatId: maskedChat,
    ...(maskedThread !== undefined ? { threadId: maskedThread } : {}),
    botId: binding.botId,
    ...(binding.projectId !== undefined ? { projectId: binding.projectId } : {}),
    ...(binding.label !== undefined ? { label: binding.label } : {}),
    createdAt: binding.createdAt,
    updatedAt: binding.updatedAt,
  };
}

function redactBotsSnapshot(snapshot: WagentBotsSnapshot): WagentBotsSnapshot {
  return {
    ...snapshot,
    sessions: snapshot.sessions.map((s) => ({
      ...s,
      sessionKey: redactSessionKeyImIdentifiers(s.sessionKey),
      activeRun: s.activeRun
        ? { ...s.activeRun, sessionKey: redactSessionKeyImIdentifiers(s.activeRun.sessionKey) }
        : null,
      queuedRuns: s.queuedRuns.map((r) => ({
        ...r,
        sessionKey: redactSessionKeyImIdentifiers(r.sessionKey),
      })),
      recentRuns: s.recentRuns.map((r) => ({
        ...r,
        sessionKey: redactSessionKeyImIdentifiers(r.sessionKey),
      })),
      pendingInteractions: s.pendingInteractions.map((i) => ({
        ...i,
        sessionKey: redactSessionKeyImIdentifiers(i.sessionKey),
        ...(i.chatId !== undefined ? { chatId: redactImIdentifier(i.chatId) } : {}),
      })),
    })),
    pendingInteractions: snapshot.pendingInteractions.map((i) => ({
      ...i,
      sessionKey: redactSessionKeyImIdentifiers(i.sessionKey),
      ...(i.chatId !== undefined ? { chatId: redactImIdentifier(i.chatId) } : {}),
    })),
  };
}

function redactBotEvent(event: WagentBotEvent): WagentBotEvent {
  switch (event.type) {
    case "snapshot":
    case "bots_changed":
      return { ...event, snapshot: redactBotsSnapshot(event.snapshot) };
    case "run_started":
    case "run_finished":
      return {
        ...event,
        sessionKey: redactSessionKeyImIdentifiers(event.sessionKey),
        run: {
          ...event.run,
          sessionKey: redactSessionKeyImIdentifiers(event.run.sessionKey),
        },
      };
    case "run_step":
    case "session_reset":
    case "approval_requested":
    case "approval_resolved":
      return { ...event, sessionKey: redactSessionKeyImIdentifiers(event.sessionKey) };
    case "interaction_requested":
    case "interaction_resolved":
      return {
        ...event,
        sessionKey: redactSessionKeyImIdentifiers(event.sessionKey),
        interaction: {
          ...event.interaction,
          sessionKey: redactSessionKeyImIdentifiers(event.interaction.sessionKey),
          ...(event.interaction.chatId !== undefined
            ? { chatId: redactImIdentifier(event.interaction.chatId) }
            : {}),
        },
      };
  }
}

export class WagentService extends Context.Service<
  WagentService,
  {
    readonly status: Effect.Effect<WagentStatusResult, WagentRpcError>;
    readonly getStatus: (options?: {
      readonly redactImIdentifiers?: boolean | undefined;
    }) => Effect.Effect<WagentStatusResult, WagentRpcError>;
    readonly getBotsSnapshot: (options?: {
      readonly redactImIdentifiers?: boolean | undefined;
    }) => Effect.Effect<WagentBotsSnapshot, WagentRpcError>;
    readonly send: (
      input: WagentSendInput,
      options?: {
        readonly source?: WagentDispatchSource | undefined;
        readonly awaitCompletion?: boolean | undefined;
      },
    ) => Effect.Effect<WagentSendResult, WagentRpcError>;
    readonly abort: (input: WagentAbortInput) => Effect.Effect<WagentAbortResult, WagentRpcError>;
    readonly newSession: Effect.Effect<WagentNewSessionResult, WagentRpcError>;
    readonly decideApproval: (
      input: WagentDecideApprovalInput,
    ) => Effect.Effect<WagentDecideApprovalResult, WagentRpcError>;
    readonly answerInteraction: (
      input: WagentAnswerInteractionInput,
    ) => Effect.Effect<WagentAnswerInteractionResult, WagentRpcError>;
    readonly importExportToLibrary: (
      input: WagentImportExportToLibraryInput,
    ) => Effect.Effect<WagentImportExportToLibraryResult, WagentRpcError>;
    readonly convertToDoc: (
      input: WagentConvertToDocInput,
    ) => Effect.Effect<WagentConvertToDocResult, WagentRpcError>;
    readonly updateConfig: (
      input: WagentUpdateConfigInput,
    ) => Effect.Effect<WagentUpdateConfigResult, WagentRpcError>;
    readonly botsQuery: (
      input: WagentBotsQueryInput,
      options?: { readonly redactImIdentifiers?: boolean | undefined },
    ) => Effect.Effect<WagentBotsQueryResult, WagentRpcError>;
    readonly botsMutate: (
      input: WagentBotsMutateInput,
    ) => Effect.Effect<WagentBotsMutateResult, WagentRpcError>;
    readonly resolveBotThreadBinding: (
      threadId: ThreadId,
    ) => Effect.Effect<WagentBotThreadBinding | undefined>;
    readonly resolveBotPolicy: (botId: string) => Effect.Effect<WagentBotM4Policy | undefined>;
    readonly recordBotCodingThreadLaunch: (
      event: WagentBotCodingThreadLaunchEvent,
    ) => Effect.Effect<void>;
    readonly executeBotToolFromMcp: (input: {
      readonly threadId: ThreadId;
      readonly wagentBotId: string;
      readonly isSubagent: boolean;
      readonly toolName: BotToolName;
      readonly args: Readonly<Record<string, unknown>>;
    }) => Effect.Effect<string, WagentRpcError>;
    readonly assertBotCanAttachRoutine: (
      botId: string,
      options?: { readonly requireEnabled?: boolean | undefined },
    ) => Effect.Effect<{ readonly timezone: string }, WagentRpcError>;
    readonly runRoutineSubrun: (input: {
      readonly botId: string;
      readonly routineId: string;
      readonly routineName: string;
      readonly prompt: string;
      readonly runId: string;
      readonly delivery: WagentRoutineDeliveryMode;
      readonly deliveryChannelId?: string | undefined;
      readonly forceTaint?: boolean | undefined;
    }) => Effect.Effect<
      {
        readonly status: "completed" | "failed" | "cancelled";
        readonly subrunSessionKey: string;
        readonly output: string;
        readonly error: string | null;
        readonly deliveredToChannels: ReadonlyArray<string>;
      },
      WagentRpcError
    >;
    readonly notifyRoutinesChanged: (botId: string) => Effect.Effect<void>;
    readonly registerBotDeletedHook: (
      hook: (botId: string) => Effect.Effect<void, WagentRpcError>,
    ) => Effect.Effect<() => void>;
    readonly subscribe: Effect.Effect<PubSub.Subscription<WagentEvent>, never, Scope.Scope>;
    readonly subscribeBots: Effect.Effect<PubSub.Subscription<WagentBotEvent>, never, Scope.Scope>;
  }
>()("t3/wagent/WagentService") {}

export const botEventsStream = (
  service: WagentService["Service"],
  options?: { readonly redactImIdentifiers?: boolean | undefined },
): Stream.Stream<WagentBotEvent, WagentRpcError> => {
  const redactIds = options?.redactImIdentifiers === true;
  return Stream.unwrap(
    Effect.gen(function* () {
      const subscription = yield* service.subscribeBots;
      const initialSnapshot = yield* service.getBotsSnapshot({
        redactImIdentifiers: redactIds,
      });
      const initialSeq = initialSnapshot.seq;
      const initial: WagentBotEvent = {
        type: "snapshot",
        seq: initialSeq,
        snapshot: initialSnapshot,
      };
      const liveTail = Stream.fromSubscription(subscription).pipe(
        Stream.filter((ev) => ev.seq > initialSeq),
        Stream.map((ev) => (redactIds ? redactBotEvent(ev) : ev)),
      );
      return Stream.concat(Stream.make(initial), liveTail);
    }),
  ).pipe(Stream.scoped);
};

export const eventsStream = (
  service: WagentService["Service"],
  options?: { readonly redactImIdentifiers?: boolean | undefined },
): Stream.Stream<WagentEvent, WagentRpcError> => {
  const redactIds = options?.redactImIdentifiers === true;
  const sanitizeEvent = (event: WagentEvent): WagentEvent => {
    if (!redactIds) return event;
    if (event.type === "snapshot" || event.type === "status_changed") {
      return { ...event, status: redactStatusImIdentifiers(event.status) };
    }
    return event;
  };
  return Stream.unwrap(
    Effect.gen(function* () {
      const subscription = yield* service.subscribe;
      const rawInitialStatus = yield* service.status;
      const initialStatus = redactIds
        ? redactStatusImIdentifiers(rawInitialStatus)
        : rawInitialStatus;
      const initialSeq = initialStatus.seq;
      const initial: WagentEvent = {
        type: "snapshot",
        ...(initialSeq !== undefined ? { seq: initialSeq } : {}),
        status: initialStatus,
      };
      // Filter buffered events already incorporated into the initial snapshot watermark.
      const liveTail = Stream.fromSubscription(subscription).pipe(
        Stream.filter((ev) => {
          if (initialSeq === undefined) return true;
          const evSeq =
            ev.seq ??
            (ev.type === "snapshot" || ev.type === "status_changed" ? ev.status.seq : undefined);
          return evSeq === undefined || evSeq > initialSeq;
        }),
        Stream.map(sanitizeEvent),
      );
      return Stream.concat(Stream.make(initial), liveTail);
    }),
  ).pipe(Stream.scoped);
};

interface CachedChannelSecretFlags {
  readonly hasBotToken: boolean;
  readonly hasAppSecret: boolean;
  readonly hasProxyCredentials: boolean;
}

const make = Effect.fn("WagentService.make")(function* (overrides?: WagentServiceTestOverrides) {
  const serverConfig = yield* ServerConfig.ServerConfig;
  const secretStore = yield* ServerSecretStore.ServerSecretStore;
  const library = yield* LibraryService.LibraryService;
  const wkbBridge = yield* WkbBridgeService.WkbBridgeService;
  const serverEnvironmentOpt = yield* Effect.serviceOption(ServerEnvironment.ServerEnvironment);
  const serverEnvIdentityOpt = yield* Effect.serviceOption(
    ServerEnvironment.ServerEnvironmentIdentity,
  );
  const serverSettingsOpt = yield* Effect.serviceOption(ServerSettings.ServerSettingsService);
  const secretResolverOpt = yield* Effect.serviceOption(SecretResolver.SecretResolver);
  const intelOpt = yield* Effect.serviceOption(IntelService.IntelService);
  const threadLaunchOpt = yield* Effect.serviceOption(ThreadLaunchService.ThreadLaunchService);
  const threadManagementOpt = yield* Effect.serviceOption(
    ThreadManagementService.ThreadManagementService,
  );
  const projectsOpt = yield* Effect.serviceOption(ProjectService.ProjectService);
  const managedFoldersOpt = yield* Effect.serviceOption(
    ManagedProjectFolders.ManagedProjectFolders,
  );
  const gitWorkflowOpt = yield* Effect.serviceOption(GitWorkflowService.GitWorkflowService);
  const serverBrowserOpt = yield* Effect.serviceOption(ServerBrowser.ServerBrowser);
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const env = yield* HostProcess.Environment;
  const homeDir = yield* HostProcess.HomeDirectory;
  const hostPlatform = yield* HostProcess.Platform;

  const resolvedScratchFolderRoot = ManagedProjectFolders.scratchFolderRoot(
    serverConfig.baseDir,
    path,
  );
  const isScratchProjectIdEffect = Effect.fn("WagentService.isScratchProjectId")(function* (
    projectId: string,
    workspaceRoot?: string,
  ): Effect.fn.Return<boolean> {
    if (workspaceRoot !== undefined && path.resolve(workspaceRoot) === resolvedScratchFolderRoot) {
      return true;
    }
    if (Option.isSome(managedFoldersOpt)) {
      const fromFolders = yield* managedFoldersOpt.value.isScratchProject(
        ProjectId.make(projectId),
      );
      if (fromFolders) {
        return true;
      }
    }
    if (workspaceRoot === undefined && Option.isSome(projectsOpt)) {
      const projectOpt = yield* projectsOpt.value
        .getById(ProjectId.make(projectId))
        .pipe(Effect.orElseSucceed(() => Option.none()));
      if (
        Option.isSome(projectOpt) &&
        path.resolve(projectOpt.value.workspaceRoot) === resolvedScratchFolderRoot
      ) {
        return true;
      }
    }
    return false;
  });

  const resolvedHostEnvId =
    overrides?.hostEnvironmentId?.trim() ||
    (Option.isSome(serverEnvironmentOpt)
      ? yield* serverEnvironmentOpt.value.getEnvironmentId.pipe(Effect.orElseSucceed(() => "local"))
      : Option.isSome(serverEnvIdentityOpt)
        ? yield* serverEnvIdentityOpt.value.getEnvironmentId.pipe(
            Effect.orElseSucceed(() => "local"),
          )
        : "local");

  // Create callback FiberSet BEFORE registering shutdown finalizer so Effect's LIFO
  // teardown runs ordered shutdown before FiberSet interrupts remaining callback fibers.
  const callbackFibers = yield* FiberSet.make<unknown, unknown>();
  const runCallbackPromise = yield* FiberSet.runtimePromise(callbackFibers)<never>();
  const forkCallback = yield* FiberSet.runtime(callbackFibers)<never>();

  const runAbortableCallbackPromise = <A, E>(
    effect: Effect.Effect<A, E, never>,
    signal: AbortSignal,
  ): Promise<A> => {
    if (signal.aborted) {
      return Promise.reject(new WagentBridgeError("aborted", "Wagent tool operation aborted."));
    }
    return new Promise<A>((resolve, reject) => {
      let settled = false;
      const fiber = forkCallback(effect);
      const onAbort = () => {
        if (settled) return;
        settled = true;
        forkCallback(Fiber.interrupt(fiber));
        reject(new WagentBridgeError("aborted", "Wagent tool operation aborted."));
      };
      signal.addEventListener("abort", onAbort, { once: true });
      fiber.addObserver((exit) => {
        signal.removeEventListener("abort", onAbort);
        if (settled) return;
        settled = true;
        if (exit._tag === "Success") {
          resolve(exit.value);
        } else if (Cause.hasInterruptsOnly(exit.cause)) {
          reject(new WagentBridgeError("aborted", "Wagent tool operation aborted."));
        } else {
          reject(Cause.squash(exit.cause));
        }
      });
    });
  };

  const wagentStateDir = path.join(serverConfig.stateDir, "wagent");
  yield* fs.makeDirectory(wagentStateDir, { recursive: true }).pipe(Effect.orDie);

  const wkbStatus = yield* wkbBridge.status;
  const defaultKbDir = wkbStatus.kbDir ?? path.join(homeDir, "kb");

  // Only resolve Wagent Pi runtime from explicit admin env or trusted home root, NEVER cwd.
  const agentDirCandidates = [
    env.T3CODE_WAGENT_AGENT_DIR,
    path.join(homeDir, "Wagent", "agent"),
  ].filter((candidate): candidate is string => Boolean(candidate && candidate.trim()));

  let defaultAgentDir = path.join(homeDir, "Wagent-agent");
  for (const candidate of agentDirCandidates) {
    const hasPkg = yield* fs
      .exists(path.join(candidate, "package.json"))
      .pipe(Effect.orElseSucceed(() => false));
    if (hasPkg) {
      defaultAgentDir = candidate;
      break;
    }
  }

  const decodeNonEmptySecret = (bytes: Uint8Array): string | undefined => {
    const decoded = textDecoder.decode(bytes).trim();
    return decoded.length > 0 ? decoded : undefined;
  };

  const readSecretString = (name: string) =>
    secretStore.get(name).pipe(
      Effect.map(
        Option.match({
          onNone: () => undefined as string | undefined,
          onSome: decodeNonEmptySecret,
        }),
      ),
      Effect.orElseSucceed(() => undefined as string | undefined),
    );

  const writeOptionalSecret = (name: string, value: string | null | undefined) => {
    if (value === undefined) return Effect.void;
    const trimmed = value === null ? "" : value.trim();
    if (!trimmed) {
      return secretStore.remove(name).pipe(
        Effect.mapError(
          (cause) =>
            new WagentRuntimeError({
              reason: `Failed to clear secret '${name}': ${cause.message}`.slice(0, 400),
            }),
        ),
      );
    }
    return secretStore.set(name, textEncoder.encode(trimmed)).pipe(
      Effect.mapError(
        (cause) =>
          new WagentRuntimeError({
            reason: `Failed to store secret '${name}': ${cause.message}`.slice(0, 400),
          }),
      ),
    );
  };

  const extractBoundWkbToken = (
    rawSecret: string,
    expectedKbUrl: string,
    persistedKbUrl: string | null,
  ): string | undefined => {
    const trimmed = rawSecret.trim();
    if (!trimmed) return undefined;
    const expectedNorm = canonicalizeWkbEndpointUrl(expectedKbUrl);
    if (expectedNorm === null) return undefined;
    if (trimmed.startsWith("{")) {
      const parsed = decodeBoundWkbSecret(trimmed);
      if (Option.isNone(parsed)) return undefined;
      const boundNorm = canonicalizeWkbEndpointUrl(parsed.value.kbUrl);
      if (boundNorm === null || boundNorm !== expectedNorm) {
        return undefined;
      }
      const tok = parsed.value.token.trim();
      return tok.length > 0 ? tok : undefined;
    }
    // Legacy plain-text token is ONLY valid when config.json explicitly persisted the matching kbUrl.
    const persistedNorm =
      persistedKbUrl !== null ? canonicalizeWkbEndpointUrl(persistedKbUrl) : null;
    if (persistedNorm === null || persistedNorm !== expectedNorm) {
      return undefined;
    }
    return trimmed;
  };

  let runtimeRef: WagentRuntime | null = null;
  let legacyTelegramTokenFallbackAllowed = false;

  const readSecretsForConfigEffect = Effect.fn("WagentService.readSecretsForConfig")(function* (
    targetKbUrl: string,
  ): Effect.fn.Return<WagentSecrets> {
    const canonicalTg = yield* readSecretString(SECRET_DEFAULT_TELEGRAM_BOT_TOKEN);
    const telegramBotToken =
      canonicalTg ??
      (legacyTelegramTokenFallbackAllowed
        ? yield* readSecretString(SECRET_LEGACY_TELEGRAM_BOT_TOKEN)
        : undefined);
    const deepseekApiKey = yield* readSecretString(SECRET_DEEPSEEK_API_KEY);
    const rawWkbSecret = yield* readSecretString(SECRET_WKB_TOKEN);
    const wkbToken =
      rawWkbSecret !== undefined
        ? extractBoundWkbToken(rawWkbSecret, targetKbUrl, runtimeRef?.persistedKbUrl ?? null)
        : undefined;
    const proxyUrl = yield* readSecretString(SECRET_PROXY_URL);
    return {
      ...(telegramBotToken !== undefined ? { telegramBotToken } : {}),
      ...(deepseekApiKey !== undefined ? { deepseekApiKey } : {}),
      ...(wkbToken !== undefined ? { wkbToken } : {}),
      ...(proxyUrl !== undefined ? { proxyUrl } : {}),
    };
  });

  const readSecretBytesStrict = (name: string) =>
    secretStore.get(name).pipe(
      Effect.mapError(
        (cause) =>
          new WagentRuntimeError({
            reason: `Failed to read secret '${name}': ${cause.message}`.slice(0, 400),
          }),
      ),
    );

  const restoreSecretBytesStrict = (name: string, previous: Option.Option<Uint8Array>) =>
    Option.match(previous, {
      onNone: () =>
        secretStore.remove(name).pipe(
          Effect.mapError(
            (cause) =>
              new WagentRuntimeError({
                reason: `Failed to roll back secret '${name}': ${cause.message}`.slice(0, 400),
              }),
          ),
        ),
      onSome: (bytes) =>
        secretStore.set(name, bytes).pipe(
          Effect.mapError(
            (cause) =>
              new WagentRuntimeError({
                reason: `Failed to restore secret '${name}': ${cause.message}`.slice(0, 400),
              }),
          ),
        ),
    });

  /**
   * Executes a staged secret mutation + commit action transactionally under Effect.uninterruptible,
   * rolling back every touched secret in reverse order on any failure or defect.
   */
  const runTransactionalSecretCommit = Effect.fn("WagentService.runTransactionalSecretCommit")(
    function* <A>(
      secretMutations: ReadonlyArray<{ readonly name: string; readonly value: string | null }>,
      commit: Effect.Effect<A, WagentRpcError>,
      failurePrefix: string,
    ): Effect.fn.Return<A, WagentRpcError> {
      const previousModifiedSecrets = new Map<string, Option.Option<Uint8Array>>();
      for (const item of secretMutations) {
        if (!previousModifiedSecrets.has(item.name)) {
          const prev = yield* readSecretBytesStrict(item.name);
          previousModifiedSecrets.set(item.name, prev);
        }
      }

      const attemptedSecretNames: string[] = [];
      return yield* Effect.uninterruptible(
        Effect.gen(function* () {
          const mutationExit = yield* Effect.exit(
            Effect.gen(function* () {
              for (const item of secretMutations) {
                attemptedSecretNames.push(item.name);
                yield* writeOptionalSecret(item.name, item.value);
              }
              return yield* commit;
            }),
          );
          if (mutationExit._tag === "Success") {
            return mutationExit.value;
          }

          const rollbackEntries: Array<{ readonly name: string; readonly detail: string }> = [];
          for (const name of [...new Set(attemptedSecretNames)].reverse()) {
            const res = yield* Effect.exit(
              restoreSecretBytesStrict(name, previousModifiedSecrets.get(name) ?? Option.none()),
            );
            if (res._tag === "Failure") {
              const squashed = Cause.squash(res.cause);
              const detail =
                squashed instanceof Error && squashed.message ? squashed.message : String(squashed);
              rollbackEntries.push({ name, detail: detail.replace(/\s+/gu, " ").trim() });
            }
          }
          if (rollbackEntries.length > 0) {
            const namesAndPunctLen = rollbackEntries.reduce(
              (sum, item) => sum + item.name.length + 5,
              0,
            );
            const remainingBudget = Math.max(0, 390 - failurePrefix.length - namesAndPunctLen);
            const perKeyDetail = Math.floor(remainingBudget / rollbackEntries.length);
            const formatted = rollbackEntries
              .map((item) =>
                perKeyDetail >= 8 && item.detail.length > 0
                  ? `${item.name}(${item.detail.slice(0, perKeyDetail)})`
                  : item.name,
              )
              .join(", ");
            return yield* new WagentRuntimeError({
              reason: `${failurePrefix}${formatted}`.slice(0, 398),
            });
          }
          return yield* Effect.failCause(mutationExit.cause);
        }),
      );
    },
  );

  const eventsPubSub = yield* PubSub.sliding<WagentEvent>(256);
  const botEventsPubSub = yield* PubSub.sliding<WagentBotEvent>(256);
  const channelLock = yield* Semaphore.make(1);
  const configMutationLock = yield* Semaphore.make(1);
  let closing = false;
  let eventSeq = 0;
  let botEventSeq = 0;
  let statusDebounceTimer: ReturnType<typeof setTimeout> | null = null;
  let botStatusDebounceTimer: ReturnType<typeof setTimeout> | null = null;
  let botRegistryRef: BotRegistry | null = null;
  let memoryStoreRef: MemoryStore | null = null;
  let skillStoreRef: SkillStore | null = null;
  const botDeletedHooks = new Set<(botId: string) => Effect.Effect<void, WagentRpcError>>();
  const interactionHub = new InteractionHub();
  const interactionHubRef: InteractionHub = interactionHub;
  let botOrchestratorRef: BotOrchestrator | null = null;
  let botHandoffCoordinatorRef: BotHandoffCoordinator | null = null;
  let t3ProviderEnabledFlag = overrides?.t3ProviderEnabled === true;
  if (overrides?.t3ProviderEnabled === undefined && Option.isSome(serverSettingsOpt)) {
    const initialSettings = yield* serverSettingsOpt.value.getSettings.pipe(
      Effect.orElseSucceed(() => null),
    );
    t3ProviderEnabledFlag = initialSettings?.wagentT3ProviderEnabled === true;
  }
  const isT3ProviderEnabledSync = () => t3ProviderEnabledFlag;
  const readT3ProviderEnabledEffect = (): Effect.Effect<boolean> => {
    if (overrides?.t3ProviderEnabled !== undefined) {
      return Effect.succeed(overrides.t3ProviderEnabled === true);
    }
    if (Option.isNone(serverSettingsOpt)) {
      return Effect.succeed(t3ProviderEnabledFlag);
    }
    return serverSettingsOpt.value.getSettings.pipe(
      Effect.map((settings) => {
        t3ProviderEnabledFlag = settings.wagentT3ProviderEnabled === true;
        return t3ProviderEnabledFlag;
      }),
      Effect.catchCause((cause) => {
        if (Cause.hasInterrupts(cause)) {
          return Effect.interrupt;
        }
        t3ProviderEnabledFlag = false;
        return Effect.succeed(false);
      }),
    );
  };
  const callerActiveBotMap = new Map<string, string>();
  let cachedSecretFlags: {
    readonly kbUrl: string;
    readonly hasTelegramBotToken: boolean;
    readonly hasDeepseekApiKey: boolean;
    readonly hasWkbToken: boolean;
    readonly hasProxyCredentials: boolean;
  } | null = null;
  const cachedChannelSecrets = new Map<string, CachedChannelSecretFlags>();
  const undiciHandles = new Map<string, WagentUndiciFetchHandle>();

  const nextSeq = () => {
    eventSeq += 1;
    return eventSeq;
  };

  const nextBotSeq = () => {
    botEventSeq += 1;
    return botEventSeq;
  };

  const closeAllUndiciHandles = async () => {
    const entries = [...undiciHandles.values()];
    undiciHandles.clear();
    await Promise.allSettled(entries.map((handle) => handle.close()));
  };

  const getUndiciHandle = (proxyUrl: string | undefined): WagentUndiciFetchHandle => {
    const proxyKey = proxyUrl?.trim() ?? "";
    const existing = undiciHandles.get(proxyKey);
    if (existing) {
      return existing;
    }
    if (undiciHandles.size >= MAX_CACHED_UNDICI_HANDLES) {
      const oldestKey = undiciHandles.keys().next().value;
      if (oldestKey !== undefined) {
        const evicted = undiciHandles.get(oldestKey);
        undiciHandles.delete(oldestKey);
        if (evicted) {
          void evicted.close().catch(() => undefined);
        }
      }
    }
    const nextHandle = createWagentUndiciFetch({
      proxyUrl: proxyKey || undefined,
      timeoutMs: 120_000,
      channelTimeoutMs: DEFAULT_CHANNEL_HTTP_TIMEOUT_MS,
    });
    undiciHandles.set(proxyKey, nextHandle);
    return nextHandle;
  };

  const readFlagStrict = (name: string, fallback: boolean) =>
    readSecretBytesStrict(name).pipe(
      Effect.result,
      Effect.flatMap((res) => {
        if (res._tag === "Failure") {
          return Effect.logWarning(
            `WagentService failed to refresh secret flag '${name}'; preserving cached value.`,
            res.failure,
          ).pipe(Effect.as(fallback));
        }
        return Effect.succeed(
          Option.match(res.success, {
            onNone: () => false,
            onSome: (bytes) => decodeNonEmptySecret(bytes) !== undefined,
          }),
        );
      }),
    );

  const refreshChannelSecretFlagsEffect = Effect.fn("WagentService.refreshChannelSecretFlags")(
    function* (channelId: string) {
      const prev = cachedChannelSecrets.get(channelId);
      const hasBotToken = yield* readFlagStrict(
        channelSecretKey(channelId, "bot-token"),
        prev?.hasBotToken ?? false,
      );
      const hasAppSecret = yield* readFlagStrict(
        channelSecretKey(channelId, "app-secret"),
        prev?.hasAppSecret ?? false,
      );
      const hasProxyCredentials = yield* readFlagStrict(
        channelSecretKey(channelId, "proxy-url"),
        prev?.hasProxyCredentials ?? false,
      );
      const flags: CachedChannelSecretFlags = {
        hasBotToken,
        hasAppSecret,
        hasProxyCredentials,
      };
      cachedChannelSecrets.set(channelId, flags);
      return flags;
    },
  );

  const refreshSecretFlagsEffect = Effect.fn("WagentService.refreshSecretFlags")(function* (
    targetKbUrl: string,
  ) {
    const prev = cachedSecretFlags;
    const defaultTgFlags = yield* refreshChannelSecretFlagsEffect(DEFAULT_TELEGRAM_CHANNEL_ID);
    const hasDeepseekApiKey = yield* readFlagStrict(
      SECRET_DEEPSEEK_API_KEY,
      prev?.hasDeepseekApiKey ?? false,
    );
    const hasProxyCredentials = yield* readFlagStrict(
      SECRET_PROXY_URL,
      prev?.hasProxyCredentials ?? false,
    );

    const wkbFallback = prev !== null && prev.kbUrl === targetKbUrl ? prev.hasWkbToken : false;
    const wkbRes = yield* readSecretBytesStrict(SECRET_WKB_TOKEN).pipe(Effect.result);
    let hasWkbToken = wkbFallback;
    if (wkbRes._tag === "Failure") {
      yield* Effect.logWarning(
        `WagentService failed to refresh secret flag '${SECRET_WKB_TOKEN}'; preserving cached value.`,
        wkbRes.failure,
      );
    } else {
      hasWkbToken = Option.match(wkbRes.success, {
        onNone: () => false,
        onSome: (bytes) => {
          const raw = decodeNonEmptySecret(bytes);
          return raw !== undefined
            ? extractBoundWkbToken(raw, targetKbUrl, runtimeRef?.persistedKbUrl ?? null) !==
                undefined
            : false;
        },
      });
    }

    cachedSecretFlags = {
      kbUrl: targetKbUrl,
      hasTelegramBotToken: defaultTgFlags.hasBotToken,
      hasDeepseekApiKey,
      hasWkbToken,
      hasProxyCredentials,
    };
    return cachedSecretFlags;
  });

  // Shared per-run tool quota counters across Direct API and per-call MCP invocations so
  // maxSkillProposalsPerRun (3) and maxDailyNotesPerRun remain enforced for the full active run.
  const botToolRunQuotaState = createBotToolRunQuotaState();

  const buildBotToolCoreForRun = (options: {
    readonly preset: BotToolPreset;
    readonly trust: BotTrustLevel;
    readonly source: WagentDispatchSource;
    readonly botTimezone?: string | undefined;
    readonly allowedTools?: ReadonlySet<BotToolName> | undefined;
    readonly stripControlPlane?: boolean | undefined;
    readonly includeHandoffTool?: boolean | undefined;
    readonly channelTarget?:
      | {
          readonly channelId: string;
          readonly kind: "telegram" | "feishu";
          readonly chatId: string;
          readonly threadId?: string | undefined;
          readonly expectedUserId: string;
        }
      | undefined;
    readonly onSendFile?:
      | ((
          filePath: string,
          caption?: string,
          signal?: AbortSignal,
        ) => Promise<{ readonly fileName: string; readonly bytes: number } | void>)
      | undefined;
    readonly onTaint?: (() => void) | undefined;
  }) => {
    const hasOutboundFileTarget =
      isContainedFileSendSupported() && typeof options.onSendFile === "function";
    const enableHandoffPort =
      botHandoffCoordinatorRef !== null &&
      options.includeHandoffTool === true &&
      (options.allowedTools === undefined || options.allowedTools.has("bot_handoff"));
    return createBotToolCore({
      preset: options.preset,
      trust: options.trust,
      allowedTools: options.allowedTools,
      stripControlPlane: options.stripControlPlane,
      defaultHandoffTimeoutSeconds: botHandoffCoordinatorRef?.limits.defaultRunTimeoutSeconds,
      maxHandoffTimeoutSeconds: botHandoffCoordinatorRef?.limits.maxRunTimeoutSeconds,
      runQuotaState: botToolRunQuotaState,
      onTaint: () => {
        options.onTaint?.();
      },
      interactionTimeoutMs: overrides?.interactionTimeoutOverrideMs,
      ports: {
        librarySearch: async ({ query, limit, signal }) => {
          const result = await runAbortableCallbackPromise(
            library
              .list({ query, limit })
              .pipe(Effect.mapError((err) => new WagentBridgeError("runtime_failed", err.message))),
            signal,
          );
          return result.items.map((item) => ({
            id: item.id,
            title: item.title,
            kind: item.kind,
            snippet: item.snippet || item.notePreview,
            url: item.url,
          }));
        },
        libraryRead: async ({ id, maxChars, signal }) => {
          const result = await runAbortableCallbackPromise(
            library
              .get({
                id,
                maxBodyChars: PositiveInt.make(maxChars),
              })
              .pipe(Effect.mapError((err) => new WagentBridgeError("runtime_failed", err.message))),
            signal,
          );
          return {
            id: result.entry.id,
            title: result.entry.title,
            content: result.entry.body,
            url: result.entry.url,
          };
        },
        intelGetBrief: async ({ category, maxItems, signal }) => {
          if (Option.isNone(intelOpt)) {
            throw new WagentBridgeError("unavailable", "Timely Intel service is unavailable.");
          }
          let validatedCategory: IntelCategory | undefined;
          if (category !== undefined) {
            const parsedCategory = decodeIntelCategory(category);
            if (Option.isNone(parsedCategory)) {
              throw new WagentBridgeError(
                "validation",
                `Unsupported Intel category '${category}'. Expected one of x, paper, hf, blog, custom.`,
              );
            }
            validatedCategory = parsedCategory.value;
          }
          return await runAbortableCallbackPromise(
            intelOpt.value
              .getLatestBriefDigest({
                ...(validatedCategory === undefined ? {} : { category: validatedCategory }),
                maxItems,
              })
              .pipe(Effect.mapError((err) => new WagentBridgeError("runtime_failed", err.message))),
            signal,
          );
        },
        convertToDoc: async ({ source, pdf, signal }) => {
          if (!runtimeRef) {
            throw new WagentBridgeError("unavailable", "Wagent runtime is not initialized.");
          }
          const converted = await runtimeRef.convertToDoc({ source, pdf, signal });
          return {
            title: converted.result.title,
            savedRelativePaths: converted.savedFiles.map((f) => f.relativePath),
            warnings: converted.result.warnings,
          };
        },
        ...(hasOutboundFileTarget
          ? {
              sendFile: async ({ filePath, caption, ctx }) => {
                if (ctx.signal.aborted) {
                  throw new WagentBridgeError("aborted", "File send aborted.");
                }
                const sent = await options.onSendFile!(filePath, caption, ctx.signal);
                return {
                  fileName: sent?.fileName ?? path.basename(filePath),
                  bytes: sent?.bytes ?? 0,
                };
              },
            }
          : {}),
        ...(memoryStoreRef
          ? {
              appendDailyNote: async ({ note, ctx }) => {
                const tz =
                  options.botTimezone ?? botRegistryRef?.getBot(ctx.botId)?.timezone ?? "UTC";
                const tainted = botOrchestratorRef
                  ? botOrchestratorRef.isRunTainted(ctx.runId)
                  : ctx.trust !== "owner";
                return await memoryStoreRef!.appendDailyNote({
                  botId: ctx.botId,
                  timeZone: tz,
                  note,
                  runId: ctx.runId,
                  source: options.source,
                  trust: ctx.trust,
                  tainted,
                });
              },
            }
          : {}),
        askUser: async ({ question, options: askOptions, ctx }) => {
          const { promise } = interactionHubRef.request({
            botId: ctx.botId,
            sessionKey: ctx.sessionKey,
            runId: ctx.runId,
            question,
            options: askOptions,
            channelTarget: options.channelTarget,
            timeoutMs: overrides?.interactionTimeoutOverrideMs,
            signal: ctx.signal,
          });
          const outcome = await promise;
          if (ctx.signal.aborted) {
            throw new WagentBridgeError("aborted", "ask_user aborted.");
          }
          return outcome;
        },
        ...(skillStoreRef
          ? {
              proposeSkill: async ({
                skillId,
                name,
                description,
                triggerHint,
                content,
                rationale,
                ctx,
              }) => {
                const tainted = botOrchestratorRef
                  ? botOrchestratorRef.isRunTainted(ctx.runId)
                  : ctx.trust !== "owner";
                const proposal = await skillStoreRef!.proposeSkill({
                  botId: ctx.botId,
                  skillId,
                  name,
                  description,
                  triggerHint,
                  content,
                  rationale,
                  proposedByRunId: ctx.runId,
                  proposedFromTaintedRun: tainted,
                });
                return {
                  proposalId: proposal.id,
                  skillId: proposal.skillId,
                  contentHash: proposal.contentHash,
                  status: "pending" as const,
                };
              },
            }
          : {}),
        ...(enableHandoffPort
          ? {
              botHandoff: async ({ targetBotId, task, context, runTimeoutSeconds, ctx }) => {
                const coordinator = botHandoffCoordinatorRef;
                if (!coordinator) {
                  throw new WagentBridgeError(
                    "unavailable",
                    "Wagent handoff coordinator is unavailable.",
                  );
                }
                const activeSubrun = coordinator.getActiveSubrunContext(ctx.runId);
                const callerBot = botRegistryRef?.getBot(ctx.botId);
                const callerAllowedTools =
                  activeSubrun?.effectiveTools ??
                  options.allowedTools ??
                  (callerBot ? defaultBaseToolsForBot(callerBot) : new Set<BotToolName>());
                return await coordinator.executeHandoff({
                  targetBotId,
                  task,
                  ...(context !== undefined ? { context } : {}),
                  ...(runTimeoutSeconds !== undefined ? { runTimeoutSeconds } : {}),
                  caller: {
                    rootRunId: activeSubrun?.rootRunId ?? ctx.runId,
                    callerRunId: ctx.runId,
                    callerBotId: activeSubrun?.targetBotId ?? ctx.botId,
                    callerTrust: activeSubrun?.callerTrust ?? ctx.trust,
                    callerToolPreset:
                      activeSubrun?.effectivePreset ?? callerBot?.toolPreset ?? options.preset,
                    callerAllowedTools,
                    depth: activeSubrun?.depth ?? 0,
                    ancestorBotIds: activeSubrun?.ancestorBotIds ?? [ctx.botId],
                    signal: ctx.signal,
                  },
                });
              },
            }
          : {}),
      },
    });
  };

  const buildDirectApiExecutor = (): WagentExecutor =>
    createDirectApiExecutor({
      resolveConnection: async (input): Promise<DirectApiConnection> => {
        const effectiveBotId = input.botId?.trim() || DEFAULT_BOT_ID;
        const effectiveSessionKey = input.sessionKey?.trim() || `bot:${effectiveBotId}:main`;
        const effectiveIsOwnerMain =
          (input.trust ?? "owner") === "owner" &&
          effectiveSessionKey === `bot:${effectiveBotId}:main`;
        const policyCandidate = overrides?.botExecutionPolicy ?? {
          toolPreset: input.botToolPreset ?? ("research" as const),
          brain: (input.botBrain as WagentBotBrainConfig | undefined) ?? {
            kind: "direct_api" as const,
            connectionId: input.config.model.provider.trim(),
            modelId: input.config.model.id.trim(),
            thinking: input.config.model.thinking,
          },
          isOwnerMainSession: effectiveIsOwnerMain,
        };

        let validatedPolicy: WagentBotExecutionPolicy;
        try {
          validatedPolicy = decodeBotExecutionPolicy({
            toolPreset: policyCandidate.toolPreset,
            brain: policyCandidate.brain,
          });
        } catch (error) {
          throw new WagentBridgeError(
            "validation",
            `Invalid Wagent bot execution policy: ${error instanceof Error ? error.message : String(error)}`,
          );
        }

        const policyViolation = validateBotBrainPolicy({
          toolPreset: validatedPolicy.toolPreset,
          brain: validatedPolicy.brain,
          isOwnerMainSession: policyCandidate.isOwnerMainSession,
          t3ProviderEnabled: isT3ProviderEnabledSync(),
        });
        if (policyViolation !== null) {
          throw new WagentBridgeError("validation", policyViolation);
        }
        if (validatedPolicy.brain.kind !== "direct_api") {
          throw new WagentBridgeError(
            "validation",
            "DirectApiExecutor only accepts 'direct_api' brain configurations.",
          );
        }

        const providerRaw = validatedPolicy.brain.connectionId.trim();
        const modelId = validatedPolicy.brain.modelId.trim();
        const thinking = validatedPolicy.brain.thinking ?? input.config.model.thinking;

        if (Option.isSome(serverSettingsOpt) && Option.isSome(secretResolverOpt) && providerRaw) {
          const settingsService = serverSettingsOpt.value;
          const secretResolver = secretResolverOpt.value;
          const resolvedFromSettings = await runAbortableCallbackPromise(
            Effect.gen(function* () {
              const settings = yield* settingsService.getSettings.pipe(
                Effect.orElseSucceed(() => null),
              );
              if (!settings) return null;
              const tgConfig = textGeneratorForSelection(
                settings,
                ProviderInstanceId.make(providerRaw),
              );
              if (!tgConfig || !tgConfig.enabled || tgConfig.kind !== "openaiCompatible") {
                return null;
              }
              const apiKey = yield* requireSettingsSecret(secretResolver, tgConfig.apiKey).pipe(
                Effect.mapError(
                  (cause) =>
                    new WagentBridgeError(
                      "unavailable",
                      `Failed to resolve Text Generator API key: ${cause.message}`,
                    ),
                ),
              );
              return {
                baseUrl: tgConfig.baseUrl,
                apiKey,
                modelId: modelId || "default",
                label: tgConfig.label || providerRaw,
                thinking,
                thinkingMode: "none",
              } satisfies DirectApiConnection;
            }),
            input.signal,
          );
          if (resolvedFromSettings) {
            return resolvedFromSettings;
          }
        }

        if (providerRaw.toLowerCase() === "deepseek") {
          const apiKey = input.secrets.deepseekApiKey?.trim() ?? "";
          if (!apiKey) {
            throw new WagentBridgeError(
              "unavailable",
              "DeepSeek API key is not configured in Wagent settings.",
            );
          }
          const isReasoner = modelId.includes("reasoner") || modelId.includes("v4");
          return {
            baseUrl: "https://api.deepseek.com/v1",
            apiKey,
            modelId: modelId || "deepseek-chat",
            label: "DeepSeek",
            preserveCurrentTurnReasoning: isReasoner,
            thinkingMode: isReasoner ? "deepseek_thinking_param" : "none",
            thinking,
          };
        }

        throw new WagentBridgeError(
          "unavailable",
          `No Direct API connection found for '${providerRaw}'. Configure an OpenAI-compatible Text Generator in Settings or set a DeepSeek API key.`,
        );
      },
      resolveToolCore: (input) => {
        const effectiveBotId = input.botId?.trim() || DEFAULT_BOT_ID;
        const allowedToolNames = input.allowedToolNames as ReadonlySet<BotToolName> | undefined;
        const includeHandoffTool =
          input.stripControlPlane === true
            ? Boolean(allowedToolNames?.has("bot_handoff"))
            : (botRegistryRef?.getBot(effectiveBotId)?.handoffAllowedBotIds.length ?? 0) > 0;
        return buildBotToolCoreForRun({
          preset: overrides?.botExecutionPolicy?.toolPreset ?? input.botToolPreset ?? "research",
          trust: input.trust ?? "owner",
          source: input.source,
          botTimezone: input.botTimezone,
          allowedTools: allowedToolNames,
          stripControlPlane: input.stripControlPlane === true,
          includeHandoffTool,
          channelTarget: input.channelTarget,
          onSendFile: input.callbacks.onSendFile,
          onTaint: input.onTaint,
        });
      },
      fetchImpl: overrides?.directApiFetch
        ? overrides.directApiFetch
        : async (url, init, meta) => {
            const effectiveProxy = runtimeRef
              ? (await runCallbackPromise(readSecretString(SECRET_PROXY_URL))) ||
                runtimeRef.config.proxy
              : undefined;
            const handle = getUndiciHandle(effectiveProxy);
            return handle.fetchDirectApi(url, init, meta);
          },
    });

  const t3ProviderHandle = createT3ProviderExecutor({
    stateDir: wagentStateDir,
    platform: hostPlatform,
    isT3ProviderEnabled: isT3ProviderEnabledSync,
    interactionHub,
    interactionTimeoutMs: overrides?.interactionTimeoutOverrideMs,
    threadLaunch: Option.getOrUndefined(threadLaunchOpt),
    threadManagement: Option.getOrUndefined(threadManagementOpt),
    projects: Option.getOrUndefined(projectsOpt),
    gitWorkflow: Option.getOrUndefined(gitWorkflowOpt),
    runEffect: runCallbackPromise,
  });

  const directApiExecutor = buildDirectApiExecutor();
  const buildRoutedExecutor = (): WagentExecutor => ({
    run: async (input) => {
      if (input.botBrain?.kind === "t3_provider") {
        await t3ProviderHandle.executor.run(input);
        return;
      }
      await directApiExecutor.run(input);
    },
    resetSession: async (sessionId, options) => {
      await directApiExecutor.resetSession?.(sessionId, options);
      if (options?.t3ThreadId) {
        await t3ProviderHandle.executor.resetSession?.(sessionId, options);
      }
    },
    dispose: async () => {
      await Promise.allSettled([
        directApiExecutor.dispose?.(),
        t3ProviderHandle.executor.dispose?.(),
      ]);
    },
  });

  // Production routes direct_api vs t3_provider (gated) safely; legacy agentDir on disk never activates Pi.
  const selectedExecutor: WagentExecutor = overrides?.executor ?? buildRoutedExecutor();

  const resolveExecutionContext = (signal?: AbortSignal) => {
    const effect = configMutationLock.withPermits(1)(
      Effect.gen(function* () {
        const currentConfig = runtime.config;
        const secrets = yield* readSecretsForConfigEffect(currentConfig.kbUrl);
        return {
          config: currentConfig,
          secrets:
            runtime.unmigratedLegacyProxyUrl !== null && secrets.proxyUrl === undefined
              ? { ...secrets, proxyUrl: runtime.unmigratedLegacyProxyUrl }
              : secrets,
        };
      }),
    );
    return signal ? runAbortableCallbackPromise(effect, signal) : runCallbackPromise(effect);
  };

  const runtime = new WagentRuntime({
    stateDir: wagentStateDir,
    homeDir,
    defaultKbDir,
    defaultAgentDir,
    env,
    uvBinary: wkbStatus.uvPath ?? undefined,
    getSecrets: () => runCallbackPromise(readSecretsForConfigEffect(runtime.config.kbUrl)),
    resolveExecutionContext,
    executor: selectedExecutor,
    approvalTimeoutOverrideMs: overrides?.approvalTimeoutOverrideMs,
    wkbExportImpl: overrides?.wkbExportImpl,
  });
  runtimeRef = runtime;

  const botRegistry = new BotRegistry({
    stateDir: wagentStateDir,
    defaultBrain: {
      kind: "direct_api",
      connectionId: runtime.config.model.provider,
      modelId: runtime.config.model.id,
      thinking: runtime.config.model.thinking,
    },
  });
  botRegistryRef = botRegistry;
  const memoryStore = new MemoryStore({ stateDir: wagentStateDir });
  memoryStoreRef = memoryStore;
  const skillStore = new SkillStore({ stateDir: wagentStateDir });
  skillStoreRef = skillStore;
  const topicBindingsStore = new TopicBindingsStore({ stateDir: wagentStateDir });
  const groupRoomStore = new GroupRoomStore({ stateDir: wagentStateDir });
  if (groupRoomStore.ledgerError !== null) {
    yield* Effect.logError(
      "Wagent group-rooms ledger is unreadable or corrupt; entering fail-closed mode",
      { path: path.join(wagentStateDir, "group-rooms.json"), error: groupRoomStore.ledgerError },
    );
  }
  const codingThreadsPath = path.join(wagentStateDir, "coding-threads.json");
  const codingThreadsWriteQueue = new FileWriteQueue();
  const persistedCodingThreadsRaw = yield* fs
    .readFileString(codingThreadsPath)
    .pipe(Effect.orElseSucceed(() => ""));
  const codingThreadsByBot = parsePersistedCodingThreads(persistedCodingThreadsRaw);
  const persistCodingThreads = (): Promise<void> =>
    codingThreadsWriteQueue.enqueue(codingThreadsPath, async () => {
      const byBot: Record<string, ReadonlyArray<WagentCodingThreadLink>> = {};
      for (const [botId, entries] of codingThreadsByBot.entries()) {
        if (entries.length > 0) {
          byBot[botId] = entries.slice(0, MAX_CODING_THREADS_PER_BOT);
        }
      }
      await atomicWriteJson(codingThreadsPath, { version: 1, byBot }, { mode: 0o600 });
    });
  let channelsStoreRef: ChannelsStore | null = null;
  let channelManagerRef: ChannelManager | null = null;

  const authorizeRunPrincipal: NonNullable<BotOrchestratorOptions["authorizeRunPrincipal"]> = ({
    botId,
    sessionKey,
    expectedTrust,
    source,
    principal,
  }) => {
    if (source !== "telegram" && source !== "feishu") {
      return { allowed: true };
    }
    if (!principal || !channelsStoreRef) {
      return { allowed: false, reason: "Missing channel principal or store." };
    }
    const snap = channelsStoreRef.getSnapshot();
    const channel = snap.channels.find((c) => c.id === principal.channelId);
    if (!channel || channel.kind !== principal.kind || !channel.enabled) {
      return {
        allowed: false,
        reason: `Channel '${principal.channelId}' is disabled or deleted.`,
      };
    }
    const userIdStr = principal.userId.trim();
    if (!userIdStr || !channel.allowedUserIds.includes(userIdStr)) {
      return {
        allowed: false,
        reason: `User '${userIdStr}' is no longer in channel '${channel.id}' allowlist.`,
      };
    }
    const currentlyIsOwner = isOwnerIdentityMatch(
      snap.ownerIdentities,
      channel.id,
      channel.kind,
      userIdStr,
    );
    const recomputed = deriveSessionKey({
      botId,
      source,
      channelId: channel.id,
      chatId: principal.chatId,
      threadId: principal.threadId,
      userId: userIdStr,
      isDirectMessage: principal.isDirectMessage,
      isOwner: currentlyIsOwner,
    });
    if (recomputed.trust !== expectedTrust || recomputed.sessionKey !== sessionKey) {
      return {
        allowed: false,
        reason: `Caller trust/session changed (expected ${expectedTrust}/${sessionKey}, now ${recomputed.trust}/${recomputed.sessionKey}).`,
      };
    }
    return { allowed: true };
  };

  const botOrchestrator = new BotOrchestrator({
    stateDir: wagentStateDir,
    botRegistry,
    memoryStore,
    skillStore,
    interactionHub,
    approvalHub: runtime.approvalHub,
    executor: selectedExecutor,
    resolveExecutionContext,
    authorizeRunPrincipal,
    resolveRecoveredDelivery: ({ principal, isStillAuthorized }) => {
      const adapter = channelManagerRef?.getAdapter(principal.channelId);
      if (!adapter?.attachRecoveredRun) return null;
      return adapter.attachRecoveredRun({
        target: {
          chatId: principal.chatId,
          ...(principal.threadId ? { threadId: principal.threadId } : {}),
          ...(principal.replyToMessageId ? { replyToMessageId: principal.replyToMessageId } : {}),
        },
        userId: principal.userId,
        isDirectMessage: principal.isDirectMessage,
        isStillAuthorized,
        onRunRevoked: (runId, listener) => botOrchestrator.onRunRevoked(runId, listener),
      });
    },
    getExportsDir: () => runtime.exportsDir,
    getInboxDir: () => runtime.inboxDir,
    uvBinary: wkbStatus.uvPath ?? undefined,
    approvalTimeoutOverrideMs: overrides?.approvalTimeoutOverrideMs,
    autoRecoverInterrupted: overrides?.autoRecoverInterrupted,
    isT3ProviderEnabled: isT3ProviderEnabledSync,
  });
  botOrchestratorRef = botOrchestrator;

  if (overrides?.t3ProviderEnabled === undefined && Option.isSome(serverSettingsOpt)) {
    yield* serverSettingsOpt.value.streamChanges.pipe(
      Stream.runForEach((nextSettings) =>
        Effect.sync(() => {
          const prev = t3ProviderEnabledFlag;
          const next = nextSettings.wagentT3ProviderEnabled === true;
          t3ProviderEnabledFlag = next;
          if (prev !== next) {
            if (!next) {
              botOrchestrator.revokeUnauthorizedRuns("t3_provider feature flag disabled");
            }
            scheduleCoalescedBotsChanged();
          }
        }),
      ),
      Effect.ignore,
      Effect.forkScoped,
    );
  }

  if (runtime.persistedKbUrl !== null) {
    const canonicalPersisted = canonicalizeWkbEndpointUrl(runtime.persistedKbUrl);
    const legacyWkbSecret = yield* readSecretString(SECRET_WKB_TOKEN);
    if (
      canonicalPersisted !== null &&
      legacyWkbSecret !== undefined &&
      !legacyWkbSecret.startsWith("{")
    ) {
      yield* writeOptionalSecret(
        SECRET_WKB_TOKEN,
        encodeBoundWkbSecret({ token: legacyWkbSecret, kbUrl: canonicalPersisted }),
      ).pipe(Effect.ignore);
    }
  }

  if (runtime.unmigratedLegacyProxyUrl !== null) {
    const legacyProxy = runtime.unmigratedLegacyProxyUrl;
    const existingProxyOpt = yield* readSecretBytesStrict(SECRET_PROXY_URL).pipe(Effect.result);
    if (existingProxyOpt._tag === "Success") {
      const migrateRes = yield* (
        Option.isNone(existingProxyOpt.success)
          ? writeOptionalSecret(SECRET_PROXY_URL, legacyProxy)
          : Effect.void
      ).pipe(Effect.result);
      if (migrateRes._tag === "Success") {
        yield* Effect.tryPromise({
          try: () => runtime.confirmLegacyProxyMigrated(),
          catch: (error) => mapWagentError(error),
        }).pipe(Effect.ignore);
      }
    }
  } else {
    yield* Effect.tryPromise({
      try: () => runtime.flushPendingConfigRewrite(),
      catch: (error) => mapWagentError(error),
    }).pipe(Effect.ignore);
  }

  const channelsStore = new ChannelsStore({
    stateDir: wagentStateDir,
    hostEnvironmentId: resolvedHostEnvId,
  });
  channelsStoreRef = channelsStore;
  const pairingStore = new PairingStore({
    stateDir: wagentStateDir,
    ttlMs: overrides?.pairingTtlMs,
  });
  const messageBus = new MessageBus();

  // One-time migration from legacy `wagent-telegram-bot-token` to Windows-safe `wagent-channel-telegram-default-bot-token`.
  // Runs ONLY while `channelsStore.legacyConfigMigrated === false`; once migrated, a leftover legacy key NEVER resurrects into canonical!
  let hasDefaultTelegramTokenAtBoot = false;
  let legacyTokenCopyFailed = false;
  const alreadyMigratedAtBoot = channelsStore.getSnapshot().legacyConfigMigrated;
  if (alreadyMigratedAtBoot) {
    legacyTelegramTokenFallbackAllowed = false;
    // Sweep any stale legacy token left over from an earlier interrupted delete/migration.
    yield* secretStore.remove(SECRET_LEGACY_TELEGRAM_BOT_TOKEN).pipe(Effect.ignore);
  } else {
    const canonicalTgTokenOpt = yield* readSecretBytesStrict(
      SECRET_DEFAULT_TELEGRAM_BOT_TOKEN,
    ).pipe(Effect.result);
    if (canonicalTgTokenOpt._tag === "Success") {
      if (Option.isSome(canonicalTgTokenOpt.success)) {
        hasDefaultTelegramTokenAtBoot =
          decodeNonEmptySecret(canonicalTgTokenOpt.success.value) !== undefined;
        legacyTelegramTokenFallbackAllowed = false;
        yield* secretStore.remove(SECRET_LEGACY_TELEGRAM_BOT_TOKEN).pipe(Effect.ignore);
      } else {
        const legacyTgTokenOpt = yield* readSecretBytesStrict(
          SECRET_LEGACY_TELEGRAM_BOT_TOKEN,
        ).pipe(Effect.result);
        if (legacyTgTokenOpt._tag === "Success" && Option.isSome(legacyTgTokenOpt.success)) {
          const legacyStr = decodeNonEmptySecret(legacyTgTokenOpt.success.value);
          if (legacyStr !== undefined) {
            hasDefaultTelegramTokenAtBoot = true;
            const migratedWrite = yield* writeOptionalSecret(
              SECRET_DEFAULT_TELEGRAM_BOT_TOKEN,
              legacyStr,
            ).pipe(Effect.result);
            if (migratedWrite._tag === "Success") {
              legacyTelegramTokenFallbackAllowed = false;
              yield* secretStore.remove(SECRET_LEGACY_TELEGRAM_BOT_TOKEN).pipe(Effect.ignore);
            } else {
              legacyTelegramTokenFallbackAllowed = true;
              legacyTokenCopyFailed = true;
            }
          }
        }
      }
    }
  }

  if (!alreadyMigratedAtBoot && !legacyTokenCopyFailed) {
    yield* Effect.tryPromise({
      try: () =>
        channelsStore.migrateLegacyTelegramConfig({
          telegramEnabled: runtime.config.telegramEnabled,
          allowedUserIds: runtime.config.allowedUserIds,
          proxy: runtime.config.proxy,
          hasLegacyBotToken: hasDefaultTelegramTokenAtBoot,
        }),
      catch: (error) => mapWagentError(error),
    }).pipe(Effect.ignore);
  }

  const pendingCleanupsPath = path.join(wagentStateDir, "pending-cleanups.json");
  const pendingCleanupsWriteQueue = new FileWriteQueue();
  let pendingCleanupsLedgerError: string | null = null;
  const pendingBotCleanupIds = new Set<string>();
  const pendingBotHookCleanupIds = new Set<string>();
  const pendingChannelCleanupIds = new Set<string>();

  const pendingCleanupsReadResult = yield* fs
    .readFileString(pendingCleanupsPath)
    .pipe(Effect.result);
  if (pendingCleanupsReadResult._tag === "Failure") {
    const readError = pendingCleanupsReadResult.failure;
    const isNotFound =
      PlatformError.isPlatformError(readError) && readError.reason._tag === "NotFound";
    if (!isNotFound) {
      pendingCleanupsLedgerError = `Failed to read pending-cleanups.json: ${readError.message}`;
    }
  } else {
    const parsed = parsePersistedPendingCleanupsStrict(pendingCleanupsReadResult.success);
    if (!parsed.ok) {
      pendingCleanupsLedgerError = parsed.error;
    } else {
      for (const id of parsed.botIds) pendingBotCleanupIds.add(id);
      for (const id of parsed.botHookIds) pendingBotHookCleanupIds.add(id);
      for (const id of parsed.channelIds) pendingChannelCleanupIds.add(id);
    }
  }
  if (pendingCleanupsLedgerError !== null) {
    yield* Effect.logError(
      "Wagent pending-cleanups ledger is unreadable or corrupt; entering fail-closed mode",
      { path: pendingCleanupsPath, error: pendingCleanupsLedgerError },
    );
  }

  const assertPendingCleanupsLedgerHealthy = (): Effect.Effect<void, WagentRpcError> =>
    pendingCleanupsLedgerError === null
      ? Effect.void
      : Effect.fail(
          new WagentRuntimeError({
            reason:
              `Wagent pending-cleanups ledger is unreadable or corrupt; refusing mutations until repaired (${pendingCleanupsLedgerError})`.slice(
                0,
                398,
              ),
          }),
        );

  const persistPendingCleanups = (): Effect.Effect<void, WagentRpcError> =>
    pendingCleanupsLedgerError !== null
      ? assertPendingCleanupsLedgerHealthy()
      : Effect.tryPromise({
          try: () =>
            pendingCleanupsWriteQueue.enqueue(pendingCleanupsPath, async () => {
              await atomicWriteJson(
                pendingCleanupsPath,
                {
                  version: 1,
                  botIds: [...pendingBotCleanupIds].toSorted(),
                  botHookIds: [...pendingBotHookCleanupIds].toSorted(),
                  channelIds: [...pendingChannelCleanupIds].toSorted(),
                },
                { mode: 0o600 },
              );
            }),
          catch: (error) => mapWagentError(error),
        });

  const botHandoffCoordinator = new BotHandoffCoordinator({
    stateDir: wagentStateDir,
    botRegistry,
    memoryStore,
    skillStore,
    directApiExecutor,
    resolveExecutionContext,
    getExportsDir: () => runtime.exportsDir,
    isBotQuarantined: (botId) =>
      pendingCleanupsLedgerError !== null || pendingBotCleanupIds.has(botId),
    limits: overrides?.handoffLimits,
  });
  botHandoffCoordinatorRef = botHandoffCoordinator;

  const groupRoomRunner = new GroupRoomRunner({
    stateDir: wagentStateDir,
    botRegistry,
    groupRoomStore,
    memoryStore,
    skillStore,
    directApiExecutor,
    resolveExecutionContext,
    getExportsDir: () => runtime.exportsDir,
    isBotQuarantined: (botId) =>
      pendingCleanupsLedgerError !== null || pendingBotCleanupIds.has(botId),
    onRoomChanged: () => {
      if (!closing) {
        forkCallback(emitImmediateBotsChanged().pipe(Effect.ignore));
      }
    },
    maxConcurrentRooms: overrides?.maxConcurrentGroupRooms,
  });

  // Must be invoked while holding `configMutationLock`.
  const runBotCascadeCleanup = Effect.fn("WagentService.runBotCascadeCleanup")(function* (
    botId: string,
  ): Effect.fn.Return<
    { readonly ok: true } | { readonly ok: false; readonly errors: ReadonlyArray<string> }
  > {
    const errors: Array<string> = [];
    yield* Effect.promise(() =>
      Promise.allSettled([
        botHandoffCoordinator.abortForBot(botId, "Bot deleted"),
        groupRoomRunner.abortRoomsForBot(botId, "Member Bot deleted"),
      ]),
    );

    const handoffTargetsExit = yield* Effect.exit(
      Effect.tryPromise({
        try: () => botRegistry.removeHandoffTargetFromAllBots(botId),
        catch: (error) => mapWagentError(error),
      }),
    );
    if (handoffTargetsExit._tag === "Failure") {
      if (Cause.hasInterrupts(handoffTargetsExit.cause)) {
        return yield* Effect.interrupt;
      }
      errors.push(`handoffTargets: ${formatCauseDetail(handoffTargetsExit.cause)}`);
    }

    const groupRoomsExit = yield* Effect.exit(
      Effect.tryPromise({
        try: () => groupRoomStore.removeBotFromAllRooms(botId),
        catch: (error) => mapWagentError(error),
      }),
    );
    if (groupRoomsExit._tag === "Failure") {
      if (Cause.hasInterrupts(groupRoomsExit.cause)) {
        return yield* Effect.interrupt;
      }
      errors.push(`groupRooms: ${formatCauseDetail(groupRoomsExit.cause)}`);
    }
    const bindingsExit = yield* Effect.exit(
      Effect.tryPromise({
        try: () => topicBindingsStore.deleteForBot(botId),
        catch: (error) => mapWagentError(error),
      }),
    );
    if (bindingsExit._tag === "Failure") {
      if (Cause.hasInterrupts(bindingsExit.cause)) {
        return yield* Effect.interrupt;
      }
      errors.push(`topicBindings: ${formatCauseDetail(bindingsExit.cause)}`);
    }

    const removedCoding = codingThreadsByBot.delete(botId);
    const hasCodingFile =
      removedCoding ||
      (yield* fs.exists(codingThreadsPath).pipe(Effect.orElseSucceed(() => false)));
    if (hasCodingFile) {
      const codingExit = yield* Effect.exit(
        Effect.tryPromise({
          try: () => persistCodingThreads(),
          catch: (error) => mapWagentError(error),
        }),
      );
      if (codingExit._tag === "Failure") {
        if (Cause.hasInterrupts(codingExit.cause)) {
          return yield* Effect.interrupt;
        }
        errors.push(`codingThreads: ${formatCauseDetail(codingExit.cause)}`);
      }
    }

    if (Option.isSome(serverBrowserOpt)) {
      const profileExit = yield* Effect.exit(
        serverBrowserOpt.value.clearProfile(wagentBotBrowserProfileId(botId)),
      );
      if (profileExit._tag === "Failure") {
        if (Cause.hasInterrupts(profileExit.cause)) {
          return yield* Effect.interrupt;
        }
        errors.push(`browserProfile: ${formatCauseDetail(profileExit.cause)}`);
      }
    }

    let hookFailed = false;
    for (const hook of botDeletedHooks) {
      const hookExit = yield* Effect.exit(hook(botId));
      if (hookExit._tag === "Failure") {
        if (Cause.hasInterrupts(hookExit.cause)) {
          return yield* Effect.interrupt;
        }
        hookFailed = true;
        errors.push(`botDeletedHook: ${formatCauseDetail(hookExit.cause)}`);
      }
    }
    if (hookFailed) {
      pendingBotHookCleanupIds.add(botId);
      yield* persistPendingCleanups().pipe(Effect.ignore);
    } else if (botDeletedHooks.size === 0 && pendingBotHookCleanupIds.has(botId)) {
      errors.push("botDeletedHook: waiting for cleanup hook registration");
    }

    if (errors.length > 0) {
      return { ok: false as const, errors };
    }

    const removedBot = pendingBotCleanupIds.delete(botId);
    const removedHook = pendingBotHookCleanupIds.delete(botId);
    if (removedBot || removedHook) {
      const persistExit = yield* Effect.exit(persistPendingCleanups());
      if (persistExit._tag === "Failure") {
        if (removedBot) pendingBotCleanupIds.add(botId);
        if (removedHook) pendingBotHookCleanupIds.add(botId);
        if (Cause.hasInterrupts(persistExit.cause)) {
          return yield* Effect.interrupt;
        }
        return {
          ok: false as const,
          errors: [`pendingCleanups: ${formatCauseDetail(persistExit.cause)}`],
        };
      }
    }
    return { ok: true as const };
  });

  // Must be invoked while holding `configMutationLock`.
  const runChannelCascadeCleanup = Effect.fn("WagentService.runChannelCascadeCleanup")(function* (
    channelId: string,
  ): Effect.fn.Return<
    { readonly ok: true } | { readonly ok: false; readonly errors: ReadonlyArray<string> }
  > {
    const errors: Array<string> = [];
    const pairingExit = yield* Effect.exit(
      Effect.tryPromise({
        try: () => pairingStore.removeForChannel(channelId),
        catch: (error) => mapWagentError(error),
      }),
    );
    if (pairingExit._tag === "Failure") {
      if (Cause.hasInterrupts(pairingExit.cause)) {
        return yield* Effect.interrupt;
      }
      errors.push(`pairings: ${formatCauseDetail(pairingExit.cause)}`);
    }

    const bindingsExit = yield* Effect.exit(
      Effect.tryPromise({
        try: () => topicBindingsStore.deleteForChannel(channelId),
        catch: (error) => mapWagentError(error),
      }),
    );
    if (bindingsExit._tag === "Failure") {
      if (Cause.hasInterrupts(bindingsExit.cause)) {
        return yield* Effect.interrupt;
      }
      errors.push(`topicBindings: ${formatCauseDetail(bindingsExit.cause)}`);
    }

    if (errors.length > 0) {
      return { ok: false as const, errors };
    }

    if (pendingChannelCleanupIds.delete(channelId)) {
      const persistExit = yield* Effect.exit(persistPendingCleanups());
      if (persistExit._tag === "Failure") {
        pendingChannelCleanupIds.add(channelId);
        if (Cause.hasInterrupts(persistExit.cause)) {
          return yield* Effect.interrupt;
        }
        return {
          ok: false as const,
          errors: [`pendingCleanups: ${formatCauseDetail(persistExit.cause)}`],
        };
      }
    }
    return { ok: true as const };
  });

  // Startup recovery sweep: finish any cascade cleanups interrupted or failed before restart.
  if (
    pendingCleanupsLedgerError === null &&
    (pendingBotCleanupIds.size > 0 || pendingChannelCleanupIds.size > 0)
  ) {
    yield* configMutationLock.withPermits(1)(
      Effect.gen(function* () {
        for (const botId of Array.from(pendingBotCleanupIds)) {
          if (botRegistry.getBot(botId)) continue;
          const swept = yield* runBotCascadeCleanup(botId);
          if (!swept.ok) {
            yield* Effect.logWarning(
              "Pending Wagent Bot resource cleanup remained incomplete on startup",
              { botId, errors: swept.errors },
            );
          }
        }
        for (const channelId of Array.from(pendingChannelCleanupIds)) {
          if (channelsStore.getChannel(channelId)) continue;
          const swept = yield* runChannelCascadeCleanup(channelId);
          if (!swept.ok) {
            yield* Effect.logWarning(
              "Pending Wagent Channel resource cleanup remained incomplete on startup",
              { channelId, errors: swept.errors },
            );
          }
        }
      }),
    );
  }

  const clearStatusDebounce = () => {
    if (statusDebounceTimer !== null) {
      clearTimeout(statusDebounceTimer);
      statusDebounceTimer = null;
    }
    if (botStatusDebounceTimer !== null) {
      clearTimeout(botStatusDebounceTimer);
      botStatusDebounceTimer = null;
    }
  };

  const publishEvent = (event: WagentEvent) => {
    if (closing) return;
    // PubSub.sliding never blocks; synchronous publish preserves strict monotonic seq ordering.
    PubSub.publishUnsafe(eventsPubSub, event);
  };

  const publishBotEvent = (event: WagentBotEvent) => {
    if (closing) return;
    PubSub.publishUnsafe(botEventsPubSub, event);
  };

  const resolveEffectiveChannelProxyStrict = Effect.fn(
    "WagentService.resolveEffectiveChannelProxyStrict",
  )(function* (channel: StoredChannelConfig) {
    const trimmedProxy = channel.proxy.trim();
    if (!trimmedProxy) {
      return undefined;
    }
    const channelProxyOpt = yield* readSecretBytesStrict(channelSecretKey(channel.id, "proxy-url"));
    if (Option.isSome(channelProxyOpt)) {
      const decoded = decodeNonEmptySecret(channelProxyOpt.value);
      if (decoded !== undefined) {
        const redactedMatch = yield* Effect.try({
          try: () => sanitizeProxyUrl(decoded).redacted === trimmedProxy,
          catch: () => false,
        }).pipe(Effect.orElseSucceed(() => false));
        if (redactedMatch) {
          return decoded;
        }
      }
    }
    if (channel.id === DEFAULT_TELEGRAM_CHANNEL_ID) {
      const globalProxyOpt = yield* readSecretBytesStrict(SECRET_PROXY_URL);
      if (Option.isSome(globalProxyOpt)) {
        const globalRaw = decodeNonEmptySecret(globalProxyOpt.value);
        if (globalRaw !== undefined) {
          const redactedMatch = yield* Effect.try({
            try: () => sanitizeProxyUrl(globalRaw).redacted === trimmedProxy,
            catch: () => false,
          }).pipe(Effect.orElseSucceed(() => false));
          if (redactedMatch) {
            return globalRaw;
          }
        }
      }
    }
    return trimmedProxy;
  });

  const callerBotSelectionKey = (input: {
    readonly channelId: string;
    readonly kind: "telegram" | "feishu";
    readonly chatId: string;
    readonly threadId?: string | undefined;
    readonly userId: string;
  }): string =>
    `${input.channelId}:${input.kind}:${input.chatId}:${input.threadId ?? ""}:${input.userId}`;

  const canCallerUseBot = (
    bot: StoredBotConfig,
    ctx: { readonly isOwner: boolean; readonly isDirectMessage: boolean },
  ): boolean => {
    if (!bot.enabled) return false;
    if (bot.toolPreset === "research") return true;
    return ctx.isOwner && ctx.isDirectMessage;
  };

  const pruneStaleCallerBotSelections = () => {
    for (const [key, botId] of callerActiveBotMap.entries()) {
      const bot = botRegistry.getBot(botId);
      if (!bot || !bot.enabled) {
        callerActiveBotMap.delete(key);
      }
    }
  };

  const resolveCallerActiveBot = (input: {
    readonly channelId: string;
    readonly kind: "telegram" | "feishu";
    readonly chatId: string;
    readonly threadId?: string | undefined;
    readonly userId: string;
    readonly isDirectMessage: boolean;
  }): {
    readonly botId: string;
    readonly isOwner: boolean;
    readonly boundProjectId?: string | undefined;
    readonly topicBinding?: StoredTopicBinding | null | undefined;
  } => {
    const channelSnap = channelsStore.getSnapshot();
    const ch = channelSnap.channels.find((c) => c.id === input.channelId);
    const defaultBotId = ch?.defaultBotId ?? DEFAULT_BOT_ID;
    const isOwner = isOwnerIdentityMatch(
      channelSnap.ownerIdentities,
      input.channelId,
      input.kind,
      input.userId,
    );
    const topicBinding = topicBindingsStore.resolve({
      channelId: input.channelId,
      chatId: input.chatId,
      threadId: input.threadId,
    });
    const resolveEffectiveBoundProject = (bot: StoredBotConfig | undefined): string | undefined => {
      if (
        !topicBinding?.projectId ||
        !isOwner ||
        !input.isDirectMessage ||
        !bot ||
        !bot.enabled ||
        bot.id !== topicBinding.botId ||
        bot.toolPreset !== "full" ||
        bot.brain.kind !== "t3_provider"
      ) {
        return undefined;
      }
      return bot.allowedProjectIds.includes(topicBinding.projectId)
        ? topicBinding.projectId
        : undefined;
    };

    const key = callerBotSelectionKey(input);
    const selectedId = callerActiveBotMap.get(key);
    if (selectedId) {
      const selectedBot = botRegistry.getBot(selectedId);
      if (
        selectedBot &&
        canCallerUseBot(selectedBot, { isOwner, isDirectMessage: input.isDirectMessage })
      ) {
        const boundProjectId = resolveEffectiveBoundProject(selectedBot);
        return {
          botId: selectedBot.id,
          isOwner,
          ...(boundProjectId !== undefined ? { boundProjectId } : {}),
          topicBinding,
        };
      }
      callerActiveBotMap.delete(key);
    }

    if (topicBinding) {
      const boundBot = botRegistry.getBot(topicBinding.botId);
      if (boundBot) {
        const boundProjectId = resolveEffectiveBoundProject(boundBot);
        return {
          botId: boundBot.id,
          isOwner,
          ...(boundProjectId !== undefined ? { boundProjectId } : {}),
          topicBinding,
        };
      }
    }

    return { botId: defaultBotId, isOwner, topicBinding };
  };

  const bindTopicForCaller = async (
    input: {
      readonly channelId: string;
      readonly kind: "telegram" | "feishu";
      readonly chatId: string;
      readonly threadId?: string | undefined;
      readonly userId: string;
      readonly isDirectMessage: boolean;
    },
    rawBotId: string,
    rawProjectId?: string | undefined,
  ): Promise<{ readonly ok: boolean; readonly message: string }> => {
    const targetBotId = rawBotId.trim().toLowerCase();
    if (!targetBotId) {
      return { ok: false, message: "用法：/bind <botId> [projectId]（先发送 /bots 查看可用列表）" };
    }
    const trimmedProjectId = rawProjectId?.trim() || undefined;
    try {
      const outcome = await runCallbackPromise(
        configMutationLock.withPermits(1)(
          Effect.gen(function* () {
            if (pendingCleanupsLedgerError !== null) {
              return {
                ok: false as const,
                message: "⛔ Wagent 清理账本损坏或不可读，已拒绝修改话题绑定，请先修复后重启。",
              };
            }
            const channelSnap = channelsStore.getSnapshot();
            if (
              pendingChannelCleanupIds.has(input.channelId) ||
              !channelsStore.getChannel(input.channelId)
            ) {
              return {
                ok: false as const,
                message: `❌ 通道 '${input.channelId}' 不存在或已被删除。`,
              };
            }
            const isOwner = isOwnerIdentityMatch(
              channelSnap.ownerIdentities,
              input.channelId,
              input.kind,
              input.userId,
            );
            if (!isOwner) {
              return { ok: false as const, message: "⛔ 仅 Owner 可修改话题绑定。" };
            }
            if (pendingBotCleanupIds.has(targetBotId)) {
              return {
                ok: false as const,
                message: `❌ Bot '${targetBotId}' 正在清理资源，暂不可绑定。`,
              };
            }
            const bot = botRegistry.getBot(targetBotId);
            if (!bot) {
              return {
                ok: false as const,
                message: `❌ 未找到 Bot '${targetBotId}'。发送 /bots 查看可用列表。`,
              };
            }
            if (!bot.enabled) {
              return { ok: false as const, message: `⛔ Bot '${bot.id}' 已停用。` };
            }
            if (!canCallerUseBot(bot, { isOwner: true, isDirectMessage: input.isDirectMessage })) {
              return {
                ok: false as const,
                message: `⛔ Bot '${bot.id}'（${bot.toolPreset}）仅限 Owner 私聊使用，不可绑定到群聊话题。`,
              };
            }
            if (trimmedProjectId !== undefined) {
              if (!input.isDirectMessage) {
                return {
                  ok: false as const,
                  message: "⛔ 项目编码绑定仅限 Owner 私聊会话使用。",
                };
              }
              if (bot.toolPreset !== "full" || bot.brain.kind !== "t3_provider") {
                return {
                  ok: false as const,
                  message: `⛔ Bot '${bot.id}' 未启用 full + T3 Provider 引擎，无法绑定编码项目。`,
                };
              }
              const liveT3Enabled = yield* readT3ProviderEnabledEffect();
              if (!liveT3Enabled) {
                return {
                  ok: false as const,
                  message: "⛔ T3 Provider 引擎开关当前未开启，无法绑定编码项目。",
                };
              }
              if (
                isWagentBotProjectId(trimmedProjectId) ||
                !bot.allowedProjectIds.includes(trimmedProjectId)
              ) {
                return {
                  ok: false as const,
                  message: `⛔ 项目 '${trimmedProjectId}' 不在 Bot '${bot.id}' 的允许编码项目列表中，请先在桌面端授权。`,
                };
              }
              let resolvedWorkspaceRoot: string | undefined;
              if (Option.isSome(projectsOpt)) {
                const found = yield* projectsOpt.value
                  .getById(ProjectId.make(trimmedProjectId))
                  .pipe(Effect.orElseSucceed(() => Option.none()));
                if (Option.isNone(found)) {
                  return {
                    ok: false as const,
                    message: `❌ 未找到项目 '${trimmedProjectId}'（可能已被删除）。`,
                  };
                }
                resolvedWorkspaceRoot = found.value.workspaceRoot;
              }
              if (yield* isScratchProjectIdEffect(trimmedProjectId, resolvedWorkspaceRoot)) {
                return {
                  ok: false as const,
                  message: `⛔ Scratch 项目不可绑定为 Bot 编码项目。`,
                };
              }
            }
            yield* Effect.tryPromise({
              try: () =>
                topicBindingsStore.upsert({
                  binding: {
                    channelId: input.channelId,
                    chatId: input.chatId,
                    threadId: input.threadId,
                    botId: bot.id,
                    projectId: trimmedProjectId ?? null,
                  },
                }),
              catch: (error) => mapWagentError(error),
            });
            callerActiveBotMap.delete(callerBotSelectionKey(input));
            return {
              ok: true as const,
              botName: bot.name,
              botId: bot.id,
              toolPreset: bot.toolPreset,
            };
          }),
        ),
      );
      if (!outcome.ok) {
        return outcome;
      }
      forkCallback(emitImmediateBotsChanged().pipe(Effect.ignore));
      const scopeLabel = input.threadId ? `话题 ${input.threadId}` : "当前会话";
      const projectSuffix = trimmedProjectId ? `\n编码项目：${trimmedProjectId}` : "";
      return {
        ok: true,
        message: `✅ 已将${scopeLabel}绑定至 Bot：${outcome.botName} (${outcome.botId}) [${outcome.toolPreset}]${projectSuffix}`,
      };
    } catch (error) {
      return {
        ok: false,
        message: `❌ 绑定失败：${error instanceof Error ? error.message : String(error)}`,
      };
    }
  };

  const unbindTopicForCaller = async (input: {
    readonly channelId: string;
    readonly kind: "telegram" | "feishu";
    readonly chatId: string;
    readonly threadId?: string | undefined;
    readonly userId: string;
  }): Promise<{ readonly ok: boolean; readonly message: string }> => {
    try {
      const bindingId = buildTopicBindingId(input.channelId, input.chatId, input.threadId);
      const outcome = await runCallbackPromise(
        configMutationLock.withPermits(1)(
          Effect.gen(function* () {
            if (pendingCleanupsLedgerError !== null) {
              return {
                ok: false as const,
                message: "⛔ Wagent 清理账本损坏或不可读，已拒绝修改话题绑定，请先修复后重启。",
              };
            }
            const channelSnap = channelsStore.getSnapshot();
            if (
              pendingChannelCleanupIds.has(input.channelId) ||
              !channelsStore.getChannel(input.channelId)
            ) {
              return {
                ok: false as const,
                message: `❌ 通道 '${input.channelId}' 不存在或已被删除。`,
              };
            }
            const isOwner = isOwnerIdentityMatch(
              channelSnap.ownerIdentities,
              input.channelId,
              input.kind,
              input.userId,
            );
            if (!isOwner) {
              return { ok: false as const, message: "⛔ 仅 Owner 可解除话题绑定。" };
            }
            const deleted = yield* Effect.tryPromise({
              try: () => topicBindingsStore.delete({ bindingId }),
              catch: (error) => mapWagentError(error),
            });
            return { ok: true as const, deleted: deleted.deleted };
          }),
        ),
      );
      if (!outcome.ok) {
        return outcome;
      }
      if (outcome.deleted) {
        forkCallback(emitImmediateBotsChanged().pipe(Effect.ignore));
        return { ok: true, message: "✅ 已解除当前话题绑定，将恢复使用通道默认 Bot。" };
      }
      return { ok: true, message: "当前话题尚未设置绑定。" };
    } catch (error) {
      return {
        ok: false,
        message: `❌ 解绑失败：${error instanceof Error ? error.message : String(error)}`,
      };
    }
  };

  const describeTopicForCaller = (input: {
    readonly channelId: string;
    readonly kind: "telegram" | "feishu";
    readonly chatId: string;
    readonly threadId?: string | undefined;
    readonly userId: string;
    readonly isDirectMessage: boolean;
  }): string => {
    const resolved = resolveCallerActiveBot(input);
    const bot = botRegistry.getBot(resolved.botId);
    const lines: Array<string> = [
      `当前路由 Bot：${bot?.name ?? resolved.botId} (${resolved.botId})${bot ? ` [${bot.toolPreset}]` : ""}`,
    ];
    if (resolved.topicBinding) {
      const scopeDesc = resolved.topicBinding.threadId ? "当前话题精确绑定" : "会话级绑定";
      lines.push(`话题绑定：${scopeDesc} → ${resolved.topicBinding.botId}`);
      if (resolved.boundProjectId) {
        lines.push(`绑定编码项目：${resolved.boundProjectId}`);
      } else if (resolved.topicBinding.projectId && resolved.isOwner) {
        lines.push(
          `⚠️ 绑定项目 '${resolved.topicBinding.projectId}' 当前未生效（需 Owner 私聊 + 已授权项目）。`,
        );
      }
    } else {
      lines.push("话题绑定：无（使用通道默认或 /use 临时切换）");
    }
    if (resolved.isOwner && input.isDirectMessage) {
      const recentCoding = (codingThreadsByBot.get(resolved.botId) ?? []).slice(0, 3);
      if (recentCoding.length > 0) {
        lines.push("", "🔗 最近跨项目编码线程（可在 T3 Code 接管）：");
        for (const item of recentCoding) {
          const branchTag = item.branch ? ` [${item.branch}]` : "";
          lines.push(`• ${item.title}${branchTag}: ${item.resumeUrl}`);
        }
      }
    }
    return lines.join("\n");
  };

  const formatCallerAvailableBots = (input: {
    readonly channelId: string;
    readonly kind: "telegram" | "feishu";
    readonly chatId: string;
    readonly threadId?: string | undefined;
    readonly userId: string;
    readonly isDirectMessage: boolean;
  }): string => {
    const { botId: activeBotId, isOwner } = resolveCallerActiveBot(input);
    const available = botRegistry
      .listBots()
      .filter((bot) => canCallerUseBot(bot, { isOwner, isDirectMessage: input.isDirectMessage }));
    if (available.length === 0) {
      return "当前没有可用的 Bot。";
    }
    const lines = ["可用 Bot 列表（发送 /use <botId> 切换）："];
    for (const bot of available) {
      const marker = bot.id === activeBotId ? "✓ " : "• ";
      const desc = bot.description.trim() ? `: ${bot.description.trim()}` : "";
      lines.push(`${marker}${bot.id} (${bot.name}) [${bot.toolPreset}]${desc}`);
    }
    return lines.join("\n");
  };

  const selectCallerActiveBot = (
    input: {
      readonly channelId: string;
      readonly kind: "telegram" | "feishu";
      readonly chatId: string;
      readonly threadId?: string | undefined;
      readonly userId: string;
      readonly isDirectMessage: boolean;
    },
    rawBotId: string,
  ): { readonly ok: boolean; readonly message: string } => {
    const targetBotId = rawBotId.trim().toLowerCase();
    if (!targetBotId) {
      return { ok: false, message: "用法：/use <botId>（先发送 /bots 查看可用列表）" };
    }
    const channelSnap = channelsStore.getSnapshot();
    const isOwner = isOwnerIdentityMatch(
      channelSnap.ownerIdentities,
      input.channelId,
      input.kind,
      input.userId,
    );
    const bot = botRegistry.getBot(targetBotId);
    if (!bot) {
      return { ok: false, message: `❌ 未找到 Bot '${targetBotId}'。发送 /bots 查看可用列表。` };
    }
    if (!bot.enabled) {
      return { ok: false, message: `⛔ Bot '${bot.id}' 已停用。` };
    }
    if (!canCallerUseBot(bot, { isOwner, isDirectMessage: input.isDirectMessage })) {
      return {
        ok: false,
        message: `⛔ 当前会话无权切换到 Bot '${bot.id}'（${bot.toolPreset} 仅限 Owner 私聊使用）。`,
      };
    }
    const key = callerBotSelectionKey(input);
    callerActiveBotMap.delete(key);
    callerActiveBotMap.set(key, bot.id);
    while (callerActiveBotMap.size > MAX_CALLER_BOT_SELECTIONS) {
      const oldestKey = callerActiveBotMap.keys().next().value;
      if (oldestKey === undefined) break;
      callerActiveBotMap.delete(oldestKey);
    }
    return {
      ok: true,
      message: `✅ 已切换当前会话至 Bot：${bot.name} (${bot.id}) [${bot.toolPreset}]`,
    };
  };

  const formatChannelSummaryStatus = (targetBotId: string): string => {
    const pendingCount = runtime.approvalHub.listPending().length;
    const bot = botRegistry.getBot(targetBotId);
    const modelLabel = bot
      ? bot.brain.kind === "direct_api"
        ? `${bot.brain.connectionId}/${bot.brain.modelId}`
        : `t3_provider/${String((bot.brain.modelSelection as { readonly model?: unknown }).model ?? "default")}`
      : `${runtime.config.model.provider}/${runtime.config.model.id}`;
    return `Bot: ${bot?.name ?? targetBotId} (${targetBotId})\n模型: ${modelLabel}\n工作区: ${runtime.config.workspace}\n待确认删除: ${pendingCount}`;
  };

  const channelManager = new ChannelManager({
    stateDir: wagentStateDir,
    channelsStore,
    pairingStore,
    messageBus,
    onHealthChange: () => {
      scheduleCoalescedStatusChanged();
    },
    resolveChannelRuntime: async (channelConfig) => {
      if (channelConfig.kind === "feishu") {
        const appIdRaw = channelConfig.appId?.trim() ?? "";
        const secretOutcome = await runCallbackPromise(
          Effect.gen(function* () {
            const secretKey = channelSecretKey(channelConfig.id, "app-secret");
            const res = yield* readSecretBytesStrict(secretKey).pipe(Effect.result);
            if (res._tag === "Failure") {
              yield* Effect.logWarning(
                `WagentService failed to read appSecret for Feishu channel '${channelConfig.id}'; preserving existing channel state.`,
                res.failure,
              );
              return { kind: "preserve_existing" as const };
            }
            const secret = Option.match(res.success, {
              onNone: () => undefined as string | undefined,
              onSome: decodeNonEmptySecret,
            });
            if (!secret) {
              return { kind: "missing_secret" as const };
            }
            return { kind: "ok" as const, appSecret: secret };
          }),
        );

        if (secretOutcome.kind === "preserve_existing") {
          return { kind: "preserve_existing" };
        }
        if (secretOutcome.kind === "missing_secret" || !appIdRaw) {
          return { kind: "unready", status: "stopped", lastError: null };
        }

        let validatedAppId: string;
        try {
          validatedAppId = validateFeishuAppId(appIdRaw);
        } catch (error) {
          return {
            kind: "unready",
            status: "error",
            lastError: error instanceof Error ? error.message : String(error),
          };
        }

        const feishuDomain: FeishuDomain = channelConfig.feishuDomain ?? "feishu";
        const fingerprint = await sha256Hex(
          JSON.stringify({
            kind: channelConfig.kind,
            appId: validatedAppId,
            appSecret: secretOutcome.appSecret,
            feishuDomain,
          }),
        );
        const channelId = channelConfig.id;

        return {
          kind: "ready",
          fingerprint,
          createAdapter: (onHealthChange) => {
            const feishuPort = overrides?.feishuFactory
              ? overrides.feishuFactory({
                  channelId,
                  appId: validatedAppId,
                  appSecret: secretOutcome.appSecret,
                  domain: feishuDomain,
                })
              : new FeishuClient({
                  appId: validatedAppId,
                  appSecret: secretOutcome.appSecret,
                  domain: feishuDomain,
                });

            return new FeishuChannel({
              channelId,
              feishu: feishuPort,
              approvalHub: runtime.approvalHub,
              interactionHub,
              pairingStore,
              messageBus,
              cardKitThrottleMs: overrides?.feishuCardKitThrottleMs,
              fallbackThrottleMs: overrides?.feishuFallbackThrottleMs,
              streamingRenewIntervalMs: overrides?.feishuStreamingRenewIntervalMs,
              eventDedupTtlMs: overrides?.feishuEventDedupTtlMs,
              onHealthChange,
              onPairingChange: () => {
                scheduleCoalescedStatusChanged();
              },
              runtime: {
                getAllowedUserIds: () => channelsStore.getChannel(channelId)?.allowedUserIds ?? [],
                getApproverUserIds: () =>
                  channelsStore.getChannel(channelId)?.approverUserIds ?? [],
                getDmPolicy: () => channelsStore.getChannel(channelId)?.dmPolicy ?? "pairing",
                getGroupPolicy: () =>
                  channelsStore.getChannel(channelId)?.groupPolicy ?? "disabled",
                getStreamMode: () => channelsStore.getChannel(channelId)?.streamMode ?? "edit",
                getInboxDir: () => runtime.inboxDir,
                getSummaryStatus: (ctx) => {
                  const targetBotId = ctx
                    ? resolveCallerActiveBot({
                        channelId,
                        kind: "feishu",
                        chatId: ctx.chatId,
                        threadId: ctx.threadId,
                        userId: ctx.openId,
                        isDirectMessage: ctx.isDirectMessage,
                      }).botId
                    : (channelsStore.getChannel(channelId)?.defaultBotId ?? DEFAULT_BOT_ID);
                  return formatChannelSummaryStatus(targetBotId);
                },
                listAvailableBots: (ctx) =>
                  formatCallerAvailableBots({
                    channelId,
                    kind: "feishu",
                    chatId: ctx.chatId,
                    threadId: ctx.threadId,
                    userId: ctx.openId,
                    isDirectMessage: ctx.isDirectMessage,
                  }),
                selectActiveBot: (ctx, botId) =>
                  selectCallerActiveBot(
                    {
                      channelId,
                      kind: "feishu",
                      chatId: ctx.chatId,
                      threadId: ctx.threadId,
                      userId: ctx.openId,
                      isDirectMessage: ctx.isDirectMessage,
                    },
                    botId,
                  ),
                bindTopic: (ctx, botId, projectId) =>
                  bindTopicForCaller(
                    {
                      channelId,
                      kind: "feishu",
                      chatId: ctx.chatId,
                      threadId: ctx.threadId,
                      userId: ctx.openId,
                      isDirectMessage: ctx.isDirectMessage,
                    },
                    botId,
                    projectId,
                  ),
                unbindTopic: (ctx) =>
                  unbindTopicForCaller({
                    channelId,
                    kind: "feishu",
                    chatId: ctx.chatId,
                    threadId: ctx.threadId,
                    userId: ctx.openId,
                  }),
                describeTopic: (ctx) =>
                  describeTopicForCaller({
                    channelId,
                    kind: "feishu",
                    chatId: ctx.chatId,
                    threadId: ctx.threadId,
                    userId: ctx.openId,
                    isDirectMessage: ctx.isDirectMessage,
                  }),
                dispatchFromFeishu: ({
                  prompt,
                  chatId,
                  openId,
                  threadId,
                  replyToMessageId,
                  isDirectMessage,
                  onFile,
                  onProgress,
                }) => {
                  const dm = isDirectMessage !== false;
                  const { botId, isOwner, boundProjectId } = resolveCallerActiveBot({
                    channelId,
                    kind: "feishu",
                    chatId,
                    threadId,
                    userId: openId,
                    isDirectMessage: dm,
                  });
                  const queued = botOrchestrator.enqueue({
                    botId,
                    prompt,
                    source: "feishu",
                    channelId,
                    chatId,
                    threadId,
                    replyToMessageId,
                    userId: openId,
                    isDirectMessage: dm,
                    isOwner,
                    ...(boundProjectId !== undefined ? { boundProjectId } : {}),
                    channelTarget: {
                      channelId,
                      kind: "feishu",
                      chatId,
                      ...(threadId ? { threadId } : {}),
                      ...(replyToMessageId ? { replyToMessageId } : {}),
                      expectedUserId: openId,
                    },
                    onFile,
                    onProgress,
                  });
                  return { runId: queued.run.id, completed: queued.completed };
                },
                saveUrl: async ({ url, pdf, signal }) => {
                  const converted = await runtime.convertToDoc({ source: url, pdf, signal });
                  return {
                    title: converted.result.title,
                    savedRelativePaths: converted.savedFiles.map((f) => f.relativePath),
                    warnings: converted.result.warnings,
                  };
                },
                abortActive: async (ctx) => {
                  if (!ctx) return botOrchestrator.abort();
                  const { botId, isOwner } = resolveCallerActiveBot({
                    channelId,
                    kind: "feishu",
                    chatId: ctx.chatId,
                    threadId: ctx.threadId,
                    userId: ctx.openId,
                    isDirectMessage: ctx.isDirectMessage,
                  });
                  const route = deriveSessionKey({
                    botId,
                    source: "feishu",
                    channelId,
                    chatId: ctx.chatId,
                    threadId: ctx.threadId,
                    userId: ctx.openId,
                    isDirectMessage: ctx.isDirectMessage,
                    isOwner,
                  });
                  return botOrchestrator.abort({
                    botId: route.botId,
                    sessionKey: route.sessionKey,
                  });
                },
                resetSession: async (ctx) => {
                  if (!ctx) {
                    const defaultBotId =
                      channelsStore.getChannel(channelId)?.defaultBotId ?? DEFAULT_BOT_ID;
                    await botOrchestrator.resetSession({ botId: defaultBotId });
                    return;
                  }
                  const { botId, isOwner } = resolveCallerActiveBot({
                    channelId,
                    kind: "feishu",
                    chatId: ctx.chatId,
                    threadId: ctx.threadId,
                    userId: ctx.openId,
                    isDirectMessage: ctx.isDirectMessage,
                  });
                  const route = deriveSessionKey({
                    botId,
                    source: "feishu",
                    channelId,
                    chatId: ctx.chatId,
                    threadId: ctx.threadId,
                    userId: ctx.openId,
                    isDirectMessage: ctx.isDirectMessage,
                    isOwner,
                  });
                  await botOrchestrator.resetSession({
                    botId: route.botId,
                    sessionKey: route.sessionKey,
                  });
                },
                isRunAuthorized: (runId) => botOrchestrator.isRunStillAuthorized(runId),
                onRunRevoked: (runId, listener) => botOrchestrator.onRunRevoked(runId, listener),
              },
            });
          },
        };
      }

      const tokenAndProxy = await runCallbackPromise(
        Effect.gen(function* () {
          const tokenKey = channelSecretKey(channelConfig.id, "bot-token");
          const tokenRes = yield* readSecretBytesStrict(tokenKey).pipe(Effect.result);
          if (tokenRes._tag === "Failure") {
            yield* Effect.logWarning(
              `WagentService failed to read token for channel '${channelConfig.id}'; preserving existing channel state.`,
              tokenRes.failure,
            );
            return { kind: "preserve_existing" as const };
          }
          let token = Option.match(tokenRes.success, {
            onNone: () => undefined as string | undefined,
            onSome: decodeNonEmptySecret,
          });
          if (
            !token &&
            channelConfig.id === DEFAULT_TELEGRAM_CHANNEL_ID &&
            legacyTelegramTokenFallbackAllowed
          ) {
            const legacyRes = yield* readSecretBytesStrict(SECRET_LEGACY_TELEGRAM_BOT_TOKEN).pipe(
              Effect.result,
            );
            if (legacyRes._tag === "Failure") {
              return { kind: "preserve_existing" as const };
            }
            token = Option.match(legacyRes.success, {
              onNone: () => undefined as string | undefined,
              onSome: decodeNonEmptySecret,
            });
          }
          if (!token) {
            return { kind: "missing_token" as const };
          }

          const proxyRes = yield* resolveEffectiveChannelProxyStrict(channelConfig).pipe(
            Effect.result,
          );
          if (proxyRes._tag === "Failure") {
            yield* Effect.logWarning(
              `WagentService failed to read proxy credentials for channel '${channelConfig.id}'; preserving existing channel state.`,
              proxyRes.failure,
            );
            return { kind: "preserve_existing" as const };
          }
          return {
            kind: "ok" as const,
            token,
            proxyUrl: proxyRes.success,
          };
        }),
      );

      if (tokenAndProxy.kind === "preserve_existing") {
        return { kind: "preserve_existing" };
      }
      if (tokenAndProxy.kind === "missing_token") {
        return { kind: "unready", status: "stopped", lastError: null };
      }

      let validatedProxy: string | null = null;
      try {
        validatedProxy = validateHttpProxyUrl(tokenAndProxy.proxyUrl);
      } catch (error) {
        return {
          kind: "unready",
          status: "error",
          lastError: error instanceof Error ? error.message : String(error),
        };
      }

      const fingerprint = await sha256Hex(
        JSON.stringify({
          kind: channelConfig.kind,
          token: tokenAndProxy.token,
          proxyUrl: validatedProxy ?? "",
        }),
      );

      const channelId = channelConfig.id;
      const effectiveProxy = validatedProxy ?? undefined;

      return {
        kind: "ready",
        fingerprint,
        createAdapter: (onHealthChange) => {
          const channelFetch: typeof fetch = async (inputUrl, init) => {
            const handle = getUndiciHandle(effectiveProxy);
            return handle.fetchChannel(String(inputUrl), init);
          };
          const telegramPort = overrides?.telegramFactory
            ? overrides.telegramFactory(tokenAndProxy.token, {
                channelId,
                proxyUrl: effectiveProxy,
              })
            : new TelegramClient(tokenAndProxy.token, { fetchImpl: channelFetch });

          return new TelegramChannel({
            channelId,
            telegram: telegramPort,
            approvalHub: runtime.approvalHub,
            interactionHub,
            pairingStore,
            messageBus,
            progressThrottleMs: overrides?.progressThrottleMs,
            onHealthChange,
            onPairingChange: () => {
              scheduleCoalescedStatusChanged();
            },
            runtime: {
              getAllowedUserIds: () => {
                const current = channelsStore.getChannel(channelId);
                return current ? parseTelegramNumericIds(current.allowedUserIds) : [];
              },
              getApproverUserIds: () => {
                const current = channelsStore.getChannel(channelId);
                return current ? parseTelegramNumericIds(current.approverUserIds) : [];
              },
              getDmPolicy: () => channelsStore.getChannel(channelId)?.dmPolicy ?? "pairing",
              getGroupPolicy: () => channelsStore.getChannel(channelId)?.groupPolicy ?? "disabled",
              getStreamMode: () => channelsStore.getChannel(channelId)?.streamMode ?? "edit",
              getInboxDir: () => runtime.inboxDir,
              getSummaryStatus: (ctx) => {
                const targetBotId = ctx
                  ? resolveCallerActiveBot({
                      channelId,
                      kind: "telegram",
                      chatId: String(ctx.chatId),
                      threadId: ctx.threadId,
                      userId: String(ctx.userId),
                      isDirectMessage: ctx.isDirectMessage,
                    }).botId
                  : (channelsStore.getChannel(channelId)?.defaultBotId ?? DEFAULT_BOT_ID);
                return formatChannelSummaryStatus(targetBotId);
              },
              listAvailableBots: (ctx) =>
                formatCallerAvailableBots({
                  channelId,
                  kind: "telegram",
                  chatId: String(ctx.chatId),
                  threadId: ctx.threadId,
                  userId: String(ctx.userId),
                  isDirectMessage: ctx.isDirectMessage,
                }),
              selectActiveBot: (ctx, botId) =>
                selectCallerActiveBot(
                  {
                    channelId,
                    kind: "telegram",
                    chatId: String(ctx.chatId),
                    threadId: ctx.threadId,
                    userId: String(ctx.userId),
                    isDirectMessage: ctx.isDirectMessage,
                  },
                  botId,
                ),
              bindTopic: (ctx, botId, projectId) =>
                bindTopicForCaller(
                  {
                    channelId,
                    kind: "telegram",
                    chatId: String(ctx.chatId),
                    threadId: ctx.threadId,
                    userId: String(ctx.userId),
                    isDirectMessage: ctx.isDirectMessage,
                  },
                  botId,
                  projectId,
                ),
              unbindTopic: (ctx) =>
                unbindTopicForCaller({
                  channelId,
                  kind: "telegram",
                  chatId: String(ctx.chatId),
                  threadId: ctx.threadId,
                  userId: String(ctx.userId),
                }),
              describeTopic: (ctx) =>
                describeTopicForCaller({
                  channelId,
                  kind: "telegram",
                  chatId: String(ctx.chatId),
                  threadId: ctx.threadId,
                  userId: String(ctx.userId),
                  isDirectMessage: ctx.isDirectMessage,
                }),
              dispatchFromTelegram: ({
                prompt,
                chatId,
                userId,
                threadId,
                isDirectMessage,
                onFile,
                onProgress,
              }) => {
                const dm = isDirectMessage !== false;
                const userIdStr = String(userId ?? chatId);
                const { botId, isOwner, boundProjectId } = resolveCallerActiveBot({
                  channelId,
                  kind: "telegram",
                  chatId: String(chatId),
                  threadId,
                  userId: userIdStr,
                  isDirectMessage: dm,
                });
                const queued = botOrchestrator.enqueue({
                  botId,
                  prompt,
                  source: "telegram",
                  channelId,
                  chatId: String(chatId),
                  threadId,
                  userId: userIdStr,
                  isDirectMessage: dm,
                  isOwner,
                  ...(boundProjectId !== undefined ? { boundProjectId } : {}),
                  channelTarget: {
                    channelId,
                    kind: "telegram",
                    chatId: String(chatId),
                    ...(threadId ? { threadId } : {}),
                    expectedUserId: userIdStr,
                  },
                  onFile,
                  onProgress,
                });
                return { runId: queued.run.id, completed: queued.completed };
              },
              abortActive: async (ctx) => {
                if (!ctx) return botOrchestrator.abort();
                const userIdStr = String(ctx.userId);
                const { botId, isOwner } = resolveCallerActiveBot({
                  channelId,
                  kind: "telegram",
                  chatId: String(ctx.chatId),
                  threadId: ctx.threadId,
                  userId: userIdStr,
                  isDirectMessage: ctx.isDirectMessage,
                });
                const route = deriveSessionKey({
                  botId,
                  source: "telegram",
                  channelId,
                  chatId: String(ctx.chatId),
                  threadId: ctx.threadId,
                  userId: userIdStr,
                  isDirectMessage: ctx.isDirectMessage,
                  isOwner,
                });
                return botOrchestrator.abort({ botId: route.botId, sessionKey: route.sessionKey });
              },
              resetSession: async (ctx) => {
                if (!ctx) {
                  const defaultBotId =
                    channelsStore.getChannel(channelId)?.defaultBotId ?? DEFAULT_BOT_ID;
                  await botOrchestrator.resetSession({ botId: defaultBotId });
                  return;
                }
                const userIdStr = String(ctx.userId);
                const { botId, isOwner } = resolveCallerActiveBot({
                  channelId,
                  kind: "telegram",
                  chatId: String(ctx.chatId),
                  threadId: ctx.threadId,
                  userId: userIdStr,
                  isDirectMessage: ctx.isDirectMessage,
                });
                const route = deriveSessionKey({
                  botId,
                  source: "telegram",
                  channelId,
                  chatId: String(ctx.chatId),
                  threadId: ctx.threadId,
                  userId: userIdStr,
                  isDirectMessage: ctx.isDirectMessage,
                  isOwner,
                });
                await botOrchestrator.resetSession({
                  botId: route.botId,
                  sessionKey: route.sessionKey,
                });
              },
              isRunAuthorized: (runId) => botOrchestrator.isRunStillAuthorized(runId),
              onRunRevoked: (runId, listener) => botOrchestrator.onRunRevoked(runId, listener),
            },
          });
        },
      };
    },
  });
  channelManagerRef = channelManager;

  const buildStatusSync = (seqOverride?: number): WagentStatusResult => {
    const snapshot = runtime.getSnapshotSync();
    const defaultMain = botOrchestrator.getSessionSnapshot(
      DEFAULT_BOT_ID,
      `bot:${DEFAULT_BOT_ID}:main`,
    );
    const channelsSnap = channelsStore.getSnapshot();
    const defaultTg = channelsSnap.channels.find((ch) => ch.id === DEFAULT_TELEGRAM_CHANNEL_ID);
    const defaultTgFlags = cachedChannelSecrets.get(DEFAULT_TELEGRAM_CHANNEL_ID);
    const secretFlags = cachedSecretFlags ?? {
      kbUrl: snapshot.config.kbUrl,
      hasTelegramBotToken: false,
      hasDeepseekApiKey: false,
      hasWkbToken: false,
      hasProxyCredentials: false,
    };
    const projectedAllowedIds = defaultTg ? parseTelegramNumericIds(defaultTg.allowedUserIds) : [];
    const configView: WagentConfigView = {
      workspace: snapshot.config.workspace,
      model: { ...snapshot.config.model },
      kbUrl: snapshot.config.kbUrl,
      kbDir: snapshot.config.kbDir,
      confirmTimeoutSec: snapshot.config.confirmTimeoutSec,
      telegramEnabled: defaultTg?.enabled ?? false,
      allowedUserIds: projectedAllowedIds,
      proxy: defaultTg?.proxy || snapshot.config.proxy,
      agentDir: snapshot.config.agentDir,
      hasTelegramBotToken: defaultTgFlags?.hasBotToken ?? secretFlags.hasTelegramBotToken,
      hasDeepseekApiKey: secretFlags.hasDeepseekApiKey,
      hasWkbToken: secretFlags.hasWkbToken,
      hasProxyCredentials:
        secretFlags.hasProxyCredentials || Boolean(defaultTgFlags?.hasProxyCredentials),
      channelsRevision: channelsSnap.revision,
    };
    return {
      seq: seqOverride ?? eventSeq,
      running: defaultMain.running,
      sessionId: defaultMain.sessionId,
      activeRun: defaultMain.activeRun ? toLegacyRunRecord(defaultMain.activeRun) : null,
      queuedRuns: defaultMain.queuedRuns.map(toLegacyRunRecord),
      recentRuns: defaultMain.recentRuns.map(toLegacyRunRecord),
      pendingApprovals: [...runtime.approvalHub.listPending()],
      exports: [...snapshot.exports],
      config: configView,
      telegramConnected: channelManager.hasRunningChannel("telegram"),
      agentDirReady: snapshot.agentDirReady,
      kbDirReady: snapshot.kbDirReady,
    } satisfies WagentStatusResult;
  };

  const buildBotsSnapshotSync = (seqOverride?: number, redactIds = false): WagentBotsSnapshot => {
    const botsSnap = botRegistry.getSnapshot();
    const sessions: Array<WagentBotSessionSnapshot> = [];
    for (const bot of botsSnap.bots) {
      for (const s of botOrchestrator.listBotSessions(bot.id)) {
        sessions.push(toContractBotSession(s, redactIds));
      }
    }
    return {
      seq: seqOverride ?? botEventSeq,
      botRevision: botsSnap.revision,
      bots: botsSnap.bots.map(toContractBotRecord),
      sessions,
      pendingInteractions: interactionHub
        .listPending()
        .map((i) => toContractInteraction(i, redactIds)),
      pendingApprovals: [...runtime.approvalHub.listPending()],
      t3ProviderEnabled: isT3ProviderEnabledSync(),
    };
  };

  function scheduleCoalescedStatusChanged() {
    if (closing || statusDebounceTimer !== null) return;
    statusDebounceTimer = setTimeout(() => {
      statusDebounceTimer = null;
      if (closing) return;
      const seq = nextSeq();
      const nextStatus = buildStatusSync(seq);
      PubSub.publishUnsafe(eventsPubSub, {
        type: "status_changed",
        seq,
        status: nextStatus,
      });
    }, 150);
    statusDebounceTimer.unref?.();
  }

  function scheduleCoalescedBotsChanged() {
    if (closing || botStatusDebounceTimer !== null) return;
    botStatusDebounceTimer = setTimeout(() => {
      botStatusDebounceTimer = null;
      if (closing) return;
      const seq = nextBotSeq();
      const snap = buildBotsSnapshotSync(seq, false);
      publishBotEvent({ type: "bots_changed", seq, snapshot: snap });
    }, 150);
    botStatusDebounceTimer.unref?.();
  }

  const emitImmediateBotsChanged = () =>
    Effect.sync(() => {
      if (botStatusDebounceTimer !== null) {
        clearTimeout(botStatusDebounceTimer);
        botStatusDebounceTimer = null;
      }
      const seq = nextBotSeq();
      const snap = buildBotsSnapshotSync(seq, false);
      publishBotEvent({ type: "bots_changed", seq, snapshot: snap });
      return snap;
    });

  const emitImmediateStatusChanged = () =>
    Effect.sync(() => {
      if (statusDebounceTimer !== null) {
        clearTimeout(statusDebounceTimer);
        statusDebounceTimer = null;
      }
      const seq = nextSeq();
      const nextStatus = buildStatusSync(seq);
      PubSub.publishUnsafe(eventsPubSub, { type: "status_changed", seq, status: nextStatus });
      return nextStatus;
    });

  const buildStatus = Effect.fn("WagentService.buildStatus")(function* (options?: {
    readonly refreshSecrets?: boolean | undefined;
  }) {
    yield* Effect.tryPromise({
      try: () => runtime.refreshExports(),
      catch: (error) => mapWagentError(error),
    });
    if (
      options?.refreshSecrets === true ||
      cachedSecretFlags === null ||
      cachedSecretFlags.kbUrl !== runtime.config.kbUrl
    ) {
      yield* refreshSecretFlagsEffect(runtime.config.kbUrl);
    }
    return yield* Effect.sync(() => buildStatusSync());
  });

  const syncChannelsEffect = channelLock.withPermits(1)(
    Effect.tryPromise({
      try: () => channelManager.syncChannels(),
      catch: (error) => mapWagentError(error),
    }).pipe(Effect.ignore),
  );

  const handleBridgeEvent = (event: WagentBridgeEvent) => {
    if (closing) return;
    if (event.type === "status_changed") {
      scheduleCoalescedStatusChanged();
    }
  };

  const handleOrchestratorEvent = (event: BotOrchestratorEvent) => {
    if (closing) return;
    const isDefaultMain =
      event.botId === DEFAULT_BOT_ID && event.sessionKey === `bot:${DEFAULT_BOT_ID}:main`;

    if (event.type === "bot_state_changed") {
      scheduleCoalescedBotsChanged();
      if (isDefaultMain) {
        scheduleCoalescedStatusChanged();
      }
      return;
    }

    const botSeq = nextBotSeq();
    switch (event.type) {
      case "run_started":
        publishBotEvent({
          type: "run_started",
          seq: botSeq,
          botId: event.botId,
          sessionKey: event.sessionKey,
          run: toContractBotRun(event.run, false),
        });
        if (isDefaultMain) {
          publishEvent({
            type: "run_started",
            seq: nextSeq(),
            run: toLegacyRunRecord(event.run),
          });
        }
        return;
      case "run_step":
        publishBotEvent({
          type: "run_step",
          seq: botSeq,
          botId: event.botId,
          sessionKey: event.sessionKey,
          runId: event.runId,
          step: { ...event.step },
        });
        if (isDefaultMain) {
          publishEvent({
            type: "run_step",
            seq: nextSeq(),
            runId: event.runId,
            step: { ...event.step },
          });
        }
        return;
      case "run_finished":
        botToolRunQuotaState.dailyNotesByRun.delete(event.run.id);
        botToolRunQuotaState.skillProposalsByRun.delete(event.run.id);
        botHandoffCoordinator.releaseRootRunTree(event.run.id);
        publishBotEvent({
          type: "run_finished",
          seq: botSeq,
          botId: event.botId,
          sessionKey: event.sessionKey,
          run: toContractBotRun(event.run, false),
        });
        if (isDefaultMain) {
          publishEvent({
            type: "run_finished",
            seq: nextSeq(),
            run: toLegacyRunRecord(event.run),
          });
        }
        return;
      case "session_reset":
        publishBotEvent({
          type: "session_reset",
          seq: botSeq,
          botId: event.botId,
          sessionKey: event.sessionKey,
          sessionId: event.sessionId,
        });
        if (isDefaultMain) {
          publishEvent({
            type: "session_reset",
            seq: nextSeq(),
            sessionId: event.sessionId,
          });
        }
        return;
      case "interaction_requested":
      case "interaction_resolved":
        publishBotEvent({
          type: event.type,
          seq: botSeq,
          botId: event.botId,
          sessionKey: event.sessionKey,
          interaction: toContractInteraction(event.interaction, false),
        });
        return;
      case "approval_requested":
      case "approval_resolved":
        publishBotEvent({
          type: event.type,
          seq: botSeq,
          botId: event.botId,
          sessionKey: event.sessionKey,
          approval: { ...event.approval },
        });
        // Global pending approvals are always mirrored to the legacy stream.
        publishEvent({
          type: event.type,
          seq: nextSeq(),
          approval: { ...event.approval },
        });
        return;
    }
  };

  const unsubscribeRuntime = runtime.subscribe(handleBridgeEvent);
  const unsubscribeOrchestrator = botOrchestrator.subscribe(handleOrchestratorEvent);

  yield* Effect.tryPromise({
    try: () => runtime.refreshExports(),
    catch: (error) => mapWagentError(error),
  }).pipe(Effect.ignore);
  yield* refreshSecretFlagsEffect(runtime.config.kbUrl);
  for (const ch of channelsStore.getSnapshot().channels) {
    yield* refreshChannelSecretFlagsEffect(ch.id);
  }
  // Start & subscribe all enabled IM channels BEFORE recovery so recovered runs attach live delivery and never miss ask_user prompts.
  yield* syncChannelsEffect;
  yield* Effect.tryPromise({
    try: () => botOrchestrator.recoverInterruptedRuns(),
    catch: (error) => mapWagentError(error),
  }).pipe(Effect.ignore);

  // Registered AFTER FiberSet.make so LIFO teardown runs ordered shutdown BEFORE FiberSet interrupts callbacks:
  // 1) stop all channel ingress, 2) dispose orchestrator & runtime, 3) flush outbound deliveries & leases, 4) close HTTP dispatchers.
  yield* Effect.addFinalizer(() =>
    Effect.gen(function* () {
      closing = true;
      clearStatusDebounce();
      yield* Effect.promise(() => channelManager.stopAllIngress()).pipe(Effect.ignore);
      unsubscribeOrchestrator();
      unsubscribeRuntime();
      yield* Effect.promise(() => botHandoffCoordinator.dispose()).pipe(Effect.ignore);
      yield* Effect.promise(() => groupRoomRunner.dispose()).pipe(Effect.ignore);
      yield* Effect.promise(() => botOrchestrator.dispose({ graceMs: 3_000 })).pipe(Effect.ignore);
      yield* Effect.promise(() => runtime.dispose({ graceMs: 3_000 })).pipe(Effect.ignore);
      yield* Effect.promise(() => channelManager.flushAndStopAll({ graceMs: 2_000 })).pipe(
        Effect.ignore,
      );
      yield* Effect.promise(() => closeAllUndiciHandles()).pipe(Effect.ignore);
    }),
  );

  const buildChannelRecordView = (
    channel: StoredChannelConfig,
    redactIds: boolean,
  ): WagentChannelRecord => {
    const health = channelManager.getHealth(channel.id);
    const flags = cachedChannelSecrets.get(channel.id) ?? {
      hasBotToken: false,
      hasAppSecret: false,
      hasProxyCredentials: false,
    };
    const globalProxyFallback =
      channel.id === DEFAULT_TELEGRAM_CHANNEL_ID &&
      channel.proxy.length > 0 &&
      Boolean(cachedSecretFlags?.hasProxyCredentials);
    return {
      id: channel.id,
      kind: channel.kind,
      label: channel.label,
      enabled: channel.enabled,
      defaultBotId: channel.defaultBotId,
      hostEnvironmentId: channel.hostEnvironmentId,
      allowedUserIds: redactIds
        ? channel.allowedUserIds.map(redactImIdentifier)
        : [...channel.allowedUserIds],
      approverUserIds: redactIds
        ? channel.approverUserIds.map(redactImIdentifier)
        : [...channel.approverUserIds],
      proxy: channel.proxy,
      ...(channel.appId !== undefined
        ? { appId: redactIds ? redactImIdentifier(channel.appId) : channel.appId }
        : {}),
      ...(channel.feishuDomain !== undefined ? { feishuDomain: channel.feishuDomain } : {}),
      dmPolicy: channel.dmPolicy,
      groupPolicy: channel.groupPolicy,
      streamMode: channel.streamMode,
      status: health.status,
      lastError: health.lastError
        ? redactFeishuSecrets(redactTelegramSecrets(health.lastError)).slice(0, 500)
        : null,
      hasBotToken: flags.hasBotToken,
      hasAppSecret: flags.hasAppSecret,
      hasProxyCredentials: flags.hasProxyCredentials || globalProxyFallback,
      updatedAt: channel.updatedAt,
    };
  };

  const getStatus: WagentService["Service"]["getStatus"] = Effect.fn("WagentService.getStatus")(
    function* (options) {
      const raw = yield* buildStatus({ refreshSecrets: true });
      return options?.redactImIdentifiers === true ? redactStatusImIdentifiers(raw) : raw;
    },
  );
  const status: WagentService["Service"]["status"] = getStatus();

  const getBotsSnapshot: WagentService["Service"]["getBotsSnapshot"] = Effect.fn(
    "WagentService.getBotsSnapshot",
  )(function* (options) {
    return yield* Effect.sync(() =>
      buildBotsSnapshotSync(undefined, options?.redactImIdentifiers === true),
    );
  });

  const send: WagentService["Service"]["send"] = Effect.fn("WagentService.send")(
    function* (input, options) {
      const botId = input.botId ?? DEFAULT_BOT_ID;
      const source = options?.source ?? "ui";
      if (source === "mcp") {
        const targetBot = botRegistry.getBot(botId);
        if (!targetBot) {
          return yield* new WagentValidationError({
            reason: `Bot '${botId}' does not exist.`,
          });
        }
        if (!targetBot.enabled) {
          return yield* new WagentValidationError({
            reason: `Bot '${botId}' is disabled.`,
          });
        }
        if (!targetBot.allowMcpDispatch) {
          return yield* new WagentValidationError({
            reason: `Bot '${botId}' does not allow MCP dispatch (allowMcpDispatch=false).`,
          });
        }
      }
      const queued = yield* Effect.try({
        try: () =>
          botOrchestrator.enqueue({
            botId,
            prompt: input.prompt,
            source,
          }),
        catch: (error) => mapWagentError(error),
      });

      if (options?.awaitCompletion) {
        const finished = yield* Effect.tryPromise({
          try: () => queued.completed,
          catch: (error) => mapWagentError(error),
        });
        return { run: toLegacyRunRecord(finished) };
      }
      return { run: toLegacyRunRecord(queued.run) };
    },
  );

  const abort: WagentService["Service"]["abort"] = Effect.fn("WagentService.abort")(
    function* (input) {
      const aborted = yield* Effect.tryPromise({
        try: async () => {
          const stopped = botOrchestrator.abort({
            botId: input.botId,
            sessionKey: input.sessionKey,
            runId: input.runId,
          });
          if (stopped) return true;
          return await runtime.abort(input.runId);
        },
        catch: (error) => mapWagentError(error),
      });
      return { aborted };
    },
  );

  const newSession: WagentService["Service"]["newSession"] = Effect.tryPromise({
    try: () =>
      botOrchestrator.resetSession({
        botId: DEFAULT_BOT_ID,
        sessionKey: `bot:${DEFAULT_BOT_ID}:main`,
      }),
    catch: (error) => mapWagentError(error),
  }).pipe(
    Effect.map(({ sessionId }) => ({ sessionId })),
    Effect.withSpan("WagentService.newSession"),
  );

  const decideApproval: WagentService["Service"]["decideApproval"] = Effect.fn(
    "WagentService.decideApproval",
  )(function* (input) {
    const approval = yield* Effect.try({
      try: () => runtime.decideApproval(input.approvalId, input.allow, "ui"),
      catch: (error) => mapWagentError(error, { approvalId: input.approvalId }),
    });
    return { approval };
  });

  const answerInteraction: WagentService["Service"]["answerInteraction"] = Effect.fn(
    "WagentService.answerInteraction",
  )(function* (input) {
    const resolved = yield* Effect.try({
      try: () =>
        interactionHub.resolveFromUi({
          interactionId: input.interactionId,
          answer: input.answer,
          optionId: input.optionId,
        }),
      catch: (error) => mapWagentError(error),
    });
    return { interaction: toContractInteraction(resolved, false) };
  });

  const importExportToLibrary: WagentService["Service"]["importExportToLibrary"] = Effect.fn(
    "WagentService.importExportToLibrary",
  )(function* (input) {
    const resolved = yield* Effect.tryPromise({
      try: () => runtime.resolveExportFile(input.relativePath),
      catch: (error) => mapWagentError(error, { relativePath: input.relativePath }),
    });

    const tags = input.tags && input.tags.length > 0 ? [...input.tags] : ["wagent"];

    if (resolved.file.kind === "pdf") {
      const bytes = yield* fs.readFile(resolved.absolutePath).pipe(
        Effect.mapError(
          (cause) =>
            new WagentRuntimeError({
              reason:
                `Failed to read exported PDF '${resolved.file.relativePath}': ${cause.message}`.slice(
                  0,
                  400,
                ),
            }),
        ),
      );
      const entry = yield* library
        .uploadPdfStream({
          fileName: resolved.file.name,
          chunks: (async function* () {
            yield Uint8Array.from(bytes);
          })(),
          ...(input.title === undefined ? {} : { title: input.title }),
          tags,
        })
        .pipe(
          Effect.mapError(
            (error) =>
              new WagentRuntimeError({
                reason: `Failed to import PDF into Research Library: ${error.message}`.slice(
                  0,
                  400,
                ),
              }),
          ),
        );
      return { entry, exportFile: resolved.file };
    }

    if (resolved.file.kind === "markdown" || resolved.file.kind === "text") {
      const content = yield* fs.readFileString(resolved.absolutePath).pipe(
        Effect.mapError(
          (cause) =>
            new WagentRuntimeError({
              reason:
                `Failed to read exported document '${resolved.file.relativePath}': ${cause.message}`.slice(
                  0,
                  400,
                ),
            }),
        ),
      );
      const entry = yield* library
        .importTextFile({
          fileName: resolved.file.name,
          content,
          ...(input.title === undefined ? {} : { title: input.title }),
          tags,
        })
        .pipe(
          Effect.mapError(
            (error) =>
              new WagentRuntimeError({
                reason: `Failed to import document into Research Library: ${error.message}`.slice(
                  0,
                  400,
                ),
              }),
          ),
        );
      return { entry, exportFile: resolved.file };
    }

    return yield* new WagentValidationError({
      reason: `Export '${resolved.file.name}' is not a PDF, Markdown, or plain-text file.`,
    });
  });

  const convertToDoc: WagentService["Service"]["convertToDoc"] = Effect.fn(
    "WagentService.convertToDoc",
  )(function* (input) {
    const converted = yield* Effect.tryPromise({
      try: (signal) =>
        runtime.convertToDoc({
          source: input.source,
          pdf: input.pdf,
          signal,
        }),
      catch: (error) => mapWagentError(error),
    });
    return {
      title: converted.result.title,
      inferredKind: converted.result.inferredKind,
      warnings: [...converted.result.warnings],
      savedFiles: [...converted.savedFiles],
    };
  });

  const botsQuery: WagentService["Service"]["botsQuery"] = Effect.fn("WagentService.botsQuery")(
    function* (input, options) {
      const redactIds = options?.redactImIdentifiers === true;
      if (input.action === "listChannels") {
        const snap = channelsStore.getSnapshot();
        for (const ch of snap.channels) {
          yield* refreshChannelSecretFlagsEffect(ch.id);
        }
        const ownerIdentities: Array<WagentOwnerIdentity> = snap.ownerIdentities.map(
          (identity) => ({
            channelId: identity.channelId,
            kind: identity.kind,
            userId: redactIds ? redactImIdentifier(identity.userId) : identity.userId,
            ...(identity.dmChatId !== undefined
              ? {
                  dmChatId: redactIds ? redactImIdentifier(identity.dmChatId) : identity.dmChatId,
                }
              : {}),
          }),
        );
        return {
          action: "listChannels",
          revision: snap.revision,
          hostEnvironmentId: channelsStore.hostEnvironmentId,
          ownerIdentities,
          channels: snap.channels.map((ch) => buildChannelRecordView(ch, redactIds)),
        } satisfies WagentBotsQueryResult;
      }

      if (input.action === "listPendingPairings") {
        const rawPairings = pairingStore.listPending(input.channelId);
        const pairings: Array<WagentPendingPairingRecord> = rawPairings.map((p) => ({
          id: p.id,
          channelId: p.channelId,
          kind: p.kind,
          userId: redactIds ? redactImIdentifier(p.userId) : p.userId,
          ...(p.username !== undefined
            ? { username: redactIds ? redactImIdentifier(p.username) : p.username }
            : {}),
          chatId: redactIds ? redactImIdentifier(p.chatId) : p.chatId,
          createdAt: p.createdAt,
          expiresAt: p.expiresAt,
        }));
        return {
          action: "listPendingPairings",
          pairings,
        } satisfies WagentBotsQueryResult;
      }

      if (input.action === "listBots") {
        const snap = botRegistry.getSnapshot();
        const t3ProviderEnabled = yield* readT3ProviderEnabledEffect();
        return {
          action: "listBots",
          revision: snap.revision,
          bots: snap.bots.map(toContractBotRecord),
          t3ProviderEnabled,
        } satisfies WagentBotsQueryResult;
      }

      if (input.action === "getBotDetail") {
        const snap = botRegistry.getSnapshot();
        const t3ProviderEnabled = yield* readT3ProviderEnabledEffect();
        const bot = snap.bots.find((b) => b.id === input.botId);
        if (!bot) {
          return yield* new WagentValidationError({
            reason: `Bot '${input.botId}' does not exist.`,
          });
        }
        const emptyDoc = {
          content: "",
          hash: "",
          bytes: 0,
          exists: false,
          updatedAt: null,
        };
        const [soul, memory, dailyNotes] = redactIds
          ? [
              emptyDoc,
              emptyDoc,
              [] as ReadonlyArray<{
                readonly date: string;
                readonly bytes: number;
                readonly archived: boolean;
                readonly updatedAt: string;
              }>,
            ]
          : yield* Effect.tryPromise({
              try: () =>
                Promise.all([
                  memoryStore.readSoul(bot.id),
                  memoryStore.readMemory(bot.id),
                  memoryStore.listDailyNotes(bot.id, {
                    includeArchived: input.includeArchivedNotes,
                  }),
                ]),
              catch: (error) => mapWagentError(error),
            });
        const sessions = botOrchestrator
          .listBotSessions(bot.id)
          .map((s) => toContractBotSession(s, redactIds));
        const pendingInteractions = interactionHub
          .listPending({ botId: bot.id })
          .map((i) => toContractInteraction(i, redactIds));
        return {
          action: "getBotDetail",
          revision: snap.revision,
          bot: toContractBotRecord(bot),
          soul,
          memory,
          dailyNotes: [...dailyNotes],
          sessions,
          pendingInteractions,
          codingThreads: redactIds ? [] : [...(codingThreadsByBot.get(bot.id) ?? [])],
          t3ProviderEnabled,
        } satisfies WagentBotsQueryResult;
      }

      if (input.action === "getDailyNote") {
        if (redactIds) {
          return yield* new WagentValidationError({
            reason: "Reading private bot daily notes requires Owner settings scope.",
          });
        }
        const bot = botRegistry.getBot(input.botId);
        if (!bot) {
          return yield* new WagentValidationError({
            reason: `Bot '${input.botId}' does not exist.`,
          });
        }
        const archived = input.archived === true;
        const doc = yield* Effect.tryPromise({
          try: () => memoryStore.readDailyNote(bot.id, input.date, { archived }),
          catch: (error) => mapWagentError(error),
        });
        return {
          action: "getDailyNote",
          botId: bot.id,
          date: input.date,
          archived,
          doc,
        } satisfies WagentBotsQueryResult;
      }

      if (input.action === "getBotsSnapshot") {
        return {
          action: "getBotsSnapshot",
          snapshot: buildBotsSnapshotSync(undefined, redactIds),
        } satisfies WagentBotsQueryResult;
      }

      if (input.action === "listSkills") {
        if (redactIds) {
          return yield* new WagentValidationError({
            reason: "Reading private bot skills requires Owner settings scope.",
          });
        }
        const bot = botRegistry.getBot(input.botId);
        if (!bot) {
          return yield* new WagentValidationError({
            reason: `Bot '${input.botId}' does not exist.`,
          });
        }
        const skillsSnap = yield* Effect.tryPromise({
          try: () => skillStore.listBotSkills(bot.id),
          catch: (error) => mapWagentError(error),
        });
        return {
          action: "listSkills",
          botId: bot.id,
          revision: skillsSnap.revision,
          skills: [...skillsSnap.skills],
          proposals: [...skillsSnap.proposals],
        } satisfies WagentBotsQueryResult;
      }

      if (input.action === "listTopicBindings") {
        const listed = yield* Effect.try({
          try: () =>
            topicBindingsStore.list({
              botId: input.botId,
              channelId: input.channelId,
            }),
          catch: (error) => mapWagentError(error),
        });
        return {
          action: "listTopicBindings",
          revision: listed.revision,
          bindings: listed.bindings.map((entry) => toContractTopicBinding(entry, redactIds)),
        } satisfies WagentBotsQueryResult;
      }

      if (input.action === "listAssignableProjects") {
        if (redactIds || Option.isNone(projectsOpt)) {
          return {
            action: "listAssignableProjects",
            projects: [],
          } satisfies WagentBotsQueryResult;
        }
        const shells = yield* projectsOpt.value
          .listShells()
          .pipe(Effect.mapError((error) => new WagentRuntimeError({ reason: error.message })));
        const projects: Array<WagentAssignableProject> = [];
        for (const shell of shells) {
          if (isWagentBotProjectId(shell.id)) continue;
          if (yield* isScratchProjectIdEffect(shell.id, shell.workspaceRoot)) continue;
          projects.push({
            id: shell.id,
            title: shell.title,
            workspaceRoot: shell.workspaceRoot,
          });
        }
        return {
          action: "listAssignableProjects",
          projects,
        } satisfies WagentBotsQueryResult;
      }

      if (input.action === "listRoutines") {
        return yield* new WagentUnavailableError({
          reason: "WagentRoutineService is required to query routines.",
        });
      }

      if (input.action === "listGroupRooms") {
        if (redactIds) {
          return yield* new WagentValidationError({
            reason: "Reading private GroupRooms requires Owner settings scope.",
          });
        }
        const snap = yield* Effect.try({
          try: () => {
            groupRoomStore.assertHealthy();
            return groupRoomStore.getSnapshot();
          },
          catch: (error) => mapWagentError(error),
        });
        return {
          action: "listGroupRooms",
          revision: snap.revision,
          rooms: snap.rooms.map(toContractGroupRoom),
        } satisfies WagentBotsQueryResult;
      }

      if (input.action === "getGroupRoom") {
        if (redactIds) {
          return yield* new WagentValidationError({
            reason: "Reading private GroupRooms requires Owner settings scope.",
          });
        }
        const result = yield* Effect.try({
          try: () => {
            groupRoomStore.assertHealthy();
            return {
              revision: groupRoomStore.getSnapshot().revision,
              room: groupRoomStore.getRoom(input.roomId),
            };
          },
          catch: (error) => mapWagentError(error),
        });
        if (!result.room) {
          return yield* new WagentValidationError({
            reason: `GroupRoom '${input.roomId}' does not exist.`,
          });
        }
        return {
          action: "getGroupRoom",
          revision: result.revision,
          room: toContractGroupRoom(result.room),
        } satisfies WagentBotsQueryResult;
      }

      const interactions = interactionHub
        .listPending({
          botId: input.botId,
          sessionKey: input.sessionKey,
        })
        .map((i) => toContractInteraction(i, redactIds));
      return {
        action: "listPendingInteractions",
        interactions,
      } satisfies WagentBotsQueryResult;
    },
  );

  const botsMutate: WagentService["Service"]["botsMutate"] = Effect.fn("WagentService.botsMutate")(
    function* (input) {
      if (input.action === "testChannel") {
        const stored = input.channelId ? channelsStore.getChannel(input.channelId) : undefined;
        const kind = input.kind ?? stored?.kind ?? "telegram";
        if (kind === "feishu") {
          const appIdRaw = input.appId?.trim() || stored?.appId?.trim() || "";
          let appSecret = input.appSecret?.trim();
          if (!appSecret && input.channelId) {
            appSecret = yield* readSecretString(channelSecretKey(input.channelId, "app-secret"));
          }
          const feishuDomain: FeishuDomain = input.feishuDomain ?? stored?.feishuDomain ?? "feishu";
          if (!appIdRaw) {
            return {
              action: "testChannel",
              ok: false,
              kind: "feishu",
              errorCode: "validation",
              message: "Feishu App ID is required.",
            } satisfies WagentBotsMutateResult;
          }
          const appIdCheck = yield* Effect.try({
            try: () => validateFeishuAppId(appIdRaw),
            catch: (error) => (error instanceof Error ? error.message : String(error)),
          }).pipe(Effect.result);
          if (appIdCheck._tag === "Failure") {
            return {
              action: "testChannel",
              ok: false,
              kind: "feishu",
              errorCode: "validation",
              message: appIdCheck.failure,
            } satisfies WagentBotsMutateResult;
          }
          const validatedAppId = appIdCheck.success;
          if (!appSecret) {
            return {
              action: "testChannel",
              ok: false,
              kind: "feishu",
              errorCode: "validation",
              message: "Feishu App Secret is required.",
            } satisfies WagentBotsMutateResult;
          }
          const resolvedSecret = appSecret;
          const feishuProbe = yield* Effect.tryPromise({
            try: async (signal): Promise<WagentBotsMutateResult> => {
              try {
                const client: FeishuPort = overrides?.feishuFactory
                  ? overrides.feishuFactory({
                      channelId: input.channelId,
                      appId: validatedAppId,
                      appSecret: resolvedSecret,
                      domain: feishuDomain,
                    })
                  : new FeishuClient({
                      appId: validatedAppId,
                      appSecret: resolvedSecret,
                      domain: feishuDomain,
                    });
                const info = await client.testConnection(signal);
                const supportsCardKit =
                  typeof client.probeCardKit === "function"
                    ? await client.probeCardKit(signal).catch(() => undefined)
                    : undefined;
                return {
                  action: "testChannel",
                  ok: true,
                  kind: "feishu",
                  ...(info.appName ? { botUsername: info.appName } : {}),
                  ...(supportsCardKit !== undefined ? { supportsCardKit } : {}),
                  message: info.appName
                    ? `Connected to Feishu bot '${info.appName}'.`
                    : `Connected to Feishu app ${validatedAppId}.`,
                };
              } catch (error) {
                if (error instanceof FeishuApiError) {
                  const mappedCode:
                    | "unauthorized"
                    | "conflict"
                    | "rate_limited"
                    | "network"
                    | "validation" =
                    error.code === "unauthorized" || error.code === "permission_denied"
                      ? "unauthorized"
                      : error.code === "rate_limited"
                        ? "rate_limited"
                        : error.code === "validation"
                          ? "validation"
                          : "network";
                  return {
                    action: "testChannel",
                    ok: false,
                    kind: "feishu",
                    errorCode: mappedCode,
                    message: redactFeishuSecrets(error.message, [resolvedSecret]),
                  };
                }
                return {
                  action: "testChannel",
                  ok: false,
                  kind: "feishu",
                  errorCode: "network",
                  message: redactFeishuSecrets(
                    error instanceof Error ? error.message : String(error),
                    [resolvedSecret],
                  ),
                };
              }
            },
            catch: (error) => mapWagentError(error),
          });
          return feishuProbe;
        }

        let token = input.botToken?.trim();
        if (!token && input.channelId) {
          token = yield* readSecretString(channelSecretKey(input.channelId, "bot-token"));
        }
        if (!token) {
          return {
            action: "testChannel",
            ok: false,
            kind: "telegram",
            errorCode: "validation",
            message: "Telegram bot token is required.",
          } satisfies WagentBotsMutateResult;
        }

        let rawProxy: string | undefined;
        if (input.proxy !== undefined) {
          rawProxy = input.proxy.trim() || undefined;
        } else if (stored) {
          const proxyRes = yield* resolveEffectiveChannelProxyStrict(stored).pipe(Effect.result);
          rawProxy = proxyRes._tag === "Success" ? proxyRes.success : stored.proxy || undefined;
        }

        const proxyCheck = yield* Effect.try({
          try: () => validateHttpProxyUrl(rawProxy),
          catch: (error) =>
            redactTelegramSecrets(error instanceof Error ? error.message : String(error)),
        }).pipe(Effect.result);
        if (proxyCheck._tag === "Failure") {
          return {
            action: "testChannel",
            ok: false,
            kind: "telegram",
            errorCode: "validation",
            message: proxyCheck.failure,
          } satisfies WagentBotsMutateResult;
        }
        const validatedProxy = proxyCheck.success;

        const probeResult = yield* Effect.tryPromise({
          try: async (signal): Promise<WagentBotsMutateResult> => {
            let tempHandle: WagentUndiciFetchHandle | null = null;
            try {
              const client: TelegramPort = overrides?.telegramFactory
                ? overrides.telegramFactory(token, {
                    channelId: input.channelId,
                    proxyUrl: validatedProxy ?? undefined,
                  })
                : (() => {
                    tempHandle = createWagentUndiciFetch({
                      proxyUrl: validatedProxy ?? undefined,
                      channelTimeoutMs: 20_000,
                    });
                    return new TelegramClient(token, { fetchImpl: tempHandle.fetchChannel });
                  })();
              if (typeof client.getMe !== "function") {
                return {
                  action: "testChannel",
                  ok: true,
                  kind: "telegram",
                  message: "Telegram client configured.",
                };
              }
              const profile = await client.getMe(signal);
              let supportsDraftStreaming: boolean | undefined;
              if (typeof client.sendMessageDraft === "function") {
                try {
                  await client.sendMessageDraft(0, 1, "probe", signal);
                  supportsDraftStreaming = true;
                } catch (draftError) {
                  if (draftError instanceof TelegramApiError) {
                    if (draftError.code === "method_not_found") {
                      supportsDraftStreaming = false;
                    } else if (draftError.code === "api_error") {
                      supportsDraftStreaming = true;
                    }
                  }
                }
              }
              return {
                action: "testChannel",
                ok: true,
                kind: "telegram",
                ...(profile.username ? { botUsername: profile.username } : {}),
                ...(supportsDraftStreaming !== undefined ? { supportsDraftStreaming } : {}),
                message: profile.username
                  ? `Connected as @${profile.username}.`
                  : `Connected to Telegram bot #${profile.id}.`,
              };
            } catch (error) {
              if (error instanceof TelegramApiError) {
                const mappedCode:
                  | "unauthorized"
                  | "conflict"
                  | "rate_limited"
                  | "network"
                  | "validation" =
                  error.code === "unauthorized" || error.code === "forbidden"
                    ? "unauthorized"
                    : error.code === "conflict" ||
                        error.code === "rate_limited" ||
                        error.code === "network"
                      ? error.code
                      : "network";
                return {
                  action: "testChannel",
                  ok: false,
                  kind: "telegram",
                  errorCode: mappedCode,
                  message: redactTelegramSecrets(error.message),
                };
              }
              return {
                action: "testChannel",
                ok: false,
                kind: "telegram",
                errorCode: "network",
                message: redactTelegramSecrets(
                  error instanceof Error ? error.message : String(error),
                ),
              };
            } finally {
              if (tempHandle) {
                await tempHandle.close().catch(() => undefined);
              }
            }
          },
          catch: (error) => mapWagentError(error),
        });
        return probeResult;
      }

      if (input.action === "upsertChannel") {
        const upserted = yield* configMutationLock.withPermits(1)(
          Effect.gen(function* () {
            yield* assertPendingCleanupsLedgerHealthy();
            if (pendingChannelCleanupIds.has(input.channel.id)) {
              const swept = yield* runChannelCascadeCleanup(input.channel.id);
              if (!swept.ok) {
                return yield* new WagentRuntimeError({
                  reason:
                    `Channel '${input.channel.id}' still has unfinished resource cleanup and cannot be recreated yet: ${swept.errors.join("; ")}`.slice(
                      0,
                      398,
                    ),
                });
              }
            }
            const currentSnap = channelsStore.getSnapshot();
            if (input.expectedRevision !== currentSnap.revision) {
              return yield* new WagentValidationError({
                reason: `Channel configuration revision mismatch (expected ${input.expectedRevision}, current ${currentSnap.revision}); reload and retry.`,
              });
            }

            const channelId = input.channel.id;
            if (
              input.channel.defaultBotId !== undefined &&
              !botRegistry.getBot(input.channel.defaultBotId)
            ) {
              return yield* new WagentValidationError({
                reason: `Bot '${input.channel.defaultBotId}' does not exist.`,
              });
            }
            if (
              input.channel.kind === "feishu" &&
              input.channel.appId !== undefined &&
              input.channel.appId.trim().length > 0
            ) {
              yield* Effect.try({
                try: () => validateFeishuAppId(input.channel.appId!),
                catch: (error) =>
                  new WagentValidationError({
                    reason: error instanceof Error ? error.message : String(error),
                  }),
              });
            }
            let sanitizedProxyForChannel: string | undefined;
            let nextChannelProxySecret: string | null | undefined;
            if (input.channel.proxy !== undefined) {
              const parsedProxy = yield* Effect.try({
                try: () => sanitizeProxyUrl(input.channel.proxy!),
                catch: (error) => mapWagentError(error),
              });
              if (parsedProxy.redacted.toLowerCase().startsWith("socks5:")) {
                return yield* new WagentValidationError({
                  reason:
                    "IM channels do not support socks5:// proxy; configure an http:// or https:// proxy.",
                });
              }
              sanitizedProxyForChannel = parsedProxy.redacted;
              if (parsedProxy.hasCredentials) {
                nextChannelProxySecret = input.channel.proxy.trim();
              } else if (!parsedProxy.redacted) {
                nextChannelProxySecret = null;
              } else {
                const existingProxyOpt = yield* readSecretBytesStrict(
                  channelSecretKey(channelId, "proxy-url"),
                );
                if (Option.isSome(existingProxyOpt)) {
                  const existingRaw = decodeNonEmptySecret(existingProxyOpt.value) ?? "";
                  const prevRedacted = yield* Effect.try({
                    try: () => sanitizeProxyUrl(existingRaw).redacted,
                    catch: (error) => mapWagentError(error),
                  }).pipe(Effect.orElseSucceed(() => ""));
                  if (prevRedacted !== parsedProxy.redacted) {
                    nextChannelProxySecret = null;
                  }
                }
              }
            }

            const secretMutations: Array<{
              readonly name: string;
              readonly value: string | null;
            }> = [];
            if (input.channel.botToken !== undefined) {
              secretMutations.push({
                name: channelSecretKey(channelId, "bot-token"),
                value: input.channel.botToken,
              });
              if (channelId === DEFAULT_TELEGRAM_CHANNEL_ID) {
                const legacyExists = Option.isSome(
                  yield* readSecretBytesStrict(SECRET_LEGACY_TELEGRAM_BOT_TOKEN),
                );
                if (legacyExists) {
                  secretMutations.push({
                    name: SECRET_LEGACY_TELEGRAM_BOT_TOKEN,
                    value: null,
                  });
                }
              }
            }
            if (input.channel.appSecret !== undefined) {
              secretMutations.push({
                name: channelSecretKey(channelId, "app-secret"),
                value: input.channel.appSecret,
              });
            }
            if (nextChannelProxySecret !== undefined) {
              secretMutations.push({
                name: channelSecretKey(channelId, "proxy-url"),
                value: nextChannelProxySecret,
              });
            }

            const committed = yield* runTransactionalSecretCommit(
              secretMutations,
              Effect.tryPromise({
                try: () =>
                  channelsStore.upsertChannel({
                    expectedRevision: input.expectedRevision,
                    channel: {
                      id: channelId,
                      kind: input.channel.kind,
                      label: input.channel.label,
                      enabled: input.channel.enabled,
                      defaultBotId: input.channel.defaultBotId,
                      hostEnvironmentId: input.channel.hostEnvironmentId,
                      allowedUserIds: input.channel.allowedUserIds,
                      approverUserIds: input.channel.approverUserIds,
                      proxy: sanitizedProxyForChannel,
                      appId: input.channel.appId,
                      feishuDomain: input.channel.feishuDomain,
                      dmPolicy: input.channel.dmPolicy,
                      groupPolicy: input.channel.groupPolicy,
                      streamMode: input.channel.streamMode,
                    },
                  }),
                catch: (error) => mapWagentError(error),
              }),
              "Channel update failed; rollback failed for ",
            );
            if (channelId === DEFAULT_TELEGRAM_CHANNEL_ID && input.channel.botToken !== undefined) {
              legacyTelegramTokenFallbackAllowed = false;
            }
            return committed;
          }),
        );

        botOrchestrator.revokeUnauthorizedRuns("Channel configuration updated");
        yield* syncChannelsEffect;
        yield* refreshChannelSecretFlagsEffect(upserted.channel.id);
        if (upserted.channel.id === DEFAULT_TELEGRAM_CHANNEL_ID) {
          yield* refreshSecretFlagsEffect(runtime.config.kbUrl);
        }
        yield* emitImmediateBotsChanged();
        yield* emitImmediateStatusChanged();
        return {
          action: "upsertChannel",
          revision: upserted.revision,
          channel: buildChannelRecordView(upserted.channel, false),
        } satisfies WagentBotsMutateResult;
      }

      if (input.action === "deleteChannel") {
        const deletedResult = yield* configMutationLock.withPermits(1)(
          Effect.gen(function* () {
            yield* assertPendingCleanupsLedgerHealthy();
            const currentSnap = channelsStore.getSnapshot();
            if (input.expectedRevision !== currentSnap.revision) {
              return yield* new WagentValidationError({
                reason: `Channel configuration revision mismatch (expected ${input.expectedRevision}, current ${currentSnap.revision}); reload and retry.`,
              });
            }
            if (!channelsStore.getChannel(input.channelId)) {
              if (pendingChannelCleanupIds.has(input.channelId)) {
                const swept = yield* runChannelCascadeCleanup(input.channelId);
                if (!swept.ok) {
                  return yield* new WagentRuntimeError({
                    reason:
                      `Channel '${input.channelId}' cleanup retry failed (ID remains quarantined): ${swept.errors.join("; ")}`.slice(
                        0,
                        398,
                      ),
                  });
                }
                return {
                  deleted: { revision: currentSnap.revision, channelId: input.channelId },
                  cleanup: swept,
                };
              }
              return yield* new WagentValidationError({
                reason: `Channel '${input.channelId}' does not exist.`,
              });
            }

            const candidateKeys = [
              channelSecretKey(input.channelId, "bot-token"),
              channelSecretKey(input.channelId, "app-secret"),
              channelSecretKey(input.channelId, "proxy-url"),
              ...(input.channelId === DEFAULT_TELEGRAM_CHANNEL_ID
                ? [SECRET_LEGACY_TELEGRAM_BOT_TOKEN]
                : []),
            ];
            const secretDeletions: Array<{ readonly name: string; readonly value: null }> = [];
            for (const key of candidateKeys) {
              if (Option.isSome(yield* readSecretBytesStrict(key))) {
                secretDeletions.push({ name: key, value: null });
              }
            }

            pendingChannelCleanupIds.add(input.channelId);
            const markerExit = yield* Effect.exit(persistPendingCleanups());
            if (markerExit._tag === "Failure") {
              pendingChannelCleanupIds.delete(input.channelId);
              return yield* Effect.failCause(markerExit.cause);
            }

            const deleteExit = yield* Effect.exit(
              runTransactionalSecretCommit(
                secretDeletions,
                Effect.tryPromise({
                  try: () =>
                    channelsStore.deleteChannel({
                      expectedRevision: input.expectedRevision,
                      channelId: input.channelId,
                    }),
                  catch: (error) => mapWagentError(error),
                }),
                "Channel deletion failed; rollback failed for ",
              ),
            );
            if (deleteExit._tag === "Failure") {
              pendingChannelCleanupIds.delete(input.channelId);
              yield* persistPendingCleanups().pipe(Effect.ignore);
              return yield* Effect.failCause(deleteExit.cause);
            }

            if (input.channelId === DEFAULT_TELEGRAM_CHANNEL_ID) {
              legacyTelegramTokenFallbackAllowed = false;
            }
            cachedChannelSecrets.delete(input.channelId);
            const cleanup = yield* runChannelCascadeCleanup(input.channelId);
            return { deleted: deleteExit.value, cleanup };
          }),
        );

        botOrchestrator.revokeUnauthorizedRuns("Channel deleted");
        yield* syncChannelsEffect;
        if (input.channelId === DEFAULT_TELEGRAM_CHANNEL_ID) {
          yield* refreshSecretFlagsEffect(runtime.config.kbUrl);
        }
        yield* emitImmediateBotsChanged();
        yield* emitImmediateStatusChanged();
        if (!deletedResult.cleanup.ok) {
          return yield* new WagentRuntimeError({
            reason:
              `Channel '${input.channelId}' removed, but cascade cleanup failed (ID quarantined until cleanup succeeds): ${deletedResult.cleanup.errors.join("; ")}`.slice(
                0,
                398,
              ),
          });
        }
        return {
          action: "deleteChannel",
          revision: deletedResult.deleted.revision,
          channelId: deletedResult.deleted.channelId,
        } satisfies WagentBotsMutateResult;
      }

      if (input.action === "resolvePairing") {
        const resolved = yield* configMutationLock.withPermits(1)(
          Effect.gen(function* () {
            const currentSnap = channelsStore.getSnapshot();
            if (input.expectedRevision !== currentSnap.revision) {
              return yield* new WagentValidationError({
                reason: `Channel configuration revision mismatch (expected ${input.expectedRevision}, current ${currentSnap.revision}); reload and retry.`,
              });
            }
            const channel = channelsStore.getChannel(input.channelId);
            if (!channel) {
              return yield* new WagentValidationError({
                reason: `Channel '${input.channelId}' does not exist.`,
              });
            }

            if (input.decision === "approve") {
              const code = input.code?.trim();
              if (!code) {
                return yield* new WagentValidationError({
                  reason:
                    "Approving a DM pairing requires entering the 8-character pairing code provided by the user.",
                });
              }
              const verified = yield* Effect.try({
                try: () => pairingStore.verifyCodeForApproval({ channelId: input.channelId, code }),
                catch: (error) => mapWagentError(error),
              });
              const updated = yield* Effect.tryPromise({
                try: () =>
                  channelsStore.addPairedAllowedUser({
                    expectedRevision: input.expectedRevision,
                    channelId: input.channelId,
                    userId: verified.userId,
                  }),
                catch: (error) => mapWagentError(error),
              });
              // Only consume the pairing code AFTER channels.json commit succeeds so IO errors remain retryable.
              yield* Effect.tryPromise({
                try: () =>
                  pairingStore.consumeApprovedPairing({
                    channelId: input.channelId,
                    pairingId: verified.id,
                  }),
                catch: (error) => mapWagentError(error),
              }).pipe(Effect.ignore);
              void messageBus
                .publishOutbound({
                  channelId: input.channelId,
                  chatId: verified.chatId,
                  text: "✅ 配对已通过，现在可以直接发消息给 Wagent。",
                })
                .catch(() => undefined);
              return {
                action: "resolvePairing" as const,
                revision: updated.revision,
                status: "approved" as const,
                channelId: input.channelId,
                userId: verified.userId,
              };
            }

            const rejected = yield* Effect.tryPromise({
              try: () =>
                pairingStore.rejectPairing({
                  channelId: input.channelId,
                  pairingId: input.pairingId,
                  code: input.code,
                }),
              catch: (error) => mapWagentError(error),
            });
            return {
              action: "resolvePairing" as const,
              revision: channelsStore.getSnapshot().revision,
              status: "rejected" as const,
              channelId: input.channelId,
              userId: rejected.userId,
            };
          }),
        );

        yield* emitImmediateStatusChanged();
        return resolved satisfies WagentBotsMutateResult;
      }

      if (input.action === "setOwnerIdentities") {
        const ownersUpdated = yield* configMutationLock.withPermits(1)(
          Effect.tryPromise({
            try: () =>
              channelsStore.setOwnerIdentities({
                expectedRevision: input.expectedRevision,
                ownerIdentities: input.ownerIdentities,
              }),
            catch: (error) => mapWagentError(error),
          }),
        );
        botOrchestrator.revokeUnauthorizedRuns("Owner identities updated");
        yield* emitImmediateBotsChanged();
        yield* emitImmediateStatusChanged();
        return {
          action: "setOwnerIdentities",
          revision: ownersUpdated.revision,
          ownerIdentities: ownersUpdated.ownerIdentities.map((id) => ({ ...id })),
        } satisfies WagentBotsMutateResult;
      }

      if (input.action === "upsertBot") {
        const upserted = yield* configMutationLock.withPermits(1)(
          Effect.gen(function* () {
            yield* assertPendingCleanupsLedgerHealthy();
            if (pendingBotCleanupIds.has(input.bot.id)) {
              const swept = yield* runBotCascadeCleanup(input.bot.id);
              if (!swept.ok) {
                return yield* new WagentRuntimeError({
                  reason:
                    `Bot '${input.bot.id}' still has unfinished resource cleanup and cannot be recreated yet: ${swept.errors.join("; ")}`.slice(
                      0,
                      398,
                    ),
                });
              }
            }
            const existing = botRegistry.getBot(input.bot.id);
            const nextPreset = input.bot.toolPreset ?? existing?.toolPreset ?? "research";
            const nextBrain = (input.bot.brain as BridgeBotBrainConfig | undefined) ??
              existing?.brain ?? {
                kind: "direct_api" as const,
                connectionId: runtime.config.model.provider,
                modelId: runtime.config.model.id,
                thinking: runtime.config.model.thinking,
              };
            // Enforce v7 §0.1 Schema & server feature-flag hard constraints at RPC boundary.
            const decodedPolicy = yield* Effect.try({
              try: () =>
                decodeBotExecutionPolicy({
                  toolPreset: nextPreset,
                  brain: nextBrain,
                }),
              catch: (error) =>
                new WagentValidationError({
                  reason: `Invalid bot execution policy: ${error instanceof Error ? error.message : String(error)}`,
                }),
            });
            const liveT3Enabled = yield* readT3ProviderEnabledEffect();
            const policyViolation = validateBotBrainPolicy({
              toolPreset: decodedPolicy.toolPreset,
              brain: decodedPolicy.brain,
              isOwnerMainSession: true,
              t3ProviderEnabled: liveT3Enabled,
            });
            if (policyViolation !== null) {
              return yield* new WagentValidationError({ reason: policyViolation });
            }
            const nextAllowedProjectIds = input.bot.allowedProjectIds;
            if (nextAllowedProjectIds !== undefined && nextAllowedProjectIds.length > 0) {
              if (
                decodedPolicy.toolPreset !== "full" ||
                decodedPolicy.brain.kind !== "t3_provider"
              ) {
                return yield* new WagentValidationError({
                  reason:
                    "Cross-project coding delegation (allowedProjectIds) is only allowed on 'full' preset Bots using the 't3_provider' brain.",
                });
              }
              for (const projectId of nextAllowedProjectIds) {
                const trimmed = projectId.trim();
                if (!trimmed || isWagentBotProjectId(trimmed)) {
                  return yield* new WagentValidationError({
                    reason: `Project '${projectId}' cannot be assigned in allowedProjectIds.`,
                  });
                }
                let workspaceRoot: string | undefined;
                if (Option.isSome(projectsOpt)) {
                  const found = yield* projectsOpt.value
                    .getById(ProjectId.make(trimmed))
                    .pipe(
                      Effect.mapError((error) => new WagentRuntimeError({ reason: error.message })),
                    );
                  if (Option.isNone(found)) {
                    return yield* new WagentValidationError({
                      reason: `Project '${trimmed}' does not exist or has been deleted.`,
                    });
                  }
                  workspaceRoot = found.value.workspaceRoot;
                }
                if (yield* isScratchProjectIdEffect(trimmed, workspaceRoot)) {
                  return yield* new WagentValidationError({
                    reason: `Scratch project '${trimmed}' cannot be assigned in allowedProjectIds.`,
                  });
                }
              }
            }
            if (
              input.bot.enableBrowser === true &&
              (decodedPolicy.toolPreset !== "full" || decodedPolicy.brain.kind !== "t3_provider")
            ) {
              return yield* new WagentValidationError({
                reason:
                  "Isolated browser automation (enableBrowser) is only allowed on 'full' preset Bots using the 't3_provider' brain.",
              });
            }
            const nextHandoffAllowedBotIds = input.bot.handoffAllowedBotIds;
            if (nextHandoffAllowedBotIds !== undefined) {
              for (const targetId of nextHandoffAllowedBotIds) {
                if (targetId === input.bot.id) {
                  return yield* new WagentValidationError({
                    reason: `Bot '${input.bot.id}' cannot include itself in handoffAllowedBotIds.`,
                  });
                }
                if (pendingBotCleanupIds.has(targetId)) {
                  return yield* new WagentValidationError({
                    reason: `Handoff target Bot '${targetId}' is quarantined pending cleanup.`,
                  });
                }
                const targetBot = botRegistry.getBot(targetId);
                if (!targetBot) {
                  return yield* new WagentValidationError({
                    reason: `Handoff target Bot '${targetId}' does not exist.`,
                  });
                }
                if (targetBot.brain.kind !== "direct_api") {
                  return yield* new WagentValidationError({
                    reason: `Handoff target Bot '${targetId}' uses '${targetBot.brain.kind}' brain; isolated bot_handoff targets must use 'direct_api' (v7 §0.1).`,
                  });
                }
              }
            }
            const saved = yield* withWagentBotThreadCreateLock(
              input.bot.id,
              Effect.tryPromise({
                try: () =>
                  botRegistry.upsertBot({
                    expectedRevision: input.expectedRevision,
                    bot: {
                      id: input.bot.id,
                      name: input.bot.name,
                      description: input.bot.description,
                      timezone: input.bot.timezone,
                      toolPreset: input.bot.toolPreset,
                      brain: input.bot.brain as BridgeBotBrainConfig | undefined,
                      enabled: input.bot.enabled,
                      allowMcpDispatch: input.bot.allowMcpDispatch,
                      allowedProjectIds: input.bot.allowedProjectIds,
                      enableBrowser: input.bot.enableBrowser,
                      handoffAllowedBotIds: input.bot.handoffAllowedBotIds,
                    },
                  }),
                catch: (error) => mapWagentError(error),
              }),
            );
            return { existing, saved };
          }),
        );
        pruneStaleCallerBotSelections();
        botOrchestrator.revokeUnauthorizedRuns("Bot configuration updated");
        const prevBot = upserted.existing;
        const nextBot = upserted.saved.bot;
        if (
          prevBot !== null &&
          prevBot !== undefined &&
          (!nextBot.enabled ||
            nextBot.brain.kind !== prevBot.brain.kind ||
            nextBot.toolPreset !== prevBot.toolPreset ||
            nextBot.handoffAllowedBotIds.join(",") !== prevBot.handoffAllowedBotIds.join(","))
        ) {
          yield* Effect.promise(() =>
            botHandoffCoordinator.abortForBot(input.bot.id, "Bot configuration updated"),
          );
          if (!nextBot.enabled || nextBot.brain.kind !== prevBot.brain.kind) {
            yield* Effect.promise(() =>
              groupRoomRunner.abortRoomsForBot(input.bot.id, "Member Bot configuration updated"),
            );
          }
        }
        yield* emitImmediateBotsChanged();
        return {
          action: "upsertBot",
          revision: upserted.saved.revision,
          bot: toContractBotRecord(nextBot),
        } satisfies WagentBotsMutateResult;
      }

      if (input.action === "deleteBot") {
        const deletedResult = yield* configMutationLock.withPermits(1)(
          Effect.gen(function* () {
            yield* assertPendingCleanupsLedgerHealthy();
            const referencingChannel = channelsStore
              .getSnapshot()
              .channels.find((ch) => ch.defaultBotId === input.botId);
            if (referencingChannel) {
              return yield* new WagentValidationError({
                reason: `Cannot delete bot '${input.botId}' while channel '${referencingChannel.id}' routes to it.`,
              });
            }
            const existingBot = botRegistry.getBot(input.botId);
            if (!existingBot && pendingBotCleanupIds.has(input.botId)) {
              const swept = yield* runBotCascadeCleanup(input.botId);
              if (!swept.ok) {
                return yield* new WagentRuntimeError({
                  reason:
                    `Bot '${input.botId}' cleanup retry failed (ID remains quarantined): ${swept.errors.join("; ")}`.slice(
                      0,
                      398,
                    ),
                });
              }
              return {
                deleted: { revision: botRegistry.getSnapshot().revision, deleted: true },
                cleanup: swept,
              };
            }

            const trackCleanup = existingBot !== undefined;
            const hadBotBefore = pendingBotCleanupIds.has(input.botId);
            const hadHookBefore = pendingBotHookCleanupIds.has(input.botId);
            if (trackCleanup) {
              const hasRoutineFiles =
                (yield* fs
                  .exists(path.join(wagentStateDir, "routines.json"))
                  .pipe(Effect.orElseSucceed(() => true))) ||
                (yield* fs
                  .exists(path.join(wagentStateDir, "routines-state.json"))
                  .pipe(Effect.orElseSucceed(() => true)));
              const trackHookCleanup = botDeletedHooks.size > 0 || hasRoutineFiles || hadHookBefore;
              pendingBotCleanupIds.add(input.botId);
              if (trackHookCleanup) {
                pendingBotHookCleanupIds.add(input.botId);
              }
              const markerExit = yield* Effect.exit(persistPendingCleanups());
              if (markerExit._tag === "Failure") {
                if (!hadBotBefore) pendingBotCleanupIds.delete(input.botId);
                if (!hadHookBefore) pendingBotHookCleanupIds.delete(input.botId);
                return yield* Effect.failCause(markerExit.cause);
              }
            }

            const deleteExit = yield* Effect.exit(
              withWagentBotThreadCreateLock(
                input.botId,
                Effect.tryPromise({
                  try: () =>
                    botRegistry.deleteBot({
                      expectedRevision: input.expectedRevision,
                      botId: input.botId,
                    }),
                  catch: (error) => mapWagentError(error),
                }),
              ),
            );
            if (deleteExit._tag === "Failure") {
              if (trackCleanup) {
                if (!hadBotBefore) pendingBotCleanupIds.delete(input.botId);
                if (!hadHookBefore) pendingBotHookCleanupIds.delete(input.botId);
                yield* persistPendingCleanups().pipe(Effect.ignore);
              }
              return yield* Effect.failCause(deleteExit.cause);
            }
            const deleted = deleteExit.value;
            if (!deleted.deleted) {
              if (trackCleanup) {
                if (!hadBotBefore) pendingBotCleanupIds.delete(input.botId);
                if (!hadHookBefore) pendingBotHookCleanupIds.delete(input.botId);
                yield* persistPendingCleanups().pipe(Effect.ignore);
              }
              return { deleted, cleanup: { ok: true as const } };
            }

            pruneStaleCallerBotSelections();
            botOrchestrator.revokeUnauthorizedRuns("Bot deleted");
            const cleanup = yield* runBotCascadeCleanup(input.botId);
            return {
              deleted: {
                revision: botRegistry.getSnapshot().revision,
                deleted: deleted.deleted,
              },
              cleanup,
            };
          }),
        );
        yield* emitImmediateBotsChanged();
        if (!deletedResult.cleanup.ok) {
          return yield* new WagentRuntimeError({
            reason:
              `Bot '${input.botId}' removed, but cascade cleanup failed (ID quarantined until cleanup succeeds): ${deletedResult.cleanup.errors.join("; ")}`.slice(
                0,
                398,
              ),
          });
        }
        return {
          action: "deleteBot",
          revision: deletedResult.deleted.revision,
          botId: input.botId,
          deleted: deletedResult.deleted.deleted,
        } satisfies WagentBotsMutateResult;
      }

      if (input.action === "updateBotSoul") {
        if (!botRegistry.getBot(input.botId)) {
          return yield* new WagentValidationError({
            reason: `Bot '${input.botId}' does not exist.`,
          });
        }
        const doc = yield* Effect.tryPromise({
          try: () =>
            memoryStore.writeSoul({
              botId: input.botId,
              content: input.content,
              expectedHash: input.expectedHash,
            }),
          catch: (error) => mapWagentError(error),
        });
        botOrchestrator.markBotContextNeedsReinject(input.botId);
        yield* emitImmediateBotsChanged();
        return {
          action: "updateBotSoul",
          botId: input.botId,
          doc,
        } satisfies WagentBotsMutateResult;
      }

      if (input.action === "updateBotMemory") {
        if (!botRegistry.getBot(input.botId)) {
          return yield* new WagentValidationError({
            reason: `Bot '${input.botId}' does not exist.`,
          });
        }
        const doc = yield* Effect.tryPromise({
          try: () =>
            memoryStore.writeMemory({
              botId: input.botId,
              content: input.content,
              expectedHash: input.expectedHash,
            }),
          catch: (error) => mapWagentError(error),
        });
        botOrchestrator.markBotContextNeedsReinject(input.botId);
        yield* emitImmediateBotsChanged();
        return {
          action: "updateBotMemory",
          botId: input.botId,
          doc,
        } satisfies WagentBotsMutateResult;
      }

      if (input.action === "distillDailyNotes") {
        const bot = botRegistry.getBot(input.botId);
        if (!bot) {
          return yield* new WagentValidationError({
            reason: `Bot '${input.botId}' does not exist.`,
          });
        }
        const uniqueDates = [...new Set(input.dates)].toSorted();
        const doc = yield* Effect.tryPromise({
          try: async () => {
            const currentMemory = await memoryStore.readMemory(bot.id);
            const custom = input.customSummary?.trim();
            let addition = "";
            if (custom) {
              addition = `## Distilled (${uniqueDates.join(", ")})\n${custom}`;
            } else {
              const collected: Array<string> = [];
              for (const date of uniqueDates) {
                const daily = await memoryStore.readDailyNote(bot.id, date);
                const body = daily.content.trim();
                if (body) {
                  collected.push(`### ${date}\n${body}`);
                }
              }
              if (collected.length === 0) {
                throw new WagentBridgeError(
                  "validation",
                  "Selected daily notes are empty; nothing to distill into MEMORY.md.",
                );
              }
              addition = `## Distilled (${uniqueDates.join(", ")})\n\n${collected.join("\n\n")}`;
            }
            const nextContent = currentMemory.content.trim()
              ? `${currentMemory.content.trimEnd()}\n\n${addition}\n`
              : `${addition}\n`;
            return await memoryStore.writeMemory({
              botId: bot.id,
              content: nextContent,
              expectedHash: input.expectedMemoryHash,
            });
          },
          catch: (error) => mapWagentError(error),
        });
        botOrchestrator.markBotContextNeedsReinject(bot.id);
        yield* emitImmediateBotsChanged();
        return {
          action: "distillDailyNotes",
          botId: bot.id,
          dates: uniqueDates,
          doc,
        } satisfies WagentBotsMutateResult;
      }

      if (input.action === "reviewSkillProposal") {
        const bot = botRegistry.getBot(input.botId);
        if (!bot) {
          return yield* new WagentValidationError({
            reason: `Bot '${input.botId}' does not exist.`,
          });
        }
        const reviewed = yield* Effect.tryPromise({
          try: () =>
            skillStore.reviewProposal({
              botId: bot.id,
              proposalId: input.proposalId,
              decision: input.decision,
              expectedHash: input.expectedHash,
              editedName: input.editedName,
              editedDescription: input.editedDescription,
              editedTriggerHint: input.editedTriggerHint,
              editedContent: input.editedContent,
              rejectionReason: input.rejectionReason,
            }),
          catch: (error) => mapWagentError(error),
        });
        if (input.decision === "approve") {
          botOrchestrator.markBotContextNeedsReinject(bot.id);
        }
        yield* emitImmediateBotsChanged();
        return {
          action: "reviewSkillProposal",
          revision: reviewed.revision,
          proposal: reviewed.proposal,
          ...(reviewed.skill ? { skill: reviewed.skill } : {}),
        } satisfies WagentBotsMutateResult;
      }

      if (input.action === "upsertSkill") {
        const bot = botRegistry.getBot(input.botId);
        if (!bot) {
          return yield* new WagentValidationError({
            reason: `Bot '${input.botId}' does not exist.`,
          });
        }
        const upserted = yield* Effect.tryPromise({
          try: () =>
            skillStore.upsertSkill({
              botId: bot.id,
              skillId: input.skillId,
              expectedRevision: input.expectedRevision,
              expectedHash: input.expectedHash,
              name: input.name,
              description: input.description,
              triggerHint: input.triggerHint,
              content: input.content,
              enabled: input.enabled,
            }),
          catch: (error) => mapWagentError(error),
        });
        botOrchestrator.markBotContextNeedsReinject(bot.id);
        yield* emitImmediateBotsChanged();
        return {
          action: "upsertSkill",
          revision: upserted.revision,
          skill: upserted.skill,
        } satisfies WagentBotsMutateResult;
      }

      if (input.action === "deleteSkill") {
        const bot = botRegistry.getBot(input.botId);
        if (!bot) {
          return yield* new WagentValidationError({
            reason: `Bot '${input.botId}' does not exist.`,
          });
        }
        const deleted = yield* Effect.tryPromise({
          try: () =>
            skillStore.deleteSkill({
              botId: bot.id,
              skillId: input.skillId,
              expectedRevision: input.expectedRevision,
            }),
          catch: (error) => mapWagentError(error),
        });
        if (deleted.deleted) {
          botOrchestrator.markBotContextNeedsReinject(bot.id);
        }
        yield* emitImmediateBotsChanged();
        return {
          action: "deleteSkill",
          revision: deleted.revision,
          botId: bot.id,
          skillId: input.skillId,
          deleted: deleted.deleted,
        } satisfies WagentBotsMutateResult;
      }

      if (
        input.action === "upsertRoutine" ||
        input.action === "deleteRoutine" ||
        input.action === "runRoutineNow" ||
        input.action === "rotateRoutineWebhookToken"
      ) {
        return yield* new WagentUnavailableError({
          reason: "WagentRoutineService is required to manage routines.",
        });
      }

      if (input.action === "upsertTopicBinding") {
        const upserted = yield* configMutationLock.withPermits(1)(
          Effect.gen(function* () {
            yield* assertPendingCleanupsLedgerHealthy();
            if (!channelsStore.getChannel(input.binding.channelId)) {
              return yield* new WagentValidationError({
                reason: `Channel '${input.binding.channelId}' does not exist.`,
              });
            }
            const bot = botRegistry.getBot(input.binding.botId);
            if (!bot) {
              return yield* new WagentValidationError({
                reason: `Bot '${input.binding.botId}' does not exist.`,
              });
            }
            const projectId =
              input.binding.projectId !== undefined && input.binding.projectId !== null
                ? input.binding.projectId.trim() || undefined
                : undefined;
            if (projectId !== undefined) {
              if (isWagentBotProjectId(projectId)) {
                return yield* new WagentValidationError({
                  reason: `Managed Wagent Bot project '${projectId}' cannot be bound to a topic.`,
                });
              }
              if (bot.toolPreset !== "full" || bot.brain.kind !== "t3_provider") {
                return yield* new WagentValidationError({
                  reason: `Bot '${bot.id}' must use 'full' preset with 't3_provider' brain to bind a coding project.`,
                });
              }
              if (!bot.allowedProjectIds.includes(projectId)) {
                return yield* new WagentValidationError({
                  reason: `Project '${projectId}' is not in Bot '${bot.id}' allowedProjectIds.`,
                });
              }
              let workspaceRoot: string | undefined;
              if (Option.isSome(projectsOpt)) {
                const found = yield* projectsOpt.value
                  .getById(ProjectId.make(projectId))
                  .pipe(
                    Effect.mapError((error) => new WagentRuntimeError({ reason: error.message })),
                  );
                if (Option.isNone(found)) {
                  return yield* new WagentValidationError({
                    reason: `Project '${projectId}' does not exist or has been deleted.`,
                  });
                }
                workspaceRoot = found.value.workspaceRoot;
              }
              if (yield* isScratchProjectIdEffect(projectId, workspaceRoot)) {
                return yield* new WagentValidationError({
                  reason: `Scratch project '${projectId}' cannot be bound to a topic.`,
                });
              }
            }
            return yield* Effect.tryPromise({
              try: () =>
                topicBindingsStore.upsert({
                  expectedRevision: input.expectedRevision,
                  binding: input.binding,
                }),
              catch: (error) => mapWagentError(error),
            });
          }),
        );
        yield* emitImmediateBotsChanged();
        return {
          action: "upsertTopicBinding",
          revision: upserted.revision,
          binding: toContractTopicBinding(upserted.binding, false),
        } satisfies WagentBotsMutateResult;
      }

      if (input.action === "deleteTopicBinding") {
        const deleted = yield* configMutationLock.withPermits(1)(
          Effect.tryPromise({
            try: () =>
              topicBindingsStore.delete({
                expectedRevision: input.expectedRevision,
                bindingId: input.bindingId,
              }),
            catch: (error) => mapWagentError(error),
          }),
        );
        yield* emitImmediateBotsChanged();
        return {
          action: "deleteTopicBinding",
          revision: deleted.revision,
          bindingId: input.bindingId,
          deleted: deleted.deleted,
        } satisfies WagentBotsMutateResult;
      }

      if (input.action === "upsertGroupRoom") {
        const saved = yield* configMutationLock.withPermits(1)(
          Effect.gen(function* () {
            yield* assertPendingCleanupsLedgerHealthy();
            yield* Effect.try({
              try: () => groupRoomRunner.validateMembersEligible(input.room.memberBotIds),
              catch: (error) => mapWagentError(error),
            });
            return yield* Effect.tryPromise({
              try: () =>
                groupRoomStore.upsertRoom({
                  expectedRevision: input.expectedRevision,
                  room: {
                    id: input.room.id,
                    name: input.room.name,
                    topic: input.room.topic,
                    memberBotIds: input.room.memberBotIds,
                    maxTurns: input.room.maxTurns,
                    maxTotalTokens: input.room.maxTotalTokens,
                    perTurnMaxTokens: input.room.perTurnMaxTokens,
                    turnTimeoutSeconds: input.room.turnTimeoutSeconds,
                  },
                }),
              catch: (error) => mapWagentError(error),
            });
          }),
        );
        yield* emitImmediateBotsChanged();
        return {
          action: "upsertGroupRoom",
          revision: saved.revision,
          room: toContractGroupRoom(saved.room),
        } satisfies WagentBotsMutateResult;
      }

      if (input.action === "deleteGroupRoom") {
        const deleted = yield* configMutationLock.withPermits(1)(
          Effect.gen(function* () {
            yield* assertPendingCleanupsLedgerHealthy();
            return yield* Effect.tryPromise({
              try: () =>
                groupRoomStore.deleteRoom({
                  expectedRevision: input.expectedRevision,
                  roomId: input.roomId,
                }),
              catch: (error) => mapWagentError(error),
            });
          }),
        );
        yield* emitImmediateBotsChanged();
        return {
          action: "deleteGroupRoom",
          revision: deleted.revision,
          roomId: input.roomId,
          deleted: deleted.deleted,
        } satisfies WagentBotsMutateResult;
      }

      if (input.action === "startGroupRoom") {
        const started = yield* configMutationLock.withPermits(1)(
          Effect.gen(function* () {
            yield* assertPendingCleanupsLedgerHealthy();
            return yield* Effect.tryPromise({
              try: () =>
                groupRoomRunner.startRoom({
                  roomId: input.roomId,
                  prompt: input.prompt,
                }),
              catch: (error) => mapWagentError(error),
            });
          }),
        );
        yield* emitImmediateBotsChanged();
        return {
          action: "startGroupRoom",
          room: toContractGroupRoom(started.room),
          runId: started.runId,
        } satisfies WagentBotsMutateResult;
      }

      if (input.action === "stopGroupRoom") {
        const stopped = yield* Effect.tryPromise({
          try: () => groupRoomRunner.stopRoom(input.roomId),
          catch: (error) => mapWagentError(error),
        });
        yield* emitImmediateBotsChanged();
        return {
          action: "stopGroupRoom",
          room: toContractGroupRoom(stopped.room),
          stopped: stopped.stopped,
        } satisfies WagentBotsMutateResult;
      }

      const resetRes = yield* Effect.tryPromise({
        try: () =>
          botOrchestrator.resetSession({
            botId: input.botId,
            sessionKey: input.sessionKey,
          }),
        catch: (error) => mapWagentError(error),
      });
      yield* emitImmediateBotsChanged();
      return {
        action: "resetBotSession",
        botId: input.botId,
        sessionKey: resetRes.sessionKey,
        sessionId: resetRes.sessionId,
      } satisfies WagentBotsMutateResult;
    },
  );

  const updateConfig: WagentService["Service"]["updateConfig"] = Effect.fn(
    "WagentService.updateConfig",
  )(function* (input) {
    yield* configMutationLock.withPermits(1)(
      Effect.gen(function* () {
        if (input.expectedKbUrl !== undefined) {
          const expectedNorm =
            canonicalizeWkbEndpointUrl(input.expectedKbUrl) ?? input.expectedKbUrl.trim();
          const currentNorm =
            canonicalizeWkbEndpointUrl(runtime.config.kbUrl) ?? runtime.config.kbUrl.trim();
          if (expectedNorm !== currentNorm) {
            return yield* new WagentValidationError({
              reason:
                "Remote wkb MCP URL changed concurrently; reload Wagent settings before modifying the WKB token or URL.",
            });
          }
        }

        const channelsSnap = channelsStore.getSnapshot();
        const existingDefaultTg = channelsStore.getChannel(DEFAULT_TELEGRAM_CHANNEL_ID);
        const touchesChannelFields =
          input.telegramEnabled !== undefined ||
          input.allowedUserIds !== undefined ||
          input.telegramBotToken !== undefined ||
          (input.proxy !== undefined && existingDefaultTg !== undefined);

        if (touchesChannelFields && input.expectedChannelsRevision === undefined) {
          return yield* new WagentValidationError({
            reason:
              "Updating Telegram channel settings via updateConfig requires expectedChannelsRevision; reload Wagent settings and retry.",
          });
        }
        if (
          input.expectedChannelsRevision !== undefined &&
          input.expectedChannelsRevision !== channelsSnap.revision
        ) {
          return yield* new WagentValidationError({
            reason: `Channel configuration revision mismatch (expected ${input.expectedChannelsRevision}, current ${channelsSnap.revision}); reload Wagent settings and retry.`,
          });
        }

        let sanitizedProxyForConfig: string | undefined;
        let nextProxySecret: string | null | undefined;
        let nextDefaultChannelProxySecret: string | null | undefined;
        const defaultChannelProxyKey = channelSecretKey(DEFAULT_TELEGRAM_CHANNEL_ID, "proxy-url");

        const pendingLegacyProxy = runtime.unmigratedLegacyProxyUrl;
        let shouldConfirmLegacyProxyAfterWrite = false;

        if (input.proxy !== undefined) {
          const parsedProxy = yield* Effect.try({
            try: () => sanitizeProxyUrl(input.proxy!),
            catch: (error) => mapWagentError(error),
          });
          if (
            parsedProxy.redacted.toLowerCase().startsWith("socks5:") &&
            (input.telegramEnabled === true || existingDefaultTg?.enabled === true)
          ) {
            return yield* new WagentValidationError({
              reason:
                "IM channels do not support socks5:// proxy; configure an http:// or https:// proxy.",
            });
          }
          sanitizedProxyForConfig = parsedProxy.redacted;
          if (parsedProxy.hasCredentials) {
            nextProxySecret = input.proxy.trim();
            shouldConfirmLegacyProxyAfterWrite = pendingLegacyProxy !== null;
          } else if (!parsedProxy.redacted) {
            nextProxySecret = null;
            shouldConfirmLegacyProxyAfterWrite = pendingLegacyProxy !== null;
          } else if (pendingLegacyProxy !== null) {
            const legacyRedacted = yield* Effect.try({
              try: () => sanitizeProxyUrl(pendingLegacyProxy).redacted,
              catch: (error) => mapWagentError(error),
            }).pipe(Effect.orElseSucceed(() => ""));
            if (legacyRedacted === parsedProxy.redacted) {
              const existingProxyOpt = yield* readSecretBytesStrict(SECRET_PROXY_URL);
              if (Option.isNone(existingProxyOpt)) {
                nextProxySecret = pendingLegacyProxy;
              }
            } else {
              nextProxySecret = null;
            }
            shouldConfirmLegacyProxyAfterWrite = true;
          } else {
            const existingProxyOpt = yield* readSecretBytesStrict(SECRET_PROXY_URL);
            if (Option.isSome(existingProxyOpt)) {
              const existingProxyStr = decodeNonEmptySecret(existingProxyOpt.value) ?? "";
              const prevRedacted = yield* Effect.try({
                try: () => sanitizeProxyUrl(existingProxyStr).redacted,
                catch: (error) => mapWagentError(error),
              }).pipe(Effect.orElseSucceed(() => ""));
              if (prevRedacted !== parsedProxy.redacted) {
                nextProxySecret = null;
              }
            }
          }

          // Keep per-channel proxy secret in sync with legacy proxy edits so stale channel secrets never override.
          if (existingDefaultTg !== undefined) {
            const existingChanProxyOpt = yield* readSecretBytesStrict(defaultChannelProxyKey);
            if (parsedProxy.hasCredentials) {
              nextDefaultChannelProxySecret = input.proxy.trim();
            } else if (!parsedProxy.redacted) {
              if (Option.isSome(existingChanProxyOpt)) {
                nextDefaultChannelProxySecret = null;
              }
            } else if (Option.isSome(existingChanProxyOpt)) {
              const existingChanRaw = decodeNonEmptySecret(existingChanProxyOpt.value) ?? "";
              const prevChanRedacted = yield* Effect.try({
                try: () => sanitizeProxyUrl(existingChanRaw).redacted,
                catch: (error) => mapWagentError(error),
              }).pipe(Effect.orElseSucceed(() => ""));
              if (prevChanRedacted !== parsedProxy.redacted) {
                nextDefaultChannelProxySecret = null;
              }
            }
          }
        } else if (pendingLegacyProxy !== null) {
          const existingProxyOpt = yield* readSecretBytesStrict(SECRET_PROXY_URL);
          if (Option.isNone(existingProxyOpt)) {
            nextProxySecret = pendingLegacyProxy;
          }
          shouldConfirmLegacyProxyAfterWrite = true;
        }

        // Legacy config.json Telegram fields stay frozen post-migration; channels.json is SSOT.
        const configPatch = {
          ...(input.workspace !== undefined ? { workspace: input.workspace } : {}),
          ...(input.model !== undefined
            ? {
                model: {
                  ...(input.model.provider !== undefined ? { provider: input.model.provider } : {}),
                  ...(input.model.id !== undefined ? { id: input.model.id } : {}),
                  ...(input.model.thinking !== undefined ? { thinking: input.model.thinking } : {}),
                },
              }
            : {}),
          ...(input.kbUrl !== undefined ? { kbUrl: input.kbUrl } : {}),
          ...(input.kbDir !== undefined ? { kbDir: input.kbDir } : {}),
          ...(input.confirmTimeoutSec !== undefined
            ? { confirmTimeoutSec: input.confirmTimeoutSec }
            : {}),
          ...(sanitizedProxyForConfig !== undefined ? { proxy: sanitizedProxyForConfig } : {}),
          ...(input.agentDir !== undefined ? { agentDir: input.agentDir } : {}),
        };

        // Pure validation first so invalid config never touches secrets or disk.
        const validatedNextConfig = yield* Effect.try({
          try: () => runtime.validatePatch(configPatch),
          catch: (error) => mapWagentError(error),
        });

        const secretMutations: Array<{
          readonly name: string;
          readonly value: string | null;
        }> = [];
        if (input.telegramBotToken !== undefined) {
          secretMutations.push({
            name: SECRET_DEFAULT_TELEGRAM_BOT_TOKEN,
            value: input.telegramBotToken,
          });
          const legacyTgOpt = yield* readSecretBytesStrict(SECRET_LEGACY_TELEGRAM_BOT_TOKEN);
          if (Option.isSome(legacyTgOpt)) {
            secretMutations.push({
              name: SECRET_LEGACY_TELEGRAM_BOT_TOKEN,
              value: null,
            });
          }
        }
        if (input.deepseekApiKey !== undefined) {
          secretMutations.push({
            name: SECRET_DEEPSEEK_API_KEY,
            value: input.deepseekApiKey,
          });
        }
        if (input.wkbToken !== undefined) {
          const trimmedWkb = input.wkbToken === null ? "" : input.wkbToken.trim();
          const canonicalNextKbUrl = canonicalizeWkbEndpointUrl(validatedNextConfig.kbUrl);
          if (trimmedWkb && canonicalNextKbUrl === null) {
            return yield* new WagentValidationError({
              reason: "wkbToken requires a valid HTTP/HTTPS kbUrl.",
            });
          }
          secretMutations.push({
            name: SECRET_WKB_TOKEN,
            value:
              trimmedWkb && canonicalNextKbUrl !== null
                ? encodeBoundWkbSecret({ token: trimmedWkb, kbUrl: canonicalNextKbUrl })
                : null,
          });
        } else if (
          input.kbUrl !== undefined &&
          canonicalizeWkbEndpointUrl(validatedNextConfig.kbUrl) !==
            canonicalizeWkbEndpointUrl(runtime.config.kbUrl)
        ) {
          const existingWkbOpt = yield* readSecretBytesStrict(SECRET_WKB_TOKEN);
          if (Option.isSome(existingWkbOpt)) {
            secretMutations.push({
              name: SECRET_WKB_TOKEN,
              value: null,
            });
          }
        }
        if (nextProxySecret !== undefined) {
          secretMutations.push({
            name: SECRET_PROXY_URL,
            value: nextProxySecret,
          });
        }
        if (nextDefaultChannelProxySecret !== undefined) {
          secretMutations.push({
            name: defaultChannelProxyKey,
            value: nextDefaultChannelProxySecret,
          });
        }

        const shouldTouchDefaultChannel =
          input.telegramEnabled !== undefined ||
          input.allowedUserIds !== undefined ||
          input.telegramBotToken !== undefined ||
          (sanitizedProxyForConfig !== undefined &&
            existingDefaultTg !== undefined &&
            !sanitizedProxyForConfig.toLowerCase().startsWith("socks5:"));

        const previousRuntimeConfig = runtime.config;
        yield* runTransactionalSecretCommit(
          secretMutations,
          Effect.gen(function* () {
            yield* Effect.tryPromise({
              try: () =>
                runtime.updateConfig(configPatch, {
                  confirmLegacyProxyMigrated: shouldConfirmLegacyProxyAfterWrite,
                }),
              catch: (error) => mapWagentError(error),
            });

            if (shouldTouchDefaultChannel) {
              const allowedStrings =
                input.allowedUserIds !== undefined
                  ? [
                      ...new Set(
                        input.allowedUserIds.filter((id) => Number.isSafeInteger(id) && id > 0),
                      ),
                    ].map(String)
                  : existingDefaultTg?.allowedUserIds;
              const nextProxyForChannel =
                sanitizedProxyForConfig !== undefined &&
                !sanitizedProxyForConfig.toLowerCase().startsWith("socks5:")
                  ? sanitizedProxyForConfig
                  : undefined;

              const channelExit = yield* Effect.exit(
                Effect.tryPromise({
                  try: () =>
                    channelsStore.upsertChannel({
                      expectedRevision: channelsSnap.revision,
                      channel: {
                        id: DEFAULT_TELEGRAM_CHANNEL_ID,
                        kind: "telegram",
                        label: existingDefaultTg?.label ?? "Telegram (Default)",
                        enabled: input.telegramEnabled ?? existingDefaultTg?.enabled ?? false,
                        defaultBotId: existingDefaultTg?.defaultBotId ?? "default",
                        hostEnvironmentId:
                          existingDefaultTg?.hostEnvironmentId ?? channelsStore.hostEnvironmentId,
                        allowedUserIds: allowedStrings,
                        // Only seed approvers when creating telegram-default; never auto-promote paired users on edit.
                        approverUserIds: existingDefaultTg
                          ? existingDefaultTg.approverUserIds
                          : (allowedStrings ?? []),
                        proxy: nextProxyForChannel,
                        dmPolicy: existingDefaultTg?.dmPolicy ?? "pairing",
                        groupPolicy: existingDefaultTg?.groupPolicy ?? "disabled",
                        streamMode: existingDefaultTg?.streamMode ?? "edit",
                      },
                    }),
                  catch: (error) => mapWagentError(error),
                }),
              );
              if (channelExit._tag === "Failure") {
                yield* Effect.tryPromise({
                  try: () =>
                    runtime.updateConfig({
                      workspace: previousRuntimeConfig.workspace,
                      model: previousRuntimeConfig.model,
                      kbUrl: previousRuntimeConfig.kbUrl,
                      kbDir: previousRuntimeConfig.kbDir,
                      confirmTimeoutSec: previousRuntimeConfig.confirmTimeoutSec,
                      proxy: previousRuntimeConfig.proxy,
                      agentDir: previousRuntimeConfig.agentDir,
                    }),
                  catch: (error) => mapWagentError(error),
                }).pipe(Effect.ignore);
                return yield* Effect.failCause(channelExit.cause);
              }
            }
          }),
          "Wagent config update failed; rollback failed for ",
        );

        if (input.telegramBotToken !== undefined) {
          legacyTelegramTokenFallbackAllowed = false;
        }
      }),
    );

    botOrchestrator.revokeUnauthorizedRuns("Wagent configuration updated");
    yield* syncChannelsEffect;
    yield* Effect.tryPromise({
      try: () =>
        botRegistry.syncDefaultBotModelFromLegacyConfig({
          provider: runtime.config.model.provider,
          modelId: runtime.config.model.id,
          thinking: runtime.config.model.thinking,
        }),
      catch: (error) => mapWagentError(error),
    }).pipe(Effect.ignore);
    yield* Effect.tryPromise({
      try: () => runtime.refreshExports(),
      catch: (error) => mapWagentError(error),
    }).pipe(Effect.ignore);
    yield* refreshSecretFlagsEffect(runtime.config.kbUrl);
    yield* emitImmediateBotsChanged();
    const stampedStatus = yield* emitImmediateStatusChanged();
    return { status: stampedStatus };
  });

  const resolveBotThreadBinding: WagentService["Service"]["resolveBotThreadBinding"] = (threadId) =>
    Effect.sync(() => t3ProviderHandle.resolveThreadBinding(threadId));

  const resolveBotPolicy: WagentService["Service"]["resolveBotPolicy"] = Effect.fn(
    "WagentService.resolveBotPolicy",
  )(function* (botId) {
    const bot = botRegistry.getBot(botId);
    if (!bot || !bot.enabled || bot.toolPreset !== "full" || bot.brain.kind !== "t3_provider") {
      return { enableBrowser: false, allowedProjectIds: [] } satisfies WagentBotM4Policy;
    }
    const t3ProviderEnabled = yield* readT3ProviderEnabledEffect();
    if (!t3ProviderEnabled) {
      return { enableBrowser: false, allowedProjectIds: [] } satisfies WagentBotM4Policy;
    }
    const candidateProjectIds = bot.allowedProjectIds.filter((pid) => !isWagentBotProjectId(pid));
    const allowedProjectIds: Array<string> = [];
    if (candidateProjectIds.length > 0) {
      if (Option.isSome(projectsOpt)) {
        const activeShells = yield* projectsOpt.value
          .listShells({
            projectIds: candidateProjectIds.map((pid) => ProjectId.make(pid)),
          })
          .pipe(Effect.orElseSucceed(() => []));
        const activeById = new Map<string, string>(
          activeShells.map((shell) => [shell.id, shell.workspaceRoot]),
        );
        for (const pid of candidateProjectIds) {
          const workspaceRoot = activeById.get(pid);
          if (workspaceRoot === undefined) continue;
          if (yield* isScratchProjectIdEffect(pid, workspaceRoot)) continue;
          allowedProjectIds.push(pid);
        }
      } else {
        for (const pid of candidateProjectIds) {
          if (yield* isScratchProjectIdEffect(pid)) continue;
          allowedProjectIds.push(pid);
        }
      }
    }
    return {
      enableBrowser: bot.enableBrowser === true,
      allowedProjectIds,
    } satisfies WagentBotM4Policy;
  });

  const recordBotCodingThreadLaunch: WagentService["Service"]["recordBotCodingThreadLaunch"] =
    Effect.fn("WagentService.recordBotCodingThreadLaunch")(function* (event) {
      const nowIso = DateTime.formatIso(yield* DateTime.now);
      const link: WagentCodingThreadLink = {
        threadId: event.threadId.slice(0, 256),
        projectId: event.projectId.slice(0, 128),
        title: (event.title.trim() || "Coding Task").slice(0, 200),
        branch: event.branch?.trim() ? event.branch.trim().slice(0, 256) : null,
        worktreePath: event.worktreePath?.trim() ? event.worktreePath.trim().slice(0, 1024) : null,
        resumeUrl: event.resumeUrl.slice(0, 1024),
        createdAt: nowIso,
      };
      const recorded = yield* configMutationLock.withPermits(1)(
        Effect.gen(function* () {
          if (pendingBotCleanupIds.has(event.botId) || !botRegistry.getBot(event.botId)) {
            return false;
          }
          if (event.callerThreadId !== undefined) {
            t3ProviderHandle.attachCodingThreadLink(event.callerThreadId, {
              threadId: link.threadId,
              title: link.title,
              resumeUrl: link.resumeUrl,
            });
          }
          const existing = codingThreadsByBot.get(event.botId) ?? [];
          const next = [link, ...existing.filter((item) => item.threadId !== link.threadId)].slice(
            0,
            MAX_CODING_THREADS_PER_BOT,
          );
          codingThreadsByBot.set(event.botId, next);
          yield* Effect.tryPromise({
            try: () => persistCodingThreads(),
            catch: (error) => mapWagentError(error),
          }).pipe(Effect.ignore);
          return true;
        }),
      );
      if (recorded) {
        yield* emitImmediateBotsChanged().pipe(Effect.asVoid);
      }
    });

  const executeBotToolFromMcp: WagentService["Service"]["executeBotToolFromMcp"] = Effect.fn(
    "WagentService.executeBotToolFromMcp",
  )(function* (input) {
    const mcpToolName = `wagent_bot_${input.toolName}`;
    if (input.isSubagent) {
      return yield* new WagentValidationError({
        reason: `Tool '${mcpToolName}' is blocked for delegated subagent threads.`,
      });
    }

    const active = t3ProviderHandle.getActiveRunBinding(input.threadId);
    if (active !== undefined && active.botId !== input.wagentBotId) {
      return yield* new WagentValidationError({
        reason: `Wagent Bot binding mismatch for thread '${input.threadId}'.`,
      });
    }

    // Fail-closed: all wagent_bot_* tools require an active bound Wagent Bot main run.
    if (active === undefined) {
      return yield* new WagentValidationError({
        reason: `Tool '${mcpToolName}' requires an active bound Wagent Bot main run.`,
      });
    }

    const toolCore = buildBotToolCoreForRun({
      preset: active.botToolPreset,
      trust: active.trust,
      source: active.source,
      botTimezone: active.botTimezone,
      includeHandoffTool: true,
      channelTarget: active.channelTarget,
      onSendFile: active.onSendFile,
      onTaint: active.onTaint,
    });

    return yield* Effect.tryPromise({
      try: (mcpSignal) => {
        const controller = new AbortController();
        const onAbort = () => controller.abort();
        if (mcpSignal.aborted || active.signal.aborted) {
          controller.abort();
        } else {
          mcpSignal.addEventListener("abort", onAbort, { once: true });
          active.signal.addEventListener("abort", onAbort, { once: true });
        }
        return toolCore
          .execute(input.toolName, input.args, {
            botId: active.botId,
            sessionKey: active.sessionKey,
            runId: active.runId,
            trust: active.trust,
            signal: controller.signal,
          })
          .finally(() => {
            mcpSignal.removeEventListener("abort", onAbort);
            active.signal.removeEventListener("abort", onAbort);
          });
      },
      catch: (error) => mapWagentError(error),
    });
  });

  const assertBotCanAttachRoutine: WagentService["Service"]["assertBotCanAttachRoutine"] =
    Effect.fn("WagentService.assertBotCanAttachRoutine")(function* (botId, options) {
      yield* assertPendingCleanupsLedgerHealthy();
      if (pendingBotCleanupIds.has(botId)) {
        return yield* new WagentRuntimeError({
          reason: `Bot '${botId}' still has pending resource cleanup and cannot attach or run routines.`,
        });
      }
      const bot = botRegistry.getBot(botId);
      if (!bot) {
        return yield* new WagentValidationError({
          reason: `Bot '${botId}' does not exist.`,
        });
      }
      if (options?.requireEnabled === true && !bot.enabled) {
        return yield* new WagentValidationError({
          reason: `Bot '${botId}' is currently disabled.`,
        });
      }
      if (bot.brain.kind !== "direct_api") {
        return yield* new WagentValidationError({
          reason:
            "Routines and webhooks execute in isolated subrun sessions and require a 'direct_api' brain (t3_provider is restricted to Owner main sessions).",
        });
      }
      return { timezone: bot.timezone };
    });

  const runRoutineSubrun: WagentService["Service"]["runRoutineSubrun"] = Effect.fn(
    "WagentService.runRoutineSubrun",
  )(function* (input) {
    yield* assertBotCanAttachRoutine(input.botId, { requireEnabled: true });

    const enqueued = yield* Effect.try({
      try: () =>
        botOrchestrator.enqueue({
          botId: input.botId,
          prompt: input.prompt,
          source: "subrun",
          sessionKey: `bot:${input.botId}:subrun:${input.runId}`,
          trust: "subrun",
        }),
      catch: (error) => mapWagentError(error),
    });

    if (input.forceTaint) {
      botOrchestrator.markRunTainted(enqueued.run.id);
    }

    const finished = yield* Effect.tryPromise({
      try: () => enqueued.completed,
      catch: (error) => mapWagentError(error),
    });

    const deliveredToChannels: Array<string> = [];
    if (
      input.delivery === "owner_im" &&
      finished.status === "completed" &&
      finished.output.trim().length > 0
    ) {
      const snap = channelsStore.getSnapshot();
      const bodyText = `⏱️ [${input.routineName}]\n${finished.output.trim().slice(0, 3_500)}`;
      const seenChannels = new Set<string>();
      for (const owner of snap.ownerIdentities) {
        if (input.deliveryChannelId && owner.channelId !== input.deliveryChannelId) continue;
        const dmChatId = owner.dmChatId?.trim();
        if (!dmChatId) continue;
        if (seenChannels.has(owner.channelId)) continue;
        const channel = snap.channels.find((ch) => ch.id === owner.channelId);
        if (!channel || !channel.enabled || !channelManager.isChannelRunning(channel.id)) {
          continue;
        }
        seenChannels.add(owner.channelId);
        const sentOk = yield* Effect.tryPromise({
          try: () =>
            messageBus.publishOutbound({
              channelId: channel.id,
              chatId: dmChatId,
              text: bodyText,
            }),
          catch: () => false,
        }).pipe(
          Effect.as(true),
          Effect.orElseSucceed(() => false),
        );
        if (sentOk) {
          deliveredToChannels.push(channel.id);
        }
      }
    }

    const status: "completed" | "failed" | "cancelled" =
      finished.status === "completed"
        ? "completed"
        : finished.status === "cancelled"
          ? "cancelled"
          : "failed";
    return {
      status,
      subrunSessionKey: finished.sessionKey,
      output: finished.output,
      error: finished.error,
      deliveredToChannels,
    };
  });

  const notifyRoutinesChanged: WagentService["Service"]["notifyRoutinesChanged"] = Effect.fn(
    "WagentService.notifyRoutinesChanged",
  )(function* (_botId) {
    yield* emitImmediateBotsChanged().pipe(Effect.asVoid);
  });

  const registerBotDeletedHook: WagentService["Service"]["registerBotDeletedHook"] = Effect.fn(
    "WagentService.registerBotDeletedHook",
  )(function* (hook) {
    botDeletedHooks.add(hook);
    if (
      pendingCleanupsLedgerError === null &&
      (pendingBotHookCleanupIds.size > 0 || pendingBotCleanupIds.size > 0)
    ) {
      yield* configMutationLock.withPermits(1)(
        Effect.gen(function* () {
          const candidates = new Set([...pendingBotHookCleanupIds, ...pendingBotCleanupIds]);
          for (const botId of candidates) {
            if (botRegistry.getBot(botId)) continue;
            const swept = yield* runBotCascadeCleanup(botId);
            if (!swept.ok) {
              yield* Effect.logWarning(
                "Pending Wagent Bot hook cleanup remained incomplete after hook registration",
                { botId, errors: swept.errors },
              );
            }
          }
        }),
      );
    }
    return () => {
      botDeletedHooks.delete(hook);
    };
  });

  return WagentService.of({
    status,
    getStatus,
    getBotsSnapshot,
    send,
    abort,
    newSession,
    decideApproval,
    answerInteraction,
    importExportToLibrary,
    convertToDoc,
    updateConfig,
    botsQuery,
    botsMutate,
    resolveBotThreadBinding,
    resolveBotPolicy,
    recordBotCodingThreadLaunch,
    executeBotToolFromMcp,
    assertBotCanAttachRoutine,
    runRoutineSubrun,
    notifyRoutinesChanged,
    registerBotDeletedHook,
    subscribe: PubSub.subscribe(eventsPubSub),
    subscribeBots: PubSub.subscribe(botEventsPubSub),
  });
});

export const layer = Layer.effect(WagentService, make());

export const makeLayer = (overrides?: WagentServiceTestOverrides) =>
  Layer.effect(WagentService, make(overrides));

export const layerBotThreadBindings: Layer.Layer<WagentBotThreadBindings, never, WagentService> =
  Layer.effect(
    WagentBotThreadBindings,
    Effect.gen(function* () {
      const wagent = yield* WagentService;
      return WagentBotThreadBindings.of({
        resolveThreadBinding: wagent.resolveBotThreadBinding,
        resolveBotPolicy: wagent.resolveBotPolicy,
        recordCodingThreadLaunch: wagent.recordBotCodingThreadLaunch,
      });
    }),
  );
