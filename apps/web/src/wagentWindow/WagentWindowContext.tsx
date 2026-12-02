import type { EnvironmentId } from "@t3tools/contracts";
import { createContext, useContext } from "react";

import type { SendToT3Source } from "./SendToT3Dialog";

export interface ActiveWagentEntryContext {
  readonly entryId: string;
  readonly title: string;
  readonly sourceId: string;
}

export interface WagentWindowContextValue {
  readonly environmentId: EnvironmentId | null;
  readonly setEnvironmentId: (environmentId: EnvironmentId) => void;
  readonly searchQuery: string;
  readonly setSearchQuery: (query: string) => void;
  readonly drawerOpen: boolean;
  readonly setDrawerOpen: (open: boolean) => void;
  readonly openSendToT3: (source: SendToT3Source) => void;
  readonly activeEntryContext: ActiveWagentEntryContext | null;
  readonly setActiveEntryContext: (ctx: ActiveWagentEntryContext | null) => void;
}

export const WagentWindowContext = createContext<WagentWindowContextValue | null>(null);

export function useWagentWindowContext(): WagentWindowContextValue {
  const ctx = useContext(WagentWindowContext);
  if (!ctx) {
    throw new Error("useWagentWindowContext must be used within WagentWindowShell.");
  }
  return ctx;
}
