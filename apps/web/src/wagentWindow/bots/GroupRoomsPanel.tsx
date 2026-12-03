import { RegistryContext } from "@effect/atom-react";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type {
  EnvironmentId,
  WagentBotRecord,
  WagentGroupRoomRecord,
  WagentGroupRoomStatus,
} from "@t3tools/contracts";
import { T, useGT, Var } from "gt-react";
import {
  BotIcon,
  PencilIcon,
  PlayIcon,
  PlusIcon,
  SquareIcon,
  Trash2Icon,
  UsersIcon,
} from "lucide-react";
import { useContext, useEffect, useState } from "react";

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
import { Spinner } from "~/components/ui/spinner";
import { Textarea } from "~/components/ui/textarea";
import { toastManager } from "~/components/ui/toast";
import { m } from "~/i18n/messages";
import { cn } from "~/lib/utils";
import { useAtomCommand } from "~/state/use-atom-command";
import { useWagentGroupRooms, wagentEnvironment } from "~/state/wagent";

function statusBadgeVariant(
  status: WagentGroupRoomStatus,
): "default" | "secondary" | "destructive" | "outline" | "info" | "warning" | "success" {
  switch (status) {
    case "running":
      return "info";
    case "completed":
      return "success";
    case "budget_exhausted":
      return "warning";
    case "failed":
      return "destructive";
    case "stopped":
    case "idle":
      return "outline";
  }
}

export function GroupRoomsPanel({
  environmentId,
  bots,
  canConfigure,
  liveBotsSeq,
  searchQuery,
}: {
  readonly environmentId: EnvironmentId;
  readonly bots: ReadonlyArray<WagentBotRecord>;
  readonly canConfigure: boolean;
  readonly liveBotsSeq: number | undefined;
  readonly searchQuery: string;
}) {
  const gt = useGT();
  const atomRegistry = useContext(RegistryContext);
  const roomsQuery = useWagentGroupRooms(environmentId, true);
  const botsMutateCommand = useAtomCommand(wagentEnvironment.botsMutate, { reportFailure: false });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Invalidates AtomRegistry GroupRoom queries when the server bot event stream advances so live turns refresh.
  useEffect(() => {
    if (liveBotsSeq === undefined) return;
    wagentEnvironment.invalidate(atomRegistry, environmentId);
  }, [atomRegistry, environmentId, liveBotsSeq]);

  const roomsData = roomsQuery.data?.action === "listGroupRooms" ? roomsQuery.data : null;
  const rooms: ReadonlyArray<WagentGroupRoomRecord> = roomsData?.rooms ?? [];
  const roomsRevision = roomsData?.revision ?? 0;

  const eligibleBots = bots.filter((b) => b.enabled && b.brain.kind === "direct_api");

  const filteredRooms = searchQuery.trim()
    ? rooms.filter((room) => {
        const q = searchQuery.trim().toLowerCase();
        return (
          room.name.toLowerCase().includes(q) ||
          room.id.toLowerCase().includes(q) ||
          room.topic.toLowerCase().includes(q)
        );
      })
    : rooms;

  const [selectedRoomId, setSelectedRoomId] = useState<string | null>(null);
  const effectiveRoomId =
    selectedRoomId !== null && rooms.some((r) => r.id === selectedRoomId)
      ? selectedRoomId
      : (rooms[0]?.id ?? null);
  const selectedRoom = rooms.find((r) => r.id === effectiveRoomId) ?? null;

  const [kickoffDrafts, setKickoffDrafts] = useState<Readonly<Record<string, string>>>({});
  const [busyAction, setBusyAction] = useState<string | null>(null);

  // Create / edit dialog state
  const [editorOpen, setEditorOpen] = useState(false);
  const [editingExisting, setEditingExisting] = useState(false);
  const [draftId, setDraftId] = useState("");
  const [draftName, setDraftName] = useState("");
  const [draftTopic, setDraftTopic] = useState("");
  const [draftMemberIds, setDraftMemberIds] = useState<ReadonlyArray<string>>([]);
  const [draftMaxTurns, setDraftMaxTurns] = useState("6");
  const [draftMaxTotalTokens, setDraftMaxTotalTokens] = useState("16000");
  const [draftPerTurnMaxTokens, setDraftPerTurnMaxTokens] = useState("4096");
  const [draftTurnTimeoutSeconds, setDraftTurnTimeoutSeconds] = useState("60");
  const [savingRoom, setSavingRoom] = useState(false);

  const openCreateDialog = () => {
    setEditingExisting(false);
    setDraftId("");
    setDraftName("");
    setDraftTopic("");
    setDraftMemberIds(eligibleBots.slice(0, 2).map((b) => b.id));
    setDraftMaxTurns("6");
    setDraftMaxTotalTokens("16000");
    setDraftPerTurnMaxTokens("4096");
    setDraftTurnTimeoutSeconds("60");
    setEditorOpen(true);
  };

  const openEditDialog = (room: WagentGroupRoomRecord) => {
    setEditingExisting(true);
    setDraftId(room.id);
    setDraftName(room.name);
    setDraftTopic(room.topic);
    setDraftMemberIds([...room.memberBotIds]);
    setDraftMaxTurns(String(room.maxTurns));
    setDraftMaxTotalTokens(String(room.maxTotalTokens));
    setDraftPerTurnMaxTokens(String(room.perTurnMaxTokens));
    setDraftTurnTimeoutSeconds(String(room.turnTimeoutSeconds));
    setEditorOpen(true);
  };

  const toggleDraftMember = (botId: string, checked: boolean) => {
    setDraftMemberIds((prev) =>
      checked ? Array.from(new Set([...prev, botId])) : prev.filter((id) => id !== botId),
    );
  };

  const handleSaveRoom = async () => {
    const id = draftId.trim().toLowerCase();
    const name = draftName.trim();
    if (!id || !name || draftMemberIds.length < 2) return;
    const maxTurns = Number.parseInt(draftMaxTurns, 10);
    const maxTotalTokens = Number.parseInt(draftMaxTotalTokens, 10);
    const perTurnMaxTokens = Number.parseInt(draftPerTurnMaxTokens, 10);
    const turnTimeoutSeconds = Number.parseInt(draftTurnTimeoutSeconds, 10);
    if (
      !Number.isInteger(maxTurns) ||
      !Number.isInteger(maxTotalTokens) ||
      !Number.isInteger(perTurnMaxTokens) ||
      !Number.isInteger(turnTimeoutSeconds)
    ) {
      toastManager.add({
        type: "error",
        title: gt("Invalid room budget numbers"),
      });
      return;
    }

    setSavingRoom(true);
    try {
      const outcome = await botsMutateCommand({
        environmentId,
        input: {
          action: "upsertGroupRoom",
          expectedRevision: roomsRevision,
          room: {
            id,
            name,
            topic: draftTopic.trim(),
            memberBotIds: [...draftMemberIds],
            maxTurns,
            maxTotalTokens,
            perTurnMaxTokens,
            turnTimeoutSeconds,
          },
        },
      });
      if (outcome._tag === "Success") {
        setSelectedRoomId(id);
        setEditorOpen(false);
        toastManager.add({
          type: "success",
          title: editingExisting ? gt("GroupRoom updated") : gt("GroupRoom created"),
        });
      } else {
        toastManager.add({
          type: "error",
          title: gt("Failed to save GroupRoom"),
          description: errorDisplayMessage(squashAtomCommandFailure(outcome), m),
        });
      }
    } finally {
      setSavingRoom(false);
    }
  };

  const handleStartRoom = async (room: WagentGroupRoomRecord) => {
    const kickoff = (kickoffDrafts[room.id] ?? "").trim();
    setBusyAction(`start:${room.id}`);
    try {
      const outcome = await botsMutateCommand({
        environmentId,
        input: {
          action: "startGroupRoom",
          roomId: room.id,
          ...(kickoff ? { prompt: kickoff } : {}),
        },
      });
      if (outcome._tag === "Success") {
        setKickoffDrafts((prev) => ({ ...prev, [room.id]: "" }));
        toastManager.add({
          type: "success",
          title: gt("GroupRoom started"),
        });
      } else {
        toastManager.add({
          type: "error",
          title: gt("Failed to start GroupRoom"),
          description: errorDisplayMessage(squashAtomCommandFailure(outcome), m),
        });
      }
    } finally {
      setBusyAction(null);
    }
  };

  const handleStopRoom = async (roomId: string) => {
    setBusyAction(`stop:${roomId}`);
    try {
      const outcome = await botsMutateCommand({
        environmentId,
        input: {
          action: "stopGroupRoom",
          roomId,
        },
      });
      if (outcome._tag === "Success") {
        toastManager.add({
          type: "success",
          title: gt("GroupRoom stopped"),
        });
      } else {
        toastManager.add({
          type: "error",
          title: gt("Failed to stop GroupRoom"),
          description: errorDisplayMessage(squashAtomCommandFailure(outcome), m),
        });
      }
    } finally {
      setBusyAction(null);
    }
  };

  const handleDeleteRoom = async (roomId: string) => {
    setBusyAction(`delete:${roomId}`);
    try {
      const outcome = await botsMutateCommand({
        environmentId,
        input: {
          action: "deleteGroupRoom",
          expectedRevision: roomsRevision,
          roomId,
        },
      });
      if (outcome._tag === "Success") {
        if (selectedRoomId === roomId) {
          setSelectedRoomId(null);
        }
        toastManager.add({
          type: "success",
          title: gt("GroupRoom deleted"),
        });
      } else {
        toastManager.add({
          type: "error",
          title: gt("Failed to delete GroupRoom"),
          description: errorDisplayMessage(squashAtomCommandFailure(outcome), m),
        });
      }
    } finally {
      setBusyAction(null);
    }
  };

  const turnPct = selectedRoom
    ? Math.min(
        100,
        Math.round((selectedRoom.turnsCompleted / Math.max(1, selectedRoom.maxTurns)) * 100),
      )
    : 0;
  const tokenPct = selectedRoom
    ? Math.min(
        100,
        Math.round((selectedRoom.totalTokensUsed / Math.max(1, selectedRoom.maxTotalTokens)) * 100),
      )
    : 0;

  return (
    <div data-testid="wagent-group-rooms-panel" className="flex min-h-0 flex-1 overflow-hidden">
      {/* Room list sidebar */}
      <div className="flex w-64 shrink-0 flex-col border-r border-border/75 bg-card/35">
        <div className="flex items-center justify-between border-b border-border/70 px-3 py-2">
          <div className="flex items-center gap-1.5 text-xs font-semibold">
            <UsersIcon className="size-3.5 text-primary" />
            <T>GroupRooms</T>
            <Badge variant="secondary" size="sm">
              {rooms.length}
            </Badge>
          </div>
          {canConfigure ? (
            <Button
              size="xs"
              variant="outline"
              data-testid="wagent-new-room-btn"
              disabled={eligibleBots.length < 2}
              onClick={openCreateDialog}
            >
              <PlusIcon className="size-3" />
              <T>New</T>
            </Button>
          ) : null}
        </div>

        <ScrollArea className="min-h-0 flex-1">
          <div className="space-y-1 p-2">
            {filteredRooms.length === 0 ? (
              <p className="px-2 py-6 text-center text-2xs text-muted-foreground">
                {eligibleBots.length < 2 ? (
                  <T>Create at least two enabled direct_api bots to start a GroupRoom.</T>
                ) : (
                  <T>No GroupRooms yet. Create one to run budgeted multi-bot discussions.</T>
                )}
              </p>
            ) : (
              filteredRooms.map((room) => {
                const selected = room.id === effectiveRoomId;
                return (
                  <button
                    key={room.id}
                    type="button"
                    data-testid={`wagent-room-item-${room.id}`}
                    onClick={() => setSelectedRoomId(room.id)}
                    className={cn(
                      "flex w-full flex-col gap-1 rounded-lg border px-2.5 py-2 text-left transition",
                      selected
                        ? "border-primary/40 bg-primary/10 text-foreground"
                        : "border-transparent text-muted-foreground hover:bg-muted/60 hover:text-foreground",
                    )}
                  >
                    <div className="flex items-center justify-between gap-1.5">
                      <span className="truncate text-xs font-medium text-foreground">
                        {room.name}
                      </span>
                      <div className="flex items-center gap-1">
                        {room.status === "running" ? <Spinner /> : null}
                        <Badge variant={statusBadgeVariant(room.status)} size="sm">
                          {room.status}
                        </Badge>
                      </div>
                    </div>
                    <div className="flex items-center justify-between text-2xs text-muted-foreground">
                      <span className="truncate font-mono">{room.id}</span>
                      <span>
                        <T>
                          <Var>{room.turnsCompleted}</Var>/<Var>{room.maxTurns}</Var> turns
                        </T>
                      </span>
                    </div>
                  </button>
                );
              })
            )}
          </div>
        </ScrollArea>
      </div>

      {/* Room detail & transcript */}
      <div className="flex min-w-0 flex-1 flex-col overflow-hidden">
        {selectedRoom ? (
          <>
            <div className="shrink-0 space-y-2 border-b border-border/70 bg-card/35 px-4 py-2.5 text-xs">
              <div className="flex items-center justify-between gap-2">
                <div className="min-w-0">
                  <div className="flex flex-wrap items-center gap-2">
                    <h2 className="truncate text-sm font-semibold">{selectedRoom.name}</h2>
                    <Badge variant={statusBadgeVariant(selectedRoom.status)} size="sm">
                      {selectedRoom.status}
                    </Badge>
                    <span className="font-mono text-2xs text-muted-foreground">
                      {selectedRoom.id}
                    </span>
                  </div>
                  {selectedRoom.topic ? (
                    <p className="mt-0.5 text-2xs text-muted-foreground">{selectedRoom.topic}</p>
                  ) : null}
                </div>

                <div className="flex shrink-0 items-center gap-1.5">
                  {canConfigure && selectedRoom.status !== "running" ? (
                    <>
                      <Button
                        size="xs"
                        variant="outline"
                        onClick={() => openEditDialog(selectedRoom)}
                      >
                        <PencilIcon className="size-3" />
                        <T>Edit</T>
                      </Button>
                      <Button
                        size="icon-xs"
                        variant="ghost"
                        aria-label={gt("Delete GroupRoom")}
                        disabled={busyAction === `delete:${selectedRoom.id}`}
                        onClick={() => void handleDeleteRoom(selectedRoom.id)}
                      >
                        <Trash2Icon className="size-3.5 text-destructive" />
                      </Button>
                    </>
                  ) : null}
                  {canConfigure && selectedRoom.status === "running" ? (
                    <Button
                      size="xs"
                      variant="destructive"
                      disabled={busyAction === `stop:${selectedRoom.id}`}
                      onClick={() => void handleStopRoom(selectedRoom.id)}
                    >
                      {busyAction === `stop:${selectedRoom.id}` ? (
                        <Spinner />
                      ) : (
                        <SquareIcon className="size-3" />
                      )}
                      <T>Stop</T>
                    </Button>
                  ) : null}
                </div>
              </div>

              <div className="flex flex-wrap items-center gap-1.5">
                {selectedRoom.memberBotIds.map((botId) => {
                  const match = bots.find((b) => b.id === botId);
                  return (
                    <Badge key={botId} variant="secondary" size="sm">
                      <BotIcon className="mr-1 size-3" />
                      {match ? `${match.name} (${botId})` : botId}
                    </Badge>
                  );
                })}
              </div>

              {/* Turn & Token budget progress bars */}
              <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                <div className="space-y-1 rounded-md border border-border/60 bg-background/50 p-2">
                  <div className="flex items-center justify-between text-2xs">
                    <span className="text-muted-foreground">
                      <T>Turn Budget</T>
                    </span>
                    <span className="font-mono text-foreground">
                      {selectedRoom.turnsCompleted} / {selectedRoom.maxTurns}
                    </span>
                  </div>
                  <div className="h-1.5 overflow-hidden rounded-full bg-muted">
                    <div
                      className="h-full bg-primary transition-all"
                      style={{ width: `${turnPct}%` }}
                    />
                  </div>
                </div>
                <div className="space-y-1 rounded-md border border-border/60 bg-background/50 p-2">
                  <div className="flex items-center justify-between text-2xs">
                    <span className="text-muted-foreground">
                      <T>Token Budget</T>
                    </span>
                    <span className="font-mono text-foreground">
                      {selectedRoom.totalTokensUsed} / {selectedRoom.maxTotalTokens}
                    </span>
                  </div>
                  <div className="h-1.5 overflow-hidden rounded-full bg-muted">
                    <div
                      className={cn(
                        "h-full transition-all",
                        selectedRoom.status === "budget_exhausted" ? "bg-warning" : "bg-info",
                      )}
                      style={{ width: `${tokenPct}%` }}
                    />
                  </div>
                </div>
              </div>

              {selectedRoom.lastError ? (
                <div className="rounded-md border border-warning/40 bg-warning/10 px-2.5 py-1.5 text-2xs text-foreground">
                  {selectedRoom.lastError}
                </div>
              ) : null}
            </div>

            <ScrollArea className="min-h-0 flex-1">
              <div className="mx-auto max-w-3xl space-y-2.5 p-4 text-xs">
                {selectedRoom.messages.length === 0 ? (
                  <p className="py-12 text-center text-muted-foreground">
                    <T>
                      No messages yet. Start the GroupRoom below to let member bots collaborate
                      within strict turn and token budgets.
                    </T>
                  </p>
                ) : (
                  selectedRoom.messages.map((msg) => (
                    <div
                      key={msg.id}
                      data-testid={`wagent-room-msg-${msg.id}`}
                      className={cn(
                        "space-y-1 rounded-lg border p-3",
                        msg.role === "owner"
                          ? "border-primary/40 bg-primary/5"
                          : "border-border/70 bg-card/50",
                      )}
                    >
                      <div className="flex items-center justify-between gap-2 text-2xs">
                        <div className="flex items-center gap-1.5">
                          <span className="font-semibold text-foreground">{msg.botName}</span>
                          {msg.botId ? (
                            <Badge variant="outline" size="sm">
                              {msg.botId}
                            </Badge>
                          ) : null}
                          {msg.turnIndex > 0 ? (
                            <Badge variant="secondary" size="sm">
                              <T>
                                Turn <Var>{msg.turnIndex}</Var>
                              </T>
                            </Badge>
                          ) : null}
                        </div>
                        {msg.tokensUsed > 0 ? (
                          <span className="font-mono text-muted-foreground">
                            <T>
                              <Var>{msg.tokensUsed}</Var> tok
                            </T>
                          </span>
                        ) : null}
                      </div>
                      <p className="whitespace-pre-wrap text-foreground">{msg.content}</p>
                    </div>
                  ))
                )}
              </div>
            </ScrollArea>

            {canConfigure ? (
              <div className="shrink-0 border-t border-border/70 bg-card/45 p-3">
                <div className="mx-auto flex max-w-3xl flex-col gap-2">
                  <Textarea
                    rows={2}
                    value={kickoffDrafts[selectedRoom.id] ?? ""}
                    disabled={selectedRoom.status === "running"}
                    onChange={(e) =>
                      setKickoffDrafts((prev) => ({
                        ...prev,
                        [selectedRoom.id]: e.target.value,
                      }))
                    }
                    placeholder={gt(
                      "Optional kick-off prompt (or leave blank to start from the room topic)...",
                    )}
                  />
                  <div className="flex items-center justify-between text-2xs text-muted-foreground">
                    <span>
                      <T>
                        Isolated direct_api subruns · read-only tools only · zero Owner MEMORY.md
                      </T>
                    </span>
                    <Button
                      size="xs"
                      data-testid="wagent-room-start-btn"
                      disabled={
                        selectedRoom.status === "running" ||
                        busyAction === `start:${selectedRoom.id}` ||
                        (!selectedRoom.topic.trim() &&
                          !(kickoffDrafts[selectedRoom.id] ?? "").trim())
                      }
                      onClick={() => void handleStartRoom(selectedRoom)}
                    >
                      {busyAction === `start:${selectedRoom.id}` ? (
                        <Spinner />
                      ) : (
                        <PlayIcon className="size-3" />
                      )}
                      <T>Start Discussion</T>
                    </Button>
                  </div>
                </div>
              </div>
            ) : null}
          </>
        ) : (
          <div className="flex h-full items-center justify-center p-6 text-xs text-muted-foreground">
            <T>Select or create a GroupRoom to coordinate multi-bot discussions.</T>
          </div>
        )}
      </div>

      {/* Create / Edit GroupRoom Dialog */}
      <Dialog open={editorOpen} onOpenChange={setEditorOpen}>
        <DialogPopup>
          <DialogHeader>
            <DialogTitle>
              {editingExisting ? <T>Edit GroupRoom</T> : <T>Create GroupRoom</T>}
            </DialogTitle>
            <DialogDescription>
              <T>
                Configure 2 to 8 enabled direct_api bots with strict round-robin turn and token
                budgets. Control-plane tools and Owner MEMORY.md are always stripped.
              </T>
            </DialogDescription>
          </DialogHeader>
          <DialogPanel>
            <div className="space-y-3 text-xs">
              <div className="grid grid-cols-2 gap-2">
                <div className="space-y-1">
                  <Label>
                    <T>Room ID</T>
                  </Label>
                  <Input
                    size="compact"
                    disabled={editingExisting}
                    value={draftId}
                    onChange={(e) => setDraftId(e.target.value)}
                    placeholder={gt("paper-review-room")}
                  />
                </div>
                <div className="space-y-1">
                  <Label>
                    <T>Room Name</T>
                  </Label>
                  <Input
                    size="compact"
                    value={draftName}
                    onChange={(e) => setDraftName(e.target.value)}
                    placeholder={gt("Paper Review Panel")}
                  />
                </div>
              </div>

              <div className="space-y-1">
                <Label>
                  <T>Topic</T>
                </Label>
                <Textarea
                  rows={2}
                  value={draftTopic}
                  onChange={(e) => setDraftTopic(e.target.value)}
                  placeholder={gt("Compare methods, list risks, and synthesize action items...")}
                />
              </div>

              <div className="space-y-1.5">
                <Label>
                  <T>
                    Member Bots (<Var>{draftMemberIds.length}</Var> selected, min 2)
                  </T>
                </Label>
                <div className="max-h-36 space-y-1 overflow-y-auto rounded-md border border-border/70 p-2">
                  {eligibleBots.map((bot) => (
                    <label
                      key={bot.id}
                      className="flex items-center justify-between gap-2 rounded px-1.5 py-1 hover:bg-muted/50"
                    >
                      <div className="flex items-center gap-2">
                        <Checkbox
                          checked={draftMemberIds.includes(bot.id)}
                          onCheckedChange={(checked) => toggleDraftMember(bot.id, checked === true)}
                        />
                        <span className="font-medium text-foreground">{bot.name}</span>
                        <span className="font-mono text-2xs text-muted-foreground">{bot.id}</span>
                      </div>
                      <Badge variant="outline" size="sm">
                        {bot.toolPreset}
                      </Badge>
                    </label>
                  ))}
                </div>
              </div>

              <div className="grid grid-cols-2 gap-2">
                <div className="space-y-1">
                  <Label>
                    <T>Max Turns (1–24)</T>
                  </Label>
                  <Input
                    size="compact"
                    type="number"
                    min={1}
                    max={24}
                    value={draftMaxTurns}
                    onChange={(e) => setDraftMaxTurns(e.target.value)}
                  />
                </div>
                <div className="space-y-1">
                  <Label>
                    <T>Total Token Budget (500–200000)</T>
                  </Label>
                  <Input
                    size="compact"
                    type="number"
                    min={500}
                    max={200000}
                    value={draftMaxTotalTokens}
                    onChange={(e) => setDraftMaxTotalTokens(e.target.value)}
                  />
                </div>
                <div className="space-y-1">
                  <Label>
                    <T>Per-Turn Max Tokens (256–16384)</T>
                  </Label>
                  <Input
                    size="compact"
                    type="number"
                    min={256}
                    max={16384}
                    value={draftPerTurnMaxTokens}
                    onChange={(e) => setDraftPerTurnMaxTokens(e.target.value)}
                  />
                </div>
                <div className="space-y-1">
                  <Label>
                    <T>Turn Timeout Seconds (5–300)</T>
                  </Label>
                  <Input
                    size="compact"
                    type="number"
                    min={5}
                    max={300}
                    value={draftTurnTimeoutSeconds}
                    onChange={(e) => setDraftTurnTimeoutSeconds(e.target.value)}
                  />
                </div>
              </div>
            </div>
          </DialogPanel>
          <DialogFooter>
            <DialogClose render={<Button size="xs" variant="outline" />}>
              <T>Cancel</T>
            </DialogClose>
            <Button
              size="xs"
              disabled={
                savingRoom || !draftId.trim() || !draftName.trim() || draftMemberIds.length < 2
              }
              onClick={() => void handleSaveRoom()}
            >
              {savingRoom ? <Spinner /> : null}
              {editingExisting ? <T>Save Room</T> : <T>Create Room</T>}
            </Button>
          </DialogFooter>
        </DialogPopup>
      </Dialog>
    </div>
  );
}
