import type { LibraryEntry, LibraryReadingParagraphContract } from "@t3tools/contracts";
import type {
  HighlightDensity,
  PaperParagraphBlock,
  ReadingDepthMode,
  ReadingSection,
} from "@t3tools/research-library/reader";
import { T, useGT, Var } from "gt-react";
import {
  AlertCircleIcon,
  BotIcon,
  ExternalLinkIcon,
  HighlighterIcon,
  ListTreeIcon,
  MessageSquareIcon,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import { observeResize } from "~/lib/observeResize";
import { cn } from "~/lib/utils";

import { parseParagraphAnalysis, shouldHighlightParagraph } from "./deepreadHelpers";

export interface DeepReadFlowStageProps {
  readonly entry: LibraryEntry;
  readonly paragraphs: ReadonlyArray<PaperParagraphBlock>;
  readonly sections: ReadonlyArray<ReadingSection>;
  readonly activeKey: string | null;
  readonly persistedByAnchor: ReadonlyMap<string, LibraryReadingParagraphContract>;
  readonly highlightDensity: HighlightDensity;
  readonly depthMode: ReadingDepthMode;
  readonly zoomPct: number;
  readonly canWrite: boolean;
  readonly initialOffset?: number | undefined;
  readonly onSelectParagraph: (block: PaperParagraphBlock) => void;
  readonly onToggleHighlight: (block: PaperParagraphBlock, next: boolean) => void;
  readonly onToggleMarked: (block: PaperParagraphBlock, next: boolean) => void;
  readonly onAnalyzeParagraph: (block: PaperParagraphBlock) => void;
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
  zoomPct,
  canWrite,
  initialOffset,
  onSelectParagraph,
  onToggleHighlight,
  onToggleMarked,
  onAnalyzeParagraph,
  onAskParagraph,
  onPersistOffset,
  onStageHeightChange,
}: DeepReadFlowStageProps) {
  const gt = useGT();
  const containerRef = useRef<HTMLDivElement | null>(null);
  const [outlineOpen, setOutlineOpen] = useState(sections.length > 1);
  const restoredForRef = useRef<string | null>(null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- observes the flow stage container DOM height for margin card alignment
  useEffect(() => {
    const el = containerRef.current;
    if (!el || !onStageHeightChange) return;
    const report = () => onStageHeightChange(Math.max(720, el.offsetHeight));
    report();
    return observeResize(el, report);
  }, [onStageHeightChange]);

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

  const fontScale = Math.max(0.8, Math.min(1.6, zoomPct / 100));

  const computeOffsetUpTo = (targetKey: string): number => {
    let chars = 0;
    for (const block of paragraphs) {
      if (block.key === targetKey) break;
      chars += block.text.length + 2;
    }
    return chars;
  };

  return (
    <div
      ref={containerRef}
      data-testid="deepread-flow-stage"
      className="w-[min(740px,92vw)] shrink-0 rounded-xl border border-border/75 bg-card p-6 shadow-xs sm:p-8"
      style={{ fontSize: `${Math.round(15 * fontScale)}px` }}
    >
      <header className="mb-6 space-y-2.5 border-b border-border/65 pb-5">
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

        <h1 className="text-xl leading-snug font-semibold tracking-tight text-foreground sm:text-2xl">
          {entry.title}
        </h1>
      </header>

      {outlineOpen && sections.length > 0 ? (
        <nav
          aria-label={gt("Article section outline")}
          className="mb-6 rounded-lg border border-border/60 bg-muted/25 p-3 text-xs"
        >
          <div className="mb-1.5 font-medium text-muted-foreground">
            <T>
              Sections (<Var>{sections.length}</Var>)
            </T>
          </div>
          <div className="flex flex-wrap gap-1.5">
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
                className="rounded-md border border-border/60 bg-background/80 px-2 py-1 text-left text-muted-foreground transition hover:border-primary/40 hover:text-foreground"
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
                  data-flow-block-key={block.key}
                  className="pt-4 text-lg font-semibold tracking-tight text-foreground"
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
    </div>
  );
}
