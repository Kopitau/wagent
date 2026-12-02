import * as NetAddress from "effect/net/NetAddress";
import * as Result from "effect/Result";
import type * as Electron from "electron";

// `*://` matches only http and https, so WebSocket schemes are listed separately.
const REMOTE_REQUEST_URL_PATTERNS = ["http://*/*", "https://*/*", "ws://*/*", "wss://*/*"];

export interface MainWindowRequestHeaderPolicy {
  readonly desktopOrigin: string;
  readonly mainWebContentsId: number;
  readonly isTrustedWebContentsId?: ((webContentsId: number) => boolean) | undefined;
  readonly clerkFrontendApiHostname?: string | undefined;
  readonly devServerOrigin?: string | undefined;
  readonly isDevelopment: boolean;
}

export interface MainWindowRequestHeaderDetails {
  readonly url: string;
  readonly webContentsId?: number | undefined;
  readonly frame?: { readonly parent: unknown } | null | undefined;
  readonly requestHeaders: Record<string, string>;
}

function normalizeHostname(hostname: string): string {
  return hostname
    .toLowerCase()
    .replace(/^\[(.*)\]$/, "$1")
    .replace(/\.$/, "");
}

function isLoopbackHostname(hostname: string): boolean {
  return (
    hostname === "localhost" ||
    hostname.endsWith(".localhost") ||
    Result.match(NetAddress.ipFromString(hostname), {
      onSuccess: NetAddress.isLoopback,
      onFailure: () => false,
    })
  );
}

function toHttpOrigin(url: URL): string {
  if (url.protocol === "ws:") {
    return `http://${url.host}`;
  }
  if (url.protocol === "wss:") {
    return `https://${url.host}`;
  }
  return url.origin;
}

function isSubframe(details: MainWindowRequestHeaderDetails): boolean {
  try {
    return details.frame != null && details.frame.parent !== null;
  } catch {
    return true;
  }
}

function hasExactDesktopOriginHeader(
  requestHeaders: Record<string, string>,
  desktopOrigin: string,
): boolean {
  let matched = false;
  for (const [name, value] of Object.entries(requestHeaders)) {
    if (name.toLowerCase() !== "origin") continue;
    if (value !== desktopOrigin) return false;
    matched = true;
  }
  return matched;
}

function shouldPreserveOriginHeader(policy: MainWindowRequestHeaderPolicy, url: URL): boolean {
  const hostname = normalizeHostname(url.hostname);
  if (
    policy.clerkFrontendApiHostname !== undefined &&
    hostname === normalizeHostname(policy.clerkFrontendApiHostname)
  ) {
    return true;
  }
  if (!policy.isDevelopment) return false;
  if (policy.devServerOrigin !== undefined && toHttpOrigin(url) === policy.devServerOrigin) {
    return true;
  }
  return isLoopbackHostname(hostname);
}

/**
 * Strips Electron's synthetic `Origin` (`t3code://app`) and `Sec-Fetch-*` headers on outbound
 * main-window requests so origin-checking reverse proxies treat Desktop like native T3 clients.
 */
export function stripDesktopOriginHeaders(
  policy: MainWindowRequestHeaderPolicy,
  details: MainWindowRequestHeaderDetails,
): Record<string, string> | undefined {
  if (details.webContentsId === undefined) return undefined;
  const trustedSender =
    details.webContentsId === policy.mainWebContentsId ||
    policy.isTrustedWebContentsId?.(details.webContentsId) === true;
  if (!trustedSender) return undefined;
  if (isSubframe(details)) return undefined;
  if (!hasExactDesktopOriginHeader(details.requestHeaders, policy.desktopOrigin)) {
    return undefined;
  }

  const parsedUrl = URL.parse(details.url);
  if (parsedUrl === null || shouldPreserveOriginHeader(policy, parsedUrl)) {
    return undefined;
  }

  const nextHeaders: Record<string, string> = {};
  for (const [name, value] of Object.entries(details.requestHeaders)) {
    const lowerName = name.toLowerCase();
    if (lowerName === "origin" || lowerName.startsWith("sec-fetch-")) continue;
    nextHeaders[name] = value;
  }
  return nextHeaders;
}

interface SessionHeaderRegistry {
  readonly webContentsIds: Set<number>;
  policy: Omit<MainWindowRequestHeaderPolicy, "mainWebContentsId" | "isTrustedWebContentsId">;
}

const sessionRegistries = new WeakMap<
  Pick<Electron.Session, "webRequest">,
  SessionHeaderRegistry
>();

/**
 * Registers a trusted app window's `webContentsId` on `session.webRequest.onBeforeSendHeaders`
 * so multiple top-level app windows (T3 Code main window + Wagent window) share the single
 * Electron session listener without overwriting or prematurely detaching each other.
 */
export function registerTrustedWindowRemoteRequestHeaders(
  session: Pick<Electron.Session, "webRequest">,
  policy: MainWindowRequestHeaderPolicy,
): () => void {
  let registry = sessionRegistries.get(session);
  if (registry === undefined) {
    const webContentsIds = new Set<number>([policy.mainWebContentsId]);
    registry = {
      webContentsIds,
      policy: {
        desktopOrigin: policy.desktopOrigin,
        clerkFrontendApiHostname: policy.clerkFrontendApiHostname,
        devServerOrigin: policy.devServerOrigin,
        isDevelopment: policy.isDevelopment,
      },
    };
    sessionRegistries.set(session, registry);
    session.webRequest.onBeforeSendHeaders(
      { urls: REMOTE_REQUEST_URL_PATTERNS },
      (details, callback) => {
        const active = sessionRegistries.get(session);
        if (active === undefined) {
          callback({});
          return;
        }
        const requestHeaders = stripDesktopOriginHeaders(
          {
            ...active.policy,
            mainWebContentsId: -1,
            isTrustedWebContentsId: (id) => active.webContentsIds.has(id),
          },
          details,
        );
        callback(requestHeaders === undefined ? {} : { requestHeaders });
      },
    );
  } else {
    registry.webContentsIds.add(policy.mainWebContentsId);
    registry.policy = {
      desktopOrigin: policy.desktopOrigin,
      clerkFrontendApiHostname: policy.clerkFrontendApiHostname,
      devServerOrigin: policy.devServerOrigin,
      isDevelopment: policy.isDevelopment,
    };
  }

  let detached = false;
  return () => {
    if (detached) return;
    detached = true;
    const active = sessionRegistries.get(session);
    if (active === undefined) return;
    active.webContentsIds.delete(policy.mainWebContentsId);
    if (active.webContentsIds.size === 0) {
      sessionRegistries.delete(session);
      session.webRequest.onBeforeSendHeaders(null);
    }
  };
}

export function installMainWindowRemoteRequestHeaderPolicy(
  session: Pick<Electron.Session, "webRequest">,
  policy: MainWindowRequestHeaderPolicy,
): () => void {
  return registerTrustedWindowRemoteRequestHeaders(session, policy);
}
