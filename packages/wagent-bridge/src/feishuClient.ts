// @effect-diagnostics nodeBuiltinImport:off extendsNativeError:off globalTimers:off -- Pure non-Effect Feishu/Lark SDK client wrapper with sanitized logger, isolated token cache, AbortSignal propagation, proxy bypass, and awaitable WS teardown.
import * as NodeAsyncHooks from "node:async_hooks";
import * as NodeBuffer from "node:buffer";
import * as NodeHttp from "node:http";
import * as NodeHttps from "node:https";
import * as NodePath from "node:path";
import type * as NodeStream from "node:stream";

import type * as LarkSdkTypes from "@larksuiteoapi/node-sdk";
import axios, {
  type AxiosInstance,
  type AxiosResponse,
  type InternalAxiosRequestConfig,
} from "axios";

import type { FeishuDomain } from "./channelsStore.ts";
import { WagentBridgeError } from "./errors.ts";

export const FEISHU_APP_ID_PATTERN = /^cli_[0-9a-fA-F]{16}$/;
export const FEISHU_MAX_UPLOAD_FILE_BYTES = 30 * 1024 * 1024;
export const FEISHU_MAX_INBOUND_RESOURCE_BYTES = 20 * 1024 * 1024;

export type FeishuApiErrorCode =
  | "unauthorized"
  | "permission_denied"
  | "rate_limited"
  | "cardkit_expired"
  | "network"
  | "validation"
  | "api_error";

export class FeishuApiError extends Error {
  readonly code: FeishuApiErrorCode;
  readonly apiCode?: number | undefined;
  readonly statusCode?: number | undefined;

  constructor(
    code: FeishuApiErrorCode,
    message: string,
    options?: {
      readonly apiCode?: number | undefined;
      readonly statusCode?: number | undefined;
      readonly cause?: unknown;
    },
  ) {
    super(message, options?.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = "FeishuApiError";
    this.code = code;
    this.apiCode = options?.apiCode;
    this.statusCode = options?.statusCode;
  }
}

export function validateFeishuAppId(raw: string): string {
  const trimmed = raw.trim();
  if (!FEISHU_APP_ID_PATTERN.test(trimmed)) {
    throw new FeishuApiError(
      "validation",
      "Invalid Feishu App ID (expected format 'cli_' followed by 16 hex characters).",
    );
  }
  return trimmed;
}

export function redactFeishuSecrets(
  text: string,
  extraSecrets?: ReadonlyArray<string | undefined>,
): string {
  let out = text;
  if (extraSecrets) {
    for (const secret of extraSecrets) {
      const trimmed = secret?.trim();
      if (trimmed && trimmed.length >= 6) {
        out = out.replaceAll(trimmed, "[REDACTED]");
      }
    }
  }
  return out
    .replaceAll(/\bt-[A-Za-z0-9._-]{16,}\b/gu, "t-[REDACTED]")
    .replaceAll(/\bBearer\s+[A-Za-z0-9._~+/-]{12,}=*/giu, "Bearer [REDACTED]")
    .replaceAll(/("?app_?secret"?\s*[:=]\s*"?)[^"\s,}]+/giu, "$1[REDACTED]");
}

const FEISHU_AUTH_ERROR_CODES = new Set<number>([10003, 10014, 99991661, 99991664, 99991665]);
const FEISHU_PERMISSION_ERROR_CODES = new Set<number>([
  99991672, 99991679, 99991668, 99991663, 300317002, 200730,
]);
const FEISHU_CARDKIT_EXPIRED_CODES = new Set<number>([300317001, 300317003, 300317005, 200740]);
const FEISHU_RATE_LIMIT_CODES = new Set<number>([99991400, 11232, 230020]);

export function isCardKitPermissionError(error: unknown): boolean {
  if (error instanceof FeishuApiError) {
    if (error.code === "permission_denied") return true;
    if (error.apiCode !== undefined && FEISHU_PERMISSION_ERROR_CODES.has(error.apiCode)) {
      return true;
    }
    if (error.statusCode === 403) return true;
  }
  const message = error instanceof Error ? error.message : String(error ?? "");
  return /99991672|300317002|cardkit:card|no permission|missing scope/iu.test(message);
}

export function isCardKitStreamingExpiredError(error: unknown): boolean {
  if (error instanceof FeishuApiError) {
    if (error.code === "cardkit_expired") return true;
    if (error.apiCode !== undefined && FEISHU_CARDKIT_EXPIRED_CODES.has(error.apiCode)) {
      return true;
    }
  }
  const message = error instanceof Error ? error.message : String(error ?? "");
  return /300317001|300317003|300317005|streaming.*(?:expired|closed|disabled|timeout)|not in streaming/iu.test(
    message,
  );
}

function isAxiosCanceledError(error: unknown): boolean {
  if (error instanceof WagentBridgeError && error.code === "aborted") return true;
  if (axios.isCancel(error)) return true;
  if (error && typeof error === "object") {
    const rec = error as Record<string, unknown>;
    if (
      rec["code"] === "ERR_CANCELED" ||
      rec["name"] === "CanceledError" ||
      rec["name"] === "AbortError"
    ) {
      return true;
    }
  }
  return false;
}

function classifyApiCode(
  apiCode: number | undefined,
  statusCode: number | undefined,
  message: string,
): FeishuApiErrorCode {
  if (apiCode !== undefined) {
    if (FEISHU_AUTH_ERROR_CODES.has(apiCode)) return "unauthorized";
    if (FEISHU_PERMISSION_ERROR_CODES.has(apiCode)) return "permission_denied";
    if (FEISHU_CARDKIT_EXPIRED_CODES.has(apiCode)) return "cardkit_expired";
    if (FEISHU_RATE_LIMIT_CODES.has(apiCode)) return "rate_limited";
  }
  if (statusCode === 401) return "unauthorized";
  if (statusCode === 403) return "permission_denied";
  if (statusCode === 429) return "rate_limited";
  if (statusCode !== undefined && statusCode >= 500) return "network";
  if (/99991672|300317002|cardkit:card|no permission|missing scope/iu.test(message)) {
    return "permission_denied";
  }
  if (
    /300317001|300317003|300317005|streaming.*(?:expired|closed|disabled|timeout)|not in streaming/iu.test(
      message,
    )
  ) {
    return "cardkit_expired";
  }
  if (
    /ECONNRESET|ECONNREFUSED|ENETUNREACH|EHOSTUNREACH|ETIMEDOUT|ENOTFOUND|ECONNABORTED|EAI_AGAIN|EPIPE|ERR_NETWORK|ERR_SOCKET|socket hang up|timeout of \d+ms exceeded/iu.test(
      message,
    )
  ) {
    return "network";
  }
  return "api_error";
}

function toFeishuApiError(
  error: unknown,
  secrets: ReadonlyArray<string | undefined>,
  fallbackPrefix: string,
  signal?: AbortSignal,
): FeishuApiError | WagentBridgeError {
  if (signal?.aborted || isAxiosCanceledError(error)) {
    return new WagentBridgeError("aborted", `${fallbackPrefix} aborted.`);
  }
  if (error instanceof FeishuApiError) {
    return error;
  }
  const record =
    error && typeof error === "object" ? (error as Record<string, unknown>) : undefined;
  const response =
    record?.response && typeof record.response === "object"
      ? (record.response as Record<string, unknown>)
      : undefined;
  const responseData =
    response?.data && typeof response.data === "object"
      ? (response.data as Record<string, unknown>)
      : undefined;

  const statusCode = typeof response?.status === "number" ? response.status : undefined;
  const apiCode =
    typeof responseData?.code === "number"
      ? responseData.code
      : typeof record?.code === "number"
        ? record.code
        : undefined;
  const rawMsg =
    typeof responseData?.msg === "string" && responseData.msg.trim()
      ? responseData.msg.trim()
      : error instanceof Error && error.message
        ? error.message
        : String(error ?? fallbackPrefix);

  const sanitized = redactFeishuSecrets(rawMsg, secrets);
  const code = classifyApiCode(apiCode, statusCode, sanitized);
  const detail =
    apiCode !== undefined
      ? `${fallbackPrefix} (code ${apiCode}): ${sanitized}`
      : `${fallbackPrefix}: ${sanitized}`;
  return new FeishuApiError(code, detail, { apiCode, statusCode, cause: error });
}

function assertFeishuOkResponse(
  res: { readonly code?: number | undefined; readonly msg?: string | undefined } | null | undefined,
  secrets: ReadonlyArray<string | undefined>,
  operation: string,
): void {
  if (!res || typeof res !== "object") {
    throw new FeishuApiError("api_error", `${operation} returned an empty response.`);
  }
  if (typeof res.code === "number" && res.code !== 0) {
    const msg = redactFeishuSecrets(res.msg ?? "unknown error", secrets);
    const code = classifyApiCode(res.code, undefined, msg);
    throw new FeishuApiError(code, `${operation} failed (code ${res.code}): ${msg}`, {
      apiCode: res.code,
    });
  }
}

export type FeishuLogLevel = "error" | "warn" | "info" | "debug" | "trace";
export type FeishuLogSink = (level: FeishuLogLevel, message: string) => void;

function sanitizeSingleLogArg(
  value: unknown,
  secrets: ReadonlyArray<string | undefined>,
  depth = 0,
): string {
  if (value === null || value === undefined) return "";
  if (typeof value === "string") {
    return redactFeishuSecrets(value, secrets).slice(0, 300);
  }
  if (typeof value === "number" || typeof value === "boolean") {
    return String(value);
  }
  if (value instanceof Error) {
    // Only extract name + message; NEVER inspect AxiosError config/request/response/cause.
    return redactFeishuSecrets(`${value.name}: ${value.message}`, secrets).slice(0, 300);
  }
  if (Array.isArray(value)) {
    if (depth >= 2) return "[array]";
    return value
      .map((item) => sanitizeSingleLogArg(item, secrets, depth + 1))
      .filter(Boolean)
      .join(" ");
  }
  if (typeof value === "object") {
    // Whitelist ONLY Feishu `{ code, msg }` fields so raw Axios/request objects never leak secrets.
    const rec = value as Record<string, unknown>;
    const parts: Array<string> = [];
    if (typeof rec["code"] === "number" || typeof rec["code"] === "string") {
      parts.push(`code=${String(rec["code"])}`);
    }
    if (typeof rec["msg"] === "string" && rec["msg"].trim()) {
      parts.push(`msg=${redactFeishuSecrets(rec["msg"], secrets).slice(0, 200)}`);
    }
    if (typeof rec["message"] === "string" && rec["message"].trim() && parts.length === 0) {
      parts.push(redactFeishuSecrets(rec["message"], secrets).slice(0, 200));
    }
    return parts.length > 0 ? parts.join(" ") : "[object]";
  }
  return "";
}

/**
 * Creates a sanitized Lark SDK logger that strictly whitelists scalar/message fields,
 * redacts App Secrets and Bearer/tenant tokens, and never prints raw AxiosError objects.
 */
export function createSafeLarkLogger(
  secrets: ReadonlyArray<string | undefined>,
  sink?: FeishuLogSink,
): {
  error: (...args: Array<unknown>) => void;
  warn: (...args: Array<unknown>) => void;
  info: (...args: Array<unknown>) => void;
  debug: (...args: Array<unknown>) => void;
  trace: (...args: Array<unknown>) => void;
} {
  const emit = (level: FeishuLogLevel, args: Array<unknown>) => {
    if (!sink) return;
    const message = args
      .map((arg) => sanitizeSingleLogArg(arg, secrets))
      .filter(Boolean)
      .join(" ")
      .slice(0, 500);
    if (message) {
      try {
        sink(level, message);
      } catch {
        // Log sinks must never disrupt SDK execution.
      }
    }
  };
  return {
    error: (...args) => emit("error", args),
    warn: (...args) => emit("warn", args),
    info: (...args) => emit("info", args),
    debug: (...args) => emit("debug", args),
    trace: (...args) => emit("trace", args),
  };
}

const activeRequestSignalStorage = new NodeAsyncHooks.AsyncLocalStorage<AbortSignal | undefined>();
const signalAwareHttpInstances = new WeakSet<AxiosInstance>();

function composeAbortSignals(left: AbortSignal | undefined, right: AbortSignal): AbortSignal {
  return left ? AbortSignal.any([left, right]) : right;
}

function attachAbortSignalInterceptor(instance: AxiosInstance): AxiosInstance {
  if (signalAwareHttpInstances.has(instance)) {
    return instance;
  }
  signalAwareHttpInstances.add(instance);
  instance.interceptors.request.use((config: InternalAxiosRequestConfig) => {
    const ambientSignal = activeRequestSignalStorage.getStore();
    if (ambientSignal) {
      if (ambientSignal.aborted) {
        throw new WagentBridgeError("aborted", "Feishu HTTP request aborted.");
      }
      config.signal = composeAbortSignals(config.signal as AbortSignal | undefined, ambientSignal);
    }
    return config;
  });
  return instance;
}

function runWithAbortSignal<T>(signal: AbortSignal | undefined, fn: () => Promise<T>): Promise<T> {
  if (!signal) return fn();
  return activeRequestSignalStorage.run(signal, fn);
}

/**
 * Builds an axios HTTP instance that explicitly disables env proxies (`proxy: false`),
 * blocks credential-leaking redirects (`maxRedirects: 0`), propagates ambient AbortSignals
 * into both token acquisition and OpenAPI calls, and preserves the response-unwrapping
 * interceptor expected by `@larksuiteoapi/node-sdk@1.77.0`.
 */
export function createFeishuHttpInstance(options?: {
  readonly timeoutMs?: number | undefined;
}): AxiosInstance {
  const instance = axios.create({
    proxy: false,
    timeout: options?.timeoutMs ?? 30_000,
    maxRedirects: 0,
  });
  attachAbortSignalInterceptor(instance);
  instance.interceptors.response.use((resp: AxiosResponse) => {
    const configRecord = resp.config as unknown as Record<string, unknown>;
    if (configRecord["$return_headers"]) {
      return {
        data: resp.data,
        headers: resp.headers,
      } as unknown as AxiosResponse;
    }
    return resp.data as AxiosResponse;
  });
  return instance;
}

type LarkSdkModule = typeof LarkSdkTypes;

let cachedSdkPromise: Promise<LarkSdkModule> | null = null;

/**
 * Loads the CJS build (`lib/index.js`) of `@larksuiteoapi/node-sdk@1.77.0` lazily so
 * Node ESM / Vitest never hit the upstream `es/index.js` `__dirname` bug, while still
 * allowing Rolldown (`vp pack`) to bundle the SDK cleanly into a lazy split chunk.
 */
export async function loadLarkSdk(): Promise<LarkSdkModule> {
  if (!cachedSdkPromise) {
    cachedSdkPromise = (async () => {
      // @ts-expect-error -- CJS subpath lib/index.js has no subpath .d.ts; package root provides full types.
      const mod = (await import("@larksuiteoapi/node-sdk/lib/index.js")) as {
        readonly default?: LarkSdkModule;
      };
      return (mod.default ?? mod) as LarkSdkModule;
    })();
  }
  return cachedSdkPromise;
}

export interface FeishuBotInfo {
  readonly openId?: string | undefined;
  readonly appName?: string | undefined;
}

export interface FeishuMessageReceiveEvent {
  readonly event_id?: string | undefined;
  readonly header?: { readonly event_id?: string | undefined } | undefined;
  readonly sender?:
    | {
        readonly sender_id?:
          | {
              readonly open_id?: string | undefined;
              readonly user_id?: string | undefined;
              readonly union_id?: string | undefined;
            }
          | undefined;
        readonly sender_type?: string | undefined;
      }
    | undefined;
  readonly message?:
    | {
        readonly message_id?: string | undefined;
        readonly root_id?: string | undefined;
        readonly parent_id?: string | undefined;
        readonly thread_id?: string | undefined;
        readonly chat_id?: string | undefined;
        readonly chat_type?: string | undefined;
        readonly message_type?: string | undefined;
        readonly content?: string | undefined;
        readonly mentions?:
          | ReadonlyArray<{
              readonly key?: string | undefined;
              readonly id?:
                | {
                    readonly open_id?: string | undefined;
                    readonly user_id?: string | undefined;
                  }
                | undefined;
              readonly name?: string | undefined;
            }>
          | undefined;
      }
    | undefined;
}

export interface FeishuCardActionTriggerEvent {
  readonly event_id?: string | undefined;
  readonly header?: { readonly event_id?: string | undefined } | undefined;
  readonly operator?:
    | {
        readonly open_id?: string | undefined;
        readonly user_id?: string | undefined;
      }
    | undefined;
  readonly token?: string | undefined;
  readonly action?:
    | {
        readonly value?: Record<string, unknown> | undefined;
        readonly tag?: string | undefined;
      }
    | undefined;
  readonly context?:
    | {
        readonly open_message_id?: string | undefined;
        readonly open_chat_id?: string | undefined;
      }
    | undefined;
}

export interface FeishuCardActionResponse {
  readonly toast?:
    | {
        readonly type: "info" | "success" | "warning" | "error";
        readonly content: string;
      }
    | undefined;
  readonly card?:
    | {
        readonly type: "raw";
        readonly data: Record<string, unknown>;
      }
    | undefined;
}

export interface FeishuWsHandlers {
  readonly onMessage: (event: FeishuMessageReceiveEvent) => Promise<void> | void;
  readonly onCardAction: (
    event: FeishuCardActionTriggerEvent,
  ) => Promise<FeishuCardActionResponse | void> | FeishuCardActionResponse | void;
  readonly onReady?: (() => void) | undefined;
  readonly onReconnecting?: (() => void) | undefined;
  readonly onReconnected?: (() => void) | undefined;
  readonly onError?: ((error: Error) => void) | undefined;
}

export interface FeishuWsSubscription {
  close(): Promise<void> | void;
}

export type FeishuUploadFileType = "opus" | "mp4" | "pdf" | "doc" | "xls" | "ppt" | "stream";

export interface FeishuPort {
  testConnection(signal?: AbortSignal): Promise<FeishuBotInfo>;
  probeCardKit?(signal?: AbortSignal): Promise<boolean | undefined>;
  createCard(
    cardJson: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<{ readonly cardId: string }>;
  streamCardElementContent(
    input: {
      readonly cardId: string;
      readonly elementId: string;
      readonly content: string;
      readonly sequence: number;
      readonly uuid: string;
    },
    signal?: AbortSignal,
  ): Promise<void>;
  updateCardSettings(
    input: {
      readonly cardId: string;
      readonly settings: Record<string, unknown>;
      readonly sequence: number;
      readonly uuid: string;
    },
    signal?: AbortSignal,
  ): Promise<void>;
  sendMessage(
    input: {
      readonly receiveIdType: "chat_id" | "open_id";
      readonly receiveId: string;
      readonly msgType: "text" | "interactive" | "image" | "file";
      readonly content: string;
      readonly uuid?: string | undefined;
    },
    signal?: AbortSignal,
  ): Promise<{ readonly messageId: string; readonly chatId?: string | undefined }>;
  replyMessage(
    input: {
      readonly messageId: string;
      readonly msgType: "text" | "interactive";
      readonly content: string;
      readonly replyInThread?: boolean | undefined;
      readonly uuid?: string | undefined;
    },
    signal?: AbortSignal,
  ): Promise<{ readonly messageId: string; readonly chatId?: string | undefined }>;
  patchMessage(
    input: {
      readonly messageId: string;
      readonly content: string;
    },
    signal?: AbortSignal,
  ): Promise<void>;
  uploadImage(
    bytes: Uint8Array,
    fileName: string,
    signal?: AbortSignal,
  ): Promise<{ readonly imageKey: string }>;
  uploadFile(
    bytes: Uint8Array,
    fileName: string,
    fileType: FeishuUploadFileType,
    signal?: AbortSignal,
  ): Promise<{ readonly fileKey: string }>;
  downloadMessageResource(
    input: {
      readonly messageId: string;
      readonly fileKey: string;
      readonly type: "file" | "image";
      readonly maxBytes?: number | undefined;
    },
    signal?: AbortSignal,
  ): Promise<{ readonly bytes: Uint8Array; readonly fileName?: string | undefined }>;
  startWebSocket(handlers: FeishuWsHandlers): Promise<FeishuWsSubscription>;
}

export function inferFeishuFileType(fileName: string): FeishuUploadFileType {
  const ext = NodePath.extname(fileName).toLowerCase();
  if (ext === ".opus") return "opus";
  if (ext === ".mp4") return "mp4";
  if (ext === ".pdf") return "pdf";
  if (ext === ".doc" || ext === ".docx") return "doc";
  if (ext === ".xls" || ext === ".xlsx") return "xls";
  if (ext === ".ppt" || ext === ".pptx") return "ppt";
  return "stream";
}

export function isFeishuImageFileName(fileName: string): boolean {
  const ext = NodePath.extname(fileName).toLowerCase();
  return (
    ext === ".png" ||
    ext === ".jpg" ||
    ext === ".jpeg" ||
    ext === ".gif" ||
    ext === ".webp" ||
    ext === ".bmp"
  );
}

function extractFilenameFromHeaders(headers: unknown): string | undefined {
  if (!headers || typeof headers !== "object") return undefined;
  const record = headers as Record<string, unknown>;
  const raw =
    typeof record["content-disposition"] === "string"
      ? record["content-disposition"]
      : typeof record["Content-Disposition"] === "string"
        ? record["Content-Disposition"]
        : undefined;
  if (!raw) return undefined;
  const utf8Match = /filename\*=UTF-8''([^;\r\n]+)/iu.exec(raw);
  if (utf8Match?.[1]) {
    try {
      return decodeURIComponent(utf8Match[1].trim());
    } catch {
      return utf8Match[1].trim();
    }
  }
  const plainMatch = /filename="?([^";\r\n]+)"?/iu.exec(raw);
  return plainMatch?.[1]?.trim() || undefined;
}

async function readStreamBounded(
  stream: NodeStream.Readable,
  maxBytes: number,
  signal?: AbortSignal,
): Promise<Uint8Array> {
  if (signal?.aborted) {
    stream.destroy();
    throw new WagentBridgeError("aborted", "Feishu resource download aborted.");
  }
  return new Promise<Uint8Array>((resolve, reject) => {
    const chunks: Array<NodeBuffer.Buffer> = [];
    let total = 0;
    let settled = false;

    const cleanup = () => {
      signal?.removeEventListener("abort", onAbort);
    };
    const fail = (err: unknown) => {
      if (settled) return;
      settled = true;
      cleanup();
      stream.destroy();
      reject(err);
    };
    const onAbort = () => {
      fail(new WagentBridgeError("aborted", "Feishu resource download aborted."));
    };
    signal?.addEventListener("abort", onAbort, { once: true });

    stream.on("data", (chunk: NodeBuffer.Buffer | Uint8Array | string) => {
      if (settled) return;
      const buf = NodeBuffer.Buffer.isBuffer(chunk)
        ? chunk
        : typeof chunk === "string"
          ? NodeBuffer.Buffer.from(chunk)
          : NodeBuffer.Buffer.from(chunk);
      total += buf.byteLength;
      if (total > maxBytes) {
        fail(
          new WagentBridgeError(
            "validation",
            `Feishu attachment exceeds maximum allowed size (${Math.round(maxBytes / (1024 * 1024))} MiB).`,
          ),
        );
        return;
      }
      chunks.push(buf);
    });
    stream.on("end", () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(new Uint8Array(NodeBuffer.Buffer.concat(chunks, total)));
    });
    stream.on("error", (err) => {
      fail(err);
    });
  });
}

function checkAborted(signal: AbortSignal | undefined, operation: string): void {
  if (signal?.aborted) {
    throw new WagentBridgeError("aborted", `${operation} aborted.`);
  }
}

interface InternalWsClientMethods {
  agent?: NodeHttp.Agent | NodeHttps.Agent | undefined;
  wsConfig?: {
    getWS?: (key?: string) => unknown;
  };
  pullConnectConfig: () => Promise<{
    readonly ok: boolean;
    readonly retryable?: boolean | undefined;
    readonly error?: string | undefined;
  }>;
  connect: () => Promise<boolean>;
}

export class FeishuClient implements FeishuPort {
  readonly #appId: string;
  readonly #appSecret: string;
  readonly #domain: FeishuDomain;
  readonly #domainOverride: string | undefined;
  readonly #httpInstance: AxiosInstance;
  readonly #wsHttpInstanceFactory: (() => AxiosInstance) | undefined;
  readonly #timeoutMs: number;
  readonly #safeLogger: ReturnType<typeof createSafeLarkLogger>;
  #sdkClientPromise: Promise<LarkSdkTypes.Client> | null = null;

  constructor(options: {
    readonly appId: string;
    readonly appSecret: string;
    readonly domain?: FeishuDomain | undefined;
    readonly domainOverride?: string | undefined;
    readonly httpInstance?: AxiosInstance | undefined;
    readonly wsHttpInstanceFactory?: (() => AxiosInstance) | undefined;
    readonly timeoutMs?: number | undefined;
    readonly onLog?: FeishuLogSink | undefined;
  }) {
    this.#appId = validateFeishuAppId(options.appId);
    const trimmedSecret = options.appSecret.trim();
    if (!trimmedSecret) {
      throw new FeishuApiError("validation", "Feishu App Secret is required.");
    }
    this.#appSecret = trimmedSecret;
    this.#domain = options.domain ?? "feishu";
    this.#domainOverride = options.domainOverride;
    this.#timeoutMs = options.timeoutMs ?? 30_000;
    this.#wsHttpInstanceFactory = options.wsHttpInstanceFactory;
    this.#safeLogger = createSafeLarkLogger([this.#appSecret], options.onLog);
    this.#httpInstance = options.httpInstance
      ? attachAbortSignalInterceptor(options.httpInstance)
      : createFeishuHttpInstance({ timeoutMs: this.#timeoutMs });
  }

  get httpInstance(): AxiosInstance {
    return this.#httpInstance;
  }

  async #getClient(): Promise<LarkSdkTypes.Client> {
    if (!this.#sdkClientPromise) {
      this.#sdkClientPromise = loadLarkSdk().then((lark) => {
        const domain =
          this.#domainOverride ?? (this.#domain === "lark" ? lark.Domain.Lark : lark.Domain.Feishu);
        return new lark.Client({
          appId: this.#appId,
          appSecret: this.#appSecret,
          domain,
          // Isolated per-client cache prevents cross-secret or cross-domain tenant token leakage.
          cache: new lark.DefaultCache(),
          httpInstance: this.#httpInstance,
          logger: this.#safeLogger,
          loggerLevel: lark.LoggerLevel.error,
        });
      });
    }
    return this.#sdkClientPromise;
  }

  async testConnection(signal?: AbortSignal): Promise<FeishuBotInfo> {
    checkAborted(signal, "Feishu testConnection");
    try {
      return await runWithAbortSignal(signal, async () => {
        const client = await this.#getClient();
        const raw = (await client.request({
          method: "GET",
          url: "/open-apis/bot/v3/info",
          ...(signal ? { signal } : {}),
        } as Parameters<LarkSdkTypes.Client["request"]>[0])) as {
          readonly code?: number | undefined;
          readonly msg?: string | undefined;
          readonly bot?:
            | {
                readonly open_id?: string | undefined;
                readonly app_name?: string | undefined;
              }
            | undefined;
        };
        assertFeishuOkResponse(raw, [this.#appSecret], "Feishu bot info probe");
        return {
          ...(raw.bot?.open_id ? { openId: raw.bot.open_id } : {}),
          ...(raw.bot?.app_name ? { appName: raw.bot.app_name } : {}),
        };
      });
    } catch (error) {
      throw toFeishuApiError(error, [this.#appSecret], "Feishu bot info probe failed", signal);
    }
  }

  /**
   * Probes CardKit permission without allocating a card; returns `false` on explicit denial,
   * `true` only on CardKit success or CardKit payload/schema error (`2007xx` / `3003xxxxx`,
   * HTTP < 500), else `undefined`.
   */
  async probeCardKit(signal?: AbortSignal): Promise<boolean | undefined> {
    checkAborted(signal, "Feishu probeCardKit");
    try {
      await this.createCard({}, signal);
      return true;
    } catch (error) {
      if (signal?.aborted || isAxiosCanceledError(error)) {
        throw new WagentBridgeError("aborted", "Feishu probeCardKit aborted.");
      }
      if (isCardKitPermissionError(error)) {
        return false;
      }
      const isCardKitSchemaError =
        error instanceof FeishuApiError &&
        error.code === "api_error" &&
        (error.statusCode === undefined || (error.statusCode >= 200 && error.statusCode < 500)) &&
        error.apiCode !== undefined &&
        ((error.apiCode >= 200_700 && error.apiCode < 200_800) ||
          (error.apiCode >= 300_300_000 && error.apiCode < 300_400_000));
      if (isCardKitSchemaError) {
        return true;
      }
      return undefined;
    }
  }

  async createCard(
    cardJson: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<{ readonly cardId: string }> {
    checkAborted(signal, "Feishu createCard");
    try {
      return await runWithAbortSignal(signal, async () => {
        const client = await this.#getClient();
        const res = await client.cardkit.v1.card.create({
          data: {
            type: "card_json",
            data: JSON.stringify(cardJson),
          },
        });
        assertFeishuOkResponse(res, [this.#appSecret], "CardKit card.create");
        const cardId = res.data?.card_id?.trim();
        if (!cardId) {
          throw new FeishuApiError("api_error", "CardKit card.create did not return a card_id.");
        }
        return { cardId };
      });
    } catch (error) {
      throw toFeishuApiError(error, [this.#appSecret], "CardKit card.create failed", signal);
    }
  }

  async streamCardElementContent(
    input: {
      readonly cardId: string;
      readonly elementId: string;
      readonly content: string;
      readonly sequence: number;
      readonly uuid: string;
    },
    signal?: AbortSignal,
  ): Promise<void> {
    checkAborted(signal, "Feishu streamCardElementContent");
    try {
      await runWithAbortSignal(signal, async () => {
        const client = await this.#getClient();
        const res = await client.cardkit.v1.cardElement.content({
          path: {
            card_id: input.cardId,
            element_id: input.elementId,
          },
          data: {
            content: input.content,
            sequence: input.sequence,
            uuid: input.uuid,
          },
        });
        assertFeishuOkResponse(res, [this.#appSecret], "CardKit cardElement.content");
      });
    } catch (error) {
      throw toFeishuApiError(
        error,
        [this.#appSecret],
        "CardKit cardElement.content failed",
        signal,
      );
    }
  }

  async updateCardSettings(
    input: {
      readonly cardId: string;
      readonly settings: Record<string, unknown>;
      readonly sequence: number;
      readonly uuid: string;
    },
    signal?: AbortSignal,
  ): Promise<void> {
    checkAborted(signal, "Feishu updateCardSettings");
    try {
      await runWithAbortSignal(signal, async () => {
        const client = await this.#getClient();
        const res = await client.cardkit.v1.card.settings({
          path: {
            card_id: input.cardId,
          },
          data: {
            settings: JSON.stringify(input.settings),
            sequence: input.sequence,
            uuid: input.uuid,
          },
        });
        assertFeishuOkResponse(res, [this.#appSecret], "CardKit card.settings");
      });
    } catch (error) {
      throw toFeishuApiError(error, [this.#appSecret], "CardKit card.settings failed", signal);
    }
  }

  async sendMessage(
    input: {
      readonly receiveIdType: "chat_id" | "open_id";
      readonly receiveId: string;
      readonly msgType: "text" | "interactive" | "image" | "file";
      readonly content: string;
      readonly uuid?: string | undefined;
    },
    signal?: AbortSignal,
  ): Promise<{ readonly messageId: string; readonly chatId?: string | undefined }> {
    checkAborted(signal, "Feishu sendMessage");
    try {
      return await runWithAbortSignal(signal, async () => {
        const client = await this.#getClient();
        const res = await client.im.v1.message.create({
          params: {
            receive_id_type: input.receiveIdType,
          },
          data: {
            receive_id: input.receiveId,
            msg_type: input.msgType,
            content: input.content,
            ...(input.uuid ? { uuid: input.uuid } : {}),
          },
        });
        assertFeishuOkResponse(res, [this.#appSecret], "Feishu im.message.create");
        const messageId = res.data?.message_id?.trim();
        if (!messageId) {
          throw new FeishuApiError(
            "api_error",
            "Feishu im.message.create did not return message_id.",
          );
        }
        return {
          messageId,
          ...(res.data?.chat_id ? { chatId: res.data.chat_id } : {}),
        };
      });
    } catch (error) {
      throw toFeishuApiError(error, [this.#appSecret], "Feishu im.message.create failed", signal);
    }
  }

  async replyMessage(
    input: {
      readonly messageId: string;
      readonly msgType: "text" | "interactive";
      readonly content: string;
      readonly replyInThread?: boolean | undefined;
      readonly uuid?: string | undefined;
    },
    signal?: AbortSignal,
  ): Promise<{ readonly messageId: string; readonly chatId?: string | undefined }> {
    checkAborted(signal, "Feishu replyMessage");
    try {
      return await runWithAbortSignal(signal, async () => {
        const client = await this.#getClient();
        const res = await client.im.v1.message.reply({
          path: {
            message_id: input.messageId,
          },
          data: {
            msg_type: input.msgType,
            content: input.content,
            ...(input.replyInThread !== undefined ? { reply_in_thread: input.replyInThread } : {}),
            ...(input.uuid ? { uuid: input.uuid } : {}),
          },
        });
        assertFeishuOkResponse(res, [this.#appSecret], "Feishu im.message.reply");
        const messageId = res.data?.message_id?.trim();
        if (!messageId) {
          throw new FeishuApiError(
            "api_error",
            "Feishu im.message.reply did not return message_id.",
          );
        }
        return {
          messageId,
          ...(res.data?.chat_id ? { chatId: res.data.chat_id } : {}),
        };
      });
    } catch (error) {
      throw toFeishuApiError(error, [this.#appSecret], "Feishu im.message.reply failed", signal);
    }
  }

  async patchMessage(
    input: {
      readonly messageId: string;
      readonly content: string;
    },
    signal?: AbortSignal,
  ): Promise<void> {
    checkAborted(signal, "Feishu patchMessage");
    try {
      await runWithAbortSignal(signal, async () => {
        const client = await this.#getClient();
        const res = await client.im.v1.message.patch({
          path: {
            message_id: input.messageId,
          },
          data: {
            content: input.content,
          },
        });
        assertFeishuOkResponse(res, [this.#appSecret], "Feishu im.message.patch");
      });
    } catch (error) {
      throw toFeishuApiError(error, [this.#appSecret], "Feishu im.message.patch failed", signal);
    }
  }

  async uploadImage(
    bytes: Uint8Array,
    _fileName: string,
    signal?: AbortSignal,
  ): Promise<{ readonly imageKey: string }> {
    checkAborted(signal, "Feishu uploadImage");
    if (bytes.byteLength === 0) {
      throw new FeishuApiError("validation", "Cannot upload an empty image to Feishu.");
    }
    if (bytes.byteLength > FEISHU_MAX_UPLOAD_FILE_BYTES) {
      throw new FeishuApiError("validation", "Image exceeds Feishu 30 MiB upload limit.");
    }
    try {
      return await runWithAbortSignal(signal, async () => {
        const client = await this.#getClient();
        const res = await client.im.v1.image.create({
          data: {
            image_type: "message",
            image: NodeBuffer.Buffer.from(bytes),
          },
        });
        const imageKey = res?.image_key?.trim();
        if (!imageKey) {
          throw new FeishuApiError("api_error", "Feishu im.image.create did not return image_key.");
        }
        return { imageKey };
      });
    } catch (error) {
      throw toFeishuApiError(error, [this.#appSecret], "Feishu im.image.create failed", signal);
    }
  }

  async uploadFile(
    bytes: Uint8Array,
    fileName: string,
    fileType: FeishuUploadFileType,
    signal?: AbortSignal,
  ): Promise<{ readonly fileKey: string }> {
    checkAborted(signal, "Feishu uploadFile");
    if (bytes.byteLength === 0) {
      throw new FeishuApiError("validation", "Cannot upload an empty file to Feishu.");
    }
    if (bytes.byteLength > FEISHU_MAX_UPLOAD_FILE_BYTES) {
      throw new FeishuApiError("validation", "File exceeds Feishu 30 MiB upload limit.");
    }
    try {
      return await runWithAbortSignal(signal, async () => {
        const client = await this.#getClient();
        const res = await client.im.v1.file.create({
          data: {
            file_type: fileType,
            file_name: fileName,
            file: NodeBuffer.Buffer.from(bytes),
          },
        });
        const fileKey = res?.file_key?.trim();
        if (!fileKey) {
          throw new FeishuApiError("api_error", "Feishu im.file.create did not return file_key.");
        }
        return { fileKey };
      });
    } catch (error) {
      throw toFeishuApiError(error, [this.#appSecret], "Feishu im.file.create failed", signal);
    }
  }

  async downloadMessageResource(
    input: {
      readonly messageId: string;
      readonly fileKey: string;
      readonly type: "file" | "image";
      readonly maxBytes?: number | undefined;
    },
    signal?: AbortSignal,
  ): Promise<{ readonly bytes: Uint8Array; readonly fileName?: string | undefined }> {
    checkAborted(signal, "Feishu downloadMessageResource");
    const maxBytes = input.maxBytes ?? FEISHU_MAX_INBOUND_RESOURCE_BYTES;
    try {
      return await runWithAbortSignal(signal, async () => {
        const client = await this.#getClient();
        const res = await client.im.v1.messageResource.get({
          path: {
            message_id: input.messageId,
            file_key: input.fileKey,
          },
          params: {
            type: input.type,
          },
        });
        const stream = res.getReadableStream();
        const bytes = await readStreamBounded(stream, maxBytes, signal);
        const fileName = extractFilenameFromHeaders(res.headers);
        return {
          bytes,
          ...(fileName ? { fileName } : {}),
        };
      });
    } catch (error) {
      if (error instanceof WagentBridgeError) throw error;
      throw toFeishuApiError(error, [this.#appSecret], "Feishu messageResource.get failed", signal);
    }
  }

  async startWebSocket(handlers: FeishuWsHandlers): Promise<FeishuWsSubscription> {
    const lark = await loadLarkSdk();
    const domain =
      this.#domainOverride ?? (this.#domain === "lark" ? lark.Domain.Lark : lark.Domain.Feishu);

    const wsAbort = new AbortController();
    let closed = false;
    let closePromise: Promise<void> | null = null;
    const inFlightOps = new Set<Promise<unknown>>();

    const eventDispatcher = new lark.EventDispatcher({
      logger: this.#safeLogger,
      loggerLevel: lark.LoggerLevel.error,
    });
    eventDispatcher.register({
      "im.message.receive_v1": async (data: unknown) => {
        if (closed) return undefined;
        await handlers.onMessage(data as FeishuMessageReceiveEvent);
      },
      "card.action.trigger": async (data: unknown) => {
        if (closed) return undefined;
        return await handlers.onCardAction(data as FeishuCardActionTriggerEvent);
      },
    } as Record<string, (data: unknown) => Promise<unknown>>);

    const wsHttpInstance = this.#wsHttpInstanceFactory
      ? this.#wsHttpInstanceFactory()
      : createFeishuHttpInstance({ timeoutMs: 20_000 });
    wsHttpInstance.interceptors.request.use((config: InternalAxiosRequestConfig) => {
      if (closed || wsAbort.signal.aborted) {
        throw new WagentBridgeError("aborted", "Feishu WS endpoint request aborted.");
      }
      config.signal = composeAbortSignals(config.signal as AbortSignal | undefined, wsAbort.signal);
      return config;
    });

    const wsClient = new lark.WSClient({
      appId: this.#appId,
      appSecret: this.#appSecret,
      domain,
      httpInstance: wsHttpInstance,
      logger: this.#safeLogger,
      loggerLevel: lark.LoggerLevel.error,
      autoReconnect: true,
      handshakeTimeoutMs: 15_000,
      wsConfig: { pingTimeout: 10 },
      onReady: () => {
        if (closed) return;
        handlers.onReady?.();
      },
      onReconnecting: () => {
        if (closed) return;
        handlers.onReconnecting?.();
      },
      onReconnected: () => {
        if (closed) return;
        handlers.onReconnected?.();
      },
      onError: (err: unknown) => {
        if (closed) return;
        const message = redactFeishuSecrets(
          err instanceof Error ? err.message : String(err ?? "Feishu WebSocket error"),
          [this.#appSecret],
        );
        handlers.onError?.(new Error(message));
      },
    } as ConstructorParameters<typeof LarkSdkTypes.WSClient>[0]);

    // Guard both async boundaries (`pullConnectConfig` and `connect`) so an in-flight pull or
    // TCP/TLS handshake can NEVER block close() or leave a live socket after close().
    const internalWs = wsClient as unknown as InternalWsClientMethods;
    const origPull = internalWs.pullConnectConfig.bind(wsClient);
    const origConnect = internalWs.connect.bind(wsClient);
    let activeHandshakeAgent: NodeHttp.Agent | NodeHttps.Agent | null = null;

    const destroyActiveHandshakeAgent = () => {
      const agent = activeHandshakeAgent;
      activeHandshakeAgent = null;
      if (agent) {
        try {
          agent.destroy();
        } catch {
          // Best-effort abort of in-flight TCP/TLS handshake socket.
        }
      }
    };

    internalWs.pullConnectConfig = () => {
      if (closed || wsAbort.signal.aborted) {
        return Promise.resolve({ ok: false, retryable: false, error: "closed" });
      }
      const p = origPull().then((res) =>
        closed || wsAbort.signal.aborted ? { ok: false, retryable: false, error: "closed" } : res,
      );
      inFlightOps.add(p);
      void p.finally(() => {
        inFlightOps.delete(p);
      });
      return p;
    };

    internalWs.connect = () => {
      if (closed || wsAbort.signal.aborted) {
        return Promise.resolve(false);
      }
      destroyActiveHandshakeAgent();
      const connectUrlRaw = internalWs.wsConfig?.getWS?.("connectUrl");
      const isSecureWs = typeof connectUrlRaw === "string" && connectUrlRaw.startsWith("wss:");
      const handshakeAgent = isSecureWs
        ? new NodeHttps.Agent({ keepAlive: false })
        : new NodeHttp.Agent({ keepAlive: false });
      activeHandshakeAgent = handshakeAgent;
      internalWs.agent = handshakeAgent;

      const rawConnect = origConnect().then((ok) => {
        if (activeHandshakeAgent === handshakeAgent) {
          activeHandshakeAgent = null;
        }
        if (ok && (closed || wsAbort.signal.aborted)) {
          wsClient.close({ force: true });
          return false;
        }
        return ok;
      });
      const abortConnect = new Promise<boolean>((resolve) => {
        const onAbort = () => {
          destroyActiveHandshakeAgent();
          resolve(false);
        };
        if (wsAbort.signal.aborted) {
          onAbort();
          return;
        }
        wsAbort.signal.addEventListener("abort", onAbort, { once: true });
        void rawConnect.finally(() => {
          wsAbort.signal.removeEventListener("abort", onAbort);
        });
      });

      const raced = Promise.race([rawConnect, abortConnect]);
      inFlightOps.add(raced);
      void raced.finally(() => {
        inFlightOps.delete(raced);
      });
      return raced;
    };

    await wsClient.start({ eventDispatcher });

    return {
      close: async () => {
        if (!closePromise) {
          closed = true;
          wsAbort.abort();
          destroyActiveHandshakeAgent();
          wsClient.close({ force: true });
          closePromise = (async () => {
            if (inFlightOps.size > 0) {
              await Promise.race([
                Promise.allSettled(inFlightOps),
                new Promise<void>((resolve) => {
                  const timer = setTimeout(resolve, 250);
                  timer.unref?.();
                }),
              ]);
            }
            destroyActiveHandshakeAgent();
            wsClient.close({ force: true });
          })();
        }
        await closePromise;
      },
    };
  }
}
