// @effect-diagnostics nodeBuiltinImport:off globalDate:off globalTimers:off -- Pure non-Effect InteractionHub manages ask_user prompts with strict (interactionId, channelId, chatId, questionMessageId, userId) binding.
import * as NodeCrypto from "node:crypto";

import { WagentBridgeError } from "./errors.ts";
import type { ChannelKind } from "./messageBus.ts";

const SHORT_CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const SHORT_CODE_LENGTH = 4;
const DEFAULT_INTERACTION_TIMEOUT_MS = 5 * 60 * 1000;
const MAX_QUESTION_CHARS = 1_000;
const MAX_OPTIONS = 6;
const MAX_OPTION_LABEL_CHARS = 64;
const MAX_ANSWER_CHARS = 4_000;

export type InteractionStatus = "pending" | "answered" | "timed_out" | "cancelled";
export type InteractionAnswerSource = "ui" | "telegram" | "feishu" | "timeout" | "cancelled";

export interface PendingInteractionOption {
  readonly id: string;
  readonly label: string;
}

export interface InteractionChannelTarget {
  readonly channelId: string;
  readonly kind: ChannelKind;
  readonly chatId: string;
  readonly threadId?: string | undefined;
  readonly replyToMessageId?: string | undefined;
  readonly expectedUserId: string;
}

export interface InteractionChannelBinding extends InteractionChannelTarget {
  readonly questionMessageId: string;
}

export interface PendingInteraction {
  readonly id: string;
  readonly shortCode: string;
  readonly botId: string;
  readonly sessionKey: string;
  readonly runId: string;
  readonly question: string;
  readonly options: ReadonlyArray<PendingInteractionOption>;
  readonly channelTarget?: InteractionChannelTarget | undefined;
  readonly channelBinding?: InteractionChannelBinding | undefined;
  readonly createdAt: string;
  readonly expiresAt: string;
  readonly status: InteractionStatus;
  readonly answer?: string | undefined;
  readonly optionId?: string | undefined;
  readonly answeredBy?: InteractionAnswerSource | undefined;
  readonly answeredAt?: string | undefined;
}

export interface InteractionAnswerOutcome {
  readonly status: InteractionStatus;
  readonly answer: string | null;
  readonly optionId?: string | undefined;
  readonly answeredBy: InteractionAnswerSource;
}

export type InteractionHubEvent =
  | { readonly type: "interaction_requested"; readonly interaction: PendingInteraction }
  | { readonly type: "interaction_bound"; readonly interaction: PendingInteraction }
  | { readonly type: "interaction_resolved"; readonly interaction: PendingInteraction };

interface InternalInteractionEntry {
  record: PendingInteraction;
  readonly resolve: (outcome: InteractionAnswerOutcome) => void;
  readonly timer: ReturnType<typeof setTimeout>;
  readonly cleanupSignal?: (() => void) | undefined;
}

function generateShortCode(activeCodes: ReadonlySet<string>): string {
  for (let attempt = 0; attempt < 64; attempt += 1) {
    const bytes = NodeCrypto.randomBytes(SHORT_CODE_LENGTH);
    let code = "";
    for (let i = 0; i < SHORT_CODE_LENGTH; i += 1) {
      code += SHORT_CODE_ALPHABET[bytes[i]! % SHORT_CODE_ALPHABET.length]!;
    }
    if (!activeCodes.has(code)) {
      return code;
    }
  }
  return NodeCrypto.randomBytes(2).toString("hex").toUpperCase();
}

function cloneInteraction(record: PendingInteraction): PendingInteraction {
  return {
    ...record,
    options: record.options.map((o) => ({ ...o })),
    ...(record.channelTarget ? { channelTarget: { ...record.channelTarget } } : {}),
    ...(record.channelBinding ? { channelBinding: { ...record.channelBinding } } : {}),
  };
}

function normalizeOptions(
  rawOptions?: ReadonlyArray<string> | undefined,
): ReadonlyArray<PendingInteractionOption> {
  if (!rawOptions || rawOptions.length === 0) return [];
  if (rawOptions.length > MAX_OPTIONS) {
    throw new WagentBridgeError(
      "validation",
      `ask_user supports at most ${MAX_OPTIONS} options (got ${rawOptions.length}).`,
    );
  }
  const out: Array<PendingInteractionOption> = [];
  for (let i = 0; i < rawOptions.length; i += 1) {
    const label = rawOptions[i]?.trim() ?? "";
    if (!label || label.length > MAX_OPTION_LABEL_CHARS) {
      throw new WagentBridgeError(
        "validation",
        `ask_user option #${i + 1} must be 1..${MAX_OPTION_LABEL_CHARS} characters.`,
      );
    }
    out.push({ id: `opt_${i}`, label });
  }
  return out;
}

function threadMatches(
  expectedThreadId: string | undefined,
  actualThreadId: string | undefined,
): boolean {
  const normExpected = expectedThreadId?.trim() || "";
  const normActual = actualThreadId?.trim() || "";
  return normExpected === normActual;
}

export class InteractionHub {
  readonly #pending = new Map<string, InternalInteractionEntry>();
  readonly #listeners = new Set<(event: InteractionHubEvent) => void>();

  subscribe(listener: (event: InteractionHubEvent) => void): () => void {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  }

  listPending(filter?: {
    readonly botId?: string | undefined;
    readonly sessionKey?: string | undefined;
    readonly channelId?: string | undefined;
  }): ReadonlyArray<PendingInteraction> {
    const out: Array<PendingInteraction> = [];
    for (const entry of this.#pending.values()) {
      if (filter?.botId && entry.record.botId !== filter.botId) continue;
      if (filter?.sessionKey && entry.record.sessionKey !== filter.sessionKey) continue;
      if (
        filter?.channelId &&
        entry.record.channelTarget?.channelId !== filter.channelId &&
        entry.record.channelBinding?.channelId !== filter.channelId
      ) {
        continue;
      }
      out.push(cloneInteraction(entry.record));
    }
    return out;
  }

  get(interactionId: string): PendingInteraction | null {
    const entry = this.#pending.get(interactionId);
    return entry ? cloneInteraction(entry.record) : null;
  }

  /**
   * Finds an active pending ask_user interaction awaiting a specific user in an IM chat/thread.
   * Used by IM adapters so plain unquoted text is NOT enqueued into the run queue while waiting.
   */
  findPendingForChatUser(input: {
    readonly channelId: string;
    readonly chatId: string;
    readonly threadId?: string | undefined;
    readonly userId: string;
  }): PendingInteraction | null {
    for (const entry of this.#pending.values()) {
      const target = entry.record.channelBinding ?? entry.record.channelTarget;
      if (!target) continue;
      if (
        target.channelId === input.channelId &&
        target.chatId === input.chatId &&
        target.expectedUserId === input.userId &&
        threadMatches(target.threadId, input.threadId)
      ) {
        return cloneInteraction(entry.record);
      }
    }
    return null;
  }

  request(input: {
    readonly botId: string;
    readonly sessionKey: string;
    readonly runId: string;
    readonly question: string;
    readonly options?: ReadonlyArray<string> | undefined;
    readonly channelTarget?: InteractionChannelTarget | undefined;
    readonly timeoutMs?: number | undefined;
    readonly signal?: AbortSignal | undefined;
  }): {
    readonly interaction: PendingInteraction;
    readonly promise: Promise<InteractionAnswerOutcome>;
  } {
    const question = input.question.trim();
    if (!question || question.length > MAX_QUESTION_CHARS) {
      throw new WagentBridgeError(
        "validation",
        `ask_user question must be 1..${MAX_QUESTION_CHARS} characters.`,
      );
    }
    const options = normalizeOptions(input.options);
    if (input.signal?.aborted) {
      throw new WagentBridgeError("aborted", "ask_user aborted before creation.");
    }

    const activeCodes = new Set<string>();
    for (const entry of this.#pending.values()) {
      activeCodes.add(entry.record.shortCode);
    }

    const id = NodeCrypto.randomUUID();
    const shortCode = generateShortCode(activeCodes);
    const now = Date.now();
    const timeoutMs = Math.max(50, Math.floor(input.timeoutMs ?? DEFAULT_INTERACTION_TIMEOUT_MS));
    const record: PendingInteraction = {
      id,
      shortCode,
      botId: input.botId,
      sessionKey: input.sessionKey,
      runId: input.runId,
      question,
      options,
      ...(input.channelTarget ? { channelTarget: { ...input.channelTarget } } : {}),
      createdAt: new Date(now).toISOString(),
      expiresAt: new Date(now + timeoutMs).toISOString(),
      status: "pending",
    };

    let resolveFn!: (outcome: InteractionAnswerOutcome) => void;
    const promise = new Promise<InteractionAnswerOutcome>((resolve) => {
      resolveFn = resolve;
    });

    const timer = setTimeout(() => {
      this.#finish(id, "timed_out", null, undefined, "timeout");
    }, timeoutMs);
    timer.unref?.();

    let cleanupSignal: (() => void) | undefined;
    if (input.signal) {
      const onAbort = () => {
        this.#finish(id, "cancelled", null, undefined, "cancelled");
      };
      input.signal.addEventListener("abort", onAbort, { once: true });
      cleanupSignal = () => {
        input.signal?.removeEventListener("abort", onAbort);
      };
    }

    this.#pending.set(id, {
      record,
      resolve: resolveFn,
      timer,
      cleanupSignal,
    });
    const snapshot = cloneInteraction(record);
    this.#emit({ type: "interaction_requested", interaction: snapshot });
    return { interaction: snapshot, promise };
  }

  /**
   * Binds the delivered IM question message ID to the pending interaction so button callbacks,
   * quote-replies, and `/answer <code4>` enforce exact (interactionId, channelId, chatId, questionMessageId, userId).
   */
  bindChannelMessage(
    interactionId: string,
    binding: InteractionChannelBinding,
  ): PendingInteraction | null {
    const entry = this.#pending.get(interactionId);
    if (!entry || entry.record.status !== "pending") return null;
    const questionMessageId = binding.questionMessageId.trim();
    if (!questionMessageId) return null;
    entry.record = {
      ...entry.record,
      channelBinding: {
        channelId: binding.channelId,
        kind: binding.kind,
        chatId: binding.chatId,
        ...(binding.threadId ? { threadId: binding.threadId } : {}),
        ...(binding.replyToMessageId ? { replyToMessageId: binding.replyToMessageId } : {}),
        questionMessageId,
        expectedUserId: binding.expectedUserId,
      },
    };
    const snapshot = cloneInteraction(entry.record);
    this.#emit({ type: "interaction_bound", interaction: snapshot });
    return snapshot;
  }

  resolveFromUi(input: {
    readonly interactionId: string;
    readonly answer: string;
    readonly optionId?: string | undefined;
  }): PendingInteraction {
    const entry = this.#pending.get(input.interactionId);
    if (!entry) {
      throw new WagentBridgeError(
        "validation",
        `Interaction '${input.interactionId}' was not found or is no longer pending.`,
      );
    }
    const answer = input.answer.trim();
    if (!answer || answer.length > MAX_ANSWER_CHARS) {
      throw new WagentBridgeError(
        "validation",
        `Interaction answer must be 1..${MAX_ANSWER_CHARS} characters.`,
      );
    }
    const resolved = this.#finish(entry.record.id, "answered", answer, input.optionId, "ui");
    if (!resolved) {
      throw new WagentBridgeError(
        "validation",
        `Interaction '${input.interactionId}' is no longer pending.`,
      );
    }
    return resolved;
  }

  resolveFromImButton(input: {
    readonly interactionId: string;
    readonly channelId: string;
    readonly kind: ChannelKind;
    readonly chatId: string;
    readonly messageId: string;
    readonly userId: string;
    readonly optionIndex: number;
  }):
    | {
        readonly ok: true;
        readonly interaction: PendingInteraction;
        readonly selectedLabel: string;
      }
    | { readonly ok: false; readonly reason: string } {
    const entry = this.#pending.get(input.interactionId);
    if (!entry) {
      return { ok: false, reason: "该提问已处理或已过期。" };
    }
    const binding = entry.record.channelBinding;
    if (
      !binding ||
      binding.kind !== input.kind ||
      binding.channelId !== input.channelId ||
      binding.chatId !== input.chatId ||
      binding.questionMessageId !== input.messageId
    ) {
      return { ok: false, reason: "提问消息上下文不匹配，已拒绝提交。" };
    }
    if (binding.expectedUserId !== input.userId) {
      return { ok: false, reason: "只有该提问的目标用户可以回答此问题。" };
    }
    const option = entry.record.options[input.optionIndex];
    if (!option) {
      return { ok: false, reason: "无效的选项编号。" };
    }
    const resolved = this.#finish(entry.record.id, "answered", option.label, option.id, input.kind);
    if (!resolved) {
      return { ok: false, reason: "该提问已被其他端处理。" };
    }
    return { ok: true, interaction: resolved, selectedLabel: option.label };
  }

  resolveFromImQuoteReply(input: {
    readonly channelId: string;
    readonly kind: ChannelKind;
    readonly chatId: string;
    readonly threadId?: string | undefined;
    readonly replyToMessageId: string;
    readonly userId: string;
    readonly text: string;
  }):
    | { readonly matched: false }
    | { readonly matched: true; readonly ok: false; readonly reason: string }
    | { readonly matched: true; readonly ok: true; readonly interaction: PendingInteraction } {
    const replyTo = input.replyToMessageId.trim();
    if (!replyTo) return { matched: false };

    let matchedEntry: InternalInteractionEntry | null = null;
    for (const entry of this.#pending.values()) {
      const binding = entry.record.channelBinding;
      if (
        binding &&
        binding.kind === input.kind &&
        binding.channelId === input.channelId &&
        binding.chatId === input.chatId &&
        binding.questionMessageId === replyTo &&
        threadMatches(binding.threadId, input.threadId)
      ) {
        matchedEntry = entry;
        break;
      }
    }
    if (!matchedEntry) {
      return { matched: false };
    }
    if (matchedEntry.record.channelBinding?.expectedUserId !== input.userId) {
      return {
        matched: true,
        ok: false,
        reason: "只有该提问的目标用户可以引用回复此问题。",
      };
    }
    const answer = input.text.trim();
    if (!answer || answer.length > MAX_ANSWER_CHARS) {
      return {
        matched: true,
        ok: false,
        reason: `回答内容不能为空且不能超过 ${MAX_ANSWER_CHARS} 字。`,
      };
    }
    const resolved = this.#finish(
      matchedEntry.record.id,
      "answered",
      answer,
      undefined,
      input.kind,
    );
    if (!resolved) {
      return { matched: true, ok: false, reason: "该提问已处理或已过期。" };
    }
    return { matched: true, ok: true, interaction: resolved };
  }

  resolveFromImAnswerCommand(input: {
    readonly shortCode: string;
    readonly channelId: string;
    readonly kind: ChannelKind;
    readonly chatId: string;
    readonly threadId?: string | undefined;
    readonly userId: string;
    readonly text: string;
  }):
    | { readonly ok: true; readonly interaction: PendingInteraction }
    | { readonly ok: false; readonly reason: string } {
    const code = input.shortCode.trim().toUpperCase();
    if (!/^[A-Z0-9]{4}$/u.test(code)) {
      return { ok: false, reason: "短码格式不正确，请使用 /answer <4位短码> <回答内容>。" };
    }
    const answer = input.text.trim();
    if (!answer || answer.length > MAX_ANSWER_CHARS) {
      return { ok: false, reason: `回答内容不能为空且不能超过 ${MAX_ANSWER_CHARS} 字。` };
    }

    let matchedEntry: InternalInteractionEntry | null = null;
    for (const entry of this.#pending.values()) {
      if (entry.record.shortCode.toUpperCase() === code) {
        matchedEntry = entry;
        break;
      }
    }
    if (!matchedEntry) {
      return { ok: false, reason: `未找到待回答短码 ${code}（可能已过期或已处理）。` };
    }

    const binding = matchedEntry.record.channelBinding;
    if (
      !binding ||
      binding.kind !== input.kind ||
      binding.channelId !== input.channelId ||
      binding.chatId !== input.chatId ||
      !threadMatches(binding.threadId, input.threadId)
    ) {
      return { ok: false, reason: "该短码不属于当前会话，已拒绝提交。" };
    }
    if (binding.expectedUserId !== input.userId) {
      return { ok: false, reason: "只有该提问的目标用户可以使用此短码回答。" };
    }

    const resolved = this.#finish(
      matchedEntry.record.id,
      "answered",
      answer,
      undefined,
      input.kind,
    );
    if (!resolved) {
      return { ok: false, reason: "该提问已被处理。" };
    }
    return { ok: true, interaction: resolved };
  }

  cancelForRun(runId: string): void {
    this.cancelMatching((interaction) => interaction.runId === runId);
  }

  cancelMatching(predicate: (interaction: PendingInteraction) => boolean): number {
    const ids: Array<string> = [];
    for (const [id, entry] of this.#pending.entries()) {
      if (predicate(cloneInteraction(entry.record))) {
        ids.push(id);
      }
    }
    for (const id of ids) {
      this.#finish(id, "cancelled", null, undefined, "cancelled");
    }
    return ids.length;
  }

  cancelAll(): void {
    for (const id of Array.from(this.#pending.keys())) {
      this.#finish(id, "cancelled", null, undefined, "cancelled");
    }
  }

  #finish(
    interactionId: string,
    status: Exclude<InteractionStatus, "pending">,
    answer: string | null,
    optionId: string | undefined,
    source: InteractionAnswerSource,
  ): PendingInteraction | null {
    const entry = this.#pending.get(interactionId);
    if (!entry) return null;
    this.#pending.delete(interactionId);
    clearTimeout(entry.timer);
    entry.cleanupSignal?.();

    const updated: PendingInteraction = {
      ...entry.record,
      status,
      ...(answer !== null ? { answer } : {}),
      ...(optionId !== undefined ? { optionId } : {}),
      answeredBy: source,
      answeredAt: new Date().toISOString(),
    };
    entry.record = updated;
    const snapshot = cloneInteraction(updated);
    this.#emit({ type: "interaction_resolved", interaction: snapshot });
    entry.resolve({
      status,
      answer,
      ...(optionId !== undefined ? { optionId } : {}),
      answeredBy: source,
    });
    return snapshot;
  }

  #emit(event: InteractionHubEvent): void {
    for (const listener of this.#listeners) {
      try {
        listener(event);
      } catch {
        // Listener errors must never disrupt interaction resolution.
      }
    }
  }
}
