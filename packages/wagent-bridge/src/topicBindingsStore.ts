// @effect-diagnostics nodeBuiltinImport:off globalDate:off -- Pure non-Effect TopicBindingsStore persists IM topic-to-Bot/Project bindings with CAS revisions and atomicWriteJson.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { atomicWriteJson, FileWriteQueue } from "./atomicFs.ts";
import { WagentBridgeError } from "./errors.ts";
import { validateSafeEntityId } from "./secretKeys.ts";

export const MAX_TOPIC_BINDINGS = 128;
const RESERVED_BOT_PROJECT_PREFIXES = ["project:wagent-bot:", "wagent-bot:"];

export interface StoredTopicBinding {
  readonly id: string;
  readonly channelId: string;
  readonly chatId: string;
  readonly threadId?: string | undefined;
  readonly botId: string;
  readonly projectId?: string | undefined;
  readonly label?: string | undefined;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface TopicBindingsSnapshot {
  readonly version: 1;
  readonly revision: number;
  readonly bindings: ReadonlyArray<StoredTopicBinding>;
}

export interface UpsertTopicBindingInput {
  readonly channelId: string;
  readonly chatId: string;
  readonly threadId?: string | null | undefined;
  readonly botId: string;
  readonly projectId?: string | null | undefined;
  readonly label?: string | null | undefined;
}

function normalizeSegment(raw: string, label: string, maxLength = 128): string {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > maxLength || /[\r\n\u0000-\u001F]/u.test(trimmed)) {
    throw new WagentBridgeError("validation", `${label} must be 1..${maxLength} safe characters.`);
  }
  return trimmed;
}

function normalizeOptionalProjectId(raw: string | null | undefined): string | undefined {
  if (raw === undefined || raw === null) return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  if (trimmed.length > 128 || /[\s\r\n\u0000-\u001F]/u.test(trimmed)) {
    throw new WagentBridgeError("validation", `Invalid project ID '${trimmed}' in topic binding.`);
  }
  if (RESERVED_BOT_PROJECT_PREFIXES.some((prefix) => trimmed.startsWith(prefix))) {
    throw new WagentBridgeError(
      "validation",
      `Managed Wagent Bot project '${trimmed}' cannot be bound to an IM topic.`,
    );
  }
  return trimmed;
}

export function buildTopicBindingId(
  channelId: string,
  chatId: string,
  threadId?: string | undefined,
): string {
  const safeChannel = validateSafeEntityId(channelId, "Channel ID");
  const safeChat = encodeURIComponent(normalizeSegment(chatId, "Chat ID"));
  const safeThread =
    threadId !== undefined && threadId.trim().length > 0
      ? encodeURIComponent(normalizeSegment(threadId, "Thread ID"))
      : "*";
  return `${safeChannel}:${safeChat}:${safeThread}`;
}

function cloneBinding(binding: StoredTopicBinding): StoredTopicBinding {
  return { ...binding };
}

function normalizeStoredBinding(raw: unknown): StoredTopicBinding | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  if (
    typeof obj.channelId !== "string" ||
    typeof obj.chatId !== "string" ||
    typeof obj.botId !== "string"
  ) {
    return null;
  }
  try {
    const channelId = validateSafeEntityId(obj.channelId, "Channel ID");
    const chatId = normalizeSegment(obj.chatId, "Chat ID");
    const threadId =
      typeof obj.threadId === "string" && obj.threadId.trim().length > 0
        ? normalizeSegment(obj.threadId, "Thread ID")
        : undefined;
    const botId = validateSafeEntityId(obj.botId, "Bot ID");
    const projectId =
      typeof obj.projectId === "string" ? normalizeOptionalProjectId(obj.projectId) : undefined;
    const label =
      typeof obj.label === "string" && obj.label.trim().length > 0
        ? obj.label.trim().slice(0, 120)
        : undefined;
    const id = buildTopicBindingId(channelId, chatId, threadId);
    const nowIso = new Date().toISOString();
    return {
      id,
      channelId,
      chatId,
      ...(threadId !== undefined ? { threadId } : {}),
      botId,
      ...(projectId !== undefined ? { projectId } : {}),
      ...(label !== undefined ? { label } : {}),
      createdAt: typeof obj.createdAt === "string" && obj.createdAt.trim() ? obj.createdAt : nowIso,
      updatedAt: typeof obj.updatedAt === "string" && obj.updatedAt.trim() ? obj.updatedAt : nowIso,
    };
  } catch {
    return null;
  }
}

export class TopicBindingsStore {
  readonly #filePath: string;
  readonly #writeQueue: FileWriteQueue;
  #snapshot: TopicBindingsSnapshot;

  constructor(options: {
    readonly stateDir: string;
    readonly writeQueue?: FileWriteQueue | undefined;
  }) {
    this.#filePath = NodePath.join(options.stateDir, "topic-bindings.json");
    this.#writeQueue = options.writeQueue ?? new FileWriteQueue();
    this.#snapshot = this.#loadInitial();
  }

  get filePath(): string {
    return this.#filePath;
  }

  getSnapshot(): TopicBindingsSnapshot {
    return {
      version: 1,
      revision: this.#snapshot.revision,
      bindings: this.#snapshot.bindings.map(cloneBinding),
    };
  }

  list(filter?: { readonly botId?: string | undefined; readonly channelId?: string | undefined }): {
    readonly revision: number;
    readonly bindings: ReadonlyArray<StoredTopicBinding>;
  } {
    const botId = filter?.botId ? validateSafeEntityId(filter.botId, "Bot ID") : undefined;
    const channelId = filter?.channelId
      ? validateSafeEntityId(filter.channelId, "Channel ID")
      : undefined;
    return {
      revision: this.#snapshot.revision,
      bindings: this.#snapshot.bindings
        .filter(
          (entry) =>
            (botId === undefined || entry.botId === botId) &&
            (channelId === undefined || entry.channelId === channelId),
        )
        .map(cloneBinding),
    };
  }

  /**
   * Resolves the most specific binding for an IM target:
   * 1. Exact `(channelId, chatId, threadId)` topic binding (when `threadId` is non-empty).
   * 2. Chat-wide `(channelId, chatId, undefined)` binding fallback.
   */
  resolve(input: {
    readonly channelId: string;
    readonly chatId: string;
    readonly threadId?: string | undefined;
  }): StoredTopicBinding | null {
    const channelId = input.channelId.trim();
    const chatId = input.chatId.trim();
    const threadId = input.threadId?.trim() || undefined;
    if (!channelId || !chatId) return null;

    if (threadId !== undefined) {
      const exact = this.#snapshot.bindings.find(
        (b) => b.channelId === channelId && b.chatId === chatId && b.threadId === threadId,
      );
      if (exact) return cloneBinding(exact);
    }
    const chatWide = this.#snapshot.bindings.find(
      (b) => b.channelId === channelId && b.chatId === chatId && b.threadId === undefined,
    );
    return chatWide ? cloneBinding(chatWide) : null;
  }

  async upsert(input: {
    readonly expectedRevision?: number | undefined;
    readonly binding: UpsertTopicBindingInput;
  }): Promise<{ readonly revision: number; readonly binding: StoredTopicBinding }> {
    return await this.#writeQueue.enqueue(this.#filePath, async () => {
      if (input.expectedRevision !== undefined) {
        this.#assertExpectedRevision(input.expectedRevision);
      }
      const channelId = validateSafeEntityId(input.binding.channelId, "Channel ID");
      const chatId = normalizeSegment(input.binding.chatId, "Chat ID");
      const threadId =
        input.binding.threadId !== undefined &&
        input.binding.threadId !== null &&
        input.binding.threadId.trim().length > 0
          ? normalizeSegment(input.binding.threadId, "Thread ID")
          : undefined;
      const botId = validateSafeEntityId(input.binding.botId, "Bot ID");
      const projectId = normalizeOptionalProjectId(input.binding.projectId);
      const label =
        input.binding.label !== undefined &&
        input.binding.label !== null &&
        input.binding.label.trim().length > 0
          ? input.binding.label.trim().slice(0, 120)
          : undefined;
      const id = buildTopicBindingId(channelId, chatId, threadId);

      const existing = this.#snapshot.bindings.find((b) => b.id === id);
      if (!existing && this.#snapshot.bindings.length >= MAX_TOPIC_BINDINGS) {
        throw new WagentBridgeError(
          "validation",
          `Maximum number of IM topic bindings (${MAX_TOPIC_BINDINGS}) reached.`,
        );
      }

      const nowIso = new Date().toISOString();
      const nextBinding: StoredTopicBinding = {
        id,
        channelId,
        chatId,
        ...(threadId !== undefined ? { threadId } : {}),
        botId,
        ...(projectId !== undefined ? { projectId } : {}),
        ...(label !== undefined ? { label } : {}),
        createdAt: existing?.createdAt ?? nowIso,
        updatedAt: nowIso,
      };
      const nextBindings = existing
        ? this.#snapshot.bindings.map((b) => (b.id === id ? nextBinding : b))
        : [...this.#snapshot.bindings, nextBinding];
      const nextSnapshot: TopicBindingsSnapshot = {
        version: 1,
        revision: this.#snapshot.revision + 1,
        bindings: nextBindings,
      };
      await atomicWriteJson(this.#filePath, nextSnapshot, { mode: 0o600 });
      this.#snapshot = nextSnapshot;
      return {
        revision: nextSnapshot.revision,
        binding: cloneBinding(nextBinding),
      };
    });
  }

  async delete(input: {
    readonly expectedRevision?: number | undefined;
    readonly bindingId: string;
  }): Promise<{ readonly revision: number; readonly deleted: boolean }> {
    return await this.#writeQueue.enqueue(this.#filePath, async () => {
      if (input.expectedRevision !== undefined) {
        this.#assertExpectedRevision(input.expectedRevision);
      }
      const id = input.bindingId.trim();
      const exists = this.#snapshot.bindings.some((b) => b.id === id);
      if (!exists) {
        return { revision: this.#snapshot.revision, deleted: false };
      }
      const nextSnapshot: TopicBindingsSnapshot = {
        version: 1,
        revision: this.#snapshot.revision + 1,
        bindings: this.#snapshot.bindings.filter((b) => b.id !== id),
      };
      await atomicWriteJson(this.#filePath, nextSnapshot, { mode: 0o600 });
      this.#snapshot = nextSnapshot;
      return { revision: nextSnapshot.revision, deleted: true };
    });
  }

  async deleteForBot(botId: string): Promise<number> {
    const validBotId = validateSafeEntityId(botId, "Bot ID");
    return await this.#writeQueue.enqueue(this.#filePath, async () => {
      const remaining = this.#snapshot.bindings.filter((b) => b.botId !== validBotId);
      const removed = this.#snapshot.bindings.length - remaining.length;
      if (removed === 0) return 0;
      const nextSnapshot: TopicBindingsSnapshot = {
        version: 1,
        revision: this.#snapshot.revision + 1,
        bindings: remaining,
      };
      await atomicWriteJson(this.#filePath, nextSnapshot, { mode: 0o600 });
      this.#snapshot = nextSnapshot;
      return removed;
    });
  }

  async deleteForChannel(channelId: string): Promise<number> {
    const validChannelId = validateSafeEntityId(channelId, "Channel ID");
    return await this.#writeQueue.enqueue(this.#filePath, async () => {
      const remaining = this.#snapshot.bindings.filter((b) => b.channelId !== validChannelId);
      const removed = this.#snapshot.bindings.length - remaining.length;
      if (removed === 0) return 0;
      const nextSnapshot: TopicBindingsSnapshot = {
        version: 1,
        revision: this.#snapshot.revision + 1,
        bindings: remaining,
      };
      await atomicWriteJson(this.#filePath, nextSnapshot, { mode: 0o600 });
      this.#snapshot = nextSnapshot;
      return removed;
    });
  }

  #assertExpectedRevision(expectedRevision: number): void {
    if (!Number.isInteger(expectedRevision) || expectedRevision !== this.#snapshot.revision) {
      throw new WagentBridgeError(
        "validation",
        `Topic bindings revision conflict (expected ${expectedRevision}, current ${this.#snapshot.revision}). Refresh and retry.`,
      );
    }
  }

  #loadInitial(): TopicBindingsSnapshot {
    try {
      const rawText = NodeFS.readFileSync(this.#filePath, "utf8");
      const parsed = JSON.parse(rawText) as {
        revision?: unknown;
        bindings?: unknown;
      };
      const revision =
        typeof parsed.revision === "number" &&
        Number.isInteger(parsed.revision) &&
        parsed.revision >= 0
          ? parsed.revision
          : 0;
      const bindings: Array<StoredTopicBinding> = [];
      const seen = new Set<string>();
      if (Array.isArray(parsed.bindings)) {
        for (const entry of parsed.bindings) {
          const normalized = normalizeStoredBinding(entry);
          if (normalized && !seen.has(normalized.id)) {
            seen.add(normalized.id);
            bindings.push(normalized);
          }
        }
      }
      return { version: 1, revision, bindings };
    } catch {
      return { version: 1, revision: 0, bindings: [] };
    }
  }
}
