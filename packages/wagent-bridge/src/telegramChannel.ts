// @effect-diagnostics nodeBuiltinImport:off globalTimers:off -- Pure non-Effect Telegram channel adapter coordinating long-polling, DM pairing, throttled progress streaming, and bound deletion approvals.
import * as NodeCrypto from "node:crypto";
import * as NodePath from "node:path";

import type { ApprovalHub, ApprovalHubEvent } from "./approvalHub.ts";
import type {
  BotChannelAdapter,
  ChannelHealthState,
  ChannelSendTarget,
  RecoveredChannelRunAttachment,
} from "./channelAdapter.ts";
import type { ChannelDmPolicy, ChannelGroupPolicy, ChannelStreamMode } from "./channelsStore.ts";
import { DEFAULT_TELEGRAM_CHANNEL_ID } from "./channelsStore.ts";
import type { InteractionHub, InteractionHubEvent, PendingInteraction } from "./interactionHub.ts";
import type { InboundAttachment, MessageBus } from "./messageBus.ts";
import type { PairingStore } from "./pairingStore.ts";
import type { WagentRunProgressCallbacks } from "./runtime.ts";
import {
  TelegramApiError,
  chunks,
  redactTelegramSecrets,
  type TelegramCallbackQuery,
  type TelegramMessage,
  type TelegramPort,
  type TelegramUpdate,
} from "./telegram.ts";
import { TelegramProgressStreamer } from "./telegramProgress.ts";
import type { WagentPendingApproval, WagentRunRecord } from "./types.ts";

const SHORT_CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const SHORT_CODE_LENGTH = 4;

export interface TelegramEnqueuedRun {
  readonly runId: string;
  readonly completed: Promise<WagentRunRecord>;
}

export interface TelegramCallerContext {
  readonly userId: number;
  readonly chatId: number;
  readonly threadId?: string | undefined;
  readonly isDirectMessage: boolean;
}

export interface TelegramChannelRuntimePort {
  readonly getAllowedUserIds: () => ReadonlyArray<number>;
  readonly getApproverUserIds?: (() => ReadonlyArray<number>) | undefined;
  readonly getDmPolicy?: (() => ChannelDmPolicy) | undefined;
  readonly getGroupPolicy?: (() => ChannelGroupPolicy) | undefined;
  readonly getStreamMode?: (() => ChannelStreamMode) | undefined;
  readonly getInboxDir: () => string;
  readonly getSummaryStatus: (ctx?: TelegramCallerContext) => string;
  readonly listAvailableBots?:
    | ((ctx: TelegramCallerContext) => string | Promise<string>)
    | undefined;
  readonly selectActiveBot?:
    | ((
        ctx: TelegramCallerContext,
        botId: string,
      ) =>
        | { readonly ok: boolean; readonly message: string }
        | Promise<{ readonly ok: boolean; readonly message: string }>)
    | undefined;
  readonly bindTopic?:
    | ((
        ctx: TelegramCallerContext,
        botId: string,
        projectId?: string | undefined,
      ) =>
        | { readonly ok: boolean; readonly message: string }
        | Promise<{ readonly ok: boolean; readonly message: string }>)
    | undefined;
  readonly unbindTopic?:
    | ((
        ctx: TelegramCallerContext,
      ) =>
        | { readonly ok: boolean; readonly message: string }
        | Promise<{ readonly ok: boolean; readonly message: string }>)
    | undefined;
  readonly describeTopic?: ((ctx: TelegramCallerContext) => string | Promise<string>) | undefined;
  readonly dispatchFromTelegram: (input: {
    readonly prompt: string;
    readonly chatId: number;
    readonly userId?: number | undefined;
    readonly threadId?: string | undefined;
    readonly isDirectMessage?: boolean | undefined;
    readonly onFile?: (
      filePath: string,
      caption?: string,
      preloadedBytes?: Uint8Array,
      signal?: AbortSignal,
    ) => Promise<void>;
    readonly onProgress?: WagentRunProgressCallbacks | undefined;
  }) => TelegramEnqueuedRun | Promise<TelegramEnqueuedRun>;
  readonly abortActive: (ctx?: TelegramCallerContext) => Promise<boolean>;
  readonly resetSession: (ctx?: TelegramCallerContext) => Promise<void>;
  readonly isRunAuthorized?: ((runId: string) => boolean) | undefined;
  readonly onRunRevoked?: ((runId: string, listener: () => void) => () => void) | undefined;
}

interface BoundApprovalTarget {
  readonly userId: number;
  readonly chatId: number;
  readonly messageId: number;
}

interface BoundApprovalRecord {
  readonly approvalId: string;
  readonly channelId: string;
  readonly shortCode: string;
  readonly targets: Array<BoundApprovalTarget>;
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

function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted || ms <= 0) return Promise.resolve();
  return new Promise<void>((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    timer.unref?.();
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function formatDecisionLabel(approval: WagentPendingApproval): string {
  const source =
    approval.decidedBy === "telegram"
      ? "Telegram"
      : approval.decidedBy === "feishu"
        ? "飞书"
        : "T3 UI";
  if (approval.status === "approved") {
    return `✅ 已允许（${source}）`;
  }
  if (approval.status === "timed_out") {
    return "⏰ 已超时自动拒绝";
  }
  if (approval.status === "cancelled") {
    return "🛑 任务已中止，自动拒绝";
  }
  return `❌ 已拒绝（${source}）`;
}

function formatApprovalPrompt(approval: WagentPendingApproval, shortCode: string): string {
  const command =
    approval.command.length > 1500 ? `${approval.command.slice(0, 1500)}…` : approval.command;
  return [
    `⚠️ 删除确认（${approval.reason}）`,
    `短码：${shortCode}`,
    "",
    command,
    "",
    `可点击按钮、回复 /approve ${shortCode} 或 /deny ${shortCode}，或在 T3 Code 桌面端确认；超时将自动拒绝。`,
  ].join("\n");
}

function parseNumericChatId(raw: string): number {
  const numeric = Number(raw.trim());
  if (!Number.isSafeInteger(numeric) || numeric === 0) {
    throw new Error(`Invalid Telegram chatId '${raw}'.`);
  }
  return numeric;
}

function parseOptionalTelegramThreadId(raw: string | undefined): number | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (!/^\d+$/u.test(trimmed)) return undefined;
  const numeric = Number(trimmed);
  if (!Number.isSafeInteger(numeric) || numeric <= 0) return undefined;
  return numeric;
}

function parseTelegramCommand(text: string): {
  readonly name: string;
  readonly targetBot?: string | undefined;
  readonly args: string;
} | null {
  const match = /^\/([a-zA-Z0-9_]+)(?:@([a-zA-Z0-9_]+))?(?:\s+([\s\S]*))?$/u.exec(text.trim());
  if (!match) return null;
  return {
    name: match[1]!.toLowerCase(),
    ...(match[2] ? { targetBot: match[2] } : {}),
    args: (match[3] ?? "").trim(),
  };
}

function isRevokedRunRecord(run: WagentRunRecord): boolean {
  return (
    run.status === "cancelled" &&
    Boolean(run.error?.toLowerCase().includes("authorization revoked"))
  );
}

export class TelegramChannel implements BotChannelAdapter {
  readonly channelId: string;
  readonly kind = "telegram" as const;

  readonly #tg: TelegramPort;
  readonly #runtime: TelegramChannelRuntimePort;
  readonly #approvalHub: ApprovalHub;
  readonly #interactionHub: InteractionHub | undefined;
  readonly #pairingStore: PairingStore | undefined;
  readonly #messageBus: MessageBus | undefined;
  readonly #pollTimeoutSec: number;
  readonly #progressThrottleMs: number | undefined;
  readonly #retryBaseMs: number;
  readonly #onHealthChange: ((health: ChannelHealthState) => void) | undefined;
  readonly #onPairingChange: (() => void) | undefined;

  readonly #knownUserChats = new Map<number, number>();
  readonly #approvalBindings = new Map<string, BoundApprovalRecord>();
  readonly #interactionMessages = new Map<
    string,
    { readonly chatId: number; readonly messageId: number }
  >();
  readonly #deliveringInteractionIds = new Set<string>();
  readonly #runOwners = new Map<string, { readonly userId: number; readonly chatId: number }>();
  readonly #inflightDeliveries = new Set<Promise<void>>();
  readonly #activeStreamers = new Set<TelegramProgressStreamer>();

  #ingressAbort: AbortController | null = null;
  #outboundAbort: AbortController | null = null;
  #unsubscribeApproval: (() => void) | null = null;
  #unsubscribeInteraction: (() => void) | null = null;
  #pollLoopPromise: Promise<void> | null = null;
  #running = false;
  #acceptingIngress = false;
  #offset = 0;
  #health: ChannelHealthState = { status: "stopped", lastError: null };
  #botId: number | null = null;
  #botUsername: string | null = null;
  #botProfileAttempted = false;

  constructor(options: {
    readonly channelId?: string | undefined;
    readonly telegram: TelegramPort;
    readonly runtime: TelegramChannelRuntimePort;
    readonly approvalHub: ApprovalHub;
    readonly interactionHub?: InteractionHub | undefined;
    readonly pairingStore?: PairingStore | undefined;
    readonly messageBus?: MessageBus | undefined;
    readonly botUsername?: string | undefined;
    readonly botId?: number | undefined;
    readonly pollTimeoutSec?: number | undefined;
    readonly progressThrottleMs?: number | undefined;
    readonly retryBaseMs?: number | undefined;
    readonly onHealthChange?: ((health: ChannelHealthState) => void) | undefined;
    readonly onPairingChange?: (() => void) | undefined;
  }) {
    this.channelId = options.channelId?.trim() || DEFAULT_TELEGRAM_CHANNEL_ID;
    this.#tg = options.telegram;
    this.#runtime = options.runtime;
    this.#approvalHub = options.approvalHub;
    this.#interactionHub = options.interactionHub;
    this.#pairingStore = options.pairingStore;
    this.#messageBus = options.messageBus;
    this.#botId = options.botId ?? null;
    this.#botUsername = options.botUsername?.trim().replace(/^@+/u, "") || null;
    this.#pollTimeoutSec = options.pollTimeoutSec ?? 25;
    this.#progressThrottleMs = options.progressThrottleMs;
    this.#retryBaseMs = Math.max(10, Math.floor(options.retryBaseMs ?? 1_500));
    this.#onHealthChange = options.onHealthChange;
    this.#onPairingChange = options.onPairingChange;
  }

  get isRunning(): boolean {
    return this.#running;
  }

  getHealth(): ChannelHealthState {
    return { ...this.#health };
  }

  #setHealth(next: ChannelHealthState): void {
    const sanitizedError = next.lastError
      ? redactTelegramSecrets(next.lastError).slice(0, 500)
      : null;
    if (this.#health.status === next.status && this.#health.lastError === sanitizedError) {
      return;
    }
    this.#health = { status: next.status, lastError: sanitizedError };
    try {
      this.#onHealthChange?.({ ...this.#health });
    } catch {
      // Health listeners must not destabilize channel polling.
    }
  }

  start(): void {
    if (this.#running) return;
    this.#running = true;
    this.#acceptingIngress = true;
    this.#ingressAbort = new AbortController();
    this.#outboundAbort = new AbortController();
    this.#setHealth({ status: "starting", lastError: null });
    this.#unsubscribeApproval = this.#approvalHub.subscribe((event) => {
      void this.#handleApprovalEvent(event);
    });
    if (this.#interactionHub) {
      this.#unsubscribeInteraction = this.#interactionHub.subscribe((event) => {
        const task = this.#handleInteractionEvent(event).catch(() => undefined);
        this.#inflightDeliveries.add(task);
        void task.finally(() => {
          this.#inflightDeliveries.delete(task);
        });
      });
      this.#replayPendingInteractions();
    }
    this.#pollLoopPromise = this.#runPollLoop(this.#ingressAbort.signal);
  }

  #replayPendingInteractions(): void {
    if (!this.#interactionHub || !this.#running) return;
    for (const pending of this.#interactionHub.listPending({ channelId: this.channelId })) {
      if (pending.channelBinding) continue;
      if (
        pending.channelTarget?.kind !== "telegram" ||
        pending.channelTarget.channelId !== this.channelId
      ) {
        continue;
      }
      const task = this.#handleInteractionEvent({
        type: "interaction_requested",
        interaction: pending,
      }).catch(() => undefined);
      this.#inflightDeliveries.add(task);
      void task.finally(() => {
        this.#inflightDeliveries.delete(task);
      });
    }
  }

  /**
   * Phase 1 shutdown: stops long-polling and rejects new inbound messages while keeping outbound
   * delivery open so active runs converging during runtime disposal can flush final replies.
   */
  async stopIngress(): Promise<void> {
    if (!this.#acceptingIngress && !this.#pollLoopPromise) return;
    this.#acceptingIngress = false;
    this.#ingressAbort?.abort();
    if (this.#pollLoopPromise) {
      await this.#pollLoopPromise.catch(() => undefined);
      this.#pollLoopPromise = null;
    }
  }

  /**
   * Phase 2 shutdown: waits up to `graceMs` for in-flight outbound deliveries to flush, then
   * aborts remaining outbound requests and releases all channel subscriptions and state.
   */
  async flushAndStop(options?: { readonly graceMs?: number | undefined }): Promise<void> {
    await this.stopIngress();
    const graceMs = Math.max(0, options?.graceMs ?? 2_000);
    if (graceMs > 0 && this.#inflightDeliveries.size > 0) {
      await Promise.race([
        Promise.allSettled(this.#inflightDeliveries),
        new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, graceMs);
          timer.unref?.();
        }),
      ]);
    }
    const streamers = [...this.#activeStreamers];
    this.#activeStreamers.clear();
    await Promise.allSettled(streamers.map((streamer) => streamer.stop()));

    this.#running = false;
    this.#unsubscribeApproval?.();
    this.#unsubscribeApproval = null;
    this.#unsubscribeInteraction?.();
    this.#unsubscribeInteraction = null;
    this.#outboundAbort?.abort();
    this.#inflightDeliveries.clear();
    this.#approvalBindings.clear();
    this.#interactionMessages.clear();
    this.#deliveringInteractionIds.clear();
    this.#runOwners.clear();
    this.#setHealth({ status: "stopped", lastError: null });
  }

  async stop(options?: {
    readonly waitForDeliveries?: boolean | undefined;
    readonly graceMs?: number | undefined;
  }): Promise<void> {
    if (!this.#running && !this.#pollLoopPromise && this.#inflightDeliveries.size === 0) return;
    if (options?.waitForDeliveries === false) {
      await this.flushAndStop({ graceMs: 0 });
      return;
    }
    await this.flushAndStop({ graceMs: options?.graceMs ?? 2_000 });
  }

  async sendText(
    target: ChannelSendTarget,
    text: string,
    signal?: AbortSignal,
  ): Promise<{ readonly messageId: string }> {
    const chatId = parseNumericChatId(target.chatId);
    const messageThreadId = parseOptionalTelegramThreadId(target.threadId);
    const threadExtra =
      messageThreadId !== undefined ? { message_thread_id: messageThreadId } : undefined;
    const outboundSignal = this.#outboundAbort?.signal;
    const effectiveSignal =
      outboundSignal && signal
        ? AbortSignal.any([outboundSignal, signal])
        : (signal ?? outboundSignal);
    const parts = chunks(text);
    let lastId = 0;
    for (const part of parts) {
      if (effectiveSignal?.aborted) {
        throw new Error("Telegram sendText aborted.");
      }
      const res = await this.#tg.sendMessage(chatId, part, threadExtra, effectiveSignal);
      lastId = res.message_id;
    }
    return { messageId: String(lastId) };
  }

  async sendFile(
    target: ChannelSendTarget,
    filePath: string,
    caption?: string,
    signal?: AbortSignal,
    preloadedBytes?: Uint8Array,
  ): Promise<void> {
    const chatId = parseNumericChatId(target.chatId);
    const messageThreadId = parseOptionalTelegramThreadId(target.threadId);
    const outboundSignal = this.#outboundAbort?.signal;
    const effectiveSignal =
      outboundSignal && signal
        ? AbortSignal.any([outboundSignal, signal])
        : (signal ?? outboundSignal);
    await this.#tg.sendDocument(
      chatId,
      filePath,
      caption,
      effectiveSignal,
      undefined,
      preloadedBytes,
      messageThreadId,
    );
  }

  attachRecoveredRun(input: {
    readonly target: ChannelSendTarget;
    readonly userId: string;
    readonly isDirectMessage: boolean;
    readonly isStillAuthorized: () => boolean;
    readonly onRunRevoked?: ((runId: string, listener: () => void) => () => void) | undefined;
  }): RecoveredChannelRunAttachment {
    const chatId = parseNumericChatId(input.target.chatId);
    const numericUserId = parseNumericChatId(input.userId);
    const messageThreadId = parseOptionalTelegramThreadId(input.target.threadId);
    const threadExtra =
      messageThreadId !== undefined ? { message_thread_id: messageThreadId } : undefined;
    const deliveryAbort = new AbortController();
    const combinedOutboundSignal = (): AbortSignal =>
      this.#outboundAbort
        ? AbortSignal.any([this.#outboundAbort.signal, deliveryAbort.signal])
        : deliveryAbort.signal;

    let statusMsgId: number | null = null;
    let streamer: TelegramProgressStreamer | null = null;
    let statusInitPromise: Promise<void> | null = null;
    const pendingDeltas: Array<{ readonly kind: "tool" | "text"; readonly value: string }> = [];
    let finished = false;

    const ensureStreamer = (): void => {
      if (finished || streamer !== null || statusInitPromise !== null) return;
      const signal = combinedOutboundSignal();
      if (signal.aborted || !this.#isUserAllowed(numericUserId) || !input.isStillAuthorized()) {
        return;
      }
      statusInitPromise = this.#tg
        .sendMessage(chatId, "重启后恢复执行中…", threadExtra, signal)
        .then((msg) => {
          if (
            finished ||
            signal.aborted ||
            !this.#isUserAllowed(numericUserId) ||
            !input.isStillAuthorized()
          ) {
            void this.#tg
              .deleteMessage(chatId, msg.message_id, this.#outboundAbort?.signal)
              .catch(() => undefined);
            return;
          }
          statusMsgId = msg.message_id;
          streamer = new TelegramProgressStreamer({
            telegram: this.#tg,
            chatId,
            statusMessageId: msg.message_id,
            mode: this.#getStreamMode(),
            throttleMs: this.#progressThrottleMs,
            signal,
            canUpdate: () =>
              !deliveryAbort.signal.aborted &&
              this.#isUserAllowed(numericUserId) &&
              input.isStillAuthorized(),
          });
          this.#activeStreamers.add(streamer);
          for (const delta of pendingDeltas.splice(0, pendingDeltas.length)) {
            if (delta.kind === "tool") streamer.pushTool(delta.value);
            else streamer.pushTextDelta(delta.value);
          }
        })
        .catch(() => undefined);
    };

    return {
      onProgress: {
        onTool: (label) => {
          if (finished || deliveryAbort.signal.aborted || !input.isStillAuthorized()) return;
          if (streamer) {
            streamer.pushTool(label);
            return;
          }
          pendingDeltas.push({ kind: "tool", value: label });
          ensureStreamer();
        },
        onText: (chunk) => {
          if (finished || deliveryAbort.signal.aborted || !input.isStillAuthorized()) return;
          if (streamer) {
            streamer.pushTextDelta(chunk);
            return;
          }
          pendingDeltas.push({ kind: "text", value: chunk });
          ensureStreamer();
        },
      },
      onFile: async (filePath, caption, preloadedBytes, runSignal) => {
        const baseSignal = combinedOutboundSignal();
        const uploadSignal = runSignal ? AbortSignal.any([baseSignal, runSignal]) : baseSignal;
        if (
          !this.#isUserAllowed(numericUserId) ||
          !input.isStillAuthorized() ||
          uploadSignal.aborted
        ) {
          return;
        }
        await this.#tg.sendDocument(
          chatId,
          filePath,
          caption,
          uploadSignal,
          () =>
            !deliveryAbort.signal.aborted &&
            this.#isUserAllowed(numericUserId) &&
            input.isStillAuthorized() &&
            !uploadSignal.aborted,
          preloadedBytes,
          messageThreadId,
        );
      },
      attachCompletion: (runId, completed) => {
        const unsubRevoke = (input.onRunRevoked ?? this.#runtime.onRunRevoked)?.(runId, () => {
          deliveryAbort.abort(new Error("Authorization revoked"));
        });
        this.#runOwners.set(runId, {
          userId: numericUserId,
          chatId: input.isDirectMessage
            ? chatId
            : (this.#knownUserChats.get(numericUserId) ?? numericUserId),
        });
        const delivery = (async () => {
          try {
            const run = await completed;
            finished = true;
            if (statusInitPromise) {
              await statusInitPromise;
            }
            if (streamer) {
              await streamer.stop();
              this.#activeStreamers.delete(streamer);
            }
            const signal = combinedOutboundSignal();
            if (statusMsgId !== null) {
              await this.#tg
                .deleteMessage(chatId, statusMsgId, this.#outboundAbort?.signal)
                .catch(() => undefined);
            }
            if (
              !this.#isUserAllowed(numericUserId) ||
              !input.isStillAuthorized() ||
              isRevokedRunRecord(run) ||
              signal.aborted
            ) {
              return;
            }
            const reply =
              run.status === "failed"
                ? `执行失败：${redactTelegramSecrets(run.error ?? "未知错误")}`
                : run.status === "cancelled"
                  ? "任务已中止。"
                  : run.output.trim() || "(完成，无文本输出)";
            for (const part of chunks(reply)) {
              if (
                !this.#isUserAllowed(numericUserId) ||
                !input.isStillAuthorized() ||
                signal.aborted
              ) {
                return;
              }
              await this.#tg.sendMessage(chatId, part, threadExtra, signal);
            }
          } catch {
            finished = true;
            if (streamer) {
              await streamer.stop().catch(() => undefined);
              this.#activeStreamers.delete(streamer);
            }
          } finally {
            unsubRevoke?.();
            this.#runOwners.delete(runId);
          }
        })().finally(() => {
          this.#inflightDeliveries.delete(delivery);
        });
        this.#inflightDeliveries.add(delivery);
      },
    };
  }

  #isUserAllowed(userId: number): boolean {
    return this.#running && this.#runtime.getAllowedUserIds().includes(userId);
  }

  #getApproverIds(): ReadonlyArray<number> {
    if (this.#runtime.getApproverUserIds) {
      return this.#runtime.getApproverUserIds();
    }
    return this.#runtime.getAllowedUserIds();
  }

  #isApprover(userId: number): boolean {
    return this.#running && this.#getApproverIds().includes(userId);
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

  async processUpdate(update: TelegramUpdate, signal?: AbortSignal): Promise<void> {
    const effectiveSignal = signal ?? this.#ingressAbort?.signal;
    if (effectiveSignal?.aborted || !this.#running || !this.#acceptingIngress) return;
    if (update.callback_query) {
      await this.#handleCallbackQuery(update.callback_query, effectiveSignal);
      return;
    }
    if (update.message) {
      await this.#handleMessage(update.message, effectiveSignal);
    }
  }

  async #runPollLoop(signal: AbortSignal): Promise<void> {
    let conflictStreak = 0;
    let errorStreak = 0;

    while (!signal.aborted && this.#running && this.#acceptingIngress) {
      try {
        const updates = await this.#tg.getUpdates(this.#offset, this.#pollTimeoutSec, signal);
        if (signal.aborted || !this.#running || !this.#acceptingIngress) break;
        conflictStreak = 0;
        errorStreak = 0;
        const wasConnected = this.#health.status === "connected";
        this.#setHealth({ status: "connected", lastError: null });
        if (!wasConnected) {
          this.#replayPendingInteractions();
        }
        for (const update of updates) {
          if (signal.aborted || !this.#running || !this.#acceptingIngress) break;
          this.#offset = Math.max(this.#offset, update.update_id + 1);
          try {
            await this.processUpdate(update, signal);
          } catch (updateError) {
            if (signal.aborted || !this.#running || !this.#acceptingIngress) break;
            // Only genuine 401 bot credential invalidation terminates the poll loop;
            // per-chat 403 (e.g. user blocked bot) or transient send errors are isolated per update.
            if (updateError instanceof TelegramApiError && updateError.code === "unauthorized") {
              throw updateError;
            }
          }
        }
      } catch (error) {
        if (signal.aborted || !this.#running || !this.#acceptingIngress) break;
        const message = error instanceof Error ? error.message : String(error);
        if (error instanceof TelegramApiError) {
          if (error.code === "unauthorized") {
            this.#acceptingIngress = false;
            this.#running = false;
            this.#unsubscribeApproval?.();
            this.#unsubscribeApproval = null;
            this.#unsubscribeInteraction?.();
            this.#unsubscribeInteraction = null;
            this.#ingressAbort?.abort();
            this.#setHealth({ status: "error", lastError: message });
            break;
          }
          if (error.code === "conflict") {
            this.#setHealth({ status: "error", lastError: message });
            const delayMs = Math.min(30_000, this.#retryBaseMs * 2 ** Math.min(conflictStreak, 4));
            conflictStreak += 1;
            await sleepAbortable(delayMs, signal);
            continue;
          }
          if (error.code === "rate_limited") {
            this.#setHealth({ status: "error", lastError: message });
            const waitMs = Math.max(1_000, (error.retryAfterSec ?? 5) * 1_000);
            await sleepAbortable(waitMs, signal);
            continue;
          }
        }
        this.#setHealth({ status: "error", lastError: message });
        const delayMs = Math.min(15_000, this.#retryBaseMs * 2 ** Math.min(errorStreak, 3));
        errorStreak += 1;
        await sleepAbortable(delayMs, signal);
      }
    }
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
      const sent: Array<BoundApprovalTarget> = [];
      for (const target of targets) {
        if (!this.#isApprover(target.userId)) continue;
        try {
          const message = await this.#tg.sendMessage(
            target.chatId,
            formatApprovalPrompt(event.approval, shortCode),
            {
              reply_markup: {
                inline_keyboard: [
                  [
                    { text: "✅ 允许", callback_data: `ok:${event.approval.id}` },
                    { text: "❌ 拒绝", callback_data: `no:${event.approval.id}` },
                  ],
                ],
              },
            },
            signal,
          );
          sent.push({
            userId: target.userId,
            chatId: target.chatId,
            messageId: message.message_id,
          });
        } catch {
          // Best-effort delivery to bound approver Telegram chats.
        }
      }
      if (sent.length > 0) {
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
    if (!binding) return;
    this.#approvalBindings.delete(event.approval.id);
    const label = formatDecisionLabel(event.approval);
    const command =
      event.approval.command.length > 1500
        ? `${event.approval.command.slice(0, 1500)}…`
        : event.approval.command;
    const text = `${label}（${event.approval.reason}）\n\n${command}`;
    for (const target of binding.targets) {
      if (!this.#isApprover(target.userId)) continue;
      try {
        await this.#tg.editMessageText(
          target.chatId,
          target.messageId,
          text,
          {
            reply_markup: { inline_keyboard: [] },
          },
          signal,
        );
      } catch {
        // Message may already be deleted or unchanged.
      }
    }
  }

  #resolveNotificationTargets(
    runId: string,
  ): ReadonlyArray<{ readonly userId: number; readonly chatId: number }> {
    const runOwner = this.#runOwners.get(runId);
    if (runOwner !== undefined && this.#isApprover(runOwner.userId)) {
      return [runOwner];
    }
    const approvers = this.#getApproverIds();
    const targets: Array<{ readonly userId: number; readonly chatId: number }> = [];
    for (const userId of approvers) {
      targets.push({ userId, chatId: this.#knownUserChats.get(userId) ?? userId });
    }
    return targets;
  }

  async #handleInteractionEvent(event: InteractionHubEvent): Promise<void> {
    if (!this.#interactionHub) return;
    const signal = this.#outboundAbort?.signal;
    if (event.type === "interaction_requested") {
      const target = event.interaction.channelTarget;
      if (!target || target.kind !== "telegram" || target.channelId !== this.channelId) {
        return;
      }
      if (
        event.interaction.channelBinding ||
        this.#interactionMessages.has(event.interaction.id) ||
        this.#deliveringInteractionIds.has(event.interaction.id)
      ) {
        return;
      }
      let chatId: number;
      try {
        chatId = parseNumericChatId(target.chatId);
      } catch {
        return;
      }
      const parsedThreadId = parseOptionalTelegramThreadId(target.threadId);
      const promptText = this.#formatInteractionPrompt(event.interaction);
      const replyMarkup =
        event.interaction.options.length > 0
          ? {
              inline_keyboard: [
                event.interaction.options.map((opt, idx) => ({
                  text: opt.label,
                  callback_data: `ask:${event.interaction.id}:${idx}`,
                })),
              ],
            }
          : { force_reply: true as const, selective: true };

      this.#deliveringInteractionIds.add(event.interaction.id);
      try {
        const sent = await this.#tg.sendMessage(
          chatId,
          promptText,
          {
            reply_markup: replyMarkup,
            ...(parsedThreadId !== undefined ? { message_thread_id: parsedThreadId } : {}),
          },
          signal,
        );
        const bound = this.#interactionHub.bindChannelMessage(event.interaction.id, {
          channelId: target.channelId,
          kind: target.kind,
          chatId: target.chatId,
          ...(parsedThreadId !== undefined ? { threadId: String(parsedThreadId) } : {}),
          expectedUserId: target.expectedUserId,
          questionMessageId: String(sent.message_id),
        });
        if (!bound) {
          // Resolved before binding finished: remove inline buttons if any.
          if (event.interaction.options.length > 0) {
            await this.#tg
              .editMessageText(
                chatId,
                sent.message_id,
                `✅ 提问已结束：${event.interaction.question}`,
                { reply_markup: { inline_keyboard: [] } },
                signal,
              )
              .catch(() => undefined);
          }
          return;
        }
        this.#interactionMessages.set(event.interaction.id, {
          chatId,
          messageId: sent.message_id,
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
      if (!msgRef) return;
      this.#interactionMessages.delete(event.interaction.id);
      const label =
        event.interaction.status === "answered"
          ? `✅ 已收到回答：${event.interaction.answer ?? ""}`
          : event.interaction.status === "timed_out"
            ? "⏰ 提问已超时"
            : "🛑 提问已取消";
      await this.#tg
        .editMessageText(
          msgRef.chatId,
          msgRef.messageId,
          `${label}\n\n问题：${event.interaction.question}`,
          { reply_markup: { inline_keyboard: [] } },
          signal,
        )
        .catch(() => undefined);
    }
  }

  #formatInteractionPrompt(interaction: PendingInteraction): string {
    return [
      `❓ 需要你的确认 [短码: ${interaction.shortCode}]`,
      "",
      interaction.question,
      "",
      interaction.options.length > 0
        ? `请点击下方按钮、引用回复本消息，或发送 /answer ${interaction.shortCode} <你的回答>。`
        : `请直接引用回复本消息，或发送 /answer ${interaction.shortCode} <你的回答>。`,
    ].join("\n");
  }

  async #handleCallbackQuery(
    query: TelegramCallbackQuery,
    callerSignal?: AbortSignal,
  ): Promise<void> {
    const signal = callerSignal ?? this.#ingressAbort?.signal;
    if (signal?.aborted || !this.#running || !this.#acceptingIngress) return;
    const data = query.data ?? "";

    // Handle ask_user button callbacks strictly bound to (interactionId, channelId, chatId, messageId, userId).
    const askMatch = /^ask:([^:]+):(\d+)$/u.exec(data);
    if (askMatch && this.#interactionHub) {
      if (!this.#isUserAllowed(query.from.id)) {
        await this.#tg.answerCallbackQuery(query.id, "无权限", signal).catch(() => undefined);
        return;
      }
      const interactionId = askMatch[1]!;
      const optionIndex = Number(askMatch[2]);
      const boundChatId = query.message?.chat.id;
      const boundMessageId = query.message?.message_id;
      if (boundChatId === undefined || boundMessageId === undefined) {
        await this.#tg
          .answerCallbackQuery(query.id, "提问上下文缺失", signal)
          .catch(() => undefined);
        return;
      }
      const res = this.#interactionHub.resolveFromImButton({
        interactionId,
        channelId: this.channelId,
        kind: "telegram",
        chatId: String(boundChatId),
        messageId: String(boundMessageId),
        userId: String(query.from.id),
        optionIndex,
      });
      await this.#tg
        .answerCallbackQuery(query.id, res.ok ? `已选择：${res.selectedLabel}` : res.reason, signal)
        .catch(() => undefined);
      return;
    }

    if (!this.#isApprover(query.from.id)) {
      await this.#tg.answerCallbackQuery(query.id, "无审批权限", signal).catch(() => undefined);
      return;
    }
    const match = /^(ok|no):(.+)$/.exec(data);
    if (!match) {
      await this.#tg.answerCallbackQuery(query.id, undefined, signal).catch(() => undefined);
      return;
    }
    const allow = match[1] === "ok";
    const approvalId = match[2]!;
    const binding = this.#approvalBindings.get(approvalId);
    const boundChatId = query.message?.chat.id;
    const boundMessageId = query.message?.message_id;
    const bindingMatches =
      binding !== undefined &&
      binding.channelId === this.channelId &&
      boundChatId !== undefined &&
      boundMessageId !== undefined &&
      binding.targets.some(
        (target) => target.chatId === boundChatId && target.messageId === boundMessageId,
      );

    if (!bindingMatches) {
      await this.#tg
        .answerCallbackQuery(query.id, "该确认绑定无效或已超时", signal)
        .catch(() => undefined);
      return;
    }

    const resolved = this.#approvalHub.tryDecide(approvalId, allow, "telegram");
    if (!resolved) {
      await this.#tg
        .answerCallbackQuery(query.id, "该确认已处理或超时", signal)
        .catch(() => undefined);
      return;
    }
    await this.#tg
      .answerCallbackQuery(query.id, allow ? "已允许" : "已拒绝", signal)
      .catch(() => undefined);
  }

  async #handleApprovalTextCommand(
    allow: boolean,
    shortCode: string,
    chatId: number,
    signal?: AbortSignal,
  ): Promise<void> {
    const normalized = shortCode.trim().toUpperCase();
    let matched: BoundApprovalRecord | undefined;
    for (const binding of this.#approvalBindings.values()) {
      if (
        binding.channelId === this.channelId &&
        binding.shortCode === normalized &&
        binding.targets.some((target) => target.chatId === chatId)
      ) {
        matched = binding;
        break;
      }
    }
    if (!matched) {
      await this.#tg.sendMessage(
        chatId,
        `未找到短码 ${normalized} 对应的待确认项或已超时。`,
        undefined,
        signal,
      );
      return;
    }
    const resolved = this.#approvalHub.tryDecide(matched.approvalId, allow, "telegram");
    if (!resolved) {
      await this.#tg.sendMessage(chatId, "该确认已处理或超时。", undefined, signal);
      return;
    }
    await this.#tg.sendMessage(
      chatId,
      allow ? `✅ 已允许（短码 ${normalized}）。` : `❌ 已拒绝（短码 ${normalized}）。`,
      undefined,
      signal,
    );
  }

  async #ensureBotIdentity(signal?: AbortSignal): Promise<void> {
    if (this.#botUsername !== null || this.#botProfileAttempted) return;
    this.#botProfileAttempted = true;
    if (typeof this.#tg.getMe !== "function") return;
    try {
      const profile = await this.#tg.getMe(signal);
      this.#botId = profile.id;
      this.#botUsername = profile.username?.trim().replace(/^@+/u, "") || null;
    } catch {
      this.#botProfileAttempted = false;
    }
  }

  async #isBotMentionedInGroup(message: TelegramMessage, signal?: AbortSignal): Promise<boolean> {
    const replyToMsgId = message.reply_to_message?.message_id;
    if (replyToMsgId !== undefined) {
      for (const ref of this.#interactionMessages.values()) {
        if (ref.messageId === replyToMsgId && ref.chatId === message.chat.id) {
          return true;
        }
      }
    }
    if (this.#botUsername === null && this.#botId === null) {
      await this.#ensureBotIdentity(signal);
    }
    const replyFrom = message.reply_to_message?.from;
    if (replyFrom) {
      if (this.#botId !== null && replyFrom.id === this.#botId) return true;
      if (
        this.#botUsername !== null &&
        replyFrom.username?.trim().toLowerCase() === this.#botUsername.toLowerCase()
      ) {
        return true;
      }
    }
    if (this.#botUsername === null) {
      return false;
    }
    const targetLower = `@${this.#botUsername.toLowerCase()}`;
    const rawText = message.text ?? message.caption ?? "";
    const entities = message.text !== undefined ? message.entities : message.caption_entities;
    if (entities && entities.length > 0) {
      for (const entity of entities) {
        if (entity.type !== "mention" && entity.type !== "bot_command") continue;
        const segment = rawText.slice(entity.offset, entity.offset + entity.length).toLowerCase();
        if (segment === targetLower || segment.endsWith(targetLower)) {
          return true;
        }
      }
    }
    const escaped = this.#botUsername.replaceAll(/[.*+?^${}()|[\]\\]/gu, "\\$&");
    return new RegExp(`(?:^|[^\\w])@${escaped}(?:$|[^\\w])`, "iu").test(rawText);
  }

  async #handleMessage(message: TelegramMessage, callerSignal?: AbortSignal): Promise<void> {
    const userId = message.from?.id;
    const chatId = message.chat.id;
    if (!userId) return;
    const signal = callerSignal ?? this.#ingressAbort?.signal;
    if (signal?.aborted || !this.#running || !this.#acceptingIngress) return;

    const text = (message.text ?? message.caption ?? "").trim();
    const isDirectMessage = message.chat.type === undefined || message.chat.type === "private";

    // Enforce group policy BEFORE any command handling or chat-cache updates.
    if (!isDirectMessage) {
      const groupPolicy = this.#getGroupPolicy();
      if (groupPolicy === "disabled") {
        return;
      }
      if (groupPolicy === "mention" && !(await this.#isBotMentionedInGroup(message, signal))) {
        return;
      }
    }

    // Approvers may resolve bound pending deletions via `/approve <code4>` or `/deny <code4>`.
    const approvalCmdMatch = /^\/(approve|deny)(?:@[a-zA-Z0-9_]+)?\s+([a-zA-Z0-9]{4})$/iu.exec(
      text,
    );
    if (approvalCmdMatch && this.#isApprover(userId)) {
      if (isDirectMessage) {
        this.#knownUserChats.set(userId, chatId);
      }
      await this.#handleApprovalTextCommand(
        approvalCmdMatch[1]!.toLowerCase() === "approve",
        approvalCmdMatch[2]!,
        chatId,
        signal,
      );
      return;
    }

    const allowed = this.#runtime.getAllowedUserIds();
    if (!allowed.includes(userId)) {
      if (!isDirectMessage) {
        // Never issue DM pairing codes in group chats.
        return;
      }
      if (this.#getDmPolicy() === "pairing" && this.#pairingStore) {
        const outcome = await this.#pairingStore.requestPairing({
          channelId: this.channelId,
          kind: "telegram",
          userId: String(userId),
          username: message.from?.username,
          chatId: String(chatId),
        });
        if (outcome.kind === "created") {
          await this.#tg.sendMessage(
            chatId,
            `你的配对码是：${outcome.code}\n请在 1 小时内将此配对码告知桌面端所有者，由所有者在 T3 Code 桌面端输入配对码完成授权。`,
            undefined,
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

      if (allowed.length === 0) {
        await this.#tg.sendMessage(
          chatId,
          `你的 Telegram ID 是 ${userId}。请先在 T3 Code 的 Wagent 设置中将其加入允许列表。`,
          undefined,
          signal,
        );
        return;
      }
      await this.#tg.sendMessage(chatId, `未授权用户（ID: ${userId}）。`, undefined, signal);
      return;
    }
    // Only record private DM chat IDs as approver notification targets; never redirect via group chats.
    if (isDirectMessage) {
      this.#knownUserChats.set(userId, chatId);
    }

    if (approvalCmdMatch) {
      await this.#tg.sendMessage(
        chatId,
        "无审批权限，请由桌面端所有者在 Telegram 审批人账号或 T3 Code 桌面端确认。",
        undefined,
        signal,
      );
      return;
    }

    const messageThreadId =
      message.message_thread_id !== undefined &&
      Number.isSafeInteger(message.message_thread_id) &&
      message.message_thread_id > 0
        ? message.message_thread_id
        : undefined;
    const threadId = messageThreadId !== undefined ? String(messageThreadId) : undefined;
    const threadExtra =
      messageThreadId !== undefined ? { message_thread_id: messageThreadId } : undefined;
    const callerCtx: TelegramCallerContext = {
      userId,
      chatId,
      ...(threadId ? { threadId } : {}),
      isDirectMessage,
    };

    // Normalize ALL `/` inputs (including `/cmd@botname` and malformed `/` or `/???`) BEFORE ask_user quote-reply so `/` inputs are never swallowed or queued as prompts.
    if (text.startsWith("/")) {
      const parsedCmd = parseTelegramCommand(text);
      if (!parsedCmd) {
        await this.#tg.sendMessage(
          chatId,
          "无法识别的命令格式。发送 /help 查看可用命令。",
          threadExtra,
          signal,
        );
        return;
      }
      if (
        parsedCmd.targetBot &&
        this.#botUsername &&
        parsedCmd.targetBot.toLowerCase() !== this.#botUsername.toLowerCase()
      ) {
        return;
      }
      if (parsedCmd.name === "answer") {
        const argMatch = /^([a-zA-Z0-9]{4})\s+([\s\S]+)$/u.exec(parsedCmd.args);
        if (!argMatch || !this.#interactionHub) {
          await this.#tg.sendMessage(
            chatId,
            "用法：/answer <4位短码> <你的回答>",
            threadExtra,
            signal,
          );
          return;
        }
        const outcome = this.#interactionHub.resolveFromImAnswerCommand({
          shortCode: argMatch[1]!,
          channelId: this.channelId,
          kind: "telegram",
          chatId: String(chatId),
          threadId,
          userId: String(userId),
          text: argMatch[2]!,
        });
        await this.#tg.sendMessage(
          chatId,
          outcome.ok ? `✅ 已收到回答（短码 ${outcome.interaction.shortCode}）。` : outcome.reason,
          threadExtra,
          signal,
        );
        return;
      }
      if (parsedCmd.name === "start" || parsedCmd.name === "help") {
        await this.#tg.sendMessage(
          chatId,
          [
            "Wagent 已连接（由 T3 Code 调度托管）。",
            "/bots: 查看可用 Bot 列表",
            "/use <botId>: 切换当前对话 Bot",
            "/bind <botId> [projectId]: 绑定当前话题到指定 Bot 与可选编码项目（仅 Owner）",
            "/unbind: 解除当前话题绑定（仅 Owner）",
            "/topic: 查看当前话题绑定与最近 Resume 链接",
            "/new: 开启新会话",
            "/stop 或 /abort: 中止当前任务",
            "/status: 查看当前状态",
            "/answer <4位短码> <回答>: 回答当前提问",
            "/approve <4位短码> / /deny <4位短码>: 审批人文本兜底确认",
            "所有删除类命令需由审批人在 Telegram 或 T3 Code 桌面端确认。",
          ].join("\n"),
          threadExtra,
          signal,
        );
        return;
      }
      if (parsedCmd.name === "bots") {
        const textOut = this.#runtime.listAvailableBots
          ? await this.#runtime.listAvailableBots(callerCtx)
          : "当前未启用多 Bot 列表。";
        await this.#tg.sendMessage(chatId, textOut, threadExtra, signal);
        return;
      }
      if (parsedCmd.name === "use") {
        const requestedBotId = parsedCmd.args.trim().split(/\s+/u)[0] ?? "";
        if (!requestedBotId) {
          await this.#tg.sendMessage(
            chatId,
            "用法：/use <botId>（发送 /bots 查看可用 Bot）",
            threadExtra,
            signal,
          );
          return;
        }
        const outcome = this.#runtime.selectActiveBot
          ? await this.#runtime.selectActiveBot(callerCtx, requestedBotId)
          : { ok: false, message: "当前不支持切换 Bot。" };
        await this.#tg.sendMessage(chatId, outcome.message, threadExtra, signal);
        return;
      }
      if (parsedCmd.name === "bind") {
        const tokens = parsedCmd.args.trim().split(/\s+/u).filter(Boolean);
        const requestedBotId = tokens[0] ?? "";
        const requestedProjectId = tokens[1];
        if (!requestedBotId) {
          await this.#tg.sendMessage(
            chatId,
            "用法：/bind <botId> [projectId]（仅 Owner 可绑定当前话题）",
            threadExtra,
            signal,
          );
          return;
        }
        const outcome = this.#runtime.bindTopic
          ? await this.#runtime.bindTopic(callerCtx, requestedBotId, requestedProjectId)
          : { ok: false, message: "当前未启用话题绑定。" };
        await this.#tg.sendMessage(chatId, outcome.message, threadExtra, signal);
        return;
      }
      if (parsedCmd.name === "unbind") {
        const outcome = this.#runtime.unbindTopic
          ? await this.#runtime.unbindTopic(callerCtx)
          : { ok: false, message: "当前未启用话题绑定。" };
        await this.#tg.sendMessage(chatId, outcome.message, threadExtra, signal);
        return;
      }
      if (parsedCmd.name === "topic") {
        const info = this.#runtime.describeTopic
          ? await this.#runtime.describeTopic(callerCtx)
          : "当前未启用话题绑定。";
        await this.#tg.sendMessage(chatId, info, threadExtra, signal);
        return;
      }
      if (parsedCmd.name === "status") {
        await this.#tg.sendMessage(
          chatId,
          this.#runtime.getSummaryStatus(callerCtx),
          threadExtra,
          signal,
        );
        return;
      }
      if (parsedCmd.name === "stop" || parsedCmd.name === "abort") {
        const aborted = await this.#runtime.abortActive(callerCtx);
        await this.#tg.sendMessage(
          chatId,
          aborted ? "已请求中止当前任务。" : "当前没有运行中的任务。",
          threadExtra,
          signal,
        );
        return;
      }
      if (parsedCmd.name === "new") {
        try {
          await this.#runtime.resetSession(callerCtx);
          await this.#tg.sendMessage(chatId, "已开启新的 Wagent 会话。", threadExtra, signal);
        } catch (error) {
          const reason = redactTelegramSecrets(
            error instanceof Error ? error.message : String(error),
          );
          await this.#tg.sendMessage(chatId, `无法重置会话：${reason}`, threadExtra, signal);
        }
        return;
      }
      if (parsedCmd.name === "approve" || parsedCmd.name === "deny") {
        await this.#tg.sendMessage(
          chatId,
          "用法：/approve <4位短码> 或 /deny <4位短码>",
          threadExtra,
          signal,
        );
        return;
      }
      await this.#tg.sendMessage(
        chatId,
        `未知命令 /${parsedCmd.name}。发送 /help 查看可用命令。`,
        threadExtra,
        signal,
      );
      return;
    }

    // Strict ask_user handling: accept non-command quote-reply to the bound question message; reject plain unquoted text without queuing.
    if (this.#interactionHub) {
      const replyToId = message.reply_to_message?.message_id;
      if (replyToId !== undefined && text.length > 0 && !text.startsWith("/")) {
        const quoteOutcome = this.#interactionHub.resolveFromImQuoteReply({
          channelId: this.channelId,
          kind: "telegram",
          chatId: String(chatId),
          threadId,
          replyToMessageId: String(replyToId),
          userId: String(userId),
          text,
        });
        if (quoteOutcome.matched) {
          await this.#tg.sendMessage(
            chatId,
            quoteOutcome.ok
              ? `✅ 已收到引用回答（短码 ${quoteOutcome.interaction.shortCode}）。`
              : quoteOutcome.reason,
            threadExtra,
            signal,
          );
          return;
        }
      }
      const pendingInteraction = this.#interactionHub.findPendingForChatUser({
        channelId: this.channelId,
        chatId: String(chatId),
        threadId,
        userId: String(userId),
      });
      if (pendingInteraction && !text.startsWith("/")) {
        await this.#tg.sendMessage(
          chatId,
          [
            `当前有待回答的问题 [短码: ${pendingInteraction.shortCode}]，本条普通文本未进入队列。`,
            `请点击提问按钮、引用回复原提问消息，或发送 /answer ${pendingInteraction.shortCode} <你的回答>；也可发送 /abort 中止任务。`,
          ].join("\n"),
          threadExtra,
          signal,
        );
        return;
      }
    }

    const promptParts: string[] = [];
    const attachments: Array<InboundAttachment> = [];
    if (message.document) {
      try {
        const savedPath = await this.#tg.downloadFile(
          message.document.file_id,
          this.#runtime.getInboxDir(),
          message.document.file_name,
          signal,
        );
        attachments.push({
          kind: "file",
          path: savedPath,
          fileName: message.document.file_name ?? NodePath.basename(savedPath),
        });
        promptParts.push(`[用户发送了文件，已保存到 ${savedPath}]`);
      } catch (error) {
        if (signal?.aborted || !this.#isUserAllowed(userId)) return;
        const reason = redactTelegramSecrets(
          error instanceof Error ? error.message : String(error),
        );
        await this.#tg.sendMessage(chatId, `下载文件失败：${reason}`, undefined, signal);
        return;
      }
    } else if (message.photo && message.photo.length > 0) {
      const largest = message.photo[message.photo.length - 1]!;
      try {
        const savedPath = await this.#tg.downloadFile(
          largest.file_id,
          this.#runtime.getInboxDir(),
          `photo_${NodePath.basename(largest.file_id)}.jpg`,
          signal,
        );
        attachments.push({
          kind: "image",
          path: savedPath,
          fileName: NodePath.basename(savedPath),
        });
        promptParts.push(`[用户发送了图片，已保存到 ${savedPath}]`);
      } catch (error) {
        if (signal?.aborted || !this.#isUserAllowed(userId)) return;
        const reason = redactTelegramSecrets(
          error instanceof Error ? error.message : String(error),
        );
        await this.#tg.sendMessage(chatId, `下载图片失败：${reason}`, undefined, signal);
        return;
      }
    }
    if (text) {
      promptParts.push(text);
    }
    const finalPrompt = promptParts.join("\n").trim();
    if (!finalPrompt || !this.#isUserAllowed(userId)) return;

    this.#messageBus?.publishInbound({
      channelId: this.channelId,
      kind: "telegram",
      chatId: String(chatId),
      messageId: String(message.message_id),
      userId: String(userId),
      username: message.from?.username,
      text: finalPrompt,
      isDirectMessage,
      ...(attachments.length > 0 ? { attachments } : {}),
    });

    const statusMsg = await this.#tg.sendMessage(chatId, "思考中…", threadExtra, signal);
    let dispatchedRunId: string | null = null;
    const deliveryAbort = new AbortController();
    const combinedDeliverySignal = (): AbortSignal =>
      this.#outboundAbort
        ? AbortSignal.any([this.#outboundAbort.signal, deliveryAbort.signal])
        : deliveryAbort.signal;
    const isRunStillDeliverable = (): boolean =>
      !deliveryAbort.signal.aborted &&
      this.#isUserAllowed(userId) &&
      (dispatchedRunId === null || (this.#runtime.isRunAuthorized?.(dispatchedRunId) ?? true));
    const streamer = new TelegramProgressStreamer({
      telegram: this.#tg,
      chatId,
      statusMessageId: statusMsg.message_id,
      mode: this.#getStreamMode(),
      throttleMs: this.#progressThrottleMs,
      signal: combinedDeliverySignal(),
      canUpdate: isRunStillDeliverable,
    });
    this.#activeStreamers.add(streamer);

    try {
      await this.#tg.sendChatAction(chatId, "typing", signal).catch(() => undefined);
      if (!isRunStillDeliverable() || signal?.aborted) {
        await streamer.stop();
        this.#activeStreamers.delete(streamer);
        return;
      }
      const enqueued = await this.#runtime.dispatchFromTelegram({
        prompt: finalPrompt,
        chatId,
        userId,
        ...(threadId ? { threadId } : {}),
        isDirectMessage,
        onProgress: {
          onText: (chunk) => {
            if (!isRunStillDeliverable()) return;
            streamer.pushTextDelta(chunk);
          },
          onTool: (label) => {
            if (!isRunStillDeliverable()) return;
            streamer.pushTool(label);
          },
        },
        onFile: async (filePath, caption, preloadedBytes, runSignal) => {
          const baseSignal = combinedDeliverySignal();
          const uploadSignal = runSignal ? AbortSignal.any([baseSignal, runSignal]) : baseSignal;
          if (!isRunStillDeliverable() || uploadSignal.aborted) {
            return;
          }
          await this.#tg.sendDocument(
            chatId,
            filePath,
            caption,
            uploadSignal,
            () => isRunStillDeliverable() && !uploadSignal.aborted,
            preloadedBytes,
            messageThreadId,
          );
        },
      });
      dispatchedRunId = enqueued.runId;
      const unsubRevoke = this.#runtime.onRunRevoked?.(enqueued.runId, () => {
        deliveryAbort.abort(new Error("Authorization revoked"));
      });
      // Keep approval notifications strictly bound to private DM chat IDs, never group chats.
      this.#runOwners.set(enqueued.runId, {
        userId,
        chatId: isDirectMessage ? chatId : (this.#knownUserChats.get(userId) ?? userId),
      });
      const delivery = this.#deliverRunCompletion(
        userId,
        chatId,
        messageThreadId,
        statusMsg.message_id,
        enqueued.runId,
        enqueued.completed,
        streamer,
        isRunStillDeliverable,
        combinedDeliverySignal(),
      ).finally(() => {
        unsubRevoke?.();
        this.#inflightDeliveries.delete(delivery);
      });
      this.#inflightDeliveries.add(delivery);
    } catch (error) {
      await streamer.stop();
      this.#activeStreamers.delete(streamer);
      if (!isRunStillDeliverable()) return;
      const reason = redactTelegramSecrets(error instanceof Error ? error.message : String(error));
      await this.#tg
        .editMessageText(chatId, statusMsg.message_id, `出错：${reason}`, undefined, signal)
        .catch(() => undefined);
    }
  }

  async #deliverRunCompletion(
    userId: number,
    chatId: number,
    messageThreadId: number | undefined,
    statusMessageId: number,
    runId: string,
    completed: Promise<WagentRunRecord>,
    streamer: TelegramProgressStreamer,
    canDeliver: () => boolean,
    deliverySignal: AbortSignal,
  ): Promise<void> {
    const threadExtra =
      messageThreadId !== undefined ? { message_thread_id: messageThreadId } : undefined;
    try {
      const run = await completed;
      await streamer.stop();
      this.#activeStreamers.delete(streamer);
      if (
        !canDeliver() ||
        !this.#isUserAllowed(userId) ||
        isRevokedRunRecord(run) ||
        deliverySignal.aborted
      ) {
        await this.#tg
          .deleteMessage(chatId, statusMessageId, this.#outboundAbort?.signal)
          .catch(() => undefined);
        return;
      }
      const reply =
        run.status === "failed"
          ? `执行失败：${redactTelegramSecrets(run.error ?? "未知错误")}`
          : run.status === "cancelled"
            ? "任务已中止。"
            : run.output.trim() || "(完成，无文本输出)";
      await this.#tg
        .deleteMessage(chatId, statusMessageId, this.#outboundAbort?.signal)
        .catch(() => undefined);
      for (const part of chunks(reply)) {
        if (!canDeliver() || !this.#isUserAllowed(userId) || deliverySignal.aborted) return;
        await this.#tg.sendMessage(chatId, part, threadExtra, deliverySignal);
      }
    } catch (error) {
      await streamer.stop();
      this.#activeStreamers.delete(streamer);
      if (!canDeliver() || !this.#isUserAllowed(userId) || deliverySignal.aborted) return;
      const reason = redactTelegramSecrets(error instanceof Error ? error.message : String(error));
      await this.#tg
        .editMessageText(chatId, statusMessageId, `出错：${reason}`, undefined, deliverySignal)
        .catch(() => undefined);
    } finally {
      this.#runOwners.delete(runId);
    }
  }
}
