import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import {
  type EnvironmentId,
  type ScheduledTaskUpsertSchedule,
  type WagentBotRecord,
  type WagentRoutineDeliveryMode,
  type WagentRoutineMissedPolicy,
  type WagentRoutineRecord,
  type WagentRoutineRunRecord,
} from "@t3tools/contracts";
import { T, useGT, Var } from "gt-react";
import {
  ClockIcon,
  CopyIcon,
  PlayIcon,
  PlusIcon,
  RefreshCwIcon,
  Trash2Icon,
  WebhookIcon,
} from "lucide-react";
import { useState } from "react";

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
import { useAtomCommand } from "~/state/use-atom-command";
import { useWagentBotRoutines, wagentEnvironment } from "~/state/wagent";

type RoutineScheduleKind = "interval" | "fixed_time" | "once" | "webhook";

function RoutineScheduleSummary({ routine }: { readonly routine: WagentRoutineRecord }) {
  const s = routine.schedule;
  if (s.type === "interval") {
    const mins = Math.round(s.everyMs / 60_000);
    return (
      <T>
        Every <Var>{mins}</Var>m
      </T>
    );
  }
  if (s.type === "fixed_time") {
    if (s.weekdays && s.weekdays.length > 0) {
      return (
        <T>
          <Var>{s.timeOfDay}</Var> [<Var>{s.weekdays.join(",")}</Var>] (
          <Var>{routine.timezone}</Var>)
        </T>
      );
    }
    return (
      <T>
        <Var>{s.timeOfDay}</Var> daily (<Var>{routine.timezone}</Var>)
      </T>
    );
  }
  if (s.type === "once") {
    return (
      <T>
        Once at <Var>{s.runAt}</Var>
      </T>
    );
  }
  if (routine.webhookPathMasked) {
    return <span>{routine.webhookPathMasked}</span>;
  }
  return <T>Webhook</T>;
}

export function BotRoutinesTab({
  environmentId,
  bot,
  canConfigure,
}: {
  readonly environmentId: EnvironmentId;
  readonly bot: WagentBotRecord;
  readonly canConfigure: boolean;
}) {
  const gt = useGT();
  const routinesQuery = useWagentBotRoutines(environmentId, bot.id, true);
  const botsMutateCommand = useAtomCommand(wagentEnvironment.botsMutate, { reportFailure: false });

  const routinesData = routinesQuery.data?.action === "listRoutines" ? routinesQuery.data : null;
  const revision = routinesData?.revision ?? 0;
  const routines: ReadonlyArray<WagentRoutineRecord> = routinesData?.routines ?? [];
  const recentRuns: ReadonlyArray<WagentRoutineRunRecord> = routinesData?.recentRuns ?? [];

  const [showForm, setShowForm] = useState(false);
  const [routineId, setRoutineId] = useState("");
  const [routineName, setRoutineName] = useState("");
  const [prompt, setPrompt] = useState("");
  const [scheduleKind, setScheduleKind] = useState<RoutineScheduleKind>("fixed_time");
  const [everyMinutes, setEveryMinutes] = useState("60");
  const [timeOfDay, setTimeOfDay] = useState("09:00");
  const [onceRunAt, setOnceRunAt] = useState("");
  const [timezone, setTimezone] = useState(bot.timezone);
  const [missedPolicy, setMissedPolicy] = useState<WagentRoutineMissedPolicy>("skip");
  const [delivery, setDelivery] = useState<WagentRoutineDeliveryMode>("none");
  const [webhookSigHeader, setWebhookSigHeader] = useState("");
  const [webhookSigPrefix, setWebhookSigPrefix] = useState("sha256=");
  const [webhookSigEncoding, setWebhookSigEncoding] = useState<"hex" | "base64">("hex");
  const [webhookSigSecret, setWebhookSigSecret] = useState("");
  const [webhookReplayKey, setWebhookReplayKey] = useState("");
  const [webhookCoalesceKey, setWebhookCoalesceKey] = useState("");
  const [webhookCoalesceWindow, setWebhookCoalesceWindow] = useState("120");
  const [enabled, setEnabled] = useState(true);
  const [saving, setSaving] = useState(false);
  const [busyRoutineId, setBusyRoutineId] = useState<string | null>(null);
  const [revealedWebhook, setRevealedWebhook] = useState<{
    readonly routineId: string;
    readonly url: string | null;
    readonly path: string;
  } | null>(null);

  const isDirectApi = bot.brain.kind === "direct_api";

  const resetForm = () => {
    setRoutineId("");
    setRoutineName("");
    setPrompt("");
    setScheduleKind("fixed_time");
    setEveryMinutes("60");
    setTimeOfDay("09:00");
    setOnceRunAt("");
    setTimezone(bot.timezone);
    setMissedPolicy("skip");
    setDelivery("none");
    setWebhookSigHeader("");
    setWebhookSigPrefix("sha256=");
    setWebhookSigEncoding("hex");
    setWebhookSigSecret("");
    setWebhookReplayKey("");
    setWebhookCoalesceKey("");
    setWebhookCoalesceWindow("120");
    setEnabled(true);
  };

  const handleSaveRoutine = async () => {
    const cleanId = routineId.trim();
    const cleanName = routineName.trim();
    const cleanPrompt = prompt.trim();
    if (!cleanId || !cleanName || !cleanPrompt) {
      toastManager.add({
        type: "error",
        title: gt("Routine ID, name, and prompt are required"),
      });
      return;
    }

    let schedule: ScheduledTaskUpsertSchedule;
    if (scheduleKind === "interval") {
      const mins = Math.max(1, Math.floor(Number(everyMinutes) || 1));
      schedule = { type: "interval", everyMs: mins * 60_000 };
    } else if (scheduleKind === "fixed_time") {
      schedule = { type: "fixed_time", timeOfDay: timeOfDay.trim() || "09:00" };
    } else if (scheduleKind === "once") {
      schedule = { type: "once", runAt: onceRunAt.trim() };
    } else {
      const sigHeader = webhookSigHeader.trim();
      const sigSecret = webhookSigSecret.trim();
      const replay = webhookReplayKey.trim();
      const coalesce = webhookCoalesceKey.trim();
      const windowSec = Math.max(
        10,
        Math.min(3600, Math.floor(Number(webhookCoalesceWindow) || 120)),
      );
      schedule = {
        type: "webhook",
        signature: sigHeader
          ? {
              header: sigHeader,
              prefix: webhookSigPrefix,
              encoding: webhookSigEncoding,
              ...(sigSecret ? { secret: sigSecret } : {}),
            }
          : null,
        ...(replay || coalesce
          ? {
              dedupe: {
                ...(replay ? { replayKey: replay } : {}),
                ...(coalesce ? { coalesceKey: coalesce, coalesceWindowSeconds: windowSec } : {}),
              },
            }
          : {}),
      };
    }

    setSaving(true);
    try {
      const outcome = await botsMutateCommand({
        environmentId,
        input: {
          action: "upsertRoutine",
          expectedRevision: revision,
          routine: {
            id: cleanId,
            botId: bot.id,
            name: cleanName,
            prompt: cleanPrompt,
            enabled,
            timezone: timezone.trim() || bot.timezone,
            schedule,
            missedPolicy,
            delivery,
          },
        },
      });
      if (outcome._tag === "Success" && outcome.value.action === "upsertRoutine") {
        toastManager.add({ type: "success", title: gt("Routine saved") });
        if (outcome.value.webhookPath) {
          setRevealedWebhook({
            routineId: outcome.value.routine.id,
            url: outcome.value.webhookUrl,
            path: outcome.value.webhookPath,
          });
        }
        setShowForm(false);
        resetForm();
      } else if (outcome._tag !== "Success") {
        toastManager.add({
          type: "error",
          title: gt("Failed to save routine"),
          description: errorDisplayMessage(squashAtomCommandFailure(outcome)),
        });
      }
    } finally {
      setSaving(false);
    }
  };

  const handleToggleEnabled = async (routine: WagentRoutineRecord) => {
    setBusyRoutineId(routine.id);
    try {
      let schedule: ScheduledTaskUpsertSchedule;
      if (routine.schedule.type === "interval") {
        schedule = {
          type: "interval",
          everyMs: Math.max(60_000, routine.schedule.everyMs),
        };
      } else if (routine.schedule.type === "fixed_time") {
        schedule = routine.schedule;
      } else if (routine.schedule.type === "once") {
        schedule = routine.schedule;
      } else {
        schedule = {
          type: "webhook",
          ...(routine.schedule.filters ? { filters: routine.schedule.filters } : {}),
          ...(routine.schedule.dedupe ? { dedupe: routine.schedule.dedupe } : {}),
          ...(routine.schedule.maxDeliveryAgeMinutes !== undefined
            ? { maxDeliveryAgeMinutes: routine.schedule.maxDeliveryAgeMinutes }
            : {}),
        };
      }
      const outcome = await botsMutateCommand({
        environmentId,
        input: {
          action: "upsertRoutine",
          expectedRevision: revision,
          routine: {
            id: routine.id,
            botId: routine.botId,
            name: routine.name,
            prompt: routine.prompt,
            enabled: !routine.enabled,
            timezone: routine.timezone,
            schedule,
            missedPolicy: routine.missedPolicy,
            delivery: routine.delivery,
            ...(routine.deliveryChannelId ? { deliveryChannelId: routine.deliveryChannelId } : {}),
          },
        },
      });
      if (outcome._tag !== "Success") {
        toastManager.add({
          type: "error",
          title: gt("Failed to update routine"),
          description: errorDisplayMessage(squashAtomCommandFailure(outcome)),
        });
      }
    } finally {
      setBusyRoutineId(null);
    }
  };

  const handleRunNow = async (targetId: string) => {
    setBusyRoutineId(targetId);
    try {
      const outcome = await botsMutateCommand({
        environmentId,
        input: { action: "runRoutineNow", routineId: targetId },
      });
      if (outcome._tag === "Success") {
        toastManager.add({ type: "success", title: gt("Routine run completed") });
      } else {
        toastManager.add({
          type: "error",
          title: gt("Routine run failed"),
          description: errorDisplayMessage(squashAtomCommandFailure(outcome)),
        });
      }
    } finally {
      setBusyRoutineId(null);
    }
  };

  const handleRotateToken = async (targetId: string) => {
    setBusyRoutineId(targetId);
    try {
      const outcome = await botsMutateCommand({
        environmentId,
        input: {
          action: "rotateRoutineWebhookToken",
          expectedRevision: revision,
          routineId: targetId,
        },
      });
      if (outcome._tag === "Success" && outcome.value.action === "rotateRoutineWebhookToken") {
        setRevealedWebhook({
          routineId: targetId,
          url: outcome.value.webhookUrl,
          path: outcome.value.webhookPath,
        });
        toastManager.add({ type: "success", title: gt("Webhook token rotated") });
      } else if (outcome._tag !== "Success") {
        toastManager.add({
          type: "error",
          title: gt("Failed to rotate webhook token"),
          description: errorDisplayMessage(squashAtomCommandFailure(outcome)),
        });
      }
    } finally {
      setBusyRoutineId(null);
    }
  };

  const handleDelete = async (targetId: string) => {
    setBusyRoutineId(targetId);
    try {
      const outcome = await botsMutateCommand({
        environmentId,
        input: {
          action: "deleteRoutine",
          expectedRevision: revision,
          routineId: targetId,
        },
      });
      if (outcome._tag === "Success") {
        toastManager.add({ type: "success", title: gt("Routine deleted") });
      } else {
        toastManager.add({
          type: "error",
          title: gt("Failed to delete routine"),
          description: errorDisplayMessage(squashAtomCommandFailure(outcome)),
        });
      }
    } finally {
      setBusyRoutineId(null);
    }
  };

  const handleCopy = async (text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      toastManager.add({ type: "success", title: gt("Copied to clipboard") });
    } catch {
      toastManager.add({ type: "error", title: gt("Failed to copy") });
    }
  };

  return (
    <ScrollArea className="min-h-0 flex-1">
      <div className="mx-auto max-w-3xl space-y-4 p-4 text-xs">
        <div className="flex items-center justify-between gap-2">
          <div>
            <p className="font-medium text-foreground">
              <T>Scheduled Routines &amp; Webhooks</T>
            </p>
            <p className="text-2xs text-muted-foreground">
              <T>
                Runs in isolated subrun sessions with IANA timezone scheduling and sleep/wake
                coalescing.
              </T>
            </p>
          </div>
          {canConfigure && isDirectApi ? (
            <Button
              size="xs"
              data-testid="wagent-new-routine-btn"
              onClick={() => {
                setShowForm((prev) => !prev);
                if (!showForm) resetForm();
              }}
            >
              <PlusIcon className="size-3.5" />
              <T>New Routine</T>
            </Button>
          ) : null}
        </div>

        {!isDirectApi ? (
          <div className="rounded-lg border border-warning/40 bg-warning/10 p-3 text-warning-foreground">
            <T>
              This bot uses t3_provider (restricted to Owner main sessions). Switch to a direct_api
              bot to attach unattended routines or webhooks.
            </T>
          </div>
        ) : null}

        {revealedWebhook ? (
          <div
            data-testid="wagent-revealed-webhook"
            className="space-y-1.5 rounded-lg border border-info/40 bg-info/10 p-3"
          >
            <div className="flex items-center justify-between gap-2">
              <span className="font-medium text-foreground">
                <T>
                  Webhook URL for <Var>{revealedWebhook.routineId}</Var> (shown once)
                </T>
              </span>
              <Button size="xs" variant="ghost" onClick={() => setRevealedWebhook(null)}>
                <T>Dismiss</T>
              </Button>
            </div>
            <div className="flex items-center gap-2">
              <code className="flex-1 overflow-x-auto rounded bg-background/80 px-2 py-1 font-mono text-2xs">
                {revealedWebhook.url ?? revealedWebhook.path}
              </code>
              <Button
                size="xs"
                variant="secondary"
                onClick={() => void handleCopy(revealedWebhook.url ?? revealedWebhook.path)}
              >
                <CopyIcon className="size-3" />
                <T>Copy</T>
              </Button>
            </div>
          </div>
        ) : null}

        {showForm && canConfigure && isDirectApi ? (
          <div className="space-y-3 rounded-lg border border-border/70 bg-muted/20 p-3">
            <div className="grid grid-cols-2 gap-2">
              <div className="space-y-1">
                <Label>
                  <T>Routine ID</T>
                </Label>
                <Input
                  size="compact"
                  value={routineId}
                  onChange={(e) => setRoutineId(e.target.value)}
                  placeholder={gt("morning-brief")}
                />
              </div>
              <div className="space-y-1">
                <Label>
                  <T>Name</T>
                </Label>
                <Input
                  size="compact"
                  value={routineName}
                  onChange={(e) => setRoutineName(e.target.value)}
                  placeholder={gt("Morning Brief")}
                />
              </div>
            </div>

            <div className="grid grid-cols-3 gap-2">
              <div className="space-y-1">
                <Label>
                  <T>Trigger Type</T>
                </Label>
                <Select
                  value={scheduleKind}
                  onValueChange={(v) => setScheduleKind(v as RoutineScheduleKind)}
                >
                  <SelectTrigger size="sm">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectPopup>
                    <SelectItem value="fixed_time">
                      <T>Fixed Time</T>
                    </SelectItem>
                    <SelectItem value="interval">
                      <T>Interval</T>
                    </SelectItem>
                    <SelectItem value="once">
                      <T>One-time</T>
                    </SelectItem>
                    <SelectItem value="webhook">
                      <T>Webhook</T>
                    </SelectItem>
                  </SelectPopup>
                </Select>
              </div>
              <div className="space-y-1">
                <Label>
                  <T>IANA Timezone</T>
                </Label>
                <Input
                  size="compact"
                  value={timezone}
                  onChange={(e) => setTimezone(e.target.value)}
                  placeholder={bot.timezone}
                />
              </div>
              <div className="space-y-1">
                <Label>
                  <T>Delivery</T>
                </Label>
                <Select
                  value={delivery}
                  onValueChange={(v) => setDelivery(v as WagentRoutineDeliveryMode)}
                >
                  <SelectTrigger size="sm">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectPopup>
                    <SelectItem value="none">
                      <T>Log Only</T>
                    </SelectItem>
                    <SelectItem value="owner_im">
                      <T>Push to Owner IM</T>
                    </SelectItem>
                  </SelectPopup>
                </Select>
              </div>
            </div>

            {scheduleKind === "interval" ? (
              <div className="space-y-1">
                <Label>
                  <T>Interval (minutes, min 1)</T>
                </Label>
                <Input
                  size="compact"
                  value={everyMinutes}
                  onChange={(e) => setEveryMinutes(e.target.value)}
                />
              </div>
            ) : null}

            {scheduleKind === "fixed_time" ? (
              <div className="grid grid-cols-2 gap-2">
                <div className="space-y-1">
                  <Label>
                    <T>Time of Day (HH:MM)</T>
                  </Label>
                  <Input
                    size="compact"
                    value={timeOfDay}
                    onChange={(e) => setTimeOfDay(e.target.value)}
                    placeholder="09:00"
                  />
                </div>
                <div className="space-y-1">
                  <Label>
                    <T>Sleep/Wake Missed Policy</T>
                  </Label>
                  <Select
                    value={missedPolicy}
                    onValueChange={(v) => setMissedPolicy(v as WagentRoutineMissedPolicy)}
                  >
                    <SelectTrigger size="sm">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectPopup>
                      <SelectItem value="skip">
                        <T>Skip outside 10m grace</T>
                      </SelectItem>
                      <SelectItem value="coalesce_latest">
                        <T>Coalesce into 1 run</T>
                      </SelectItem>
                    </SelectPopup>
                  </Select>
                </div>
              </div>
            ) : null}

            {scheduleKind === "once" ? (
              <div className="space-y-1">
                <Label>
                  <T>Run At (ISO-8601 with offset)</T>
                </Label>
                <Input
                  size="compact"
                  value={onceRunAt}
                  onChange={(e) => setOnceRunAt(e.target.value)}
                  placeholder="2026-12-31T09:00:00+08:00"
                />
              </div>
            ) : null}

            {scheduleKind === "webhook" ? (
              <div className="space-y-2 rounded-md border border-border/60 bg-background/50 p-2.5">
                <p className="font-medium text-foreground">
                  <T>Optional HMAC-SHA256 &amp; Deduplication</T>
                </p>
                <div className="grid grid-cols-3 gap-2">
                  <Input
                    size="compact"
                    value={webhookSigHeader}
                    onChange={(e) => setWebhookSigHeader(e.target.value)}
                    placeholder={gt("Header (e.g. x-hub-signature-256)")}
                  />
                  <Input
                    size="compact"
                    value={webhookSigPrefix}
                    onChange={(e) => setWebhookSigPrefix(e.target.value)}
                    placeholder="sha256="
                  />
                  <Select
                    value={webhookSigEncoding}
                    onValueChange={(v) => setWebhookSigEncoding(v as "hex" | "base64")}
                  >
                    <SelectTrigger size="sm">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectPopup>
                      <SelectItem value="hex">{"hex"}</SelectItem>
                      <SelectItem value="base64">{"base64"}</SelectItem>
                    </SelectPopup>
                  </Select>
                </div>
                {webhookSigHeader.trim() ? (
                  <Input
                    size="compact"
                    type="password"
                    value={webhookSigSecret}
                    onChange={(e) => setWebhookSigSecret(e.target.value)}
                    placeholder={gt("HMAC shared secret")}
                  />
                ) : null}
                <div className="grid grid-cols-3 gap-2">
                  <Input
                    size="compact"
                    value={webhookReplayKey}
                    onChange={(e) => setWebhookReplayKey(e.target.value)}
                    placeholder={gt("replayKey (e.g. {{headers.x-delivery}})")}
                  />
                  <Input
                    size="compact"
                    value={webhookCoalesceKey}
                    onChange={(e) => setWebhookCoalesceKey(e.target.value)}
                    placeholder={gt("coalesceKey (e.g. {{body.repo}})")}
                  />
                  <Input
                    size="compact"
                    value={webhookCoalesceWindow}
                    onChange={(e) => setWebhookCoalesceWindow(e.target.value)}
                    placeholder={gt("Window sec (120)")}
                  />
                </div>
              </div>
            ) : null}

            <div className="space-y-1">
              <Label>
                <T>Prompt Template</T>
              </Label>
              <Textarea
                rows={4}
                value={prompt}
                onChange={(e) => setPrompt(e.target.value)}
                placeholder={
                  scheduleKind === "webhook"
                    ? gt("Summarize webhook payload {{body.event}}: {{body}}")
                    : gt("Fetch today's Timely Intel brief and summarize top 3 highlights.")
                }
              />
            </div>

            <div className="flex items-center justify-between gap-2">
              <label className="flex items-center gap-2 text-xs text-foreground">
                <Checkbox
                  checked={enabled}
                  onCheckedChange={(checked) => setEnabled(checked === true)}
                />
                <T>Enabled</T>
              </label>
              <div className="flex items-center gap-2">
                <Button size="xs" variant="ghost" onClick={() => setShowForm(false)}>
                  <T>Cancel</T>
                </Button>
                <Button size="xs" disabled={saving} onClick={() => void handleSaveRoutine()}>
                  {saving ? <Spinner /> : null}
                  <T>Save Routine</T>
                </Button>
              </div>
            </div>
          </div>
        ) : null}

        <div className="space-y-2">
          {routines.length === 0 ? (
            <div className="rounded-lg border border-dashed border-border/70 p-4 text-center text-muted-foreground">
              <T>No routines configured for this bot yet.</T>
            </div>
          ) : (
            routines.map((routine) => {
              const busy = busyRoutineId === routine.id;
              return (
                <div
                  key={routine.id}
                  data-testid={`wagent-routine-${routine.id}`}
                  className="space-y-2 rounded-lg border border-border/70 bg-background/60 p-3"
                >
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex min-w-0 items-center gap-2">
                      {routine.schedule.type === "webhook" ? (
                        <WebhookIcon className="size-3.5 shrink-0 text-primary" />
                      ) : (
                        <ClockIcon className="size-3.5 shrink-0 text-primary" />
                      )}
                      <span className="truncate font-medium text-foreground">{routine.name}</span>
                      <Badge variant="outline" size="sm">
                        {routine.id}
                      </Badge>
                      <Badge variant={routine.enabled ? "secondary" : "outline"} size="sm">
                        {routine.enabled ? <T>Enabled</T> : <T>Paused</T>}
                      </Badge>
                      {routine.coalescedCount > 0 ? (
                        <Badge variant="outline" size="sm">
                          <T>
                            Coalesced: <Var>{routine.coalescedCount}</Var>
                          </T>
                        </Badge>
                      ) : null}
                    </div>
                    {canConfigure ? (
                      <div className="flex items-center gap-1">
                        <Button
                          size="xs"
                          variant="secondary"
                          disabled={busy || !isDirectApi}
                          onClick={() => void handleRunNow(routine.id)}
                        >
                          {busy ? <Spinner /> : <PlayIcon className="size-3" />}
                          <T>Run</T>
                        </Button>
                        <Button
                          size="xs"
                          variant="ghost"
                          disabled={busy}
                          onClick={() => void handleToggleEnabled(routine)}
                        >
                          {routine.enabled ? <T>Pause</T> : <T>Enable</T>}
                        </Button>
                        {routine.schedule.type === "webhook" ? (
                          <Button
                            size="xs"
                            variant="ghost"
                            disabled={busy}
                            onClick={() => void handleRotateToken(routine.id)}
                          >
                            <RefreshCwIcon className="size-3" />
                            <T>Rotate URL</T>
                          </Button>
                        ) : null}
                        <Button
                          size="icon-xs"
                          variant="ghost"
                          disabled={busy}
                          aria-label={gt("Delete routine")}
                          onClick={() => void handleDelete(routine.id)}
                        >
                          <Trash2Icon className="size-3.5 text-destructive" />
                        </Button>
                      </div>
                    ) : null}
                  </div>
                  <div className="flex flex-wrap items-center gap-3 text-2xs text-muted-foreground">
                    <span>
                      <RoutineScheduleSummary routine={routine} />
                    </span>
                    {routine.nextRunAt ? (
                      <span>
                        <T>
                          Next: <Var>{routine.nextRunAt}</Var>
                        </T>
                      </span>
                    ) : null}
                    {routine.lastRunStatus ? (
                      <span>
                        <T>
                          Last: <Var>{routine.lastRunStatus}</Var>
                        </T>
                      </span>
                    ) : null}
                  </div>
                  {routine.lastError ? (
                    <p className="text-2xs text-destructive">{routine.lastError}</p>
                  ) : null}
                </div>
              );
            })
          )}
        </div>

        {recentRuns.length > 0 ? (
          <div className="space-y-1.5">
            <p className="font-medium text-foreground">
              <T>Recent Routine Subruns</T>
            </p>
            <div className="space-y-1.5">
              {recentRuns.slice(0, 12).map((run) => (
                <div
                  key={run.id}
                  className="rounded-md border border-border/60 bg-muted/20 p-2 text-2xs"
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-medium text-foreground">
                      {run.routineId} · {run.trigger}
                    </span>
                    <div className="flex items-center gap-1.5">
                      <Badge variant="outline" size="sm">
                        {run.status}
                      </Badge>
                      <span className="text-muted-foreground">{run.startedAt}</span>
                    </div>
                  </div>
                  {run.outputPreview ? (
                    <p className="mt-1 line-clamp-2 whitespace-pre-wrap text-foreground">
                      {run.outputPreview}
                    </p>
                  ) : null}
                  {run.error ? <p className="mt-1 text-destructive">{run.error}</p> : null}
                </div>
              ))}
            </div>
          </div>
        ) : null}
      </div>
    </ScrollArea>
  );
}
