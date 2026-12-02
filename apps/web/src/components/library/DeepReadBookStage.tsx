import type {
  LibraryBookChapterContract,
  LibraryEntry,
  LibraryReadingParagraphContract,
} from "@t3tools/contracts";
import type { HighlightDensity, PaperParagraphBlock } from "@t3tools/research-library/reader";
import { T, useGT, Var } from "gt-react";
import {
  AlertCircleIcon,
  BookOpenIcon,
  BotIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  HighlighterIcon,
  MessageSquareIcon,
} from "lucide-react";
import { useEffect, useRef } from "react";

import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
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

export interface DeepReadBookStageProps {
  readonly entry: LibraryEntry;
  readonly chapters: ReadonlyArray<LibraryBookChapterContract>;
  readonly currentChapterIndex: number;
  readonly paragraphs: ReadonlyArray<PaperParagraphBlock>;
  readonly activeKey: string | null;
  readonly persistedByAnchor: ReadonlyMap<string, LibraryReadingParagraphContract>;
  readonly highlightDensity: HighlightDensity;
  readonly zoomPct: number;
  readonly canWrite: boolean;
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
  zoomPct,
  canWrite,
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

  const totalChapters = Math.max(1, chapters.length);
  const clampedIdx = Math.max(1, Math.min(totalChapters, currentChapterIndex));
  const activeChapter =
    chapters.find((c) => c.chapterIndex === clampedIdx) ?? chapters[clampedIdx - 1] ?? null;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- observes the book stage container DOM height for margin card alignment
  useEffect(() => {
    const el = containerRef.current;
    if (!el || !onStageHeightChange) return;
    const report = () => onStageHeightChange(Math.max(740, el.offsetHeight));
    report();
    return observeResize(el, report);
  }, [onStageHeightChange]);

  const fontScale = Math.max(0.8, Math.min(1.6, zoomPct / 100));

  const goToChapter = (nextIdx: number) => {
    const target = Math.max(1, Math.min(totalChapters, nextIdx));
    const chapter = chapters.find((c) => c.chapterIndex === target);
    onSelectChapter(target, buildSyntheticCfi(target, chapter?.href ?? "", 0));
  };

  return (
    <div
      ref={containerRef}
      data-testid="deepread-book-stage"
      className="w-[min(740px,92vw)] shrink-0 rounded-xl border border-border/75 bg-card p-6 shadow-xs sm:p-8"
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
          <div className="flex items-center gap-2">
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
        ) : null}

        <h1 className="pt-1 text-xl leading-snug font-semibold tracking-tight text-foreground">
          {activeChapter?.title ?? entry.title}
        </h1>
      </header>

      {paragraphs.length === 0 ? (
        <p className="py-12 text-center text-sm text-muted-foreground">
          <T>This chapter has no extracted text blocks.</T>
        </p>
      ) : (
        <article className="space-y-4 leading-relaxed">
          {paragraphs.map((block) => {
            const persisted = persistedByAnchor.get(block.anchor);
            const analysis = parseParagraphAnalysis(persisted?.analysisJson);
            const isHighlighted = shouldHighlightParagraph(highlightDensity, persisted, analysis);
            const isMarked = Boolean(persisted?.marked);
            const isActive = activeKey === block.key;

            if (block.isHeading) {
              return (
                <h2
                  key={block.key}
                  className="pt-3 text-lg font-semibold tracking-tight text-foreground"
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
                onClick={() => onSelectParagraph(block, cfi)}
                className={cn(
                  "group relative cursor-pointer rounded-lg border px-3.5 py-2.5 transition",
                  isActive
                    ? "border-primary/55 bg-primary/6 ring-1 ring-primary/25"
                    : isMarked
                      ? "border-warning/45 bg-warning/10"
                      : isHighlighted
                        ? "border-success/35 bg-success/10"
                        : "border-transparent hover:border-border/70 hover:bg-muted/25",
                )}
              >
                <p className="whitespace-pre-wrap text-foreground/92">{block.text}</p>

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
                  <div className="flex items-center gap-1">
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
