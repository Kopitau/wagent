import type {
  LibraryBookChapterContract,
  LibraryEntry,
  LibraryReadingParagraphContract,
} from "@t3tools/contracts";
import type {
  HighlightDensity,
  PaperParagraphBlock,
  ReadingViewMode,
} from "@t3tools/research-library/reader";
import { T, useGT, Var } from "gt-react";
import {
  AlertCircleIcon,
  BookOpenIcon,
  BotIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  HighlighterIcon,
  ListTreeIcon,
  MessageSquareIcon,
  SplitSquareVerticalIcon,
  XIcon,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import { Input } from "~/components/ui/input";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "~/components/ui/select";
import { observeResize } from "~/lib/observeResize";
import { cn } from "~/lib/utils";

import { parseParagraphAnalysis, shouldHighlightParagraph } from "./deepreadHelpers";
import { DeepReadParallelText, type DeepReadMediaPayload } from "./DeepReadRichText";

export interface DeepReadBookStageProps {
  readonly entry: LibraryEntry;
  readonly chapters: ReadonlyArray<LibraryBookChapterContract>;
  readonly currentChapterIndex: number;
  readonly paragraphs: ReadonlyArray<PaperParagraphBlock>;
  readonly activeKey: string | null;
  readonly persistedByAnchor: ReadonlyMap<string, LibraryReadingParagraphContract>;
  readonly highlightDensity: HighlightDensity;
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
  readonly onSelectChapter: (chapterIndex: number, cfi: string) => void;
  readonly onSelectParagraph: (block: PaperParagraphBlock, cfi: string) => void;
  readonly onToggleHighlight: (block: PaperParagraphBlock, next: boolean) => void;
  readonly onToggleMarked: (block: PaperParagraphBlock, next: boolean) => void;
  readonly onAnalyzeParagraph: (block: PaperParagraphBlock) => void;
  readonly onAskParagraph: (block: PaperParagraphBlock) => void;
  readonly onStageHeightChange?: ((heightPx: number) => void) | undefined;
}

function buildSyntheticCfi(chapterIndex: number, href: string, paragraphIndex: number): string {
  return `epubcfi(/6/${chapterIndex * 2}[${href || `ch-${chapterIndex}`}]!/4/${(paragraphIndex + 1) * 2})`;
}

export function DeepReadBookStage({
  entry,
  chapters,
  currentChapterIndex,
  paragraphs,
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
  onSelectChapter,
  onSelectParagraph,
  onToggleHighlight,
  onToggleMarked,
  onAnalyzeParagraph,
  onAskParagraph,
  onStageHeightChange,
}: DeepReadBookStageProps) {
  const gt = useGT();
  const containerRef = useRef<HTMLDivElement | null>(null);
  const [tocTreeOpen, setTocTreeOpen] = useState(false);
  const [filterQuery, setFilterQuery] = useState("");
  const [stackedParallel, setStackedParallel] = useState(false);

  const totalChapters = Math.max(1, chapters.length);
  const clampedIdx = Math.max(1, Math.min(totalChapters, currentChapterIndex));
  const activeChapter =
    chapters.find((c) => c.chapterIndex === clampedIdx) ?? chapters[clampedIdx - 1] ?? null;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- observes the book stage container DOM size for margin alignment and narrow parallel stacking
  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const report = () => {
      setStackedParallel(el.clientWidth < 840);
      onStageHeightChange?.(Math.max(740, el.offsetHeight));
    };
    report();
    return observeResize(el, report);
  }, [onStageHeightChange]);

  // Preserve reading position when toggling Original / Translation / Parallel
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- keeps active paragraph visible when switching reading view modes
  useEffect(() => {
    if (!activeKey || !readingViewMode) return;
    const node = containerRef.current?.querySelector<HTMLElement>(
      `[data-book-block-key="${CSS.escape(activeKey)}"]`,
    );
    node?.scrollIntoView({ block: "nearest" });
  }, [activeKey, readingViewMode]);

  // Steady reading baseline (inspired by Torto Focus Mode): keep the active semantic unit anchored near ~38% viewport height
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- scrolls the newly activated semantic paragraph block to the steady reading baseline in Focus Mode
  useEffect(() => {
    if (!focusMode || !activeKey) return;
    const node = containerRef.current?.querySelector<HTMLElement>(
      `[data-book-block-key="${CSS.escape(activeKey)}"]`,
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

  const fontScale = Math.max(0.8, Math.min(1.6, zoomPct / 100));

  const goToChapter = (nextIdx: number) => {
    const target = Math.max(1, Math.min(totalChapters, nextIdx));
    const chapter = chapters.find((c) => c.chapterIndex === target);
    onSelectChapter(target, buildSyntheticCfi(target, chapter?.href ?? "", 0));
  };

  // Identify associated heading immediately preceding the active block so it stays un-dimmed in Focus Mode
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

  const filterNorm = filterQuery.trim().toLowerCase();
  const visibleParagraphs = filterNorm
    ? paragraphs.filter((b) => b.text.toLowerCase().includes(filterNorm))
    : paragraphs;

  return (
    <div
      ref={containerRef}
      data-testid="deepread-book-stage"
      className={cn(
        readingViewMode === "parallel" ? "w-full max-w-[1040px]" : "w-full max-w-[740px]",
        "rounded-2xl border border-border/65 bg-card px-6 py-7 shadow-xs sm:px-10 sm:py-9",
        focusMode && "pb-64",
      )}
      style={{ fontSize: `${Math.round(15.5 * fontScale)}px` }}
    >
      <header className="mb-6 space-y-3 border-b border-border/65 pb-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <Badge variant="secondary" size="sm">
              <BookOpenIcon className="size-3" />
              <T>Book · EPUB</T>
            </Badge>
            <span className="text-xs text-muted-foreground line-clamp-1">{entry.title}</span>
          </div>

          <div className="flex items-center gap-1.5">
            {chapters.length > 1 ? (
              <Button
                size="xs"
                variant={tocTreeOpen ? "secondary" : "ghost"}
                onClick={() => setTocTreeOpen((v) => !v)}
              >
                <ListTreeIcon className="size-3.5" />
                <T>TOC</T>
              </Button>
            ) : null}
            <Button
              size="icon-xs"
              variant="outline"
              disabled={clampedIdx <= 1}
              aria-label={gt("Previous chapter")}
              onClick={() => goToChapter(clampedIdx - 1)}
            >
              <ChevronLeftIcon className="size-3.5" />
            </Button>
            <span className="px-1.5 text-xs text-muted-foreground tabular-nums">
              <T>
                Ch. <Var>{clampedIdx}</Var> / <Var>{totalChapters}</Var>
              </T>
            </span>
            <Button
              size="icon-xs"
              variant="outline"
              disabled={clampedIdx >= totalChapters}
              aria-label={gt("Next chapter")}
              onClick={() => goToChapter(clampedIdx + 1)}
            >
              <ChevronRightIcon className="size-3.5" />
            </Button>
          </div>
        </div>

        {chapters.length > 0 ? (
          <div className="flex flex-wrap items-center gap-2">
            <div className="min-w-48 flex-1">
              <Select
                value={String(clampedIdx)}
                onValueChange={(value) => {
                  const parsed = Number(value);
                  if (Number.isFinite(parsed) && parsed >= 1) {
                    goToChapter(parsed);
                  }
                }}
              >
                <SelectTrigger size="compact" className="w-full">
                  <SelectValue placeholder={gt("Jump to chapter")} />
                </SelectTrigger>
                <SelectPopup>
                  {chapters.map((ch) => (
                    <SelectItem key={ch.chapterIndex} value={String(ch.chapterIndex)}>
                      {`${ch.chapterIndex}. ${ch.title}`}
                    </SelectItem>
                  ))}
                </SelectPopup>
              </Select>
            </div>
            <div className="flex w-52 items-center gap-1">
              <Input
                size="compact"
                value={filterQuery}
                onChange={(e) => setFilterQuery(e.target.value)}
                placeholder={gt("Filter chapter...")}
                aria-label={gt("Filter chapter paragraphs")}
              />
              {filterQuery ? (
                <Button
                  size="icon-xs"
                  variant="ghost"
                  aria-label={gt("Clear filter")}
                  onClick={() => setFilterQuery("")}
                >
                  <XIcon className="size-3" />
                </Button>
              ) : null}
            </div>
          </div>
        ) : null}

        {tocTreeOpen && chapters.length > 0 ? (
          <nav
            aria-label={gt("Book table of contents")}
            className="max-h-56 overflow-y-auto rounded-lg border border-border/65 bg-muted/25 p-2 text-xs"
          >
            <ul className="space-y-0.5">
              {chapters.map((ch) => (
                <li key={ch.chapterIndex}>
                  <button
                    type="button"
                    onClick={() => {
                      goToChapter(ch.chapterIndex);
                      setTocTreeOpen(false);
                    }}
                    className={cn(
                      "flex w-full items-center justify-between rounded-md px-2 py-1 text-left transition hover:bg-accent",
                      ch.chapterIndex === clampedIdx
                        ? "bg-primary/12 font-semibold text-primary"
                        : "text-muted-foreground",
                    )}
                  >
                    <span className="truncate">{`${ch.chapterIndex}. ${ch.title}`}</span>
                  </button>
                </li>
              ))}
            </ul>
          </nav>
        ) : null}

        <h1 className="pt-1 text-xl leading-snug font-semibold tracking-tight text-foreground">
          {activeChapter?.title ?? entry.title}
        </h1>
      </header>

      {visibleParagraphs.length === 0 ? (
        <p className="py-12 text-center text-sm text-muted-foreground">
          <T>This chapter has no extracted text blocks.</T>
        </p>
      ) : (
        <article className="space-y-4 leading-relaxed">
          {visibleParagraphs.map((block) => {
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
                  data-book-block-key={block.key}
                  className={cn(
                    "pt-3 text-lg font-semibold tracking-tight text-foreground transition-opacity duration-150",
                    dimmed && "opacity-42",
                  )}
                >
                  {block.text.replace(/^#+\s*/u, "")}
                </h2>
              );
            }

            const cfi = buildSyntheticCfi(
              clampedIdx,
              activeChapter?.href ?? "",
              block.paragraphIndex,
            );

            return (
              <div
                key={block.key}
                data-book-block-key={block.key}
                onClick={() => onSelectParagraph(block, cfi)}
                className={cn(
                  "group relative cursor-pointer rounded-lg border px-3.5 py-2.5 transition-all duration-150",
                  dimmed && "opacity-42 hover:opacity-75",
                  isActive
                    ? "border-primary/55 bg-primary/6 ring-1 ring-primary/25 shadow-2xs"
                    : isMarked
                      ? "border-warning/45 bg-warning/10"
                      : isHighlighted
                        ? "border-success/35 bg-success/10"
                        : "border-transparent hover:border-border/70 hover:bg-muted/25",
                )}
              >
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

                <div
                  className={cn(
                    "mt-2 flex flex-wrap items-center justify-between gap-2 text-2xs transition-opacity",
                    isActive || isMarked || Boolean(persisted?.highlighted)
                      ? "opacity-100"
                      : "opacity-0 group-hover:opacity-100",
                  )}
                  onClick={(e) => e.stopPropagation()}
                >
                  <span className="font-mono text-3xs text-muted-foreground">{block.label}</span>
                  <div className="flex flex-wrap items-center gap-1">
                    <Button
                      size="xs"
                      variant={persisted?.highlighted ? "secondary" : "ghost"}
                      disabled={!canWrite}
                      onClick={() => onToggleHighlight(block, !persisted?.highlighted)}
                    >
                      <HighlighterIcon className="size-3" />
                      <T>Highlight</T>
                    </Button>
                    <Button
                      size="xs"
                      variant={isMarked ? "secondary" : "ghost"}
                      disabled={!canWrite}
                      onClick={() => onToggleMarked(block, !isMarked)}
                    >
                      <AlertCircleIcon className="size-3" />
                      <T>Confusing</T>
                    </Button>
                    {onToggleSentenceSplit ? (
                      <Button
                        size="xs"
                        variant={isSplit ? "secondary" : "ghost"}
                        onClick={() => onToggleSentenceSplit(block.key)}
                      >
                        <SplitSquareVerticalIcon className="size-3" />
                        <T>Split</T>
                      </Button>
                    ) : null}
                    <Button size="xs" variant="ghost" onClick={() => onAnalyzeParagraph(block)}>
                      <BotIcon className="size-3" />
                      <T>AI Deconstruct</T>
                    </Button>
                    <Button size="xs" variant="ghost" onClick={() => onAskParagraph(block)}>
                      <MessageSquareIcon className="size-3" />
                      <T>Ask</T>
                    </Button>
                  </div>
                </div>
              </div>
            );
          })}
        </article>
      )}

      <footer className="mt-8 flex items-center justify-between border-t border-border/65 pt-4">
        <Button
          size="xs"
          variant="outline"
          disabled={clampedIdx <= 1}
          onClick={() => goToChapter(clampedIdx - 1)}
        >
          <ChevronLeftIcon className="size-3.5" />
          <T>Previous chapter</T>
        </Button>
        <Button
          size="xs"
          variant="outline"
          disabled={clampedIdx >= totalChapters}
          onClick={() => goToChapter(clampedIdx + 1)}
        >
          <T>Next chapter</T>
          <ChevronRightIcon className="size-3.5" />
        </Button>
      </footer>
    </div>
  );
}
