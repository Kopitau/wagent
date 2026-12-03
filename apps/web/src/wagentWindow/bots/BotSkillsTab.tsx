import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import {
  type EnvironmentId,
  type WagentBotRecord,
  type WagentBotSkillProposalRecord,
  type WagentBotSkillRecord,
} from "@t3tools/contracts";
import { T, useGT, Var } from "gt-react";
import {
  AlertTriangleIcon,
  CheckIcon,
  PlusIcon,
  Trash2Icon,
  WrenchIcon,
  XIcon,
} from "lucide-react";
import { useState } from "react";

import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import { Input } from "~/components/ui/input";
import { Label } from "~/components/ui/label";
import { ScrollArea } from "~/components/ui/scroll-area";
import { Spinner } from "~/components/ui/spinner";
import { Textarea } from "~/components/ui/textarea";
import { toastManager } from "~/components/ui/toast";
import { useAtomCommand } from "~/state/use-atom-command";
import { useWagentBotSkills, wagentEnvironment } from "~/state/wagent";

export function BotSkillsTab({
  environmentId,
  bot,
  canConfigure,
}: {
  readonly environmentId: EnvironmentId;
  readonly bot: WagentBotRecord;
  readonly canConfigure: boolean;
}) {
  const gt = useGT();
  const skillsQuery = useWagentBotSkills(environmentId, bot.id, true);
  const botsMutateCommand = useAtomCommand(wagentEnvironment.botsMutate, { reportFailure: false });

  const skillsData = skillsQuery.data?.action === "listSkills" ? skillsQuery.data : null;
  const revision = skillsData?.revision ?? 0;
  const skills: ReadonlyArray<WagentBotSkillRecord> = skillsData?.skills ?? [];
  const proposals: ReadonlyArray<WagentBotSkillProposalRecord> = skillsData?.proposals ?? [];
  const pendingProposals = proposals.filter((p) => p.status === "pending");

  const [proposalDrafts, setProposalDrafts] = useState<Readonly<Record<string, string>>>({});
  const [busyId, setBusyId] = useState<string | null>(null);
  const [showCreateForm, setShowCreateForm] = useState(false);
  const [newSkillId, setNewSkillId] = useState("");
  const [newSkillName, setNewSkillName] = useState("");
  const [newSkillDesc, setNewSkillDesc] = useState("");
  const [newSkillTrigger, setNewSkillTrigger] = useState("");
  const [newSkillContent, setNewSkillContent] = useState("");
  const [savingNew, setSavingNew] = useState(false);

  const handleReviewProposal = async (
    proposal: WagentBotSkillProposalRecord,
    decision: "approve" | "reject",
  ) => {
    setBusyId(proposal.id);
    try {
      const editedContent = proposalDrafts[proposal.id];
      const outcome = await botsMutateCommand({
        environmentId,
        input: {
          action: "reviewSkillProposal",
          botId: bot.id,
          proposalId: proposal.id,
          decision,
          expectedHash: proposal.contentHash,
          ...(decision === "approve" && editedContent !== undefined ? { editedContent } : {}),
        },
      });
      if (outcome._tag === "Success") {
        toastManager.add({
          type: "success",
          title:
            decision === "approve"
              ? gt("Skill approved and activated")
              : gt("Skill proposal rejected"),
        });
      } else {
        toastManager.add({
          type: "error",
          title: gt("Failed to review skill proposal"),
          description: errorDisplayMessage(squashAtomCommandFailure(outcome)),
        });
      }
    } finally {
      setBusyId(null);
    }
  };

  const handleToggleSkill = async (skill: WagentBotSkillRecord) => {
    setBusyId(skill.id);
    try {
      const outcome = await botsMutateCommand({
        environmentId,
        input: {
          action: "upsertSkill",
          botId: bot.id,
          skillId: skill.id,
          expectedRevision: revision,
          expectedHash: skill.contentHash,
          name: skill.name,
          description: skill.description,
          ...(skill.triggerHint ? { triggerHint: skill.triggerHint } : {}),
          content: skill.content,
          enabled: !skill.enabled,
        },
      });
      if (outcome._tag !== "Success") {
        toastManager.add({
          type: "error",
          title: gt("Failed to update skill"),
          description: errorDisplayMessage(squashAtomCommandFailure(outcome)),
        });
      }
    } finally {
      setBusyId(null);
    }
  };

  const handleDeleteSkill = async (skillId: string) => {
    setBusyId(skillId);
    try {
      const outcome = await botsMutateCommand({
        environmentId,
        input: {
          action: "deleteSkill",
          botId: bot.id,
          skillId,
          expectedRevision: revision,
        },
      });
      if (outcome._tag === "Success") {
        toastManager.add({ type: "success", title: gt("Skill deleted") });
      } else {
        toastManager.add({
          type: "error",
          title: gt("Failed to delete skill"),
          description: errorDisplayMessage(squashAtomCommandFailure(outcome)),
        });
      }
    } finally {
      setBusyId(null);
    }
  };

  const handleCreateSkill = async () => {
    const cleanId = newSkillId.trim();
    const cleanName = newSkillName.trim();
    const cleanDesc = newSkillDesc.trim();
    const cleanContent = newSkillContent.trim();
    if (!cleanId || !cleanName || !cleanDesc || !cleanContent) {
      toastManager.add({
        type: "error",
        title: gt("Skill ID, name, description, and content are required"),
      });
      return;
    }
    setSavingNew(true);
    try {
      const outcome = await botsMutateCommand({
        environmentId,
        input: {
          action: "upsertSkill",
          botId: bot.id,
          skillId: cleanId,
          expectedRevision: revision,
          name: cleanName,
          description: cleanDesc,
          ...(newSkillTrigger.trim() ? { triggerHint: newSkillTrigger.trim() } : {}),
          content: cleanContent,
          enabled: true,
        },
      });
      if (outcome._tag === "Success") {
        toastManager.add({ type: "success", title: gt("Skill created") });
        setShowCreateForm(false);
        setNewSkillId("");
        setNewSkillName("");
        setNewSkillDesc("");
        setNewSkillTrigger("");
        setNewSkillContent("");
      } else {
        toastManager.add({
          type: "error",
          title: gt("Failed to create skill"),
          description: errorDisplayMessage(squashAtomCommandFailure(outcome)),
        });
      }
    } finally {
      setSavingNew(false);
    }
  };

  return (
    <ScrollArea className="min-h-0 flex-1">
      <div className="mx-auto max-w-3xl space-y-4 p-4 text-xs">
        <div className="flex items-center justify-between gap-2">
          <div>
            <p className="font-medium text-foreground">
              <T>Bot Skills &amp; Draft Proposals</T>
            </p>
            <p className="text-2xs text-muted-foreground">
              <T>
                Skills proposed via propose_skill remain inactive drafts until explicitly approved
                here by the Owner.
              </T>
            </p>
          </div>
          {canConfigure ? (
            <Button
              size="xs"
              data-testid="wagent-new-skill-btn"
              onClick={() => setShowCreateForm((prev) => !prev)}
            >
              <PlusIcon className="size-3.5" />
              <T>New Skill</T>
            </Button>
          ) : null}
        </div>

        {showCreateForm && canConfigure ? (
          <div className="space-y-2.5 rounded-lg border border-border/70 bg-muted/20 p-3">
            <div className="grid grid-cols-2 gap-2">
              <div className="space-y-1">
                <Label>
                  <T>Skill ID</T>
                </Label>
                <Input
                  size="compact"
                  value={newSkillId}
                  onChange={(e) => setNewSkillId(e.target.value)}
                  placeholder={gt("paper-triage")}
                />
              </div>
              <div className="space-y-1">
                <Label>
                  <T>Name</T>
                </Label>
                <Input
                  size="compact"
                  value={newSkillName}
                  onChange={(e) => setNewSkillName(e.target.value)}
                  placeholder={gt("Paper Triage")}
                />
              </div>
            </div>
            <div className="grid grid-cols-2 gap-2">
              <div className="space-y-1">
                <Label>
                  <T>Description</T>
                </Label>
                <Input
                  size="compact"
                  value={newSkillDesc}
                  onChange={(e) => setNewSkillDesc(e.target.value)}
                  placeholder={gt("Structured 3-bullet paper evaluation")}
                />
              </div>
              <div className="space-y-1">
                <Label>
                  <T>Trigger Hint (optional)</T>
                </Label>
                <Input
                  size="compact"
                  value={newSkillTrigger}
                  onChange={(e) => setNewSkillTrigger(e.target.value)}
                  placeholder={gt("When summarizing arXiv papers")}
                />
              </div>
            </div>
            <div className="space-y-1">
              <Label>
                <T>Instructions (Markdown, &lt;= 16 KiB)</T>
              </Label>
              <Textarea
                rows={5}
                value={newSkillContent}
                onChange={(e) => setNewSkillContent(e.target.value)}
                placeholder={gt("1. Extract problem statement...\n2. List key results...")}
              />
            </div>
            <div className="flex justify-end gap-2">
              <Button size="xs" variant="ghost" onClick={() => setShowCreateForm(false)}>
                <T>Cancel</T>
              </Button>
              <Button size="xs" disabled={savingNew} onClick={() => void handleCreateSkill()}>
                {savingNew ? <Spinner /> : null}
                <T>Save Skill</T>
              </Button>
            </div>
          </div>
        ) : null}

        {pendingProposals.length > 0 ? (
          <div className="space-y-2">
            <p className="font-medium text-foreground">
              <T>
                Pending Draft Proposals (<Var>{pendingProposals.length}</Var>)
              </T>
            </p>
            {pendingProposals.map((proposal) => {
              const busy = busyId === proposal.id;
              const draftText = proposalDrafts[proposal.id] ?? proposal.content;
              return (
                <div
                  key={proposal.id}
                  data-testid={`wagent-skill-proposal-${proposal.id}`}
                  className="space-y-2 rounded-lg border border-info/40 bg-info/10 p-3"
                >
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <WrenchIcon className="size-3.5 text-info" />
                      <span className="font-medium text-foreground">{proposal.name}</span>
                      <Badge variant="outline" size="sm">
                        {proposal.skillId}
                      </Badge>
                      {proposal.proposedFromTaintedRun ? (
                        <Badge variant="warning" size="sm">
                          <AlertTriangleIcon className="mr-1 size-3" />
                          <T>Read external content: inspect carefully</T>
                        </Badge>
                      ) : null}
                    </div>
                  </div>
                  <p className="text-muted-foreground">{proposal.description}</p>
                  {proposal.rationale ? (
                    <p className="text-2xs text-muted-foreground">
                      <T>
                        Rationale: <Var>{proposal.rationale}</Var>
                      </T>
                    </p>
                  ) : null}
                  <Textarea
                    rows={5}
                    disabled={!canConfigure || busy}
                    value={draftText}
                    onChange={(e) =>
                      setProposalDrafts((prev) => ({
                        ...prev,
                        [proposal.id]: e.target.value,
                      }))
                    }
                  />
                  {canConfigure ? (
                    <div className="flex items-center justify-end gap-2">
                      <Button
                        size="xs"
                        variant="ghost"
                        disabled={busy}
                        onClick={() => void handleReviewProposal(proposal, "reject")}
                      >
                        <XIcon className="size-3" />
                        <T>Reject</T>
                      </Button>
                      <Button
                        size="xs"
                        disabled={busy}
                        onClick={() => void handleReviewProposal(proposal, "approve")}
                      >
                        {busy ? <Spinner /> : <CheckIcon className="size-3" />}
                        <T>Approve &amp; Activate</T>
                      </Button>
                    </div>
                  ) : null}
                </div>
              );
            })}
          </div>
        ) : null}

        <div className="space-y-2">
          <p className="font-medium text-foreground">
            <T>
              Active Skills (<Var>{skills.length}</Var>)
            </T>
          </p>
          {skills.length === 0 ? (
            <div className="rounded-lg border border-dashed border-border/70 p-4 text-center text-muted-foreground">
              <T>No active skills confirmed for this bot yet.</T>
            </div>
          ) : (
            skills.map((skill) => {
              const busy = busyId === skill.id;
              return (
                <div
                  key={skill.id}
                  data-testid={`wagent-skill-${skill.id}`}
                  className="space-y-1.5 rounded-lg border border-border/70 bg-background/60 p-3"
                >
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex min-w-0 items-center gap-1.5">
                      <span className="truncate font-medium text-foreground">{skill.name}</span>
                      <Badge variant="outline" size="sm">
                        {skill.id}
                      </Badge>
                      <Badge variant={skill.enabled ? "secondary" : "outline"} size="sm">
                        {skill.enabled ? <T>Active</T> : <T>Disabled</T>}
                      </Badge>
                    </div>
                    {canConfigure ? (
                      <div className="flex items-center gap-1">
                        <Button
                          size="xs"
                          variant="ghost"
                          disabled={busy}
                          onClick={() => void handleToggleSkill(skill)}
                        >
                          {skill.enabled ? <T>Disable</T> : <T>Enable</T>}
                        </Button>
                        <Button
                          size="icon-xs"
                          variant="ghost"
                          disabled={busy}
                          aria-label={gt("Delete skill")}
                          onClick={() => void handleDeleteSkill(skill.id)}
                        >
                          <Trash2Icon className="size-3.5 text-destructive" />
                        </Button>
                      </div>
                    ) : null}
                  </div>
                  <p className="text-2xs text-muted-foreground">{skill.description}</p>
                  <pre className="max-h-36 overflow-auto whitespace-pre-wrap rounded bg-muted/30 p-2 font-mono text-2xs text-foreground">
                    {skill.content}
                  </pre>
                </div>
              );
            })
          )}
        </div>
      </div>
    </ScrollArea>
  );
}
