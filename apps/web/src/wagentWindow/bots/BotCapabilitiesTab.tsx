import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import {
  wagentBotBrowserProfileId,
  type EnvironmentId,
  type WagentAssignableProject,
  type WagentBotRecord,
  type WagentCodingThreadLink,
  type WagentTopicBindingRecord,
} from "@t3tools/contracts";
import { Link } from "@tanstack/react-router";
import { T, useGT, Var } from "gt-react";
import {
  ArrowRightLeftIcon,
  CopyIcon,
  ExternalLinkIcon,
  FolderGit2Icon,
  GlobeIcon,
  Link2Icon,
  PlusIcon,
  Trash2Icon,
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
import { toastManager } from "~/components/ui/toast";
import { useAtomCommand } from "~/state/use-atom-command";
import {
  useWagentAssignableProjects,
  useWagentChannels,
  useWagentTopicBindings,
  wagentEnvironment,
} from "~/state/wagent";

export function BotCapabilitiesTab({
  environmentId,
  bot,
  allBots,
  botRevision,
  t3ProviderEnabled,
  codingThreads,
  canConfigure,
}: {
  readonly environmentId: EnvironmentId;
  readonly bot: WagentBotRecord;
  readonly allBots: ReadonlyArray<WagentBotRecord>;
  readonly botRevision: number;
  readonly t3ProviderEnabled: boolean;
  readonly codingThreads: ReadonlyArray<WagentCodingThreadLink>;
  readonly canConfigure: boolean;
}) {
  const gt = useGT();
  const projectsQuery = useWagentAssignableProjects(environmentId, true);
  const bindingsQuery = useWagentTopicBindings(environmentId, bot.id, true);
  const channelsQuery = useWagentChannels(environmentId, true);
  const botsMutateCommand = useAtomCommand(wagentEnvironment.botsMutate, { reportFailure: false });

  const assignableProjects: ReadonlyArray<WagentAssignableProject> =
    projectsQuery.data?.action === "listAssignableProjects" ? projectsQuery.data.projects : [];
  const bindingsData =
    bindingsQuery.data?.action === "listTopicBindings" ? bindingsQuery.data : null;
  const bindingsRevision = bindingsData?.revision ?? 0;
  const bindings: ReadonlyArray<WagentTopicBindingRecord> = bindingsData?.bindings ?? [];
  const channels = channelsQuery.data?.action === "listChannels" ? channelsQuery.data.channels : [];

  const isEligibleForM4 =
    bot.toolPreset === "full" && bot.brain.kind === "t3_provider" && t3ProviderEnabled;
  const allowedProjectIds = bot.allowedProjectIds ?? [];
  const handoffAllowedBotIds = bot.handoffAllowedBotIds ?? [];
  const eligibleHandoffTargets = allBots.filter(
    (peer) => peer.id !== bot.id && peer.brain.kind === "direct_api",
  );
  const enableBrowser = bot.enableBrowser === true;
  const browserProfileId = wagentBotBrowserProfileId(bot.id);

  const [savingBotCaps, setSavingBotCaps] = useState(false);
  const [busyBindingId, setBusyBindingId] = useState<string | null>(null);
  const [selectedChannelId, setSelectedChannelId] = useState<string>("");
  const [chatIdInput, setChatIdInput] = useState("");
  const [threadIdInput, setThreadIdInput] = useState("");
  const [bindingProjectId, setBindingProjectId] = useState<string>("__none__");
  const [bindingLabel, setBindingLabel] = useState("");
  const [savingBinding, setSavingBinding] = useState(false);

  const effectiveChannelId = selectedChannelId || channels[0]?.id || "";

  const handleUpdateBotCapabilities = async (patch: {
    readonly enableBrowser?: boolean;
    readonly allowedProjectIds?: ReadonlyArray<string>;
    readonly handoffAllowedBotIds?: ReadonlyArray<string>;
  }) => {
    setSavingBotCaps(true);
    try {
      const outcome = await botsMutateCommand({
        environmentId,
        input: {
          action: "upsertBot",
          expectedRevision: botRevision,
          bot: {
            id: bot.id,
            ...(patch.enableBrowser !== undefined ? { enableBrowser: patch.enableBrowser } : {}),
            ...(patch.allowedProjectIds !== undefined
              ? { allowedProjectIds: [...patch.allowedProjectIds] }
              : {}),
            ...(patch.handoffAllowedBotIds !== undefined
              ? { handoffAllowedBotIds: [...patch.handoffAllowedBotIds] }
              : {}),
          },
        },
      });
      if (outcome._tag === "Success") {
        toastManager.add({
          type: "success",
          title: gt("Bot capabilities updated"),
        });
      } else {
        toastManager.add({
          type: "error",
          title: gt("Failed to update bot capabilities"),
          description: errorDisplayMessage(squashAtomCommandFailure(outcome)),
        });
      }
    } finally {
      setSavingBotCaps(false);
    }
  };

  const handleToggleProject = (projectId: string, checked: boolean) => {
    const next = checked
      ? Array.from(new Set([...allowedProjectIds, projectId]))
      : allowedProjectIds.filter((id) => id !== projectId);
    void handleUpdateBotCapabilities({ allowedProjectIds: next });
  };

  const handleToggleHandoffTarget = (targetBotId: string, checked: boolean) => {
    const next = checked
      ? Array.from(new Set([...handoffAllowedBotIds, targetBotId]))
      : handoffAllowedBotIds.filter((id) => id !== targetBotId);
    void handleUpdateBotCapabilities({ handoffAllowedBotIds: next });
  };

  const handleUpsertBinding = async () => {
    const trimmedChat = chatIdInput.trim();
    if (!effectiveChannelId || !trimmedChat) return;
    setSavingBinding(true);
    try {
      const outcome = await botsMutateCommand({
        environmentId,
        input: {
          action: "upsertTopicBinding",
          expectedRevision: bindingsRevision,
          binding: {
            channelId: effectiveChannelId,
            chatId: trimmedChat,
            threadId: threadIdInput.trim() || null,
            botId: bot.id,
            projectId: bindingProjectId === "__none__" ? null : bindingProjectId,
            label: bindingLabel.trim() || null,
          },
        },
      });
      if (outcome._tag === "Success") {
        setChatIdInput("");
        setThreadIdInput("");
        setBindingProjectId("__none__");
        setBindingLabel("");
        toastManager.add({
          type: "success",
          title: gt("IM topic binding saved"),
        });
      } else {
        toastManager.add({
          type: "error",
          title: gt("Failed to save topic binding"),
          description: errorDisplayMessage(squashAtomCommandFailure(outcome)),
        });
      }
    } finally {
      setSavingBinding(false);
    }
  };

  const handleDeleteBinding = async (bindingId: string) => {
    setBusyBindingId(bindingId);
    try {
      const outcome = await botsMutateCommand({
        environmentId,
        input: {
          action: "deleteTopicBinding",
          expectedRevision: bindingsRevision,
          bindingId,
        },
      });
      if (outcome._tag === "Success") {
        toastManager.add({
          type: "success",
          title: gt("Topic binding removed"),
        });
      } else {
        toastManager.add({
          type: "error",
          title: gt("Failed to remove topic binding"),
          description: errorDisplayMessage(squashAtomCommandFailure(outcome)),
        });
      }
    } finally {
      setBusyBindingId(null);
    }
  };

  const handleCopyResumeUrl = async (resumeUrl: string) => {
    try {
      await navigator.clipboard.writeText(resumeUrl);
      toastManager.add({
        type: "success",
        title: gt("Resume link copied"),
      });
    } catch {
      toastManager.add({
        type: "error",
        title: gt("Could not copy resume link"),
      });
    }
  };

  return (
    <ScrollArea className="min-h-0 flex-1">
      <div className="mx-auto max-w-3xl space-y-5 p-4 text-xs">
        {!isEligibleForM4 ? (
          <div className="rounded-lg border border-warning/40 bg-warning/10 p-3 text-foreground">
            <T>
              Isolated server browser automation and cross-project worktree coding require a{" "}
              <Var>{"full"}</Var> preset bot using the <Var>{"t3_provider"}</Var> brain with T3
              Provider enabled in server settings.
            </T>
          </div>
        ) : null}

        {/* Isolated Server Browser */}
        <section className="space-y-3 rounded-lg border border-border/70 bg-card/50 p-3.5">
          <div className="flex items-start justify-between gap-3">
            <div className="space-y-1">
              <div className="flex items-center gap-2 font-medium text-foreground">
                <GlobeIcon className="size-3.5 text-info" />
                <T>Isolated Server Browser</T>
                <Badge variant="outline" size="sm">
                  {browserProfileId}
                </Badge>
              </div>
              <p className="text-muted-foreground">
                <T>
                  Allows this bot to automate headless Playwright pages in its own dedicated server
                  browser profile. Never accesses your desktop browser tabs or user profiles, and
                  clears profile storage automatically when the bot is deleted.
                </T>
              </p>
            </div>
            <label className="flex shrink-0 items-center gap-2 text-xs font-medium text-foreground">
              <Checkbox
                data-testid="wagent-bot-enable-browser"
                checked={enableBrowser}
                disabled={!canConfigure || !isEligibleForM4 || savingBotCaps}
                onCheckedChange={(checked) =>
                  void handleUpdateBotCapabilities({ enableBrowser: checked === true })
                }
              />
              <T>Enable</T>
            </label>
          </div>
        </section>

        {/* Cross-Project Worktree Coding */}
        <section className="space-y-3 rounded-lg border border-border/70 bg-card/50 p-3.5">
          <div className="space-y-1">
            <div className="flex items-center gap-2 font-medium text-foreground">
              <FolderGit2Icon className="size-3.5 text-primary" />
              <T>Cross-Project Worktree Coding</T>
              <Badge variant="secondary" size="sm">
                <T>
                  <Var>{allowedProjectIds.length}</Var> allowed
                </T>
              </Badge>
            </div>
            <p className="text-muted-foreground">
              <T>
                Select projects where this bot may launch isolated git worktree coding threads. Root
                checkouts are always blocked, delegated coding workers cannot access bot memory or
                browser tools, and unchecking a project revokes access immediately.
              </T>
            </p>
          </div>

          {assignableProjects.length === 0 ? (
            <p className="rounded-md border border-dashed border-border/70 p-3 text-center text-muted-foreground">
              <T>No user coding projects found in this environment yet.</T>
            </p>
          ) : (
            <div className="space-y-1.5">
              {assignableProjects.map((project) => {
                const checked = allowedProjectIds.includes(project.id);
                return (
                  <label
                    key={project.id}
                    className="flex items-center justify-between gap-3 rounded-md border border-border/60 bg-background/60 px-2.5 py-2 transition hover:border-border"
                  >
                    <div className="flex min-w-0 items-center gap-2.5">
                      <Checkbox
                        data-testid={`wagent-bot-project-${project.id}`}
                        checked={checked}
                        disabled={!canConfigure || !isEligibleForM4 || savingBotCaps}
                        onCheckedChange={(next) => handleToggleProject(project.id, next === true)}
                      />
                      <div className="min-w-0">
                        <div className="truncate font-medium text-foreground">{project.title}</div>
                        <div className="truncate font-mono text-2xs text-muted-foreground">
                          {project.workspaceRoot}
                        </div>
                      </div>
                    </div>
                    <Badge variant="outline" size="sm">
                      {project.id}
                    </Badge>
                  </label>
                );
              })}
            </div>
          )}
        </section>

        {/* Multi-Bot Handoff Targets */}
        <section className="space-y-3 rounded-lg border border-border/70 bg-card/50 p-3.5">
          <div className="space-y-1">
            <div className="flex items-center gap-2 font-medium text-foreground">
              <ArrowRightLeftIcon className="size-3.5 text-primary" />
              <T>Multi-Bot Handoff Targets</T>
              <Badge variant="secondary" size="sm">
                <T>
                  <Var>{handoffAllowedBotIds.length}</Var> allowed
                </T>
              </Badge>
            </div>
            <p className="text-muted-foreground">
              <T>
                Authorize peer direct_api bots that this bot may delegate bounded sub-tasks to via
                bot_handoff. Child runs execute in isolated subruns with control-plane tools
                stripped, zero Owner MEMORY.md access, capability set intersection, and strict
                depth/fan-out/concurrency/timeout limits.
              </T>
            </p>
          </div>

          {eligibleHandoffTargets.length === 0 ? (
            <p className="rounded-md border border-dashed border-border/70 p-3 text-center text-muted-foreground">
              <T>No other direct_api bots available yet. Create another bot to enable handoffs.</T>
            </p>
          ) : (
            <div className="space-y-1.5">
              {eligibleHandoffTargets.map((peer) => {
                const checked = handoffAllowedBotIds.includes(peer.id);
                return (
                  <label
                    key={peer.id}
                    className="flex items-center justify-between gap-3 rounded-md border border-border/60 bg-background/60 px-2.5 py-2 transition hover:border-border"
                  >
                    <div className="flex min-w-0 items-center gap-2.5">
                      <Checkbox
                        data-testid={`wagent-bot-handoff-target-${peer.id}`}
                        checked={checked}
                        disabled={!canConfigure || savingBotCaps}
                        onCheckedChange={(next) =>
                          handleToggleHandoffTarget(peer.id, next === true)
                        }
                      />
                      <div className="min-w-0">
                        <div className="truncate font-medium text-foreground">{peer.name}</div>
                        <div className="truncate font-mono text-2xs text-muted-foreground">
                          {peer.id}
                          {peer.description ? ` · ${peer.description}` : ""}
                        </div>
                      </div>
                    </div>
                    <div className="flex shrink-0 items-center gap-1.5">
                      <Badge variant="outline" size="sm">
                        {peer.toolPreset}
                      </Badge>
                      {!peer.enabled ? (
                        <Badge variant="destructive" size="sm">
                          <T>disabled</T>
                        </Badge>
                      ) : null}
                    </div>
                  </label>
                );
              })}
            </div>
          )}
        </section>

        {/* Delegated Coding Threads (Resume Links) */}
        <section className="space-y-3 rounded-lg border border-border/70 bg-card/50 p-3.5">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2 font-medium text-foreground">
              <ExternalLinkIcon className="size-3.5 text-success" />
              <T>Delegated Coding Threads</T>
            </div>
            <Badge variant="outline" size="sm">
              {codingThreads.length}
            </Badge>
          </div>

          {codingThreads.length === 0 ? (
            <p className="rounded-md border border-dashed border-border/70 p-3 text-center text-muted-foreground">
              <T>
                No cross-project coding threads launched by this bot yet. When the bot delegates a
                coding task, a Resume link will appear here and in IM replies.
              </T>
            </p>
          ) : (
            <div className="space-y-2">
              {codingThreads.map((item) => (
                <div
                  key={item.threadId}
                  data-testid={`wagent-coding-thread-${item.threadId}`}
                  className="flex items-center justify-between gap-2 rounded-md border border-border/60 bg-background/60 px-2.5 py-2"
                >
                  <div className="min-w-0 space-y-0.5">
                    <div className="flex items-center gap-1.5">
                      <span className="truncate font-medium text-foreground">{item.title}</span>
                      {item.branch ? (
                        <Badge variant="secondary" size="sm">
                          {item.branch}
                        </Badge>
                      ) : null}
                    </div>
                    <div className="truncate font-mono text-2xs text-muted-foreground">
                      {item.projectId} · {item.threadId}
                    </div>
                  </div>
                  <div className="flex shrink-0 items-center gap-1.5">
                    <Button
                      size="xs"
                      variant="ghost"
                      aria-label={gt("Copy resume link")}
                      onClick={() => void handleCopyResumeUrl(item.resumeUrl)}
                    >
                      <CopyIcon className="size-3" />
                    </Button>
                    <Link
                      to="/$environmentId/$threadId"
                      params={{ environmentId, threadId: item.threadId }}
                      className="inline-flex h-6 items-center gap-1 rounded-md border border-border bg-secondary px-2 text-2xs font-medium text-secondary-foreground transition hover:bg-secondary/80"
                    >
                      <ExternalLinkIcon className="size-3" />
                      <T>Resume</T>
                    </Link>
                  </div>
                </div>
              ))}
            </div>
          )}
        </section>

        {/* IM Topic Bindings */}
        <section className="space-y-3 rounded-lg border border-border/70 bg-card/50 p-3.5">
          <div className="space-y-1">
            <div className="flex items-center gap-2 font-medium text-foreground">
              <Link2Icon className="size-3.5 text-info" />
              <T>IM Topic Bindings</T>
              <Badge variant="outline" size="sm">
                {bindings.length}
              </Badge>
            </div>
            <p className="text-muted-foreground">
              <T>
                Route specific Telegram forum topics or Feishu threads directly to this bot (and
                optionally pre-bind an authorized coding project). Owners can also run{" "}
                <Var>{"/bind <botId> [projectId]"}</Var>, <Var>{"/unbind"}</Var>, and{" "}
                <Var>{"/topic"}</Var> directly in IM.
              </T>
            </p>
          </div>

          {bindings.length === 0 ? (
            <p className="rounded-md border border-dashed border-border/70 p-3 text-center text-muted-foreground">
              <T>No IM topics bound to this bot yet.</T>
            </p>
          ) : (
            <div className="space-y-1.5">
              {bindings.map((binding) => (
                <div
                  key={binding.id}
                  className="flex items-center justify-between gap-2 rounded-md border border-border/60 bg-background/60 px-2.5 py-2"
                >
                  <div className="min-w-0 space-y-0.5">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <Badge variant="secondary" size="sm">
                        {binding.channelId}
                      </Badge>
                      <span className="font-mono text-foreground">{binding.chatId}</span>
                      {binding.threadId ? (
                        <Badge variant="outline" size="sm">
                          <T>
                            topic: <Var>{binding.threadId}</Var>
                          </T>
                        </Badge>
                      ) : (
                        <Badge variant="outline" size="sm">
                          <T>chat-wide</T>
                        </Badge>
                      )}
                      {binding.projectId ? (
                        <Badge variant="secondary" size="sm">
                          {binding.projectId}
                        </Badge>
                      ) : null}
                    </div>
                    {binding.label ? (
                      <div className="truncate text-2xs text-muted-foreground">{binding.label}</div>
                    ) : null}
                  </div>
                  {canConfigure ? (
                    <Button
                      size="icon-xs"
                      variant="ghost"
                      disabled={busyBindingId === binding.id}
                      aria-label={gt("Remove topic binding")}
                      onClick={() => void handleDeleteBinding(binding.id)}
                    >
                      {busyBindingId === binding.id ? (
                        <Spinner />
                      ) : (
                        <Trash2Icon className="size-3.5 text-destructive" />
                      )}
                    </Button>
                  ) : null}
                </div>
              ))}
            </div>
          )}

          {canConfigure && channels.length > 0 ? (
            <div className="space-y-2.5 rounded-md border border-border/60 bg-background/40 p-3">
              <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                <div className="space-y-1">
                  <Label>
                    <T>Channel</T>
                  </Label>
                  <Select
                    value={effectiveChannelId}
                    onValueChange={(value) => {
                      if (value) setSelectedChannelId(value);
                    }}
                  >
                    <SelectTrigger size="sm">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectPopup>
                      {channels.map((ch) => (
                        <SelectItem key={ch.id} value={ch.id}>
                          {ch.label} ({ch.id})
                        </SelectItem>
                      ))}
                    </SelectPopup>
                  </Select>
                </div>
                <div className="space-y-1">
                  <Label>
                    <T>Chat ID</T>
                  </Label>
                  <Input
                    size="compact"
                    value={chatIdInput}
                    onChange={(e) => setChatIdInput(e.target.value)}
                    placeholder={gt("Telegram chat ID or Feishu chat_id")}
                  />
                </div>
                <div className="space-y-1">
                  <Label>
                    <T>Topic / Thread ID (optional)</T>
                  </Label>
                  <Input
                    size="compact"
                    value={threadIdInput}
                    onChange={(e) => setThreadIdInput(e.target.value)}
                    placeholder={gt("Leave empty for entire chat")}
                  />
                </div>
                <div className="space-y-1">
                  <Label>
                    <T>Bound Coding Project (optional)</T>
                  </Label>
                  <Select
                    value={bindingProjectId}
                    disabled={!isEligibleForM4 || allowedProjectIds.length === 0}
                    onValueChange={(value) => {
                      if (value) setBindingProjectId(value);
                    }}
                  >
                    <SelectTrigger size="sm">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectPopup>
                      <SelectItem value="__none__">{gt("None")}</SelectItem>
                      {allowedProjectIds.map((pid) => {
                        const match = assignableProjects.find((p) => p.id === pid);
                        return (
                          <SelectItem key={pid} value={pid}>
                            {match ? `${match.title} (${pid})` : pid}
                          </SelectItem>
                        );
                      })}
                    </SelectPopup>
                  </Select>
                </div>
              </div>
              <div className="flex items-center gap-2">
                <Input
                  size="compact"
                  value={bindingLabel}
                  onChange={(e) => setBindingLabel(e.target.value)}
                  placeholder={gt("Optional label (e.g. Frontend Bugs Topic)")}
                />
                <Button
                  size="xs"
                  disabled={savingBinding || !effectiveChannelId || !chatIdInput.trim()}
                  onClick={() => void handleUpsertBinding()}
                >
                  {savingBinding ? <Spinner /> : <PlusIcon className="size-3" />}
                  <T>Bind Topic</T>
                </Button>
              </div>
            </div>
          ) : null}
        </section>
      </div>
    </ScrollArea>
  );
}
