// @effect-diagnostics nodeBuiltinImport:off globalTimers:off globalDate:off -- Pure non-Effect Feishu CardKit v1 streaming renderer with per-card serial sequence queue, 10m renewal, and permission-missing fallback.
import * as NodeCrypto from "node:crypto";

import type { ChannelStreamMode } from "./channelsStore.ts";
import { WagentBridgeError } from "./errors.ts";
import {
  FeishuApiError,
  isCardKitPermissionError,
  isCardKitStreamingExpiredError,
  type FeishuPort,
} from "./feishuClient.ts";
import type { PendingInteraction } from "./interactionHub.ts";
import type { WagentPendingApproval } from "./types.ts";

export const FEISHU_STREAMING_ELEMENT_ID = "wagent_stream_md";
export const FEISHU_CARDKIT_REPROBE_INTERVAL_MS = 6 * 60 * 60 * 1000;
export const FEISHU_STREAMING_RENEW_INTERVAL_MS = 9 * 60 * 1000;
export const FEISHU_CARD_MAX_CHARS = 24_000;

const DEFAULT_CARDKIT_THROTTLE_MS = 300;
const DEFAULT_FALLBACK_PATCH_THROTTLE_MS = 1_500;
const DEFAULT_RETRY_BACKOFF_MS = 250;
const DEFAULT_MAX_STEP_RETRIES = 2;

export function truncateFeishuCardText(text: string, maxChars = FEISHU_CARD_MAX_CHARS): string {
  if (text.length <= maxChars) return text;
  const suffix = "\n…\n_(输出已截断)_";
  const keep = Math.max(0, maxChars - suffix.length);
  return `${text.slice(0, keep)}${suffix}`;
}

export function buildFeishuSummary(text: string, fallback = "Wagent 回复"): string {
  const singleLine = text.replace(/\s+/gu, " ").trim();
  if (!singleLine) return fallback;
  return singleLine.length > 120 ? `${singleLine.slice(0, 117)}…` : singleLine;
}

export function buildFeishuStreamingCardJson(input: {
  readonly title: string;
  readonly body: string;
  readonly summary: string;
  readonly streamingMode: boolean;
  readonly template?: "blue" | "green" | "red" | "orange" | "grey" | undefined;
}): Record<string, unknown> {
  const config: Record<string, unknown> = {
    update_multi: true,
    summary: {
      content: buildFeishuSummary(input.summary, input.title),
    },
    ...(input.streamingMode
      ? {
          streaming_mode: true,
          streaming_config: {
            print_frequency_ms: { default: 50 },
            print_step: { default: 2 },
            print_strategy: "fast",
          },
        }
      : {}),
  };

  return {
    schema: "2.0",
    config,
    header: {
      title: {
        tag: "plain_text",
        content: input.title,
      },
      template: input.template ?? "blue",
    },
    body: {
      elements: [
        {
          tag: "markdown",
          element_id: FEISHU_STREAMING_ELEMENT_ID,
          content: truncateFeishuCardText(input.body || "⏳ 正在处理中…"),
        },
      ],
    },
  };
}

export function formatFeishuApprovalDecisionLabel(approval: WagentPendingApproval): string {
  const source =
    approval.decidedBy === "feishu"
      ? "飞书"
      : approval.decidedBy === "telegram"
        ? "Telegram"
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

/**
 * Builds an interactive Card JSON 2.0 for deletion confirmation.
 * Strictly separate from CardKit streaming cards so approval buttons never share a streaming card entity.
 */
export function buildFeishuApprovalCardJson(input: {
  readonly approval: WagentPendingApproval;
  readonly shortCode: string;
  readonly channelId: string;
}): Record<string, unknown> {
  const command =
    input.approval.command.length > 1500
      ? `${input.approval.command.slice(0, 1500)}…`
      : input.approval.command;
  const bodyMarkdown = [
    `**原因**：${input.approval.reason}`,
    `**短码**：\`${input.shortCode}\``,
    "",
    "```",
    command,
    "```",
    "",
    `可点击下方按钮、回复 \`/approve ${input.shortCode}\` 或 \`/deny ${input.shortCode}\`，或在 T3 Code 桌面端确认；超时将自动拒绝。`,
  ].join("\n");

  return {
    schema: "2.0",
    config: {
      update_multi: true,
      summary: {
        content: buildFeishuSummary(
          `⚠️ 删除确认（短码 ${input.shortCode}）：${input.approval.reason}`,
        ),
      },
    },
    header: {
      title: {
        tag: "plain_text",
        content: "⚠️ 删除确认",
      },
      template: "orange",
    },
    body: {
      elements: [
        {
          tag: "markdown",
          content: bodyMarkdown,
        },
        {
          tag: "column_set",
          flex_mode: "none",
          horizontal_spacing: "8px",
          columns: [
            {
              tag: "column",
              width: "auto",
              elements: [
                {
                  tag: "button",
                  text: { tag: "plain_text", content: "✅ 允许" },
                  type: "primary_filled",
                  value: {
                    kind: "wagent_approval",
                    approvalId: input.approval.id,
                    channelId: input.channelId,
                    decision: "approve",
                  },
                },
              ],
            },
            {
              tag: "column",
              width: "auto",
              elements: [
                {
                  tag: "button",
                  text: { tag: "plain_text", content: "❌ 拒绝" },
                  type: "danger_filled",
                  value: {
                    kind: "wagent_approval",
                    approvalId: input.approval.id,
                    channelId: input.channelId,
                    decision: "deny",
                  },
                },
              ],
            },
          ],
        },
      ],
    },
  };
}

/**
 * Builds a resolved non-interactive Card JSON 2.0 returned synchronously by `card.action.trigger`
 * or patched onto sibling approver cards when resolved elsewhere.
 */
export function buildFeishuResolvedApprovalCardJson(
  approval: WagentPendingApproval,
): Record<string, unknown> {
  const label = formatFeishuApprovalDecisionLabel(approval);
  const command =
    approval.command.length > 1500 ? `${approval.command.slice(0, 1500)}…` : approval.command;
  const template =
    approval.status === "approved"
      ? "green"
      : approval.status === "timed_out" || approval.status === "cancelled"
        ? "grey"
        : "red";

  return {
    schema: "2.0",
    config: {
      update_multi: true,
      summary: {
        content: buildFeishuSummary(`${label}（${approval.reason}）`),
      },
    },
    header: {
      title: {
        tag: "plain_text",
        content: label,
      },
      template,
    },
    body: {
      elements: [
        {
          tag: "markdown",
          content: [`**原因**：${approval.reason}`, "", "```", command, "```"].join("\n"),
        },
      ],
    },
  };
}

/**
 * Builds a separate interactive Card JSON 2.0 for `ask_user` (never merged with streaming cards).
 */
export function buildFeishuAskUserCardJson(input: {
  readonly interaction: PendingInteraction;
  readonly channelId: string;
}): Record<string, unknown> {
  const { interaction } = input;
  const question =
    interaction.question.length > 1000
      ? `${interaction.question.slice(0, 1000)}…`
      : interaction.question;
  const bodyLines = [
    question,
    "",
    `**短码**：\`${interaction.shortCode}\``,
    "可点击下方按钮、引用回复本消息，或发送 `/answer " + interaction.shortCode + " <你的回答>`。",
  ];

  const elements: Array<Record<string, unknown>> = [
    {
      tag: "markdown",
      content: bodyLines.join("\n"),
    },
  ];

  if (interaction.options.length > 0) {
    elements.push({
      tag: "column_set",
      flex_mode: "none",
      horizontal_spacing: "8px",
      columns: interaction.options.map((opt, idx) => ({
        tag: "column",
        width: "auto",
        elements: [
          {
            tag: "button",
            text: { tag: "plain_text", content: opt.label },
            type: idx === 0 ? "primary_filled" : "default",
            value: {
              kind: "wagent_ask_user",
              interactionId: interaction.id,
              channelId: input.channelId,
              optionIndex: idx,
            },
          },
        ],
      })),
    });
  }

  return {
    schema: "2.0",
    config: {
      update_multi: true,
      summary: {
        content: buildFeishuSummary(`❓ 待回答：${question}`),
      },
    },
    header: {
      title: {
        tag: "plain_text",
        content: `❓ 需要你的确认（短码 ${interaction.shortCode}）`,
      },
      template: "blue",
    },
    body: {
      elements,
    },
  };
}

export function buildFeishuResolvedAskUserCardJson(
  interaction: PendingInteraction,
): Record<string, unknown> {
  const statusLabel =
    interaction.status === "answered"
      ? "✅ 已收到回答"
      : interaction.status === "timed_out"
        ? "⏰ 提问已超时"
        : "🛑 提问已取消";
  const template = interaction.status === "answered" ? "green" : "grey";
  const answerLine = interaction.answer ? `\n\n**回答**：${interaction.answer}` : "";

  return {
    schema: "2.0",
    config: {
      update_multi: true,
      summary: {
        content: buildFeishuSummary(`${statusLabel}：${interaction.question}`),
      },
    },
    header: {
      title: {
        tag: "plain_text",
        content: statusLabel,
      },
      template,
    },
    body: {
      elements: [
        {
          tag: "markdown",
          content: `**问题**：${interaction.question}${answerLine}`,
        },
      ],
    },
  };
}

export class FeishuCardKitCapabilityState {
  readonly #reProbeIntervalMs: number;
  #degradedAtMs: number | null = null;
  #lastDegradeReason: string | null = null;

  constructor(options?: { readonly reProbeIntervalMs?: number | undefined }) {
    this.#reProbeIntervalMs = Math.max(
      1_000,
      Math.floor(options?.reProbeIntervalMs ?? FEISHU_CARDKIT_REPROBE_INTERVAL_MS),
    );
  }

  shouldUseCardKit(nowMs: number): boolean {
    if (this.#degradedAtMs === null) return true;
    return nowMs - this.#degradedAtMs >= this.#reProbeIntervalMs;
  }

  markDegraded(reason: string, nowMs: number): void {
    this.#degradedAtMs = nowMs;
    this.#lastDegradeReason = reason.slice(0, 300);
  }

  markHealthy(): void {
    this.#degradedAtMs = null;
    this.#lastDegradeReason = null;
  }

  resetForConfigSave(): void {
    this.#degradedAtMs = null;
    this.#lastDegradeReason = null;
  }

  getSnapshot(): {
    readonly degradedAtMs: number | null;
    readonly lastDegradeReason: string | null;
  } {
    return {
      degradedAtMs: this.#degradedAtMs,
      lastDegradeReason: this.#lastDegradeReason,
    };
  }
}

function isRetryableCardKitError(error: unknown): boolean {
  if (error instanceof FeishuApiError) {
    return error.code === "rate_limited" || error.code === "network";
  }
  return false;
}

function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0 || signal?.aborted) return Promise.resolve();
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

export interface FeishuCardStreamerOptions {
  readonly feishu: FeishuPort;
  readonly chatId: string;
  readonly replyToMessageId?: string | undefined;
  readonly streamMode: ChannelStreamMode;
  readonly capabilityState: FeishuCardKitCapabilityState;
  readonly signal?: AbortSignal | undefined;
  readonly cardKitThrottleMs?: number | undefined;
  readonly fallbackThrottleMs?: number | undefined;
  readonly renewIntervalMs?: number | undefined;
  readonly streamingTtlMs?: number | undefined;
  readonly renewRetryDelayMs?: number | undefined;
  readonly maxRenewRetries?: number | undefined;
  readonly retryBackoffMs?: number | undefined;
  readonly maxStepRetries?: number | undefined;
  readonly canUpdate?: (() => boolean) | undefined;
  readonly now?: (() => number) | undefined;
}

export class FeishuCardStreamer {
  readonly #feishu: FeishuPort;
  readonly #chatId: string;
  readonly #replyToMessageId: string | undefined;
  readonly #streamMode: ChannelStreamMode;
  readonly #capabilityState: FeishuCardKitCapabilityState;
  readonly #signal: AbortSignal | undefined;
  readonly #cardKitThrottleMs: number;
  readonly #fallbackThrottleMs: number;
  readonly #renewIntervalMs: number;
  readonly #streamingTtlMs: number;
  readonly #renewRetryDelayMs: number;
  readonly #maxRenewRetries: number;
  readonly #retryBackoffMs: number;
  readonly #maxStepRetries: number;
  readonly #canUpdate: (() => boolean) | undefined;
  readonly #now: () => number;

  #mode: "cardkit" | "fallback";
  #cardId: string | null = null;
  #cardMessageId: string | null = null;
  #fallbackMessageId: string | null = null;
  #sequence = 0;
  #streamingStartedAtMs: number | null = null;
  #renewFailureCount = 0;

  #latestText = "";
  #latestToolLine = "";
  #lastRenderedContent = "";
  #lastSendAtMs = 0;
  #pendingFlush = false;
  #throttleTimer: ReturnType<typeof setTimeout> | null = null;
  #renewTimer: ReturnType<typeof setTimeout> | null = null;
  #stopped = false;
  #finalized = false;
  #queue: Promise<void> = Promise.resolve();

  constructor(options: FeishuCardStreamerOptions) {
    this.#feishu = options.feishu;
    this.#chatId = options.chatId;
    this.#replyToMessageId = options.replyToMessageId;
    this.#streamMode = options.streamMode;
    this.#capabilityState = options.capabilityState;
    this.#signal = options.signal;
    this.#cardKitThrottleMs = Math.max(
      0,
      Math.floor(options.cardKitThrottleMs ?? DEFAULT_CARDKIT_THROTTLE_MS),
    );
    this.#fallbackThrottleMs = Math.max(
      0,
      Math.floor(options.fallbackThrottleMs ?? DEFAULT_FALLBACK_PATCH_THROTTLE_MS),
    );
    this.#renewIntervalMs = Math.max(
      50,
      Math.floor(options.renewIntervalMs ?? FEISHU_STREAMING_RENEW_INTERVAL_MS),
    );
    this.#streamingTtlMs = Math.max(
      this.#renewIntervalMs + 50,
      Math.floor(options.streamingTtlMs ?? Math.ceil((this.#renewIntervalMs * 10) / 9)),
    );
    this.#renewRetryDelayMs = Math.max(
      20,
      Math.floor(
        options.renewRetryDelayMs ??
          Math.min(
            10_000,
            Math.max(50, Math.floor((this.#streamingTtlMs - this.#renewIntervalMs) / 4)),
          ),
      ),
    );
    this.#maxRenewRetries = Math.max(1, Math.floor(options.maxRenewRetries ?? 3));
    this.#retryBackoffMs = Math.max(
      0,
      Math.floor(options.retryBackoffMs ?? DEFAULT_RETRY_BACKOFF_MS),
    );
    this.#maxStepRetries = Math.max(
      0,
      Math.floor(options.maxStepRetries ?? DEFAULT_MAX_STEP_RETRIES),
    );
    this.#canUpdate = options.canUpdate;
    this.#now = options.now ?? (() => Date.now());
    this.#mode = this.#capabilityState.shouldUseCardKit(this.#now()) ? "cardkit" : "fallback";
  }

  get activeCardId(): string | null {
    return this.#cardId;
  }

  get activeMessageId(): string | null {
    return this.#cardMessageId ?? this.#fallbackMessageId;
  }

  get currentMode(): "cardkit" | "fallback" {
    return this.#mode;
  }

  get currentSequence(): number {
    return this.#sequence;
  }

  get hasPendingRenewTimer(): boolean {
    return this.#renewTimer !== null;
  }

  #isUpdateAllowed(): boolean {
    if (this.#stopped || this.#signal?.aborted) return false;
    return this.#canUpdate ? this.#canUpdate() : true;
  }

  onTool(label: string): void {
    if (this.#streamMode === "off" || this.#finalized || !this.#isUpdateAllowed()) {
      return;
    }
    const trimmed = label.trim();
    if (!trimmed) return;
    this.#latestToolLine = `🔧 ${trimmed}`;
    this.#scheduleFlush();
  }

  onText(accumulatedText: string): void {
    if (this.#streamMode === "off" || this.#finalized || !this.#isUpdateAllowed()) {
      return;
    }
    this.#latestText = accumulatedText;
    this.#scheduleFlush();
  }

  #composeProgressBody(): string {
    const parts: Array<string> = [];
    if (this.#latestToolLine) {
      parts.push(this.#latestToolLine);
    }
    if (this.#latestText.trim()) {
      parts.push(this.#latestText.trim());
    }
    return truncateFeishuCardText(parts.join("\n\n") || "⏳ 正在处理中…");
  }

  #clearTimers(): void {
    if (this.#throttleTimer !== null) {
      clearTimeout(this.#throttleTimer);
      this.#throttleTimer = null;
    }
    if (this.#renewTimer !== null) {
      clearTimeout(this.#renewTimer);
      this.#renewTimer = null;
    }
  }

  #armRenewTimer(delayMsOverride?: number): void {
    if (this.#renewTimer !== null) {
      clearTimeout(this.#renewTimer);
      this.#renewTimer = null;
    }
    if (
      this.#stopped ||
      this.#finalized ||
      this.#signal?.aborted ||
      this.#mode !== "cardkit" ||
      !this.#cardId
    ) {
      return;
    }
    const delayMs = Math.max(10, Math.floor(delayMsOverride ?? this.#renewIntervalMs));
    this.#renewTimer = setTimeout(() => {
      this.#renewTimer = null;
      if (
        this.#stopped ||
        this.#finalized ||
        this.#signal?.aborted ||
        this.#mode !== "cardkit" ||
        !this.#cardId
      ) {
        return;
      }
      void this.#enqueue(() => this.#ensureStreamingRenewedLocked(true));
    }, delayMs);
    this.#renewTimer.unref?.();
  }

  #enqueue(task: () => Promise<void>): Promise<void> {
    const next = this.#queue.then(task);
    this.#queue = next.catch(() => undefined);
    return next;
  }

  #scheduleFlush(): void {
    if (this.#stopped || this.#finalized || this.#signal?.aborted) return;
    this.#pendingFlush = true;
    const throttleMs =
      this.#mode === "cardkit" ? this.#cardKitThrottleMs : this.#fallbackThrottleMs;
    const elapsed = this.#lastSendAtMs === 0 ? throttleMs : this.#now() - this.#lastSendAtMs;
    if (elapsed >= throttleMs) {
      if (this.#throttleTimer !== null) {
        clearTimeout(this.#throttleTimer);
        this.#throttleTimer = null;
      }
      void this.#enqueue(() => this.#flushLocked());
      return;
    }
    if (this.#throttleTimer === null) {
      const delayMs = Math.max(0, throttleMs - elapsed);
      this.#throttleTimer = setTimeout(() => {
        this.#throttleTimer = null;
        if (this.#stopped || this.#finalized || this.#signal?.aborted) return;
        void this.#enqueue(() => this.#flushLocked());
      }, delayMs);
      this.#throttleTimer.unref?.();
    }
  }

  async #runCardKitStep(
    cardId: string,
    op: (sequence: number, uuid: string) => Promise<void>,
  ): Promise<void> {
    const sequence = this.#sequence + 1;
    this.#sequence = sequence;
    const uuid = `${cardId}:${sequence}:${NodeCrypto.randomBytes(4).toString("hex")}`;

    let lastError: unknown;
    for (let attempt = 0; attempt <= this.#maxStepRetries; attempt += 1) {
      if (!this.#isUpdateAllowed()) {
        throw new WagentBridgeError("aborted", "Feishu CardKit step aborted.");
      }
      try {
        await op(sequence, uuid);
        return;
      } catch (error) {
        lastError = error;
        if (
          !this.#isUpdateAllowed() ||
          (error instanceof WagentBridgeError && error.code === "aborted") ||
          isCardKitPermissionError(error) ||
          isCardKitStreamingExpiredError(error) ||
          !isRetryableCardKitError(error) ||
          attempt === this.#maxStepRetries
        ) {
          throw error;
        }
        await sleepAbortable(this.#retryBackoffMs * (attempt + 1), this.#signal);
        if (!this.#isUpdateAllowed()) {
          throw new WagentBridgeError("aborted", "Feishu CardKit step aborted.");
        }
      }
    }
    throw lastError;
  }

  async #sendCardEntityMessageLocked(cardId: string): Promise<string | null> {
    if (!this.#isUpdateAllowed()) {
      return null;
    }
    const content = JSON.stringify({
      type: "card",
      data: { card_id: cardId },
    });
    const res = this.#replyToMessageId
      ? await this.#feishu.replyMessage(
          {
            messageId: this.#replyToMessageId,
            msgType: "interactive",
            content,
          },
          this.#signal,
        )
      : await this.#feishu.sendMessage(
          {
            receiveIdType: "chat_id",
            receiveId: this.#chatId,
            msgType: "interactive",
            content,
          },
          this.#signal,
        );
    return res.messageId;
  }

  async #openCardKitSessionLocked(initialBody: string): Promise<void> {
    if (!this.#isUpdateAllowed()) return;
    const cardJson = buildFeishuStreamingCardJson({
      title: "Wagent",
      body: initialBody,
      summary: initialBody,
      streamingMode: true,
      template: "blue",
    });
    const created = await this.#feishu.createCard(cardJson, this.#signal);
    this.#capabilityState.markHealthy();
    if (!this.#isUpdateAllowed()) return;
    const messageId = await this.#sendCardEntityMessageLocked(created.cardId);
    if (!messageId) return;
    this.#cardId = created.cardId;
    this.#cardMessageId = messageId;
    this.#sequence = 0;
    this.#renewFailureCount = 0;
    this.#streamingStartedAtMs = this.#now();
    this.#lastRenderedContent = initialBody;
    this.#lastSendAtMs = this.#now();
    this.#armRenewTimer();
  }

  async #rotateContinuationCardLocked(latestBody: string): Promise<void> {
    if (!this.#isUpdateAllowed()) return;
    this.#cardId = null;
    this.#sequence = 0;
    this.#renewFailureCount = 0;
    this.#streamingStartedAtMs = null;
    const cardJson = buildFeishuStreamingCardJson({
      title: "Wagent（续）",
      body: latestBody,
      summary: latestBody,
      streamingMode: true,
      template: "blue",
    });
    const created = await this.#feishu.createCard(cardJson, this.#signal);
    if (!this.#isUpdateAllowed()) return;
    const messageId = await this.#sendCardEntityMessageLocked(created.cardId);
    if (!messageId) return;
    this.#cardId = created.cardId;
    this.#cardMessageId = messageId;
    this.#sequence = 0;
    this.#renewFailureCount = 0;
    this.#streamingStartedAtMs = this.#now();
    this.#lastRenderedContent = latestBody;
    this.#lastSendAtMs = this.#now();
    this.#armRenewTimer();
  }

  async #degradeToFallbackLocked(reason: string, body: string, finalCard = false): Promise<void> {
    this.#capabilityState.markDegraded(reason, this.#now());
    this.#mode = "fallback";
    this.#cardId = null;
    this.#streamingStartedAtMs = null;
    if (this.#renewTimer !== null) {
      clearTimeout(this.#renewTimer);
      this.#renewTimer = null;
    }
    if (!this.#isUpdateAllowed()) return;
    await this.#renderFallbackCardLocked(body, {
      title: finalCard ? "Wagent 回复" : "Wagent 正在处理…",
      template: finalCard ? "green" : "blue",
    });
  }

  async #renderFallbackCardLocked(
    body: string,
    meta: { readonly title: string; readonly template: "blue" | "green" | "red" | "grey" },
  ): Promise<boolean> {
    if (!this.#isUpdateAllowed()) return false;
    const truncated = truncateFeishuCardText(body || "（无输出）");
    const cardJson = buildFeishuStreamingCardJson({
      title: meta.title,
      body: truncated,
      summary: truncated,
      streamingMode: false,
      template: meta.template,
    });
    const serialized = JSON.stringify(cardJson);
    if (this.#fallbackMessageId) {
      await this.#feishu.patchMessage(
        {
          messageId: this.#fallbackMessageId,
          content: serialized,
        },
        this.#signal,
      );
    } else {
      const res = this.#replyToMessageId
        ? await this.#feishu.replyMessage(
            {
              messageId: this.#replyToMessageId,
              msgType: "interactive",
              content: serialized,
            },
            this.#signal,
          )
        : await this.#feishu.sendMessage(
            {
              receiveIdType: "chat_id",
              receiveId: this.#chatId,
              msgType: "interactive",
              content: serialized,
            },
            this.#signal,
          );
      this.#fallbackMessageId = res.messageId;
    }
    this.#lastRenderedContent = truncated;
    this.#lastSendAtMs = this.#now();
    return true;
  }

  async #ensureStreamingRenewedLocked(fromTimer = false): Promise<void> {
    if (
      this.#finalized ||
      !this.#isUpdateAllowed() ||
      this.#mode !== "cardkit" ||
      !this.#cardId ||
      this.#streamingStartedAtMs === null
    ) {
      return;
    }
    const nowMs = this.#now();
    if (!fromTimer && nowMs - this.#streamingStartedAtMs < this.#renewIntervalMs) {
      return;
    }
    const cardId = this.#cardId;
    const currentBody = this.#composeProgressBody();
    try {
      await this.#runCardKitStep(cardId, (sequence, uuid) =>
        this.#feishu.updateCardSettings(
          {
            cardId,
            settings: {
              config: {
                update_multi: true,
                streaming_mode: true,
                summary: { content: buildFeishuSummary(currentBody, "Wagent") },
              },
            },
            sequence,
            uuid,
          },
          this.#signal,
        ),
      );
      this.#renewFailureCount = 0;
      this.#streamingStartedAtMs = this.#now();
      this.#armRenewTimer();
    } catch (error) {
      if (
        this.#stopped ||
        this.#finalized ||
        this.#signal?.aborted ||
        (error instanceof WagentBridgeError && error.code === "aborted")
      ) {
        return;
      }
      if (isCardKitPermissionError(error)) {
        await this.#degradeToFallbackLocked(
          error instanceof Error ? error.message : String(error),
          currentBody,
        ).catch(() => undefined);
        return;
      }
      if (isCardKitStreamingExpiredError(error)) {
        await this.#rotateOrFallbackLocked(currentBody);
        return;
      }
      this.#renewFailureCount += 1;
      const remainingBeforeTtl = this.#streamingStartedAtMs + this.#streamingTtlMs - this.#now();
      if (
        this.#renewFailureCount >= this.#maxRenewRetries ||
        remainingBeforeTtl <= this.#renewRetryDelayMs
      ) {
        await this.#rotateOrFallbackLocked(currentBody);
        return;
      }
      const nextRetryDelay = Math.min(
        this.#renewRetryDelayMs,
        Math.max(20, Math.floor(remainingBeforeTtl / 2)),
      );
      this.#armRenewTimer(nextRetryDelay);
    }
  }

  async #rotateOrFallbackLocked(currentBody: string): Promise<void> {
    try {
      await this.#rotateContinuationCardLocked(currentBody);
    } catch (rotateError) {
      if (
        this.#stopped ||
        this.#finalized ||
        this.#signal?.aborted ||
        (rotateError instanceof WagentBridgeError && rotateError.code === "aborted")
      ) {
        return;
      }
      if (isCardKitPermissionError(rotateError)) {
        await this.#degradeToFallbackLocked(
          rotateError instanceof Error ? rotateError.message : String(rotateError),
          currentBody,
        ).catch(() => undefined);
        return;
      }
      // Transient continuation failure: switch this run to non-streaming IM card fallback so updates aren't stranded.
      this.#mode = "fallback";
      this.#cardId = null;
      this.#streamingStartedAtMs = null;
      if (this.#renewTimer !== null) {
        clearTimeout(this.#renewTimer);
        this.#renewTimer = null;
      }
      await this.#renderFallbackCardLocked(currentBody, {
        title: "Wagent 正在处理…",
        template: "blue",
      }).catch(() => undefined);
    }
  }

  async #flushLocked(): Promise<void> {
    if (!this.#pendingFlush || this.#finalized || !this.#isUpdateAllowed()) {
      return;
    }
    const throttleMs =
      this.#mode === "cardkit" ? this.#cardKitThrottleMs : this.#fallbackThrottleMs;
    if (this.#lastSendAtMs > 0) {
      const remaining = throttleMs - (this.#now() - this.#lastSendAtMs);
      if (remaining > 0) {
        if (this.#throttleTimer === null) {
          this.#throttleTimer = setTimeout(() => {
            this.#throttleTimer = null;
            if (this.#stopped || this.#finalized || this.#signal?.aborted) return;
            void this.#enqueue(() => this.#flushLocked());
          }, remaining);
          this.#throttleTimer.unref?.();
        }
        return;
      }
    }

    this.#pendingFlush = false;
    const body = this.#composeProgressBody();
    if (body === this.#lastRenderedContent && (this.#cardId || this.#fallbackMessageId)) {
      return;
    }

    if (this.#mode === "fallback") {
      try {
        await this.#renderFallbackCardLocked(body, {
          title: "Wagent 正在处理…",
          template: "blue",
        });
      } catch {
        // Best-effort progress rendering; final reply handles authoritative delivery.
      }
      return;
    }

    try {
      if (!this.#cardId) {
        await this.#openCardKitSessionLocked(body);
        return;
      }
      await this.#ensureStreamingRenewedLocked();
      if (this.#mode !== "cardkit" || !this.#cardId) {
        return;
      }
      if (body === this.#lastRenderedContent) {
        return;
      }
      const cardId = this.#cardId;
      await this.#runCardKitStep(cardId, (sequence, uuid) =>
        this.#feishu.streamCardElementContent(
          {
            cardId,
            elementId: FEISHU_STREAMING_ELEMENT_ID,
            content: body,
            sequence,
            uuid,
          },
          this.#signal,
        ),
      );
      this.#lastRenderedContent = body;
      this.#lastSendAtMs = this.#now();
    } catch (error) {
      if (isCardKitPermissionError(error)) {
        try {
          await this.#degradeToFallbackLocked(
            error instanceof Error ? error.message : String(error),
            body,
          );
        } catch {
          // Best-effort fallback progress render.
        }
        return;
      }
      if (isCardKitStreamingExpiredError(error)) {
        try {
          await this.#rotateContinuationCardLocked(body);
        } catch {
          // Best-effort continuation card rotation.
        }
      }
    }
  }

  /**
   * Flushes the final run output and closes CardKit streaming mode (`streaming_mode: false`)
   * on the exact same serial per-card sequence queue.
   */
  async finalize(
    finalText: string,
    options?: {
      readonly status?: "completed" | "failed" | "cancelled" | undefined;
    },
  ): Promise<{ readonly delivered: boolean; readonly messageId?: string | undefined }> {
    if (this.#finalized) {
      return {
        delivered: false,
        ...(this.activeMessageId ? { messageId: this.activeMessageId } : {}),
      };
    }
    this.#finalized = true;
    this.#pendingFlush = false;
    this.#clearTimers();

    if (this.#streamMode === "off" || !this.#isUpdateAllowed()) {
      await this.#queue;
      return { delivered: false };
    }

    const status = options?.status ?? "completed";
    const title =
      status === "failed"
        ? "Wagent 执行失败"
        : status === "cancelled"
          ? "Wagent 任务已中止"
          : "Wagent 回复";
    const template: "green" | "red" | "grey" =
      status === "failed" ? "red" : status === "cancelled" ? "grey" : "green";
    const body = truncateFeishuCardText(finalText.trim() || "（无输出）");
    let delivered = false;

    await this.#enqueue(async () => {
      if (!this.#isUpdateAllowed()) return;

      if (this.#mode === "cardkit" && this.#cardId) {
        const cardId = this.#cardId;
        try {
          if (body !== this.#lastRenderedContent) {
            await this.#runCardKitStep(cardId, (sequence, uuid) =>
              this.#feishu.streamCardElementContent(
                {
                  cardId,
                  elementId: FEISHU_STREAMING_ELEMENT_ID,
                  content: body,
                  sequence,
                  uuid,
                },
                this.#signal,
              ),
            );
            this.#lastRenderedContent = body;
          }
          await this.#runCardKitStep(cardId, (sequence, uuid) =>
            this.#feishu.updateCardSettings(
              {
                cardId,
                settings: {
                  config: {
                    update_multi: true,
                    streaming_mode: false,
                    summary: { content: buildFeishuSummary(body, title) },
                  },
                },
                sequence,
                uuid,
              },
              this.#signal,
            ),
          );
          delivered = true;
          return;
        } catch (error) {
          if (isCardKitPermissionError(error)) {
            this.#capabilityState.markDegraded(
              error instanceof Error ? error.message : String(error),
              this.#now(),
            );
            this.#mode = "fallback";
          } else if (isCardKitStreamingExpiredError(error)) {
            this.#mode = "fallback";
          } else {
            return;
          }
        }
      }

      if (!this.#isUpdateAllowed()) return;

      if (this.#fallbackMessageId) {
        try {
          delivered = await this.#renderFallbackCardLocked(body, { title, template });
          return;
        } catch {
          return;
        }
      }

      // No progress card was created yet (e.g. instant reply): send a single non-streaming card.
      try {
        delivered = await this.#renderFallbackCardLocked(body, { title, template });
      } catch {
        delivered = false;
      }
    });

    return {
      delivered,
      ...(this.activeMessageId ? { messageId: this.activeMessageId } : {}),
    };
  }

  async flush(): Promise<void> {
    await this.#queue;
  }

  async stop(): Promise<void> {
    this.#stopped = true;
    this.#pendingFlush = false;
    this.#clearTimers();
    await this.#queue;
  }
}
