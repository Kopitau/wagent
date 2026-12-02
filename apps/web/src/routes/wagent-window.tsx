import { EnvironmentId } from "@t3tools/contracts";
import { createFileRoute } from "@tanstack/react-router";

import { WagentWindowShell } from "~/wagentWindow/WagentWindowShell";

interface WagentWindowSearch {
  readonly env?: EnvironmentId | undefined;
  readonly drawer?: "wagent" | undefined;
}

function WagentWindowLayoutRoute() {
  const search = Route.useSearch();
  return (
    <WagentWindowShell requestedEnvId={search.env} initialOpenDrawer={search.drawer === "wagent"} />
  );
}

export const Route = createFileRoute("/wagent-window")({
  validateSearch: (raw: Record<string, unknown>): WagentWindowSearch => {
    const env =
      typeof raw.env === "string" && raw.env.trim().length > 0
        ? EnvironmentId.make(raw.env.trim().slice(0, 200))
        : undefined;
    const drawer = raw.drawer === "wagent" ? ("wagent" as const) : undefined;
    return {
      ...(env ? { env } : {}),
      ...(drawer ? { drawer } : {}),
    };
  },
  component: WagentWindowLayoutRoute,
});
