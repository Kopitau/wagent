// @effect-diagnostics nodeBuiltinImport:off globalTimers:off globalDate:off -- Pure non-Effect Feishu channel adapter coordinating WSClient long-connection, CardKit streaming, separated approval cards, DM pairing, resource downloads, and async /save receipts.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import type { ApprovalHub, ApprovalHubEvent } from "./approvalHub.ts";
import type {
  BotChannelAdapter,
  ChannelHealthState,
  ChannelSendTarget,
  RecoveredChannelRunAttachment,
} from "./channelAdapter.ts";
import type { ChannelDmPolicy, ChannelGroupPolicy, ChannelStreamMode } from "./channelsStore.ts";
import {
  buildFeishuApprovalCardJson,
  buildFeishuAskUserCardJson,
  buildFeishuResolvedApprovalCardJson,
  buildFeishuResolvedAskUserCardJson,
  FeishuCardKitCapabilityState,
  FeishuCardStreamer,
} from "./feishuCardStreamer.ts";
import {
  FEISHU_MAX_INBOUND_RESOURCE_BYTES,
  inferFeishuFileType,
  isFeishuImageFileName,
  redactFeishuSecrets,
  type FeishuCardActionResponse,
  type FeishuCardActionTriggerEvent,
  type FeishuMessageReceiveEvent,
  type FeishuPort,
  type FeishuWsSubscription,
} from "./feishuClient.ts";
import type { InteractionHub, InteractionHubEvent, PendingInteraction } from "./interactionHub.ts";
import type { InboundAttachment, MessageBus } from "./messageBus.ts";
import type { PairingStore } from "./pairingStore.ts";
import type { WagentRunProgressCallbacks } from "./runtime.ts";
import type { WagentPendingApproval, WagentRunRecord } from "./types.ts";

export const FEISHU_EVENT_DEDUP_TTL_MS = 10 * 60 * 1000;
const FEISHU_EVENT_DEDUP_MAX_ENTRIES = 4_096;
const FEISHU_TEXT_CHUNK_MAX_CHARS = 3_800;
const MAX_POST_IMAGES = 5;
const SHORT_CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const SHORT_CODE_LENGTH = 4;

export interface FeishuEnqueuedRun {
  readonly runId: string;
  readonly completed: Promise<WagentRunRecord>;
}

export interface FeishuSaveUrlResult {
  readonly title: string;
  readonly savedRelativePaths: ReadonlyArray<string>;
  readonly warnings: ReadonlyArray<string>;
}

export interface FeishuCallerContext {
  readonly chatId: string;
  readonly openId: string;
  readonly threadId?: string | undefined;
  readonly isDirectMessage: boolean;
}

export interface FeishuChannelRuntimePort {
  readonly getAllowedUserIds: () => ReadonlyArray<string>;
  readonly getApproverUserIds?: (() => ReadonlyArray<string>) | undefined;
  readonly getDmPolicy?: (() => ChannelDmPolicy) | undefined;
  readonly getGroupPolicy?: (() => ChannelGroupPolicy) | undefined;
  readonly getStreamMode?: (() => ChannelStreamMode) | undefined;
  readonly getInboxDir: () => string;
  readonly getSummaryStatus: (ctx?: FeishuCallerContext) => string;
  readonly listAvailableBots?: ((ctx: FeishuCallerContext) => string | Promise<string>) | undefined;
  readonly selectActiveBot?:
    | ((
        ctx: FeishuCallerContext,
        botId: string,
      ) =>
        | { readonly ok: boolean; readonly message: string }
        | Promise<{ readonly ok: boolean; readonly message: string }>)
    | undefined;
  readonly bindTopic?:
    | ((
        ctx: FeishuCallerContext,
        botId: string,
        projectId?: string | undefined,
      ) =>
        | { readonly ok: boolean; readonly message: string }
        | Promise<{ readonly ok: boolean; readonly message: string }>)
    | undefined;
  readonly unbindTopic?:
    | ((
        ctx: FeishuCallerContext,
      ) =>
        | { readonly ok: boolean; readonly message: string }
        | Promise<{ readonly ok: boolean; readonly message: string }>)
    | undefined;
  readonly describeTopic?: ((ctx: FeishuCallerContext) => string | Promise<string>) | undefined;
  readonly dispatchFromFeishu: (input: {
    readonly prompt: string;
    readonly chatId: string;
    readonly openId: string;
    readonly threadId?: string | undefined;
    readonly replyToMessageId?: string | undefined;
    readonly isDirectMessage?: boolean | undefined;
    readonly onFile?: (
      filePath: string,
      caption?: string,
      preloadedBytes?: Uint8Array,
      signal?: AbortSignal,
    ) => Promise<void>;
    readonly onProgress?: WagentRunProgressCallbacks | undefined;
  }) => FeishuEnqueuedRun | Promise<FeishuEnqueuedRun>;
  readonly saveUrl?:
    | ((input: {
        readonly url: string;
        readonly pdf?: boolean | undefined;
        readonly signal?: AbortSignal | undefined;
      }) => Promise<FeishuSaveUrlResult>)
    | undefined;
  readonly abortActive: (ctx?: FeishuCallerContext) => Promise<boolean>;
  readonly resetSession: (ctx?: FeishuCallerContext) => Promise<void>;
  readonly isRunAuthorized?: ((runId: string) => boolean) | undefined;
  readonly onRunRevoked?: ((runId: string, listener: () => void) => () => void) | undefined;
}

interface BoundFeishuApprovalTarget {
  readonly userId: string;
  readonly chatId: string;
  readonly messageId: string;
}

interface BoundFeishuApprovalRecord {
  readonly approvalId: string;
  readonly channelId: string;
  readonly shortCode: string;
  readonly targets: Array<BoundFeishuApprovalTarget>;
}

interface DedupEntry {
  readonly expiresAtMs: number;
  readonly cardActionResponse?: FeishuCardActionResponse | undefined;
}

interface ParsedFeishuInboundContent {
  readonly text: string;
  readonly resources: ReadonlyArray<{
    readonly fileKey: string;
    readonly type: "file" | "image";
    readonly suggestedName: string;
  }>;
}

function generateApprovalShortCode(activeCodes: ReadonlySet<string>): string {
  for (let attempt = 0; attempt < 32; attempt += 1) {
    const bytes = NodeCrypto.randomBytes(SHORT_CODE_LENGTH);
    let code = "";
    for (let i = 0; i < SHORT_CODE_LENGTH; i += 1) {
      code += SHORT_CODE_ALPHABET[bytes[i]! & 31]!;
    }
    if (!activeCodes.has(code)) return code;
  }
  return NodeCrypto.randomBytes(2).toString("hex").toUpperCase();
}

function splitFeishuTextChunks(
  text: string,
  maxChars = FEISHU_TEXT_CHUNK_MAX_CHARS,
): Array<string> {
  const normalized = text.trim() || "（无输出）";
  if (normalized.length <= maxChars) return [normalized];
  const out: Array<string> = [];
  let cursor = 0;
  while (cursor < normalized.length) {
    let end = Math.min(normalized.length, cursor + maxChars);
    if (end < normalized.length) {
      const newline = normalized.lastIndexOf("\n", end);
      if (newline > cursor + Math.floor(maxChars / 2)) {
        end = newline;
      }
    }
    out.push(normalized.slice(cursor, end));
    cursor = end;
    while (cursor < normalized.length && normalized[cursor] === "\n") {
      cursor += 1;
    }
  }
  return out;
}

function sanitizeInboxFileName(rawName: string, fallbackExt: string): string {
  const base = NodePath.basename(rawName.replaceAll("\\", "/")).trim();
  const cleaned = base
    .replaceAll(/[^A-Za-z0-9._\u4e00-\u9fff-]/gu, "_")
    .replace(/^\.+/u, "")
    .slice(0, 80);
  if (!cleaned) {
    return `attachment${fallbackExt}`;
  }
  return cleaned;
}

function parsePostRichText(parsed: Record<string, unknown>): ParsedFeishuInboundContent {
  // Feishu `post` content may either have `{ title, content }` directly or be locale-keyed `{ zh_cn: { title, content } }`.
  let root: Record<string, unknown> = parsed;
  if (!Array.isArray(parsed["content"])) {
    for (const value of Object.values(parsed)) {
      if (
        value &&
        typeof value === "object" &&
        Array.isArray((value as Record<string, unknown>)["content"])
      ) {
        root = value as Record<string, unknown>;
        break;
      }
    }
  }
  const lines: Array<string> = [];
  const resources: Array<{
    readonly fileKey: string;
    readonly type: "file" | "image";
    readonly suggestedName: string;
  }> = [];

  if (typeof root["title"] === "string" && root["title"].trim()) {
    lines.push(root["title"].trim());
  }
  const paragraphs = Array.isArray(root["content"]) ? root["content"] : [];
  for (const para of paragraphs) {
    if (!Array.isArray(para)) continue;
    const parts: Array<string> = [];
    for (const node of para) {
      if (!node || typeof node !== "object") continue;
      const item = node as Record<string, unknown>;
      const tag = typeof item["tag"] === "string" ? item["tag"] : "";
      if (tag === "text" && typeof item["text"] === "string") {
        parts.push(item["text"]);
      } else if (tag === "a") {
        const label = typeof item["text"] === "string" ? item["text"] : "";
        const href = typeof item["href"] === "string" ? item["href"] : "";
        parts.push(href ? (label && label !== href ? `${label} (${href})` : href) : label);
      } else if (tag === "at" && typeof item["user_name"] === "string") {
        parts.push(`@${item["user_name"]}`);
      } else if (
        tag === "img" &&
        typeof item["image_key"] === "string" &&
        item["image_key"].trim() &&
        resources.length < MAX_POST_IMAGES
      ) {
        resources.push({
          fileKey: item["image_key"].trim(),
          type: "image",
          suggestedName: `image-${resources.length + 1}.png`,
        });
      }
    }
    const line = parts.join("").trim();
    if (line) lines.push(line);
  }
  return { text: lines.join("\n").trim(), resources };
}

function parseInboundMessageContent(
  messageType: string | undefined,
  rawContent: string | undefined,
): ParsedFeishuInboundContent {
  if (!rawContent) {
    return { text: "", resources: [] };
  }
  let parsed: Record<string, unknown>;
  try {
    const val: unknown = JSON.parse(rawContent);
    parsed = val && typeof val === "object" ? (val as Record<string, unknown>) : {};
  } catch {
    return { text: rawContent.trim(), resources: [] };
  }

  const kind = (messageType ?? "text").toLowerCase();
  if (kind === "text") {
    return {
      text: typeof parsed["text"] === "string" ? parsed["text"].trim() : "",
      resources: [],
    };
  }
  if (kind === "post") {
    return parsePostRichText(parsed);
  }
  if (kind === "image") {
    const imageKey = typeof parsed["image_key"] === "string" ? parsed["image_key"].trim() : "";
    return {
      text: "",
      resources: imageKey ? [{ fileKey: imageKey, type: "image", suggestedName: "image.png" }] : [],
    };
  }
  if (kind === "file" || kind === "audio" || kind === "media") {
    const fileKey = typeof parsed["file_key"] === "string" ? parsed["file_key"].trim() : "";
    const fileName =
      typeof parsed["file_name"] === "string" && parsed["file_name"].trim()
        ? parsed["file_name"].trim()
        : `${kind}.bin`;
    return {
      text: "",
      resources: fileKey ? [{ fileKey, type: "file", suggestedName: fileName }] : [],
    };
  }
  return {
    text: typeof parsed["text"] === "string" ? parsed["text"].trim() : "",
    resources: [],
  };
}

function stripFeishuMentionPlaceholders(
  text: string,
  mentions: ReadonlyArray<{ readonly key?: string | undefined }> | undefined,
): string {
  let out = text;
  if (mentions) {
    for (const mention of mentions) {
      if (mention.key) {
        out = out.replaceAll(mention.key, " ");
      }
    }
  }
  return out
    .replaceAll(/@_user_\d+/gu, " ")
    .replace(/[ \t]{2,}/gu, " ")
    .trim();
}

function parseSaveCommand(
  text: string,
): { readonly url: string; readonly pdf: boolean } | { readonly error: string } | null {
  const trimmed = text.trim();
  if (!/^\/save(?:\s|$)/iu.test(trimmed)) return null;
  const rest = trimmed.replace(/^\/save/iu, "").trim();
  if (!rest) {
    return { error: "用法：`/save <https://...>` 或 `/save --pdf <https://...>`" };
  }
  const tokens = rest.split(/\s+/u).filter(Boolean);
  let pdf = false;
  let candidateUrl = "";
  for (const token of tokens) {
    if (token === "--pdf" || token.toLowerCase() === "pdf") {
      pdf = true;
    } else if (!candidateUrl) {
      candidateUrl = token;
    }
  }
  if (!candidateUrl) {
    return { error: "用法：`/save <https://...>` 或 `/save --pdf <https://...>`" };
  }
  try {
    const parsed = new URL(candidateUrl);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return { error: "仅支持保存 http:// 或 https:// 链接。" };
    }
    return { url: parsed.toString(), pdf };
  } catch {
    return { error: "链接格式无效，请输入完整的 http:// 或 https:// URL。" };
  }
}

export interface FeishuChannelOptions {
  readonly channelId: string;
  readonly feishu: FeishuPort;
  readonly runtime: FeishuChannelRuntimePort;
  readonly approvalHub: ApprovalHub;
  readonly interactionHub?: InteractionHub | undefined;
  readonly pairingStore?: PairingStore | undefined;
  readonly messageBus?: MessageBus | undefined;
  readonly botOpenId?: string | undefined;
  readonly capabilityState?: FeishuCardKitCapabilityState | undefined;
  readonly eventDedupTtlMs?: number | undefined;
  readonly cardKitThrottleMs?: number | undefined;
  readonly fallbackThrottleMs?: number | undefined;
  readonly streamingRenewIntervalMs?: number | undefined;
  readonly now?: (() => number) | undefined;
  readonly onHealthChange?: ((health: ChannelHealthState) => void) | undefined;
  readonly onPairingChange?: (() => void) | undefined;
}

export class FeishuChannel implements BotChannelAdapter {
  readonly channelId: string;
  readonly kind = "feishu" as const;

  readonly #feishu: FeishuPort;
  readonly #runtime: FeishuChannelRuntimePort;
  readonly #approvalHub: ApprovalHub;
  readonly #interactionHub: InteractionHub | undefined;
  readonly #pairingStore: PairingStore | undefined;
  readonly #messageBus: MessageBus | undefined;
  readonly #capabilityState: FeishuCardKitCapabilityState;
  readonly #eventDedupTtlMs: number;
  readonly #cardKitThrottleMs: number | undefined;
  readonly #fallbackThrottleMs: number | undefined;
  readonly #streamingRenewIntervalMs: number | undefined;
  readonly #now: () => number;
  readonly #onHealthChange: ((health: ChannelHealthState) => void) | undefined;
  readonly #onPairingChange: (() => void) | undefined;

  readonly #seenEvents = new Map<string, DedupEntry>();
  readonly #knownUserChats = new Map<string, string>();
  readonly #approvalBindings = new Map<string, BoundFeishuApprovalRecord>();
  readonly #recentlyResolvedApprovals = new Map<string, WagentPendingApproval>();
  readonly #interactionMessages = new Map<
    string,
    { readonly chatId: string; readonly messageId: string }
  >();
  readonly #deliveringInteractionIds = new Set<string>();
  readonly #recentlyResolvedInteractions = new Map<string, PendingInteraction>();
  readonly #inlineResolvedMessages = new Set<string>();
  readonly #runOwners = new Map<string, { readonly userId: string; readonly chatId: string }>();
  readonly #inflightDeliveries = new Set<Promise<void>>();
  readonly #inflightApprovals = new Set<Promise<void>>();
  readonly #activeStreamers = new Set<FeishuCardStreamer>();

  #wsSubscription: FeishuWsSubscription | null = null;
  #ingressAbort: AbortController | null = null;
  #outboundAbort: AbortController | null = null;
  #unsubscribeApproval: (() => void) | null = null;
  #unsubscribeInteraction: (() => void) | null = null;
  #startGeneration = 0;
  #running = false;
  #acceptingIngress = false;
  #health: ChannelHealthState = { status: "stopped", lastError: null };
  #botOpenId: string | null = null;
  #botInfoAttempted = false;

  constructor(options: FeishuChannelOptions) {
    this.channelId = options.channelId.trim() || "feishu-default";
    this.#feishu = options.feishu;
    this.#runtime = options.runtime;
    this.#approvalHub = options.approvalHub;
    this.#interactionHub = options.interactionHub;
    this.#pairingStore = options.pairingStore;
    this.#messageBus = options.messageBus;
    this.#botOpenId = options.botOpenId?.trim() || null;
    this.#capabilityState = options.capabilityState ?? new FeishuCardKitCapabilityState();
    this.#eventDedupTtlMs = Math.max(
      1_000,
      Math.floor(options.eventDedupTtlMs ?? FEISHU_EVENT_DEDUP_TTL_MS),
    );
    this.#cardKitThrottleMs = options.cardKitThrottleMs;
    this.#fallbackThrottleMs = options.fallbackThrottleMs;
    this.#streamingRenewIntervalMs = options.streamingRenewIntervalMs;
    this.#now = options.now ?? (() => Date.now());
    this.#onHealthChange = options.onHealthChange;
    this.#onPairingChange = options.onPairingChange;
  }

  get isRunning(): boolean {
    return this.#running;
  }

  get activeStreamerCount(): number {
    return this.#activeStreamers.size;
  }

  get capabilityState(): FeishuCardKitCapabilityState {
    return this.#capabilityState;
  }

  getHealth(): ChannelHealthState {
    return { ...this.#health };
  }

  onConfigSaved(): void {
    this.#capabilityState.resetForConfigSave();
  }

  #setHealth(next: ChannelHealthState): void {
    const sanitizedError = next.lastError
      ? redactFeishuSecrets(next.lastError).slice(0, 500)
      : null;
    if (this.#health.status === next.status && this.#health.lastError === sanitizedError) {
      return;
    }
    this.#health = { status: next.status, lastError: sanitizedError };
    try {
      this.#onHealthChange?.({ ...this.#health });
    } catch {
      // Health listeners must not destabilize channel handling.
    }
  }

  async start(): Promise<void> {
    if (this.#running) return;
    const generation = ++this.#startGeneration;
    this.#running = true;
    this.#acceptingIngress = true;
    this.#ingressAbort = new AbortController();
    this.#outboundAbort = new AbortController();
    this.#setHealth({ status: "starting", lastError: null });
    this.#unsubscribeApproval = this.#approvalHub.subscribe((event) => {
      const task = this.#handleApprovalEvent(event).catch(() => undefined);
      this.#inflightApprovals.add(task);
      void task.finally(() => {
        this.#inflightApprovals.delete(task);
      });
    });
    if (this.#interactionHub) {
      this.#unsubscribeInteraction = this.#interactionHub.subscribe((event) => {
        const task = this.#handleInteractionEvent(event).catch(() => undefined);
        this.#inflightApprovals.add(task);
        void task.finally(() => {
          this.#inflightApprovals.delete(task);
        });
      });
    }

    try {
      const subscription = await this.#feishu.startWebSocket({
        onMessage: async (event) => {
          await this.processMessageEvent(event);
        },
        onCardAction: (event) => this.handleCardAction(event),
        onReady: () => {
          if (generation !== this.#startGeneration || !this.#running) return;
          this.#setHealth({ status: "connected", lastError: null });
          void this.#ensureBotIdentity(this.#ingressAbort?.signal);
          this.#replayPendingInteractions();
        },
        onReconnecting: () => {
          if (generation !== this.#startGeneration || !this.#running) return;
          this.#setHealth({ status: "starting", lastError: "Reconnecting to Feishu WebSocket..." });
        },
        onReconnected: () => {
          if (generation !== this.#startGeneration || !this.#running) return;
          this.#setHealth({ status: "connected", lastError: null });
          this.#replayPendingInteractions();
        },
        onError: (err) => {
          if (generation !== this.#startGeneration || !this.#running) return;
          // SDK `onError` signals terminal WS failure (fatal endpoint error or exhausted retries).
          // Tear down ingress + approval subscription and flip `isRunning = false` so ChannelManager
          // releases the lease and saving settings cleanly recovers the channel.
          this.#startGeneration += 1;
          this.#acceptingIngress = false;
          this.#running = false;
          this.#ingressAbort?.abort();
          this.#unsubscribeApproval?.();
          this.#unsubscribeApproval = null;
          this.#unsubscribeInteraction?.();
          this.#unsubscribeInteraction = null;
          const deadSub = this.#wsSubscription;
          this.#wsSubscription = null;
          if (deadSub) {
            void Promise.resolve(deadSub.close()).catch(() => undefined);
          }
          this.#setHealth({ status: "error", lastError: err.message });
        },
      });

      if (!this.#running || !this.#acceptingIngress || generation !== this.#startGeneration) {
        await Promise.resolve(subscription.close()).catch(() => undefined);
        return;
      }
      this.#wsSubscription = subscription;
      this.#replayPendingInteractions();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.#acceptingIngress = false;
      this.#running = false;
      this.#unsubscribeApproval?.();
      this.#unsubscribeApproval = null;
      this.#unsubscribeInteraction?.();
      this.#unsubscribeInteraction = null;
      this.#setHealth({ status: "error", lastError: message });
      throw error;
    }
  }

  async stopIngress(): Promise<void> {
    this.#startGeneration += 1;
    this.#acceptingIngress = false;
    this.#ingressAbort?.abort();
    const sub = this.#wsSubscription;
    this.#wsSubscription = null;
    if (sub) {
      await Promise.resolve(sub.close()).catch(() => undefined);
    }
  }

  async flushAndStop(options?: { readonly graceMs?: number | undefined }): Promise<void> {
    const graceMs = Math.max(0, options?.graceMs ?? 2_000);
    if (graceMs === 0) {
      this.#running = false;
      this.#unsubscribeApproval?.();
      this.#unsubscribeApproval = null;
      this.#unsubscribeInteraction?.();
      this.#unsubscribeInteraction = null;
      this.#outboundAbort?.abort();
    }
    await this.stopIngress();
    const pendingTasks = [...this.#inflightDeliveries, ...this.#inflightApprovals];
    if (graceMs > 0 && pendingTasks.length > 0) {
      await Promise.race([
        Promise.allSettled(pendingTasks),
        new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, graceMs);
          timer.unref?.();
        }),
      ]);
    }

    // Abort remaining outbound HTTP/CardKit/save tasks BEFORE stopping streamers so the grace period
    // strictly bounds total shutdown time instead of waiting on stalled requests/retries.
    this.#running = false;
    this.#unsubscribeApproval?.();
    this.#unsubscribeApproval = null;
    this.#unsubscribeInteraction?.();
    this.#unsubscribeInteraction = null;
    this.#outboundAbort?.abort();

    const streamers = [...this.#activeStreamers];
    this.#activeStreamers.clear();
    const remaining = [
      ...streamers.map((streamer) => streamer.stop()),
      ...this.#inflightDeliveries,
      ...this.#inflightApprovals,
    ];
    if (remaining.length > 0) {
      await Promise.race([
        Promise.allSettled(remaining),
        new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, 500);
          timer.unref?.();
        }),
      ]);
    }

    this.#inflightDeliveries.clear();
    this.#inflightApprovals.clear();
    this.#approvalBindings.clear();
    this.#recentlyResolvedApprovals.clear();
    this.#interactionMessages.clear();
    this.#deliveringInteractionIds.clear();
    this.#recentlyResolvedInteractions.clear();
    this.#inlineResolvedMessages.clear();
    this.#runOwners.clear();
    this.#seenEvents.clear();
    this.#setHealth({ status: "stopped", lastError: null });
  }

  async sendText(
    target: ChannelSendTarget,
    text: string,
    signal?: AbortSignal,
  ): Promise<{ readonly messageId: string }> {
    const outboundSignal = this.#outboundAbort?.signal;
    const effectiveSignal =
      outboundSignal && signal
        ? AbortSignal.any([outboundSignal, signal])
        : (signal ?? outboundSignal);
    const parts = splitFeishuTextChunks(text);
    let lastId = "";
    for (let i = 0; i < parts.length; i += 1) {
      if (effectiveSignal?.aborted) {
        throw new Error("Feishu sendText aborted.");
      }
      const content = JSON.stringify({ text: parts[i]! });
      const res =
        i === 0 && target.replyToMessageId
          ? await this.#feishu.replyMessage(
              {
                messageId: target.replyToMessageId,
                msgType: "text",
                content,
                ...(target.threadId ? { replyInThread: true } : {}),
              },
              effectiveSignal,
            )
          : await this.#feishu.sendMessage(
              {
                receiveIdType: "chat_id",
                receiveId: target.chatId,
                msgType: "text",
                content,
              },
              effectiveSignal,
            );
      lastId = res.messageId;
    }
    return { messageId: lastId };
  }

  #replayPendingInteractions(): void {
    if (!this.#interactionHub || !this.#running) return;
    for (const pending of this.#interactionHub.listPending({ channelId: this.channelId })) {
      if (pending.channelBinding) continue;
      if (
        pending.channelTarget?.kind !== "feishu" ||
        pending.channelTarget.channelId !== this.channelId
      ) {
        continue;
      }
      const task = this.#handleInteractionEvent({
        type: "interaction_requested",
        interaction: pending,
      }).catch(() => undefined);
      this.#inflightApprovals.add(task);
      void task.finally(() => {
        this.#inflightApprovals.delete(task);
      });
    }
  }

  attachRecoveredRun(input: {
    readonly target: ChannelSendTarget;
    readonly userId: string;
    readonly isDirectMessage: boolean;
    readonly isStillAuthorized: () => boolean;
    readonly onRunRevoked?: ((runId: string, listener: () => void) => () => void) | undefined;
  }): RecoveredChannelRunAttachment {
    const deliveryAbort = new AbortController();
    const deliverySignal: AbortSignal = this.#outboundAbort
      ? AbortSignal.any([this.#outboundAbort.signal, deliveryAbort.signal])
      : deliveryAbort.signal;
    const chatId = input.target.chatId;
    const replyToMessageId = input.target.replyToMessageId;
    const threadId = input.target.threadId;
    const openId = input.userId;
    const canDeliver = (): boolean =>
      !deliverySignal.aborted && this.#isUserAllowed(openId) && input.isStillAuthorized();
    const streamer = new FeishuCardStreamer({
      feishu: this.#feishu,
      chatId,
      ...(replyToMessageId ? { replyToMessageId } : {}),
      streamMode: this.#getStreamMode(),
      capabilityState: this.#capabilityState,
      signal: deliverySignal,
      canUpdate: canDeliver,
      cardKitThrottleMs: this.#cardKitThrottleMs,
      fallbackThrottleMs: this.#fallbackThrottleMs,
      renewIntervalMs: this.#streamingRenewIntervalMs,
      now: this.#now,
    });
    this.#activeStreamers.add(streamer);
    let accumulatedStreamText = "";

    return {
      onProgress: {
        onTool: (label) => {
          if (!canDeliver()) return;
          streamer.onTool(label);
        },
        onText: (chunk) => {
          if (!canDeliver() || !chunk) return;
          accumulatedStreamText += chunk;
          streamer.onText(accumulatedStreamText);
        },
      },
      onFile: async (filePath, caption, preloadedBytes, fileSignal) => {
        const uploadSignal = fileSignal
          ? AbortSignal.any([deliverySignal, fileSignal])
          : deliverySignal;
        if (!canDeliver() || uploadSignal.aborted) return;
        await this.sendFile({ chatId }, filePath, caption, uploadSignal, preloadedBytes);
      },
      attachCompletion: (runId, completed) => {
        const unsubRevoke = (input.onRunRevoked ?? this.#runtime.onRunRevoked)?.(runId, () => {
          deliveryAbort.abort(new Error("Authorization revoked"));
        });
        if (input.isDirectMessage) {
          this.#runOwners.set(runId, { userId: openId, chatId });
        }
        const delivery = completed
          .then(async (finalRun) => {
            const revoked =
              finalRun.status === "cancelled" &&
              Boolean(finalRun.error?.toLowerCase().includes("authorization revoked"));
            if (!canDeliver() || revoked) {
              return;
            }
            const replyText =
              finalRun.status === "failed"
                ? `执行失败：${finalRun.error ?? "未知错误"}`
                : finalRun.status === "cancelled"
                  ? "任务已中止。"
                  : finalRun.output.trim() || "（无输出）";
            const status =
              finalRun.status === "failed"
                ? "failed"
                : finalRun.status === "cancelled"
                  ? "cancelled"
                  : "completed";
            const finalized = await streamer.finalize(replyText, { status });
            if (!finalized.delivered && canDeliver()) {
              await this.sendText(
                {
                  chatId,
                  ...(replyToMessageId ? { replyToMessageId } : {}),
                  ...(threadId ? { threadId } : {}),
                },
                replyText,
                deliverySignal,
              );
            }
          })
          .catch(async (error) => {
            if (!canDeliver()) {
              return;
            }
            const msg = redactFeishuSecrets(error instanceof Error ? error.message : String(error));
            const finalized = await streamer.finalize(`执行失败：${msg}`, { status: "failed" });
            if (!finalized.delivered && canDeliver()) {
              await this.sendText(
                {
                  chatId,
                  ...(replyToMessageId ? { replyToMessageId } : {}),
                  ...(threadId ? { threadId } : {}),
                },
                `执行失败：${msg}`,
                deliverySignal,
              ).catch(() => undefined);
            }
          })
          .finally(async () => {
            unsubRevoke?.();
            this.#runOwners.delete(runId);
            this.#activeStreamers.delete(streamer);
            await streamer.stop().catch(() => undefined);
          });
        this.#trackInflight(delivery);
      },
    };
  }

  async sendFile(
    target: ChannelSendTarget,
    filePath: string,
    caption?: string,
    signal?: AbortSignal,
    preloadedBytes?: Uint8Array,
  ): Promise<void> {
    const outboundSignal = this.#outboundAbort?.signal;
    const effectiveSignal =
      outboundSignal && signal
        ? AbortSignal.any([outboundSignal, signal])
        : (signal ?? outboundSignal);
    if (effectiveSignal?.aborted) {
      throw new Error("Feishu sendFile aborted.");
    }
    const bytes = preloadedBytes ?? new Uint8Array(await NodeFS.promises.readFile(filePath));
    const fileName = NodePath.basename(filePath);
    if (isFeishuImageFileName(fileName)) {
      const { imageKey } = await this.#feishu.uploadImage(bytes, fileName, effectiveSignal);
      await this.#feishu.sendMessage(
        {
          receiveIdType: "chat_id",
          receiveId: target.chatId,
          msgType: "image",
          content: JSON.stringify({ image_key: imageKey }),
        },
        effectiveSignal,
      );
    } else {
      const fileType = inferFeishuFileType(fileName);
      const { fileKey } = await this.#feishu.uploadFile(bytes, fileName, fileType, effectiveSignal);
      await this.#feishu.sendMessage(
        {
          receiveIdType: "chat_id",
          receiveId: target.chatId,
          msgType: "file",
          content: JSON.stringify({ file_key: fileKey }),
        },
        effectiveSignal,
      );
    }
    if (caption?.trim()) {
      await this.sendText({ chatId: target.chatId }, caption.trim(), effectiveSignal);
    }
  }

  #pruneDedupCache(nowMs: number): void {
    for (const [key, entry] of this.#seenEvents) {
      if (entry.expiresAtMs <= nowMs) {
        this.#seenEvents.delete(key);
      }
    }
    while (this.#seenEvents.size >= FEISHU_EVENT_DEDUP_MAX_ENTRIES) {
      const oldest = this.#seenEvents.keys().next().value;
      if (oldest === undefined) break;
      this.#seenEvents.delete(oldest);
    }
  }

  #getDedupEntry(eventKey: string): DedupEntry | undefined {
    const nowMs = this.#now();
    this.#pruneDedupCache(nowMs);
    const existing = this.#seenEvents.get(eventKey);
    if (existing && existing.expiresAtMs > nowMs) {
      return existing;
    }
    return undefined;
  }

  #markEventSeen(eventKey: string, cardActionResponse?: FeishuCardActionResponse): void {
    const nowMs = this.#now();
    this.#pruneDedupCache(nowMs);
    this.#seenEvents.set(eventKey, {
      expiresAtMs: nowMs + this.#eventDedupTtlMs,
      ...(cardActionResponse ? { cardActionResponse } : {}),
    });
  }

  #isUserAllowed(openId: string): boolean {
    return this.#running && this.#runtime.getAllowedUserIds().includes(openId);
  }

  #getApproverIds(): ReadonlyArray<string> {
    if (this.#runtime.getApproverUserIds) {
      return this.#runtime.getApproverUserIds();
    }
    return this.#runtime.getAllowedUserIds();
  }

  #isApprover(openId: string): boolean {
    return this.#running && this.#getApproverIds().includes(openId);
  }

  #getDmPolicy(): ChannelDmPolicy {
    if (this.#runtime.getDmPolicy) {
      return this.#runtime.getDmPolicy();
    }
    return this.#pairingStore ? "pairing" : "allowlist";
  }

  #getGroupPolicy(): ChannelGroupPolicy {
    return this.#runtime.getGroupPolicy?.() ?? "disabled";
  }

  #getStreamMode(): ChannelStreamMode {
    return this.#runtime.getStreamMode?.() ?? "edit";
  }

  async #ensureBotIdentity(signal?: AbortSignal): Promise<void> {
    if (this.#botOpenId !== null || this.#botInfoAttempted) return;
    this.#botInfoAttempted = true;
    try {
      const info = await this.#feishu.testConnection(signal);
      this.#botOpenId = info.openId?.trim() || null;
      if (this.#botOpenId === null) {
        this.#botInfoAttempted = false;
      }
    } catch {
      this.#botInfoAttempted = false;
    }
  }

  async #isBotMentionedInGroup(
    event: FeishuMessageReceiveEvent,
    signal?: AbortSignal,
  ): Promise<boolean> {
    const parentId = event.message?.parent_id?.trim();
    const chatId = event.message?.chat_id?.trim();
    if (parentId && chatId) {
      for (const ref of this.#interactionMessages.values()) {
        if (ref.messageId === parentId && ref.chatId === chatId) {
          return true;
        }
      }
    }
    const mentions = event.message?.mentions;
    if (!mentions || mentions.length === 0) {
      return false;
    }
    if (this.#botOpenId === null) {
      await this.#ensureBotIdentity(signal);
    }
    if (this.#botOpenId === null) {
      return false;
    }
    return mentions.some((mention) => mention.id?.open_id === this.#botOpenId);
  }

  #trackInflight(task: Promise<void>): void {
    this.#inflightDeliveries.add(task);
    void task.finally(() => {
      this.#inflightDeliveries.delete(task);
    });
  }

  #resolveNotificationTargets(
    runId: string,
  ): ReadonlyArray<{ readonly userId: string; readonly chatId?: string | undefined }> {
    const runOwner = this.#runOwners.get(runId);
    if (runOwner !== undefined && this.#isApprover(runOwner.userId)) {
      return [runOwner];
    }
    const approvers = this.#getApproverIds();
    return approvers.map((userId) => ({
      userId,
      chatId: this.#knownUserChats.get(userId),
    }));
  }

  async #handleApprovalEvent(event: ApprovalHubEvent): Promise<void> {
    const signal = this.#outboundAbort?.signal;
    if (event.type === "approval_requested") {
      const targets = this.#resolveNotificationTargets(event.approval.runId);
      if (targets.length === 0) return;

      const activeCodes = new Set<string>();
      for (const existing of this.#approvalBindings.values()) {
        activeCodes.add(existing.shortCode);
      }
      const shortCode = generateApprovalShortCode(activeCodes);
      const cardJson = buildFeishuApprovalCardJson({
        approval: event.approval,
        shortCode,
        channelId: this.channelId,
      });
      const serialized = JSON.stringify(cardJson);
      const sent: Array<BoundFeishuApprovalTarget> = [];

      for (const target of targets) {
        if (!this.#isApprover(target.userId)) continue;
        try {
          const res = await this.#feishu.sendMessage(
            {
              receiveIdType: target.chatId ? "chat_id" : "open_id",
              receiveId: target.chatId ?? target.userId,
              msgType: "interactive",
              content: serialized,
            },
            signal,
          );
          sent.push({
            userId: target.userId,
            chatId: res.chatId ?? target.chatId ?? "",
            messageId: res.messageId,
          });
        } catch {
          // Best-effort delivery to bound approver Feishu DMs.
        }
      }
      if (sent.length > 0) {
        const resolvedDuringSend = this.#recentlyResolvedApprovals.get(event.approval.id);
        if (
          !this.#running ||
          resolvedDuringSend ||
          this.#approvalHub.getPending(event.approval.id) === null
        ) {
          this.#recentlyResolvedApprovals.delete(event.approval.id);
          const resolvedSnapshot: WagentPendingApproval = resolvedDuringSend ?? {
            ...event.approval,
            status: "cancelled",
          };
          const resolvedCardJson = JSON.stringify(
            buildFeishuResolvedApprovalCardJson(resolvedSnapshot),
          );
          for (const target of sent) {
            try {
              await this.#feishu.patchMessage(
                { messageId: target.messageId, content: resolvedCardJson },
                signal,
              );
            } catch {
              // Best-effort cleanup of late-sent approval card.
            }
          }
          return;
        }
        this.#approvalBindings.set(event.approval.id, {
          approvalId: event.approval.id,
          channelId: this.channelId,
          shortCode,
          targets: sent,
        });
      }
      return;
    }

    const binding = this.#approvalBindings.get(event.approval.id);
    if (!binding) {
      if (this.#recentlyResolvedApprovals.size >= 128) {
        const oldest = this.#recentlyResolvedApprovals.keys().next().value;
        if (oldest !== undefined) this.#recentlyResolvedApprovals.delete(oldest);
      }
      this.#recentlyResolvedApprovals.set(event.approval.id, event.approval);
      return;
    }
    this.#approvalBindings.delete(event.approval.id);
    this.#recentlyResolvedApprovals.delete(event.approval.id);

    const resolvedCardJson = JSON.stringify(buildFeishuResolvedApprovalCardJson(event.approval));
    for (const target of binding.targets) {
      if (this.#inlineResolvedMessages.delete(target.messageId)) {
        continue;
      }
      if (!this.#isApprover(target.userId)) continue;
      try {
        await this.#feishu.patchMessage(
          {
            messageId: target.messageId,
            content: resolvedCardJson,
          },
          signal,
        );
      } catch {
        // Card may already be updated or deleted.
      }
    }
  }

  async #handleInteractionEvent(event: InteractionHubEvent): Promise<void> {
    if (!this.#interactionHub) return;
    const signal = this.#outboundAbort?.signal;
    if (event.type === "interaction_requested") {
      const target = event.interaction.channelTarget;
      if (!target || target.kind !== "feishu" || target.channelId !== this.channelId) {
        return;
      }
      if (
        event.interaction.channelBinding ||
        this.#interactionMessages.has(event.interaction.id) ||
        this.#deliveringInteractionIds.has(event.interaction.id)
      ) {
        return;
      }
      const cardJson = buildFeishuAskUserCardJson({
        interaction: event.interaction,
        channelId: this.channelId,
      });
      const serialized = JSON.stringify(cardJson);
      this.#deliveringInteractionIds.add(event.interaction.id);
      try {
        const useThreadReply = Boolean(target.replyToMessageId);
        const res = target.replyToMessageId
          ? await this.#feishu.replyMessage(
              {
                messageId: target.replyToMessageId,
                msgType: "interactive",
                content: serialized,
                ...(target.threadId ? { replyInThread: true } : {}),
              },
              signal,
            )
          : await this.#feishu.sendMessage(
              {
                receiveIdType: "chat_id",
                receiveId: target.chatId,
                msgType: "interactive",
                content: serialized,
              },
              signal,
            );
        const boundThreadId = useThreadReply && target.threadId ? target.threadId : undefined;
        const resolvedDuringSend = this.#recentlyResolvedInteractions.get(event.interaction.id);
        const bound =
          !this.#running || resolvedDuringSend
            ? null
            : this.#interactionHub.bindChannelMessage(event.interaction.id, {
                channelId: target.channelId,
                kind: target.kind,
                chatId: res.chatId ?? target.chatId,
                ...(boundThreadId ? { threadId: boundThreadId } : {}),
                ...(target.replyToMessageId ? { replyToMessageId: target.replyToMessageId } : {}),
                expectedUserId: target.expectedUserId,
                questionMessageId: res.messageId,
              });
        if (!bound) {
          this.#recentlyResolvedInteractions.delete(event.interaction.id);
          const resolvedSnapshot: PendingInteraction = resolvedDuringSend ?? {
            ...event.interaction,
            status: "cancelled",
          };
          await this.#feishu
            .patchMessage(
              {
                messageId: res.messageId,
                content: JSON.stringify(buildFeishuResolvedAskUserCardJson(resolvedSnapshot)),
              },
              signal,
            )
            .catch(() => undefined);
          return;
        }
        this.#interactionMessages.set(event.interaction.id, {
          chatId: res.chatId ?? target.chatId,
          messageId: res.messageId,
        });
      } catch {
        // Best-effort delivery; Desktop UI can still answer.
      } finally {
        this.#deliveringInteractionIds.delete(event.interaction.id);
      }
      return;
    }

    if (event.type === "interaction_resolved") {
      const msgRef = this.#interactionMessages.get(event.interaction.id);
      if (!msgRef) {
        if (this.#recentlyResolvedInteractions.size >= 128) {
          const oldest = this.#recentlyResolvedInteractions.keys().next().value;
          if (oldest !== undefined) this.#recentlyResolvedInteractions.delete(oldest);
        }
        this.#recentlyResolvedInteractions.set(event.interaction.id, event.interaction);
        return;
      }
      this.#interactionMessages.delete(event.interaction.id);
      this.#recentlyResolvedInteractions.delete(event.interaction.id);
      if (this.#inlineResolvedMessages.delete(msgRef.messageId)) {
        return;
      }
      await this.#feishu
        .patchMessage(
          {
            messageId: msgRef.messageId,
            content: JSON.stringify(buildFeishuResolvedAskUserCardJson(event.interaction)),
          },
          signal,
        )
        .catch(() => undefined);
    }
  }

  /**
   * Synchronous (<3s SLA, zero I/O) callback handler for Feishu `card.action.trigger`.
   * Handles both separated `wagent_ask_user` cards and `wagent_approval` cards,
   * then returns `{ toast, card: { type: "raw", data } }` directly over WebSocket.
   */
  handleCardAction(event: FeishuCardActionTriggerEvent): FeishuCardActionResponse {
    if (!this.#running || !this.#acceptingIngress) {
      return { toast: { type: "warning", content: "通道未运行" } };
    }

    const eventId = event.event_id?.trim() || event.header?.event_id?.trim();
    if (eventId) {
      const existing = this.#getDedupEntry(`card:${eventId}`);
      if (existing) {
        return existing.cardActionResponse ?? { toast: { type: "info", content: "操作已处理" } };
      }
    }

    const operatorOpenId = event.operator?.open_id?.trim() ?? "";
    const value = event.action?.value;
    if (!value || typeof value !== "object") {
      return { toast: { type: "info", content: "未识别的卡片操作" } };
    }

    if (value["kind"] === "wagent_ask_user" && this.#interactionHub) {
      if (!operatorOpenId || !this.#isUserAllowed(operatorOpenId)) {
        const resp: FeishuCardActionResponse = {
          toast: { type: "error", content: "无权回答该提问" },
        };
        if (eventId) this.#markEventSeen(`card:${eventId}`, resp);
        return resp;
      }
      const interactionId =
        typeof value["interactionId"] === "string" ? value["interactionId"].trim() : "";
      const actionChannelId =
        typeof value["channelId"] === "string" ? value["channelId"].trim() : "";
      const optionIndex =
        typeof value["optionIndex"] === "number"
          ? value["optionIndex"]
          : typeof value["optionIndex"] === "string"
            ? Number(value["optionIndex"])
            : -1;
      const openMessageId = event.context?.open_message_id?.trim() ?? "";
      const openChatId = event.context?.open_chat_id?.trim() ?? "";
      if (
        !interactionId ||
        (actionChannelId && actionChannelId !== this.channelId) ||
        !openMessageId ||
        !openChatId ||
        !Number.isInteger(optionIndex)
      ) {
        const resp: FeishuCardActionResponse = {
          toast: { type: "warning", content: "该提问上下文无效或已过期" },
        };
        if (eventId) this.#markEventSeen(`card:${eventId}`, resp);
        return resp;
      }
      this.#inlineResolvedMessages.add(openMessageId);
      const outcome = this.#interactionHub.resolveFromImButton({
        interactionId,
        channelId: this.channelId,
        kind: "feishu",
        chatId: openChatId,
        messageId: openMessageId,
        userId: operatorOpenId,
        optionIndex,
      });
      if (!outcome.ok) {
        this.#inlineResolvedMessages.delete(openMessageId);
        const resp: FeishuCardActionResponse = {
          toast: { type: "warning", content: outcome.reason },
        };
        if (eventId) this.#markEventSeen(`card:${eventId}`, resp);
        return resp;
      }
      const resp: FeishuCardActionResponse = {
        toast: { type: "success", content: `已选择：${outcome.selectedLabel}` },
        card: {
          type: "raw",
          data: buildFeishuResolvedAskUserCardJson(outcome.interaction),
        },
      };
      if (eventId) this.#markEventSeen(`card:${eventId}`, resp);
      return resp;
    }

    if (!operatorOpenId || !this.#isApprover(operatorOpenId)) {
      const resp: FeishuCardActionResponse = {
        toast: { type: "error", content: "无审批权限" },
      };
      if (eventId) this.#markEventSeen(`card:${eventId}`, resp);
      return resp;
    }

    if (
      value["kind"] !== "wagent_approval" ||
      typeof value["approvalId"] !== "string" ||
      typeof value["decision"] !== "string"
    ) {
      return { toast: { type: "info", content: "未识别的卡片操作" } };
    }

    const actionChannelId = typeof value["channelId"] === "string" ? value["channelId"].trim() : "";
    if (actionChannelId && actionChannelId !== this.channelId) {
      return { toast: { type: "error", content: "该确认绑定无效" } };
    }

    const approvalId = value["approvalId"].trim();
    const allow = value["decision"] === "approve";
    if (!allow && value["decision"] !== "deny") {
      return { toast: { type: "error", content: "无效的审批决策" } };
    }

    const openMessageId = event.context?.open_message_id?.trim() ?? "";
    const openChatId = event.context?.open_chat_id?.trim() ?? "";
    const binding = this.#approvalBindings.get(approvalId);
    const bindingMatches =
      binding !== undefined &&
      binding.channelId === this.channelId &&
      openMessageId.length > 0 &&
      binding.targets.some(
        (target) =>
          target.messageId === openMessageId &&
          (target.chatId === openChatId ||
            (target.chatId === "" && target.userId === operatorOpenId)),
      );

    if (!bindingMatches) {
      const resp: FeishuCardActionResponse = {
        toast: { type: "warning", content: "该确认绑定无效或已超时" },
      };
      if (eventId) this.#markEventSeen(`card:${eventId}`, resp);
      return resp;
    }

    // Pre-mark this message so the synchronous `approval_resolved` event skips redundant patchMessage.
    this.#inlineResolvedMessages.add(openMessageId);
    const resolved = this.#approvalHub.tryDecide(approvalId, allow, "feishu");
    if (!resolved) {
      this.#inlineResolvedMessages.delete(openMessageId);
      const resp: FeishuCardActionResponse = {
        toast: { type: "warning", content: "该确认已处理或超时" },
      };
      if (eventId) this.#markEventSeen(`card:${eventId}`, resp);
      return resp;
    }

    const resp: FeishuCardActionResponse = {
      toast: {
        type: allow ? "success" : "info",
        content: allow ? "已允许" : "已拒绝",
      },
      card: {
        type: "raw",
        data: buildFeishuResolvedApprovalCardJson(resolved),
      },
    };
    if (eventId) this.#markEventSeen(`card:${eventId}`, resp);
    return resp;
  }

  async #handleApprovalTextCommand(
    allow: boolean,
    shortCode: string,
    chatId: string,
    openId: string,
    isDirectMessage: boolean,
    replyToMessageId: string | undefined,
    signal?: AbortSignal,
  ): Promise<void> {
    const normalized = shortCode.trim().toUpperCase();
    let matched: BoundFeishuApprovalRecord | undefined;
    for (const binding of this.#approvalBindings.values()) {
      if (
        binding.channelId === this.channelId &&
        binding.shortCode === normalized &&
        binding.targets.some(
          (target) =>
            target.chatId === chatId ||
            (isDirectMessage && target.chatId === "" && target.userId === openId),
        )
      ) {
        matched = binding;
        break;
      }
    }
    if (!matched) {
      await this.sendText(
        { chatId, replyToMessageId },
        `未找到短码 ${normalized} 对应的待确认项或已超时。`,
        signal,
      );
      return;
    }
    const resolved = this.#approvalHub.tryDecide(matched.approvalId, allow, "feishu");
    if (!resolved) {
      await this.sendText({ chatId, replyToMessageId }, "该确认已处理或超时。", signal);
      return;
    }
    await this.sendText(
      { chatId, replyToMessageId },
      allow ? `✅ 已允许（短码 ${normalized}）。` : `❌ 已拒绝（短码 ${normalized}）。`,
      signal,
    );
  }

  async #downloadInboundResources(input: {
    readonly messageId: string;
    readonly resources: ParsedFeishuInboundContent["resources"];
    readonly signal?: AbortSignal | undefined;
  }): Promise<Array<InboundAttachment>> {
    if (input.resources.length === 0) return [];
    const inboxDir = NodePath.resolve(this.#runtime.getInboxDir());
    await NodeFS.promises.mkdir(inboxDir, { recursive: true });
    const attachments: Array<InboundAttachment> = [];

    for (const res of input.resources) {
      if (input.signal?.aborted) break;
      const downloaded = await this.#feishu.downloadMessageResource(
        {
          messageId: input.messageId,
          fileKey: res.fileKey,
          type: res.type,
          maxBytes: FEISHU_MAX_INBOUND_RESOURCE_BYTES,
        },
        input.signal,
      );
      const fallbackExt = res.type === "image" ? ".png" : ".bin";
      const safeName = sanitizeInboxFileName(downloaded.fileName ?? res.suggestedName, fallbackExt);
      const uniqueName = `feishu-${this.#now()}-${NodeCrypto.randomBytes(4).toString("hex")}-${safeName}`;
      const destPath = NodePath.resolve(inboxDir, uniqueName);
      if (!destPath.startsWith(`${inboxDir}${NodePath.sep}`)) {
        throw new Error("Refused to write Feishu attachment outside inbox directory.");
      }
      await NodeFS.promises.writeFile(destPath, downloaded.bytes, { mode: 0o600 });
      attachments.push({
        kind: res.type,
        fileName: safeName,
        path: destPath,
      });
    }
    return attachments;
  }

  async #handleSaveCommand(input: {
    readonly url: string;
    readonly pdf: boolean;
    readonly chatId: string;
    readonly messageId: string;
    readonly signal?: AbortSignal | undefined;
  }): Promise<void> {
    if (!this.#runtime.saveUrl) {
      await this.sendText(
        { chatId: input.chatId, replyToMessageId: input.messageId },
        "当前运行环境未启用 `/save` 文档保存功能。",
        input.signal,
      );
      return;
    }

    // Immediately acknowledge receipt so WS event processing never blocks on fetch/conversion.
    await this.sendText(
      { chatId: input.chatId, replyToMessageId: input.messageId },
      `📥 已收到保存请求，正在后台抓取并转换文档：\n${input.url}`,
      input.signal,
    );

    const saveUrl = this.#runtime.saveUrl;
    const outboundSignal = this.#outboundAbort?.signal;
    const bgTask = (async () => {
      try {
        const result = await saveUrl({
          url: input.url,
          pdf: input.pdf,
          signal: outboundSignal,
        });
        if (outboundSignal?.aborted) return;
        const filesLine =
          result.savedRelativePaths.length > 0
            ? result.savedRelativePaths.map((p) => `- \`${p}\``).join("\n")
            : "（无导出文件）";
        const warnLine =
          result.warnings.length > 0
            ? `\n\n⚠️ 提示：\n${result.warnings.map((w) => `- ${w}`).join("\n")}`
            : "";
        await this.sendText(
          { chatId: input.chatId },
          `✅ 文档已保存：**${result.title || input.url}**\n${filesLine}${warnLine}`,
          outboundSignal,
        );
      } catch (error) {
        if (outboundSignal?.aborted) return;
        const detail = redactFeishuSecrets(error instanceof Error ? error.message : String(error));
        await this.sendText(
          { chatId: input.chatId },
          `❌ 文档保存失败（${input.url}）：${detail}`,
          outboundSignal,
        ).catch(() => undefined);
      }
    })();

    this.#trackInflight(bgTask);
  }

  async processMessageEvent(
    event: FeishuMessageReceiveEvent,
    callerSignal?: AbortSignal,
  ): Promise<void> {
    const signal = callerSignal ?? this.#ingressAbort?.signal;
    if (signal?.aborted || !this.#running || !this.#acceptingIngress) return;

    const message = event.message;
    const sender = event.sender;
    if (!message || !sender) return;
    if (sender.sender_type && sender.sender_type !== "user") return;

    const eventId = event.event_id?.trim() || event.header?.event_id?.trim();
    const dedupKey = eventId
      ? `evt:${eventId}`
      : message.message_id
        ? `msg:${message.message_id}`
        : null;
    if (dedupKey) {
      if (this.#getDedupEntry(dedupKey)) {
        return;
      }
      this.#markEventSeen(dedupKey);
    }

    const openId = sender.sender_id?.open_id?.trim() ?? "";
    const chatId = message.chat_id?.trim() ?? "";
    const messageId = message.message_id?.trim() ?? "";
    if (!openId || !chatId || !messageId) return;

    const isDirectMessage = message.chat_type === undefined || message.chat_type === "p2p";

    // Enforce group policy BEFORE any command handling or DM chat-cache updates.
    if (!isDirectMessage) {
      const groupPolicy = this.#getGroupPolicy();
      if (groupPolicy === "disabled") {
        return;
      }
      if (groupPolicy === "mention" && !(await this.#isBotMentionedInGroup(event, signal))) {
        return;
      }
    }

    const parsedContent = parseInboundMessageContent(message.message_type, message.content);
    const cleanedText = isDirectMessage
      ? parsedContent.text
      : stripFeishuMentionPlaceholders(parsedContent.text, message.mentions);

    // Approvers may resolve bound pending deletions via `/approve <code4>` or `/deny <code4>`.
    const approvalCmdMatch = /^\/(approve|deny)\s+([a-zA-Z0-9]{4})$/iu.exec(cleanedText);
    if (approvalCmdMatch && this.#isApprover(openId)) {
      if (isDirectMessage) {
        this.#knownUserChats.set(openId, chatId);
      }
      await this.#handleApprovalTextCommand(
        approvalCmdMatch[1]!.toLowerCase() === "approve",
        approvalCmdMatch[2]!,
        chatId,
        openId,
        isDirectMessage,
        messageId,
        signal,
      );
      return;
    }

    if (!this.#isUserAllowed(openId)) {
      if (!isDirectMessage) {
        // Never issue DM pairing codes in group chats.
        return;
      }
      if (this.#getDmPolicy() === "pairing" && this.#pairingStore) {
        const outcome = await this.#pairingStore.requestPairing({
          channelId: this.channelId,
          kind: "feishu",
          userId: openId,
          chatId,
        });
        if (outcome.kind === "created") {
          await this.sendText(
            { chatId, replyToMessageId: messageId },
            `你的配对码是：${outcome.code}\n请在 1 小时内将此配对码告知桌面端所有者，由所有者在 T3 Code 桌面端输入配对码完成授权。`,
            signal,
          );
          try {
            this.#onPairingChange?.();
          } catch {
            // Pairing listeners are best-effort.
          }
        }
        return;
      }

      const allowed = this.#runtime.getAllowedUserIds();
      if (allowed.length === 0) {
        await this.sendText(
          { chatId, replyToMessageId: messageId },
          `你的飞书 open_id 是 ${openId}。请先在 T3 Code 的 Wagent 设置中将其加入允许列表。`,
          signal,
        );
        return;
      }
      await this.sendText(
        { chatId, replyToMessageId: messageId },
        `未授权用户（open_id: ${openId}）。`,
        signal,
      );
      return;
    }

    if (isDirectMessage) {
      this.#knownUserChats.set(openId, chatId);
    }

    if (approvalCmdMatch) {
      await this.sendText(
        { chatId, replyToMessageId: messageId },
        "无审批权限，请由桌面端所有者在飞书审批人账号或 T3 Code 桌面端确认。",
        signal,
      );
      return;
    }

    // Only genuine Feishu topic IDs (`thread_id`) in non-DM chats represent a thread; plain quote-reply `root_id` must NOT fabricate a threadId.
    const threadId = isDirectMessage ? undefined : message.thread_id?.trim() || undefined;
    const replyTarget: ChannelSendTarget = {
      chatId,
      replyToMessageId: messageId,
      ...(threadId ? { threadId } : {}),
    };
    const callerCtx: FeishuCallerContext = {
      chatId,
      openId,
      ...(threadId ? { threadId } : {}),
      isDirectMessage,
    };

    // Normalize ALL `/` inputs (including malformed `/` or `/???`) BEFORE ask_user quote-reply so `/` inputs are never swallowed or queued as prompts.
    if (cleanedText.startsWith("/")) {
      const parsedCmdMatch = /^\/([a-zA-Z0-9_]+)(?:\s+([\s\S]*))?$/u.exec(cleanedText);
      if (!parsedCmdMatch) {
        await this.sendText(replyTarget, "无法识别的命令格式。发送 /help 查看可用命令。", signal);
        return;
      }
      const cmdName = parsedCmdMatch[1]!.toLowerCase();
      const cmdArgs = (parsedCmdMatch[2] ?? "").trim();

      if (cmdName === "answer") {
        const argMatch = /^([a-zA-Z0-9]{4})\s+([\s\S]+)$/u.exec(cmdArgs);
        if (!argMatch || !this.#interactionHub) {
          await this.sendText(replyTarget, "用法：/answer <4位短码> <你的回答>", signal);
          return;
        }
        const outcome = this.#interactionHub.resolveFromImAnswerCommand({
          shortCode: argMatch[1]!,
          channelId: this.channelId,
          kind: "feishu",
          chatId,
          threadId,
          userId: openId,
          text: argMatch[2]!,
        });
        await this.sendText(
          replyTarget,
          outcome.ok ? `✅ 已收到回答（短码 ${outcome.interaction.shortCode}）。` : outcome.reason,
          signal,
        );
        return;
      }

      if (cmdName === "start" || cmdName === "help") {
        await this.sendText(
          replyTarget,
          [
            "Wagent 飞书 Bot 已就绪。",
            "",
            "命令：",
            "/bots - 查看可用 Bot 列表",
            "/use <botId> - 切换当前对话 Bot",
            "/bind <botId> [projectId] - 绑定当前话题到指定 Bot 与可选编码项目（仅 Owner）",
            "/unbind - 解除当前话题绑定（仅 Owner）",
            "/topic - 查看当前话题绑定与最近 Resume 链接",
            "/status - 查看当前模型、工作区与待确认删除",
            "/save <url> - 异步抓取并保存网页/文档",
            "/stop 或 /abort - 中止当前执行中的任务",
            "/new - 开启新会话",
            "/answer <短码> <回答> - 回答当前提问",
            "/approve <短码> / /deny <短码> - 文本兜底审批待确认删除",
          ].join("\n"),
          signal,
        );
        return;
      }

      if (cmdName === "bots") {
        const textOut = this.#runtime.listAvailableBots
          ? await this.#runtime.listAvailableBots(callerCtx)
          : "当前未启用多 Bot 列表。";
        await this.sendText(replyTarget, textOut, signal);
        return;
      }

      if (cmdName === "use") {
        const requestedBotId = cmdArgs.trim().split(/\s+/u)[0] ?? "";
        if (!requestedBotId) {
          await this.sendText(replyTarget, "用法：/use <botId>（发送 /bots 查看可用 Bot）", signal);
          return;
        }
        const outcome = this.#runtime.selectActiveBot
          ? await this.#runtime.selectActiveBot(callerCtx, requestedBotId)
          : { ok: false, message: "当前不支持切换 Bot。" };
        await this.sendText(replyTarget, outcome.message, signal);
        return;
      }

      if (cmdName === "bind") {
        const tokens = cmdArgs.trim().split(/\s+/u).filter(Boolean);
        const requestedBotId = tokens[0] ?? "";
        const requestedProjectId = tokens[1];
        if (!requestedBotId) {
          await this.sendText(
            replyTarget,
            "用法：/bind <botId> [projectId]（仅 Owner 可绑定当前话题）",
            signal,
          );
          return;
        }
        const outcome = this.#runtime.bindTopic
          ? await this.#runtime.bindTopic(callerCtx, requestedBotId, requestedProjectId)
          : { ok: false, message: "当前未启用话题绑定。" };
        await this.sendText(replyTarget, outcome.message, signal);
        return;
      }

      if (cmdName === "unbind") {
        const outcome = this.#runtime.unbindTopic
          ? await this.#runtime.unbindTopic(callerCtx)
          : { ok: false, message: "当前未启用话题绑定。" };
        await this.sendText(replyTarget, outcome.message, signal);
        return;
      }

      if (cmdName === "topic") {
        const info = this.#runtime.describeTopic
          ? await this.#runtime.describeTopic(callerCtx)
          : "当前未启用话题绑定。";
        await this.sendText(replyTarget, info, signal);
        return;
      }

      if (cmdName === "status") {
        await this.sendText(replyTarget, this.#runtime.getSummaryStatus(callerCtx), signal);
        return;
      }

      if (cmdName === "stop" || cmdName === "abort") {
        const stopped = await this.#runtime.abortActive(callerCtx);
        await this.sendText(
          replyTarget,
          stopped ? "已请求中止当前任务。" : "当前没有正在执行的任务。",
          signal,
        );
        return;
      }

      if (cmdName === "new") {
        await this.#runtime.resetSession(callerCtx);
        await this.sendText(replyTarget, "已开启新会话。", signal);
        return;
      }

      if (cmdName === "save") {
        const saveParsed = parseSaveCommand(cleanedText);
        if (saveParsed !== null && "error" in saveParsed) {
          await this.sendText(replyTarget, saveParsed.error, signal);
          return;
        }
        if (saveParsed !== null) {
          await this.#handleSaveCommand({
            url: saveParsed.url,
            pdf: saveParsed.pdf,
            chatId,
            messageId,
            signal,
          });
          return;
        }
      }

      if (cmdName === "approve" || cmdName === "deny") {
        await this.sendText(replyTarget, "用法：/approve <4位短码> 或 /deny <4位短码>", signal);
        return;
      }

      await this.sendText(replyTarget, `未知命令 /${cmdName}。发送 /help 查看可用命令。`, signal);
      return;
    }

    // Strict ask_user handling: accept non-command quote-reply (parent_id) to the bound card; reject plain unquoted text without queuing.
    if (this.#interactionHub) {
      const parentId = message.parent_id?.trim();
      if (parentId && cleanedText.length > 0 && !cleanedText.startsWith("/")) {
        const quoteOutcome = this.#interactionHub.resolveFromImQuoteReply({
          channelId: this.channelId,
          kind: "feishu",
          chatId,
          threadId,
          replyToMessageId: parentId,
          userId: openId,
          text: cleanedText,
        });
        if (quoteOutcome.matched) {
          await this.sendText(
            replyTarget,
            quoteOutcome.ok
              ? `✅ 已收到引用回答（短码 ${quoteOutcome.interaction.shortCode}）。`
              : quoteOutcome.reason,
            signal,
          );
          return;
        }
      }
      const pendingInteraction = this.#interactionHub.findPendingForChatUser({
        channelId: this.channelId,
        chatId,
        threadId,
        userId: openId,
      });
      if (pendingInteraction && !cleanedText.startsWith("/")) {
        await this.sendText(
          replyTarget,
          [
            `当前有待回答的问题 [短码: ${pendingInteraction.shortCode}]，本条普通文本未进入队列。`,
            `请点击提问卡片按钮、引用回复原提问消息，或发送 /answer ${pendingInteraction.shortCode} <你的回答>；也可发送 /abort 中止任务。`,
          ].join("\n"),
          signal,
        );
        return;
      }
    }

    let attachments: Array<InboundAttachment> = [];
    if (parsedContent.resources.length > 0) {
      try {
        attachments = await this.#downloadInboundResources({
          messageId,
          resources: parsedContent.resources,
          signal,
        });
      } catch (error) {
        const detail = redactFeishuSecrets(error instanceof Error ? error.message : String(error));
        await this.sendText(
          { chatId, replyToMessageId: messageId },
          `下载附件失败：${detail}`,
          signal,
        );
        return;
      }
    }

    const promptParts: Array<string> = [];
    if (cleanedText) {
      promptParts.push(cleanedText);
    }
    for (const att of attachments) {
      promptParts.push(`[用户发送的文件: ${att.path}]`);
    }
    const finalPrompt = promptParts.join("\n").trim();
    if (!finalPrompt) return;

    if (this.#messageBus) {
      this.#messageBus.publishInbound({
        channelId: this.channelId,
        kind: "feishu",
        chatId,
        isDirectMessage,
        userId: openId,
        messageId,
        ...(threadId ? { threadId } : {}),
        text: finalPrompt,
        attachments,
        receivedAt: new Date(this.#now()).toISOString(),
      });
    }

    const deliveryAbort = new AbortController();
    const deliverySignal: AbortSignal = this.#outboundAbort
      ? AbortSignal.any([this.#outboundAbort.signal, deliveryAbort.signal])
      : deliveryAbort.signal;
    let dispatchedRunId: string | null = null;
    const isRunStillDeliverable = (): boolean =>
      !deliverySignal.aborted &&
      this.#isUserAllowed(openId) &&
      (dispatchedRunId === null || (this.#runtime.isRunAuthorized?.(dispatchedRunId) ?? true));
    const streamer = new FeishuCardStreamer({
      feishu: this.#feishu,
      chatId,
      replyToMessageId: messageId,
      streamMode: this.#getStreamMode(),
      capabilityState: this.#capabilityState,
      signal: deliverySignal,
      canUpdate: isRunStillDeliverable,
      cardKitThrottleMs: this.#cardKitThrottleMs,
      fallbackThrottleMs: this.#fallbackThrottleMs,
      renewIntervalMs: this.#streamingRenewIntervalMs,
      now: this.#now,
    });
    this.#activeStreamers.add(streamer);
    let accumulatedStreamText = "";

    let enqueued: FeishuEnqueuedRun;
    try {
      enqueued = await this.#runtime.dispatchFromFeishu({
        prompt: finalPrompt,
        chatId,
        openId,
        threadId,
        replyToMessageId: messageId,
        isDirectMessage,
        onFile: async (filePath, caption, preloadedBytes, fileSignal) => {
          const uploadSignal = fileSignal
            ? AbortSignal.any([deliverySignal, fileSignal])
            : deliverySignal;
          if (!isRunStillDeliverable() || uploadSignal.aborted) return;
          await this.sendFile({ chatId }, filePath, caption, uploadSignal, preloadedBytes);
        },
        onProgress: {
          onTool: (label) => {
            if (!isRunStillDeliverable()) return;
            streamer.onTool(label);
          },
          onText: (chunk) => {
            if (!isRunStillDeliverable() || !chunk) return;
            accumulatedStreamText += chunk;
            streamer.onText(accumulatedStreamText);
          },
        },
      });
      dispatchedRunId = enqueued.runId;
    } catch (error) {
      this.#activeStreamers.delete(streamer);
      await streamer.stop().catch(() => undefined);
      if (!deliverySignal.aborted && isRunStillDeliverable()) {
        const msg = redactFeishuSecrets(error instanceof Error ? error.message : String(error));
        await this.sendText(replyTarget, `任务入队失败：${msg}`, deliverySignal).catch(
          () => undefined,
        );
      }
      return;
    }

    const unsubRevoke = this.#runtime.onRunRevoked?.(enqueued.runId, () => {
      deliveryAbort.abort(new Error("Authorization revoked"));
    });

    if (isDirectMessage) {
      this.#runOwners.set(enqueued.runId, { userId: openId, chatId });
    }

    const delivery = enqueued.completed
      .then(async (finalRun) => {
        const revoked =
          finalRun.status === "cancelled" &&
          Boolean(finalRun.error?.toLowerCase().includes("authorization revoked"));
        if (!isRunStillDeliverable() || revoked) return;
        const replyText =
          finalRun.status === "failed"
            ? `执行失败：${finalRun.error ?? "未知错误"}`
            : finalRun.status === "cancelled"
              ? "任务已中止。"
              : finalRun.output.trim() || "（无输出）";
        const status =
          finalRun.status === "failed"
            ? "failed"
            : finalRun.status === "cancelled"
              ? "cancelled"
              : "completed";
        const finalized = await streamer.finalize(replyText, { status });
        if (!finalized.delivered && isRunStillDeliverable()) {
          await this.sendText(replyTarget, replyText, deliverySignal);
        }
      })
      .catch(async (error) => {
        if (!isRunStillDeliverable()) return;
        const msg = redactFeishuSecrets(error instanceof Error ? error.message : String(error));
        const finalized = await streamer.finalize(`执行失败：${msg}`, { status: "failed" });
        if (!finalized.delivered && isRunStillDeliverable()) {
          await this.sendText(replyTarget, `执行失败：${msg}`, deliverySignal).catch(
            () => undefined,
          );
        }
      })
      .finally(async () => {
        unsubRevoke?.();
        this.#runOwners.delete(enqueued.runId);
        this.#activeStreamers.delete(streamer);
        await streamer.stop().catch(() => undefined);
      });

    this.#trackInflight(delivery);
  }
}
