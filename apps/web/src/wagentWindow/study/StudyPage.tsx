import { useAtomValue } from "@effect/atom-react";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import {
  type LibraryEntrySummary,
  type StudyItem,
  type StudyItemStatus,
  type StudyModule,
  type StudyPlanMode,
  TrimmedNonEmptyString,
} from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { T, useGT, Var } from "gt-react";
import {
  ArrowDownIcon,
  ArrowUpIcon,
  ArrowUpRightIcon,
  BookMarkedIcon,
  BookOpenIcon,
  CalendarIcon,
  CheckCircle2Icon,
  CircleDotIcon,
  CircleIcon,
  FolderPlusIcon,
  GraduationCapIcon,
  InboxIcon,
  LayersIcon,
  PlusIcon,
  Trash2Icon,
  UploadIcon,
} from "lucide-react";
import { useRef, useState } from "react";

import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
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
import {
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "~/components/ui/empty";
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
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { useEnvironments } from "~/state/environments";
import { libraryEnvironment } from "~/state/library";
import { studyEnvironment, useStudyTree } from "~/state/study";
import { useAtomCommand } from "~/state/use-atom-command";

import { useWagentWindowContext } from "../WagentWindowContext";

function nextStudyStatus(status: StudyItemStatus): {
  readonly status: StudyItemStatus;
  readonly progressPct: number;
} {
  if (status === "todo") return { status: "reading", progressPct: 45 };
  if (status === "reading") return { status: "done", progressPct: 100 };
  return { status: "todo", progressPct: 0 };
}

function EntryKindBadge({ kind }: { readonly kind: LibraryEntrySummary["kind"] }) {
  return (
    <Badge variant="outline" size="sm">
      {kind === "pdf" ? (
        <T>PDF</T>
      ) : kind === "epub" ? (
        <T>Book</T>
      ) : kind === "wechat" ? (
        <T>WeChat</T>
      ) : kind === "web" ? (
        <T>Article</T>
      ) : (
        <T>Note</T>
      )}
    </Badge>
  );
}

export function StudyPage() {
  const gt = useGT();
  const navigate = useNavigate();
  const { environmentId, searchQuery, openSendToT3 } = useWagentWindowContext();
  const { environments } = useEnvironments();

  const activeEnv = environments.find((e) => e.environmentId === environmentId) ?? null;
  const isConnected = activeEnv?.connection.phase === "connected";
  const supportsLibrary =
    activeEnv?.serverConfig?.environment.capabilities.researchLibrary === true;
  const canRead = useAtomValue(libraryEnvironment.composeDraft.permissionAtom(environmentId));
  const canWrite = useAtomValue(studyEnvironment.upsertSubject.permissionAtom(environmentId));
  const queryEnabled = environmentId !== null && Boolean(isConnected) && supportsLibrary && canRead;

  const treeQuery = useStudyTree(environmentId, queryEnabled);
  const tree = treeQuery.data;

  const upsertSubjectCmd = useAtomCommand(studyEnvironment.upsertSubject, { reportFailure: false });
  const upsertPlanCmd = useAtomCommand(studyEnvironment.upsertPlan, { reportFailure: false });
  const upsertModuleCmd = useAtomCommand(studyEnvironment.upsertModule, { reportFailure: false });
  const deleteNodeCmd = useAtomCommand(studyEnvironment.deleteNode, { reportFailure: false });
  const addItemCmd = useAtomCommand(studyEnvironment.addItem, { reportFailure: false });
  const updateItemCmd = useAtomCommand(studyEnvironment.updateItem, { reportFailure: false });
  const reorderItemsCmd = useAtomCommand(studyEnvironment.reorderItems, { reportFailure: false });
  const uploadPdfCmd = useAtomCommand(libraryEnvironment.uploadPdf, { reportFailure: false });
  const importFromWkbCmd = useAtomCommand(libraryEnvironment.importFromWkb, {
    reportFailure: false,
  });

  const [selectedSubjectId, setSelectedSubjectId] = useState<string | null>(null);
  const [showUnfiledOnly, setShowUnfiledOnly] = useState(false);

  // Dialog states
  const [subjectDialogOpen, setSubjectDialogOpen] = useState(false);
  const [newSubjectName, setNewSubjectName] = useState("");
  const [newSubjectIcon, setNewSubjectIcon] = useState("🧭");
  const [newSubjectGoal, setNewSubjectGoal] = useState("");

  const [planDialogMode, setPlanDialogMode] = useState<StudyPlanMode | null>(null);
  const [newPlanName, setNewPlanName] = useState("");
  const [newPlanTargetDate, setNewPlanTargetDate] = useState("");

  const [moduleDialogPlanId, setModuleDialogPlanId] = useState<string | null>(null);
  const [newModuleName, setNewModuleName] = useState("");
  const [newModuleGoal, setNewModuleGoal] = useState("");

  const [addMaterialModule, setAddMaterialModule] = useState<StudyModule | null>(null);
  const [materialTab, setMaterialTab] = useState<"url" | "file" | "note" | "wkb">("url");
  const [materialUrl, setMaterialUrl] = useState("");
  const [materialTitle, setMaterialTitle] = useState("");
  const [materialBody, setMaterialBody] = useState("");
  const [materialNote, setMaterialNote] = useState("");
  const [materialWkbSource, setMaterialWkbSource] = useState("");
  const [selectedUploadFile, setSelectedUploadFile] = useState<File | null>(null);
  const [submittingMaterial, setSubmittingMaterial] = useState(false);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const [fileIntoModuleIdByEntry, setFileIntoModuleIdByEntry] = useState<
    Readonly<Record<string, string>>
  >({});

  if (!environmentId || !isConnected) {
    return (
      <div className="flex h-full items-center justify-center p-8">
        <Empty>
          <EmptyHeader>
            <EmptyMedia variant="icon">
              <GraduationCapIcon />
            </EmptyMedia>
            <EmptyTitle>
              <T>No environment connected</T>
            </EmptyTitle>
            <EmptyDescription>
              <T>Connect an environment to manage subjects, study plans, and DeepRead materials.</T>
            </EmptyDescription>
          </EmptyHeader>
        </Empty>
      </div>
    );
  }

  if (!tree) {
    if (treeQuery.error) {
      return (
        <div className="flex h-full items-center justify-center p-8">
          <Empty>
            <EmptyHeader>
              <EmptyMedia variant="icon">
                <GraduationCapIcon />
              </EmptyMedia>
              <EmptyTitle>{gt("Something went wrong.")}</EmptyTitle>
              <EmptyDescription>{treeQuery.error}</EmptyDescription>
            </EmptyHeader>
            <div className="mt-4">
              <Button size="sm" variant="outline" onClick={() => treeQuery.refresh()}>
                <T>Try again</T>
              </Button>
            </div>
          </Empty>
        </div>
      );
    }
    if (!supportsLibrary) {
      return (
        <div className="flex h-full items-center justify-center p-8">
          <Empty>
            <EmptyHeader>
              <EmptyMedia variant="icon">
                <GraduationCapIcon />
              </EmptyMedia>
              <EmptyTitle>
                <T>No environment connected</T>
              </EmptyTitle>
              <EmptyDescription>
                <T>
                  Connect an environment to manage subjects, study plans, and DeepRead materials.
                </T>
              </EmptyDescription>
            </EmptyHeader>
          </Empty>
        </div>
      );
    }
    return (
      <div className="flex h-full items-center justify-center">
        <Spinner />
      </div>
    );
  }

  const subjects = tree.subjects;
  const activeSubject = subjects.find((s) => s.id === selectedSubjectId) ?? subjects[0] ?? null;

  const q = searchQuery.trim().toLowerCase();
  const subjectPlans = tree.plans.filter((p) => p.subjectId === activeSubject?.id);
  const studyPlans = subjectPlans.filter((p) => p.mode === "plan");
  const moduleLibraries = subjectPlans.filter((p) => p.mode === "library");

  const allSubjectModuleIds = new Set(
    tree.modules
      .filter((mod) => subjectPlans.some((p) => p.id === mod.planId))
      .map((mod) => mod.id),
  );
  const subjectItems = tree.items.filter((it) => allSubjectModuleIds.has(it.moduleId));
  const subjectDoneCount = subjectItems.filter((it) => it.status === "done").length;
  const subjectProgressPct =
    subjectItems.length > 0 ? Math.round((subjectDoneCount / subjectItems.length) * 100) : 0;

  const filteredUnfiled = tree.unfiledEntries.filter((entry) =>
    !q ? true : `${entry.title} ${entry.snippet} ${entry.tags.join(" ")}`.toLowerCase().includes(q),
  );

  const handleCreateSubject = async () => {
    const trimmed = newSubjectName.trim();
    if (!trimmed) return;
    const outcome = await upsertSubjectCmd({
      environmentId,
      input: {
        name: TrimmedNonEmptyString.make(trimmed),
        icon: newSubjectIcon.trim() || "📚",
        goal: newSubjectGoal.trim(),
      },
    });
    if (outcome._tag === "Success") {
      setSelectedSubjectId(outcome.value.id);
      setShowUnfiledOnly(false);
      setNewSubjectName("");
      setNewSubjectGoal("");
      setSubjectDialogOpen(false);
    } else {
      toastManager.add({
        type: "error",
        title: gt("Could not create subject"),
        description: errorDisplayMessage(squashAtomCommandFailure(outcome), m),
      });
    }
  };

  const handleCreatePlan = async () => {
    const trimmed = newPlanName.trim();
    if (!trimmed || !activeSubject || !planDialogMode) return;
    const outcome = await upsertPlanCmd({
      environmentId,
      input: {
        subjectId: TrimmedNonEmptyString.make(activeSubject.id),
        name: TrimmedNonEmptyString.make(trimmed),
        mode: planDialogMode,
        targetDate: newPlanTargetDate.trim() || null,
      },
    });
    if (outcome._tag === "Success") {
      setNewPlanName("");
      setNewPlanTargetDate("");
      setPlanDialogMode(null);
    } else {
      toastManager.add({
        type: "error",
        title: gt("Could not create study plan"),
        description: errorDisplayMessage(squashAtomCommandFailure(outcome), m),
      });
    }
  };

  const handleCreateModule = async () => {
    const trimmed = newModuleName.trim();
    if (!trimmed || !moduleDialogPlanId) return;
    const outcome = await upsertModuleCmd({
      environmentId,
      input: {
        planId: TrimmedNonEmptyString.make(moduleDialogPlanId),
        name: TrimmedNonEmptyString.make(trimmed),
        goal: newModuleGoal.trim(),
      },
    });
    if (outcome._tag === "Success") {
      setNewModuleName("");
      setNewModuleGoal("");
      setModuleDialogPlanId(null);
    } else {
      toastManager.add({
        type: "error",
        title: gt("Could not create knowledge module"),
        description: errorDisplayMessage(squashAtomCommandFailure(outcome), m),
      });
    }
  };

  const handleSubmitMaterial = async () => {
    if (!addMaterialModule) return;
    setSubmittingMaterial(true);
    try {
      const modId = TrimmedNonEmptyString.make(addMaterialModule.id);

      if (materialTab === "url") {
        const trimmedUrl = materialUrl.trim();
        if (!trimmedUrl) return;
        const outcome = await addItemCmd({
          environmentId,
          input: {
            moduleId: modId,
            url: TrimmedNonEmptyString.make(trimmedUrl),
            ...(materialTitle.trim()
              ? { title: TrimmedNonEmptyString.make(materialTitle.trim()) }
              : {}),
            ...(materialNote.trim() ? { note: materialNote.trim() } : {}),
            addedFrom: "manual",
          },
        });
        if (outcome._tag !== "Success") {
          toastManager.add({
            type: "error",
            title: gt("Failed to fetch article"),
            description: errorDisplayMessage(squashAtomCommandFailure(outcome), m),
          });
          return;
        }
      } else if (materialTab === "file") {
        if (!selectedUploadFile) return;
        const bytes = new Uint8Array(await selectedUploadFile.arrayBuffer());
        const uploaded = await uploadPdfCmd({
          environmentId,
          input: {
            fileName: selectedUploadFile.name,
            bytes,
            ...(materialTitle.trim() ? { title: materialTitle.trim() } : {}),
            ...(materialNote.trim() ? { note: materialNote.trim() } : {}),
          },
        });
        if (uploaded._tag !== "Success") {
          toastManager.add({
            type: "error",
            title: gt("Upload failed"),
            description: errorDisplayMessage(squashAtomCommandFailure(uploaded), m),
          });
          return;
        }
        const linked = await addItemCmd({
          environmentId,
          input: {
            moduleId: modId,
            entryId: TrimmedNonEmptyString.make(uploaded.value.id),
            addedFrom: "manual",
          },
        });
        if (linked._tag !== "Success") {
          toastManager.add({
            type: "error",
            title: gt("Failed to link uploaded file to module"),
            description: errorDisplayMessage(squashAtomCommandFailure(linked), m),
          });
          return;
        }
      } else if (materialTab === "note") {
        const trimmedTitle = materialTitle.trim();
        if (!trimmedTitle) return;
        const outcome = await addItemCmd({
          environmentId,
          input: {
            moduleId: modId,
            title: TrimmedNonEmptyString.make(trimmedTitle),
            body: materialBody,
            note: materialNote,
            addedFrom: "manual",
          },
        });
        if (outcome._tag !== "Success") {
          toastManager.add({
            type: "error",
            title: gt("Failed to save note"),
            description: errorDisplayMessage(squashAtomCommandFailure(outcome), m),
          });
          return;
        }
      } else {
        const src = materialWkbSource.trim();
        if (!src) return;
        const pulled = await importFromWkbCmd({
          environmentId,
          input: {
            source: TrimmedNonEmptyString.make(src),
            generatePdf: false,
          },
        });
        if (pulled._tag !== "Success") {
          toastManager.add({
            type: "error",
            title: gt("Failed to pull from VPS wkb"),
            description: errorDisplayMessage(squashAtomCommandFailure(pulled), m),
          });
          return;
        }
        await addItemCmd({
          environmentId,
          input: {
            moduleId: modId,
            entryId: TrimmedNonEmptyString.make(pulled.value.entry.id),
            addedFrom: "wkb",
          },
        });
      }

      libraryEnvironment.invalidate(appAtomRegistry, environmentId);
      setMaterialUrl("");
      setMaterialTitle("");
      setMaterialBody("");
      setMaterialNote("");
      setMaterialWkbSource("");
      setSelectedUploadFile(null);
      setAddMaterialModule(null);
      toastManager.add({
        type: "success",
        title: gt("Added material to knowledge module"),
      });
    } finally {
      setSubmittingMaterial(false);
    }
  };

  const handleCycleStatus = async (item: StudyItem) => {
    if (!canWrite) return;
    const next = nextStudyStatus(item.status);
    await updateItemCmd({
      environmentId,
      input: {
        id: TrimmedNonEmptyString.make(item.id),
        status: next.status,
        progressPct: next.progressPct,
      },
    });
  };

  const handleMoveItem = async (
    moduleItems: ReadonlyArray<StudyItem>,
    index: number,
    delta: -1 | 1,
  ) => {
    const targetIdx = index + delta;
    if (targetIdx < 0 || targetIdx >= moduleItems.length) return;
    const copy = [...moduleItems];
    const [picked] = copy.splice(index, 1);
    if (!picked) return;
    copy.splice(targetIdx, 0, picked);
    const modId = picked.moduleId;
    await reorderItemsCmd({
      environmentId,
      input: {
        moduleId: TrimmedNonEmptyString.make(modId),
        orderedItemIds: copy.map((it) => TrimmedNonEmptyString.make(it.id)),
      },
    });
  };

  const openDeepRead = (entryId: string, moduleId?: string) => {
    void navigate({
      to: "/wagent-window/read/$entryId",
      params: { entryId },
      search: moduleId ? { moduleId } : {},
    });
  };

  const renderPlanSection = (
    sectionTitle: React.ReactNode,
    plansList: typeof subjectPlans,
    mode: StudyPlanMode,
  ) => (
    <section className="space-y-3">
      <div className="flex items-center justify-between">
        <div className="flex items-center gap-2">
          {mode === "plan" ? (
            <CalendarIcon className="size-4 text-primary" />
          ) : (
            <LayersIcon className="size-4 text-primary" />
          )}
          <h2 className="text-sm font-semibold">{sectionTitle}</h2>
          <Badge variant="secondary" size="sm">
            {plansList.length}
          </Badge>
        </div>
        {canWrite && activeSubject ? (
          <Button
            size="xs"
            variant="outline"
            onClick={() => {
              setPlanDialogMode(mode);
              setNewPlanName("");
              setNewPlanTargetDate("");
            }}
          >
            <PlusIcon className="size-3" />
            {mode === "plan" ? <T>New Study Plan</T> : <T>New Module Library</T>}
          </Button>
        ) : null}
      </div>

      {plansList.length === 0 ? (
        <div className="rounded-xl border border-dashed border-border/70 bg-muted/15 p-5 text-center text-xs text-muted-foreground">
          {mode === "plan" ? (
            <T>
              No structured study plans yet. Create a plan to sequence papers, articles, and books
              towards a target milestone.
            </T>
          ) : (
            <T>
              No evergreen module libraries yet. Create one to accumulate domain references over
              time.
            </T>
          )}
        </div>
      ) : (
        <div className="space-y-4">
          {plansList.map((plan) => {
            const planModules = tree.modules.filter((mod) => mod.planId === plan.id);
            return (
              <div
                key={plan.id}
                className="space-y-3 rounded-xl border border-border/75 bg-card p-4 shadow-2xs"
              >
                <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border/60 pb-3">
                  <div className="flex flex-wrap items-center gap-2">
                    <h3 className="text-sm font-semibold text-foreground">{plan.name}</h3>
                    <Badge variant={plan.mode === "plan" ? "default" : "secondary"} size="sm">
                      {plan.mode === "plan" ? <T>Study Plan</T> : <T>Knowledge Library</T>}
                    </Badge>
                    {plan.targetDate ? (
                      <Badge variant="outline" size="sm">
                        <T>
                          Target: <Var>{plan.targetDate}</Var>
                        </T>
                      </Badge>
                    ) : null}
                  </div>
                  {canWrite ? (
                    <div className="flex items-center gap-1.5">
                      <Button
                        size="xs"
                        variant="outline"
                        onClick={() => {
                          setModuleDialogPlanId(plan.id);
                          setNewModuleName("");
                          setNewModuleGoal("");
                        }}
                      >
                        <FolderPlusIcon className="size-3" />
                        <T>Add Module</T>
                      </Button>
                      <Button
                        size="icon-xs"
                        variant="ghost"
                        aria-label={gt("Delete plan")}
                        onClick={() => {
                          void deleteNodeCmd({
                            environmentId,
                            input: {
                              kind: "plan",
                              id: TrimmedNonEmptyString.make(plan.id),
                            },
                          });
                        }}
                      >
                        <Trash2Icon className="size-3.5 text-muted-foreground" />
                      </Button>
                    </div>
                  ) : null}
                </div>

                {planModules.length === 0 ? (
                  <p className="py-2 text-xs text-muted-foreground">
                    <T>Add your first knowledge module to start organizing readings.</T>
                  </p>
                ) : (
                  <div className="grid gap-3">
                    {planModules.map((mod) => {
                      const rawModuleItems = tree.items.filter((it) => it.moduleId === mod.id);
                      const moduleItems = rawModuleItems.filter((it) =>
                        !q
                          ? true
                          : `${it.entry?.title ?? ""} ${mod.name} ${mod.goal}`
                              .toLowerCase()
                              .includes(q),
                      );
                      const doneInMod = rawModuleItems.filter((it) => it.status === "done").length;

                      return (
                        <div
                          key={mod.id}
                          className="rounded-lg border border-border/65 bg-background/55 p-3.5"
                        >
                          <div className="flex flex-wrap items-start justify-between gap-2">
                            <div className="space-y-0.5">
                              <div className="flex items-center gap-2">
                                <span className="text-xs font-semibold text-foreground">
                                  {mod.name}
                                </span>
                                <Badge variant="outline" size="sm">
                                  {`${doneInMod}/${rawModuleItems.length}`}
                                </Badge>
                              </div>
                              {mod.goal ? (
                                <p className="text-2xs text-muted-foreground">{mod.goal}</p>
                              ) : null}
                            </div>

                            {canWrite ? (
                              <div className="flex items-center gap-1">
                                <Button
                                  size="xs"
                                  variant="secondary"
                                  onClick={() => {
                                    setAddMaterialModule(mod);
                                    setMaterialTab("url");
                                  }}
                                >
                                  <PlusIcon className="size-3" />
                                  <T>Add Material</T>
                                </Button>
                                <Button
                                  size="icon-xs"
                                  variant="ghost"
                                  aria-label={gt("Delete module")}
                                  onClick={() => {
                                    void deleteNodeCmd({
                                      environmentId,
                                      input: {
                                        kind: "module",
                                        id: TrimmedNonEmptyString.make(mod.id),
                                      },
                                    });
                                  }}
                                >
                                  <Trash2Icon className="size-3 text-muted-foreground" />
                                </Button>
                              </div>
                            ) : null}
                          </div>

                          {moduleItems.length > 0 ? (
                            <div className="mt-3 divide-y divide-border/55 rounded-md border border-border/60 bg-card/70">
                              {moduleItems.map((item, idx) => {
                                const entrySummary = item.entry;
                                return (
                                  <div
                                    key={item.id}
                                    className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 text-xs"
                                  >
                                    <div className="flex min-w-0 flex-1 items-center gap-2">
                                      <button
                                        type="button"
                                        onClick={() => void handleCycleStatus(item)}
                                        className="inline-flex shrink-0 items-center gap-1 rounded-full border border-border/70 px-2 py-0.5 text-2xs transition hover:bg-accent"
                                      >
                                        {item.status === "done" ? (
                                          <>
                                            <CheckCircle2Icon className="size-3 text-success" />
                                            <T>Done</T>
                                          </>
                                        ) : item.status === "reading" ? (
                                          <>
                                            <CircleDotIcon className="size-3 text-info" />
                                            <T>Reading</T>
                                          </>
                                        ) : (
                                          <>
                                            <CircleIcon className="size-3 text-muted-foreground" />
                                            <T>To Read</T>
                                          </>
                                        )}
                                      </button>

                                      {entrySummary ? (
                                        <EntryKindBadge kind={entrySummary.kind} />
                                      ) : null}

                                      <button
                                        type="button"
                                        onClick={() => openDeepRead(item.entryId, mod.id)}
                                        className="truncate text-left font-medium text-foreground hover:text-primary hover:underline"
                                      >
                                        {entrySummary?.title ?? item.entryId}
                                      </button>
                                    </div>

                                    <div className="flex shrink-0 items-center gap-1">
                                      {canWrite && rawModuleItems.length > 1 ? (
                                        <>
                                          <Button
                                            size="icon-xs"
                                            variant="ghost"
                                            disabled={idx === 0}
                                            aria-label={gt("Move up")}
                                            onClick={() =>
                                              void handleMoveItem(rawModuleItems, idx, -1)
                                            }
                                          >
                                            <ArrowUpIcon className="size-3" />
                                          </Button>
                                          <Button
                                            size="icon-xs"
                                            variant="ghost"
                                            disabled={idx === rawModuleItems.length - 1}
                                            aria-label={gt("Move down")}
                                            onClick={() =>
                                              void handleMoveItem(rawModuleItems, idx, 1)
                                            }
                                          >
                                            <ArrowDownIcon className="size-3" />
                                          </Button>
                                        </>
                                      ) : null}

                                      <Button
                                        size="xs"
                                        variant="secondary"
                                        onClick={() => openDeepRead(item.entryId, mod.id)}
                                      >
                                        <BookOpenIcon className="size-3" />
                                        <T>DeepRead</T>
                                      </Button>

                                      {entrySummary ? (
                                        <Button
                                          size="xs"
                                          variant="ghost"
                                          onClick={() =>
                                            openSendToT3({
                                              kind: "entry",
                                              entry: entrySummary,
                                              moduleGoal: mod.goal || null,
                                            })
                                          }
                                        >
                                          <ArrowUpRightIcon className="size-3" />
                                          <T>T3 Code</T>
                                        </Button>
                                      ) : null}

                                      {canWrite ? (
                                        <Button
                                          size="icon-xs"
                                          variant="ghost"
                                          aria-label={gt("Remove from module")}
                                          onClick={() => {
                                            void deleteNodeCmd({
                                              environmentId,
                                              input: {
                                                kind: "item",
                                                id: TrimmedNonEmptyString.make(item.id),
                                              },
                                            });
                                          }}
                                        >
                                          <Trash2Icon className="size-3 text-muted-foreground" />
                                        </Button>
                                      ) : null}
                                    </div>
                                  </div>
                                );
                              })}
                            </div>
                          ) : (
                            <p className="mt-2 text-2xs text-muted-foreground">
                              <T>
                                Empty module: click Add Material to attach papers, web articles, or
                                EPUB books.
                              </T>
                            </p>
                          )}
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </section>
  );

  return (
    <div className="flex h-full min-h-0 overflow-hidden" data-testid="wagent-study-page">
      {/* Left Subject Rail */}
      <aside className="flex w-56 shrink-0 flex-col border-r border-border/75 bg-card/45">
        <div className="flex items-center justify-between border-b border-border/65 px-3.5 py-2.5">
          <span className="text-xs font-semibold text-muted-foreground">
            <T>Subjects</T>
          </span>
          {canWrite ? (
            <Button size="icon-xs" variant="ghost" onClick={() => setSubjectDialogOpen(true)}>
              <PlusIcon className="size-3.5" />
            </Button>
          ) : null}
        </div>

        <ScrollArea className="min-h-0 flex-1">
          <div className="space-y-1 p-2">
            {subjects.map((subj) => {
              const selected = !showUnfiledOnly && activeSubject?.id === subj.id;
              return (
                <button
                  key={subj.id}
                  type="button"
                  onClick={() => {
                    setSelectedSubjectId(subj.id);
                    setShowUnfiledOnly(false);
                  }}
                  className={cn(
                    "flex w-full items-center justify-between gap-2 rounded-lg px-2.5 py-2 text-left text-xs transition",
                    selected
                      ? "bg-primary/12 font-medium text-foreground"
                      : "text-muted-foreground hover:bg-accent/50 hover:text-foreground",
                  )}
                >
                  <span className="flex min-w-0 items-center gap-2">
                    <span>{subj.icon || "📚"}</span>
                    <span className="truncate">{subj.name}</span>
                  </span>
                </button>
              );
            })}

            <div className="pt-2">
              <button
                type="button"
                onClick={() => setShowUnfiledOnly(true)}
                className={cn(
                  "flex w-full items-center justify-between gap-2 rounded-lg px-2.5 py-2 text-left text-xs transition",
                  showUnfiledOnly
                    ? "bg-primary/12 font-medium text-foreground"
                    : "text-muted-foreground hover:bg-accent/50 hover:text-foreground",
                )}
              >
                <span className="flex items-center gap-2">
                  <InboxIcon className="size-3.5" />
                  <T>Unfiled Shelf</T>
                </span>
                <Badge variant="secondary" size="sm">
                  {tree.unfiledEntries.length}
                </Badge>
              </button>
            </div>
          </div>
        </ScrollArea>

        {canWrite ? (
          <div className="border-t border-border/65 p-2.5">
            <Button
              size="xs"
              variant="outline"
              className="w-full"
              onClick={() => setSubjectDialogOpen(true)}
            >
              <PlusIcon className="size-3.5" />
              <T>New Subject</T>
            </Button>
          </div>
        ) : null}
      </aside>

      {/* Main Study Content */}
      <ScrollArea className="min-h-0 flex-1">
        <div className="mx-auto max-w-4xl space-y-6 p-5 sm:p-6">
          {showUnfiledOnly || !activeSubject ? (
            <section className="space-y-4">
              <div className="flex items-center justify-between">
                <div>
                  <h1 className="text-lg font-semibold">
                    <T>Unfiled Library Materials</T>
                  </h1>
                  <p className="text-xs text-muted-foreground">
                    <T>
                      Every paper, web article, or book opens in Unified DeepRead. File items into a
                      Subject’s Study Plan or Module Library anytime.
                    </T>
                  </p>
                </div>
                {subjects.length === 0 && canWrite ? (
                  <Button size="sm" onClick={() => setSubjectDialogOpen(true)}>
                    <PlusIcon className="size-3.5" />
                    <T>Create First Subject</T>
                  </Button>
                ) : null}
              </div>

              {filteredUnfiled.length === 0 ? (
                <Empty>
                  <EmptyHeader>
                    <EmptyMedia variant="icon">
                      <BookMarkedIcon />
                    </EmptyMedia>
                    <EmptyTitle>
                      <T>All materials are organized</T>
                    </EmptyTitle>
                    <EmptyDescription>
                      <T>Create a Subject on the left to build Study Plans and Module Libraries.</T>
                    </EmptyDescription>
                  </EmptyHeader>
                </Empty>
              ) : (
                <div className="divide-y divide-border/60 rounded-xl border border-border/75 bg-card">
                  {filteredUnfiled.map((entry) => {
                    const chosenModId =
                      fileIntoModuleIdByEntry[entry.id] ?? tree.modules[0]?.id ?? "";
                    return (
                      <div
                        key={entry.id}
                        className="flex flex-wrap items-center justify-between gap-3 p-3.5 text-xs"
                      >
                        <div className="min-w-0 flex-1 space-y-1">
                          <div className="flex items-center gap-2">
                            <EntryKindBadge kind={entry.kind} />
                            <button
                              type="button"
                              onClick={() => openDeepRead(entry.id)}
                              className="truncate font-medium text-foreground hover:text-primary hover:underline"
                            >
                              {entry.title}
                            </button>
                          </div>
                          {entry.snippet ? (
                            <p className="line-clamp-1 text-2xs text-muted-foreground">
                              {entry.snippet}
                            </p>
                          ) : null}
                        </div>

                        <div className="flex flex-wrap items-center gap-1.5">
                          {canWrite && tree.modules.length > 0 ? (
                            <>
                              <Select
                                value={chosenModId}
                                onValueChange={(v) => {
                                  if (v) {
                                    setFileIntoModuleIdByEntry((prev) => ({
                                      ...prev,
                                      [entry.id]: v,
                                    }));
                                  }
                                }}
                              >
                                <SelectTrigger size="compact" className="w-40">
                                  <SelectValue placeholder={gt("Select module")} />
                                </SelectTrigger>
                                <SelectPopup>
                                  {tree.modules.map((mod) => (
                                    <SelectItem key={mod.id} value={mod.id}>
                                      {mod.name}
                                    </SelectItem>
                                  ))}
                                </SelectPopup>
                              </Select>
                              <Button
                                size="xs"
                                variant="outline"
                                disabled={!chosenModId}
                                onClick={() => {
                                  if (!chosenModId) return;
                                  void addItemCmd({
                                    environmentId,
                                    input: {
                                      moduleId: TrimmedNonEmptyString.make(chosenModId),
                                      entryId: TrimmedNonEmptyString.make(entry.id),
                                      addedFrom: "manual",
                                    },
                                  });
                                }}
                              >
                                <T>File</T>
                              </Button>
                            </>
                          ) : null}

                          <Button
                            size="xs"
                            variant="secondary"
                            onClick={() => openDeepRead(entry.id)}
                          >
                            <BookOpenIcon className="size-3" />
                            <T>DeepRead</T>
                          </Button>
                          <Button
                            size="xs"
                            variant="ghost"
                            onClick={() =>
                              openSendToT3({
                                kind: "entry",
                                entry,
                              })
                            }
                          >
                            <ArrowUpRightIcon className="size-3" />
                            <T>Send to T3</T>
                          </Button>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </section>
          ) : (
            <>
              {/* Active Subject Header */}
              <header className="space-y-3 rounded-xl border border-border/75 bg-card p-4 shadow-2xs">
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div className="space-y-1">
                    <div className="flex items-center gap-2">
                      <span className="text-xl">{activeSubject.icon || "📚"}</span>
                      <h1 className="text-lg font-semibold">{activeSubject.name}</h1>
                    </div>
                    {activeSubject.goal ? (
                      <p className="text-xs text-muted-foreground">{activeSubject.goal}</p>
                    ) : null}
                  </div>
                  {canWrite ? (
                    <Button
                      size="icon-xs"
                      variant="ghost"
                      aria-label={gt("Delete subject")}
                      onClick={() => {
                        void deleteNodeCmd({
                          environmentId,
                          input: {
                            kind: "subject",
                            id: TrimmedNonEmptyString.make(activeSubject.id),
                          },
                        });
                      }}
                    >
                      <Trash2Icon className="size-3.5 text-muted-foreground" />
                    </Button>
                  ) : null}
                </div>

                <div className="space-y-1">
                  <div className="flex items-center justify-between text-2xs text-muted-foreground">
                    <span>
                      <T>Subject Reading Progress</T>
                    </span>
                    <span>
                      {`${subjectDoneCount} / ${subjectItems.length} (${subjectProgressPct}%)`}
                    </span>
                  </div>
                  <div className="h-1.5 w-full overflow-hidden rounded-full bg-muted">
                    <div
                      className="h-full rounded-full bg-primary transition-all"
                      style={{ width: `${subjectProgressPct}%` }}
                    />
                  </div>
                </div>
              </header>

              {renderPlanSection(<T>Study Plans</T>, studyPlans, "plan")}
              {renderPlanSection(<T>Knowledge Module Libraries</T>, moduleLibraries, "library")}
            </>
          )}
        </div>
      </ScrollArea>

      {/* Create Subject Dialog */}
      <Dialog open={subjectDialogOpen} onOpenChange={setSubjectDialogOpen}>
        <DialogPopup className="max-w-md">
          <DialogHeader>
            <DialogTitle>
              <T>New Study Subject</T>
            </DialogTitle>
            <DialogDescription>
              <T>
                Subjects sit at the top level and contain both ordered Study Plans and evergreen
                Knowledge Module Libraries.
              </T>
            </DialogDescription>
          </DialogHeader>
          <DialogPanel>
            <div className="space-y-3">
              <div className="grid grid-cols-[72px_1fr] gap-2">
                <div className="space-y-1">
                  <Label>
                    <T>Icon</T>
                  </Label>
                  <Input
                    value={newSubjectIcon}
                    onChange={(e) => setNewSubjectIcon(e.target.value)}
                    maxLength={8}
                  />
                </div>
                <div className="space-y-1">
                  <Label>
                    <T>Subject Name</T>
                  </Label>
                  <Input
                    value={newSubjectName}
                    onChange={(e) => setNewSubjectName(e.target.value)}
                    placeholder={gt("e.g., Agent Systems & Browser Use")}
                  />
                </div>
              </div>
              <div className="space-y-1">
                <Label>
                  <T>Learning Goal (optional)</T>
                </Label>
                <Textarea
                  rows={2}
                  value={newSubjectGoal}
                  onChange={(e) => setNewSubjectGoal(e.target.value)}
                  placeholder={gt("Core questions or skills you want to master in this subject...")}
                />
              </div>
            </div>
          </DialogPanel>
          <DialogFooter>
            <DialogClose render={<Button variant="outline" size="sm" />}>
              <T>Cancel</T>
            </DialogClose>
            <Button
              size="sm"
              disabled={!newSubjectName.trim()}
              onClick={() => void handleCreateSubject()}
            >
              <T>Create Subject</T>
            </Button>
          </DialogFooter>
        </DialogPopup>
      </Dialog>

      {/* Create Plan / Module Library Dialog */}
      <Dialog
        open={planDialogMode !== null}
        onOpenChange={(open) => {
          if (!open) setPlanDialogMode(null);
        }}
      >
        <DialogPopup className="max-w-md">
          <DialogHeader>
            <DialogTitle>
              {planDialogMode === "plan" ? (
                <T>New Study Plan</T>
              ) : (
                <T>New Knowledge Module Library</T>
              )}
            </DialogTitle>
            <DialogDescription>
              {planDialogMode === "plan" ? (
                <T>Sequence modules with an optional target completion date.</T>
              ) : (
                <T>Build a reusable topic library under this subject.</T>
              )}
            </DialogDescription>
          </DialogHeader>
          <DialogPanel>
            <div className="space-y-3">
              <div className="space-y-1">
                <Label>
                  <T>Name</T>
                </Label>
                <Input
                  value={newPlanName}
                  onChange={(e) => setNewPlanName(e.target.value)}
                  placeholder={
                    planDialogMode === "plan"
                      ? gt("e.g., 4-Week Multimodal Agent Sprint")
                      : gt("e.g., Core Evaluation & Memory Papers")
                  }
                />
              </div>
              {planDialogMode === "plan" ? (
                <div className="space-y-1">
                  <Label>
                    <T>Target Date (optional)</T>
                  </Label>
                  <Input
                    type="date"
                    value={newPlanTargetDate}
                    onChange={(e) => setNewPlanTargetDate(e.target.value)}
                  />
                </div>
              ) : null}
            </div>
          </DialogPanel>
          <DialogFooter>
            <DialogClose render={<Button variant="outline" size="sm" />}>
              <T>Cancel</T>
            </DialogClose>
            <Button
              size="sm"
              disabled={!newPlanName.trim()}
              onClick={() => void handleCreatePlan()}
            >
              <T>Create</T>
            </Button>
          </DialogFooter>
        </DialogPopup>
      </Dialog>

      {/* Create Module Dialog */}
      <Dialog
        open={moduleDialogPlanId !== null}
        onOpenChange={(open) => {
          if (!open) setModuleDialogPlanId(null);
        }}
      >
        <DialogPopup className="max-w-md">
          <DialogHeader>
            <DialogTitle>
              <T>New Knowledge Module</T>
            </DialogTitle>
            <DialogDescription>
              <T>Group related papers, web articles, books, and notes around a specific topic.</T>
            </DialogDescription>
          </DialogHeader>
          <DialogPanel>
            <div className="space-y-3">
              <div className="space-y-1">
                <Label>
                  <T>Module Name</T>
                </Label>
                <Input
                  value={newModuleName}
                  onChange={(e) => setNewModuleName(e.target.value)}
                  placeholder={gt("e.g., Week 1 · GUI Grounding & Replay")}
                />
              </div>
              <div className="space-y-1">
                <Label>
                  <T>Module Reading Goal (shown inside DeepRead)</T>
                </Label>
                <Textarea
                  rows={2}
                  value={newModuleGoal}
                  onChange={(e) => setNewModuleGoal(e.target.value)}
                  placeholder={gt("What to compare or extract across materials in this module...")}
                />
              </div>
            </div>
          </DialogPanel>
          <DialogFooter>
            <DialogClose render={<Button variant="outline" size="sm" />}>
              <T>Cancel</T>
            </DialogClose>
            <Button
              size="sm"
              disabled={!newModuleName.trim()}
              onClick={() => void handleCreateModule()}
            >
              <T>Create Module</T>
            </Button>
          </DialogFooter>
        </DialogPopup>
      </Dialog>

      {/* Add Material to Module Dialog */}
      <Dialog
        open={addMaterialModule !== null}
        onOpenChange={(open) => {
          if (!open) setAddMaterialModule(null);
        }}
      >
        <DialogPopup className="max-w-lg">
          <DialogHeader>
            <DialogTitle>
              <T>
                Add Material to <Var>{addMaterialModule?.name ?? ""}</Var>
              </T>
            </DialogTitle>
            <DialogDescription>
              <T>
                All PDFs, web long-form articles, and EPUB books open directly in Unified DeepRead.
              </T>
            </DialogDescription>
          </DialogHeader>
          <DialogPanel>
            <div className="space-y-4">
              <div className="grid grid-cols-4 gap-1 rounded-lg border border-border/70 bg-muted/40 p-1 text-xs">
                {(["url", "file", "note", "wkb"] as const).map((tab) => (
                  <button
                    key={tab}
                    type="button"
                    onClick={() => setMaterialTab(tab)}
                    className={cn(
                      "rounded-md py-1.5 font-medium transition",
                      materialTab === tab
                        ? "bg-background text-foreground shadow-2xs"
                        : "text-muted-foreground hover:text-foreground",
                    )}
                  >
                    {tab === "url" ? (
                      <T>Web URL</T>
                    ) : tab === "file" ? (
                      <T>PDF / EPUB</T>
                    ) : tab === "note" ? (
                      <T>Note</T>
                    ) : (
                      <T>VPS wkb</T>
                    )}
                  </button>
                ))}
              </div>

              {materialTab === "url" ? (
                <div className="space-y-2.5">
                  <div className="space-y-1">
                    <Label>
                      <T>Article or Paper URL</T>
                    </Label>
                    <Input
                      value={materialUrl}
                      onChange={(e) => setMaterialUrl(e.target.value)}
                      placeholder={gt("https://arxiv.org/abs/... or blog post URL")}
                    />
                  </div>
                  <div className="space-y-1">
                    <Label>
                      <T>Custom Title (optional)</T>
                    </Label>
                    <Input
                      value={materialTitle}
                      onChange={(e) => setMaterialTitle(e.target.value)}
                    />
                  </div>
                </div>
              ) : materialTab === "file" ? (
                <div className="space-y-2.5">
                  <input
                    ref={fileInputRef}
                    type="file"
                    accept=".pdf,.epub,application/pdf,application/epub+zip"
                    className="hidden"
                    onChange={(e) => {
                      const picked = e.target.files?.[0] ?? null;
                      setSelectedUploadFile(picked);
                    }}
                  />
                  <button
                    type="button"
                    onClick={() => fileInputRef.current?.click()}
                    className="flex w-full flex-col items-center justify-center gap-1.5 rounded-xl border border-dashed border-border/80 bg-muted/20 py-6 text-xs text-muted-foreground transition hover:border-primary/50 hover:text-foreground"
                  >
                    <UploadIcon className="size-5 text-primary" />
                    {selectedUploadFile ? (
                      <span className="font-medium text-foreground">{selectedUploadFile.name}</span>
                    ) : (
                      <T>Click to choose a .pdf paper or .epub book (up to 20 MiB)</T>
                    )}
                  </button>
                  <div className="space-y-1">
                    <Label>
                      <T>Custom Title (optional)</T>
                    </Label>
                    <Input
                      value={materialTitle}
                      onChange={(e) => setMaterialTitle(e.target.value)}
                    />
                  </div>
                </div>
              ) : materialTab === "note" ? (
                <div className="space-y-2.5">
                  <div className="space-y-1">
                    <Label>
                      <T>Title</T>
                    </Label>
                    <Input
                      value={materialTitle}
                      onChange={(e) => setMaterialTitle(e.target.value)}
                      placeholder={gt("Reading synthesis or pasted long-form text")}
                    />
                  </div>
                  <div className="space-y-1">
                    <Label>
                      <T>Markdown / Long-form Content</T>
                    </Label>
                    <Textarea
                      rows={5}
                      value={materialBody}
                      onChange={(e) => setMaterialBody(e.target.value)}
                    />
                  </div>
                </div>
              ) : (
                <div className="space-y-2">
                  <Label>
                    <T>VPS wkb Path or Source URL</T>
                  </Label>
                  <Input
                    value={materialWkbSource}
                    onChange={(e) => setMaterialWkbSource(e.target.value)}
                    placeholder={gt("brain/topic.md or https://...")}
                  />
                </div>
              )}
            </div>
          </DialogPanel>
          <DialogFooter>
            <DialogClose render={<Button variant="outline" size="sm" />}>
              <T>Cancel</T>
            </DialogClose>
            <Button
              size="sm"
              disabled={
                submittingMaterial ||
                (materialTab === "url" && !materialUrl.trim()) ||
                (materialTab === "file" && !selectedUploadFile) ||
                (materialTab === "note" && !materialTitle.trim()) ||
                (materialTab === "wkb" && !materialWkbSource.trim())
              }
              onClick={() => void handleSubmitMaterial()}
            >
              {submittingMaterial ? <Spinner /> : null}
              <T>Add to Module</T>
            </Button>
          </DialogFooter>
        </DialogPopup>
      </Dialog>
    </div>
  );
}
