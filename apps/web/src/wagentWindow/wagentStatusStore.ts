import type { DesktopWagentStatusPayload, WagentBridgeStatusKind } from "@t3tools/contracts";
import { useSyncExternalStore } from "react";

const STATUS_CHANNEL_NAME = "t3:wagent-status:v1";

let currentStatus: DesktopWagentStatusPayload = {
  state: "idle",
  pendingApprovals: 0,
  activeTasks: 0,
  updatedAt: "",
};

const listeners = new Set<() => void>();
let initialized = false;
let broadcastChannel: BroadcastChannel | null = null;

function notifyListeners() {
  for (const listener of listeners) {
    listener();
  }
}

function setStatusInternal(next: DesktopWagentStatusPayload) {
  if (
    currentStatus.state === next.state &&
    currentStatus.pendingApprovals === next.pendingApprovals &&
    currentStatus.activeTasks === next.activeTasks &&
    currentStatus.label === next.label
  ) {
    return;
  }
  currentStatus = next;
  notifyListeners();
}

function ensureInitialized() {
  if (initialized || typeof window === "undefined") return;
  initialized = true;

  const bridge = window.desktopBridge;
  if (bridge?.getWagentStatus) {
    void bridge
      .getWagentStatus()
      .then((initial) => {
        if (initial) {
          setStatusInternal(initial);
        }
      })
      .catch(() => undefined);
  }
  if (bridge?.onWagentStatus) {
    bridge.onWagentStatus((incoming) => {
      setStatusInternal(incoming);
    });
  }

  if (typeof BroadcastChannel !== "undefined") {
    try {
      broadcastChannel = new BroadcastChannel(STATUS_CHANNEL_NAME);
      broadcastChannel.addEventListener("message", (event: MessageEvent<unknown>) => {
        const data = event.data as Partial<DesktopWagentStatusPayload> | null;
        if (data && typeof data.state === "string") {
          setStatusInternal({
            state: data.state as WagentBridgeStatusKind,
            pendingApprovals: typeof data.pendingApprovals === "number" ? data.pendingApprovals : 0,
            activeTasks: typeof data.activeTasks === "number" ? data.activeTasks : 0,
            ...(typeof data.label === "string" ? { label: data.label } : {}),
            updatedAt: typeof data.updatedAt === "string" ? data.updatedAt : "",
          });
        }
      });
    } catch {
      broadcastChannel = null;
    }
  }
}

function subscribe(listener: () => void): () => void {
  ensureInitialized();
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function getSnapshot(): DesktopWagentStatusPayload {
  ensureInitialized();
  return currentStatus;
}

export function useCrossWindowWagentStatus(): DesktopWagentStatusPayload {
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

export function publishWagentBridgeStatus(status: DesktopWagentStatusPayload): void {
  ensureInitialized();
  setStatusInternal(status);
  if (typeof window !== "undefined" && window.desktopBridge?.broadcastWagentStatus) {
    void window.desktopBridge.broadcastWagentStatus(status).catch(() => undefined);
  }
  try {
    // oxlint-disable-next-line unicorn/require-post-message-target-origin -- BroadcastChannel.postMessage takes 1 argument
    broadcastChannel?.postMessage(status);
  } catch {
    // Ignore closed channel errors.
  }
}
