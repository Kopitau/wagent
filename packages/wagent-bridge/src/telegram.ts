// @effect-diagnostics nodeBuiltinImport:off globalDate:off extendsNativeError:off -- Pure non-Effect Telegram API client with per-request timeouts, 401/409/429 classification, and token redaction.
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

const MAX_TELEGRAM_DOWNLOAD_BYTES = 20 * 1024 * 1024;
const MAX_TELEGRAM_UPLOAD_BYTES = 50 * 1024 * 1024;
const DEFAULT_CALL_TIMEOUT_MS = 20_000;
const FILE_TRANSFER_TIMEOUT_MS = 60_000;

const TELEGRAM_TOKEN_RE = /bot\d+:[\w-]+/giu;

export function redactTelegramSecrets(raw: string): string {
  return raw.replace(TELEGRAM_TOKEN_RE, "bot<redacted>");
}

export type TelegramApiErrorCode =
  | "unauthorized"
  | "forbidden"
  | "conflict"
  | "rate_limited"
  | "method_not_found"
  | "network"
  | "api_error";

export class TelegramApiError extends Error {
  readonly code: TelegramApiErrorCode;
  readonly status?: number | undefined;
  readonly retryAfterSec?: number | undefined;

  constructor(
    code: TelegramApiErrorCode,
    message: string,
    options?: {
      readonly status?: number | undefined;
      readonly retryAfterSec?: number | undefined;
    },
  ) {
    super(redactTelegramSecrets(message));
    this.name = "TelegramApiError";
    this.code = code;
    this.status = options?.status;
    this.retryAfterSec = options?.retryAfterSec;
  }
}

export interface TelegramUser {
  readonly id: number;
  readonly username?: string | undefined;
  readonly first_name?: string | undefined;
}

export interface TelegramBotProfile {
  readonly id: number;
  readonly username?: string | undefined;
  readonly first_name?: string | undefined;
}

export interface TelegramDocument {
  readonly file_id: string;
  readonly file_name?: string | undefined;
  readonly file_size?: number | undefined;
}

export interface TelegramPhotoSize {
  readonly file_id: string;
  readonly file_size?: number | undefined;
}

export interface TelegramMessageEntity {
  readonly type: string;
  readonly offset: number;
  readonly length: number;
}

export interface TelegramMessage {
  readonly message_id: number;
  readonly message_thread_id?: number | undefined;
  readonly from?: TelegramUser | undefined;
  readonly chat: { readonly id: number; readonly type?: string | undefined };
  readonly text?: string | undefined;
  readonly caption?: string | undefined;
  readonly entities?: ReadonlyArray<TelegramMessageEntity> | undefined;
  readonly caption_entities?: ReadonlyArray<TelegramMessageEntity> | undefined;
  readonly reply_to_message?:
    | {
        readonly message_id?: number | undefined;
        readonly from?: TelegramUser | undefined;
      }
    | undefined;
  readonly document?: TelegramDocument | undefined;
  readonly photo?: ReadonlyArray<TelegramPhotoSize> | undefined;
}

export interface TelegramCallbackQuery {
  readonly id: string;
  readonly from: TelegramUser;
  readonly data?: string | undefined;
  readonly message?: TelegramMessage | undefined;
}

export interface TelegramUpdate {
  readonly update_id: number;
  readonly message?: TelegramMessage | undefined;
  readonly callback_query?: TelegramCallbackQuery | undefined;
}

export type TelegramInlineKeyboard = ReadonlyArray<
  ReadonlyArray<{ readonly text: string; readonly callback_data: string }>
>;

export interface TelegramSendReplyMarkup {
  readonly inline_keyboard?: TelegramInlineKeyboard | undefined;
  readonly force_reply?: boolean | undefined;
  readonly selective?: boolean | undefined;
}

export interface TelegramSendMessageExtra {
  readonly reply_markup?: TelegramSendReplyMarkup | undefined;
  readonly message_thread_id?: number | undefined;
  readonly reply_to_message_id?: number | undefined;
}

export interface TelegramPort {
  readonly getMe?: ((signal?: AbortSignal) => Promise<TelegramBotProfile>) | undefined;
  readonly getUpdates: (
    offset: number,
    timeoutSec: number,
    signal?: AbortSignal,
  ) => Promise<ReadonlyArray<TelegramUpdate>>;
  readonly sendMessage: (
    chatId: number,
    text: string,
    extra?: TelegramSendMessageExtra,
    signal?: AbortSignal,
  ) => Promise<{ readonly message_id: number }>;
  readonly editMessageText: (
    chatId: number,
    messageId: number,
    text: string,
    extra?: { readonly reply_markup?: { readonly inline_keyboard: TelegramInlineKeyboard } },
    signal?: AbortSignal,
  ) => Promise<void>;
  readonly sendMessageDraft?:
    | ((chatId: number, draftId: number, text: string, signal?: AbortSignal) => Promise<void>)
    | undefined;
  readonly deleteMessage: (
    chatId: number,
    messageId: number,
    signal?: AbortSignal,
  ) => Promise<void>;
  readonly sendChatAction: (chatId: number, action?: string, signal?: AbortSignal) => Promise<void>;
  readonly answerCallbackQuery: (id: string, text?: string, signal?: AbortSignal) => Promise<void>;
  readonly sendDocument: (
    chatId: number,
    filePath: string,
    caption?: string,
    signal?: AbortSignal,
    shouldSend?: () => boolean,
    preloadedBytes?: Uint8Array,
    messageThreadId?: number,
  ) => Promise<void>;
  readonly downloadFile: (
    fileId: string,
    destDir: string,
    preferredName?: string,
    signal?: AbortSignal,
  ) => Promise<string>;
}

export function chunks(text: string, max = 4000): Array<string> {
  if (!text) return ["(空)"];
  const out: Array<string> = [];
  for (let i = 0; i < text.length;) {
    let end = Math.min(i + max, text.length);
    if (end < text.length) {
      const newline = text.lastIndexOf("\n", end);
      if (newline > i + max / 2) end = newline + 1;
    }
    out.push(text.slice(i, end));
    i = end;
  }
  return out;
}

function sanitizeFilename(name: string): string {
  const base = NodePath.basename(name).replaceAll(/[^\w.\-\u4e00-\u9fff]/g, "_");
  return base.length > 0 ? base.slice(0, 120) : "file";
}

function buildCombinedSignal(signal: AbortSignal | undefined, timeoutMs: number): AbortSignal {
  const timeoutSignal = AbortSignal.timeout(Math.max(1_000, Math.floor(timeoutMs)));
  return signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
}

function classifyTelegramError(
  method: string,
  httpStatus: number,
  description: string | undefined,
  errorCode: number | undefined,
  retryAfter: number | undefined,
): TelegramApiError {
  const effectiveStatus = errorCode ?? httpStatus;
  const detail = redactTelegramSecrets(description ?? `HTTP ${httpStatus}`);
  if (effectiveStatus === 401) {
    return new TelegramApiError("unauthorized", `Telegram ${method}: ${detail}`, {
      status: effectiveStatus,
    });
  }
  if (effectiveStatus === 403) {
    return new TelegramApiError("forbidden", `Telegram ${method}: ${detail}`, {
      status: effectiveStatus,
    });
  }
  if (effectiveStatus === 409) {
    return new TelegramApiError("conflict", `Telegram ${method}: ${detail}`, {
      status: effectiveStatus,
    });
  }
  if (effectiveStatus === 429) {
    const retryAfterSec =
      typeof retryAfter === "number" && Number.isFinite(retryAfter) && retryAfter > 0
        ? Math.ceil(retryAfter)
        : 5;
    return new TelegramApiError("rate_limited", `Telegram ${method}: ${detail}`, {
      status: effectiveStatus,
      retryAfterSec,
    });
  }
  if (
    effectiveStatus === 404 ||
    (effectiveStatus === 400 && /method not found|unknown method/iu.test(detail))
  ) {
    return new TelegramApiError("method_not_found", `Telegram ${method}: ${detail}`, {
      status: effectiveStatus,
    });
  }
  return new TelegramApiError("api_error", `Telegram ${method}: ${detail}`, {
    status: effectiveStatus,
  });
}

export class TelegramClient implements TelegramPort {
  readonly #baseUrl: string;
  readonly #fileBaseUrl: string;
  readonly #fetchImpl: typeof fetch;

  constructor(token: string, options?: { readonly fetchImpl?: typeof fetch }) {
    this.#baseUrl = `https://api.telegram.org/bot${token}`;
    this.#fileBaseUrl = `https://api.telegram.org/file/bot${token}`;
    this.#fetchImpl = options?.fetchImpl ?? fetch;
  }

  async #call<T>(
    method: string,
    body: Record<string, unknown>,
    signal?: AbortSignal,
    timeoutMs = DEFAULT_CALL_TIMEOUT_MS,
  ): Promise<T> {
    const combinedSignal = buildCombinedSignal(signal, timeoutMs);
    let response: Response;
    try {
      response = await this.#fetchImpl(`${this.#baseUrl}/${method}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
        redirect: "manual",
        signal: combinedSignal,
      });
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      throw new TelegramApiError("network", `Telegram ${method} network error: ${msg}`);
    }

    if (response.status >= 300 && response.status < 400) {
      throw new TelegramApiError(
        "network",
        `Telegram ${method} refused HTTP ${response.status} redirect.`,
        { status: response.status },
      );
    }

    let json: {
      ok?: boolean;
      result?: T;
      description?: string;
      error_code?: number;
      parameters?: { retry_after?: number };
    };
    try {
      json = (await response.json()) as typeof json;
    } catch {
      throw classifyTelegramError(
        method,
        response.status,
        response.statusText,
        undefined,
        undefined,
      );
    }

    if (!json.ok) {
      throw classifyTelegramError(
        method,
        response.status,
        json.description ?? response.statusText,
        json.error_code,
        json.parameters?.retry_after,
      );
    }
    return json.result as T;
  }

  getMe(signal?: AbortSignal): Promise<TelegramBotProfile> {
    return this.#call<TelegramBotProfile>("getMe", {}, signal, 15_000);
  }

  getUpdates(
    offset: number,
    timeoutSec = 25,
    signal?: AbortSignal,
  ): Promise<ReadonlyArray<TelegramUpdate>> {
    return this.#call<ReadonlyArray<TelegramUpdate>>(
      "getUpdates",
      {
        offset,
        timeout: timeoutSec,
        allowed_updates: ["message", "callback_query"],
      },
      signal,
      (timeoutSec + 15) * 1000,
    );
  }

  sendMessage(
    chatId: number,
    text: string,
    extra: TelegramSendMessageExtra = {},
    signal?: AbortSignal,
  ): Promise<{ readonly message_id: number }> {
    return this.#call<{ readonly message_id: number }>(
      "sendMessage",
      {
        chat_id: chatId,
        text,
        ...(extra.reply_markup !== undefined ? { reply_markup: extra.reply_markup } : {}),
        ...(extra.message_thread_id !== undefined
          ? { message_thread_id: extra.message_thread_id }
          : {}),
        ...(extra.reply_to_message_id !== undefined
          ? { reply_to_message_id: extra.reply_to_message_id }
          : {}),
      },
      signal,
    );
  }

  async editMessageText(
    chatId: number,
    messageId: number,
    text: string,
    extra: { readonly reply_markup?: { readonly inline_keyboard: TelegramInlineKeyboard } } = {},
    signal?: AbortSignal,
  ): Promise<void> {
    await this.#call(
      "editMessageText",
      {
        chat_id: chatId,
        message_id: messageId,
        text,
        ...extra,
      },
      signal,
    );
  }

  async sendMessageDraft(
    chatId: number,
    draftId: number,
    text: string,
    signal?: AbortSignal,
  ): Promise<void> {
    await this.#call(
      "sendMessageDraft",
      {
        chat_id: chatId,
        draft_id: draftId,
        text,
      },
      signal,
    );
  }

  async deleteMessage(chatId: number, messageId: number, signal?: AbortSignal): Promise<void> {
    await this.#call(
      "deleteMessage",
      {
        chat_id: chatId,
        message_id: messageId,
      },
      signal,
    );
  }

  async sendChatAction(chatId: number, action = "typing", signal?: AbortSignal): Promise<void> {
    await this.#call("sendChatAction", { chat_id: chatId, action }, signal);
  }

  async answerCallbackQuery(id: string, text?: string, signal?: AbortSignal): Promise<void> {
    await this.#call(
      "answerCallbackQuery",
      {
        callback_query_id: id,
        ...(text ? { text } : {}),
      },
      signal,
    );
  }

  async sendDocument(
    chatId: number,
    filePath: string,
    caption?: string,
    signal?: AbortSignal,
    shouldSend?: () => boolean,
    preloadedBytes?: Uint8Array,
    messageThreadId?: number,
  ): Promise<void> {
    let bytes: Uint8Array;
    if (preloadedBytes !== undefined) {
      if (preloadedBytes.byteLength > MAX_TELEGRAM_UPLOAD_BYTES) {
        throw new Error(`File exceeds Telegram 50 MiB limit (${preloadedBytes.byteLength} bytes).`);
      }
      bytes = preloadedBytes;
    } else {
      const stat = await NodeFSP.stat(filePath);
      if (stat.size > MAX_TELEGRAM_UPLOAD_BYTES) {
        throw new Error(`File exceeds Telegram 50 MiB limit (${stat.size} bytes).`);
      }
      bytes = await NodeFSP.readFile(filePath);
    }
    if (signal?.aborted) {
      throw new Error("Telegram sendDocument aborted.");
    }
    if (shouldSend && !shouldSend()) {
      return;
    }
    const form = new FormData();
    form.set("chat_id", String(chatId));
    if (messageThreadId !== undefined) form.set("message_thread_id", String(messageThreadId));
    if (caption) form.set("caption", caption.slice(0, 1024));
    form.set("document", new Blob([Uint8Array.from(bytes)]), NodePath.basename(filePath));
    const combinedSignal = buildCombinedSignal(signal, FILE_TRANSFER_TIMEOUT_MS);
    let response: Response;
    try {
      response = await this.#fetchImpl(`${this.#baseUrl}/sendDocument`, {
        method: "POST",
        body: form,
        redirect: "manual",
        signal: combinedSignal,
      });
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      throw new TelegramApiError("network", `Telegram sendDocument network error: ${msg}`);
    }
    let json: {
      ok?: boolean;
      description?: string;
      error_code?: number;
      parameters?: { retry_after?: number };
    };
    try {
      json = (await response.json()) as typeof json;
    } catch {
      throw classifyTelegramError(
        "sendDocument",
        response.status,
        response.statusText,
        undefined,
        undefined,
      );
    }
    if (!json.ok) {
      throw classifyTelegramError(
        "sendDocument",
        response.status,
        json.description ?? response.statusText,
        json.error_code,
        json.parameters?.retry_after,
      );
    }
  }

  async downloadFile(
    fileId: string,
    destDir: string,
    preferredName?: string,
    signal?: AbortSignal,
  ): Promise<string> {
    const fileInfo = await this.#call<{ file_path?: string; file_size?: number }>(
      "getFile",
      {
        file_id: fileId,
      },
      signal,
    );
    if (!fileInfo.file_path) {
      throw new TelegramApiError("api_error", "Telegram getFile returned empty file_path.");
    }
    if (fileInfo.file_size && fileInfo.file_size > MAX_TELEGRAM_DOWNLOAD_BYTES) {
      throw new TelegramApiError("api_error", "Telegram file exceeds 20 MiB download limit.");
    }
    const combinedSignal = buildCombinedSignal(signal, FILE_TRANSFER_TIMEOUT_MS);
    let response: Response;
    try {
      response = await this.#fetchImpl(`${this.#fileBaseUrl}/${fileInfo.file_path}`, {
        redirect: "manual",
        signal: combinedSignal,
      });
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      throw new TelegramApiError("network", `Telegram file download failed: ${msg}`);
    }
    if (!response.ok) {
      throw classifyTelegramError(
        "downloadFile",
        response.status,
        response.statusText,
        undefined,
        undefined,
      );
    }
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (bytes.byteLength > MAX_TELEGRAM_DOWNLOAD_BYTES) {
      throw new TelegramApiError("api_error", "Telegram file exceeds 20 MiB download limit.");
    }
    await NodeFSP.mkdir(destDir, { recursive: true });
    const safeName = sanitizeFilename(preferredName ?? NodePath.basename(fileInfo.file_path));
    const destination = NodePath.join(destDir, `${Date.now()}_${safeName}`);
    await NodeFSP.writeFile(destination, bytes);
    return destination;
  }
}
