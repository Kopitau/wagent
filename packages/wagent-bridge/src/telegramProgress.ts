// @effect-diagnostics nodeBuiltinImport:off globalTimers:off globalDate:off -- Pure non-Effect throttled Telegram progress renderer (takopi-inspired).
import * as NodeCrypto from "node:crypto";

import type { ChannelStreamMode } from "./channelsStore.ts";
import { TelegramApiError, type TelegramPort } from "./telegram.ts";

export const TELEGRAM_MAX_MESSAGE_CHARS = 4096;
export const DEFAULT_PROGRESS_THROTTLE_MS = 2_500;

export function truncateTelegramFrame(text: string, maxChars = TELEGRAM_MAX_MESSAGE_CHARS): string {
  if (text.length <= maxChars) return text;
  const suffix = "\n…[truncated]";
  const budget = Math.max(0, maxChars - suffix.length);
  return `${text.slice(0, budget)}${suffix}`;
}

export class TelegramProgressStreamer {
  readonly #tg: TelegramPort;
  readonly #chatId: number;
  readonly #statusMessageId: number;
  readonly #draftId: number;
  readonly #throttleMs: number;
  readonly #now: () => number;
  readonly #signal: AbortSignal | undefined;
  readonly #canUpdate: (() => boolean) | undefined;
  readonly #tools: Array<string> = [];
  #mode: ChannelStreamMode;
  #draftFallbackApplied = false;
  #previewText = "";
  #lastRendered = "";
  #lastEditAtMs = 0;
  #retryAfterUntilMs = 0;
  #pendingTimer: ReturnType<typeof setTimeout> | null = null;
  #inflightFlush: Promise<void> = Promise.resolve();
  #flushQueued = false;
  #dirty = false;
  #stopped = false;

  constructor(options: {
    readonly telegram: TelegramPort;
    readonly chatId: number;
    readonly statusMessageId: number;
    readonly mode: ChannelStreamMode;
    readonly draftId?: number | undefined;
    readonly throttleMs?: number | undefined;
    readonly now?: (() => number) | undefined;
    readonly signal?: AbortSignal | undefined;
    readonly canUpdate?: (() => boolean) | undefined;
  }) {
    this.#tg = options.telegram;
    this.#chatId = options.chatId;
    this.#statusMessageId = options.statusMessageId;
    this.#mode = options.mode;
    this.#draftId = options.draftId ?? NodeCrypto.randomInt(1, 2_000_000_000);
    this.#throttleMs = Math.max(20, Math.floor(options.throttleMs ?? DEFAULT_PROGRESS_THROTTLE_MS));
    this.#now = options.now ?? (() => Date.now());
    this.#signal = options.signal;
    this.#canUpdate = options.canUpdate;
  }

  get activeMode(): ChannelStreamMode {
    return this.#mode;
  }

  get draftFallbackApplied(): boolean {
    return this.#draftFallbackApplied;
  }

  pushTool(label: string): void {
    if (this.#stopped || this.#mode === "off") return;
    const trimmed = label.trim();
    if (!trimmed) return;
    this.#tools.push(trimmed);
    if (this.#tools.length > 6) {
      this.#tools.shift();
    }
    this.#dirty = true;
    this.#scheduleRender();
  }

  pushTextDelta(delta: string): void {
    if (this.#stopped || this.#mode === "off" || !delta) return;
    this.#previewText += delta;
    if (this.#previewText.length > TELEGRAM_MAX_MESSAGE_CHARS * 2) {
      this.#previewText = this.#previewText.slice(-TELEGRAM_MAX_MESSAGE_CHARS);
    }
    this.#dirty = true;
    this.#scheduleRender();
  }

  renderFrame(): string {
    const lines: Array<string> = ["⏳ 处理中…"];
    if (this.#tools.length > 0) {
      lines.push(this.#tools.map((tool) => `• ${tool}`).join("\n"));
    }
    const trimmedPreview = this.#previewText.trim();
    if (trimmedPreview.length > 0) {
      lines.push(trimmedPreview);
    }
    return truncateTelegramFrame(lines.join("\n\n"), TELEGRAM_MAX_MESSAGE_CHARS);
  }

  #earliestAllowedAtMs(): number {
    const throttleBound = this.#lastEditAtMs > 0 ? this.#lastEditAtMs + this.#throttleMs : 0;
    return Math.max(throttleBound, this.#retryAfterUntilMs);
  }

  #scheduleRender(): void {
    if (
      this.#stopped ||
      this.#signal?.aborted ||
      this.#pendingTimer !== null ||
      this.#flushQueued
    ) {
      return;
    }
    const nowMs = this.#now();
    const delayMs = Math.max(0, this.#earliestAllowedAtMs() - nowMs);
    if (delayMs === 0) {
      void this.flushNow();
      return;
    }
    this.#pendingTimer = setTimeout(() => {
      this.#pendingTimer = null;
      if (this.#stopped || this.#signal?.aborted) return;
      void this.flushNow();
    }, delayMs);
    this.#pendingTimer.unref?.();
  }

  flushNow(): Promise<void> {
    if (this.#stopped || this.#mode === "off" || this.#signal?.aborted) {
      return this.#inflightFlush;
    }
    // Coalesce concurrent or synchronous flush requests into at most one queued execution.
    if (this.#flushQueued) {
      return this.#inflightFlush;
    }
    this.#flushQueued = true;
    this.#inflightFlush = this.#inflightFlush.then(async () => {
      this.#flushQueued = false;
      if (this.#stopped || this.#mode === "off" || this.#signal?.aborted) return;
      if (this.#canUpdate && !this.#canUpdate()) return;

      // Re-check throttle & 429 backoff window right before actual transmission!
      const nowMs = this.#now();
      if (nowMs < this.#earliestAllowedAtMs()) {
        this.#scheduleRender();
        return;
      }

      const frame = this.renderFrame();
      this.#dirty = false;
      if (frame === this.#lastRendered) return;
      this.#lastEditAtMs = nowMs;

      try {
        if (this.#mode === "draft" && typeof this.#tg.sendMessageDraft === "function") {
          try {
            await this.#tg.sendMessageDraft(this.#chatId, this.#draftId, frame, this.#signal);
            this.#lastRendered = frame;
          } catch (error) {
            if (error instanceof TelegramApiError && error.code === "method_not_found") {
              // Bot API < 9.3: downgrade smoothly to throttled editMessageText.
              this.#mode = "edit";
              this.#draftFallbackApplied = true;
              await this.#tg.editMessageText(
                this.#chatId,
                this.#statusMessageId,
                frame,
                undefined,
                this.#signal,
              );
              this.#lastRendered = frame;
            } else {
              throw error;
            }
          }
        } else {
          await this.#tg.editMessageText(
            this.#chatId,
            this.#statusMessageId,
            frame,
            undefined,
            this.#signal,
          );
          this.#lastRendered = frame;
        }
      } catch (error) {
        if (error instanceof TelegramApiError && error.code === "rate_limited") {
          const waitSec = error.retryAfterSec ?? 5;
          this.#retryAfterUntilMs = this.#now() + waitSec * 1000;
          this.#dirty = true;
        }
        // Best-effort progress updates must never fail the underlying run.
      } finally {
        if (this.#dirty && !this.#stopped && !this.#signal?.aborted) {
          this.#scheduleRender();
        }
      }
    });
    return this.#inflightFlush;
  }

  async stop(): Promise<void> {
    this.#stopped = true;
    this.#dirty = false;
    if (this.#pendingTimer !== null) {
      clearTimeout(this.#pendingTimer);
      this.#pendingTimer = null;
    }
    await this.#inflightFlush.catch(() => undefined);
  }
}
