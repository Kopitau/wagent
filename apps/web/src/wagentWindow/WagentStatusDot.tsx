import { useAtomValue } from "@effect/atom-react";
import type {
  DesktopWagentStatusPayload,
  WagentBridgeStatusKind,
  WagentStatusResult,
} from "@t3tools/contracts";

import { cn } from "~/lib/utils";
import { usePrimaryEnvironment } from "~/state/environments";
import { useWagentLiveStatus, useWagentStatus, wagentEnvironment } from "~/state/wagent";

import { useCrossWindowWagentStatus } from "./wagentStatusStore";

export function deriveWagentStatusFromServer(status: WagentStatusResult): {
  readonly state: WagentBridgeStatusKind;
  readonly pendingApprovals: number;
  readonly activeTasks: number;
} {
  const pendingApprovals = status.pendingApprovals.length;
  const activeTasks = status.running ? 1 : 0;
  let state: WagentBridgeStatusKind = "idle";
  if (pendingApprovals > 0) {
    state = "warn";
  } else if (status.running) {
    state = "sync";
  } else if (status.recentRuns[0]?.status === "failed") {
    state = "err";
  } else if (status.kbDirReady || status.agentDirReady) {
    state = "ok";
  }
  return { state, pendingApprovals, activeTasks };
}

export function deriveEffectiveWagentStatus(
  crossWindow: DesktopWagentStatusPayload,
  liveServerStatus: WagentStatusResult | null,
): {
  readonly state: WagentBridgeStatusKind;
  readonly pendingApprovals: number;
  readonly activeTasks: number;
} {
  if (liveServerStatus !== null) {
    return deriveWagentStatusFromServer(liveServerStatus);
  }
  return {
    state: crossWindow.state,
    pendingApprovals: crossWindow.pendingApprovals,
    activeTasks: crossWindow.activeTasks,
  };
}

export function useEffectiveWagentStatus() {
  const primaryEnv = usePrimaryEnvironment();
  const envId = primaryEnv?.environmentId ?? null;
  const isConnected = primaryEnv?.connection.phase === "connected";
  const supportsWagent = primaryEnv?.serverConfig?.environment.capabilities.wagent === true;
  const canRead = useAtomValue(wagentEnvironment.readPermissionAtom(envId));
  const enabled = envId !== null && Boolean(isConnected) && supportsWagent && canRead;

  const liveQuery = useWagentLiveStatus(envId, enabled);
  const statusQuery = useWagentStatus(envId, enabled);
  const crossWindow = useCrossWindowWagentStatus();
  return deriveEffectiveWagentStatus(crossWindow, liveQuery.data ?? statusQuery.data ?? null);
}

export function WagentStatusDot({
  state,
  className,
}: {
  readonly state: WagentBridgeStatusKind;
  readonly className?: string | undefined;
}) {
  return (
    <span
      aria-hidden="true"
      className={cn(
        "inline-block size-2 shrink-0 rounded-full transition-colors",
        state === "idle" && "bg-muted-foreground/45",
        state === "sync" && "animate-pulse bg-info",
        state === "ok" && "bg-success",
        state === "warn" && "bg-warning ring-2 ring-warning/30",
        state === "err" && "bg-destructive",
        className,
      )}
    />
  );
}
