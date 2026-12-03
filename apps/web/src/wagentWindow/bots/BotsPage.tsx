import { useAtomValue } from "@effect/atom-react";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import {
  ProviderInstanceId,
  type WagentBotBrainConfig,
  type WagentBotRecord,
  type WagentBotToolPreset,
  type WagentPendingInteraction,
} from "@t3tools/contracts";
import { T, useGT, Var } from "gt-react";
import {
  ArchiveRestoreIcon,
  BookMarkedIcon,
  BotIcon,
  CalendarDaysIcon,
  ClockIcon,
  FileTextIcon,
  GlobeIcon,
  HelpCircleIcon,
  MessageSquareIcon,
  PlusIcon,
  RotateCcwIcon,
  SaveIcon,
  SendIcon,
  SquareIcon,
  Trash2Icon,
  UsersIcon,
  WrenchIcon,
} from "lucide-react";
import { useState } from "react";

import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import { Checkbox } from "~/components/ui/checkbox";
import {
  Dialog,
  DialogClose,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "~/components/ui/dialog";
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
import { WagentApprovalSection } from "~/components/wagent/WagentPage";
import { m } from "~/i18n/messages";
import { cn } from "~/lib/utils";
import { useEnvironments } from "~/state/environments";
import { useAtomCommand } from "~/state/use-atom-command";
import {
  useWagentBotDetail,
  useWagentBotsList,
  useWagentDailyNote,
  useWagentLiveBots,
  wagentEnvironment,
} from "~/state/wagent";

import { useWagentWindowContext } from "../WagentWindowContext";
import { BotCapabilitiesTab } from "./BotCapabilitiesTab";
import { BotRoutinesTab } from "./BotRoutinesTab";
import { BotSkillsTab } from "./BotSkillsTab";
import { GroupRoomsPanel } from "./GroupRoomsPanel";

const SOUL_MAX_BYTES = 16 * 1024;
const MEMORY_MAX_BYTES = 32 * 1024;
const utf8Encoder = new TextEncoder();

function utf8ByteLength(text: string): number {
  return utf8Encoder.encode(text).byteLength;
}

type BotRightTab = "chat" | "soul" | "memory" | "daily" | "routines" | "skills" | "capabilities";

export function PendingInteractionList({
  interactions,
  canOperate,
  busyInteractionId,
  onAnswer,
}: {
  readonly interactions: ReadonlyArray<WagentPendingInteraction>;
  readonly canOperate: boolean;
  readonly busyInteractionId: string | null;
  readonly onAnswer: (interactionId: string, answer: string, optionId?: string) => void;
}) {
  const gt = useGT();
  const [draftAnswers, setDraftAnswers] = useState<Readonly<Record<string, string>>>({});

  if (interactions.length === 0) return null;

  return (
    <div className="space-y-2">
      {interactions.map((item) => {
        const busy = busyInteractionId === item.id;
        const draft = draftAnswers[item.id] ?? "";
        return (
          <div
            key={item.id}
            data-testid={`wagent-interaction-${item.id}`}
            className="space-y-2 rounded-lg border border-info/40 bg-info/10 p-3 text-xs"
          >
            <div className="flex items-center justify-between gap-2">
              <span className="flex items-center gap-1.5 font-medium text-foreground">
                <HelpCircleIcon className="size-3.5 text-info" />
                <T>Bot question</T>
              </span>
              <Badge variant="outline" size="sm">
                {item.shortCode}
              </Badge>
            </div>
            <p className="whitespace-pre-wrap text-foreground">{item.question}</p>
            {item.options.length > 0 ? (
              <div className="flex flex-wrap gap-1.5">
                {item.options.map((opt) => (
                  <Button
                    key={opt.id}
                    size="xs"
                    variant="secondary"
                    disabled={!canOperate || busy}
                    onClick={() => onAnswer(item.id, opt.label, opt.id)}
                  >
                    {opt.label}
                  </Button>
                ))}
              </div>
            ) : null}
            <div className="flex items-center gap-1.5">
              <Input
                size="compact"
                value={draft}
                disabled={!canOperate || busy}
                onChange={(e) =>
                  setDraftAnswers((prev) => ({
                    ...prev,
                    [item.id]: e.target.value,
                  }))
                }
                placeholder={gt("Type a reply...")}
              />
              <Button
                size="xs"
                disabled={!canOperate || busy || !draft.trim()}
                onClick={() => {
                  const trimmed = draft.trim();
                  if (!trimmed) return;
                  onAnswer(item.id, trimmed);
                  setDraftAnswers((prev) => {
                    const next = { ...prev };
                    delete next[item.id];
                    return next;
                  });
                }}
              >
                {busy ? <Spinner /> : <SendIcon className="size-3" />}
                <T>Reply</T>
              </Button>
            </div>
          </div>
        );
      })}
    </div>
  );
}

export function BotsPage() {
  const { environmentId, searchQuery } = useWagentWindowContext();
  return (
    <BotsPageContent
      key={environmentId ?? "none"}
      environmentId={environmentId}
      searchQuery={searchQuery}
    />
  );
}

function BotsPageContent(props: {
  readonly environmentId: ReturnType<typeof useWagentWindowContext>["environmentId"];
  readonly searchQuery: string;
}) {
  const gt = useGT();
  const { environmentId, searchQuery } = props;
  const { environments } = useEnvironments();
  const activeEnvironment = environments.find((env) => env.environmentId === environmentId) ?? null;
  const isConnected = activeEnvironment?.connection.phase === "connected";
  const supportsWagent = activeEnvironment?.serverConfig?.environment.capabilities.wagent === true;

  const canRead = useAtomValue(wagentEnvironment.readPermissionAtom(environmentId));
  const hasOperatePermission = useAtomValue(wagentEnvironment.send.permissionAtom(environmentId));
  const hasConfigurePermission = useAtomValue(
    wagentEnvironment.botsMutate.permissionAtom(environmentId),
  );
  const canOperate = Boolean(isConnected) && hasOperatePermission;
  const canConfigure = Boolean(isConnected) && hasConfigurePermission;
  const queryEnabled = environmentId !== null && Boolean(isConnected) && supportsWagent && canRead;

  const liveBotsQuery = useWagentLiveBots(environmentId, queryEnabled);
  const botsListQuery = useWagentBotsList(environmentId, queryEnabled);
  const bots: ReadonlyArray<WagentBotRecord> =
    liveBotsQuery.data?.bots ??
    (botsListQuery.data?.action === "listBots" ? botsListQuery.data.bots : []);
  const botRevision =
    liveBotsQuery.data?.botRevision ??
    (botsListQuery.data?.action === "listBots" ? botsListQuery.data.revision : 0);
  const t3ProviderEnabled =
    liveBotsQuery.data?.t3ProviderEnabled ??
    (botsListQuery.data?.action === "listBots"
      ? botsListQuery.data.t3ProviderEnabled
      : undefined) ??
    false;

  const [pageSection, setPageSection] = useState<"bots" | "rooms">("bots");
  const [selectedBotId, setSelectedBotId] = useState("default");
  const effectiveBotId = bots.some((b) => b.id === selectedBotId)
    ? selectedBotId
    : (bots[0]?.id ?? "default");
  const [activeTab, setActiveTab] = useState<BotRightTab>("chat");
  const [includeArchivedNotes, setIncludeArchivedNotes] = useState(false);
  const [selectedDailyDate, setSelectedDailyDate] = useState<string | null>(null);
  const [selectedDailyArchived, setSelectedDailyArchived] = useState(false);

  const detailQuery = useWagentBotDetail(
    environmentId,
    effectiveBotId,
    queryEnabled,
    includeArchivedNotes,
  );
  const detail = detailQuery.data?.action === "getBotDetail" ? detailQuery.data : null;
  const selectedBot = bots.find((b) => b.id === effectiveBotId) ?? detail?.bot ?? null;

  const dailyNoteQuery = useWagentDailyNote(
    environmentId,
    effectiveBotId,
    selectedDailyDate,
    selectedDailyArchived,
    queryEnabled && activeTab === "daily" && selectedDailyDate !== null,
  );
  const dailyDoc = dailyNoteQuery.data?.action === "getDailyNote" ? dailyNoteQuery.data.doc : null;

  const [promptDrafts, setPromptDrafts] = useState<Readonly<Record<string, string>>>({});
  const [sending, setSending] = useState(false);
  const [busyApprovalId, setBusyApprovalId] = useState<string | null>(null);
  const [busyInteractionId, setBusyInteractionId] = useState<string | null>(null);

  // Track edits keyed by `${environmentId}:${botId}:${serverHash}` so switching environments/bots or saving resets drafts safely.
  const [soulDrafts, setSoulDrafts] = useState<Readonly<Record<string, string>>>({});
  const [memoryDrafts, setMemoryDrafts] = useState<Readonly<Record<string, string>>>({});
  const [savingSoul, setSavingSoul] = useState(false);
  const [savingMemory, setSavingMemory] = useState(false);
  const [distilling, setDistilling] = useState(false);

  // Create Bot dialog state
  const [createOpen, setCreateOpen] = useState(false);
  const [newBotId, setNewBotId] = useState("");
  const [newBotName, setNewBotName] = useState("");
  const [newBotDesc, setNewBotDesc] = useState("");
  const [newBotTz, setNewBotTz] = useState(
    () => Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC",
  );
  const [newBotPreset, setNewBotPreset] = useState<WagentBotToolPreset>("research");
  const [newBotBrainKind, setNewBotBrainKind] = useState<"direct_api" | "t3_provider">(
    "direct_api",
  );
  const [newBotConnId, setNewBotConnId] = useState("deepseek");
  const [newBotModelId, setNewBotModelId] = useState("deepseek-v4-pro");
  const [newBotT3Provider, setNewBotT3Provider] = useState("codex");
  const [newBotT3Model, setNewBotT3Model] = useState("gpt-5.4");
  const [newBotT3RuntimeMode, setNewBotT3RuntimeMode] = useState<
    "approval-required" | "auto-accept-edits" | "full-access"
  >("approval-required");
  const [newBotAllowMcpDispatch, setNewBotAllowMcpDispatch] = useState(false);
  const [creatingBot, setCreatingBot] = useState(false);
  const [togglingMcpDispatch, setTogglingMcpDispatch] = useState(false);

  const sendCommand = useAtomCommand(wagentEnvironment.send, { reportFailure: false });
  const abortCommand = useAtomCommand(wagentEnvironment.abort, { reportFailure: false });
  const decideApprovalCommand = useAtomCommand(wagentEnvironment.decideApproval, {
    reportFailure: false,
  });
  const answerInteractionCommand = useAtomCommand(wagentEnvironment.answerInteraction, {
    reportFailure: false,
  });
  const botsMutateCommand = useAtomCommand(wagentEnvironment.botsMutate, { reportFailure: false });

  const filteredBots = searchQuery.trim()
    ? bots.filter((bot) => {
        const q = searchQuery.trim().toLowerCase();
        return (
          bot.name.toLowerCase().includes(q) ||
          bot.id.toLowerCase().includes(q) ||
          bot.description.toLowerCase().includes(q)
        );
      })
    : bots;

  const liveSessions = liveBotsQuery.data?.sessions ?? detail?.sessions ?? [];
  const mainSession =
    liveSessions.find(
      (s) => s.botId === effectiveBotId && s.sessionKey === `bot:${effectiveBotId}:main`,
    ) ?? null;
  const botInteractions = (
    liveBotsQuery.data?.pendingInteractions ??
    detail?.pendingInteractions ??
    []
  ).filter((i) => i.botId === effectiveBotId);
  const pendingApprovals = liveBotsQuery.data?.pendingApprovals ?? [];

  const envKey = environmentId ?? "";
  const matchedDetail = detail && detail.bot.id === effectiveBotId ? detail : null;
  const promptKey = `${envKey}:${effectiveBotId}`;
  const promptInput = promptDrafts[promptKey] ?? "";

  const soulKey = matchedDetail
    ? `${envKey}:${matchedDetail.bot.id}:${matchedDetail.soul.hash}`
    : null;
  const soulValue =
    soulKey !== null ? (soulDrafts[soulKey] ?? matchedDetail?.soul.content ?? "") : "";
  const soulBytes = utf8ByteLength(soulValue);

  const memoryKey = matchedDetail
    ? `${envKey}:${matchedDetail.bot.id}:${matchedDetail.memory.hash}`
    : null;
  const memoryValue =
    memoryKey !== null ? (memoryDrafts[memoryKey] ?? matchedDetail?.memory.content ?? "") : "";
  const memoryBytes = utf8ByteLength(memoryValue);

  const handleSend = async () => {
    const trimmed = promptInput.trim();
    const targetEnvId = environmentId;
    const targetBotId = effectiveBotId;
    const targetPromptKey = promptKey;
    if (!targetEnvId || !trimmed || !canOperate) return;
    setSending(true);
    try {
      const outcome = await sendCommand({
        environmentId: targetEnvId,
        input: { prompt: trimmed, botId: targetBotId },
      });
      if (outcome._tag === "Success") {
        setPromptDrafts((prev) => ({ ...prev, [targetPromptKey]: "" }));
      } else {
        toastManager.add({
          type: "error",
          title: gt("Failed to send message"),
          description: errorDisplayMessage(squashAtomCommandFailure(outcome), m),
        });
      }
    } finally {
      setSending(false);
    }
  };

  const handleResetSession = async () => {
    if (!environmentId || !canConfigure) return;
    const outcome = await botsMutateCommand({
      environmentId,
      input: {
        action: "resetBotSession",
        botId: effectiveBotId,
        sessionKey: `bot:${effectiveBotId}:main`,
      },
    });
    if (outcome._tag === "Success") {
      toastManager.add({
        type: "success",
        title: gt("Started new bot session"),
      });
    } else {
      toastManager.add({
        type: "error",
        title: gt("Failed to reset session"),
        description: errorDisplayMessage(squashAtomCommandFailure(outcome), m),
      });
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

  const handleSaveSoul = async () => {
    const targetEnvId = environmentId;
    const targetDetail = matchedDetail;
    const targetSoulKey = soulKey;
    const contentToSave = soulValue;
    if (!targetEnvId || !targetDetail || !targetSoulKey || !canConfigure) return;
    setSavingSoul(true);
    try {
      const outcome = await botsMutateCommand({
        environmentId: targetEnvId,
        input: {
          action: "updateBotSoul",
          botId: targetDetail.bot.id,
          content: contentToSave,
          expectedHash: targetDetail.soul.hash,
        },
      });
      if (outcome._tag === "Success") {
        setSoulDrafts((prev) => {
          const next = { ...prev };
          delete next[targetSoulKey];
          return next;
        });
        toastManager.add({ type: "success", title: gt("Saved SOUL.md") });
      } else {
        toastManager.add({
          type: "error",
          title: gt("Failed to save SOUL.md"),
          description: errorDisplayMessage(squashAtomCommandFailure(outcome), m),
        });
      }
    } finally {
      setSavingSoul(false);
    }
  };

  const handleSaveMemory = async () => {
    const targetEnvId = environmentId;
    const targetDetail = matchedDetail;
    const targetMemoryKey = memoryKey;
    const contentToSave = memoryValue;
    if (!targetEnvId || !targetDetail || !targetMemoryKey || !canConfigure) return;
    setSavingMemory(true);
    try {
      const outcome = await botsMutateCommand({
        environmentId: targetEnvId,
        input: {
          action: "updateBotMemory",
          botId: targetDetail.bot.id,
          content: contentToSave,
          expectedHash: targetDetail.memory.hash,
        },
      });
      if (outcome._tag === "Success") {
        setMemoryDrafts((prev) => {
          const next = { ...prev };
          delete next[targetMemoryKey];
          return next;
        });
        toastManager.add({ type: "success", title: gt("Saved MEMORY.md") });
      } else {
        toastManager.add({
          type: "error",
          title: gt("Failed to save MEMORY.md"),
          description: errorDisplayMessage(squashAtomCommandFailure(outcome), m),
        });
      }
    } finally {
      setSavingMemory(false);
    }
  };

  const handleDistillSelectedDate = async () => {
    const targetEnvId = environmentId;
    const targetDetail = matchedDetail;
    const targetDate = selectedDailyDate;
    if (!targetEnvId || !targetDetail || !targetDate || !canConfigure) return;
    setDistilling(true);
    try {
      const outcome = await botsMutateCommand({
        environmentId: targetEnvId,
        input: {
          action: "distillDailyNotes",
          botId: targetDetail.bot.id,
          dates: [targetDate],
          expectedMemoryHash: targetDetail.memory.hash,
        },
      });
      if (outcome._tag === "Success") {
        toastManager.add({
          type: "success",
          title: gt("Distilled daily note into MEMORY.md"),
        });
      } else {
        toastManager.add({
          type: "error",
          title: gt("Failed to distill daily note"),
          description: errorDisplayMessage(squashAtomCommandFailure(outcome), m),
        });
      }
    } finally {
      setDistilling(false);
    }
  };

  const handleCreateBot = async () => {
    if (!environmentId || !canConfigure) return;
    const cleanId = newBotId.trim().toLowerCase();
    const cleanName = newBotName.trim();
    if (!cleanId || !cleanName) return;
    const brain: WagentBotBrainConfig =
      newBotBrainKind === "t3_provider" && newBotPreset === "full" && t3ProviderEnabled
        ? {
            kind: "t3_provider",
            modelSelection: {
              instanceId: ProviderInstanceId.make(newBotT3Provider.trim() || "codex"),
              model: newBotT3Model.trim() || "gpt-5.4",
            },
            runtimeMode: newBotT3RuntimeMode,
          }
        : {
            kind: "direct_api",
            connectionId: newBotConnId.trim() || "deepseek",
            modelId: newBotModelId.trim() || "deepseek-v4-pro",
            thinking: "medium",
          };
    setCreatingBot(true);
    try {
      const outcome = await botsMutateCommand({
        environmentId,
        input: {
          action: "upsertBot",
          expectedRevision: botRevision,
          bot: {
            id: cleanId,
            name: cleanName,
            description: newBotDesc.trim(),
            timezone: newBotTz.trim() || "UTC",
            toolPreset: newBotPreset,
            brain,
            enabled: true,
            allowMcpDispatch: newBotAllowMcpDispatch,
          },
        },
      });
      if (outcome._tag === "Success" && outcome.value.action === "upsertBot") {
        setSelectedBotId(outcome.value.bot.id);
        setCreateOpen(false);
        setNewBotId("");
        setNewBotName("");
        setNewBotDesc("");
        setNewBotBrainKind("direct_api");
        setNewBotAllowMcpDispatch(false);
        toastManager.add({ type: "success", title: gt("Created bot") });
      } else if (outcome._tag !== "Success") {
        toastManager.add({
          type: "error",
          title: gt("Failed to create bot"),
          description: errorDisplayMessage(squashAtomCommandFailure(outcome), m),
        });
      }
    } finally {
      setCreatingBot(false);
    }
  };

  const handleToggleAllowMcpDispatch = async (bot: WagentBotRecord, nextAllowed: boolean) => {
    if (!environmentId || !canConfigure) return;
    setTogglingMcpDispatch(true);
    try {
      const outcome = await botsMutateCommand({
        environmentId,
        input: {
          action: "upsertBot",
          expectedRevision: botRevision,
          bot: {
            id: bot.id,
            allowMcpDispatch: nextAllowed,
          },
        },
      });
      if (outcome._tag === "Success") {
        toastManager.add({
          type: "success",
          title: nextAllowed
            ? gt("Enabled MCP dispatch for bot")
            : gt("Disabled MCP dispatch for bot"),
        });
      } else {
        toastManager.add({
          type: "error",
          title: gt("Failed to update MCP dispatch setting"),
          description: errorDisplayMessage(squashAtomCommandFailure(outcome), m),
        });
      }
    } finally {
      setTogglingMcpDispatch(false);
    }
  };

  const handleDeleteBot = async (botId: string) => {
    if (!environmentId || !canConfigure || botId === "default") return;
    const outcome = await botsMutateCommand({
      environmentId,
      input: {
        action: "deleteBot",
        expectedRevision: botRevision,
        botId,
      },
    });
    if (outcome._tag === "Success") {
      if (effectiveBotId === botId) {
        setSelectedBotId("default");
      }
      toastManager.add({ type: "success", title: gt("Deleted bot") });
    } else {
      toastManager.add({
        type: "error",
        title: gt("Failed to delete bot"),
        description: errorDisplayMessage(squashAtomCommandFailure(outcome), m),
      });
    }
  };

  if (!supportsWagent || !canRead) {
    return (
      <div className="flex h-full items-center justify-center p-6 text-sm text-muted-foreground">
        <T>Connect to an environment with Wagent enabled to manage Bots.</T>
      </div>
    );
  }

  return (
    <div
      data-testid="wagent-bots-page"
      className="flex h-full min-h-0 w-full flex-col overflow-hidden"
    >
      {/* Top mode switcher: Bots vs Multi-Bot GroupRooms */}
      <div className="flex shrink-0 items-center justify-between border-b border-border/75 bg-card/65 px-3 py-1.5 text-xs">
        <nav className="flex items-center rounded-lg border border-border/70 bg-muted/45 p-0.5">
          <button
            type="button"
            data-testid="wagent-section-bots"
            onClick={() => setPageSection("bots")}
            className={cn(
              "flex items-center gap-1.5 rounded-md px-2.5 py-1 font-medium transition",
              pageSection === "bots"
                ? "bg-background text-foreground shadow-xs"
                : "text-muted-foreground hover:text-foreground",
            )}
          >
            <BotIcon className="size-3.5" />
            <T>Bots</T>
            <Badge variant="secondary" size="sm">
              {bots.length}
            </Badge>
          </button>
          <button
            type="button"
            data-testid="wagent-section-rooms"
            onClick={() => setPageSection("rooms")}
            className={cn(
              "flex items-center gap-1.5 rounded-md px-2.5 py-1 font-medium transition",
              pageSection === "rooms"
                ? "bg-background text-foreground shadow-xs"
                : "text-muted-foreground hover:text-foreground",
            )}
          >
            <UsersIcon className="size-3.5" />
            <T>GroupRooms</T>
          </button>
        </nav>
      </div>

      {pageSection === "rooms" && environmentId !== null ? (
        <GroupRoomsPanel
          environmentId={environmentId}
          bots={bots}
          canConfigure={canConfigure}
          liveBotsSeq={liveBotsQuery.data?.seq}
          searchQuery={searchQuery}
        />
      ) : (
        <div className="flex min-h-0 flex-1 overflow-hidden">
          {/* Left column: Bot List */}
          <aside className="flex w-64 shrink-0 flex-col border-r border-border/75 bg-card/55">
            <div className="flex items-center justify-between border-b border-border/70 px-3 py-2.5">
              <div className="flex items-center gap-1.5 text-xs font-semibold">
                <BotIcon className="size-3.5 text-primary" />
                <T>Bots</T>
                <Badge variant="secondary" size="sm">
                  {bots.length}
                </Badge>
              </div>
              {canConfigure ? (
                <Button
                  size="xs"
                  variant="outline"
                  data-testid="wagent-new-bot-btn"
                  onClick={() => setCreateOpen(true)}
                >
                  <PlusIcon className="size-3" />
                  <T>New</T>
                </Button>
              ) : null}
            </div>

            <ScrollArea className="min-h-0 flex-1">
              <div className="space-y-1 p-2">
                {filteredBots.map((bot) => {
                  const selected = bot.id === effectiveBotId;
                  const botSession = liveSessions.find(
                    (s) => s.botId === bot.id && s.sessionKey === `bot:${bot.id}:main`,
                  );
                  const botAskCount = (liveBotsQuery.data?.pendingInteractions ?? []).filter(
                    (i) => i.botId === bot.id,
                  ).length;
                  return (
                    <button
                      key={bot.id}
                      type="button"
                      data-testid={`wagent-bot-item-${bot.id}`}
                      onClick={() => {
                        setSelectedBotId(bot.id);
                        setSelectedDailyDate(null);
                      }}
                      className={cn(
                        "flex w-full flex-col gap-1 rounded-lg border px-2.5 py-2 text-left transition",
                        selected
                          ? "border-primary/40 bg-primary/10 text-foreground"
                          : "border-transparent hover:bg-muted/60 text-muted-foreground hover:text-foreground",
                      )}
                    >
                      <div className="flex items-center justify-between gap-1.5">
                        <span className="truncate text-xs font-medium text-foreground">
                          {bot.name}
                        </span>
                        <div className="flex items-center gap-1">
                          {botSession?.running ? <Spinner /> : null}
                          {botAskCount > 0 ? (
                            <Badge variant="info" size="sm">
                              {botAskCount}
                            </Badge>
                          ) : null}
                          <Badge variant="outline" size="sm">
                            {bot.toolPreset}
                          </Badge>
                        </div>
                      </div>
                      <div className="flex items-center justify-between text-2xs text-muted-foreground">
                        <span className="truncate font-mono">{bot.id}</span>
                        <span className="truncate">{bot.timezone}</span>
                      </div>
                    </button>
                  );
                })}
              </div>
            </ScrollArea>
          </aside>

          {/* Right column: Selected Bot Workspace (Chat / SOUL / MEMORY / Daily Notes) */}
          <section className="flex min-w-0 flex-1 flex-col overflow-hidden">
            <div className="flex shrink-0 items-center justify-between gap-2 border-b border-border/70 bg-card/35 px-4 py-2">
              <div className="min-w-0">
                <div className="flex items-center gap-2">
                  <h2 className="truncate text-sm font-semibold">
                    {detail?.bot.name ?? effectiveBotId}
                  </h2>
                  <Badge variant="secondary" size="sm">
                    {detail?.bot.toolPreset ?? "research"}
                  </Badge>
                  {detail?.bot.brain.kind === "direct_api" ? (
                    <span className="truncate font-mono text-2xs text-muted-foreground">
                      {detail.bot.brain.connectionId}/{detail.bot.brain.modelId}
                    </span>
                  ) : detail?.bot.brain.kind === "t3_provider" ? (
                    <Badge variant="outline" size="sm">
                      <T>T3 Provider</T>
                      {`: ${String((detail.bot.brain.modelSelection as { readonly model?: unknown }).model ?? "provider")} (${detail.bot.brain.runtimeMode})`}
                    </Badge>
                  ) : null}
                  {detail?.bot ? (
                    <label className="flex items-center gap-1.5 text-2xs text-muted-foreground">
                      <Checkbox
                        checked={detail.bot.allowMcpDispatch === true}
                        disabled={!canConfigure || togglingMcpDispatch}
                        onCheckedChange={(checked) =>
                          void handleToggleAllowMcpDispatch(detail.bot, checked === true)
                        }
                      />
                      <T>Allow MCP dispatch</T>
                    </label>
                  ) : null}
                </div>
                {detail?.bot.description ? (
                  <p className="truncate text-2xs text-muted-foreground">
                    {detail.bot.description}
                  </p>
                ) : null}
              </div>

              <div className="flex items-center gap-2">
                <nav className="flex items-center rounded-lg border border-border/70 bg-muted/45 p-0.5 text-xs">
                  <button
                    type="button"
                    data-testid="wagent-bot-tab-chat"
                    onClick={() => setActiveTab("chat")}
                    className={cn(
                      "flex items-center gap-1 rounded-md px-2.5 py-1 font-medium transition",
                      activeTab === "chat"
                        ? "bg-background text-foreground shadow-xs"
                        : "text-muted-foreground hover:text-foreground",
                    )}
                  >
                    <MessageSquareIcon className="size-3.5" />
                    <T>Chat</T>
                  </button>
                  <button
                    type="button"
                    data-testid="wagent-bot-tab-soul"
                    onClick={() => setActiveTab("soul")}
                    className={cn(
                      "flex items-center gap-1 rounded-md px-2.5 py-1 font-medium transition",
                      activeTab === "soul"
                        ? "bg-background text-foreground shadow-xs"
                        : "text-muted-foreground hover:text-foreground",
                    )}
                  >
                    <FileTextIcon className="size-3.5" />
                    {/* oxlint-disable-next-line t3code/no-untranslated-copy -- canonical filename */}
                    {"SOUL.md"}
                  </button>
                  <button
                    type="button"
                    data-testid="wagent-bot-tab-memory"
                    onClick={() => setActiveTab("memory")}
                    className={cn(
                      "flex items-center gap-1 rounded-md px-2.5 py-1 font-medium transition",
                      activeTab === "memory"
                        ? "bg-background text-foreground shadow-xs"
                        : "text-muted-foreground hover:text-foreground",
                    )}
                  >
                    <BookMarkedIcon className="size-3.5" />
                    {/* oxlint-disable-next-line t3code/no-untranslated-copy -- canonical filename */}
                    {"MEMORY.md"}
                  </button>
                  <button
                    type="button"
                    data-testid="wagent-bot-tab-daily"
                    onClick={() => setActiveTab("daily")}
                    className={cn(
                      "flex items-center gap-1 rounded-md px-2.5 py-1 font-medium transition",
                      activeTab === "daily"
                        ? "bg-background text-foreground shadow-xs"
                        : "text-muted-foreground hover:text-foreground",
                    )}
                  >
                    <CalendarDaysIcon className="size-3.5" />
                    <T>Daily Notes</T>
                  </button>
                  <button
                    type="button"
                    data-testid="wagent-bot-tab-routines"
                    onClick={() => setActiveTab("routines")}
                    className={cn(
                      "flex items-center gap-1 rounded-md px-2.5 py-1 font-medium transition",
                      activeTab === "routines"
                        ? "bg-background text-foreground shadow-xs"
                        : "text-muted-foreground hover:text-foreground",
                    )}
                  >
                    <ClockIcon className="size-3.5" />
                    <T>Routines</T>
                  </button>
                  <button
                    type="button"
                    data-testid="wagent-bot-tab-skills"
                    onClick={() => setActiveTab("skills")}
                    className={cn(
                      "flex items-center gap-1 rounded-md px-2.5 py-1 font-medium transition",
                      activeTab === "skills"
                        ? "bg-background text-foreground shadow-xs"
                        : "text-muted-foreground hover:text-foreground",
                    )}
                  >
                    <WrenchIcon className="size-3.5" />
                    <T>Skills</T>
                  </button>
                  <button
                    type="button"
                    data-testid="wagent-bot-tab-capabilities"
                    onClick={() => setActiveTab("capabilities")}
                    className={cn(
                      "flex items-center gap-1 rounded-md px-2.5 py-1 font-medium transition",
                      activeTab === "capabilities"
                        ? "bg-background text-foreground shadow-xs"
                        : "text-muted-foreground hover:text-foreground",
                    )}
                  >
                    <GlobeIcon className="size-3.5" />
                    <T>Capabilities</T>
                  </button>
                </nav>

                {canConfigure && effectiveBotId !== "default" ? (
                  <Button
                    size="icon-xs"
                    variant="ghost"
                    aria-label={gt("Delete bot")}
                    onClick={() => void handleDeleteBot(effectiveBotId)}
                  >
                    <Trash2Icon className="size-3.5 text-destructive" />
                  </Button>
                ) : null}
              </div>
            </div>

            {activeTab === "chat" ? (
              <div className="flex min-h-0 flex-1 flex-col">
                <ScrollArea className="min-h-0 flex-1">
                  <div className="mx-auto max-w-3xl space-y-3 p-4 text-xs">
                    <WagentApprovalSection
                      approvals={pendingApprovals}
                      canOperate={canOperate}
                      busyApprovalId={busyApprovalId}
                      onDecide={(id, allow) => void handleDecideApproval(id, allow)}
                    />

                    <PendingInteractionList
                      interactions={botInteractions}
                      canOperate={canOperate}
                      busyInteractionId={busyInteractionId}
                      onAnswer={(id, answer, optId) =>
                        void handleAnswerInteraction(id, answer, optId)
                      }
                    />

                    {mainSession?.activeRun ? (
                      <div className="space-y-2 rounded-lg border border-info/40 bg-info/5 p-3">
                        <div className="flex items-center justify-between gap-2">
                          <div className="flex items-center gap-2 font-medium">
                            <Spinner />
                            <span className="truncate">{mainSession.activeRun.prompt}</span>
                          </div>
                          <Badge variant="outline" size="sm">
                            {mainSession.activeRun.status}
                          </Badge>
                        </div>
                        {mainSession.activeRun.output ? (
                          <pre className="whitespace-pre-wrap font-sans text-xs text-foreground">
                            {mainSession.activeRun.output}
                          </pre>
                        ) : null}
                      </div>
                    ) : null}

                    {mainSession && mainSession.recentRuns.length > 0 ? (
                      <div className="space-y-2">
                        {mainSession.recentRuns.map((run) => (
                          <div
                            key={run.id}
                            className="space-y-1.5 rounded-lg border border-border/70 bg-card/50 p-3"
                          >
                            <div className="flex items-center justify-between gap-2">
                              <span className="font-medium text-foreground">{run.prompt}</span>
                              <div className="flex items-center gap-1.5">
                                <Badge variant="outline" size="sm">
                                  {run.source}
                                </Badge>
                                <Badge
                                  variant={run.status === "failed" ? "destructive" : "secondary"}
                                  size="sm"
                                >
                                  {run.status}
                                </Badge>
                              </div>
                            </div>
                            {run.error ? (
                              <p className="text-destructive">{run.error}</p>
                            ) : run.output ? (
                              <p className="whitespace-pre-wrap text-muted-foreground">
                                {run.output}
                              </p>
                            ) : null}
                          </div>
                        ))}
                      </div>
                    ) : !mainSession?.activeRun ? (
                      <div className="py-12 text-center text-muted-foreground">
                        <T>No conversation yet in this bot&apos;s Owner main session.</T>
                      </div>
                    ) : null}
                  </div>
                </ScrollArea>

                <div className="shrink-0 border-t border-border/70 bg-card/45 p-3">
                  <div className="mx-auto flex max-w-3xl flex-col gap-2">
                    <Textarea
                      rows={2}
                      value={promptInput}
                      onChange={(e) =>
                        setPromptDrafts((prev) => ({
                          ...prev,
                          [promptKey]: e.target.value,
                        }))
                      }
                      placeholder={gt("Message this bot (Owner main session)...")}
                    />
                    <div className="flex items-center justify-between">
                      <div className="flex items-center gap-1.5">
                        {canConfigure ? (
                          <Button
                            size="xs"
                            variant="outline"
                            onClick={() => void handleResetSession()}
                          >
                            <RotateCcwIcon className="size-3" />
                            <T>New Session</T>
                          </Button>
                        ) : null}
                        {mainSession?.running && environmentId ? (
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
                      <Button
                        size="xs"
                        disabled={!canOperate || sending || !promptInput.trim()}
                        onClick={() => void handleSend()}
                      >
                        {sending ? <Spinner /> : <SendIcon className="size-3" />}
                        <T>Send</T>
                      </Button>
                    </div>
                  </div>
                </div>
              </div>
            ) : activeTab === "soul" ? (
              <div className="flex min-h-0 flex-1 flex-col gap-3 p-4 text-xs">
                <div className="flex items-center justify-between">
                  <p className="text-muted-foreground">
                    <T>
                      Bot identity & persona prompt (max 16 KiB, editable only by Owner via desktop
                      UI).
                    </T>
                  </p>
                  <div className="flex items-center gap-2">
                    <span className={cn(soulBytes > SOUL_MAX_BYTES && "text-destructive")}>
                      <T>
                        <Var>{soulBytes}</Var> / 16384 B
                      </T>
                    </span>
                    <Button
                      size="xs"
                      disabled={
                        !canConfigure || savingSoul || !matchedDetail || soulBytes > SOUL_MAX_BYTES
                      }
                      onClick={() => void handleSaveSoul()}
                    >
                      {savingSoul ? <Spinner /> : <SaveIcon className="size-3" />}
                      <T>Save SOUL.md</T>
                    </Button>
                  </div>
                </div>
                <Textarea
                  className="min-h-0 flex-1"
                  value={soulValue}
                  disabled={!canConfigure || soulKey === null}
                  onChange={(e) => {
                    if (soulKey === null) return;
                    setSoulDrafts((prev) => ({
                      ...prev,
                      [soulKey]: e.target.value,
                    }));
                  }}
                  placeholder={gt("Define this bot's role, tone, and boundaries...")}
                />
              </div>
            ) : activeTab === "memory" ? (
              <div className="flex min-h-0 flex-1 flex-col gap-3 p-4 text-xs">
                <div className="flex items-center justify-between">
                  <p className="text-muted-foreground">
                    <T>
                      Long-term Owner preferences (max 32 KiB). Injected strictly into Owner main
                      session only, never paired DMs or groups.
                    </T>
                  </p>
                  <div className="flex items-center gap-2">
                    <span className={cn(memoryBytes > MEMORY_MAX_BYTES && "text-destructive")}>
                      <T>
                        <Var>{memoryBytes}</Var> / 32768 B
                      </T>
                    </span>
                    <Button
                      size="xs"
                      disabled={
                        !canConfigure ||
                        savingMemory ||
                        !matchedDetail ||
                        memoryBytes > MEMORY_MAX_BYTES
                      }
                      onClick={() => void handleSaveMemory()}
                    >
                      {savingMemory ? <Spinner /> : <SaveIcon className="size-3" />}
                      <T>Save MEMORY.md</T>
                    </Button>
                  </div>
                </div>
                <Textarea
                  className="min-h-0 flex-1"
                  value={memoryValue}
                  disabled={!canConfigure || memoryKey === null}
                  onChange={(e) => {
                    if (memoryKey === null) return;
                    setMemoryDrafts((prev) => ({
                      ...prev,
                      [memoryKey]: e.target.value,
                    }));
                  }}
                  placeholder={gt("Record stable long-term preferences and conventions...")}
                />
              </div>
            ) : activeTab === "daily" ? (
              <div className="flex min-h-0 flex-1 overflow-hidden text-xs">
                <div className="flex w-52 shrink-0 flex-col border-r border-border/70 p-3">
                  <label className="mb-2 flex items-center gap-1.5 text-2xs text-muted-foreground">
                    <Checkbox
                      checked={includeArchivedNotes}
                      onCheckedChange={(checked) => setIncludeArchivedNotes(checked === true)}
                    />
                    <T>Show archived (&gt;30d)</T>
                  </label>
                  <ScrollArea className="min-h-0 flex-1">
                    <div className="space-y-1">
                      {(detail?.dailyNotes ?? []).map((note) => {
                        const active =
                          selectedDailyDate === note.date &&
                          selectedDailyArchived === note.archived;
                        return (
                          <button
                            key={`${note.date}-${String(note.archived)}`}
                            type="button"
                            onClick={() => {
                              setSelectedDailyDate(note.date);
                              setSelectedDailyArchived(note.archived);
                            }}
                            className={cn(
                              "flex w-full items-center justify-between rounded-md px-2 py-1.5 text-left transition",
                              active
                                ? "bg-primary/15 text-foreground"
                                : "text-muted-foreground hover:bg-muted/60 hover:text-foreground",
                            )}
                          >
                            <span className="font-mono">{note.date}</span>
                            {note.archived ? (
                              <Badge variant="outline" size="sm">
                                <T>archived</T>
                              </Badge>
                            ) : null}
                          </button>
                        );
                      })}
                      {(detail?.dailyNotes ?? []).length === 0 ? (
                        <p className="py-6 text-center text-muted-foreground">
                          <T>No daily notes yet.</T>
                        </p>
                      ) : null}
                    </div>
                  </ScrollArea>
                </div>

                <div className="flex min-w-0 flex-1 flex-col gap-3 p-4">
                  <div className="flex items-center justify-between">
                    <span className="font-mono font-medium">
                      {selectedDailyDate ?? gt("Select a date")}
                    </span>
                    {selectedDailyDate && !selectedDailyArchived && canConfigure ? (
                      <Button
                        size="xs"
                        variant="secondary"
                        disabled={distilling || !dailyDoc?.content.trim()}
                        onClick={() => void handleDistillSelectedDate()}
                      >
                        {distilling ? <Spinner /> : <ArchiveRestoreIcon className="size-3" />}
                        <T>Distill to MEMORY.md</T>
                      </Button>
                    ) : null}
                  </div>
                  <div className="flex min-h-0 flex-1 rounded-lg border border-border/70 bg-muted/20 p-3">
                    <ScrollArea className="min-h-0 flex-1">
                      <pre className="whitespace-pre-wrap font-mono text-xs text-foreground">
                        {dailyDoc?.content || gt("Select a daily note to inspect its entries.")}
                      </pre>
                    </ScrollArea>
                  </div>
                </div>
              </div>
            ) : activeTab === "routines" && selectedBot && environmentId !== null ? (
              <BotRoutinesTab
                environmentId={environmentId}
                bot={selectedBot}
                canConfigure={canConfigure}
              />
            ) : activeTab === "skills" && selectedBot && environmentId !== null ? (
              <BotSkillsTab
                environmentId={environmentId}
                bot={selectedBot}
                canConfigure={canConfigure}
              />
            ) : activeTab === "capabilities" && selectedBot && environmentId !== null ? (
              <BotCapabilitiesTab
                environmentId={environmentId}
                bot={detail?.bot ?? selectedBot}
                allBots={bots}
                botRevision={botRevision}
                t3ProviderEnabled={t3ProviderEnabled}
                codingThreads={detail?.codingThreads ?? []}
                canConfigure={canConfigure}
              />
            ) : null}
          </section>
        </div>
      )}

      {/* New Bot Dialog */}
      <Dialog open={createOpen} onOpenChange={setCreateOpen}>
        <DialogPopup>
          <DialogHeader>
            <DialogTitle>
              <T>Create Wagent Bot</T>
            </DialogTitle>
            <DialogDescription>
              <T>Configure a new Direct API bot with isolated sessions and four-layer memory.</T>
            </DialogDescription>
          </DialogHeader>
          <DialogPanel>
            <div className="space-y-3 text-xs">
              <div className="space-y-1">
                <Label>
                  <T>Bot ID</T>
                </Label>
                <Input
                  size="compact"
                  value={newBotId}
                  onChange={(e) => setNewBotId(e.target.value)}
                  placeholder={gt("paper-assistant")}
                />
              </div>
              <div className="space-y-1">
                <Label>
                  <T>Display Name</T>
                </Label>
                <Input
                  size="compact"
                  value={newBotName}
                  onChange={(e) => setNewBotName(e.target.value)}
                  placeholder={gt("Paper Assistant")}
                />
              </div>
              <div className="space-y-1">
                <Label>
                  <T>Description</T>
                </Label>
                <Input
                  size="compact"
                  value={newBotDesc}
                  onChange={(e) => setNewBotDesc(e.target.value)}
                  placeholder={gt("Reads papers and organizes daily notes")}
                />
              </div>
              <div className="grid grid-cols-2 gap-2">
                <div className="space-y-1">
                  <Label>
                    <T>IANA Timezone</T>
                  </Label>
                  <Input
                    size="compact"
                    value={newBotTz}
                    onChange={(e) => setNewBotTz(e.target.value)}
                    placeholder={gt("Asia/Shanghai")}
                  />
                </div>
                <div className="space-y-1">
                  <Label>
                    <T>Tool Preset</T>
                  </Label>
                  <Select
                    value={newBotPreset}
                    onValueChange={(value) => {
                      if (value === "research" || value === "full") {
                        setNewBotPreset(value);
                        if (value !== "full") {
                          setNewBotBrainKind("direct_api");
                        }
                      }
                    }}
                  >
                    <SelectTrigger size="compact">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectPopup>
                      <SelectItem value="research">
                        <T>research (Direct API)</T>
                      </SelectItem>
                      <SelectItem value="full">
                        <T>full (Owner only)</T>
                      </SelectItem>
                    </SelectPopup>
                  </Select>
                </div>
              </div>
              <div className="space-y-1">
                <Label>
                  <T>Brain Engine</T>
                </Label>
                <Select
                  value={newBotBrainKind}
                  onValueChange={(value) => {
                    if (value === "direct_api" || value === "t3_provider") {
                      setNewBotBrainKind(value);
                    }
                  }}
                >
                  <SelectTrigger size="compact">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectPopup>
                    <SelectItem value="direct_api">
                      <T>Direct API (recommended)</T>
                    </SelectItem>
                    <SelectItem
                      value="t3_provider"
                      disabled={!t3ProviderEnabled || newBotPreset !== "full"}
                    >
                      <T>T3 Provider Agent (Owner main + full only)</T>
                    </SelectItem>
                  </SelectPopup>
                </Select>
                {!t3ProviderEnabled ? (
                  <p className="text-2xs text-muted-foreground">
                    <T>
                      T3 Provider mode is disabled by server setting. Enable wagentT3ProviderEnabled
                      to opt in.
                    </T>
                  </p>
                ) : null}
              </div>
              {newBotBrainKind === "t3_provider" && newBotPreset === "full" && t3ProviderEnabled ? (
                <div className="space-y-2 rounded-md border border-warning/40 bg-warning/10 p-2.5">
                  <p className="text-2xs text-foreground">
                    <T>
                      Warning: T3 Provider runs local CLI/provider agents with host-user permissions
                      inside an isolated Bot workspace and is strictly limited to Owner main
                      sessions.
                    </T>
                  </p>
                  <div className="grid grid-cols-3 gap-2">
                    <div className="space-y-1">
                      <Label>
                        <T>Provider</T>
                      </Label>
                      <Input
                        size="compact"
                        value={newBotT3Provider}
                        onChange={(e) => setNewBotT3Provider(e.target.value)}
                      />
                    </div>
                    <div className="space-y-1">
                      <Label>
                        <T>Model</T>
                      </Label>
                      <Input
                        size="compact"
                        value={newBotT3Model}
                        onChange={(e) => setNewBotT3Model(e.target.value)}
                      />
                    </div>
                    <div className="space-y-1">
                      <Label>
                        <T>Runtime Mode</T>
                      </Label>
                      <Select
                        value={newBotT3RuntimeMode}
                        onValueChange={(value) => {
                          if (
                            value === "approval-required" ||
                            value === "auto-accept-edits" ||
                            value === "full-access"
                          ) {
                            setNewBotT3RuntimeMode(value);
                          }
                        }}
                      >
                        <SelectTrigger size="compact">
                          <SelectValue />
                        </SelectTrigger>
                        <SelectPopup>
                          <SelectItem value="approval-required">
                            <T>approval-required</T>
                          </SelectItem>
                          <SelectItem value="auto-accept-edits">
                            <T>auto-accept-edits</T>
                          </SelectItem>
                          <SelectItem value="full-access">
                            <T>full-access</T>
                          </SelectItem>
                        </SelectPopup>
                      </Select>
                    </div>
                  </div>
                </div>
              ) : (
                <div className="grid grid-cols-2 gap-2">
                  <div className="space-y-1">
                    <Label>
                      <T>Connection ID / Provider</T>
                    </Label>
                    <Input
                      size="compact"
                      value={newBotConnId}
                      onChange={(e) => setNewBotConnId(e.target.value)}
                    />
                  </div>
                  <div className="space-y-1">
                    <Label>
                      <T>Model ID</T>
                    </Label>
                    <Input
                      size="compact"
                      value={newBotModelId}
                      onChange={(e) => setNewBotModelId(e.target.value)}
                    />
                  </div>
                </div>
              )}
              <label className="flex items-center gap-2 text-2xs text-muted-foreground">
                <Checkbox
                  checked={newBotAllowMcpDispatch}
                  onCheckedChange={(checked) => setNewBotAllowMcpDispatch(checked === true)}
                />
                <T>Allow coding agents to dispatch tasks via wagent_dispatch MCP tool</T>
              </label>
            </div>
          </DialogPanel>
          <DialogFooter>
            <DialogClose render={<Button size="xs" variant="outline" />}>
              <T>Cancel</T>
            </DialogClose>
            <Button
              size="xs"
              disabled={creatingBot || !newBotId.trim() || !newBotName.trim()}
              onClick={() => void handleCreateBot()}
            >
              {creatingBot ? <Spinner /> : <PlusIcon className="size-3" />}
              <T>Create</T>
            </Button>
          </DialogFooter>
        </DialogPopup>
      </Dialog>
    </div>
  );
}
