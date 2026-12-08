import { useAtomValue } from "@effect/atom-react";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { type IntelCategory, type IntelItem, TrimmedNonEmptyString } from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { T, useGT, Var } from "gt-react";
import {
  AlertTriangleIcon,
  ArrowUpRightIcon,
  BookOpenIcon,
  BotIcon,
  ChevronDownIcon,
  CloudUploadIcon,
  ExternalLinkIcon,
  EyeOffIcon,
  FolderPlusIcon,
  NewspaperIcon,
  RefreshCwIcon,
  SlidersHorizontalIcon,
} from "lucide-react";
import { useEffect, useState } from "react";

import { Alert, AlertDescription, AlertTitle } from "~/components/ui/alert";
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
import { m } from "~/i18n/messages";
import { cn } from "~/lib/utils";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { useEnvironments } from "~/state/environments";
import { intelEnvironment, useIntelBootstrap } from "~/state/intel";
import { libraryEnvironment } from "~/state/library";
import { studyEnvironment, useStudyTree } from "~/state/study";
import { useAtomCommand } from "~/state/use-atom-command";

import { useWagentWindowContext } from "../WagentWindowContext";
import { IntelDirector } from "./IntelDirector";

const CATEGORY_TABS: ReadonlyArray<{
  readonly key: "all" | IntelCategory;
  readonly label: "all" | IntelCategory;
}> = [
  { key: "all", label: "all" },
  { key: "x", label: "x" },
  { key: "paper", label: "paper" },
  { key: "hf", label: "hf" },
  { key: "blog", label: "blog" },
];

export function IntelPage() {
  const gt = useGT();
  const navigate = useNavigate();
  const { environmentId, searchQuery, openSendToT3 } = useWagentWindowContext();
  const { environments } = useEnvironments();

  const activeEnv = environments.find((e) => e.environmentId === environmentId) ?? null;
  const isConnected = activeEnv?.connection.phase === "connected";
  const supportsLibrary =
    activeEnv?.serverConfig?.environment.capabilities.researchLibrary === true;
  const canRead = useAtomValue(libraryEnvironment.composeDraft.permissionAtom(environmentId));
  const canWrite = useAtomValue(intelEnvironment.refresh.permissionAtom(environmentId));
  const queryEnabled = environmentId !== null && Boolean(isConnected) && supportsLibrary && canRead;

  const [selectedCategory, setSelectedCategory] = useState<"all" | IntelCategory>("all");
  const [directorOpen, setDirectorOpen] = useState(false);
  const [directorSection, setDirectorSection] = useState<"chat" | "rules" | "portals">("chat");
  const [selectedModelKey, setSelectedModelKey] = useState<string>("");
  const [refreshing, setRefreshing] = useState(false);
  const [busyItemId, setBusyItemId] = useState<string | null>(null);
  const [showFilteredNoise, setShowFilteredNoise] = useState(false);

  // Save to study module dialog
  const [saveItemTarget, setSaveItemTarget] = useState<IntelItem | null>(null);
  const [targetModuleId, setTargetModuleId] = useState<string>("");
  const [savingToModule, setSavingToModule] = useState(false);

  const bootQuery = useIntelBootstrap(
    environmentId,
    selectedCategory === "all" ? {} : { category: selectedCategory },
    queryEnabled,
  );
  const studyTreeQuery = useStudyTree(environmentId, queryEnabled);

  const refreshCmd = useAtomCommand(intelEnvironment.refresh, { reportFailure: false });
  const updateItemStateCmd = useAtomCommand(intelEnvironment.updateItemState, {
    reportFailure: false,
  });
  const openInDeepReadCmd = useAtomCommand(intelEnvironment.openInDeepRead, {
    reportFailure: false,
  });
  const upsertSubjectCmd = useAtomCommand(studyEnvironment.upsertSubject, { reportFailure: false });
  const upsertPlanCmd = useAtomCommand(studyEnvironment.upsertPlan, { reportFailure: false });
  const upsertModuleCmd = useAtomCommand(studyEnvironment.upsertModule, { reportFailure: false });
  const addStudyItemCmd = useAtomCommand(studyEnvironment.addItem, { reportFailure: false });
  const submitToWkbCmd = useAtomCommand(libraryEnvironment.submitToWkb, { reportFailure: false });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- window keydown listener for the Briefing Director shortcut
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key === ".") {
        event.preventDefault();
        setDirectorOpen((prev) => !prev);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  if (!environmentId || !isConnected) {
    return (
      <div className="flex h-full items-center justify-center p-8">
        <Empty>
          <EmptyHeader>
            <EmptyMedia variant="icon">
              <NewspaperIcon />
            </EmptyMedia>
            <EmptyTitle>
              <T>No environment connected</T>
            </EmptyTitle>
            <EmptyDescription>
              <T>
                Connect your T3 Code environment to collect and curate timely intelligence via
                AgentHarness.
              </T>
            </EmptyDescription>
          </EmptyHeader>
        </Empty>
      </div>
    );
  }

  const data = bootQuery.data;
  if (!data) {
    if (bootQuery.error) {
      return (
        <div className="flex h-full items-center justify-center p-8">
          <Empty>
            <EmptyHeader>
              <EmptyMedia variant="icon">
                <AlertTriangleIcon />
              </EmptyMedia>
              <EmptyTitle>{gt("Something went wrong.")}</EmptyTitle>
              <EmptyDescription>{bootQuery.error}</EmptyDescription>
            </EmptyHeader>
            <div className="mt-4">
              <Button size="sm" variant="outline" onClick={() => bootQuery.refresh()}>
                <RefreshCwIcon className="size-3.5" />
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
                <NewspaperIcon />
              </EmptyMedia>
              <EmptyTitle>
                <T>No environment connected</T>
              </EmptyTitle>
              <EmptyDescription>
                <T>
                  Connect your T3 Code environment to collect and curate timely intelligence via
                  AgentHarness.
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

  const models = data.models;
  const defaultModelKey =
    data.profile.preferredInstanceId && data.profile.preferredModel
      ? `${data.profile.preferredInstanceId}::${data.profile.preferredModel}`
      : models[0]
        ? `${models[0].instanceId}::${models[0].model}`
        : "";
  const effectiveModelKey = selectedModelKey || defaultModelKey;
  const [parsedInstanceId, parsedModel] = effectiveModelKey.includes("::")
    ? (effectiveModelKey.split("::") as [string, string])
    : [undefined, undefined];

  const q = searchQuery.trim().toLowerCase();
  const matchingItems = data.items.filter((item) =>
    !q
      ? true
      : `${item.title} ${item.portalName} ${item.digestBullets.join(" ")} ${item.whyItMatters}`
          .toLowerCase()
          .includes(q),
  );
  const curatedItems = matchingItems.filter((item) => !item.filteredOut);
  const filteredNoiseItems = matchingItems.filter((item) => item.filteredOut);

  const needsAttentionPortals = data.portals.filter(
    (p) => p.enabled && (p.lastStatus === "needs_login" || p.lastStatus === "error"),
  );

  const handleRefreshNow = async () => {
    if (!canWrite || refreshing) return;
    setRefreshing(true);
    try {
      const outcome = await refreshCmd({
        environmentId,
        input: {
          ...(selectedCategory !== "all" ? { category: selectedCategory } : {}),
          ...(parsedInstanceId ? { instanceId: TrimmedNonEmptyString.make(parsedInstanceId) } : {}),
          ...(parsedModel ? { model: TrimmedNonEmptyString.make(parsedModel) } : {}),
        },
      });
      if (outcome._tag === "Success") {
        toastManager.add({
          type: "success",
          title: gt("Intelligence briefing updated"),
          description: gt("Curated {kept} items ({filtered} filtered out).", {
            kept: outcome.value.curatedCount,
            filtered: outcome.value.filteredCount,
          }),
        });
      } else {
        toastManager.add({
          type: "error",
          title: gt("Intelligence collection failed"),
          description: errorDisplayMessage(squashAtomCommandFailure(outcome), m),
        });
      }
    } finally {
      setRefreshing(false);
    }
  };

  const handleOpenInDeepRead = async (item: IntelItem) => {
    setBusyItemId(item.id);
    try {
      const outcome = await openInDeepReadCmd({
        environmentId,
        input: { id: TrimmedNonEmptyString.make(item.id) },
      });
      if (outcome._tag === "Success") {
        libraryEnvironment.invalidate(appAtomRegistry, environmentId);
        void navigate({
          to: "/wagent-window/read/$entryId",
          params: { entryId: outcome.value.entry.id },
        });
      } else {
        toastManager.add({
          type: "error",
          title: gt("Could not open in DeepRead"),
          description: errorDisplayMessage(squashAtomCommandFailure(outcome), m),
        });
      }
    } finally {
      setBusyItemId(null);
    }
  };

  const handleSendItemToVpsWkb = async (item: IntelItem) => {
    if (!canWrite) return;
    setBusyItemId(item.id);
    try {
      const materialized = await openInDeepReadCmd({
        environmentId,
        input: { id: TrimmedNonEmptyString.make(item.id) },
      });
      if (materialized._tag !== "Success") {
        toastManager.add({
          type: "error",
          title: gt("Failed to materialize item"),
          description: errorDisplayMessage(squashAtomCommandFailure(materialized), m),
        });
        return;
      }
      const submitted = await submitToWkbCmd({
        environmentId,
        input: {
          entryId: materialized.value.entry.id,
          note: item.whyItMatters,
        },
      });
      if (submitted._tag === "Success") {
        toastManager.add({
          type: "success",
          title: gt("Archived to VPS wkb via Wagent bridge"),
          description: submitted.value.summary,
        });
      } else {
        toastManager.add({
          type: "error",
          title: gt("VPS wkb submission failed"),
          description: errorDisplayMessage(squashAtomCommandFailure(submitted), m),
        });
      }
    } finally {
      setBusyItemId(null);
    }
  };

  const handleConfirmSaveToModule = async () => {
    if (!saveItemTarget || !canWrite) return;
    setSavingToModule(true);
    try {
      let resolvedModId = targetModuleId || studyTreeQuery.data?.modules[0]?.id || "";
      if (!resolvedModId) {
        const createdSubject = await upsertSubjectCmd({
          environmentId,
          input: { name: TrimmedNonEmptyString.make("AI & Engineering"), icon: "🧭" },
        });
        if (createdSubject._tag !== "Success") return;
        const createdPlan = await upsertPlanCmd({
          environmentId,
          input: {
            subjectId: TrimmedNonEmptyString.make(createdSubject.value.id),
            name: TrimmedNonEmptyString.make("Reading Inbox Library"),
            mode: "library",
          },
        });
        if (createdPlan._tag !== "Success") return;
        const createdMod = await upsertModuleCmd({
          environmentId,
          input: {
            planId: TrimmedNonEmptyString.make(createdPlan.value.id),
            name: TrimmedNonEmptyString.make("Saved from Timely Intel"),
          },
        });
        if (createdMod._tag !== "Success") return;
        resolvedModId = createdMod.value.id;
      }

      const materialized = await openInDeepReadCmd({
        environmentId,
        input: { id: TrimmedNonEmptyString.make(saveItemTarget.id) },
      });
      if (materialized._tag !== "Success") {
        toastManager.add({
          type: "error",
          title: gt("Could not save item"),
          description: errorDisplayMessage(squashAtomCommandFailure(materialized), m),
        });
        return;
      }

      await addStudyItemCmd({
        environmentId,
        input: {
          moduleId: TrimmedNonEmptyString.make(resolvedModId),
          entryId: TrimmedNonEmptyString.make(materialized.value.entry.id),
          addedFrom: "intel",
        },
      });
      await updateItemStateCmd({
        environmentId,
        input: {
          id: TrimmedNonEmptyString.make(saveItemTarget.id),
          savedEntryId: TrimmedNonEmptyString.make(materialized.value.entry.id),
          savedToModuleId: TrimmedNonEmptyString.make(resolvedModId),
        },
      });
      toastManager.add({
        type: "success",
        title: gt("Saved into Study Module"),
      });
      setSaveItemTarget(null);
    } finally {
      setSavingToModule(false);
    }
  };

  return (
    <div className="flex h-full min-h-0 flex-col overflow-hidden" data-testid="wagent-intel-page">
      {/* Subbar: Categories, Active Focus Pills, T3 Model Picker, Collect Now, Director Toggle */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border/70 bg-card/40 px-4 py-2">
        <div className="flex flex-wrap items-center gap-1.5">
          {CATEGORY_TABS.map((tab) => (
            <button
              key={tab.key}
              type="button"
              onClick={() => setSelectedCategory(tab.key)}
              className={cn(
                "rounded-full border px-2.5 py-1 text-xs font-medium transition",
                selectedCategory === tab.key
                  ? "border-primary/50 bg-primary/12 text-foreground"
                  : "border-border/60 bg-background/50 text-muted-foreground hover:text-foreground",
              )}
            >
              {tab.label === "all" ? (
                <T>All</T>
              ) : tab.label === "x" ? (
                <T>X / Twitter</T>
              ) : tab.label === "paper" ? (
                <T>Papers</T>
              ) : tab.label === "hf" ? (
                <T>HuggingFace</T>
              ) : (
                <T>Blogs</T>
              )}
            </button>
          ))}

          {data.profile.currentFocus.slice(0, 3).map((focus) => (
            <Badge key={focus.id} variant="secondary" size="sm" className="hidden lg:inline-flex">
              {`#${focus.label}`}
            </Badge>
          ))}
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {models.length > 0 ? (
            <Select
              value={effectiveModelKey}
              onValueChange={(v) => {
                if (v) setSelectedModelKey(v);
              }}
            >
              <SelectTrigger size="compact" className="w-48">
                <SelectValue placeholder={gt("T3 AgentHarness Model")} />
              </SelectTrigger>
              <SelectPopup>
                {models.map((mod) => {
                  const key = `${mod.instanceId}::${mod.model}`;
                  return (
                    <SelectItem key={key} value={key}>
                      {mod.label}
                    </SelectItem>
                  );
                })}
              </SelectPopup>
            </Select>
          ) : null}

          <Button
            size="xs"
            disabled={!canWrite || refreshing}
            data-testid="intel-refresh-btn"
            onClick={() => void handleRefreshNow()}
          >
            <RefreshCwIcon className={cn("size-3.5", refreshing && "animate-spin")} />
            {refreshing ? <T>Collecting...</T> : <T>Collect Now</T>}
          </Button>

          <Button
            size="xs"
            variant={directorOpen ? "secondary" : "outline"}
            data-testid="intel-director-toggle"
            onClick={() => {
              setDirectorSection("chat");
              setDirectorOpen((prev) => !prev);
            }}
          >
            <SlidersHorizontalIcon className="size-3.5 text-primary" />
            <T>Briefing Director</T>
            <Badge variant="outline" size="sm">
              {`r${data.profile.revision}`}
            </Badge>
          </Button>
        </div>
      </div>

      {/* Main Split Area: Feed Stream + Collapsible Briefing Director */}
      <div className="flex min-h-0 flex-1 overflow-hidden">
        <ScrollArea className="min-h-0 flex-1">
          <div className="mx-auto max-w-4xl space-y-4 p-4 sm:p-6">
            {/* Portal Auth / Attention Banner */}
            {needsAttentionPortals.length > 0 ? (
              <Alert variant="warning">
                <AlertTriangleIcon />
                <AlertTitle>
                  {needsAttentionPortals.some((p) => p.lastStatus === "needs_login") ? (
                    <T>
                      <Var>{needsAttentionPortals.length}</Var> portal(s) need authentication or
                      configuration
                    </T>
                  ) : (
                    `${needsAttentionPortals.length} 个资讯源本次拉取失败（网络/代理异常或源站不可达）`
                  )}
                </AlertTitle>
                <AlertDescription>
                  <div className="flex w-full flex-wrap items-center justify-between gap-2">
                    <span className="text-xs">
                      {needsAttentionPortals
                        .map((p) => `${p.name}: ${p.lastError ?? p.lastStatus}`)
                        .join(" · ")}
                    </span>
                    <Button
                      size="xs"
                      variant="outline"
                      onClick={() => {
                        setDirectorSection("portals");
                        setDirectorOpen(true);
                      }}
                    >
                      <T>Configure Portals</T>
                    </Button>
                  </div>
                </AlertDescription>
              </Alert>
            ) : null}

            {/* Latest Daily Briefing Card */}
            {data.latestBrief ? (
              <section
                data-testid="intel-brief-card"
                className="space-y-3 rounded-xl border border-primary/30 bg-gradient-to-br from-primary/8 via-card to-card p-4 shadow-2xs"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <Badge variant="default" size="sm">
                      <BotIcon className="size-3" />
                      <T>AgentHarness Briefing</T>
                    </Badge>
                    <Badge variant="outline" size="sm">
                      {`r${data.latestBrief.profileRevision}`}
                    </Badge>
                    <span className="font-mono text-2xs text-muted-foreground">
                      {data.latestBrief.modelId}
                    </span>
                  </div>
                  {data.latestBrief.filteredCount > 0 ? (
                    <Badge variant="secondary" size="sm">
                      <T>
                        Filtered <Var>{data.latestBrief.filteredCount}</Var> noise items
                      </T>
                    </Badge>
                  ) : null}
                </div>

                <h1 className="text-base font-semibold text-foreground">
                  {data.latestBrief.headline}
                </h1>

                {data.latestBrief.overviewBullets.length > 0 ? (
                  <ul className="space-y-1 text-xs text-foreground/90">
                    {data.latestBrief.overviewBullets.map((bullet) => (
                      <li key={bullet} className="flex items-start gap-2">
                        <span className="mt-1.5 size-1.5 shrink-0 rounded-full bg-primary" />
                        <span>{bullet}</span>
                      </li>
                    ))}
                  </ul>
                ) : null}
              </section>
            ) : null}

            {/* Curated Intelligence Cards */}
            {curatedItems.length === 0 ? (
              <Empty>
                <EmptyHeader>
                  <EmptyMedia variant="icon">
                    <NewspaperIcon />
                  </EmptyMedia>
                  <EmptyTitle>
                    <T>No intelligence items collected yet</T>
                  </EmptyTitle>
                  <EmptyDescription>
                    <T>
                      Click Collect Now to pull from your configured X, arXiv, HuggingFace, and blog
                      portals and distill them with T3’s AgentHarness, or open Briefing Director to
                      tailor your focus.
                    </T>
                  </EmptyDescription>
                </EmptyHeader>
                <div className="mt-4 flex items-center gap-2">
                  <Button
                    size="sm"
                    disabled={!canWrite || refreshing}
                    onClick={() => void handleRefreshNow()}
                  >
                    <RefreshCwIcon className={cn("size-3.5", refreshing && "animate-spin")} />
                    <T>Collect Now</T>
                  </Button>
                  <Button
                    size="sm"
                    variant="outline"
                    onClick={() => {
                      setDirectorSection("chat");
                      setDirectorOpen(true);
                    }}
                  >
                    <SlidersHorizontalIcon className="size-3.5" />
                    <T>Open Briefing Director</T>
                  </Button>
                </div>
              </Empty>
            ) : (
              <div className="space-y-3">
                {curatedItems.map((item) => {
                  const isBusy = busyItemId === item.id;
                  return (
                    <article
                      key={item.id}
                      data-testid={`intel-card-${item.id}`}
                      className={cn(
                        "space-y-3 rounded-xl border border-border/75 bg-card p-4 shadow-2xs transition hover:border-border",
                        item.openedAt ? "opacity-80" : "border-l-2 border-l-primary",
                      )}
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                        <div className="flex flex-wrap items-center gap-1.5">
                          {!item.openedAt ? (
                            <Badge variant="default" size="sm">
                              <T>Unread</T>
                            </Badge>
                          ) : null}
                          <Badge variant="secondary" size="sm">
                            {item.portalName}
                          </Badge>
                          <Badge variant="outline" size="sm">
                            {`${Math.round(item.relevanceScore * 100)}%`}
                          </Badge>
                          {item.author ? (
                            <span className="text-muted-foreground">{item.author}</span>
                          ) : null}
                          {item.matchedFocus.map((f) => (
                            <Badge key={f} variant="outline" size="sm">
                              {`#${f}`}
                            </Badge>
                          ))}
                        </div>

                        {item.url ? (
                          <a
                            href={item.url}
                            target="_blank"
                            rel="noreferrer"
                            onClick={() => {
                              if (canWrite && !item.openedAt) {
                                void updateItemStateCmd({
                                  environmentId,
                                  input: {
                                    id: TrimmedNonEmptyString.make(item.id),
                                    markOpened: true,
                                  },
                                });
                              }
                            }}
                            className="inline-flex items-center gap-1 text-2xs text-muted-foreground hover:text-foreground"
                          >
                            <ExternalLinkIcon className="size-3" />
                            <T>Original</T>
                          </a>
                        ) : null}
                      </div>

                      <h2 className="text-sm leading-snug font-semibold text-foreground sm:text-base">
                        {item.title}
                      </h2>

                      <ul className="space-y-1.5 text-xs leading-relaxed text-foreground/90">
                        {item.digestBullets.map((b) => (
                          <li key={b} className="flex items-start gap-2">
                            <span className="mt-1.5 size-1 shrink-0 rounded-full bg-muted-foreground" />
                            <span>{b}</span>
                          </li>
                        ))}
                      </ul>

                      {item.whyItMatters ? (
                        <div className="rounded-lg border border-primary/20 bg-primary/5 px-3 py-2 text-xs text-foreground/90">
                          <span className="font-semibold text-primary">
                            <T>Why it matters: </T>
                          </span>
                          {item.whyItMatters}
                        </div>
                      ) : null}

                      {/* Item Action Bar */}
                      <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border/60 pt-2.5">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <Button
                            size="xs"
                            variant="secondary"
                            disabled={isBusy}
                            onClick={() => void handleOpenInDeepRead(item)}
                          >
                            {isBusy ? <Spinner /> : <BookOpenIcon className="size-3" />}
                            <T>DeepRead</T>
                          </Button>

                          <Button
                            size="xs"
                            variant="outline"
                            disabled={!canWrite}
                            onClick={() => {
                              setSaveItemTarget(item);
                              setTargetModuleId(
                                item.savedToModuleId ?? studyTreeQuery.data?.modules[0]?.id ?? "",
                              );
                            }}
                          >
                            <FolderPlusIcon className="size-3" />
                            {item.savedToModuleId ? <T>Saved to Module</T> : <T>Save to Module</T>}
                          </Button>

                          <Button
                            size="xs"
                            variant="outline"
                            onClick={() => openSendToT3({ kind: "intel", item })}
                          >
                            <ArrowUpRightIcon className="size-3" />
                            <T>Send to T3 Code</T>
                          </Button>

                          <Button
                            size="xs"
                            variant="ghost"
                            disabled={!canWrite || isBusy}
                            onClick={() => void handleSendItemToVpsWkb(item)}
                          >
                            <CloudUploadIcon className="size-3" />
                            <T>Archive to VPS</T>
                          </Button>
                        </div>

                        {canWrite ? (
                          <Button
                            size="xs"
                            variant="ghost"
                            onClick={() => {
                              void updateItemStateCmd({
                                environmentId,
                                input: {
                                  id: TrimmedNonEmptyString.make(item.id),
                                  dismissed: true,
                                },
                              });
                            }}
                          >
                            <EyeOffIcon className="size-3 text-muted-foreground" />
                            <T>Dismiss</T>
                          </Button>
                        ) : null}
                      </div>
                    </article>
                  );
                })}
              </div>
            )}

            {/* Filtered Noise Disclosure */}
            {filteredNoiseItems.length > 0 ? (
              <div className="rounded-xl border border-border/60 bg-muted/20 p-3 text-xs">
                <button
                  type="button"
                  onClick={() => setShowFilteredNoise((prev) => !prev)}
                  className="flex w-full items-center justify-between text-muted-foreground hover:text-foreground"
                >
                  <span>
                    <T>
                      Filtered out <Var>{filteredNoiseItems.length}</Var> low-signal or excluded
                      item(s) by current rules
                    </T>
                  </span>
                  <ChevronDownIcon
                    className={cn("size-4 transition-transform", showFilteredNoise && "rotate-180")}
                  />
                </button>
                {showFilteredNoise ? (
                  <div className="mt-3 space-y-2 border-t border-border/60 pt-2.5">
                    {filteredNoiseItems.map((noise) => (
                      <div
                        key={noise.id}
                        className="flex flex-wrap items-center justify-between gap-2 text-2xs"
                      >
                        <span className="truncate font-medium text-muted-foreground">
                          {`[${noise.portalName}] ${noise.title}`}
                        </span>
                        <Badge variant="outline" size="sm">
                          {noise.filterReason ?? gt("Filtered")}
                        </Badge>
                      </div>
                    ))}
                  </div>
                ) : null}
              </div>
            ) : null}
          </div>
        </ScrollArea>

        {directorOpen ? (
          <IntelDirector
            key={directorSection}
            environmentId={environmentId}
            canWrite={canWrite}
            profile={data.profile}
            revisions={data.revisions}
            portals={data.portals}
            messages={data.directorMessages}
            selectedInstanceId={parsedInstanceId}
            selectedModel={parsedModel}
            initialSection={directorSection}
            onClose={() => setDirectorOpen(false)}
          />
        ) : null}
      </div>

      {/* Save Intel Item into Study Module Dialog */}
      <Dialog
        open={saveItemTarget !== null}
        onOpenChange={(open) => {
          if (!open) setSaveItemTarget(null);
        }}
      >
        <DialogPopup className="max-w-md">
          <DialogHeader>
            <DialogTitle>
              <T>Save into Knowledge Module</T>
            </DialogTitle>
            <DialogDescription>
              <span className="line-clamp-1">{saveItemTarget?.title}</span>
            </DialogDescription>
          </DialogHeader>
          <DialogPanel>
            <div className="space-y-3">
              {studyTreeQuery.data && studyTreeQuery.data.modules.length > 0 ? (
                <div className="space-y-1.5">
                  <span className="text-xs text-muted-foreground">
                    <T>Target Knowledge Module</T>
                  </span>
                  <Select
                    value={targetModuleId}
                    onValueChange={(v) => {
                      if (v) setTargetModuleId(v);
                    }}
                  >
                    <SelectTrigger size="compact" className="w-full">
                      <SelectValue placeholder={gt("Choose module")} />
                    </SelectTrigger>
                    <SelectPopup>
                      {studyTreeQuery.data.modules.map((mod) => (
                        <SelectItem key={mod.id} value={mod.id}>
                          {mod.name}
                        </SelectItem>
                      ))}
                    </SelectPopup>
                  </Select>
                </div>
              ) : (
                <p className="text-xs text-muted-foreground">
                  <T>
                    No study modules exist yet: saving will automatically create a starter Subject
                    and Reading Inbox module for you.
                  </T>
                </p>
              )}
            </div>
          </DialogPanel>
          <DialogFooter>
            <DialogClose render={<Button variant="outline" size="sm" />}>
              <T>Cancel</T>
            </DialogClose>
            <Button
              size="sm"
              disabled={savingToModule}
              onClick={() => void handleConfirmSaveToModule()}
            >
              {savingToModule ? <Spinner /> : null}
              <T>Save to Module</T>
            </Button>
          </DialogFooter>
        </DialogPopup>
      </Dialog>
    </div>
  );
}
