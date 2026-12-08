import type { LibraryEntry, LibraryReadingParagraphContract } from "@t3tools/contracts";
import type {
  HighlightDensity,
  PaperParagraphBlock,
  ReadingDepthMode,
  ReadingSection,
  ReadingViewMode,
} from "@t3tools/research-library/reader";
import { T, useGT, Var } from "gt-react";
import {
  AlertCircleIcon,
  BotIcon,
  ExternalLinkIcon,
  HighlighterIcon,
  LanguagesIcon,
  ListTreeIcon,
  Loader2Icon,
  MessageSquareIcon,
  SplitSquareVerticalIcon,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import { observeResize } from "~/lib/observeResize";
import { cn } from "~/lib/utils";

import { parseParagraphAnalysis, shouldHighlightParagraph } from "./deepreadHelpers";
import { DeepReadParallelText, type DeepReadMediaPayload } from "./DeepReadRichText";

export interface DeepReadFlowStageProps {
  readonly entry: LibraryEntry;
  readonly paragraphs: ReadonlyArray<PaperParagraphBlock>;
  readonly sections: ReadonlyArray<ReadingSection>;
  readonly activeKey: string | null;
  readonly persistedByAnchor: ReadonlyMap<string, LibraryReadingParagraphContract>;
  readonly highlightDensity: HighlightDensity;
  readonly depthMode: ReadingDepthMode;
  readonly readingViewMode?: ReadingViewMode | undefined;
  readonly zoomPct: number;
  readonly canWrite: boolean;
  readonly focusMode?: boolean | undefined;
  readonly splitSentenceKeys?: ReadonlySet<string> | undefined;
  readonly resolveAssetUrl?: ((src: string) => string | null) | undefined;
  readonly onToggleSentenceSplit?: ((blockKey: string) => void) | undefined;
  readonly onPreviewMedia?: ((media: DeepReadMediaPayload) => void) | undefined;
  readonly onClickReference?:
    | ((ref: {
        readonly label: string;
        readonly kind: "eq" | "fig" | "cite";
        readonly num: string;
      }) => void)
    | undefined;
  readonly initialOffset?: number | undefined;
  readonly onSelectParagraph: (block: PaperParagraphBlock) => void;
  readonly onToggleHighlight: (block: PaperParagraphBlock, next: boolean) => void;
  readonly onToggleMarked: (block: PaperParagraphBlock, next: boolean) => void;
  readonly onAnalyzeParagraph: (block: PaperParagraphBlock) => void;
  readonly onTranslatePage?: (() => void) | undefined;
  readonly translatingPage?: boolean | undefined;
  readonly untranslatedCount?: number | undefined;
  readonly onAskParagraph: (block: PaperParagraphBlock) => void;
  readonly onPersistOffset?: ((offset: number) => void) | undefined;
  readonly onStageHeightChange?: ((heightPx: number) => void) | undefined;
}

export function DeepReadFlowStage({
  entry,
  paragraphs,
  sections,
  activeKey,
  persistedByAnchor,
  highlightDensity,
  readingViewMode = "original",
  zoomPct,
  canWrite,
  focusMode = false,
  splitSentenceKeys,
  resolveAssetUrl,
  onToggleSentenceSplit,
  onPreviewMedia,
  onClickReference,
  initialOffset,
  onSelectParagraph,
  onToggleHighlight,
  onToggleMarked,
  onAnalyzeParagraph,
  onTranslatePage,
  translatingPage = false,
  untranslatedCount = 0,
  onAskParagraph,
  onPersistOffset,
  onStageHeightChange,
}: DeepReadFlowStageProps) {
  const gt = useGT();
  const containerRef = useRef<HTMLDivElement | null>(null);
  const [outlineOpen, setOutlineOpen] = useState(sections.length > 1);
  const [stackedParallel, setStackedParallel] = useState(false);
  const restoredForRef = useRef<string | null>(null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- observes the flow stage container DOM size for margin alignment and narrow parallel stacking
  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const report = () => {
      setStackedParallel(el.clientWidth < 840);
      onStageHeightChange?.(Math.max(720, el.offsetHeight));
    };
    report();
    return observeResize(el, report);
  }, [onStageHeightChange]);

  // Preserve reading position when toggling Original / Translation / Parallel
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- keeps active paragraph visible when switching reading view modes
  useEffect(() => {
    if (!activeKey || !readingViewMode) return;
    const node = containerRef.current?.querySelector<HTMLElement>(
      `[data-flow-block-key="${CSS.escape(activeKey)}"]`,
    );
    node?.scrollIntoView({ block: "nearest" });
  }, [activeKey, readingViewMode]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- scrolls the matching paragraph DOM node into view once per entry
  useEffect(() => {
    if (
      restoredForRef.current === entry.id ||
      initialOffset === undefined ||
      initialOffset <= 0 ||
      paragraphs.length === 0
    ) {
      return;
    }
    restoredForRef.current = entry.id;
    let running = 0;
    for (const block of paragraphs) {
      running += block.text.length + 2;
      if (running >= initialOffset) {
        const node = containerRef.current?.querySelector<HTMLElement>(
          `[data-flow-block-key="${CSS.escape(block.key)}"]`,
        );
        node?.scrollIntoView({ block: "center" });
        break;
      }
    }
  }, [entry.id, initialOffset, paragraphs]);

  // Steady reading baseline in Focus Mode
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- anchors the active semantic unit at the steady reading baseline when Focus Mode is active
  useEffect(() => {
    if (!focusMode || !activeKey) return;
    const node = containerRef.current?.querySelector<HTMLElement>(
      `[data-flow-block-key="${CSS.escape(activeKey)}"]`,
    );
    if (!node) return;
    const scrollParent = node.closest(".overflow-auto") as HTMLElement | null;
    if (scrollParent) {
      const parentRect = scrollParent.getBoundingClientRect();
      const nodeRect = node.getBoundingClientRect();
      const targetOffset = parentRect.top + parentRect.height * 0.36;
      const delta = nodeRect.top - targetOffset;
      if (Math.abs(delta) > 24) {
        scrollParent.scrollBy({ top: delta, behavior: "smooth" });
      }
    } else {
      node.scrollIntoView({ behavior: "smooth", block: "center" });
    }
  }, [activeKey, focusMode]);

  const activeHeadingKey = (() => {
    if (!focusMode || !activeKey) return null;
    const idx = paragraphs.findIndex((p) => p.key === activeKey);
    if (idx <= 0) return null;
    for (let i = idx - 1; i >= 0; i -= 1) {
      if (paragraphs[i]!.isHeading) return paragraphs[i]!.key;
      break;
    }
    return null;
  })();

  const fontScale = Math.max(0.8, Math.min(1.6, zoomPct / 100));

  const computeOffsetUpTo = (targetKey: string): number => {
    let chars = 0;
    for (const block of paragraphs) {
      if (block.key === targetKey) break;
      chars += block.text.length + 2;
    }
    return chars;
  };

  const hasMostlyEnglishContent = (() => {
    const sample = paragraphs
      .filter((p) => !p.isHeading)
      .slice(0, 6)
      .map((p) => p.text)
      .join(" ");
    const latin = (sample.match(/[A-Za-z]/gu) ?? []).length;
    const cjk = (sample.match(/[\u4e00-\u9fff]/gu) ?? []).length;
    return latin >= 80 && cjk < latin * 0.15;
  })();

  return (
    <div
      ref={containerRef}
      data-testid="deepread-flow-stage"
      className={cn(
        readingViewMode === "parallel" ? "w-full max-w-[1040px]" : "w-full max-w-[740px]",
        "rounded-2xl border border-border/65 bg-card px-6 py-7 shadow-xs sm:px-10 sm:py-9",
        focusMode && "pb-64",
      )}
      style={{ fontSize: `${Math.round(16 * fontScale)}px` }}
    >
      <header className="mb-7 space-y-3 border-b border-border/60 pb-5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-1.5">
            <Badge variant="secondary" size="sm">
              {entry.kind === "wechat" ? (
                <T>WeChat Long-form</T>
              ) : entry.kind === "web" ? (
                <T>Web Article</T>
              ) : entry.kind === "note" ? (
                <T>Research Note</T>
              ) : (
                entry.kind
              )}
            </Badge>
            {entry.tags.map((tag) => (
              <Badge key={tag} variant="outline" size="sm">
                {tag}
              </Badge>
            ))}
          </div>

          <div className="flex items-center gap-1.5">
            {sections.length > 0 ? (
              <Button
                size="xs"
                variant={outlineOpen ? "secondary" : "ghost"}
                onClick={() => setOutlineOpen((prev) => !prev)}
              >
                <ListTreeIcon className="size-3.5" />
                <T>Outline</T>
              </Button>
            ) : null}
            {entry.url ? (
              <a
                href={entry.url}
                target="_blank"
                rel="noreferrer"
                className="inline-flex items-center gap-1 rounded-md border border-border/70 px-2 py-1 text-xs text-muted-foreground transition hover:bg-accent hover:text-foreground"
              >
                <ExternalLinkIcon className="size-3" />
                <T>Source</T>
              </a>
            ) : null}
          </div>
        </div>

        <h1 className="text-2xl leading-snug font-semibold tracking-tight text-foreground sm:text-3xl">
          {entry.title}
        </h1>

        {(hasMostlyEnglishContent || translatingPage) &&
        untranslatedCount > 0 &&
        onTranslatePage ? (
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border/65 bg-muted/35 px-3.5 py-2 text-xs">
            <span className="text-muted-foreground">
              {translatingPage ? (
                <T>
                  Automatically translating <Var>{untranslatedCount}</Var> paragraphs into Chinese
                  bilingual view...
                </T>
              ) : (
                <T>
                  This article is in English (<Var>{untranslatedCount}</Var> paragraphs
                  untranslated).
                </T>
              )}
            </span>
            <Button
              size="xs"
              variant="default"
              disabled={translatingPage}
              onClick={onTranslatePage}
            >
              {translatingPage ? (
                <Loader2Icon className="size-3.5 animate-spin" />
              ) : (
                <LanguagesIcon className="size-3.5" />
              )}
              {translatingPage ? (
                <T>Translating into Chinese...</T>
              ) : (
                <T>Translate into Chinese (Bilingual)</T>
              )}
            </Button>
          </div>
        ) : null}
      </header>

      {outlineOpen && sections.length > 0 ? (
        <nav
          aria-label={gt("Article section outline")}
          className="mb-7 rounded-xl border border-border/60 bg-muted/25 p-3.5 text-xs"
        >
          <div className="mb-2 font-medium text-muted-foreground">
            <T>
              Sections (<Var>{sections.length}</Var>)
            </T>
          </div>
          <div className="flex max-h-32 flex-wrap gap-1.5 overflow-y-auto pr-1">
            {sections.map((sec) => (
              <button
                key={sec.id}
                type="button"
                onClick={() => {
                  const target = paragraphs.find((p) => p.key === sec.firstParagraphKey);
                  if (target) {
                    onSelectParagraph(target);
                    const node = containerRef.current?.querySelector<HTMLElement>(
                      `[data-flow-block-key="${CSS.escape(target.key)}"]`,
                    );
                    node?.scrollIntoView({ behavior: "smooth", block: "center" });
                  }
                }}
                className="rounded-md border border-border/60 bg-background/80 px-2.5 py-1 text-left text-muted-foreground transition hover:border-primary/40 hover:text-foreground"
              >
                {sec.title}
              </button>
            ))}
          </div>
        </nav>
      ) : null}

      {paragraphs.length === 0 ? (
        <p className="py-12 text-center text-sm text-muted-foreground">
          <T>No readable body paragraphs extracted for this entry.</T>
        </p>
      ) : (
        <article className="space-y-3 leading-relaxed text-foreground/95">
          {paragraphs.map((block) => {
            const persisted = persistedByAnchor.get(block.anchor);
            const analysis = parseParagraphAnalysis(persisted?.analysisJson);
            const isHighlighted = shouldHighlightParagraph(highlightDensity, persisted, analysis);
            const isMarked = Boolean(persisted?.marked);
            const isActive = activeKey === block.key;
            const isSplit = splitSentenceKeys?.has(block.key) ?? false;
            const dimmed =
              focusMode && activeKey !== null && !isActive && block.key !== activeHeadingKey;

            if (block.isHeading) {
              return (
                <h2
                  key={block.key}
                  data-flow-block-key={block.key}
                  className={cn(
                    "pt-5 pb-1 text-lg font-semibold tracking-tight text-foreground transition-opacity duration-150",
                    dimmed && "opacity-42",
                  )}
                >
                  {block.text.replace(/^#+\s*/u, "")}
                </h2>
              );
            }

            return (
              <div
                key={block.key}
                data-flow-block-key={block.key}
                onClick={() => {
                  onSelectParagraph(block);
                  onPersistOffset?.(computeOffsetUpTo(block.key));
                }}
                className={cn(
                  "group relative cursor-pointer rounded-lg border-l-2 px-3.5 py-2 transition-colors duration-150",
                  dimmed && "opacity-42 hover:opacity-75",
                  isActive
                    ? "border-l-primary bg-primary/5"
                    : isMarked
                      ? "border-l-warning bg-warning/8"
                      : isHighlighted
                        ? "border-l-success bg-success/8"
                        : "border-l-transparent hover:bg-muted/30",
                )}
              >
                {/* Floating Torto-style compact action pill: zero extra vertical height in reading flow */}
                <div
                  className={cn(
                    "absolute -top-3 right-2 z-10 flex items-center gap-0.5 rounded-full border border-border/80 bg-popover/95 px-1.5 py-0.5 text-2xs shadow-sm backdrop-blur-xs transition-opacity",
                    isActive
                      ? "opacity-100"
                      : "pointer-events-none opacity-0 group-hover:pointer-events-auto group-hover:opacity-100",
                  )}
                  onClick={(e) => e.stopPropagation()}
                >
                  <Button
                    size="xs"
                    variant={persisted?.highlighted ? "secondary" : "ghost"}
                    disabled={!canWrite}
                    title={gt("Highlight")}
                    onClick={() => onToggleHighlight(block, !persisted?.highlighted)}
                  >
                    <HighlighterIcon className="size-3" />
                  </Button>
                  <Button
                    size="xs"
                    variant={isMarked ? "secondary" : "ghost"}
                    disabled={!canWrite}
                    title={gt("Confusing")}
                    onClick={() => onToggleMarked(block, !isMarked)}
                  >
                    <AlertCircleIcon className="size-3" />
                  </Button>
                  {onToggleSentenceSplit ? (
                    <Button
                      size="xs"
                      variant={isSplit ? "secondary" : "ghost"}
                      title={gt("Split sentences")}
                      onClick={() => onToggleSentenceSplit(block.key)}
                    >
                      <SplitSquareVerticalIcon className="size-3" />
                    </Button>
                  ) : null}
                  <Button
                    size="xs"
                    variant="ghost"
                    title={gt("AI translate & deconstruct paragraph")}
                    onClick={() => onAnalyzeParagraph(block)}
                  >
                    <BotIcon className="size-3" />
                    <T>AI</T>
                  </Button>
                  <Button
                    size="xs"
                    variant="ghost"
                    title={gt("Ask about this paragraph")}
                    onClick={() => onAskParagraph(block)}
                  >
                    <MessageSquareIcon className="size-3" />
                  </Button>
                </div>

                <DeepReadParallelText
                  sourceText={block.text}
                  translationText={analysis?.translation}
                  readingViewMode={readingViewMode}
                  stackedParallel={stackedParallel}
                  splitBySentence={isSplit}
                  resolveAssetUrl={resolveAssetUrl}
                  onPreviewMedia={onPreviewMedia}
                  onClickReference={onClickReference}
                />

                {persisted?.note?.trim() ? (
                  <div className="mt-2 rounded-md border-l-2 border-l-success/70 bg-success/8 px-3 py-1.5 text-xs text-muted-foreground">
                    {persisted.note}
                  </div>
                ) : null}
              </div>
            );
          })}
        </article>
      )}
    </div>
  );
}
