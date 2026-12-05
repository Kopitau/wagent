import { EnvironmentId } from "@t3tools/contracts";
import { Outlet, useLocation, useNavigate } from "@tanstack/react-router";
import { T, useGT } from "gt-react";
import { BookOpenIcon, BotIcon, CloudIcon, NewspaperIcon } from "lucide-react";
import { useEffect, useState } from "react";

import { resolveActiveLibraryEnvironmentId } from "~/components/library/libraryFormatting.logic";
import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import { Input } from "~/components/ui/input";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "~/components/ui/select";
import { isElectron } from "~/env";
import { cn } from "~/lib/utils";
import { useEnvironments } from "~/state/environments";
import { useIntelVpsSyncStatus } from "~/state/intel";

import { WagentDrawer } from "./bridge/WagentDrawer";
import { normalizeWagentWindowPath } from "./openWagentWindow";
import { SendToT3Dialog, type SendToT3Source } from "./SendToT3Dialog";
import { VpsSyncDialog } from "./VpsSyncDialog";
import { useEffectiveWagentStatus, WagentStatusDot } from "./WagentStatusDot";
import { type ActiveWagentEntryContext, WagentWindowContext } from "./WagentWindowContext";

const isMacPlatform = typeof navigator !== "undefined" && /Mac/i.test(navigator.platform);

export function WagentWindowShell({
  requestedEnvId,
  initialOpenDrawer,
}: {
  readonly requestedEnvId?: EnvironmentId | undefined;
  readonly initialOpenDrawer?: boolean | undefined;
}) {
  const gt = useGT();
  const navigate = useNavigate();
  const pathname = useLocation({ select: (loc) => loc.pathname });
  const { environments } = useEnvironments();
  const wagentStatus = useEffectiveWagentStatus();

  const [selectedEnvId, setSelectedEnvId] = useState<EnvironmentId | null>(null);
  const [searchQuery, setSearchQuery] = useState("");
  const [drawerOpen, setDrawerOpen] = useState(Boolean(initialOpenDrawer));
  const [sendSource, setSendSource] = useState<SendToT3Source | null>(null);
  const [sendDialogOpen, setSendDialogOpen] = useState(false);
  const [vpsDialogOpen, setVpsDialogOpen] = useState(false);
  const [activeEntryContext, setActiveEntryContext] = useState<ActiveWagentEntryContext | null>(
    null,
  );

  const activeEnvironmentId = resolveActiveLibraryEnvironmentId(
    environments.map((env) => ({
      environmentId: env.environmentId,
      supportsLibrary: env.serverConfig?.environment.capabilities.researchLibrary === true,
      connected: env.connection.phase === "connected",
    })),
    selectedEnvId,
    requestedEnvId,
  );
  const vpsSyncStatus = useIntelVpsSyncStatus(activeEnvironmentId, activeEnvironmentId !== null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes to Electron desktop bridge cross-window navigation requests
  useEffect(() => {
    const bridge = typeof window !== "undefined" ? window.desktopBridge : undefined;
    if (!bridge?.onWagentWindowNavigate) return;
    return bridge.onWagentWindowNavigate((rawTargetPath) => {
      const normalized = normalizeWagentWindowPath(rawTargetPath);
      if (normalized.includes("drawer=wagent")) {
        setDrawerOpen(true);
      }
      void navigate({ href: normalized });
    });
  }, [navigate]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- window keydown listener for Wagent standalone window shortcuts
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      const mod = event.metaKey || event.ctrlKey;
      if (!mod || event.altKey) return;

      if (!event.shiftKey && event.key === "1") {
        event.preventDefault();
        void navigate({ to: "/wagent-window/intel" });
        return;
      }
      if (!event.shiftKey && event.key === "2") {
        event.preventDefault();
        void navigate({ to: "/wagent-window/study" });
        return;
      }
      if (!event.shiftKey && event.key === "3") {
        event.preventDefault();
        void navigate({ to: "/wagent-window/bots" });
        return;
      }
      if (!event.shiftKey && event.key.toLowerCase() === "j") {
        event.preventDefault();
        setDrawerOpen((prev) => !prev);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [navigate]);

  const isStudyActive =
    pathname.startsWith("/wagent-window/study") || pathname.startsWith("/wagent-window/read/");
  const isBotsActive = pathname.startsWith("/wagent-window/bots");
  const isIntelActive = !isStudyActive && !isBotsActive;

  const contextValue = {
    environmentId: activeEnvironmentId,
    setEnvironmentId: (nextId: EnvironmentId) => setSelectedEnvId(nextId),
    searchQuery,
    setSearchQuery,
    drawerOpen,
    setDrawerOpen,
    openSendToT3: (source: SendToT3Source) => {
      setSendSource(source);
      setSendDialogOpen(true);
    },
    activeEntryContext,
    setActiveEntryContext,
  };

  return (
    <WagentWindowContext.Provider value={contextValue}>
      <div
        data-testid="wagent-standalone-window"
        className="flex h-dvh w-full flex-col overflow-hidden bg-background text-foreground"
      >
        <header
          className={cn(
            "flex h-[52px] shrink-0 items-center justify-between gap-3 border-b border-border/75 bg-card/95 px-3.5",
            isElectron && "drag-region",
            isElectron && isMacPlatform && "pl-20",
          )}
        >
          <div className="flex items-center gap-3 [-webkit-app-region:no-drag]">
            <div className="flex items-center gap-2 select-none">
              <span className="inline-flex size-6 items-center justify-center rounded-md bg-primary/15 text-xs font-bold text-primary">
                {"W"}
              </span>
              <span className="text-sm font-semibold tracking-tight">
                {/* oxlint-disable-next-line t3code/no-untranslated-copy -- product name */}
                {"Wagent"}
              </span>
            </div>

            <nav
              aria-label={gt("Wagent primary tabs")}
              className="flex items-center rounded-lg border border-border/70 bg-muted/45 p-0.5"
            >
              <button
                type="button"
                data-testid="wagent-tab-intel"
                onClick={() => void navigate({ to: "/wagent-window/intel" })}
                className={cn(
                  "flex items-center gap-1.5 rounded-md px-3 py-1 text-xs font-medium transition",
                  isIntelActive
                    ? "bg-background text-foreground shadow-xs"
                    : "text-muted-foreground hover:text-foreground",
                )}
              >
                <NewspaperIcon className="size-3.5" />
                <T>Timely Intel</T>
              </button>
              <button
                type="button"
                data-testid="wagent-tab-study"
                onClick={() => void navigate({ to: "/wagent-window/study" })}
                className={cn(
                  "flex items-center gap-1.5 rounded-md px-3 py-1 text-xs font-medium transition",
                  isStudyActive
                    ? "bg-background text-foreground shadow-xs"
                    : "text-muted-foreground hover:text-foreground",
                )}
              >
                <BookOpenIcon className="size-3.5" />
                <T>Study & DeepRead</T>
              </button>
              <button
                type="button"
                data-testid="wagent-tab-bots"
                onClick={() => void navigate({ to: "/wagent-window/bots" })}
                className={cn(
                  "flex items-center gap-1.5 rounded-md px-3 py-1 text-xs font-medium transition",
                  isBotsActive
                    ? "bg-background text-foreground shadow-xs"
                    : "text-muted-foreground hover:text-foreground",
                )}
              >
                <BotIcon className="size-3.5" />
                <T>Bots</T>
              </button>
            </nav>
          </div>

          <div className="flex items-center gap-2 [-webkit-app-region:no-drag]">
            <div className="hidden w-52 sm:block md:w-64">
              <Input
                type="search"
                size="compact"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder={
                  isIntelActive
                    ? gt("Filter intelligence items...")
                    : isBotsActive
                      ? gt("Filter bots...")
                      : gt("Filter subjects, plans, or papers...")
                }
              />
            </div>

            {environments.length > 1 ? (
              <Select
                value={activeEnvironmentId ?? ""}
                onValueChange={(value) => {
                  if (value) setSelectedEnvId(EnvironmentId.make(value));
                }}
              >
                <SelectTrigger size="compact" className="w-36">
                  <SelectValue placeholder={gt("Environment")} />
                </SelectTrigger>
                <SelectPopup>
                  {environments.map((env) => (
                    <SelectItem key={env.environmentId} value={env.environmentId}>
                      {env.label}
                    </SelectItem>
                  ))}
                </SelectPopup>
              </Select>
            ) : null}

            <Button
              size="xs"
              variant={vpsSyncStatus.data?.connected ? "secondary" : "outline"}
              data-testid="wagent-vps-sync-toggle"
              onClick={() => setVpsDialogOpen(true)}
            >
              <CloudIcon className="size-3.5" />
              <T>VPS Sync</T>
              {vpsSyncStatus.data?.connected ? (
                <span className="size-1.5 rounded-full bg-success" />
              ) : vpsSyncStatus.data?.lastError ? (
                <span className="size-1.5 rounded-full bg-destructive" />
              ) : null}
            </Button>

            <Button
              size="xs"
              variant={drawerOpen ? "secondary" : "outline"}
              data-testid="wagent-drawer-toggle"
              onClick={() => setDrawerOpen((prev) => !prev)}
            >
              <WagentStatusDot state={wagentStatus.state} />
              <span>
                {/* oxlint-disable-next-line t3code/no-untranslated-copy -- product bridge label */}
                {"Wagent"}
              </span>
              {wagentStatus.pendingApprovals > 0 ? (
                <Badge variant="warning" size="sm">
                  {wagentStatus.pendingApprovals}
                </Badge>
              ) : null}
            </Button>
          </div>
        </header>

        <div className="flex min-h-0 flex-1 overflow-hidden">
          <main className="min-w-0 flex-1 overflow-hidden">
            <Outlet />
          </main>
          {drawerOpen ? (
            <WagentDrawer
              key={activeEnvironmentId ?? "none"}
              open={drawerOpen}
              onClose={() => setDrawerOpen(false)}
              environmentId={activeEnvironmentId}
              activeEntryContext={activeEntryContext}
            />
          ) : null}
        </div>

        {sendDialogOpen && sendSource !== null ? (
          <SendToT3Dialog
            open={sendDialogOpen}
            onOpenChange={setSendDialogOpen}
            environmentId={activeEnvironmentId}
            source={sendSource}
          />
        ) : null}

        <VpsSyncDialog
          open={vpsDialogOpen}
          onOpenChange={setVpsDialogOpen}
          environmentId={activeEnvironmentId}
        />
      </div>
    </WagentWindowContext.Provider>
  );
}
