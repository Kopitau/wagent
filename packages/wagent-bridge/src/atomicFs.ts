// @effect-diagnostics nodeBuiltinImport:off globalTimers:off -- Pure non-Effect atomic file & JSONL persistence with per-file serialized write queues.
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import { WagentBridgeError } from "./errors.ts";

export const DEFAULT_MAX_JSONL_LINE_BYTES = 1024 * 1024;
export const DEFAULT_MAX_JSONL_FILE_BYTES = 16 * 1024 * 1024;
const WINDOWS_RENAME_RETRY_DELAYS_MS = [25, 50, 100] as const;

export class FileWriteQueue {
  readonly #tails = new Map<string, Promise<void>>();

  enqueue<T>(filePath: string, task: () => Promise<T>): Promise<T> {
    const key = NodePath.resolve(filePath);
    const previous = this.#tails.get(key) ?? Promise.resolve();
    const run = previous.then(task, task);
    const settled = run.then(
      () => undefined,
      () => undefined,
    );
    this.#tails.set(key, settled);
    void settled.finally(() => {
      if (this.#tails.get(key) === settled) {
        this.#tails.delete(key);
      }
    });
    return run;
  }

  async drainAll(): Promise<void> {
    const pending = [...this.#tails.values()];
    if (pending.length === 0) return;
    await Promise.allSettled(pending);
  }
}

function isTransientRenameError(error: unknown): boolean {
  if (!error || typeof error !== "object" || !("code" in error)) return false;
  const code = String((error as { code?: unknown }).code ?? "");
  return code === "EPERM" || code === "EBUSY" || code === "EACCES";
}

async function renameWithRetry(
  src: string,
  dest: string,
  renameImpl: (oldPath: string, newPath: string) => Promise<void> = NodeFSP.rename,
  retryDelaysMs: ReadonlyArray<number> = WINDOWS_RENAME_RETRY_DELAYS_MS,
): Promise<void> {
  let attempt = 0;
  while (true) {
    try {
      await renameImpl(src, dest);
      return;
    } catch (error) {
      const delay = retryDelaysMs[attempt];
      if (delay === undefined || !isTransientRenameError(error)) {
        throw error;
      }
      attempt += 1;
      if (delay > 0) {
        await new Promise((resolve) => setTimeout(resolve, delay));
      }
    }
  }
}

async function fsyncDirectoryBestEffort(dir: string): Promise<void> {
  if (NodePath.sep !== "/") return;
  let dirFh: NodeFSP.FileHandle | null = null;
  try {
    dirFh = await NodeFSP.open(dir, "r");
    await dirFh.sync();
  } catch {
    // Some filesystems do not support fsync on directory descriptors.
  } finally {
    if (dirFh) {
      await dirFh.close().catch(() => undefined);
    }
  }
}

export async function atomicWriteFile(
  filePath: string,
  content: string | Uint8Array,
  options?: {
    readonly mode?: number | undefined;
    readonly renameImpl?: ((oldPath: string, newPath: string) => Promise<void>) | undefined;
    readonly retryDelaysMs?: ReadonlyArray<number> | undefined;
  },
): Promise<void> {
  const mode = options?.mode ?? 0o600;
  const dir = NodePath.dirname(filePath);
  const base = NodePath.basename(filePath);
  await NodeFSP.mkdir(dir, { recursive: true });
  const tmpPath = NodePath.join(
    dir,
    `.${base}.${process.pid}.${NodeCrypto.randomUUID().slice(0, 12)}.tmp`,
  );

  let fh: NodeFSP.FileHandle | null = null;
  try {
    fh = await NodeFSP.open(tmpPath, "wx", mode);
    if (typeof content === "string") {
      await fh.writeFile(content, "utf8");
    } else {
      await fh.writeFile(content);
    }
    await fh.sync();
    await fh.close();
    fh = null;
    await renameWithRetry(tmpPath, filePath, options?.renameImpl, options?.retryDelaysMs);
    await fsyncDirectoryBestEffort(dir);
  } catch (error) {
    if (fh) {
      await fh.close().catch(() => undefined);
    }
    await NodeFSP.rm(tmpPath, { force: true }).catch(() => undefined);
    throw error;
  }
}

export async function atomicWriteJson(
  filePath: string,
  value: unknown,
  options?: {
    readonly queue?: FileWriteQueue | undefined;
    readonly mode?: number | undefined;
  },
): Promise<void> {
  const serialized = `${JSON.stringify(value, null, 2)}\n`;
  const write = () => atomicWriteFile(filePath, serialized, { mode: options?.mode ?? 0o600 });
  return options?.queue ? options.queue.enqueue(filePath, write) : write();
}

function serializeJsonlRecord(record: unknown, maxLineBytes: number): string {
  const line = JSON.stringify(record);
  if (typeof line !== "string") {
    throw new WagentBridgeError("validation", "JSONL record must be JSON-serializable.");
  }
  if (Buffer.byteLength(line, "utf8") > maxLineBytes) {
    throw new WagentBridgeError(
      "validation",
      `JSONL record exceeds maximum line size of ${maxLineBytes} bytes.`,
    );
  }
  return line;
}

export async function appendJsonlLine(
  filePath: string,
  record: unknown,
  options?: {
    readonly queue?: FileWriteQueue | undefined;
    readonly mode?: number | undefined;
    readonly maxLineBytes?: number | undefined;
    readonly maxFileBytes?: number | undefined;
  },
): Promise<void> {
  const maxFileBytes = Math.max(256, options?.maxFileBytes ?? DEFAULT_MAX_JSONL_FILE_BYTES);
  const maxLineBytes = Math.min(
    maxFileBytes,
    Math.max(256, options?.maxLineBytes ?? DEFAULT_MAX_JSONL_LINE_BYTES),
  );
  const line = `${serializeJsonlRecord(record, maxLineBytes)}\n`;
  const lineBytes = Buffer.byteLength(line, "utf8");
  const append = async () => {
    await NodeFSP.mkdir(NodePath.dirname(filePath), { recursive: true });
    let existingSize = 0;
    try {
      const stat = await NodeFSP.stat(filePath);
      existingSize = stat.size;
    } catch (error) {
      if (!(error && typeof error === "object" && "code" in error && error.code === "ENOENT")) {
        throw error;
      }
    }
    if (existingSize + lineBytes > maxFileBytes) {
      throw new WagentBridgeError(
        "validation",
        `Appending to '${NodePath.basename(filePath)}' would exceed maximum file size of ${maxFileBytes} bytes.`,
      );
    }
    const fh = await NodeFSP.open(filePath, "a", options?.mode ?? 0o600);
    try {
      await fh.writeFile(line, "utf8");
      await fh.sync();
    } finally {
      await fh.close();
    }
  };
  return options?.queue ? options.queue.enqueue(filePath, append) : append();
}

export async function readJsonlLines<T>(
  filePath: string,
  options?: {
    readonly maxLineBytes?: number | undefined;
    readonly maxFileBytes?: number | undefined;
    readonly tolerateCorruptMiddleLines?: boolean | undefined;
  },
): Promise<Array<T>> {
  const maxFileBytes = Math.max(256, options?.maxFileBytes ?? DEFAULT_MAX_JSONL_FILE_BYTES);
  const maxLineBytes = Math.min(
    maxFileBytes,
    Math.max(256, options?.maxLineBytes ?? DEFAULT_MAX_JSONL_LINE_BYTES),
  );
  const tolerateCorruptMiddleLines = options?.tolerateCorruptMiddleLines ?? false;

  let stat: Awaited<ReturnType<typeof NodeFSP.stat>>;
  try {
    stat = await NodeFSP.stat(filePath);
  } catch (error) {
    if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") {
      return [];
    }
    throw error;
  }
  if (stat.size > maxFileBytes) {
    throw new WagentBridgeError(
      "runtime_failed",
      `JSONL file '${NodePath.basename(filePath)}' exceeds maximum allowed size (${maxFileBytes} bytes).`,
    );
  }

  const raw = await NodeFSP.readFile(filePath, "utf8");
  if (raw.length === 0) return [];
  const endsWithNewline = raw.endsWith("\n") || raw.endsWith("\r");
  const lines = raw.split(/\r?\n/u);
  const lastIndex = lines.length - 1;

  const out: Array<T> = [];
  for (let index = 0; index <= lastIndex; index += 1) {
    const line = lines[index]?.trim() ?? "";
    if (!line) continue;
    // Only an UNTERMINATED final EOF line (missing trailing newline) can be a crash truncation.
    const isUnterminatedTrailingLine = !endsWithNewline && index === lastIndex;
    if (Buffer.byteLength(line, "utf8") > maxLineBytes) {
      if (isUnterminatedTrailingLine || tolerateCorruptMiddleLines) continue;
      throw new WagentBridgeError(
        "runtime_failed",
        `JSONL line ${index + 1} in '${NodePath.basename(filePath)}' exceeds ${maxLineBytes} bytes.`,
      );
    }
    try {
      out.push(JSON.parse(line) as T);
    } catch {
      if (isUnterminatedTrailingLine) break;
      if (tolerateCorruptMiddleLines) continue;
      throw new WagentBridgeError(
        "runtime_failed",
        `Corrupt JSONL record at line ${index + 1} in '${NodePath.basename(filePath)}'.`,
      );
    }
  }
  return out;
}

export interface DirectApiToolCall {
  readonly id: string;
  readonly type: "function";
  readonly function: {
    readonly name: string;
    readonly arguments: string;
  };
}

export type DirectApiChatMessage =
  | {
      readonly role: "system";
      readonly content: string;
    }
  | {
      readonly role: "user";
      readonly content: string;
    }
  | {
      readonly role: "assistant";
      readonly content: string | null;
      readonly tool_calls?: ReadonlyArray<DirectApiToolCall> | undefined;
      readonly reasoning_content?: string | undefined;
    }
  | {
      readonly role: "tool";
      readonly tool_call_id: string;
      readonly name: string;
      readonly content: string;
    };

function isValidDirectApiChatMessage(raw: unknown): raw is DirectApiChatMessage {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return false;
  const obj = raw as Record<string, unknown>;
  switch (obj.role) {
    case "system":
    case "user":
      return typeof obj.content === "string";
    case "assistant":
      return obj.content === null || typeof obj.content === "string";
    case "tool":
      return (
        typeof obj.tool_call_id === "string" &&
        obj.tool_call_id.trim().length > 0 &&
        typeof obj.name === "string" &&
        typeof obj.content === "string"
      );
    default:
      return false;
  }
}

function groupAtomicOpenAiMessages(
  rest: ReadonlyArray<DirectApiChatMessage>,
): Array<Array<DirectApiChatMessage>> {
  const groups: Array<Array<DirectApiChatMessage>> = [];
  let i = 0;
  while (i < rest.length) {
    const current = rest[i]!;
    if (current.role === "tool") {
      i += 1;
      continue;
    }
    if (current.role === "assistant" && current.tool_calls && current.tool_calls.length > 0) {
      const expectedIds = new Set<string>();
      let toolCallsValid = true;
      for (const tc of current.tool_calls) {
        const id = typeof tc?.id === "string" ? tc.id.trim() : "";
        if (!id || expectedIds.has(id)) {
          toolCallsValid = false;
          break;
        }
        expectedIds.add(id);
      }
      const matchedTools: Array<DirectApiChatMessage> = [];
      const seenIds = new Set<string>();
      let j = i + 1;
      while (j < rest.length && rest[j]!.role === "tool") {
        const toolMsg = rest[j]!;
        if (
          toolCallsValid &&
          toolMsg.role === "tool" &&
          expectedIds.has(toolMsg.tool_call_id) &&
          !seenIds.has(toolMsg.tool_call_id)
        ) {
          matchedTools.push(toolMsg);
          seenIds.add(toolMsg.tool_call_id);
        }
        j += 1;
      }
      if (toolCallsValid && seenIds.size === expectedIds.size) {
        groups.push([current, ...matchedTools]);
      }
      i = j;
      continue;
    }
    groups.push([current]);
    i += 1;
  }
  return groups;
}

/**
 * Truncates OpenAI-format chat history while preserving atomic assistant(tool_calls) + unique tool pairs.
 * Optionally enforces a total JSONL byte budget (`maxTotalBytes`) and per-line byte cap (`maxLineBytes`).
 */
export function truncatePairedOpenAiHistory(
  messages: ReadonlyArray<DirectApiChatMessage>,
  maxNonSystemMessages: number,
  options?: {
    readonly maxTotalBytes?: number | undefined;
    readonly maxLineBytes?: number | undefined;
  },
): Array<DirectApiChatMessage> {
  const limit = Math.max(0, Math.floor(maxNonSystemMessages));
  const maxLineBytes = options?.maxLineBytes ?? DEFAULT_MAX_JSONL_LINE_BYTES;
  const maxTotalBytes = options?.maxTotalBytes;
  const systemMessages: Array<DirectApiChatMessage> = [];
  const rest: Array<DirectApiChatMessage> = [];

  for (const msg of messages) {
    if (!isValidDirectApiChatMessage(msg)) continue;
    if (msg.role === "system") {
      systemMessages.push(msg);
    } else {
      rest.push(msg);
    }
  }

  if (limit === 0) return systemMessages;

  const groups = groupAtomicOpenAiMessages(rest);
  let systemBytes = 0;
  if (maxTotalBytes !== undefined) {
    for (const msg of systemMessages) {
      systemBytes += Buffer.byteLength(`${JSON.stringify(msg)}\n`, "utf8");
    }
  }

  const kept: Array<Array<DirectApiChatMessage>> = [];
  let count = 0;
  let totalBytes = systemBytes;
  for (let idx = groups.length - 1; idx >= 0; idx -= 1) {
    const group = groups[idx]!;
    if (count + group.length > limit && kept.length > 0) {
      break;
    }
    if (group.length > limit) {
      // Single group larger than message limit: skip oversized tool chain rather than breaking pairs.
      continue;
    }
    if (maxTotalBytes !== undefined) {
      let groupBytes = 0;
      let lineTooLarge = false;
      for (const msg of group) {
        const lineLen = Buffer.byteLength(JSON.stringify(msg), "utf8");
        if (lineLen > maxLineBytes) {
          lineTooLarge = true;
          break;
        }
        groupBytes += lineLen + 1;
      }
      if (lineTooLarge) continue;
      if (totalBytes + groupBytes > maxTotalBytes) {
        if (kept.length > 0) break;
        continue;
      }
      totalBytes += groupBytes;
    }
    kept.push(group);
    count += group.length;
  }
  kept.reverse();

  return [...systemMessages, ...kept.flat()];
}

/**
 * Per DeepSeek Reasoner API contract, historical turns before the latest user message must not
 * carry `reasoning_content`, whereas assistant messages inside the current active tool-call round
 * retain `reasoning_content`.
 */
export function normalizeReasoningContentForRequest(
  messages: ReadonlyArray<DirectApiChatMessage>,
  options?: { readonly preserveCurrentTurnReasoning?: boolean | undefined },
): Array<DirectApiChatMessage> {
  const preserveCurrent = options?.preserveCurrentTurnReasoning ?? true;
  let lastUserIndex = -1;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    if (messages[i]?.role === "user") {
      lastUserIndex = i;
      break;
    }
  }
  return messages.map((msg, idx) => {
    if (msg.role !== "assistant" || msg.reasoning_content === undefined) {
      return msg;
    }
    if (preserveCurrent && idx > lastUserIndex) {
      return msg;
    }
    const { reasoning_content: _stripped, ...withoutReasoning } = msg;
    return withoutReasoning;
  });
}

export async function rewriteJsonlAtomic(
  filePath: string,
  records: ReadonlyArray<unknown>,
  options?: {
    readonly queue?: FileWriteQueue | undefined;
    readonly mode?: number | undefined;
    readonly maxLineBytes?: number | undefined;
    readonly maxFileBytes?: number | undefined;
    readonly shouldWrite?: (() => boolean) | undefined;
  },
): Promise<void> {
  const maxFileBytes = Math.max(256, options?.maxFileBytes ?? DEFAULT_MAX_JSONL_FILE_BYTES);
  const maxLineBytes = Math.min(
    maxFileBytes,
    Math.max(256, options?.maxLineBytes ?? DEFAULT_MAX_JSONL_LINE_BYTES),
  );
  const serializedLines = records.map((record) => serializeJsonlRecord(record, maxLineBytes));
  const serialized = serializedLines.length > 0 ? `${serializedLines.join("\n")}\n` : "";
  if (Buffer.byteLength(serialized, "utf8") > maxFileBytes) {
    throw new WagentBridgeError(
      "validation",
      `JSONL file '${NodePath.basename(filePath)}' would exceed maximum file size of ${maxFileBytes} bytes.`,
    );
  }
  const write = async () => {
    if (options?.shouldWrite && !options.shouldWrite()) {
      throw new WagentBridgeError("aborted", "JSONL persistence cancelled before write.");
    }
    await atomicWriteFile(filePath, serialized, { mode: options?.mode ?? 0o600 });
  };
  return options?.queue ? options.queue.enqueue(filePath, write) : write();
}
