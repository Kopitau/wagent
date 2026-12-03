import { useAtomValue } from "@effect/atom-react";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import {
  type EnvironmentId,
  TrimmedNonEmptyString,
  type WagentExportFile,
  type WagentStatusResult,
  type WagentUpdateConfigInput,
} from "@t3tools/contracts";
import { T, useGT, Var } from "gt-react";
import {
  ArrowDownToLineIcon,
  ArrowUpFromLineIcon,
  BookOpenIcon,
  BotIcon,
  CloudUploadIcon,
  FileDownIcon,
  FileTextIcon,
  KeyRoundIcon,
  RefreshCwIcon,
  SendIcon,
  ServerIcon,
  SettingsIcon,
  SquareIcon,
  XIcon,
} from "lucide-react";
import { useEffect, useState } from "react";

import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import { Checkbox } from "~/components/ui/checkbox";
import { Input } from "~/components/ui/input";
import { Label } from "~/components/ui/label";
import { ScrollArea } from "~/components/ui/scroll-area";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "~/components/ui/select";
import { Spinner } from "~/components/ui/spinner";
import { Textarea } from "~/components/ui/textarea";
import { toastManager } from "~/components/ui/toast";
import { WagentApprovalSection, WagentSettingsDialog } from "~/components/wagent/WagentPage";
import { m } from "~/i18n/messages";
import { useEnvironments } from "~/state/environments";
import { libraryEnvironment, useLibraryWkbStatus } from "~/state/library";
import { studyEnvironment } from "~/state/study";
import { useAtomCommand } from "~/state/use-atom-command";
import {
  useWagentChannels,
  useWagentLiveBots,
  useWagentLiveStatus,
  useWagentPendingPairings,
  useWagentStatus,
  wagentEnvironment,
} from "~/state/wagent";
import { appAtomRegistry } from "~/rpc/atomRegistry";

import { PendingInteractionList } from "../bots/BotsPage";
import { deriveWagentStatusFromServer, WagentStatusDot } from "../WagentStatusDot";
import { publishWagentBridgeStatus } from "../wagentStatusStore";
import type { ActiveWagentEntryContext } from "../WagentWindowContext";

export function WagentDrawer({
  open,
  onClose,
  environmentId,
  activeEntryContext,
}: {
  readonly open: boolean;
  readonly onClose: () => void;
  readonly environmentId: EnvironmentId | null;
  readonly activeEntryContext: ActiveWagentEntryContext | null;
}) {
  const gt = useGT();
  const { environments } = useEnvironments();
  const activeEnvironment = environments.find((env) => env.environmentId === environmentId) ?? null;
  const isConnected = activeEnvironment?.connection.phase === "connected";
  const supportsWagent = activeEnvironment?.serverConfig?.environment.capabilities.wagent === true;
  const supportsLibrary =
    activeEnvironment?.serverConfig?.environment.capabilities.researchLibrary === true;

  const canRead = useAtomValue(wagentEnvironment.readPermissionAtom(environmentId));
  const hasOperatePermission = useAtomValue(wagentEnvironment.send.permissionAtom(environmentId));
  const hasConfigurePermission = useAtomValue(
    wagentEnvironment.updateConfig.permissionAtom(environmentId),
  );
  const canOperate = Boolean(isConnected) && hasOperatePermission;
  const canConfigure = Boolean(isConnected) && hasConfigurePermission;

  const queryEnabled = environmentId !== null && Boolean(isConnected) && supportsWagent && canRead;
  const liveQuery = useWagentLiveStatus(environmentId, queryEnabled);
  const statusQuery = useWagentStatus(environmentId, queryEnabled);
  const liveBotsQuery = useWagentLiveBots(environmentId, queryEnabled);
  const channelsQuery = useWagentChannels(environmentId, queryEnabled);
  const pairingsQuery = useWagentPendingPairings(environmentId, queryEnabled);
  const wkbStatusQuery = useLibraryWkbStatus(
    environmentId,
    environmentId !== null && Boolean(isConnected) && supportsLibrary,
  );
  const status: WagentStatusResult | null = liveQuery.data ?? statusQuery.data ?? null;
  const bots = liveBotsQuery.data?.bots ?? [];
  const pendingInteractions = liveBotsQuery.data?.pendingInteractions ?? [];
  const channelsRevision =
    channelsQuery.data?.action === "listChannels"
      ? channelsQuery.data.revision
      : (status?.config.channelsRevision ?? 0);
  const pendingPairings =
    pairingsQuery.data?.action === "listPendingPairings" ? pairingsQuery.data.pairings : [];

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- publishes live Wagent bridge status to the cross-window IPC and BroadcastChannel store
  useEffect(() => {
    if (!status) return;
    const derived = deriveWagentStatusFromServer(status);
    publishWagentBridgeStatus({
      state: derived.state,
      pendingApprovals: derived.pendingApprovals,
      activeTasks: derived.activeTasks,
      ...(status.activeRun?.prompt ? { label: status.activeRun.prompt.slice(0, 200) } : {}),
      updatedAt: new Date().toISOString(),
    });
  }, [status]);

  const [settingsOpen, setSettingsOpen] = useState(false);
  const [savingSettings, setSavingSettings] = useState(false);
  const [busyApprovalId, setBusyApprovalId] = useState<string | null>(null);
  const [busyInteractionId, setBusyInteractionId] = useState<string | null>(null);
  const [selectedBotId, setSelectedBotId] = useState("default");
  const [pairingChannelId, setPairingChannelId] = useState("");
  const [pairingCodeInput, setPairingCodeInput] = useState("");
  const [resolvingPairing, setResolvingPairing] = useState(false);
  const [syncingEntry, setSyncingEntry] = useState(false);
  const [pullSource, setPullSource] = useState("");
  const [pullingWkb, setPullingWkb] = useState(false);
  const [convertSource, setConvertSource] = useState("");
  const [convertPdf, setConvertPdf] = useState(true);
  const [converting, setConverting] = useState(false);
  const [bridgePrompt, setBridgePrompt] = useState("");
  const [dispatching, setDispatching] = useState(false);
  const [importingPath, setImportingPath] = useState<string | null>(null);

  const sendCommand = useAtomCommand(wagentEnvironment.send, { reportFailure: false });
  const abortCommand = useAtomCommand(wagentEnvironment.abort, { reportFailure: false });
  const decideApprovalCommand = useAtomCommand(wagentEnvironment.decideApproval, {
    reportFailure: false,
  });
  const answerInteractionCommand = useAtomCommand(wagentEnvironment.answerInteraction, {
    reportFailure: false,
  });
  const botsMutateCommand = useAtomCommand(wagentEnvironment.botsMutate, { reportFailure: false });
  const importExportCommand = useAtomCommand(wagentEnvironment.importExportToLibrary, {
    reportFailure: false,
  });
  const convertToDocCommand = useAtomCommand(wagentEnvironment.convertToDoc, {
    reportFailure: false,
  });
  const updateConfigCommand = useAtomCommand(wagentEnvironment.updateConfig, {
    reportFailure: false,
  });
  const refreshStatusCommand = useAtomCommand(wagentEnvironment.refreshStatus, {
    reportFailure: false,
  });
  const syncAnnotationsCommand = useAtomCommand(libraryEnvironment.syncWkbAnnotations, {
    reportFailure: false,
  });
  const submitToWkbCommand = useAtomCommand(libraryEnvironment.submitToWkb, {
    reportFailure: false,
  });
  const importFromWkbCommand = useAtomCommand(libraryEnvironment.importFromWkb, {
    reportFailure: false,
  });

  if (!open) return null;

  const derivedState = status ? deriveWagentStatusFromServer(status).state : "idle";
  const wkbMode = wkbStatusQuery.data?.mode ?? "unavailable";

  const handleSyncAnnotations = async () => {
    if (!environmentId || !activeEntryContext || !canOperate) return;
    setSyncingEntry(true);
    try {
      const outcome = await syncAnnotationsCommand({
        environmentId,
        input: {
          entryId: activeEntryContext.entryId,
          sourceId: TrimmedNonEmptyString.make(activeEntryContext.sourceId),
        },
      });
      if (outcome._tag === "Success") {
        toastManager.add({
          type: "success",
          title: gt("Synced highlights to VPS brain"),
          description: outcome.value.summary,
        });
      } else {
        toastManager.add({
          type: "error",
          title: gt("Highlight sync failed"),
          description: errorDisplayMessage(squashAtomCommandFailure(outcome), m),
        });
      }
    } finally {
      setSyncingEntry(false);
    }
  };

  const handleSubmitEntryToWkb = async () => {
    if (!environmentId || !activeEntryContext || !canOperate) return;
    setSyncingEntry(true);
    try {
      const outcome = await submitToWkbCommand({
        environmentId,
        input: {
          entryId: activeEntryContext.entryId,
        },
      });
      if (outcome._tag === "Success") {
        toastManager.add({
          type: "success",
          title: gt("Submitted document to VPS wkb"),
          description: outcome.value.summary,
        });
      } else {
        toastManager.add({
          type: "error",
          title: gt("Failed to submit to VPS wkb"),
          description: errorDisplayMessage(squashAtomCommandFailure(outcome), m),
        });
      }
    } finally {
      setSyncingEntry(false);
    }
  };

  const handlePullFromWkb = async () => {
    const trimmed = pullSource.trim();
    if (!environmentId || !trimmed || !canOperate) return;
    setPullingWkb(true);
    try {
      const outcome = await importFromWkbCommand({
        environmentId,
        input: {
          source: TrimmedNonEmptyString.make(trimmed),
          generatePdf: false,
        },
      });
      if (outcome._tag === "Success") {
        setPullSource("");
        studyEnvironment.invalidate(appAtomRegistry, environmentId);
        toastManager.add({
          type: "success",
          title: gt("Pulled material from VPS wkb"),
          description: outcome.value.entry.title,
        });
      } else {
        toastManager.add({
          type: "error",
          title: gt("VPS wkb pull failed"),
          description: errorDisplayMessage(squashAtomCommandFailure(outcome), m),
        });
      }
    } finally {
      setPullingWkb(false);
    }
  };

  const handleConvert = async () => {
    const trimmed = convertSource.trim();
    if (!environmentId || !trimmed || !canOperate) return;
    setConverting(true);
    try {
      const outcome = await convertToDocCommand({
        environmentId,
        input: {
          source: trimmed,
          pdf: convertPdf,
        },
      });
      if (outcome._tag === "Success") {
        setConvertSource("");
        toastManager.add({
          type: "success",
          title: gt("Converted via wkb"),
          description: outcome.value.title,
        });
      } else {
        toastManager.add({
          type: "error",
          title: gt("wkb conversion failed"),
          description: errorDisplayMessage(squashAtomCommandFailure(outcome), m),
        });
      }
    } finally {
      setConverting(false);
    }
  };

  const effectiveBotId = bots.some((b) => b.id === selectedBotId)
    ? selectedBotId
    : (bots[0]?.id ?? "default");
  const effectivePairingChannelId = pairingChannelId || pendingPairings[0]?.channelId || "";

  const handleDispatchBridgeNote = async () => {
    const trimmed = bridgePrompt.trim();
    if (!environmentId || !trimmed || !canOperate) return;
    setDispatching(true);
    try {
      const outcome = await sendCommand({
        environmentId,
        input: { prompt: trimmed, botId: effectiveBotId },
      });
      if (outcome._tag === "Success") {
        setBridgePrompt("");
        toastManager.add({
          type: "success",
          title: gt("Sent task to Wagent Bot"),
        });
      } else {
        toastManager.add({
          type: "error",
          title: gt("Wagent Bot rejected task"),
          description: errorDisplayMessage(squashAtomCommandFailure(outcome), m),
        });
      }
    } finally {
      setDispatching(false);
    }
  };

  const handleAnswerInteraction = async (
    interactionId: string,
    answer: string,
    optionId?: string,
  ) => {
    if (!environmentId || !canOperate) return;
    setBusyInteractionId(interactionId);
    try {
      const outcome = await answerInteractionCommand({
        environmentId,
        input: {
          interactionId,
          answer,
          ...(optionId ? { optionId } : {}),
        },
      });
      if (outcome._tag !== "Success") {
        toastManager.add({
          type: "error",
          title: gt("Failed to answer bot question"),
          description: errorDisplayMessage(squashAtomCommandFailure(outcome), m),
        });
      }
    } finally {
      setBusyInteractionId(null);
    }
  };

  const handleApprovePairingCode = async () => {
    const code = pairingCodeInput.trim().toUpperCase();
    const channelId = effectivePairingChannelId;
    if (!environmentId || !canConfigure || !channelId || !code) return;
    setResolvingPairing(true);
    try {
      const outcome = await botsMutateCommand({
        environmentId,
        input: {
          action: "resolvePairing",
          expectedRevision: channelsRevision,
          channelId,
          decision: "approve",
          code,
        },
      });
      if (outcome._tag === "Success") {
        setPairingCodeInput("");
        toastManager.add({
          type: "success",
          title: gt("Approved DM pairing"),
        });
      } else {
        toastManager.add({
          type: "error",
          title: gt("Pairing approval failed"),
          description: errorDisplayMessage(squashAtomCommandFailure(outcome), m),
        });
      }
    } finally {
      setResolvingPairing(false);
    }
  };

  const handleRejectPairing = async (channelId: string, pairingId: string) => {
    if (!environmentId || !canConfigure) return;
    setResolvingPairing(true);
    try {
      const outcome = await botsMutateCommand({
        environmentId,
        input: {
          action: "resolvePairing",
          expectedRevision: channelsRevision,
          channelId,
          decision: "reject",
          pairingId,
        },
      });
      if (outcome._tag === "Success") {
        toastManager.add({ type: "success", title: gt("Rejected DM pairing") });
      } else {
        toastManager.add({
          type: "error",
          title: gt("Pairing rejection failed"),
          description: errorDisplayMessage(squashAtomCommandFailure(outcome), m),
        });
      }
    } finally {
      setResolvingPairing(false);
    }
  };

  const handleImportExport = async (file: WagentExportFile) => {
    if (!environmentId || !canOperate) return;
    setImportingPath(file.relativePath);
    try {
      const outcome = await importExportCommand({
        environmentId,
        input: { relativePath: file.relativePath },
      });
      if (outcome._tag === "Success") {
        studyEnvironment.invalidate(appAtomRegistry, environmentId);
        toastManager.add({
          type: "success",
          title: gt("Imported export into Study shelf"),
          description: outcome.value.entry.title,
        });
      } else {
        toastManager.add({
          type: "error",
          title: gt("Import failed"),
          description: errorDisplayMessage(squashAtomCommandFailure(outcome), m),
        });
      }
    } finally {
      setImportingPath(null);
    }
  };

  const handleDecideApproval = async (approvalId: string, allow: boolean) => {
    if (!environmentId || !canOperate) return;
    setBusyApprovalId(approvalId);
    try {
      const outcome = await decideApprovalCommand({
        environmentId,
        input: { approvalId, allow },
      });
      if (outcome._tag !== "Success") {
        toastManager.add({
          type: "error",
          title: gt("Approval decision failed"),
          description: errorDisplayMessage(squashAtomCommandFailure(outcome), m),
        });
      }
    } finally {
      setBusyApprovalId(null);
    }
  };

  const handleSaveSettings = async (input: WagentUpdateConfigInput) => {
    if (!environmentId) return;
    setSavingSettings(true);
    try {
      const outcome = await updateConfigCommand({
        environmentId,
        input,
      });
      if (outcome._tag === "Success") {
        setSettingsOpen(false);
        toastManager.add({
          type: "success",
          title: gt("Saved VPS Wagent bridge settings"),
        });
      } else {
        toastManager.add({
          type: "error",
          title: gt("Failed to save settings"),
          description: errorDisplayMessage(squashAtomCommandFailure(outcome), m),
        });
      }
    } finally {
      setSavingSettings(false);
    }
  };

  return (
    <aside
      data-testid="wagent-bridge-drawer"
      className="flex h-full w-[348px] shrink-0 flex-col border-l border-border/75 bg-card/85 backdrop-blur-sm"
    >
      <div className="flex h-11 shrink-0 items-center justify-between border-b border-border/70 px-3.5">
        <div className="flex items-center gap-2">
          <WagentStatusDot state={derivedState} />
          <span className="text-xs font-semibold">
            <T>Wagent · VPS Bridge</T>
          </span>
          <Badge variant="outline" size="sm">
            {wkbMode}
          </Badge>
        </div>
        <div className="flex items-center gap-1">
          {environmentId && queryEnabled ? (
            <Button
              size="icon-xs"
              variant="ghost"
              aria-label={gt("Refresh VPS bridge status")}
              onClick={() => {
                void refreshStatusCommand({ environmentId, input: undefined });
              }}
            >
              <RefreshCwIcon className="size-3.5" />
            </Button>
          ) : null}
          {status && canConfigure ? (
            <Button
              size="icon-xs"
              variant="ghost"
              aria-label={gt("VPS bridge settings")}
              onClick={() => setSettingsOpen(true)}
            >
              <SettingsIcon className="size-3.5" />
            </Button>
          ) : null}
          <Button
            size="icon-xs"
            variant="ghost"
            aria-label={gt("Hide Wagent drawer")}
            onClick={onClose}
          >
            <XIcon className="size-3.5" />
          </Button>
        </div>
      </div>

      <ScrollArea className="min-h-0 flex-1">
        <div className="space-y-4 p-3.5 text-xs">
          <div className="rounded-lg border border-border/70 bg-background/60 p-3">
            <div className="flex items-center justify-between gap-2">
              <span className="flex items-center gap-1.5 font-medium text-foreground">
                <ServerIcon className="size-3.5 text-muted-foreground" />
                <T>Local Mac ⇄ VPS wkb</T>
              </span>
              <Badge variant={status?.kbDirReady ? "secondary" : "outline"} size="sm">
                {status?.kbDirReady ? <T>wkb linked</T> : <T>Offline / local</T>}
              </Badge>
            </div>
            <p className="mt-1.5 text-2xs leading-relaxed text-muted-foreground">
              <T>
                Wagent acts strictly as your bridge between local study materials and VPS notes
                (wkb). Timely intelligence runs directly on T3 Code providers.
              </T>
            </p>
            {wkbStatusQuery.data?.remoteUrl ? (
              <p className="mt-1 truncate font-mono text-3xs text-muted-foreground">
                {wkbStatusQuery.data.remoteUrl}
              </p>
            ) : null}
          </div>

          {status ? (
            <WagentApprovalSection
              approvals={status.pendingApprovals}
              canOperate={canOperate}
              busyApprovalId={busyApprovalId}
              onDecide={(id, allow) => void handleDecideApproval(id, allow)}
            />
          ) : null}

          <PendingInteractionList
            interactions={pendingInteractions}
            canOperate={canOperate}
            busyInteractionId={busyInteractionId}
            onAnswer={(id, answer, optId) => void handleAnswerInteraction(id, answer, optId)}
          />

          {canConfigure && pendingPairings.length > 0 ? (
            <div
              data-testid="wagent-drawer-pairing-section"
              className="space-y-2 rounded-lg border border-warning/40 bg-warning/10 p-3"
            >
              <div className="flex items-center justify-between gap-2">
                <span className="flex items-center gap-1.5 font-medium text-foreground">
                  <KeyRoundIcon className="size-3.5 text-warning" />
                  <T>DM Pairing Requests</T>
                </span>
                <Badge variant="warning" size="sm">
                  {pendingPairings.length}
                </Badge>
              </div>
              <div className="space-y-1">
                {pendingPairings.map((p) => (
                  <div
                    key={p.id}
                    className="flex items-center justify-between gap-2 rounded border border-border/60 bg-background/70 px-2 py-1 text-2xs"
                  >
                    <button
                      type="button"
                      className="min-w-0 flex-1 truncate text-left font-mono hover:text-primary"
                      onClick={() => setPairingChannelId(p.channelId)}
                    >
                      {p.channelId}: {p.username ?? p.userId}
                    </button>
                    <Button
                      size="xs"
                      variant="ghost"
                      disabled={resolvingPairing}
                      onClick={() => void handleRejectPairing(p.channelId, p.id)}
                    >
                      <T>Reject</T>
                    </Button>
                  </div>
                ))}
              </div>
              <div className="flex items-center gap-1.5">
                <Input
                  size="compact"
                  data-testid="wagent-drawer-pairing-code-input"
                  value={pairingCodeInput}
                  onChange={(e) => setPairingCodeInput(e.target.value)}
                  placeholder={gt("Enter 8-char pairing code...")}
                />
                <Button
                  size="xs"
                  disabled={
                    resolvingPairing ||
                    !effectivePairingChannelId ||
                    pairingCodeInput.trim().length < 8
                  }
                  onClick={() => void handleApprovePairingCode()}
                >
                  {resolvingPairing ? <Spinner /> : null}
                  <T>Approve</T>
                </Button>
              </div>
            </div>
          ) : null}

          {activeEntryContext ? (
            <div className="space-y-2 rounded-lg border border-primary/30 bg-primary/5 p-3">
              <div className="font-medium text-foreground line-clamp-1">
                <T>
                  Current DeepRead: <Var>{activeEntryContext.title}</Var>
                </T>
              </div>
              <div className="grid grid-cols-1 gap-1.5">
                <Button
                  size="xs"
                  variant="secondary"
                  disabled={!canOperate || syncingEntry}
                  onClick={() => void handleSyncAnnotations()}
                >
                  {syncingEntry ? <Spinner /> : <ArrowUpFromLineIcon className="size-3" />}
                  <T>Sync highlights & notes → VPS brain</T>
                </Button>
                <Button
                  size="xs"
                  variant="outline"
                  disabled={!canOperate || syncingEntry}
                  onClick={() => void handleSubmitEntryToWkb()}
                >
                  <CloudUploadIcon className="size-3" />
                  <T>Archive document to VPS wkb</T>
                </Button>
              </div>
            </div>
          ) : null}

          <div className="space-y-2 rounded-lg border border-border/70 bg-background/60 p-3">
            <Label>
              <T>Pull material from VPS wkb</T>
            </Label>
            <div className="flex items-center gap-1.5">
              <Input
                size="compact"
                value={pullSource}
                onChange={(e) => setPullSource(e.target.value)}
                placeholder={gt("brain/note.md or https://...")}
              />
              <Button
                size="xs"
                variant="outline"
                disabled={!canOperate || pullingWkb || !pullSource.trim()}
                onClick={() => void handlePullFromWkb()}
              >
                {pullingWkb ? <Spinner /> : <ArrowDownToLineIcon className="size-3" />}
                <T>Pull</T>
              </Button>
            </div>
          </div>

          <div className="space-y-2 rounded-lg border border-border/70 bg-background/60 p-3">
            <Label>
              <T>Convert URL or inbox file via wkb</T>
            </Label>
            <Input
              size="compact"
              value={convertSource}
              onChange={(e) => setConvertSource(e.target.value)}
              placeholder={gt("https://... or ~/Wagent/inbox/doc")}
            />
            <div className="flex items-center justify-between gap-2">
              <label className="flex items-center gap-1.5 text-2xs text-muted-foreground">
                <Checkbox
                  checked={convertPdf}
                  onCheckedChange={(checked) => setConvertPdf(checked === true)}
                />
                <span>
                  <T>Also export PDF</T>
                </span>
              </label>
              <Button
                size="xs"
                variant="outline"
                disabled={!canOperate || converting || !convertSource.trim()}
                onClick={() => void handleConvert()}
              >
                {converting ? <Spinner /> : <FileDownIcon className="size-3" />}
                <T>Convert</T>
              </Button>
            </div>
          </div>

          <div className="space-y-2 rounded-lg border border-border/70 bg-background/60 p-3">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-1.5">
                <BotIcon className="size-3.5 text-muted-foreground" />
                <Label>
                  <T>Quick Bot Dispatch</T>
                </Label>
              </div>
              {((liveBotsQuery.data?.sessions ?? []).some(
                (s) =>
                  s.botId === effectiveBotId &&
                  s.sessionKey === `bot:${effectiveBotId}:main` &&
                  s.running,
              ) ||
                status?.running) &&
              environmentId ? (
                <Button
                  size="xs"
                  variant="destructive"
                  onClick={() => {
                    void abortCommand({
                      environmentId,
                      input: {
                        botId: effectiveBotId,
                        sessionKey: `bot:${effectiveBotId}:main`,
                      },
                    });
                  }}
                >
                  <SquareIcon className="size-3" />
                  <T>Stop</T>
                </Button>
              ) : null}
            </div>
            {bots.length > 0 ? (
              <Select
                value={effectiveBotId}
                onValueChange={(value) => {
                  if (value) setSelectedBotId(value);
                }}
              >
                <SelectTrigger size="compact" data-testid="wagent-drawer-bot-select">
                  <SelectValue placeholder={gt("Select bot")} />
                </SelectTrigger>
                <SelectPopup>
                  {bots.map((bot) => (
                    <SelectItem key={bot.id} value={bot.id}>
                      {bot.name} ({bot.toolPreset})
                    </SelectItem>
                  ))}
                </SelectPopup>
              </Select>
            ) : null}
            <Textarea
              rows={2}
              value={bridgePrompt}
              onChange={(e) => setBridgePrompt(e.target.value)}
              placeholder={gt("Message the selected bot...")}
            />
            <div className="flex justify-end">
              <Button
                size="xs"
                disabled={!canOperate || dispatching || !bridgePrompt.trim()}
                onClick={() => void handleDispatchBridgeNote()}
              >
                {dispatching ? <Spinner /> : <SendIcon className="size-3" />}
                <T>Send to Bot</T>
              </Button>
            </div>
          </div>

          {status && status.exports.length > 0 ? (
            <div className="space-y-2 rounded-lg border border-border/70 bg-background/60 p-3">
              <div className="flex items-center justify-between">
                <span className="font-medium">
                  <T>VPS Workspace Exports</T>
                </span>
                <Badge variant="secondary" size="sm">
                  {status.exports.length}
                </Badge>
              </div>
              <div className="space-y-1.5">
                {status.exports.slice(0, 8).map((file) => {
                  const canImport =
                    canOperate &&
                    (file.kind === "pdf" || file.kind === "markdown" || file.kind === "text");
                  const busy = importingPath === file.relativePath;
                  return (
                    <div
                      key={file.relativePath}
                      className="flex items-center justify-between gap-2 rounded border border-border/60 px-2 py-1.5"
                    >
                      <div className="flex min-w-0 items-center gap-1.5">
                        <FileTextIcon className="size-3.5 shrink-0 text-muted-foreground" />
                        <span className="truncate">{file.name}</span>
                      </div>
                      {canImport ? (
                        <Button
                          size="xs"
                          variant="outline"
                          disabled={busy}
                          onClick={() => void handleImportExport(file)}
                        >
                          {busy ? <Spinner /> : <BookOpenIcon className="size-3" />}
                          <T>Import</T>
                        </Button>
                      ) : null}
                    </div>
                  );
                })}
              </div>
            </div>
          ) : null}

          {status && (status.activeRun || status.recentRuns.length > 0) ? (
            <div className="space-y-2 rounded-lg border border-border/70 bg-background/60 p-3">
              <span className="font-medium">
                <T>Bridge Activity</T>
              </span>
              {status.activeRun ? (
                <div className="rounded border border-info/35 bg-info/10 p-2">
                  <div className="flex items-center gap-1.5 font-medium">
                    <Spinner />
                    <span className="truncate">{status.activeRun.prompt}</span>
                  </div>
                </div>
              ) : null}
              <div className="space-y-1.5">
                {status.recentRuns.slice(0, 5).map((run) => (
                  <div key={run.id} className="rounded border border-border/60 p-2">
                    <div className="flex items-center justify-between gap-1">
                      <span className="truncate font-medium">{run.prompt}</span>
                      <Badge
                        variant={run.status === "failed" ? "destructive" : "outline"}
                        size="sm"
                      >
                        {run.status}
                      </Badge>
                    </div>
                    {run.error ? (
                      <p className="mt-1 text-2xs text-destructive">{run.error}</p>
                    ) : run.output ? (
                      <p className="mt-1 line-clamp-2 text-2xs text-muted-foreground">
                        {run.output}
                      </p>
                    ) : null}
                  </div>
                ))}
              </div>
            </div>
          ) : null}
        </div>
      </ScrollArea>

      {settingsOpen && status ? (
        <WagentSettingsDialog
          key={environmentId ?? "none"}
          open={settingsOpen}
          onOpenChange={setSettingsOpen}
          config={status.config}
          saving={savingSettings}
          onSave={handleSaveSettings}
        />
      ) : null}
    </aside>
  );
}
