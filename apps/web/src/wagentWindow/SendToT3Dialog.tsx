import {
  type DesktopWagentHandoffContextRef,
  type EnvironmentId,
  type IntelItem,
  type LibraryEntry,
  type LibraryEntrySummary,
  type LibraryReadingStateResult,
  TrimmedNonEmptyString,
} from "@t3tools/contracts";
import { T, useGT, Var } from "gt-react";
import { ArrowUpRightIcon, BotIcon, MessageSquarePlusIcon } from "lucide-react";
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
import { Label } from "~/components/ui/label";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "~/components/ui/select";
import { Textarea } from "~/components/ui/textarea";
import { toastManager } from "~/components/ui/toast";
import { useProjects } from "~/state/entities";

import { dispatchHandoffToMainWindow, useMainActiveContext } from "./handoffBridge";

export type SendToT3Source =
  | {
      readonly kind: "intel";
      readonly item: IntelItem;
    }
  | {
      readonly kind: "entry";
      readonly entry: LibraryEntry | LibraryEntrySummary;
      readonly readingState?: LibraryReadingStateResult | null | undefined;
      readonly moduleGoal?: string | null | undefined;
      readonly selectedExcerpt?: string | null | undefined;
    };

function buildComposedHandoffPrompt(input: {
  readonly source: SendToT3Source;
  readonly instruction: string;
  readonly includeMeta: boolean;
  readonly includeHighlights: boolean;
  readonly includeQa: boolean;
}): {
  readonly prompt: string;
  readonly contextRefs: ReadonlyArray<DesktopWagentHandoffContextRef>;
} {
  const sections: string[] = [];
  if (input.instruction.trim().length > 0) {
    sections.push(input.instruction.trim());
  }

  if (input.source.kind === "intel") {
    const { item } = input.source;
    if (input.includeMeta) {
      const metaLines = [
        `### [Wagent Intel] ${item.title}`,
        `- Source: ${item.portalName} (${item.category})`,
        item.author ? `- Author: ${item.author}` : null,
        item.url ? `- URL: ${item.url}` : null,
        item.matchedFocus.length > 0 ? `- Matched Focus: ${item.matchedFocus.join(", ")}` : null,
        "",
        ...item.digestBullets.map((b) => `- ${b}`),
        item.whyItMatters ? `\n> Why it matters: ${item.whyItMatters}` : null,
      ].filter((line): line is string => line !== null);
      sections.push(metaLines.join("\n"));
    }
    return {
      prompt: sections.join("\n\n").slice(0, 180_000),
      contextRefs: [
        {
          kind: "intel-item",
          id: TrimmedNonEmptyString.make(item.id),
          title: item.title.slice(0, 500),
        },
      ],
    };
  }

  const { entry, readingState, moduleGoal, selectedExcerpt } = input.source;
  const anchors: string[] = [];

  if (input.includeMeta) {
    const bodyText = "body" in entry ? entry.body : entry.snippet;
    const excerpt = (selectedExcerpt?.trim() || bodyText.trim()).slice(0, 2_800);
    const headerLines = [
      `### [Wagent Study] ${entry.title}`,
      `- Kind: ${entry.kind}`,
      entry.url ? `- URL: ${entry.url}` : null,
      moduleGoal ? `- Study Module Goal: ${moduleGoal}` : null,
      entry.tags.length > 0 ? `- Tags: ${entry.tags.join(", ")}` : null,
      excerpt ? `\n#### Key Excerpt\n${excerpt}` : null,
    ].filter((line): line is string => line !== null);
    sections.push(headerLines.join("\n"));
  }

  if (input.includeHighlights) {
    const highlightLines: string[] = [];
    const entryNote = "note" in entry ? entry.note : "";
    if (entryNote.trim().length > 0) {
      highlightLines.push(`- Document Note: ${entryNote.trim()}`);
    }
    for (const para of readingState?.paragraphs ?? []) {
      if (para.marked || para.note.trim().length > 0) {
        anchors.push(para.anchor.slice(0, 256));
        highlightLines.push(
          `- [${para.anchor}]${para.marked ? " (Confusing/Important)" : ""}${para.note.trim() ? `: ${para.note.trim()}` : ""}`,
        );
      }
    }
    if (highlightLines.length > 0) {
      sections.push(`#### Highlights & Notes\n${highlightLines.slice(0, 20).join("\n")}`);
    }
  }

  if (input.includeQa) {
    const qaLines: string[] = [];
    for (const q of (readingState?.questions ?? []).slice(0, 6)) {
      qaLines.push(`- **Q**: ${q.question}\n  **A**: ${q.answer.slice(0, 500)}`);
    }
    for (const ins of (readingState?.insights ?? []).slice(0, 4)) {
      qaLines.push(`- **Insight (${ins.kind})**: ${ins.payloadJson.slice(0, 500)}`);
    }
    if (qaLines.length > 0) {
      sections.push(`#### DeepRead Q&A & Insights\n${qaLines.join("\n")}`);
    }
  }

  return {
    prompt: sections.join("\n\n").slice(0, 180_000),
    contextRefs: [
      {
        kind: "library-entry",
        id: TrimmedNonEmptyString.make(entry.id),
        title: entry.title.slice(0, 500),
        ...(anchors.length > 0 ? { anchors: anchors.slice(0, 32) } : {}),
      },
    ],
  };
}

export function SendToT3Dialog({
  open,
  onOpenChange,
  environmentId,
  source,
}: {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly environmentId: EnvironmentId | null;
  readonly source: SendToT3Source | null;
}) {
  const gt = useGT();
  const mainContext = useMainActiveContext();
  const projects = useProjects();

  const hasActiveThread = Boolean(mainContext?.threadId);
  const [targetMode, setTargetMode] = useState<"active-thread" | "new-thread">(
    hasActiveThread ? "active-thread" : "new-thread",
  );
  const [selectedProjectKey, setSelectedProjectKey] = useState<string>("");
  const [instruction, setInstruction] = useState<string>(() =>
    gt(
      "Please analyze the following reference from Wagent and outline concrete next steps for our codebase:",
    ),
  );
  const [includeMeta, setIncludeMeta] = useState(true);
  const [includeHighlights, setIncludeHighlights] = useState(true);
  const [includeQa, setIncludeQa] = useState(true);
  const [sending, setSending] = useState(false);

  const effectiveTargetMode =
    targetMode === "active-thread" && hasActiveThread ? "active-thread" : "new-thread";

  const candidateProjects = projects.filter(
    (project) => environmentId === null || project.environmentId === environmentId,
  );
  const projectList = candidateProjects.length > 0 ? candidateProjects : projects;

  const defaultProject =
    projectList.find(
      (p) =>
        mainContext &&
        p.environmentId === mainContext.environmentId &&
        p.id === mainContext.projectId,
    ) ??
    projectList[0] ??
    null;

  const resolvedProject =
    projectList.find((p) => `${p.environmentId}::${p.id}` === selectedProjectKey) ?? defaultProject;

  if (!source) return null;

  const composed = buildComposedHandoffPrompt({
    source,
    instruction,
    includeMeta,
    includeHighlights,
    includeQa,
  });

  const sourceTitle = source.kind === "intel" ? source.item.title : source.entry.title;

  const handleSend = async () => {
    if (!composed.prompt.trim()) {
      toastManager.add({
        type: "error",
        title: gt("Nothing to send"),
        description: gt("Enter an instruction or select at least one context block."),
      });
      return;
    }

    const handoffId = TrimmedNonEmptyString.make(
      `handoff-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    );

    if (effectiveTargetMode === "active-thread" && mainContext?.threadId) {
      setSending(true);
      try {
        const ack = await dispatchHandoffToMainWindow({
          handoffId,
          target: {
            kind: "active-thread",
            environmentId: mainContext.environmentId,
            threadId: mainContext.threadId,
          },
          prompt: composed.prompt,
          contextRefs: [...composed.contextRefs],
          focus: true,
        });
        if (!ack.ok) {
          toastManager.add({
            type: "error",
            title: gt("Could not hand off to T3 Code"),
            description: ack.error ?? gt("Ensure the T3 Code window is open."),
          });
          return;
        }
        toastManager.add({
          type: "success",
          title: gt("Sent to T3 Code"),
          description: gt("Draft injected into your active T3 Code composer."),
        });
        onOpenChange(false);
      } finally {
        setSending(false);
      }
      return;
    }

    if (!resolvedProject) {
      toastManager.add({
        type: "error",
        title: gt("No project available"),
        description: gt("Open a project in T3 Code first so a draft thread can be created."),
      });
      return;
    }

    setSending(true);
    try {
      const ack = await dispatchHandoffToMainWindow({
        handoffId,
        target: {
          kind: "new-thread",
          environmentId: resolvedProject.environmentId,
          projectId: TrimmedNonEmptyString.make(resolvedProject.id),
        },
        prompt: composed.prompt,
        contextRefs: [...composed.contextRefs],
        focus: true,
      });
      if (!ack.ok) {
        toastManager.add({
          type: "error",
          title: gt("Could not hand off to T3 Code"),
          description: ack.error ?? gt("Ensure the T3 Code window is open."),
        });
        return;
      }
      toastManager.add({
        type: "success",
        title: gt("Sent to T3 Code"),
        description: gt("Created a new draft thread in T3 Code without auto-submitting."),
      });
      onOpenChange(false);
    } finally {
      setSending(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogPopup className="max-w-xl">
        <DialogHeader>
          <DialogTitle>
            <span className="inline-flex items-center gap-2">
              <ArrowUpRightIcon className="size-4 text-primary" />
              <T>Send to T3 Code</T>
            </span>
          </DialogTitle>
          <DialogDescription>
            <span className="line-clamp-1">
              <T>
                Compose a one-way coding draft for <Var>{sourceTitle}</Var> (never auto-submitted).
              </T>
            </span>
          </DialogDescription>
        </DialogHeader>

        <DialogPanel>
          <div className="space-y-4">
            <div className="space-y-2">
              <Label>
                <T>Target in T3 Code window</T>
              </Label>
              <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                <button
                  type="button"
                  disabled={!hasActiveThread}
                  onClick={() => setTargetMode("active-thread")}
                  className={`flex flex-col items-start gap-1 rounded-lg border p-3 text-left text-xs transition ${
                    effectiveTargetMode === "active-thread"
                      ? "border-primary bg-primary/8 text-foreground"
                      : "border-border/70 bg-background/60 text-muted-foreground hover:bg-accent/40"
                  } disabled:cursor-not-allowed disabled:opacity-45`}
                >
                  <span className="flex items-center gap-1.5 font-medium text-foreground">
                    <BotIcon className="size-3.5" />
                    <T>Active thread composer</T>
                  </span>
                  <span className="line-clamp-1 text-2xs text-muted-foreground">
                    {hasActiveThread ? (
                      <>
                        {mainContext?.projectTitle ? `${mainContext.projectTitle} · ` : ""}
                        {mainContext?.threadTitle ?? gt("Current thread")}
                      </>
                    ) : (
                      <T>No active thread open in T3 Code</T>
                    )}
                  </span>
                </button>

                <button
                  type="button"
                  onClick={() => setTargetMode("new-thread")}
                  className={`flex flex-col items-start gap-1 rounded-lg border p-3 text-left text-xs transition ${
                    effectiveTargetMode === "new-thread"
                      ? "border-primary bg-primary/8 text-foreground"
                      : "border-border/70 bg-background/60 text-muted-foreground hover:bg-accent/40"
                  }`}
                >
                  <span className="flex items-center gap-1.5 font-medium text-foreground">
                    <MessageSquarePlusIcon className="size-3.5" />
                    <T>New draft thread in project</T>
                  </span>
                  <span className="line-clamp-1 text-2xs text-muted-foreground">
                    {resolvedProject ? resolvedProject.title : <T>Select target project below</T>}
                  </span>
                </button>
              </div>

              {effectiveTargetMode === "new-thread" && projectList.length > 0 ? (
                <div className="pt-1">
                  <Select
                    value={
                      resolvedProject
                        ? `${resolvedProject.environmentId}::${resolvedProject.id}`
                        : ""
                    }
                    onValueChange={(value) => {
                      if (value) setSelectedProjectKey(value);
                    }}
                  >
                    <SelectTrigger className="w-full">
                      <SelectValue placeholder={gt("Choose target project")} />
                    </SelectTrigger>
                    <SelectPopup>
                      {projectList.map((proj) => {
                        const key = `${proj.environmentId}::${proj.id}`;
                        return (
                          <SelectItem key={key} value={key}>
                            {proj.title}
                          </SelectItem>
                        );
                      })}
                    </SelectPopup>
                  </Select>
                </div>
              ) : null}
            </div>

            <div className="space-y-2">
              <Label>
                <T>Attached context blocks</T>
              </Label>
              <div className="flex flex-wrap gap-3 rounded-lg border border-border/60 bg-muted/20 px-3 py-2.5 text-xs">
                <label className="flex cursor-pointer items-center gap-2">
                  <Checkbox
                    checked={includeMeta}
                    onCheckedChange={(checked) => setIncludeMeta(Boolean(checked))}
                  />
                  <span>
                    <T>Metadata & summary</T>
                  </span>
                </label>

                {source.kind === "entry" ? (
                  <>
                    <label className="flex cursor-pointer items-center gap-2">
                      <Checkbox
                        checked={includeHighlights}
                        onCheckedChange={(checked) => setIncludeHighlights(Boolean(checked))}
                      />
                      <span>
                        <T>Highlights & personal notes</T>
                      </span>
                    </label>
                    <label className="flex cursor-pointer items-center gap-2">
                      <Checkbox
                        checked={includeQa}
                        onCheckedChange={(checked) => setIncludeQa(Boolean(checked))}
                      />
                      <span>
                        <T>DeepRead Q&A & insights</T>
                      </span>
                    </label>
                  </>
                ) : null}
              </div>
            </div>

            <div className="space-y-1.5">
              <div className="flex items-center justify-between">
                <Label>
                  <T>Discussion prompt</T>
                </Label>
                <Badge variant="outline" size="sm">
                  <T>Draft only · Never auto-sends</T>
                </Badge>
              </div>
              <Textarea
                rows={3}
                value={instruction}
                onChange={(e) => setInstruction(e.target.value)}
                placeholder={gt("Ask T3 Code how to apply, prototype, or discuss this material...")}
              />
            </div>

            <div className="space-y-1">
              <Label>
                <T>Payload preview</T>
              </Label>
              <pre className="max-h-36 overflow-auto rounded-lg border border-border/60 bg-background/70 p-2.5 text-2xs leading-relaxed whitespace-pre-wrap text-muted-foreground">
                {composed.prompt}
              </pre>
            </div>
          </div>
        </DialogPanel>

        <DialogFooter>
          <DialogClose render={<Button variant="outline" size="sm" />}>
            <T>Cancel</T>
          </DialogClose>
          <Button size="sm" disabled={sending} onClick={() => void handleSend()}>
            <ArrowUpRightIcon className="size-3.5" />
            {sending ? <T>Sending...</T> : <T>Send to T3 Code</T>}
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
