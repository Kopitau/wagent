import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import {
  type EnvironmentId,
  type IntelAdapterKind,
  type IntelCategory,
  type IntelDigestLanguage,
  type IntelDigestStyle,
  type IntelDirectorMessage,
  type IntelPortal,
  type IntelPortalAuthMode,
  type IntelProfile,
  type IntelProfilePatch,
  type IntelProfileRevisionSummary,
  PositiveInt,
  TrimmedNonEmptyString,
} from "@t3tools/contracts";
import { T, useGT, Var } from "gt-react";
import {
  AlertTriangleIcon,
  CheckIcon,
  HistoryIcon,
  PauseIcon,
  PlayIcon,
  PlusIcon,
  RotateCcwIcon,
  SendIcon,
  SlidersHorizontalIcon,
  Trash2Icon,
  XIcon,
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
import { m } from "~/i18n/messages";
import { cn } from "~/lib/utils";
import { intelEnvironment } from "~/state/intel";
import { useAtomCommand } from "~/state/use-atom-command";

function describePatchLines(patch: IntelProfilePatch): ReadonlyArray<string> {
  const lines: string[] = [];
  if (patch.addFocus && patch.addFocus.length > 0) {
    lines.push(`+ Focus: ${patch.addFocus.map((f) => f.label).join(", ")}`);
  }
  if (patch.removeFocusIds && patch.removeFocusIds.length > 0) {
    lines.push(`- Remove focus (${patch.removeFocusIds.length})`);
  }
  if (patch.replaceFocus) {
    lines.push(`= Replace focus (${patch.replaceFocus.map((f) => f.label).join(", ")})`);
  }
  if (patch.upsertCategoryRules && patch.upsertCategoryRules.length > 0) {
    for (const r of patch.upsertCategoryRules) {
      lines.push(`~ Rule [${r.category}]: ${r.customInstruction || "updated keywords"}`);
    }
  }
  if (patch.digestFormatPatch) {
    const parts = [patch.digestFormatPatch.style, patch.digestFormatPatch.language].filter(Boolean);
    if (parts.length > 0) {
      lines.push(`~ Format: ${parts.join(" · ")}`);
    }
  }
  if (patch.upsertPortals && patch.upsertPortals.length > 0) {
    lines.push(`+ Portals: ${patch.upsertPortals.map((p) => p.name).join(", ")}`);
  }
  if (patch.togglePortalIds && patch.togglePortalIds.length > 0) {
    lines.push(`~ Toggle portals (${patch.togglePortalIds.length})`);
  }
  if (patch.deletePortalIds && patch.deletePortalIds.length > 0) {
    lines.push(`- Remove portals (${patch.deletePortalIds.length})`);
  }
  return lines.length > 0 ? lines : [patch.summary];
}

export function IntelDirector({
  environmentId,
  canWrite,
  profile,
  revisions,
  portals,
  messages,
  selectedInstanceId,
  selectedModel,
  initialSection,
  onClose,
}: {
  readonly environmentId: EnvironmentId;
  readonly canWrite: boolean;
  readonly profile: IntelProfile;
  readonly revisions: ReadonlyArray<IntelProfileRevisionSummary>;
  readonly portals: ReadonlyArray<IntelPortal>;
  readonly messages: ReadonlyArray<IntelDirectorMessage>;
  readonly selectedInstanceId?: string | undefined;
  readonly selectedModel?: string | undefined;
  readonly initialSection?: "rules" | "portals" | "chat" | undefined;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const [activePane, setActivePane] = useState<"chat" | "rules" | "portals">(
    initialSection ?? "chat",
  );

  // Chat state
  const [chatInput, setChatInput] = useState("");
  const [sendingChat, setSendingChat] = useState(false);
  const [busyProposalId, setBusyProposalId] = useState<string | null>(null);

  // Direct rules edit state
  const [newFocusLabel, setNewFocusLabel] = useState("");
  const [newFocusDuration, setNewFocusDuration] = useState<"none" | "7d" | "14d">("14d");
  const [editingRuleCategory, setEditingRuleCategory] = useState<IntelCategory>("paper");

  // Portal modal state
  const [portalModalOpen, setPortalModalOpen] = useState(false);
  const [editingPortalId, setEditingPortalId] = useState<string | null>(null);
  const [portalName, setPortalName] = useState("");
  const [portalCategory, setPortalCategory] = useState<IntelCategory>("paper");
  const [portalAdapter, setPortalAdapter] = useState<IntelAdapterKind>("arxiv");
  const [portalTarget, setPortalTarget] = useState("");
  const [portalAuthMode, setPortalAuthMode] = useState<IntelPortalAuthMode>("none");

  const directorSendCmd = useAtomCommand(intelEnvironment.directorSend, { reportFailure: false });
  const applyPatchCmd = useAtomCommand(intelEnvironment.applyPatch, { reportFailure: false });
  const ignoreProposalCmd = useAtomCommand(intelEnvironment.ignoreProposal, {
    reportFailure: false,
  });
  const rollbackCmd = useAtomCommand(intelEnvironment.rollbackProfile, { reportFailure: false });
  const upsertPortalCmd = useAtomCommand(intelEnvironment.upsertPortal, { reportFailure: false });
  const togglePortalCmd = useAtomCommand(intelEnvironment.togglePortal, { reportFailure: false });
  const deletePortalCmd = useAtomCommand(intelEnvironment.deletePortal, { reportFailure: false });

  const activeCategoryRule = profile.categoryRules.find(
    (r) => r.category === editingRuleCategory,
  ) ?? {
    category: editingRuleCategory,
    mustInclude: [],
    mustExclude: [],
    customInstruction: "",
  };

  const [ruleIncludeText, setRuleIncludeText] = useState("");
  const [ruleExcludeText, setRuleExcludeText] = useState("");
  const [ruleCustomText, setRuleCustomText] = useState("");
  const [ruleLoadedCat, setRuleLoadedCat] = useState<string>("");

  if (ruleLoadedCat !== `${profile.revision}:${editingRuleCategory}`) {
    setRuleLoadedCat(`${profile.revision}:${editingRuleCategory}`);
    setRuleIncludeText(activeCategoryRule.mustInclude.join(", "));
    setRuleExcludeText(activeCategoryRule.mustExclude.join(", "));
    setRuleCustomText(activeCategoryRule.customInstruction);
  }

  const handleSendDirectorChat = async () => {
    const trimmed = chatInput.trim();
    if (!trimmed || !canWrite) return;
    setSendingChat(true);
    try {
      const outcome = await directorSendCmd({
        environmentId,
        input: {
          message: TrimmedNonEmptyString.make(trimmed),
          ...(selectedInstanceId
            ? { instanceId: TrimmedNonEmptyString.make(selectedInstanceId) }
            : {}),
          ...(selectedModel ? { model: TrimmedNonEmptyString.make(selectedModel) } : {}),
        },
      });
      if (outcome._tag === "Success") {
        setChatInput("");
      } else {
        toastManager.add({
          type: "error",
          title: gt("Briefing Director failed"),
          description: errorDisplayMessage(squashAtomCommandFailure(outcome), m),
        });
      }
    } finally {
      setSendingChat(false);
    }
  };

  const handleApplyProposal = async (msgItem: IntelDirectorMessage) => {
    if (!msgItem.proposedPatch || !canWrite) return;
    setBusyProposalId(msgItem.id);
    try {
      const outcome = await applyPatchCmd({
        environmentId,
        input: {
          baseRevision: PositiveInt.make(profile.revision),
          patch: msgItem.proposedPatch,
          messageId: TrimmedNonEmptyString.make(msgItem.id),
        },
      });
      if (outcome._tag === "Success") {
        toastManager.add({
          type: "success",
          title: gt("Applied briefing profile update"),
          description: `r${outcome.value.profile.revision}`,
        });
      } else {
        toastManager.add({
          type: "error",
          title: gt("Could not apply proposal"),
          description: errorDisplayMessage(squashAtomCommandFailure(outcome), m),
        });
      }
    } finally {
      setBusyProposalId(null);
    }
  };

  const handleQuickPatch = async (patch: IntelProfilePatch) => {
    if (!canWrite) return;
    const outcome = await applyPatchCmd({
      environmentId,
      input: {
        baseRevision: PositiveInt.make(profile.revision),
        patch,
      },
    });
    if (outcome._tag !== "Success") {
      toastManager.add({
        type: "error",
        title: gt("Failed to update rules"),
        description: errorDisplayMessage(squashAtomCommandFailure(outcome), m),
      });
    }
  };

  const handleAddFocus = async () => {
    const label = newFocusLabel.trim();
    if (!label) return;
    const now = Date.now();
    const expiresAt =
      newFocusDuration === "7d"
        ? new Date(now + 7 * 86_400_000).toISOString()
        : newFocusDuration === "14d"
          ? new Date(now + 14 * 86_400_000).toISOString()
          : null;
    await handleQuickPatch({
      summary: gt("Add focus: {label}", { label }),
      addFocus: [
        {
          id: TrimmedNonEmptyString.make(`focus-${now}`),
          label: TrimmedNonEmptyString.make(label),
          weight: 1,
          expiresAt,
        },
      ],
    });
    setNewFocusLabel("");
  };

  const handleSaveCategoryRule = async () => {
    const mustInclude = ruleIncludeText
      .split(/[,，]+/u)
      .map((s) => s.trim())
      .filter(Boolean);
    const mustExclude = ruleExcludeText
      .split(/[,，]+/u)
      .map((s) => s.trim())
      .filter(Boolean);
    await handleQuickPatch({
      summary: gt("Update {category} rule", { category: editingRuleCategory }),
      upsertCategoryRules: [
        {
          category: editingRuleCategory,
          mustInclude,
          mustExclude,
          customInstruction: ruleCustomText.trim(),
        },
      ],
    });
    toastManager.add({
      type: "success",
      title: gt("Saved category rule"),
    });
  };

  const openNewPortalModal = () => {
    setEditingPortalId(null);
    setPortalName("");
    setPortalCategory("paper");
    setPortalAdapter("arxiv");
    setPortalTarget("");
    setPortalAuthMode("none");
    setPortalModalOpen(true);
  };

  const openEditPortalModal = (p: IntelPortal) => {
    setEditingPortalId(p.id);
    setPortalName(p.name);
    setPortalCategory(p.category);
    setPortalAdapter(p.adapter);
    setPortalTarget(p.target);
    setPortalAuthMode(p.authMode);
    setPortalModalOpen(true);
  };

  const handleSavePortal = async () => {
    const trimmedName = portalName.trim();
    const trimmedTarget = portalTarget.trim();
    if (!trimmedName || !trimmedTarget) return;
    const outcome = await upsertPortalCmd({
      environmentId,
      input: {
        ...(editingPortalId ? { id: TrimmedNonEmptyString.make(editingPortalId) } : {}),
        name: TrimmedNonEmptyString.make(trimmedName),
        category: portalCategory,
        adapter: portalAdapter,
        target: TrimmedNonEmptyString.make(trimmedTarget),
        authMode: portalAuthMode,
        enabled: true,
      },
    });
    if (outcome._tag === "Success") {
      setPortalModalOpen(false);
      toastManager.add({
        type: "success",
        title: gt("Saved intelligence portal"),
      });
    } else {
      toastManager.add({
        type: "error",
        title: gt("Could not save portal"),
        description: errorDisplayMessage(squashAtomCommandFailure(outcome), m),
      });
    }
  };

  return (
    <aside
      data-testid="intel-director-pane"
      className="flex h-full w-[390px] shrink-0 flex-col border-l border-border/75 bg-card/80"
    >
      {/* Director Header + Revision Selector */}
      <div className="flex h-11 shrink-0 items-center justify-between border-b border-border/70 px-3.5">
        <div className="flex items-center gap-2">
          <SlidersHorizontalIcon className="size-3.5 text-primary" />
          <span className="text-xs font-semibold">
            <T>Briefing Director</T>
          </span>
          <Badge variant="secondary" size="sm">
            {`r${profile.revision}`}
          </Badge>
        </div>

        <div className="flex items-center gap-1">
          {revisions.length > 1 && canWrite ? (
            <Select
              value={String(profile.revision)}
              onValueChange={(val) => {
                const targetRev = Number(val);
                if (
                  Number.isFinite(targetRev) &&
                  targetRev >= 1 &&
                  targetRev !== profile.revision
                ) {
                  void rollbackCmd({
                    environmentId,
                    input: { targetRevision: PositiveInt.make(targetRev) },
                  });
                }
              }}
            >
              <SelectTrigger size="xs" className="w-24">
                <HistoryIcon className="size-3" />
                <SelectValue />
              </SelectTrigger>
              <SelectPopup>
                {revisions.map((rev) => (
                  <SelectItem key={rev.revision} value={String(rev.revision)}>
                    {`r${rev.revision} · ${rev.summaryNote || "Snapshot"}`}
                  </SelectItem>
                ))}
              </SelectPopup>
            </Select>
          ) : null}

          <Button
            size="icon-xs"
            variant="ghost"
            aria-label={gt("Close Briefing Director")}
            onClick={onClose}
          >
            <XIcon className="size-3.5" />
          </Button>
        </div>
      </div>

      {/* Sub-navigation inside Director: Chat / Transparent Rules / Portals */}
      <div className="grid grid-cols-3 gap-1 border-b border-border/65 bg-muted/30 p-1.5 text-xs">
        <button
          type="button"
          onClick={() => setActivePane("chat")}
          className={cn(
            "rounded-md py-1 font-medium transition",
            activePane === "chat"
              ? "bg-background text-foreground shadow-2xs"
              : "text-muted-foreground hover:text-foreground",
          )}
        >
          <T>Dialogue</T>
        </button>
        <button
          type="button"
          onClick={() => setActivePane("rules")}
          className={cn(
            "rounded-md py-1 font-medium transition",
            activePane === "rules"
              ? "bg-background text-foreground shadow-2xs"
              : "text-muted-foreground hover:text-foreground",
          )}
        >
          <T>Focus & Rules</T>
        </button>
        <button
          type="button"
          onClick={() => setActivePane("portals")}
          className={cn(
            "rounded-md py-1 font-medium transition",
            activePane === "portals"
              ? "bg-background text-foreground shadow-2xs"
              : "text-muted-foreground hover:text-foreground",
          )}
        >
          <T>
            Portals (<Var>{portals.length}</Var>)
          </T>
        </button>
      </div>

      {activePane === "chat" ? (
        <div className="flex min-h-0 flex-1 flex-col">
          <ScrollArea className="min-h-0 flex-1">
            <div className="space-y-3 p-3.5 text-xs">
              <div className="rounded-lg border border-border/65 bg-muted/25 p-2.5 text-2xs leading-relaxed text-muted-foreground">
                <T>
                  Tell T3’s AgentHarness what topics matter this week, how each source category
                  should be filtered, or how briefings should be distilled. Every reply proposes an
                  explicit rule diff before taking effect.
                </T>
              </div>

              {messages.map((msgItem) => (
                <div
                  key={msgItem.id}
                  className={cn(
                    "space-y-2 rounded-lg border p-3",
                    msgItem.role === "user"
                      ? "ml-5 border-primary/30 bg-primary/8"
                      : "mr-3 border-border/70 bg-background/70",
                  )}
                >
                  <p className="leading-relaxed whitespace-pre-wrap">{msgItem.content}</p>

                  {msgItem.proposedPatch ? (
                    <div className="space-y-2 rounded-md border border-border/70 bg-card p-2.5">
                      <div className="flex items-center justify-between">
                        <span className="flex items-center gap-1 text-2xs font-semibold">
                          <SlidersHorizontalIcon className="size-3 text-primary" />
                          <T>Proposed Profile Diff</T>
                        </span>
                        <Badge
                          variant={
                            msgItem.patchStatus === "applied"
                              ? "secondary"
                              : msgItem.patchStatus === "ignored"
                                ? "outline"
                                : "default"
                          }
                          size="sm"
                        >
                          {msgItem.patchStatus === "applied" ? (
                            msgItem.resultingRevision ? (
                              <T>
                                Applied → r<Var>{msgItem.resultingRevision}</Var>
                              </T>
                            ) : (
                              <T>Applied</T>
                            )
                          ) : msgItem.patchStatus === "ignored" ? (
                            <T>Ignored</T>
                          ) : (
                            <T>Pending</T>
                          )}
                        </Badge>
                      </div>

                      <ul className="space-y-1 font-mono text-3xs text-muted-foreground">
                        {describePatchLines(msgItem.proposedPatch).map((line) => (
                          <li key={line}>{line}</li>
                        ))}
                      </ul>

                      {msgItem.patchStatus === "pending" && canWrite ? (
                        <div className="flex items-center gap-1.5 pt-1">
                          <Button
                            size="xs"
                            disabled={busyProposalId === msgItem.id}
                            onClick={() => void handleApplyProposal(msgItem)}
                          >
                            {busyProposalId === msgItem.id ? (
                              <Spinner />
                            ) : (
                              <CheckIcon className="size-3" />
                            )}
                            <T>Apply</T>
                          </Button>
                          <Button
                            size="xs"
                            variant="outline"
                            disabled={busyProposalId === msgItem.id}
                            onClick={() => {
                              void ignoreProposalCmd({
                                environmentId,
                                input: { messageId: TrimmedNonEmptyString.make(msgItem.id) },
                              });
                            }}
                          >
                            <T>Ignore</T>
                          </Button>
                        </div>
                      ) : null}
                    </div>
                  ) : null}
                </div>
              ))}
            </div>
          </ScrollArea>

          <div className="space-y-2 border-t border-border/70 bg-background/60 p-3">
            <Textarea
              rows={2}
              value={chatInput}
              disabled={!canWrite || sendingChat}
              onChange={(e) => setChatInput(e.target.value)}
              onKeyDown={(e) => {
                if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
                  e.preventDefault();
                  void handleSendDirectorChat();
                }
              }}
              placeholder={gt(
                "e.g., Focus on Browser-Use benchmarks for 2 weeks, exclude funding PR on X, use 5-bullet summaries...",
              )}
            />
            <div className="flex items-center justify-between">
              <span className="text-3xs text-muted-foreground">
                <T>⌘↵ to propose rule update</T>
              </span>
              <Button
                size="xs"
                disabled={!canWrite || sendingChat || !chatInput.trim()}
                onClick={() => void handleSendDirectorChat()}
              >
                {sendingChat ? <Spinner /> : <SendIcon className="size-3" />}
                <T>Propose</T>
              </Button>
            </div>
          </div>
        </div>
      ) : activePane === "rules" ? (
        <ScrollArea className="min-h-0 flex-1">
          <div className="space-y-4 p-3.5 text-xs">
            {/* Focus Topics */}
            <div className="space-y-2 rounded-lg border border-border/70 bg-background/65 p-3">
              <Label>
                <T>Current Focus Topics</T>
              </Label>
              <div className="flex flex-wrap gap-1.5">
                {profile.currentFocus.map((topic) => (
                  <span
                    key={topic.id}
                    className="inline-flex items-center gap-1 rounded-full border border-primary/35 bg-primary/10 px-2.5 py-0.5 text-2xs"
                  >
                    <span>{topic.label}</span>
                    {topic.expiresAt ? (
                      <span className="text-3xs text-muted-foreground">
                        {`(${topic.expiresAt.slice(5, 10)})`}
                      </span>
                    ) : null}
                    {canWrite ? (
                      <button
                        type="button"
                        onClick={() => {
                          void handleQuickPatch({
                            summary: gt("Remove focus: {label}", { label: topic.label }),
                            removeFocusIds: [TrimmedNonEmptyString.make(topic.id)],
                          });
                        }}
                        className="text-muted-foreground hover:text-foreground"
                      >
                        <XIcon className="size-3" />
                      </button>
                    ) : null}
                  </span>
                ))}
              </div>
              {canWrite ? (
                <div className="flex items-center gap-1.5 pt-1">
                  <Input
                    size="compact"
                    value={newFocusLabel}
                    onChange={(e) => setNewFocusLabel(e.target.value)}
                    placeholder={gt("Add focus topic...")}
                    className="flex-1"
                  />
                  <Select
                    value={newFocusDuration}
                    onValueChange={(v) => {
                      if (v) setNewFocusDuration(v as "none" | "7d" | "14d");
                    }}
                  >
                    <SelectTrigger size="compact" className="w-24">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectPopup>
                      <SelectItem value="7d">
                        <T>7 days</T>
                      </SelectItem>
                      <SelectItem value="14d">
                        <T>14 days</T>
                      </SelectItem>
                      <SelectItem value="none">
                        <T>Long-term</T>
                      </SelectItem>
                    </SelectPopup>
                  </Select>
                  <Button
                    size="xs"
                    variant="outline"
                    disabled={!newFocusLabel.trim()}
                    onClick={() => void handleAddFocus()}
                  >
                    <PlusIcon className="size-3" />
                  </Button>
                </div>
              ) : null}
            </div>

            {/* Digest Format */}
            <div className="space-y-2.5 rounded-lg border border-border/70 bg-background/65 p-3">
              <Label>
                <T>Distillation & Briefing Format</T>
              </Label>
              <div className="grid grid-cols-2 gap-2">
                <Select
                  value={profile.digestFormat.style}
                  onValueChange={(val) => {
                    if (val) {
                      void handleQuickPatch({
                        summary: gt("Digest style: {style}", { style: val }),
                        digestFormatPatch: { style: val as IntelDigestStyle },
                      });
                    }
                  }}
                >
                  <SelectTrigger size="compact">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectPopup>
                    <SelectItem value="3_sentence_summary">
                      <T>3-sentence summary</T>
                    </SelectItem>
                    <SelectItem value="5_bullets">
                      <T>5-bullet scan</T>
                    </SelectItem>
                    <SelectItem value="table">
                      <T>Structured dimensions</T>
                    </SelectItem>
                    <SelectItem value="deep_memo">
                      <T>Deep technical memo</T>
                    </SelectItem>
                  </SelectPopup>
                </Select>

                <Select
                  value={profile.digestFormat.language}
                  onValueChange={(val) => {
                    if (val) {
                      void handleQuickPatch({
                        summary: gt("Digest language: {language}", { language: val }),
                        digestFormatPatch: { language: val as IntelDigestLanguage },
                      });
                    }
                  }}
                >
                  <SelectTrigger size="compact">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectPopup>
                    <SelectItem value="zh-CN">
                      <T>Simplified Chinese</T>
                    </SelectItem>
                    <SelectItem value="bilingual">
                      <T>Bilingual Terms</T>
                    </SelectItem>
                    <SelectItem value="en">
                      <T>English</T>
                    </SelectItem>
                  </SelectPopup>
                </Select>
              </div>

              <label className="flex items-center gap-2 text-2xs text-muted-foreground">
                <Checkbox
                  checked={profile.digestFormat.includeWhyItMatters}
                  onCheckedChange={(checked) => {
                    void handleQuickPatch({
                      summary: gt("Toggle relevance note"),
                      digestFormatPatch: { includeWhyItMatters: checked === true },
                    });
                  }}
                />
                <span>
                  <T>Include “Why it matters” relevance note on every item</T>
                </span>
              </label>
            </div>

            {/* Per-category rules */}
            <div className="space-y-2.5 rounded-lg border border-border/70 bg-background/65 p-3">
              <div className="flex items-center justify-between">
                <Label>
                  <T>Category Instructions</T>
                </Label>
                <Select
                  value={editingRuleCategory}
                  onValueChange={(v) => {
                    if (v) setEditingRuleCategory(v as IntelCategory);
                  }}
                >
                  <SelectTrigger size="compact" className="w-32">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectPopup>
                    <SelectItem value="paper">
                      <T>Papers</T>
                    </SelectItem>
                    <SelectItem value="x">
                      <T>X / Twitter</T>
                    </SelectItem>
                    <SelectItem value="hf">
                      <T>HuggingFace</T>
                    </SelectItem>
                    <SelectItem value="blog">
                      <T>Blogs</T>
                    </SelectItem>
                  </SelectPopup>
                </Select>
              </div>

              <div className="space-y-1">
                <span className="text-2xs text-muted-foreground">
                  <T>Must include keywords (comma-separated)</T>
                </span>
                <Input
                  size="compact"
                  value={ruleIncludeText}
                  onChange={(e) => setRuleIncludeText(e.target.value)}
                />
              </div>
              <div className="space-y-1">
                <span className="text-2xs text-muted-foreground">
                  <T>Exclude / noise keywords (comma-separated)</T>
                </span>
                <Input
                  size="compact"
                  value={ruleExcludeText}
                  onChange={(e) => setRuleExcludeText(e.target.value)}
                />
              </div>
              <div className="space-y-1">
                <span className="text-2xs text-muted-foreground">
                  <T>Custom guidance for T3 AgentHarness</T>
                </span>
                <Textarea
                  rows={2}
                  value={ruleCustomText}
                  onChange={(e) => setRuleCustomText(e.target.value)}
                />
              </div>
              {canWrite ? (
                <div className="flex justify-end">
                  <Button size="xs" onClick={() => void handleSaveCategoryRule()}>
                    <RotateCcwIcon className="size-3" />
                    <T>Save Category Rule</T>
                  </Button>
                </div>
              ) : null}
            </div>
          </div>
        </ScrollArea>
      ) : (
        <ScrollArea className="min-h-0 flex-1">
          <div className="space-y-3 p-3.5 text-xs">
            <div className="flex items-center justify-between">
              <span className="font-semibold">
                <T>Configured Intelligence Portals</T>
              </span>
              {canWrite ? (
                <Button size="xs" onClick={openNewPortalModal}>
                  <PlusIcon className="size-3" />
                  <T>Add Portal</T>
                </Button>
              ) : null}
            </div>

            <div className="space-y-2">
              {portals.map((portal) => (
                <div
                  key={portal.id}
                  className="space-y-1.5 rounded-lg border border-border/70 bg-background/65 p-2.5"
                >
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex min-w-0 items-center gap-1.5">
                      <Badge variant="outline" size="sm">
                        {portal.category}
                      </Badge>
                      <button
                        type="button"
                        onClick={() => openEditPortalModal(portal)}
                        className="truncate font-medium hover:underline"
                      >
                        {portal.name}
                      </button>
                    </div>
                    <Badge
                      variant={
                        !portal.enabled
                          ? "outline"
                          : portal.lastStatus === "needs_login" || portal.lastStatus === "error"
                            ? "destructive"
                            : "secondary"
                      }
                      size="sm"
                    >
                      {!portal.enabled ? (
                        <T>Paused</T>
                      ) : portal.lastStatus === "needs_login" ? (
                        <T>Needs Login</T>
                      ) : (
                        portal.lastStatus
                      )}
                    </Badge>
                  </div>

                  <p className="truncate font-mono text-3xs text-muted-foreground">
                    {`${portal.adapter} · ${portal.target}`}
                  </p>

                  {portal.lastError ? (
                    <p className="flex items-start gap-1 text-3xs text-warning">
                      <AlertTriangleIcon className="mt-0.5 size-3 shrink-0" />
                      <span className="line-clamp-2">{portal.lastError}</span>
                    </p>
                  ) : null}

                  {canWrite ? (
                    <div className="flex items-center justify-end gap-1 pt-0.5">
                      <Button
                        size="xs"
                        variant="ghost"
                        onClick={() => {
                          void togglePortalCmd({
                            environmentId,
                            input: {
                              id: TrimmedNonEmptyString.make(portal.id),
                              enabled: !portal.enabled,
                            },
                          });
                        }}
                      >
                        {portal.enabled ? (
                          <>
                            <PauseIcon className="size-3" />
                            <T>Pause</T>
                          </>
                        ) : (
                          <>
                            <PlayIcon className="size-3" />
                            <T>Resume</T>
                          </>
                        )}
                      </Button>
                      <Button
                        size="icon-xs"
                        variant="ghost"
                        aria-label={gt("Delete portal")}
                        onClick={() => {
                          void deletePortalCmd({
                            environmentId,
                            input: { id: TrimmedNonEmptyString.make(portal.id) },
                          });
                        }}
                      >
                        <Trash2Icon className="size-3 text-muted-foreground" />
                      </Button>
                    </div>
                  ) : null}
                </div>
              ))}
            </div>
          </div>
        </ScrollArea>
      )}

      {/* Add / Edit Portal Modal */}
      <Dialog open={portalModalOpen} onOpenChange={setPortalModalOpen}>
        <DialogPopup className="max-w-md">
          <DialogHeader>
            <DialogTitle>
              {editingPortalId ? <T>Edit Intelligence Portal</T> : <T>Add Intelligence Portal</T>}
            </DialogTitle>
            <DialogDescription>
              <T>
                Configure X handles/RSS bridges, arXiv queries, HuggingFace feeds, GitHub releases,
                or blogs.
              </T>
            </DialogDescription>
          </DialogHeader>
          <DialogPanel>
            <div className="space-y-3">
              <div className="space-y-1">
                <Label>
                  <T>Portal Name</T>
                </Label>
                <Input
                  value={portalName}
                  onChange={(e) => setPortalName(e.target.value)}
                  placeholder={gt("e.g., X AI Researchers or arXiv cs.CL")}
                />
              </div>

              <div className="grid grid-cols-2 gap-2">
                <div className="space-y-1">
                  <Label>
                    <T>Category</T>
                  </Label>
                  <Select
                    value={portalCategory}
                    onValueChange={(v) => {
                      if (v) setPortalCategory(v as IntelCategory);
                    }}
                  >
                    <SelectTrigger size="compact">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectPopup>
                      <SelectItem value="x">
                        <T>X / Twitter</T>
                      </SelectItem>
                      <SelectItem value="paper">
                        <T>Papers</T>
                      </SelectItem>
                      <SelectItem value="hf">
                        <T>HuggingFace</T>
                      </SelectItem>
                      <SelectItem value="blog">
                        <T>Blogs & Community</T>
                      </SelectItem>
                      <SelectItem value="custom">
                        <T>Custom</T>
                      </SelectItem>
                    </SelectPopup>
                  </Select>
                </div>

                <div className="space-y-1">
                  <Label>
                    <T>Adapter</T>
                  </Label>
                  <Select
                    value={portalAdapter}
                    onValueChange={(v) => {
                      if (v) setPortalAdapter(v as IntelAdapterKind);
                    }}
                  >
                    <SelectTrigger size="compact">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectPopup>
                      <SelectItem value="x_watchlist">x_watchlist</SelectItem>
                      <SelectItem value="arxiv">arxiv</SelectItem>
                      <SelectItem value="hf_daily_papers">hf_daily_papers</SelectItem>
                      <SelectItem value="hf_trending">hf_trending</SelectItem>
                      <SelectItem value="rss">rss</SelectItem>
                      <SelectItem value="github_releases">github_releases</SelectItem>
                      <SelectItem value="web_index">web_index</SelectItem>
                    </SelectPopup>
                  </Select>
                </div>
              </div>

              <div className="space-y-1">
                <Label>
                  <T>Target URL / Handles / Repo</T>
                </Label>
                <Input
                  value={portalTarget}
                  onChange={(e) => setPortalTarget(e.target.value)}
                  placeholder={
                    portalAdapter === "x_watchlist"
                      ? gt("@karpathy, @simonw or RSSHub URL")
                      : portalAdapter === "github_releases"
                        ? gt("anthropics/claude-code")
                        : gt("https://...")
                  }
                />
              </div>

              <div className="space-y-1">
                <Label>
                  <T>Authentication Mode</T>
                </Label>
                <Select
                  value={portalAuthMode}
                  onValueChange={(v) => {
                    if (v) setPortalAuthMode(v as IntelPortalAuthMode);
                  }}
                >
                  <SelectTrigger size="compact">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectPopup>
                    <SelectItem value="none">
                      <T>Public / No Auth</T>
                    </SelectItem>
                    <SelectItem value="t3_browser">
                      <T>T3 Browser Session (for X login)</T>
                    </SelectItem>
                    <SelectItem value="bearer_secret">
                      <T>Bearer Secret</T>
                    </SelectItem>
                  </SelectPopup>
                </Select>
              </div>
            </div>
          </DialogPanel>
          <DialogFooter>
            <DialogClose render={<Button variant="outline" size="sm" />}>
              <T>Cancel</T>
            </DialogClose>
            <Button
              size="sm"
              disabled={!portalName.trim() || !portalTarget.trim()}
              onClick={() => void handleSavePortal()}
            >
              <T>Save Portal</T>
            </Button>
          </DialogFooter>
        </DialogPopup>
      </Dialog>
    </aside>
  );
}
