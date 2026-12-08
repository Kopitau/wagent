import { useAtomValue } from "@effect/atom-react";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type {
  EnvironmentId,
  LibraryEntry,
  LibraryImaSearchHit,
  LibraryReadingParagraphContract,
  ProjectId,
} from "@t3tools/contracts";
import {
  detectContinuationCandidates,
  findNextKeyParagraph,
  type PaperParagraphBlock,
  type RailLayoutMode,
  type ReadingDepthMode,
  type ReadingViewMode,
  type WkbAnnotationKind,
} from "@t3tools/research-library/reader";
import { useNavigate } from "@tanstack/react-router";
import { msg, T, useGT, Var } from "gt-react";
import { ArrowUpRightIcon, KeyboardIcon, RotateCcwIcon, XIcon } from "lucide-react";
import {
  useEffect,
  useEffectEvent,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
} from "react";

import { Button } from "~/components/ui/button";
import { toastManager } from "~/components/ui/toast";
import { useNewThreadHandler } from "~/hooks/useHandleNewThread";
import { m } from "~/i18n/messages";
import { useProjects } from "~/state/entities";
import {
  libraryEnvironment,
  useLibraryImaStatus,
  useLibraryList,
  useLibraryReadingModels,
  useLibraryReadingState,
  useLibraryWkbStatus,
} from "~/state/library";
import { useAtomCommand } from "~/state/use-atom-command";

import { DeepReadBookStage } from "./DeepReadBookStage";
import { DeepReadFlowStage } from "./DeepReadFlowStage";
import { DeepReadMarginRail } from "./DeepReadMarginRail";
import { DeepReadPanels, type DeepReadPanelTab } from "./DeepReadPanels";
import { DeepReadPdfStage } from "./DeepReadPdfStage";
import {
  DeepReadMediaLightbox,
  DeepReadRichText,
  extractEpubAssetBlobUrls,
  extractFirstMediaFromText,
  extractInlineReferences,
  type DeepReadMediaPayload,
} from "./DeepReadRichText";
import { DeepReadStructureBar } from "./DeepReadStructureBar";
import "./deepread.css";
import {
  buildDocumentPages,
  buildFallbackPageParagraphs,
  extractDocumentStructure,
  parseParagraphAnalysis,
  parsePreferences,
  shouldHighlightParagraph,
  shouldIgnoreReaderShortcut,
} from "./deepreadHelpers";

export interface DeepReadWorkbenchProps {
  readonly environmentId: EnvironmentId;
  readonly entry: LibraryEntry;
  readonly headerBanner?: ReactNode | undefined;
  readonly onNavigateEntry?: ((targetEntryId: string) => void) | undefined;
  readonly onRequestSendToT3?:
    | ((payload: {
        readonly question?: string | undefined;
        readonly readingState?: ReturnType<typeof useLibraryReadingState>["data"] | undefined;
        readonly selectedExcerpt?: string | undefined;
      }) => void)
    | undefined;
}

function parseSavedLocationOffset(locationJson: string | null | undefined): number | undefined {
  if (!locationJson) return undefined;
  try {
    const parsed = JSON.parse(locationJson) as { offset?: unknown };
    return typeof parsed.offset === "number" && Number.isFinite(parsed.offset)
      ? parsed.offset
      : undefined;
  } catch {
    return undefined;
  }
}

function commandFailureText(cause: unknown, fallback: string): string {
  if (cause instanceof Error) {
    return errorDisplayMessage(cause, m) ?? (cause.message || fallback);
  }
  return fallback;
}

export function DeepReadWorkbench({
  environmentId,
  entry,
  headerBanner,
  onNavigateEntry,
  onRequestSendToT3,
}: DeepReadWorkbenchProps) {
  const gt = useGT();
  const navigate = useNavigate();
  const handleNewThread = useNewThreadHandler();
  const allProjects = useProjects();
  const envProjects = allProjects.filter((project) => project.environmentId === environmentId);

  const canWrite = useAtomValue(
    libraryEnvironment.upsertReadingParagraph.permissionAtom(environmentId),
  );
  const canManageIma = useAtomValue(
    libraryEnvironment.updateImaConfig.permissionAtom(environmentId),
  );

  const readingStateQuery = useLibraryReadingState(environmentId, entry.id, true);
  const readingModelsQuery = useLibraryReadingModels(environmentId, true);
  const wkbStatusQuery = useLibraryWkbStatus(environmentId, true);
  const imaStatusQuery = useLibraryImaStatus(environmentId, true);
  const libraryListQuery = useLibraryList(environmentId, { limit: 100, offset: 0 }, true);

  const loadPdfBytesCommand = useAtomCommand(libraryEnvironment.loadPdfBytes, {
    reportFailure: false,
  });
  const setPositionCommand = useAtomCommand(libraryEnvironment.setReadingPosition, {
    reportFailure: false,
  });
  const upsertParagraphCommand = useAtomCommand(libraryEnvironment.upsertReadingParagraph, {
    reportFailure: false,
  });
  const deleteQuestionCommand = useAtomCommand(libraryEnvironment.deleteReadingQuestion, {
    reportFailure: false,
  });
  const setPreferenceCommand = useAtomCommand(libraryEnvironment.setReadingPreference, {
    reportFailure: false,
  });
  const runAiCommand = useAtomCommand(libraryEnvironment.runReadingAiAction, {
    reportFailure: false,
  });
  const importGuideCommand = useAtomCommand(libraryEnvironment.importGuide, {
    reportFailure: false,
  });
  const syncWkbCommand = useAtomCommand(libraryEnvironment.syncWkbAnnotations, {
    reportFailure: false,
  });
  const submitWkbCommand = useAtomCommand(libraryEnvironment.submitToWkb, {
    reportFailure: false,
  });
  const updateImaCommand = useAtomCommand(libraryEnvironment.updateImaConfig, {
    reportFailure: false,
  });
  const imaSearchCommand = useAtomCommand(libraryEnvironment.imaSearch, {
    reportFailure: false,
  });
  const composeDraftCommand = useAtomCommand(libraryEnvironment.composeDraft, {
    reportFailure: false,
  });

  const readingState = readingStateQuery.data ?? null;
  const serverPrefs = parsePreferences(readingState?.preferences ?? {});

  // Local immediate overrides so sliders, toggles, and page turns respond instantly.
  const [currentPage, setCurrentPage] = useState<number>(1);
  const [positionInitializedFor, setPositionInitializedFor] = useState<string | null>(null);
  const [totalPagesOverride, setTotalPagesOverride] = useState<number | null>(null);
  const [stageHeightPx, setStageHeightPx] = useState<number>(920);
  const [zoomPct, setZoomPct] = useState<number>(100);
  const [panelOpen, setPanelOpen] = useState<boolean>(() =>
    typeof window !== "undefined" ? window.innerWidth >= 1380 : false,
  );
  const [activeTab, setActiveTab] = useState<DeepReadPanelTab>("guide");
  const [activeKey, setActiveKey] = useState<string | null>(null);
  const [expandedKeys, setExpandedKeys] = useState<ReadonlySet<string>>(new Set());
  const [hiddenKeys, setHiddenKeys] = useState<ReadonlySet<string>>(new Set());
  const [prefOverrides, setPrefOverrides] = useState<Readonly<Record<string, string>>>({});
  const [pdfParagraphsByPage, setPdfParagraphsByPage] = useState<
    Readonly<Record<number, ReadonlyArray<PaperParagraphBlock>>>
  >({});

  // AI & Q&A state with real AbortController cancellation
  const aiAbortRef = useRef<AbortController | null>(null);
  const [aiBusyLabel, setAiBusyLabel] = useState<string | null>(null);
  const [busyAnchor, setBusyAnchor] = useState<string | null>(null);
  const [selectedModelKey, setSelectedModelKey] = useState<string>("");
  const [askDraft, setAskDraft] = useState<string>("");
  const [askTargetBlock, setAskTargetBlock] = useState<PaperParagraphBlock | null>(null);
  const [wkbBusy, setWkbBusy] = useState(false);
  const [selectedProjectId, setSelectedProjectId] = useState<ProjectId | null>(null);
  const [sendingToThread, setSendingToThread] = useState(false);
  const [splitSentenceKeys, setSplitSentenceKeys] = useState<ReadonlySet<string>>(new Set());
  const [epubAssetState, setEpubAssetState] = useState<{
    readonly entryId: string;
    readonly urls: ReadonlyMap<string, string>;
  } | null>(null);
  const [mediaModal, setMediaModal] = useState<DeepReadMediaPayload | null>(null);
  const [refPopover, setRefPopover] = useState<{
    readonly label: string;
    readonly snippet: string;
    readonly targetPage?: number | undefined;
    readonly targetKey?: string | undefined;
  } | null>(null);
  const [jumpBackStack, setJumpBackStack] = useState<
    ReadonlyArray<{ readonly page: number; readonly key: string | null }>
  >([]);
  const [showShortcuts, setShowShortcuts] = useState(false);

  // Sync persisted physical page once when entry readingState first arrives
  if (readingState && positionInitializedFor !== entry.id) {
    setPositionInitializedFor(entry.id);
    if (readingState.physicalPage >= 1) {
      setCurrentPage(readingState.physicalPage);
    }
  }

  const rawEffectivePrefs = parsePreferences({
    ...readingState?.preferences,
    ...prefOverrides,
  });
  const hasExplicitViewPref =
    Boolean(prefOverrides.readingViewMode) || Boolean(readingState?.preferences?.readingViewMode);
  const hasPretranslatedParagraphs = (readingState?.paragraphs ?? []).some((p) =>
    Boolean(parseParagraphAnalysis(p.analysisJson)?.translation?.trim()),
  );
  const effectivePrefs =
    !hasExplicitViewPref && hasPretranslatedParagraphs
      ? { ...rawEffectivePrefs, readingViewMode: "parallel" as const }
      : rawEffectivePrefs;

  const docPages = buildDocumentPages(entry, readingState?.pages ?? []);
  const totalPages = Math.max(1, totalPagesOverride ?? 0, entry.pageCount, docPages.length);

  // Assemble all document paragraphs (PDF.js geometry when available, deterministic fallback otherwise)
  const allParagraphs: PaperParagraphBlock[] = [];
  for (const page of docPages) {
    const resolved = pdfParagraphsByPage[page.physicalPage];
    if (resolved && resolved.length > 0) {
      allParagraphs.push(...resolved);
    } else {
      allParagraphs.push(...buildFallbackPageParagraphs(page.physicalPage, page.text));
    }
  }
  const currentPageParagraphs =
    pdfParagraphsByPage[currentPage] ??
    allParagraphs.filter((block) => block.physicalPage === currentPage);

  const structure = extractDocumentStructure(docPages, allParagraphs);
  const continuations = detectContinuationCandidates(allParagraphs);

  const persistedParagraphs = readingState?.paragraphs ?? [];
  const persistedByAnchor = new Map<string, LibraryReadingParagraphContract>(
    persistedParagraphs.map((item) => [item.anchor, item]),
  );
  const persistedQuestions = readingState?.questions ?? [];
  const persistedInsights = readingState?.insights ?? [];

  const muddiestCount = persistedParagraphs.filter((p) => p.marked).length;

  const models = readingModelsQuery.data?.models ?? [];
  const effectiveModelKey =
    selectedModelKey || (models[0] ? `${models[0].instanceId}::${models[0].model}` : "");

  const hasPdf = entry.blobSha256 !== null;
  const libraryCandidates = (libraryListQuery.data?.items ?? [])
    .filter((item) => item.id !== entry.id)
    .map((item) => ({ id: item.id, title: item.title }));

  // Partition current-page cards into left vs right rails (`split` vs `right`)
  const visiblePageBlocks = currentPageParagraphs.filter((block) => !block.isHeading);
  const leftRailBlocks =
    effectivePrefs.layoutMode === "split"
      ? visiblePageBlocks.filter((block) => block.columnSide === "left")
      : [];
  const rightRailBlocks =
    effectivePrefs.layoutMode === "split"
      ? visiblePageBlocks.filter((block) => block.columnSide !== "left")
      : visiblePageBlocks;

  const persistPreference = (key: string, value: string) => {
    setPrefOverrides((prev) => ({ ...prev, [key]: value }));
    if (!canWrite) return;
    void setPreferenceCommand({
      environmentId,
      input: { scopeKey: key, valueJson: JSON.stringify(value) },
    });
  };

  const handleJumpToPage = (page: number, blockKey?: string) => {
    const clamped = Math.max(1, Math.min(totalPages, Math.floor(page)));
    setCurrentPage(clamped);
    if (blockKey) {
      setActiveKey(blockKey);
      setExpandedKeys((prev) => {
        const next = new Set(prev);
        next.add(blockKey);
        return next;
      });
    }
    if (clamped > effectivePrefs.furthestPage) {
      persistPreference("furthestPage", String(clamped));
    }
    if (canWrite) {
      void setPositionCommand({
        environmentId,
        input: { entryId: entry.id, physicalPage: clamped },
      });
    }
  };

  const handleNextKeyNavigation = (direction: "next" | "prev") => {
    const nextBlock = findNextKeyParagraph({
      paragraphs: allParagraphs,
      currentKey: activeKey,
      direction,
      depthMode: effectivePrefs.depthMode,
      keyPredicate: (block) => {
        const persisted = persistedByAnchor.get(block.anchor);
        const analysis = parseParagraphAnalysis(persisted?.analysisJson);
        return (
          Boolean(persisted?.marked) ||
          Boolean(persisted?.note?.trim()) ||
          shouldHighlightParagraph(effectivePrefs.highlightDensity, persisted, analysis) ||
          (analysis !== null && analysis.importance >= 4)
        );
      },
    });
    if (!nextBlock) return;
    handleJumpToPage(nextBlock.physicalPage, nextBlock.key);
  };

  const toggleSentenceSplit = (blockKey: string) => {
    setSplitSentenceKeys((prev) => {
      const next = new Set(prev);
      if (next.has(blockKey)) next.delete(blockKey);
      else next.add(blockKey);
      return next;
    });
  };

  const openReferenceLookup = (ref: {
    readonly label: string;
    readonly kind: "eq" | "fig" | "cite";
    readonly num: string;
  }) => {
    if (ref.kind === "cite") {
      const refNum = Number(ref.num.replace(/\D+/gu, ""));
      const foundRef = structure.references.find((r) => r.index === refNum);
      if (foundRef) {
        setRefPopover({
          label: gt("Reference [{index}]", { index: foundRef.index }),
          snippet: foundRef.rawText,
          targetPage: foundRef.physicalPage,
        });
        return;
      }
    }
    const escapedNum = ref.num.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
    const tagRe =
      ref.kind === "eq"
        ? new RegExp(`(?:\\\\tag\\{${escapedNum}\\}|\\(${escapedNum}\\))`, "iu")
        : new RegExp(`(?:图|表|Fig\\.?|Figure|Table)\\s*${escapedNum}\\b`, "iu");
    const targetBlock =
      allParagraphs.find((b) => b.key !== activeKey && tagRe.test(b.text)) ??
      allParagraphs.find((b) => b.key !== activeKey && b.text.includes(ref.num));
    if (targetBlock) {
      setRefPopover({
        label: gt("{label} · p.{page}", { label: ref.label, page: targetBlock.physicalPage }),
        snippet: targetBlock.text,
        targetPage: targetBlock.physicalPage,
        targetKey: targetBlock.key,
      });
    } else {
      setRefPopover({
        label: ref.label,
        snippet: gt("No matching definition block found in extracted text for {label}.", {
          label: ref.label,
        }),
      });
    }
  };

  const stepSemanticParagraph = (dir: -1 | 1) => {
    const candidates = currentPageParagraphs.filter((b) => !b.isHeading);
    if (candidates.length === 0) return;
    const curIdx = activeKey ? candidates.findIndex((b) => b.key === activeKey) : -1;
    const nextIdx = curIdx < 0 ? 0 : curIdx + dir;
    if (nextIdx < 0) {
      if (currentPage > 1) handleJumpToPage(currentPage - 1);
      return;
    }
    if (nextIdx >= candidates.length) {
      if (currentPage < totalPages) handleJumpToPage(currentPage + 1);
      return;
    }
    const next = candidates[nextIdx]!;
    setActiveKey(next.key);
  };

  // Cancel any in-flight AI action if the workbench unmounts
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Aborts in-flight AI reading RPC on unmount so no orphan requests persist.
  useEffect(() => {
    return () => {
      aiAbortRef.current?.abort();
    };
  }, []);

  const loadPdfBytes = async (
    signal: AbortSignal,
    options: { readonly reload: boolean },
  ): Promise<ArrayBuffer> => {
    const result = await loadPdfBytesCommand({
      environmentId,
      input: {
        entryId: entry.id,
        signal,
        reload: options.reload,
      },
    });
    if (result._tag === "Failure") {
      throw new Error(
        commandFailureText(squashAtomCommandFailure(result), m(msg("Unable to open PDF."))),
      );
    }
    return result.value;
  };

  const resolveSelectedModelParams = (): {
    readonly instanceId?: string | undefined;
    readonly model?: string | undefined;
  } => {
    if (!effectiveModelKey) return {};
    const sep = effectiveModelKey.indexOf("::");
    if (sep <= 0) return {};
    return {
      instanceId: effectiveModelKey.slice(0, sep),
      model: effectiveModelKey.slice(sep + 2),
    };
  };

  const executeReadingAi = async (input: {
    readonly label: string;
    readonly action:
      | "analyze_paragraph"
      | "translate_page"
      | "summary5"
      | "quiz5"
      | "guide"
      | "figure_explain"
      | "ask_question";
    readonly physicalPage?: number | undefined;
    readonly anchor?: string | undefined;
    readonly quote?: string | undefined;
    readonly paragraphs?:
      | ReadonlyArray<{ readonly anchor: string; readonly text: string }>
      | undefined;
    readonly figureLabel?: string | undefined;
    readonly question?: string | undefined;
  }) => {
    if (!canWrite) return;
    aiAbortRef.current?.abort();
    const controller = new AbortController();
    aiAbortRef.current = controller;
    setAiBusyLabel(input.label);
    if (input.anchor) setBusyAnchor(input.anchor);

    const modelParams = resolveSelectedModelParams();
    const result = await runAiCommand(
      {
        environmentId,
        input: {
          entryId: entry.id,
          action: input.action,
          ...(input.physicalPage !== undefined ? { physicalPage: input.physicalPage } : {}),
          ...(input.anchor ? { anchor: input.anchor } : {}),
          ...(input.quote ? { quote: input.quote } : {}),
          ...(input.paragraphs && input.paragraphs.length > 0
            ? { paragraphs: [...input.paragraphs] }
            : {}),
          ...(input.figureLabel ? { figureLabel: input.figureLabel } : {}),
          ...(input.question ? { question: input.question } : {}),
          ...(modelParams.instanceId ? { instanceId: modelParams.instanceId } : {}),
          ...(modelParams.model ? { model: modelParams.model } : {}),
        },
      },
      { signal: controller.signal },
    );

    if (aiAbortRef.current === controller) {
      aiAbortRef.current = null;
      setAiBusyLabel(null);
      setBusyAnchor(null);
    }

    if (controller.signal.aborted) {
      toastManager.add({
        type: "info",
        title: m(msg("AI reading cancelled")),
        description: m(msg("Cancelled before completion. Nothing was persisted.")),
      });
      return;
    }

    if (result._tag === "Failure") {
      toastManager.add({
        type: "error",
        title: m(msg("AI reading action failed")),
        description: commandFailureText(
          squashAtomCommandFailure(result),
          m(msg("Could not complete AI reading action.")),
        ),
      });
      return;
    }

    if (input.action === "ask_question") {
      setAskDraft("");
      setAskTargetBlock(null);
    }
  };

  const handleCancelAiAction = () => {
    aiAbortRef.current?.abort();
    aiAbortRef.current = null;
    setAiBusyLabel(null);
    setBusyAnchor(null);
  };

  const handleSaveParagraphPatch = async (input: {
    readonly block: PaperParagraphBlock;
    readonly note?: string | undefined;
    readonly marked?: boolean | undefined;
    readonly highlighted?: boolean | undefined;
    readonly wkbKind?: WkbAnnotationKind | undefined;
    readonly analysisJson?: string | undefined;
  }) => {
    if (!canWrite) return;
    const existing = persistedByAnchor.get(input.block.anchor);
    const result = await upsertParagraphCommand({
      environmentId,
      input: {
        entryId: entry.id,
        physicalPage: input.block.physicalPage,
        anchor: input.block.anchor,
        quote: input.block.text,
        ...(input.note !== undefined
          ? { note: input.note }
          : existing?.note !== undefined
            ? { note: existing.note }
            : {}),
        ...(input.marked !== undefined
          ? { marked: input.marked }
          : existing?.marked !== undefined
            ? { marked: existing.marked }
            : {}),
        ...(input.highlighted !== undefined
          ? { highlighted: input.highlighted }
          : existing?.highlighted !== undefined
            ? { highlighted: existing.highlighted }
            : {}),
        ...(input.wkbKind !== undefined
          ? { wkbKind: input.wkbKind }
          : existing?.wkbKind
            ? { wkbKind: existing.wkbKind as WkbAnnotationKind }
            : {}),
        ...(input.analysisJson !== undefined ? { analysisJson: input.analysisJson } : {}),
      },
    });
    if (result._tag === "Failure") {
      toastManager.add({
        type: "error",
        title: m(msg("Could not save reading annotation")),
        description: commandFailureText(
          squashAtomCommandFailure(result),
          m(msg("Failed to save paragraph note.")),
        ),
      });
    }
  };

  // Global keyboard shortcuts (Torto Focus Mode + DeepRead N / Shift+N, strictly guarded against IME & inputs)
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Registers Torto & DeepRead reader keyboard navigation and action shortcuts with IME and input guard.
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.isComposing || event.keyCode === 229) return;
      if (event.key === "Alt" && !event.metaKey && !event.ctrlKey && !event.shiftKey) {
        const target = event.target;
        if (
          target instanceof HTMLElement &&
          (target.tagName === "INPUT" ||
            target.tagName === "TEXTAREA" ||
            target.tagName === "SELECT" ||
            target.isContentEditable)
        ) {
          return;
        }
        const activeBlock =
          currentPageParagraphs.find((b) => b.key === activeKey) ?? currentPageParagraphs[0];
        if (activeBlock) {
          const refs = extractInlineReferences(activeBlock.text);
          if (refs[0]) {
            event.preventDefault();
            if (refPopover) setRefPopover(null);
            else openReferenceLookup(refs[0]);
          }
        }
        return;
      }

      if (shouldIgnoreReaderShortcut(event)) return;

      if (event.key === "n" || event.key === "N") {
        event.preventDefault();
        handleNextKeyNavigation(event.shiftKey ? "prev" : "next");
        return;
      }
      if (event.key === "ArrowDown" || event.key === "j") {
        event.preventDefault();
        stepSemanticParagraph(1);
        return;
      }
      if (event.key === "ArrowUp" || event.key === "k") {
        event.preventDefault();
        stepSemanticParagraph(-1);
        return;
      }

      const activeBlock =
        currentPageParagraphs.find((b) => b.key === activeKey) ??
        currentPageParagraphs.find((b) => !b.isHeading) ??
        null;
      if (!activeBlock) return;

      if (event.key === "1") {
        event.preventDefault();
        const persisted = persistedByAnchor.get(activeBlock.anchor);
        void handleSaveParagraphPatch({
          block: activeBlock,
          highlighted: !persisted?.highlighted,
        });
        return;
      }
      if (event.key === "2") {
        event.preventDefault();
        setActiveKey(activeBlock.key);
        setExpandedKeys((prev) => new Set(prev).add(activeBlock.key));
        setPanelOpen(true);
        setActiveTab("notes");
        return;
      }
      if (event.key === "?" || event.key === "m") {
        event.preventDefault();
        const persisted = persistedByAnchor.get(activeBlock.anchor);
        void handleSaveParagraphPatch({
          block: activeBlock,
          marked: !persisted?.marked,
        });
        return;
      }
      if (event.key === "3") {
        event.preventDefault();
        toggleSentenceSplit(activeBlock.key);
        return;
      }
      if (event.key === " ") {
        event.preventDefault();
        void executeReadingAi({
          label: gt("Analyzing paragraph {label}...", { label: activeBlock.label }),
          action: "analyze_paragraph",
          physicalPage: activeBlock.physicalPage,
          anchor: activeBlock.anchor,
          quote: activeBlock.text,
        });
        return;
      }
      if (event.key === "Tab" && !event.shiftKey) {
        event.preventDefault();
        setAskTargetBlock(activeBlock);
        setPanelOpen(true);
        setActiveTab("ask");
        window.setTimeout(() => {
          document
            .querySelector<HTMLTextAreaElement>('[data-testid="deepread-ask-input"]')
            ?.focus();
        }, 40);
        return;
      }
      if (event.key === "0") {
        const currentAssetUrls =
          epubAssetState?.entryId === entry.id ? epubAssetState.urls : undefined;
        const media = extractFirstMediaFromText(activeBlock.text, (src) =>
          src.startsWith("epub-asset://")
            ? (currentAssetUrls?.get(src.slice("epub-asset://".length)) ?? null)
            : src,
        );
        if (media) {
          event.preventDefault();
          setMediaModal(media);
        }
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  });

  const handleMergeContinuation = async (lead: PaperParagraphBlock, tail: PaperParagraphBlock) => {
    if (!canWrite) return;
    const leadPersisted = persistedByAnchor.get(lead.anchor);
    const tailPersisted = persistedByAnchor.get(tail.anchor);
    const mergedQuote = `${lead.text}\n${tail.text}`;
    const mergedNote = [leadPersisted?.note?.trim(), tailPersisted?.note?.trim()]
      .filter(Boolean)
      .join("\n");
    const result = await upsertParagraphCommand({
      environmentId,
      input: {
        entryId: entry.id,
        physicalPage: lead.physicalPage,
        anchor: lead.anchor,
        quote: mergedQuote,
        note: mergedNote,
      },
    });
    if (result._tag === "Success") {
      setHiddenKeys((prev) => {
        const next = new Set(prev);
        next.add(tail.key);
        return next;
      });
      toastManager.add({
        type: "success",
        title: m(msg("Merged continuation paragraph")),
      });
    }
  };

  const handleImportGuide = async (content: string): Promise<boolean> => {
    if (!canWrite) return false;
    const result = await importGuideCommand({
      environmentId,
      input: { entryId: entry.id, content },
    });
    if (result._tag === "Failure") {
      toastManager.add({
        type: "error",
        title: m(msg("Guide import failed")),
        description: commandFailureText(
          squashAtomCommandFailure(result),
          m(msg("Could not parse DeepRead Guide.")),
        ),
      });
      return false;
    }
    toastManager.add({
      type: "success",
      title: m(msg("DeepRead Guide imported")),
    });
    return true;
  };

  const handleSyncWkbAnnotations = async (slug?: string) => {
    if (!canWrite || wkbBusy) return;
    setWkbBusy(true);
    const result = await syncWkbCommand({
      environmentId,
      input: {
        entryId: entry.id,
        sourceId: slug || entry.id,
      },
    });
    setWkbBusy(false);
    if (result._tag === "Failure") {
      toastManager.add({
        type: "error",
        title: m(msg("wkb annotation sync failed")),
        description: commandFailureText(
          squashAtomCommandFailure(result),
          m(msg("Unable to sync annotations to wkb brain.")),
        ),
      });
      return;
    }
    if (result.value.queued === true) {
      toastManager.add({
        type: "info",
        title: gt("Queued wkb annotation sync"),
        description: result.value.summary,
      });
      return;
    }
    toastManager.add({
      type: "success",
      title: m(msg("Synced annotations to wkb brain")),
      description: gt("Synced {count} annotations ({mode}).", {
        count: result.value.syncedCount,
        mode: result.value.mode,
      }),
    });
  };

  const handleSubmitToWkb = async (note?: string) => {
    if (!canWrite || wkbBusy) return;
    setWkbBusy(true);
    const result = await submitWkbCommand({
      environmentId,
      input: {
        entryId: entry.id,
        ...(note ? { note } : {}),
      },
    });
    setWkbBusy(false);
    if (result._tag === "Failure") {
      toastManager.add({
        type: "error",
        title: m(msg("wkb submission failed")),
        description: commandFailureText(
          squashAtomCommandFailure(result),
          m(msg("Unable to submit entry to wkb brain.")),
        ),
      });
      return;
    }
    if (result.value.queued === true) {
      toastManager.add({
        type: "info",
        title: gt("Queued wkb submission"),
        description: result.value.summary,
      });
      return;
    }
    toastManager.add({
      type: "success",
      title: m(msg("Submitted to wkb brain")),
      description: result.value.summary || undefined,
    });
  };

  const handleUpdateImaConfig = async (input: {
    readonly enabled?: boolean | undefined;
    readonly baseUrl?: string | undefined;
    readonly knowledgeBaseId?: string | undefined;
    readonly apiKey?: string | null | undefined;
  }): Promise<boolean> => {
    const result = await updateImaCommand({
      environmentId,
      input,
    });
    if (result._tag === "Failure") {
      toastManager.add({
        type: "error",
        title: m(msg("Could not update ima settings")),
        description: commandFailureText(
          squashAtomCommandFailure(result),
          m(msg("Failed to save ima settings.")),
        ),
      });
      return false;
    }
    toastManager.add({
      type: "success",
      title: m(msg("ima settings saved")),
    });
    return true;
  };

  const handleSearchIma = async (query: string): Promise<ReadonlyArray<LibraryImaSearchHit>> => {
    const result = await imaSearchCommand({
      environmentId,
      input: { query, limit: 8 },
    });
    if (result._tag === "Failure") {
      toastManager.add({
        type: "error",
        title: m(msg("ima search failed")),
        description: commandFailureText(
          squashAtomCommandFailure(result),
          m(msg("Could not query ima knowledge base.")),
        ),
      });
      return [];
    }
    return result.value.hits;
  };

  const handleSendToT3Thread = async (question: string) => {
    if (onRequestSendToT3) {
      const activeBlock = allParagraphs.find((b) => b.key === activeKey);
      onRequestSendToT3({
        question,
        readingState: readingState ?? undefined,
        selectedExcerpt: activeBlock?.text,
      });
      return;
    }
    const targetProject =
      envProjects.find((p) => p.id === selectedProjectId) ?? envProjects[0] ?? null;
    if (!targetProject || sendingToThread) return;
    setSendingToThread(true);
    const draftRes = await composeDraftCommand({
      environmentId,
      input: {
        entryIds: [entry.id],
        question,
      },
    });
    setSendingToThread(false);
    if (draftRes._tag === "Failure") {
      toastManager.add({
        type: "error",
        title: m(msg("Could not compose T3 thread draft")),
        description: commandFailureText(
          squashAtomCommandFailure(draftRes),
          m(msg("Failed to build library draft context.")),
        ),
      });
      return;
    }
    await handleNewThread(
      { environmentId, projectId: targetProject.id },
      { prompt: draftRes.value.prompt },
    );
  };

  const handleDeleteQuestion = async (questionId: string) => {
    if (!canWrite) return;
    await deleteQuestionCommand({
      environmentId,
      input: { entryId: entry.id, questionId },
    });
  };

  const workbenchVars = {
    "--dr-card-font-size": `${effectivePrefs.cardFontSize}px`,
    "--dr-rail-width": `${effectivePrefs.railWidth}px`,
  } as CSSProperties;

  const chapters = readingState?.chapters ?? [];
  const isBookEntry = entry.kind === "epub" || chapters.length > 0;
  const isPdfEntry = entry.kind === "pdf" && !isBookEntry;
  // Margin annotation rails align to PDF page coordinates; reflowable web/book entries use the clean Torto stage + right drawer.
  const showRails = isPdfEntry && !effectivePrefs.railCollapsed && !effectivePrefs.focusMode;

  const untranslatedPageBlocks = currentPageParagraphs.filter((block) => {
    if (block.isHeading) return false;
    const text = block.text.trim();
    if (text.length < 16) return false;
    const persisted = persistedByAnchor.get(block.anchor);
    const analysis = parseParagraphAnalysis(persisted?.analysisJson);
    return !analysis?.translation?.trim();
  });

  const isCurrentPageMostlyEnglish = (() => {
    const sample = currentPageParagraphs
      .filter((b) => !b.isHeading)
      .slice(0, 8)
      .map((b) => b.text)
      .join(" ");
    const latin = (sample.match(/[A-Za-z]/gu) ?? []).length;
    const cjk = (sample.match(/[\u4e00-\u9fff]/gu) ?? []).length;
    return latin >= 60 && cjk < latin * 0.25;
  })();

  const autoTranslatedKeysRef = useRef<Set<string>>(new Set());
  const manualOriginalEntriesRef = useRef<Set<string>>(new Set());

  const handleTranslateCurrentPage = (targetMode?: ReadingViewMode) => {
    if (!canWrite || aiBusyLabel !== null) return;
    if (targetMode) {
      persistPreference("readingViewMode", targetMode);
    } else if (effectivePrefs.readingViewMode === "original") {
      persistPreference("readingViewMode", "parallel");
    }
    const pending = untranslatedPageBlocks.slice(0, 32);
    if (pending.length === 0) {
      toastManager.add({
        type: "info",
        title: m(msg("Current page is already translated")),
      });
      return;
    }
    void executeReadingAi({
      label: gt("Translating {count} paragraphs into Chinese...", { count: pending.length }),
      action: "translate_page",
      physicalPage: currentPage,
      paragraphs: pending.map((b) => ({ anchor: b.anchor, text: b.text })),
    });
  };

  const handleChangeReadingViewMode = (mode: ReadingViewMode) => {
    if (mode === "original") {
      manualOriginalEntriesRef.current.add(entry.id);
    } else {
      manualOriginalEntriesRef.current.delete(entry.id);
    }
    persistPreference("readingViewMode", mode);
    if (
      (mode === "translation" || mode === "parallel") &&
      canWrite &&
      aiBusyLabel === null &&
      untranslatedPageBlocks.length > 0
    ) {
      handleTranslateCurrentPage(mode);
    }
  };

  const triggerAutoTranslate = useEffectEvent((targetMode: ReadingViewMode) => {
    handleTranslateCurrentPage(targetMode);
  });

  // Automatically translate predominantly English articles into Chinese bilingual view on first open.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- auto-triggers one-time page translation when opening an untranslated English article so Chinese readers see translations immediately
  useEffect(() => {
    if (isPdfEntry || !canWrite || !readingState || aiBusyLabel !== null) return;
    if (manualOriginalEntriesRef.current.has(entry.id)) return;
    if (!isCurrentPageMostlyEnglish || untranslatedPageBlocks.length === 0) return;
    const key = `${entry.id}:${currentPage}`;
    if (autoTranslatedKeysRef.current.has(key)) return;
    autoTranslatedKeysRef.current.add(key);
    triggerAutoTranslate(
      effectivePrefs.readingViewMode === "translation" ? "translation" : "parallel",
    );
  }, [
    aiBusyLabel,
    canWrite,
    currentPage,
    effectivePrefs.readingViewMode,
    entry.id,
    isCurrentPageMostlyEnglish,
    isPdfEntry,
    readingState,
    untranslatedPageBlocks.length,
  ]);
  const savedFlowOffset = parseSavedLocationOffset(readingState?.locationJson);
  const activeEpubUrls =
    isBookEntry && hasPdf && epubAssetState?.entryId === entry.id ? epubAssetState.urls : undefined;
  const resolveEpubAssetUrl = (src: string): string | null =>
    src.startsWith("epub-asset://")
      ? (activeEpubUrls?.get(src.slice("epub-asset://".length)) ?? null)
      : src;

  // Unpack embedded EPUB figures into browser Object URLs when viewing an EPUB with an attached blob
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Asynchronously unpacks EPUB image blobs into revocable Object URLs for the current book entry.
  useEffect(() => {
    if (!isBookEntry || !hasPdf) return;
    const controller = new AbortController();
    let createdUrls: ReadonlyMap<string, string> = new Map();
    void loadPdfBytesCommand({
      environmentId,
      input: {
        entryId: entry.id,
        signal: controller.signal,
        reload: false,
      },
    }).then(async (res) => {
      if (controller.signal.aborted || res._tag === "Failure") return;
      const urls = await extractEpubAssetBlobUrls(res.value);
      if (controller.signal.aborted) {
        for (const u of urls.values()) URL.revokeObjectURL(u);
        return;
      }
      createdUrls = urls;
      setEpubAssetState({ entryId: entry.id, urls });
    });
    return () => {
      controller.abort();
      for (const u of createdUrls.values()) URL.revokeObjectURL(u);
    };
  }, [entry.id, environmentId, hasPdf, isBookEntry, loadPdfBytesCommand]);

  return (
    <div
      className="flex min-h-0 flex-1 flex-col overflow-hidden"
      data-deepread="workbench"
      data-testid="deepread-workbench"
      style={workbenchVars}
    >
      {headerBanner}
      <DeepReadStructureBar
        currentPage={currentPage}
        depthMode={effectivePrefs.depthMode}
        estimatedMinutes={structure.estimatedMinutes}
        figures={structure.figures}
        focusMode={effectivePrefs.focusMode}
        furthestPage={Math.max(effectivePrefs.furthestPage, currentPage)}
        isPdfEntry={isPdfEntry}
        layoutMode={effectivePrefs.layoutMode}
        muddiestCount={muddiestCount}
        panelOpen={panelOpen}
        railCollapsed={effectivePrefs.railCollapsed}
        readingViewMode={effectivePrefs.readingViewMode}
        sections={structure.sections}
        totalPages={totalPages}
        translatingPage={aiBusyLabel !== null}
        untranslatedCount={untranslatedPageBlocks.length}
        zoomPct={zoomPct}
        onCancelTranslate={handleCancelAiAction}
        onChangeDepthMode={(mode: ReadingDepthMode) => persistPreference("depthMode", mode)}
        onChangeLayoutMode={(mode: RailLayoutMode) => persistPreference("layoutMode", mode)}
        onChangeReadingViewMode={handleChangeReadingViewMode}
        onJumpToPage={handleJumpToPage}
        onNextKeyParagraph={() => handleNextKeyNavigation("next")}
        onOpenMuddiestList={() => {
          setPanelOpen(true);
          setActiveTab("notes");
        }}
        onStepZoom={(delta) => setZoomPct((prev) => Math.max(70, Math.min(180, prev + delta)))}
        onToggleFocusMode={() =>
          persistPreference("focusMode", effectivePrefs.focusMode ? "false" : "true")
        }
        onTogglePanel={() => setPanelOpen(!panelOpen)}
        onToggleRailCollapsed={() =>
          persistPreference("railCollapsed", effectivePrefs.railCollapsed ? "false" : "true")
        }
        onTranslatePage={canWrite ? () => handleTranslateCurrentPage() : undefined}
      />

      {/* Main dual-column workbench body */}
      <div className="flex min-h-0 flex-1 overflow-hidden">
        <div className="min-h-0 flex-1 overflow-auto px-4 py-5 sm:px-6 scrollbar-gutter-both">
          <div
            className={
              isPdfEntry
                ? "mx-auto flex w-max min-w-full items-start justify-center gap-4"
                : "mx-auto flex w-full items-start justify-center"
            }
          >
            {showRails && effectivePrefs.layoutMode === "split" ? (
              <DeepReadMarginRail
                activeKey={activeKey}
                busyAnchor={busyAnchor}
                canWrite={canWrite}
                continuations={continuations}
                expandedKeys={expandedKeys}
                hiddenKeys={hiddenKeys}
                keepExpanded={effectivePrefs.keepExpanded}
                paragraphs={leftRailBlocks}
                persistedByAnchor={persistedByAnchor}
                railWidthPx={effectivePrefs.railWidth}
                side="left"
                stageHeightPx={stageHeightPx}
                onAnalyzeParagraph={(block) => {
                  void executeReadingAi({
                    label: gt("Analyzing paragraph {label}...", { label: block.label }),
                    action: "analyze_paragraph",
                    physicalPage: block.physicalPage,
                    anchor: block.anchor,
                    quote: block.text,
                  });
                }}
                onAskParagraph={(block) => {
                  setAskTargetBlock(block);
                  setPanelOpen(true);
                  setActiveTab("ask");
                }}
                onExplainFigure={(block) => {
                  void executeReadingAi({
                    label: gt("Explaining {figure}...", {
                      figure: block.figureLabel ?? block.label,
                    }),
                    action: "figure_explain",
                    physicalPage: block.physicalPage,
                    anchor: block.anchor,
                    quote: block.text,
                    figureLabel: block.figureLabel ?? undefined,
                  });
                }}
                onHideCard={(key) =>
                  setHiddenKeys((prev) => {
                    const next = new Set(prev);
                    next.add(key);
                    return next;
                  })
                }
                onMergeContinuation={(lead, tail) => {
                  void handleMergeContinuation(lead, tail);
                }}
                onSaveParagraphPatch={(patch) => {
                  void handleSaveParagraphPatch(patch);
                }}
                onSelectParagraph={(block) => setActiveKey(block.key)}
                onToggleExpand={(key) =>
                  setExpandedKeys((prev) => {
                    const next = new Set(prev);
                    if (next.has(key)) next.delete(key);
                    else next.add(key);
                    return next;
                  })
                }
              />
            ) : null}

            {isPdfEntry ? (
              <DeepReadPdfStage
                activeKey={activeKey}
                currentPage={currentPage}
                depthMode={effectivePrefs.depthMode}
                readingViewMode={effectivePrefs.readingViewMode}
                entry={entry}
                figures={structure.figures}
                hasPdf={hasPdf}
                highlightDensity={effectivePrefs.highlightDensity}
                libraryCandidates={libraryCandidates}
                loadPdfBytes={loadPdfBytes}
                paragraphs={currentPageParagraphs}
                persistedByAnchor={persistedByAnchor}
                references={structure.references}
                zoomPct={zoomPct}
                onJumpToPage={handleJumpToPage}
                onOpenLibraryEntry={(targetEntryId) => {
                  if (onNavigateEntry) {
                    onNavigateEntry(targetEntryId);
                    return;
                  }
                  void navigate({
                    to: "/library/$itemId",
                    params: { itemId: targetEntryId },
                    search: { env: environmentId },
                  });
                }}
                onPageHeightResolved={(heightPx) => setStageHeightPx(Math.max(720, heightPx))}
                onPageParagraphsResolved={(pageNum, blocks) => {
                  setPdfParagraphsByPage((prev) => ({
                    ...prev,
                    [pageNum]: blocks,
                  }));
                }}
                onSelectParagraph={(block) => {
                  setActiveKey(block.key);
                  setExpandedKeys((prev) => {
                    const next = new Set(prev);
                    next.add(block.key);
                    return next;
                  });
                }}
                onTotalPagesResolved={(count) => setTotalPagesOverride(count)}
              />
            ) : isBookEntry ? (
              <DeepReadBookStage
                entry={entry}
                chapters={chapters}
                currentChapterIndex={currentPage}
                paragraphs={currentPageParagraphs}
                activeKey={activeKey}
                persistedByAnchor={persistedByAnchor}
                highlightDensity={effectivePrefs.highlightDensity}
                readingViewMode={effectivePrefs.readingViewMode}
                zoomPct={zoomPct}
                canWrite={canWrite}
                focusMode={effectivePrefs.focusMode}
                splitSentenceKeys={splitSentenceKeys}
                resolveAssetUrl={resolveEpubAssetUrl}
                onToggleSentenceSplit={toggleSentenceSplit}
                onPreviewMedia={setMediaModal}
                onClickReference={openReferenceLookup}
                onSelectChapter={(chapterIndex, cfi) => {
                  handleJumpToPage(chapterIndex);
                  if (canWrite) {
                    void setPositionCommand({
                      environmentId,
                      input: {
                        entryId: entry.id,
                        physicalPage: chapterIndex,
                        locationJson: JSON.stringify({ cfi, chapterIndex }),
                      },
                    });
                  }
                }}
                onSelectParagraph={(block, cfi) => {
                  setActiveKey(block.key);
                  setExpandedKeys((prev) => {
                    const next = new Set(prev);
                    next.add(block.key);
                    return next;
                  });
                  if (canWrite) {
                    void setPositionCommand({
                      environmentId,
                      input: {
                        entryId: entry.id,
                        physicalPage: block.physicalPage,
                        locationJson: JSON.stringify({
                          cfi,
                          chapterIndex: block.physicalPage,
                        }),
                      },
                    });
                  }
                }}
                onToggleHighlight={(block, next) => {
                  void handleSaveParagraphPatch({
                    block,
                    highlighted: next,
                  });
                }}
                onToggleMarked={(block, next) => {
                  void handleSaveParagraphPatch({
                    block,
                    marked: next,
                  });
                }}
                onAnalyzeParagraph={(block) => {
                  void executeReadingAi({
                    label: gt("Analyzing paragraph {label}...", { label: block.label }),
                    action: "analyze_paragraph",
                    physicalPage: block.physicalPage,
                    anchor: block.anchor,
                    quote: block.text,
                  });
                }}
                onAskParagraph={(block) => {
                  setAskTargetBlock(block);
                  setPanelOpen(true);
                  setActiveTab("ask");
                }}
                onStageHeightChange={(heightPx) => setStageHeightPx(Math.max(720, heightPx))}
              />
            ) : (
              <DeepReadFlowStage
                entry={entry}
                paragraphs={currentPageParagraphs}
                sections={structure.sections}
                activeKey={activeKey}
                persistedByAnchor={persistedByAnchor}
                highlightDensity={effectivePrefs.highlightDensity}
                depthMode={effectivePrefs.depthMode}
                readingViewMode={effectivePrefs.readingViewMode}
                zoomPct={zoomPct}
                canWrite={canWrite}
                focusMode={effectivePrefs.focusMode}
                splitSentenceKeys={splitSentenceKeys}
                resolveAssetUrl={resolveEpubAssetUrl}
                onToggleSentenceSplit={toggleSentenceSplit}
                onPreviewMedia={setMediaModal}
                onClickReference={openReferenceLookup}
                initialOffset={savedFlowOffset}
                onSelectParagraph={(block) => {
                  setActiveKey(block.key);
                  setExpandedKeys((prev) => {
                    const next = new Set(prev);
                    next.add(block.key);
                    return next;
                  });
                }}
                onPersistOffset={(offset) => {
                  if (!canWrite) return;
                  void setPositionCommand({
                    environmentId,
                    input: {
                      entryId: entry.id,
                      physicalPage: currentPage,
                      locationJson: JSON.stringify({ offset }),
                    },
                  });
                }}
                onToggleHighlight={(block, next) => {
                  void handleSaveParagraphPatch({
                    block,
                    highlighted: next,
                  });
                }}
                onToggleMarked={(block, next) => {
                  void handleSaveParagraphPatch({
                    block,
                    marked: next,
                  });
                }}
                onAnalyzeParagraph={(block) => {
                  void executeReadingAi({
                    label: gt("Analyzing paragraph {label}...", { label: block.label }),
                    action: "analyze_paragraph",
                    physicalPage: block.physicalPage,
                    anchor: block.anchor,
                    quote: block.text,
                  });
                }}
                onTranslatePage={canWrite ? () => handleTranslateCurrentPage() : undefined}
                translatingPage={aiBusyLabel !== null}
                untranslatedCount={untranslatedPageBlocks.length}
                onAskParagraph={(block) => {
                  setAskTargetBlock(block);
                  setPanelOpen(true);
                  setActiveTab("ask");
                }}
                onStageHeightChange={(heightPx) => setStageHeightPx(Math.max(720, heightPx))}
              />
            )}

            {showRails ? (
              <DeepReadMarginRail
                activeKey={activeKey}
                busyAnchor={busyAnchor}
                canWrite={canWrite}
                continuations={continuations}
                expandedKeys={expandedKeys}
                hiddenKeys={hiddenKeys}
                keepExpanded={effectivePrefs.keepExpanded}
                paragraphs={rightRailBlocks}
                persistedByAnchor={persistedByAnchor}
                railWidthPx={effectivePrefs.railWidth}
                side="right"
                stageHeightPx={stageHeightPx}
                onAnalyzeParagraph={(block) => {
                  void executeReadingAi({
                    label: gt("Analyzing paragraph {label}...", { label: block.label }),
                    action: "analyze_paragraph",
                    physicalPage: block.physicalPage,
                    anchor: block.anchor,
                    quote: block.text,
                  });
                }}
                onAskParagraph={(block) => {
                  setAskTargetBlock(block);
                  setPanelOpen(true);
                  setActiveTab("ask");
                }}
                onExplainFigure={(block) => {
                  void executeReadingAi({
                    label: gt("Explaining {figure}...", {
                      figure: block.figureLabel ?? block.label,
                    }),
                    action: "figure_explain",
                    physicalPage: block.physicalPage,
                    anchor: block.anchor,
                    quote: block.text,
                    figureLabel: block.figureLabel ?? undefined,
                  });
                }}
                onHideCard={(key) =>
                  setHiddenKeys((prev) => {
                    const next = new Set(prev);
                    next.add(key);
                    return next;
                  })
                }
                onMergeContinuation={(lead, tail) => {
                  void handleMergeContinuation(lead, tail);
                }}
                onSaveParagraphPatch={(patch) => {
                  void handleSaveParagraphPatch(patch);
                }}
                onSelectParagraph={(block) => setActiveKey(block.key)}
                onToggleExpand={(key) =>
                  setExpandedKeys((prev) => {
                    const next = new Set(prev);
                    if (next.has(key)) next.delete(key);
                    else next.add(key);
                    return next;
                  })
                }
              />
            ) : null}
          </div>
        </div>

        {panelOpen && !effectivePrefs.focusMode ? (
          <DeepReadPanels
            activeTab={activeTab}
            aiBusyLabel={aiBusyLabel}
            askDraft={askDraft}
            askTargetBlock={askTargetBlock}
            canManageIma={canManageIma}
            canWrite={canWrite}
            hiddenCardCount={hiddenKeys.size}
            imaStatus={imaStatusQuery.data ?? null}
            insights={persistedInsights}
            models={models}
            paragraphs={persistedParagraphs}
            preferences={effectivePrefs}
            projects={envProjects.map((p) => ({ id: p.id, name: p.title }))}
            questions={persistedQuestions}
            selectedModelKey={effectiveModelKey}
            selectedProjectId={selectedProjectId ?? envProjects[0]?.id ?? null}
            sendingToThread={sendingToThread}
            wkbBusy={wkbBusy}
            wkbStatus={wkbStatusQuery.data ?? null}
            onCancelAiAction={handleCancelAiAction}
            onChangeAskDraft={setAskDraft}
            onChangeTab={setActiveTab}
            onClearAskTarget={() => setAskTargetBlock(null)}
            onDeleteQuestion={(id) => {
              void handleDeleteQuestion(id);
            }}
            onImportGuide={handleImportGuide}
            onJumpToPage={handleJumpToPage}
            onRestoreHiddenCards={() => setHiddenKeys(new Set())}
            onRunAskQuestion={() => {
              if (!askDraft.trim()) return;
              void executeReadingAi({
                label: gt("Answering document question..."),
                action: "ask_question",
                physicalPage: askTargetBlock?.physicalPage ?? currentPage,
                anchor: askTargetBlock?.anchor,
                quote: askTargetBlock?.text,
                question: askDraft.trim(),
              });
            }}
            onRunGuideAi={() => {
              void executeReadingAi({
                label: gt("Generating 5-stage DeepRead Guide..."),
                action: "guide",
                physicalPage: currentPage,
              });
            }}
            onRunQuiz5Ai={() => {
              void executeReadingAi({
                label: gt("Generating 5-question active-recall quiz..."),
                action: "quiz5",
                physicalPage: currentPage,
              });
            }}
            onRunSummary5Ai={() => {
              void executeReadingAi({
                label: gt("Generating 5-section skim summary..."),
                action: "summary5",
                physicalPage: currentPage,
              });
            }}
            onSearchIma={handleSearchIma}
            onSelectModelKey={setSelectedModelKey}
            onSelectProjectId={setSelectedProjectId}
            onSendToT3Thread={(question) => {
              void handleSendToT3Thread(question);
            }}
            onSubmitToWkb={(note) => {
              void handleSubmitToWkb(note);
            }}
            onSyncWkbAnnotations={(slug) => {
              void handleSyncWkbAnnotations(slug);
            }}
            onUpdateImaConfig={handleUpdateImaConfig}
            onUpdatePreference={persistPreference}
          />
        ) : null}
      </div>

      {/* Jump-back pill when navigating to cross-references */}
      {jumpBackStack.length > 0 ? (
        <div className="fixed bottom-9 left-5 z-30 flex items-center gap-1 rounded-full border border-border bg-card/95 px-2.5 py-1 text-xs shadow-md backdrop-blur-xs">
          <button
            type="button"
            onClick={() => {
              const last = jumpBackStack[jumpBackStack.length - 1]!;
              setJumpBackStack((prev) => prev.slice(0, -1));
              handleJumpToPage(last.page, last.key ?? undefined);
            }}
            className="flex items-center gap-1 font-medium text-foreground hover:text-primary"
          >
            <RotateCcwIcon className="size-3.5 text-primary" />
            <span>
              <T>
                Back to p.<Var>{jumpBackStack[jumpBackStack.length - 1]!.page}</Var>
              </T>
            </span>
          </button>
          <button
            type="button"
            aria-label={gt("Clear jump history")}
            onClick={() => setJumpBackStack([])}
            className="ml-1 text-muted-foreground hover:text-foreground"
          >
            <XIcon className="size-3" />
          </button>
        </div>
      ) : null}

      {/* Inline Reference / Formula Preview Popover (Torto Alt / click reference) */}
      {refPopover ? (
        <div
          role="dialog"
          aria-label={gt("Reference preview")}
          className="fixed bottom-10 left-1/2 z-40 w-[min(620px,92vw)] -translate-x-1/2 rounded-xl border border-border bg-card p-4 shadow-xl"
        >
          <div className="mb-2 flex items-center justify-between gap-2 text-xs">
            <span className="font-semibold text-primary">{refPopover.label}</span>
            <div className="flex items-center gap-1.5">
              {refPopover.targetPage !== undefined ? (
                <Button
                  size="xs"
                  variant="outline"
                  onClick={() => {
                    const targetPage = refPopover.targetPage!;
                    const targetKey = refPopover.targetKey;
                    setJumpBackStack((prev) => [
                      ...prev.slice(-31),
                      { page: currentPage, key: activeKey },
                    ]);
                    setRefPopover(null);
                    handleJumpToPage(targetPage, targetKey);
                  }}
                >
                  <ArrowUpRightIcon className="size-3" />
                  <T>
                    Jump to p.<Var>{refPopover.targetPage}</Var>
                  </T>
                </Button>
              ) : null}
              <Button
                size="icon-xs"
                variant="ghost"
                aria-label={gt("Close reference preview")}
                onClick={() => setRefPopover(null)}
              >
                <XIcon className="size-3.5" />
              </Button>
            </div>
          </div>
          <div className="max-h-56 overflow-y-auto text-sm leading-relaxed">
            <DeepReadRichText text={refPopover.snippet} onPreviewMedia={setMediaModal} />
          </div>
        </div>
      ) : null}

      {mediaModal ? (
        <DeepReadMediaLightbox
          media={mediaModal}
          resolveAssetUrl={resolveEpubAssetUrl}
          onClose={() => setMediaModal(null)}
          onAskAi={(prompt) => {
            setAskDraft(prompt);
            setPanelOpen(true);
            setActiveTab("ask");
          }}
        />
      ) : null}

      {/* Subtle status footer showing current reading goal + Torto keyboard workflow cheat-bar */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-t bg-background px-3 py-1 text-2xs text-muted-foreground">
        <div className="truncate">
          {serverPrefs.readingGoal || effectivePrefs.readingGoal ? (
            <T>
              Reading goal: <Var>{effectivePrefs.readingGoal}</Var>
            </T>
          ) : (
            <span>
              <T>DeepRead · Focus & Formula Mode</T>
            </span>
          )}
        </div>
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() => setShowShortcuts((v) => !v)}
            className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 hover:bg-muted hover:text-foreground"
          >
            <KeyboardIcon className="size-3" />
            <span>
              <T>Shortcuts</T>
            </span>
          </button>
          {showShortcuts ? (
            <span className="font-mono text-3xs text-foreground/85">
              <T>
                ↑/↓ Step · 1 Highlight · ? Confusing · 3 Split · Space AI · Tab Ask · 0 Media · Alt
                Ref · N NextKey
              </T>
            </span>
          ) : null}
        </div>
      </div>
    </div>
  );
}
