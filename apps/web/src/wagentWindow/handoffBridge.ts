import type {
  DesktopMainActiveContext,
  DesktopWagentHandoffAck,
  DesktopWagentHandoffRequest,
} from "@t3tools/contracts";
import { msg } from "gt-react";
import { useSyncExternalStore } from "react";

import { m } from "~/i18n/messages";

const HANDOFF_CHANNEL_NAME = "t3:wagent-handoff:v1";

type HandoffWireMessage =
  | { readonly type: "main-context"; readonly context: DesktopMainActiveContext | null }
  | { readonly type: "query-main-context" }
  | { readonly type: "handoff-request"; readonly request: DesktopWagentHandoffRequest }
  | { readonly type: "handoff-ack"; readonly ack: DesktopWagentHandoffAck };

let currentMainContext: DesktopMainActiveContext | null = null;
const contextListeners = new Set<() => void>();
const handoffHandlers = new Set<
  (request: DesktopWagentHandoffRequest) => Promise<DesktopWagentHandoffAck>
>();
const pendingWebAcks = new Map<
  string,
  {
    readonly resolve: (ack: DesktopWagentHandoffAck) => void;
    readonly timer: ReturnType<typeof setTimeout>;
  }
>();

let bridgeInitialized = false;
let channel: BroadcastChannel | null = null;

function notifyContextListeners() {
  for (const listener of contextListeners) {
    listener();
  }
}

function setMainContextInternal(next: DesktopMainActiveContext | null) {
  if (
    currentMainContext?.environmentId === next?.environmentId &&
    currentMainContext?.projectId === next?.projectId &&
    currentMainContext?.projectTitle === next?.projectTitle &&
    currentMainContext?.threadId === next?.threadId &&
    currentMainContext?.threadTitle === next?.threadTitle
  ) {
    return;
  }
  currentMainContext = next;
  notifyContextListeners();
}

function ensureBridgeInitialized() {
  if (bridgeInitialized || typeof window === "undefined") return;
  bridgeInitialized = true;

  const bridge = window.desktopBridge;
  if (bridge?.getMainActiveContext) {
    void bridge
      .getMainActiveContext()
      .then((ctx) => {
        if (ctx) {
          setMainContextInternal(ctx);
        }
      })
      .catch(() => undefined);
  }
  if (bridge?.onMainActiveContext) {
    bridge.onMainActiveContext((ctx) => {
      setMainContextInternal(ctx);
    });
  }

  if (typeof BroadcastChannel !== "undefined") {
    try {
      channel = new BroadcastChannel(HANDOFF_CHANNEL_NAME);
      channel.addEventListener("message", (event: MessageEvent<unknown>) => {
        const msg = event.data as HandoffWireMessage | null;
        if (!msg || typeof msg.type !== "string") return;

        if (msg.type === "main-context") {
          setMainContextInternal(msg.context);
          return;
        }
        if (msg.type === "query-main-context") {
          if (handoffHandlers.size > 0 && currentMainContext !== null) {
            postToBroadcastChannel(channel, {
              type: "main-context",
              context: currentMainContext,
            });
          }
          return;
        }
        if (msg.type === "handoff-ack") {
          const waiter = pendingWebAcks.get(msg.ack.handoffId);
          if (waiter) {
            clearTimeout(waiter.timer);
            pendingWebAcks.delete(msg.ack.handoffId);
            waiter.resolve(msg.ack);
          }
          return;
        }
        if (msg.type === "handoff-request") {
          for (const handler of handoffHandlers) {
            void handler(msg.request).then((ack) => {
              try {
                postToBroadcastChannel(channel, {
                  type: "handoff-ack",
                  ack,
                });
              } catch {
                // Ignore closed channel
              }
            });
            break;
          }
        }
      });
      postToBroadcastChannel(channel, { type: "query-main-context" });
    } catch {
      channel = null;
    }
  }
}

function postToBroadcastChannel(
  target: BroadcastChannel | null,
  payload: HandoffWireMessage,
): void {
  // oxlint-disable-next-line unicorn/require-post-message-target-origin -- BroadcastChannel.postMessage takes 1 argument
  target?.postMessage(payload);
}

function subscribeMainContext(listener: () => void): () => void {
  ensureBridgeInitialized();
  contextListeners.add(listener);
  return () => {
    contextListeners.delete(listener);
  };
}

function getMainContextSnapshot(): DesktopMainActiveContext | null {
  ensureBridgeInitialized();
  return currentMainContext;
}

export function useMainActiveContext(): DesktopMainActiveContext | null {
  return useSyncExternalStore(subscribeMainContext, getMainContextSnapshot, getMainContextSnapshot);
}

export function publishMainActiveContext(context: DesktopMainActiveContext | null): void {
  ensureBridgeInitialized();
  setMainContextInternal(context);
  if (typeof window !== "undefined" && window.desktopBridge?.reportMainActiveContext) {
    void window.desktopBridge.reportMainActiveContext(context).catch(() => undefined);
  }
  try {
    postToBroadcastChannel(channel, {
      type: "main-context",
      context,
    });
  } catch {
    // Ignore closed channel
  }
}

export function subscribeIncomingHandoffs(
  handler: (request: DesktopWagentHandoffRequest) => Promise<DesktopWagentHandoffAck>,
): () => void {
  ensureBridgeInitialized();
  handoffHandlers.add(handler);

  const bridge = typeof window !== "undefined" ? window.desktopBridge : undefined;
  let disposeDesktop = () => {};
  if (bridge?.onHandoff) {
    disposeDesktop = bridge.onHandoff((request) => {
      void handler(request).then((ack) => {
        if (bridge.ackHandoff) {
          void bridge.ackHandoff(ack).catch(() => undefined);
        }
      });
    });
  }
  if (bridge?.setHandoffReady) {
    void bridge.setHandoffReady(true).catch(() => undefined);
  }

  return () => {
    handoffHandlers.delete(handler);
    disposeDesktop();
    if (handoffHandlers.size === 0 && bridge?.setHandoffReady) {
      void bridge.setHandoffReady(false).catch(() => undefined);
    }
  };
}

export async function dispatchHandoffToMainWindow(
  request: DesktopWagentHandoffRequest,
): Promise<DesktopWagentHandoffAck> {
  ensureBridgeInitialized();
  const bridge = typeof window !== "undefined" ? window.desktopBridge : undefined;
  if (bridge?.handoffToMain) {
    return bridge.handoffToMain(request);
  }

  if (channel) {
    return new Promise<DesktopWagentHandoffAck>((resolve) => {
      const timer = setTimeout(() => {
        pendingWebAcks.delete(request.handoffId);
        resolve({
          handoffId: request.handoffId,
          ok: false,
          error: m(
            msg(
              "T3 Code main window did not respond. Ensure T3 Code is open in another tab or window.",
            ),
          ),
        });
      }, 3_500);
      pendingWebAcks.set(request.handoffId, { resolve, timer });
      try {
        postToBroadcastChannel(channel, {
          type: "handoff-request",
          request,
        });
      } catch (cause) {
        clearTimeout(timer);
        pendingWebAcks.delete(request.handoffId);
        resolve({
          handoffId: request.handoffId,
          ok: false,
          error: cause instanceof Error ? cause.message : String(cause),
        });
      }
    });
  }

  return {
    handoffId: request.handoffId,
    ok: false,
    error: m(msg("Cross-window handoff channel is unavailable in this browser.")),
  };
}
