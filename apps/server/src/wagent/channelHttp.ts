// @effect-diagnostics nodeBuiltinImport:off -- Uses createRequire("undici") matching outboundHttp.ts so CLI/sidecar bundles share one undici instance with allowH2:false.
import * as NodeModule from "node:module";

import type { DirectApiFetchFn } from "@t3tools/wagent-bridge";
import { WagentBridgeError } from "@t3tools/wagent-bridge";
import type * as Undici from "undici";

const requireUndici = NodeModule.createRequire(import.meta.url);

const DEFAULT_CHANNEL_POLL_TIMEOUT_SEC = 25;
export const DEFAULT_CHANNEL_HTTP_TIMEOUT_MS = (DEFAULT_CHANNEL_POLL_TIMEOUT_SEC + 15) * 1000;
const DEFAULT_CONNECT_TIMEOUT_MS = 10_000;

export interface WagentUndiciFetchHandle {
  readonly fetchDirectApi: DirectApiFetchFn;
  readonly fetchChannel: typeof fetch;
  readonly close: () => Promise<void>;
}

/**
 * Validates that a channel/API proxy URL uses http:// or https:// (rejects socks5:// explicitly
 * because undici.ProxyAgent only supports HTTP/HTTPS proxies).
 */
export function validateHttpProxyUrl(rawProxyUrl: string | undefined): string | null {
  const trimmed = rawProxyUrl?.trim() ?? "";
  if (!trimmed) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new WagentBridgeError("validation", "Proxy URL must be a valid http:// or https:// URL.");
  }
  if (parsed.protocol === "socks5:") {
    throw new WagentBridgeError(
      "validation",
      "IM and Direct API channels do not support socks5:// proxy; configure an http:// or https:// proxy.",
    );
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new WagentBridgeError(
      "validation",
      `Unsupported proxy protocol '${parsed.protocol}'; use http:// or https://.`,
    );
  }
  return trimmed;
}

/**
 * Creates a same-module undici fetch + dispatcher pair with `allowH2: false`
 * (avoiding idle HTTP/2 teardown crashes), separate channel long-poll timeouts `(poll+15)*1000`,
 * and automatic NO_PROXY for loopback Direct API targets.
 */
export function createWagentUndiciFetch(options?: {
  readonly proxyUrl?: string | undefined;
  readonly timeoutMs?: number | undefined;
  readonly channelTimeoutMs?: number | undefined;
  readonly connectTimeoutMs?: number | undefined;
}): WagentUndiciFetchHandle {
  const proxyUri = validateHttpProxyUrl(options?.proxyUrl);
  const directApiTimeoutMs = Math.max(5_000, Math.floor(options?.timeoutMs ?? 120_000));
  const channelTimeoutMs = Math.max(
    5_000,
    Math.floor(options?.channelTimeoutMs ?? DEFAULT_CHANNEL_HTTP_TIMEOUT_MS),
  );
  const connectTimeoutMs = Math.max(
    1_000,
    Math.floor(options?.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS),
  );

  const undici = requireUndici("undici") as typeof Undici;

  const makeDirect = (timeout: number) =>
    new undici.Agent({
      allowH2: false,
      headersTimeout: timeout,
      bodyTimeout: timeout,
      connect: { timeout: connectTimeoutMs },
    });

  const makeProxy = (timeout: number) =>
    proxyUri
      ? new undici.ProxyAgent({
          uri: proxyUri,
          allowH2: false,
          // ProxyAgent's connector forces h2 and ignores allowH2; override with HTTP/1.1 Pool.
          clientFactory: (origin) => new undici.Pool(origin, { allowH2: false }),
          headersTimeout: timeout,
          bodyTimeout: timeout,
          connect: { timeout: connectTimeoutMs },
        })
      : null;

  const apiDirectAgent = makeDirect(directApiTimeoutMs);
  const apiProxyAgent = makeProxy(directApiTimeoutMs);
  const channelDirectAgent =
    channelTimeoutMs === directApiTimeoutMs ? apiDirectAgent : makeDirect(channelTimeoutMs);
  const channelProxyAgent =
    channelTimeoutMs === directApiTimeoutMs ? apiProxyAgent : makeProxy(channelTimeoutMs);

  const invoke = (
    input: string | URL | Request,
    init: RequestInit | undefined,
    dispatcher: Undici.Dispatcher,
  ): Promise<Response> =>
    undici.fetch(input as Undici.RequestInfo, {
      ...(init as Undici.RequestInit | undefined),
      dispatcher,
    }) as unknown as Promise<Response>;

  return {
    fetchDirectApi: (url, init, meta) =>
      invoke(url, init, !meta.isLoopback && apiProxyAgent ? apiProxyAgent : apiDirectAgent),
    fetchChannel: ((input: string | URL | Request, init?: RequestInit) =>
      invoke(input, init, channelProxyAgent ?? channelDirectAgent)) as typeof fetch,
    close: async () => {
      const unique = new Set<Undici.Dispatcher>([apiDirectAgent, channelDirectAgent]);
      if (apiProxyAgent) unique.add(apiProxyAgent);
      if (channelProxyAgent) unique.add(channelProxyAgent);
      await Promise.allSettled([...unique].map((agent) => agent.close()));
    },
  };
}
