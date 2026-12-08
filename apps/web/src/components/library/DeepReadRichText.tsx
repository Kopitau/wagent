import { alignParagraphSentences, type ReadingViewMode } from "@t3tools/research-library/reader";
import { T, useGT } from "gt-react";
import katex from "katex";
import "katex/dist/katex.min.css";
import { BotIcon, CheckIcon, Code2Icon, CopyIcon, ImageIcon, XIcon } from "lucide-react";
import { useEffect, useState } from "react";

import { Button } from "~/components/ui/button";
import { cn } from "~/lib/utils";

export type DeepReadMediaPayload =
  | { readonly kind: "formula"; readonly latex: string }
  | {
      readonly kind: "table";
      readonly headers: ReadonlyArray<string>;
      readonly rows: ReadonlyArray<ReadonlyArray<string>>;
      readonly markdown: string;
    }
  | { readonly kind: "image"; readonly src: string; readonly alt: string };

export type InlineSegment =
  | { readonly type: "text"; readonly value: string }
  | { readonly type: "math"; readonly latex: string; readonly display: boolean }
  | { readonly type: "code"; readonly value: string }
  | { readonly type: "image"; readonly alt: string; readonly src: string }
  | {
      readonly type: "ref";
      readonly label: string;
      readonly kind: "eq" | "fig" | "cite";
      readonly num: string;
    };

export type RichBlockNode =
  | { readonly type: "paragraph"; readonly text: string }
  | { readonly type: "displayMath"; readonly latex: string }
  | {
      readonly type: "table";
      readonly headers: ReadonlyArray<string>;
      readonly rows: ReadonlyArray<ReadonlyArray<string>>;
      readonly markdown: string;
    }
  | { readonly type: "codeBlock"; readonly lang: string; readonly code: string }
  | { readonly type: "image"; readonly alt: string; readonly src: string };

const PROTECTED_ABBR =
  /\b(?:Eq|Eqs|Fig|Figs|Ref|Refs|Vol|No|Sec|Ch|Chap|App|Dr|Mr|Mrs|Prof|vs|etc|al|cf|p|pp|e\.g|i\.e)\.$/iu;

const INLINE_REF_RE =
  /((?:式|方程|Eq\.?|Equation)\s*\(?\d+(?:\.\d+)*[a-z]?\)?|(?:图|表|Fig\.?|Figure|Table)\s*\d+(?:\.\d+)*|\[\d{1,3}\])/gu;

const IMAGE_MIME_BY_EXT: Readonly<Record<string, string>> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  svg: "image/svg+xml",
  avif: "image/avif",
};

function normalizeZipPath(rawPath: string): string {
  const parts: string[] = [];
  for (const seg of rawPath.replace(/\\/gu, "/").replace(/^\/+/u, "").split("/")) {
    if (!seg || seg === ".") continue;
    if (seg === "..") {
      parts.pop();
      continue;
    }
    parts.push(seg);
  }
  return parts.join("/");
}

/**
 * Unpacks image assets from an in-memory EPUB ZIP ArrayBuffer into browser Object URLs
 * so `epub-asset://...` Markdown images render natively and open in the fullscreen lightbox.
 */
export async function extractEpubAssetBlobUrls(
  epubBuffer: ArrayBuffer,
): Promise<ReadonlyMap<string, string>> {
  const view = new DataView(epubBuffer);
  const bytes = new Uint8Array(epubBuffer);
  const minEocd = 22;
  if (bytes.byteLength < minEocd || view.getUint32(0, true) !== 0x04034b50) {
    return new Map();
  }
  let eocdOffset = -1;
  const searchStart = Math.max(0, bytes.byteLength - (minEocd + 65535));
  for (let off = bytes.byteLength - minEocd; off >= searchStart; off -= 1) {
    if (view.getUint32(off, true) === 0x06054b50) {
      eocdOffset = off;
      break;
    }
  }
  if (eocdOffset < 0) return new Map();

  const totalEntries = view.getUint16(eocdOffset + 10, true);
  const cdSize = view.getUint32(eocdOffset + 12, true);
  const cdOffset = view.getUint32(eocdOffset + 16, true);
  if (cdOffset + cdSize > bytes.byteLength) return new Map();

  const decoder = new TextDecoder("utf-8");
  const out = new Map<string, string>();
  let cursor = cdOffset;
  const cdEnd = cdOffset + cdSize;

  for (let idx = 0; idx < totalEntries && cursor + 46 <= cdEnd; idx += 1) {
    if (view.getUint32(cursor, true) !== 0x02014b50) break;
    const method = view.getUint16(cursor + 10, true);
    const compSize = view.getUint32(cursor + 20, true);
    const nameLen = view.getUint16(cursor + 28, true);
    const extraLen = view.getUint16(cursor + 30, true);
    const commentLen = view.getUint16(cursor + 32, true);
    const localOff = view.getUint32(cursor + 42, true);
    const nameEnd = cursor + 46 + nameLen;
    if (nameEnd > cdEnd) break;
    const fileName = normalizeZipPath(decoder.decode(bytes.subarray(cursor + 46, nameEnd)));
    cursor = nameEnd + extraLen + commentLen;

    const ext = fileName.split(".").pop()?.toLowerCase() ?? "";
    const mime = IMAGE_MIME_BY_EXT[ext];
    if (!mime || (method !== 0 && method !== 8)) continue;
    if (localOff + 30 > bytes.byteLength || view.getUint32(localOff, true) !== 0x04034b50) continue;

    const localNameLen = view.getUint16(localOff + 26, true);
    const localExtraLen = view.getUint16(localOff + 28, true);
    const dataStart = localOff + 30 + localNameLen + localExtraLen;
    const dataEnd = dataStart + compSize;
    if (dataEnd > bytes.byteLength) continue;
    const slice = bytes.subarray(dataStart, dataEnd);

    try {
      let rawData: BlobPart;
      if (method === 0) {
        rawData = slice.slice();
      } else if (typeof DecompressionStream !== "undefined") {
        const ds = new DecompressionStream("deflate-raw");
        const stream = new Blob([slice.slice()]).stream().pipeThrough(ds);
        rawData = await new Response(stream).arrayBuffer();
      } else {
        continue;
      }
      const url = URL.createObjectURL(new Blob([rawData], { type: mime }));
      out.set(fileName, url);
    } catch {
      // Ignore malformed single image entry
    }
  }
  return out;
}

function toKeyedEntries<T>(
  items: ReadonlyArray<T>,
  prefix: string,
  sig: (item: T) => string,
): ReadonlyArray<{ readonly id: string; readonly item: T }> {
  const out: Array<{ readonly id: string; readonly item: T }> = [];
  let cursor = 0;
  for (const item of items) {
    const token = sig(item);
    out.push({ id: `${prefix}:${cursor}:${token.slice(0, 16)}`, item });
    cursor += token.length + 1;
  }
  return out;
}

export function extractFirstMediaFromText(
  text: string,
  resolveAssetUrl?: ((src: string) => string | null) | undefined,
): DeepReadMediaPayload | null {
  const nodes = parseRichBlockNodes(text);
  for (const node of nodes) {
    if (node.type === "displayMath") return { kind: "formula", latex: node.latex };
    if (node.type === "table") {
      return { kind: "table", headers: node.headers, rows: node.rows, markdown: node.markdown };
    }
    if (node.type === "image") {
      const resolved = resolveAssetUrl ? (resolveAssetUrl(node.src) ?? node.src) : node.src;
      return { kind: "image", src: resolved, alt: node.alt };
    }
  }
  const inlineMath = /(?<!\\)\$([^$\n]+?)\$(?!\d)/u.exec(text) ?? /\\\((.+?)\\\)/u.exec(text);
  if (inlineMath?.[1]?.trim() && !/^\s|\s$/u.test(inlineMath[1])) {
    return { kind: "formula", latex: inlineMath[1].trim() };
  }
  return null;
}

export function extractInlineReferences(text: string): ReadonlyArray<{
  readonly label: string;
  readonly kind: "eq" | "fig" | "cite";
  readonly num: string;
}> {
  const out: Array<{ label: string; kind: "eq" | "fig" | "cite"; num: string }> = [];
  const seen = new Set<string>();
  for (const m of text.matchAll(INLINE_REF_RE)) {
    const raw = m[0].trim();
    if (seen.has(raw)) continue;
    seen.add(raw);
    const numMatch = /(\d+(?:\.\d+)*[a-z]?)/iu.exec(raw);
    const num = numMatch?.[1] ?? raw;
    const kind: "eq" | "fig" | "cite" = raw.startsWith("[")
      ? "cite"
      : /^(?:图|表|Fig|Table)/iu.test(raw)
        ? "fig"
        : "eq";
    out.push({ label: raw, kind, num });
  }
  return out;
}

/** Split academic English/Chinese text into individual sentences while protecting inline math & abbreviations. */
export function splitAcademicSentences(text: string): ReadonlyArray<string> {
  const masks: string[] = [];
  const masked = text
    .replace(/\$\$[\s\S]+?\$\$|\\\[[\s\S]+?\\\]|\$[^$\n]+\$|\\\([\s\S]+?\\\)|`[^`\n]+`/gu, (m) => {
      const idx = masks.length;
      masks.push(m);
      return `@@DRMASK_${idx}@@`;
    })
    .replace(/\s+/gu, " ")
    .trim();

  if (!masked) return [];
  const restore = (s: string) => s.replace(/@@DRMASK_(\d+)@@/gu, (_, i) => masks[Number(i)] ?? "");

  const parts: string[] = [];
  let start = 0;
  for (let i = 0; i < masked.length; i += 1) {
    const ch = masked[i]!;
    const next = masked[i + 1] ?? "";
    if (ch === "。" || ch === "！" || ch === "？" || ch === "；") {
      let end = i + 1;
      while (end < masked.length && /[”’）)】》」』"')]/.test(masked[end]!)) end += 1;
      const piece = restore(masked.slice(start, end).trim());
      if (piece) parts.push(piece);
      start = end;
      i = end - 1;
      continue;
    }
    if ((ch === "." || ch === "!" || ch === "?" || ch === ";") && /\s/u.test(next)) {
      const prev = masked[i - 1] ?? "";
      if (ch === "." && /\d/u.test(prev) && /\d/u.test(next)) continue;
      const cand = restore(masked.slice(start, i + 1).trim());
      if (ch === "." && (PROTECTED_ABBR.test(cand) || /\b[A-Z]\.$/u.test(cand))) continue;
      let end = i + 1;
      while (end < masked.length && /["')\]}]/u.test(masked[end]!)) end += 1;
      const piece = restore(masked.slice(start, end).trim());
      if (piece) parts.push(piece);
      start = end;
      while (start < masked.length && /\s/u.test(masked[start]!)) start += 1;
      i = start - 1;
    }
  }
  const tail = restore(masked.slice(start).trim());
  if (tail) parts.push(tail);
  return parts.length > 1 ? parts : [text];
}

function splitUnescapedPipeRow(line: string): ReadonlyArray<string> {
  const trimmed = line
    .trim()
    .replace(/^\|/u, "")
    .replace(/(?<!\\)\|$/u, "");
  return trimmed.split(/(?<!\\)\|/u).map((c) => c.trim().replace(/\\\|/gu, "|"));
}

function parseTableBlock(lines: ReadonlyArray<string>): RichBlockNode | null {
  if (lines.length < 2) return null;
  const hasLeadingPipe = lines[0]!.trim().startsWith("|");
  const hasUnescapedPipe = /(?<!\\)\|/u.test(lines[0]!);
  if (!hasUnescapedPipe) return null;
  const sepCells = splitUnescapedPipeRow(lines[1]!);
  if (sepCells.length === 0 || (!hasLeadingPipe && sepCells.length < 2)) return null;
  if (!sepCells.every((c) => /^:?-{2,}:?$/u.test(c))) return null;
  const headers = splitUnescapedPipeRow(lines[0]!);
  if (headers.length !== sepCells.length) return null;
  const rows = lines
    .slice(2)
    .filter((l) => l.trim().length > 0)
    .map((l) => {
      const cells = [...splitUnescapedPipeRow(l)];
      while (cells.length < headers.length) cells.push("");
      return cells.slice(0, headers.length);
    });
  return {
    type: "table",
    headers,
    rows,
    markdown: lines.join("\n"),
  };
}

export function parseRichBlockNodes(rawText: string): ReadonlyArray<RichBlockNode> {
  const text = rawText.trim();
  if (!text) return [];

  const fenceMatch = /^```([a-zA-Z0-9_-]*)\n([\s\S]*?)```$/u.exec(text);
  if (fenceMatch) {
    return [{ type: "codeBlock", lang: fenceMatch[1] ?? "", code: fenceMatch[2] ?? "" }];
  }

  const imgMatch = /^!\[([^\]]*)\]\(([^)\s]+)\)$/u.exec(text);
  if (imgMatch) {
    return [{ type: "image", alt: imgMatch[1] ?? "", src: imgMatch[2] ?? "" }];
  }

  const lines = text.split("\n");
  if (lines.length >= 2 && lines[1]!.includes("--") && /(?<!\\)\|/u.test(lines[0]!)) {
    const tbl = parseTableBlock(lines);
    if (tbl) return [tbl];
  }

  const out: RichBlockNode[] = [];
  const displayRe = /\$\$([\s\S]+?)\$\$|\\\[([\s\S]+?)\\\]/gu;
  let lastIdx = 0;
  for (const m of text.matchAll(displayRe)) {
    const idx = m.index ?? 0;
    if (idx > lastIdx) {
      const before = text.slice(lastIdx, idx).trim();
      if (before) out.push({ type: "paragraph", text: before });
    }
    const latex = (m[1] ?? m[2] ?? "").trim();
    if (latex) out.push({ type: "displayMath", latex });
    lastIdx = idx + m[0].length;
  }
  const rest = text.slice(lastIdx).trim();
  if (rest) out.push({ type: "paragraph", text: rest });
  return out.length > 0 ? out : [{ type: "paragraph", text }];
}

function tokenizeTextWithRefs(plain: string): ReadonlyArray<InlineSegment> {
  const out: InlineSegment[] = [];
  let last = 0;
  for (const m of plain.matchAll(INLINE_REF_RE)) {
    const idx = m.index ?? 0;
    if (idx > last) out.push({ type: "text", value: plain.slice(last, idx) });
    const raw = m[0];
    const numMatch = /(\d+(?:\.\d+)*[a-z]?)/iu.exec(raw);
    const num = numMatch?.[1] ?? raw;
    const kind: "eq" | "fig" | "cite" = raw.startsWith("[")
      ? "cite"
      : /^(?:图|表|Fig|Table)/iu.test(raw)
        ? "fig"
        : "eq";
    out.push({ type: "ref", label: raw, kind, num });
    last = idx + raw.length;
  }
  if (last < plain.length) out.push({ type: "text", value: plain.slice(last) });
  return out;
}

export function tokenizeInlineMathAndRefs(text: string): ReadonlyArray<InlineSegment> {
  const out: InlineSegment[] = [];
  const tokenRe =
    /!\[([^\]]*)\]\(([^)\s]+)\)|`([^`\n]+)`|(?<!\\)\$([^$\n]+?)(?<!\\)\$(?!\d)|\\\(([\s\S]+?)\\\)/gu;
  let last = 0;
  for (const m of text.matchAll(tokenRe)) {
    const idx = m.index ?? 0;
    if (m[4] !== undefined) {
      const inner = m[4];
      if (/^\s|\s$/u.test(inner)) {
        continue;
      }
    }
    if (idx > last) {
      out.push(...tokenizeTextWithRefs(text.slice(last, idx)));
    }
    if (m[2] !== undefined) {
      out.push({ type: "image", alt: m[1] ?? "", src: m[2] });
    } else if (m[3] !== undefined) {
      out.push({ type: "code", value: m[3] });
    } else {
      const latex = (m[4] ?? m[5] ?? "").trim();
      if (latex) out.push({ type: "math", latex, display: false });
      else out.push({ type: "text", value: m[0] });
    }
    last = idx + m[0].length;
  }
  if (last < text.length) {
    out.push(...tokenizeTextWithRefs(text.slice(last)));
  }
  return out;
}

function renderKatexSafe(latex: string, displayMode: boolean): string {
  try {
    return katex.renderToString(latex, {
      displayMode,
      throwOnError: false,
      trust: false,
      strict: "ignore",
    });
  } catch {
    return latex;
  }
}

function blockNodeSignature(node: RichBlockNode): string {
  switch (node.type) {
    case "displayMath":
      return `dm:${node.latex}`;
    case "table":
      return `tbl:${node.markdown}`;
    case "codeBlock":
      return `code:${node.code}`;
    case "image":
      return `img:${node.src}`;
    case "paragraph":
      return `p:${node.text}`;
  }
}

function inlineSegmentSignature(seg: InlineSegment): string {
  switch (seg.type) {
    case "text":
      return `t:${seg.value}`;
    case "code":
      return `c:${seg.value}`;
    case "image":
      return `i:${seg.src}`;
    case "ref":
      return `r:${seg.label}`;
    case "math":
      return `m:${seg.latex}`;
  }
}

export function DeepReadRichText({
  text,
  splitBySentence = false,
  interactiveSentences,
  hoveredSentenceIndex = null,
  onHoverSentence,
  resolveAssetUrl,
  onPreviewMedia,
  onClickReference,
}: {
  readonly text: string;
  readonly splitBySentence?: boolean;
  readonly interactiveSentences?: ReadonlyArray<string> | undefined;
  readonly hoveredSentenceIndex?: number | null | undefined;
  readonly onHoverSentence?: ((index: number | null) => void) | undefined;
  readonly resolveAssetUrl?: ((src: string) => string | null) | undefined;
  readonly onPreviewMedia?: ((media: DeepReadMediaPayload) => void) | undefined;
  readonly onClickReference?:
    | ((ref: {
        readonly label: string;
        readonly kind: "eq" | "fig" | "cite";
        readonly num: string;
      }) => void)
    | undefined;
}) {
  const gt = useGT();
  if (interactiveSentences && interactiveSentences.length > 0) {
    const keyed = toKeyedEntries(interactiveSentences, "psent", (s) => s);
    return (
      <div
        className={cn(
          "text-foreground/92 leading-relaxed",
          splitBySentence ? "space-y-1.5" : undefined,
        )}
      >
        {keyed.map(({ id, item }, idx) => {
          const isHovered = hoveredSentenceIndex === idx;
          return (
            <span
              key={id}
              data-parallel-sentence={idx}
              onPointerEnter={() => onHoverSentence?.(idx)}
              onPointerLeave={() => onHoverSentence?.(null)}
              className={cn(
                splitBySentence
                  ? "block rounded-sm border-l-2 border-primary/35 pl-2.5 transition-colors"
                  : "inline rounded-xs transition-colors",
                isHovered && "bg-primary/15 text-foreground",
              )}
            >
              <InlineRuns
                text={item}
                resolveAssetUrl={resolveAssetUrl}
                onPreviewMedia={onPreviewMedia}
                onClickReference={onClickReference}
              />
              {splitBySentence ? null : " "}
            </span>
          );
        })}
      </div>
    );
  }
  const keyedNodes = toKeyedEntries(parseRichBlockNodes(text), "node", blockNodeSignature);

  return (
    <div className="space-y-2.5 text-foreground/92">
      {keyedNodes.map(({ id, item: node }) => {
        if (node.type === "displayMath") {
          const html = renderKatexSafe(node.latex, true);
          return (
            <button
              key={id}
              type="button"
              aria-label={gt("Inspect formula")}
              onClick={(e) => {
                if (!onPreviewMedia) return;
                e.stopPropagation();
                onPreviewMedia({ kind: "formula", latex: node.latex });
              }}
              className="block w-full cursor-zoom-in overflow-x-auto rounded-md px-2 py-1.5 text-center transition hover:bg-muted/50"
              dangerouslySetInnerHTML={{ __html: html }}
            />
          );
        }

        if (node.type === "table") {
          const keyedHeaders = toKeyedEntries(node.headers, "th", (h) => h);
          const keyedRows = toKeyedEntries(node.rows, "tr", (r) => r.join("|"));
          return (
            <div
              key={id}
              className="overflow-x-auto rounded-lg border border-border/75 bg-background/60"
              onClick={(e) => {
                if (!onPreviewMedia) return;
                e.stopPropagation();
                onPreviewMedia({
                  kind: "table",
                  headers: node.headers,
                  rows: node.rows,
                  markdown: node.markdown,
                });
              }}
            >
              <table className="w-full border-collapse text-left text-xs">
                <thead>
                  <tr className="border-b border-border/70 bg-muted/45">
                    {keyedHeaders.map((header) => (
                      <th key={header.id} className="px-2.5 py-1.5 font-semibold">
                        <InlineRuns
                          text={header.item}
                          resolveAssetUrl={resolveAssetUrl}
                          onPreviewMedia={onPreviewMedia}
                          onClickReference={onClickReference}
                        />
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {keyedRows.map((row) => {
                    const keyedCells = toKeyedEntries(row.item, `${row.id}:td`, (c) => c);
                    return (
                      <tr key={row.id} className="border-b border-border/40 last:border-b-0">
                        {keyedCells.map((cell) => (
                          <td key={cell.id} className="px-2.5 py-1.5 align-top">
                            <InlineRuns
                              text={cell.item}
                              resolveAssetUrl={resolveAssetUrl}
                              onPreviewMedia={onPreviewMedia}
                              onClickReference={onClickReference}
                            />
                          </td>
                        ))}
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          );
        }

        if (node.type === "codeBlock") {
          return (
            <pre
              key={id}
              className="overflow-x-auto rounded-lg border border-border/70 bg-muted/40 p-3 font-mono text-xs leading-relaxed"
            >
              <code>{node.code}</code>
            </pre>
          );
        }

        if (node.type === "image") {
          const resolvedSrc = resolveAssetUrl ? resolveAssetUrl(node.src) : node.src;
          if (!resolvedSrc || resolvedSrc.startsWith("epub-asset://")) {
            return (
              <div
                key={id}
                className="my-2 flex items-center gap-2 rounded-md border border-border/60 bg-muted/30 px-3 py-2 text-xs text-muted-foreground"
              >
                <ImageIcon className="size-3.5 shrink-0" />
                <span>{node.alt || node.src.replace(/^epub-asset:\/\//u, "")}</span>
              </div>
            );
          }
          return (
            <figure key={id} className="my-2 flex flex-col items-center gap-1.5">
              <img
                src={resolvedSrc}
                alt={node.alt}
                onClick={(e) => {
                  if (!onPreviewMedia) return;
                  e.stopPropagation();
                  onPreviewMedia({ kind: "image", src: resolvedSrc, alt: node.alt });
                }}
                className="max-h-96 cursor-zoom-in rounded-md border border-border/60 bg-white p-1 object-contain"
              />
              {node.alt ? (
                <figcaption className="text-xs text-muted-foreground">{node.alt}</figcaption>
              ) : null}
            </figure>
          );
        }

        const sentences = splitBySentence ? splitAcademicSentences(node.text) : [node.text];
        const keyedSentences = toKeyedEntries(sentences, `${id}:s`, (s) => s);
        return (
          <div key={id} className={cn(splitBySentence ? "space-y-1.5" : undefined)}>
            {keyedSentences.map((sentence) => (
              <p
                key={sentence.id}
                className={cn(
                  "whitespace-pre-wrap leading-relaxed",
                  splitBySentence && "rounded-sm border-l-2 border-primary/35 pl-2.5",
                )}
              >
                <InlineRuns
                  text={sentence.item}
                  resolveAssetUrl={resolveAssetUrl}
                  onPreviewMedia={onPreviewMedia}
                  onClickReference={onClickReference}
                />
              </p>
            ))}
          </div>
        );
      })}
    </div>
  );
}

function InlineRuns({
  text,
  resolveAssetUrl,
  onPreviewMedia,
  onClickReference,
}: {
  readonly text: string;
  readonly resolveAssetUrl?: ((src: string) => string | null) | undefined;
  readonly onPreviewMedia?: ((media: DeepReadMediaPayload) => void) | undefined;
  readonly onClickReference?:
    | ((ref: {
        readonly label: string;
        readonly kind: "eq" | "fig" | "cite";
        readonly num: string;
      }) => void)
    | undefined;
}) {
  const keyedSegs = toKeyedEntries(tokenizeInlineMathAndRefs(text), "seg", inlineSegmentSignature);
  return (
    <>
      {keyedSegs.map(({ id, item: seg }) => {
        if (seg.type === "text") return <span key={id}>{seg.value}</span>;
        if (seg.type === "code") {
          return (
            <code key={id} className="rounded bg-muted px-1 py-0.5 font-mono text-sm">
              {seg.value}
            </code>
          );
        }
        if (seg.type === "image") {
          const resolvedSrc = resolveAssetUrl ? resolveAssetUrl(seg.src) : seg.src;
          if (!resolvedSrc || resolvedSrc.startsWith("epub-asset://")) {
            return (
              <span
                key={id}
                className="mx-1 inline-flex items-center gap-1 rounded border border-border/60 bg-muted/30 px-1.5 py-0.5 text-xs text-muted-foreground"
              >
                <ImageIcon className="size-3 shrink-0" />
                <span>{seg.alt || seg.src.replace(/^epub-asset:\/\//u, "")}</span>
              </span>
            );
          }
          return (
            <img
              key={id}
              src={resolvedSrc}
              alt={seg.alt}
              onClick={(e) => {
                if (!onPreviewMedia) return;
                e.stopPropagation();
                onPreviewMedia({ kind: "image", src: resolvedSrc, alt: seg.alt });
              }}
              className="my-1 inline-block max-h-24 cursor-zoom-in rounded border border-border/60 bg-white p-0.5 object-contain align-middle"
            />
          );
        }
        if (seg.type === "ref") {
          return (
            <button
              key={id}
              type="button"
              onClick={(e) => {
                if (!onClickReference) return;
                e.stopPropagation();
                onClickReference({ label: seg.label, kind: seg.kind, num: seg.num });
              }}
              className="mx-0.5 inline-flex items-baseline rounded bg-primary/10 px-1 text-sm font-medium text-primary underline decoration-primary/40 underline-offset-2 transition hover:bg-primary/20"
            >
              {seg.label}
            </button>
          );
        }
        const html = renderKatexSafe(seg.latex, false);
        return (
          <span
            key={id}
            onDoubleClick={(e) => {
              if (!onPreviewMedia) return;
              e.stopPropagation();
              onPreviewMedia({ kind: "formula", latex: seg.latex });
            }}
            className="inline-block cursor-pointer align-baseline"
            dangerouslySetInnerHTML={{ __html: html }}
          />
        );
      })}
    </>
  );
}

/**
 * Shared Original / Translation / Parallel paragraph renderer with responsive narrow stacking
 * and bidirectional sentence hover highlighting (degrading cleanly to group highlight when
 * source and translated sentences do not align 1-to-1).
 */
export function DeepReadParallelText({
  sourceText,
  translationText,
  readingViewMode = "original",
  stackedParallel = false,
  splitBySentence = false,
  resolveAssetUrl,
  onPreviewMedia,
  onClickReference,
}: {
  readonly sourceText: string;
  readonly translationText?: string | undefined;
  readonly readingViewMode?: ReadingViewMode | undefined;
  readonly stackedParallel?: boolean | undefined;
  readonly splitBySentence?: boolean | undefined;
  readonly resolveAssetUrl?: ((src: string) => string | null) | undefined;
  readonly onPreviewMedia?: ((media: DeepReadMediaPayload) => void) | undefined;
  readonly onClickReference?:
    | ((ref: {
        readonly label: string;
        readonly kind: "eq" | "fig" | "cite";
        readonly num: string;
      }) => void)
    | undefined;
}) {
  const [hoveredSentenceIndex, setHoveredSentenceIndex] = useState<number | null>(null);
  const [groupHovered, setGroupHovered] = useState(false);

  const hasTranslation = Boolean(translationText?.trim());
  if (readingViewMode === "original") {
    return (
      <DeepReadRichText
        text={sourceText}
        splitBySentence={splitBySentence}
        resolveAssetUrl={resolveAssetUrl}
        onPreviewMedia={onPreviewMedia}
        onClickReference={onClickReference}
      />
    );
  }

  if (readingViewMode === "translation") {
    if (!hasTranslation) {
      if (sourceText.trim().length < 16) {
        return (
          <DeepReadRichText
            text={sourceText}
            splitBySentence={splitBySentence}
            resolveAssetUrl={resolveAssetUrl}
            onPreviewMedia={onPreviewMedia}
            onClickReference={onClickReference}
          />
        );
      }
      return (
        <div className="space-y-1.5">
          <div className="text-foreground/70">
            <DeepReadRichText
              text={sourceText}
              splitBySentence={splitBySentence}
              resolveAssetUrl={resolveAssetUrl}
              onPreviewMedia={onPreviewMedia}
              onClickReference={onClickReference}
            />
          </div>
          <p className="text-xs italic text-muted-foreground">
            <T>Translation pending: click Translate page or AI on this paragraph.</T>
          </p>
        </div>
      );
    }
    return (
      <div data-deepread="translation-serif">
        <DeepReadRichText
          text={translationText!}
          splitBySentence={splitBySentence}
          resolveAssetUrl={resolveAssetUrl}
          onPreviewMedia={onPreviewMedia}
          onClickReference={onClickReference}
        />
      </div>
    );
  }

  if (!hasTranslation) {
    if (sourceText.trim().length < 16) {
      return (
        <DeepReadRichText
          text={sourceText}
          splitBySentence={splitBySentence}
          resolveAssetUrl={resolveAssetUrl}
          onPreviewMedia={onPreviewMedia}
          onClickReference={onClickReference}
        />
      );
    }
    return (
      <div
        className={cn("grid gap-4", stackedParallel ? "grid-cols-1" : "grid-cols-2")}
        data-deepread="parallel-block"
        data-parallel-layout={stackedParallel ? "stacked" : "side-by-side"}
      >
        <div className="min-w-0">
          <DeepReadRichText
            text={sourceText}
            splitBySentence={splitBySentence}
            resolveAssetUrl={resolveAssetUrl}
            onPreviewMedia={onPreviewMedia}
            onClickReference={onClickReference}
          />
        </div>
        <div
          className={cn(
            "min-w-0 border-border/50 text-xs italic text-muted-foreground",
            stackedParallel ? "border-t pt-2" : "border-l pl-4",
          )}
        >
          <T>Translation pending...</T>
        </div>
      </div>
    );
  }

  const alignment = alignParagraphSentences(sourceText, translationText!);
  return (
    <div
      className={cn("grid gap-3", stackedParallel ? "grid-cols-1" : "grid-cols-2")}
      data-deepread="parallel-block"
      data-parallel-layout={stackedParallel ? "stacked" : "side-by-side"}
    >
      <div
        className={cn(
          "min-w-0 rounded-md px-1.5 py-0.5 transition-colors",
          !alignment.aligned && groupHovered && "bg-primary/10",
        )}
        onPointerEnter={() => {
          if (!alignment.aligned) setGroupHovered(true);
        }}
        onPointerLeave={() => {
          if (!alignment.aligned) setGroupHovered(false);
          setHoveredSentenceIndex(null);
        }}
      >
        <DeepReadRichText
          text={sourceText}
          splitBySentence={splitBySentence}
          interactiveSentences={alignment.aligned ? alignment.sourceSentences : undefined}
          hoveredSentenceIndex={hoveredSentenceIndex}
          onHoverSentence={setHoveredSentenceIndex}
          resolveAssetUrl={resolveAssetUrl}
          onPreviewMedia={onPreviewMedia}
          onClickReference={onClickReference}
        />
      </div>
      <div
        className={cn(
          "min-w-0 rounded-md border-border/50 px-2 py-0.5 transition-colors",
          stackedParallel ? "border-t pt-2" : "border-l pl-3",
          !alignment.aligned && groupHovered && "bg-primary/10",
        )}
        data-deepread="translation-serif"
        onPointerEnter={() => {
          if (!alignment.aligned) setGroupHovered(true);
        }}
        onPointerLeave={() => {
          if (!alignment.aligned) setGroupHovered(false);
          setHoveredSentenceIndex(null);
        }}
      >
        <DeepReadRichText
          text={translationText!}
          splitBySentence={splitBySentence}
          interactiveSentences={alignment.aligned ? alignment.translationSentences : undefined}
          hoveredSentenceIndex={hoveredSentenceIndex}
          onHoverSentence={setHoveredSentenceIndex}
          resolveAssetUrl={resolveAssetUrl}
          onPreviewMedia={onPreviewMedia}
          onClickReference={onClickReference}
        />
      </div>
    </div>
  );
}

export function DeepReadMediaLightbox({
  media,
  resolveAssetUrl,
  onClose,
  onAskAi,
}: {
  readonly media: DeepReadMediaPayload;
  readonly resolveAssetUrl?: ((src: string) => string | null) | undefined;
  readonly onClose: () => void;
  readonly onAskAi?: ((prompt: string) => void) | undefined;
}) {
  const gt = useGT();
  const [showSource, setShowSource] = useState(false);
  const [copied, setCopied] = useState(false);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- closes the modal lightbox when Escape is pressed
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  const copy = (val: string) => {
    void navigator.clipboard?.writeText(val).then(() => {
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1600);
    });
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={gt("Media and formula preview")}
      data-testid="deepread-media-lightbox"
      className="fixed inset-0 z-50 flex flex-col bg-black/88 p-6 text-white backdrop-blur-xs"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="flex items-center justify-between pb-3">
        <span className="text-xs text-white/70">
          {media.kind === "formula" ? (
            <T>Formula Inspector · Esc to close</T>
          ) : media.kind === "table" ? (
            <T>Table Inspector · Copy Markdown or Ask AI</T>
          ) : media.alt ? (
            media.alt
          ) : (
            <T>Figure Inspector</T>
          )}
        </span>
        <Button size="icon-xs" variant="ghost" onClick={onClose} aria-label={gt("Close preview")}>
          <XIcon className="size-4 text-white" />
        </Button>
      </div>

      <div
        className="scrollbar-gutter-both flex min-h-0 flex-1 items-center justify-center overflow-auto"
        onClick={(e) => {
          if (e.target === e.currentTarget) onClose();
        }}
      >
        {media.kind === "formula" ? (
          <div className="w-full max-w-3xl space-y-4 rounded-xl border border-border bg-card p-6 text-card-foreground shadow-xl">
            <div
              className="overflow-x-auto py-4 text-center text-2xl text-card-foreground"
              dangerouslySetInnerHTML={{ __html: renderKatexSafe(media.latex, true) }}
            />
            {showSource ? (
              <pre className="overflow-x-auto rounded-lg border border-border bg-muted p-3 font-mono text-xs text-primary">
                {media.latex}
              </pre>
            ) : null}
          </div>
        ) : null}

        {media.kind === "table" ? (
          <div className="max-h-full w-full max-w-4xl overflow-auto rounded-xl border border-border bg-card p-5 text-card-foreground shadow-xl">
            <table className="w-full border-collapse text-left text-sm text-card-foreground">
              <thead>
                <tr className="border-b border-border/70 bg-muted/45">
                  {toKeyedEntries(media.headers, "mth", (h) => h).map((header) => (
                    <th key={header.id} className="px-3 py-2 font-semibold">
                      <InlineRuns text={header.item} resolveAssetUrl={resolveAssetUrl} />
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {toKeyedEntries(media.rows, "mtr", (r) => r.join("|")).map((row) => (
                  <tr key={row.id} className="border-b border-border/40 last:border-b-0">
                    {toKeyedEntries(row.item, `${row.id}:mtd`, (c) => c).map((cell) => (
                      <td key={cell.id} className="px-3 py-2">
                        <InlineRuns text={cell.item} resolveAssetUrl={resolveAssetUrl} />
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : null}

        {media.kind === "image" ? (
          <img
            src={media.src}
            alt={media.alt}
            className="max-h-full max-w-full rounded-lg bg-white p-2 object-contain shadow-xl"
          />
        ) : null}
      </div>

      <div className="flex flex-wrap items-center justify-center gap-2 pt-4">
        {media.kind === "formula" ? (
          <>
            <Button size="xs" variant="outline" onClick={() => setShowSource((v) => !v)}>
              <Code2Icon className="size-3.5" />
              {showSource ? <T>Hide LaTeX</T> : <T>Show LaTeX</T>}
            </Button>
            <Button size="xs" variant="outline" onClick={() => copy(`$$\n${media.latex}\n$$`)}>
              {copied ? <CheckIcon className="size-3.5" /> : <CopyIcon className="size-3.5" />}
              {copied ? <T>Copied</T> : <T>Copy LaTeX</T>}
            </Button>
            {onAskAi ? (
              <Button
                size="xs"
                onClick={() => {
                  onAskAi(
                    `/symbols 请拆解该公式每个符号的物理意义、单位量纲及推导背景：\n\n$$\n${media.latex}\n$$`,
                  );
                  onClose();
                }}
              >
                <BotIcon className="size-3.5" />
                <T>AI Symbol Breakdown</T>
              </Button>
            ) : null}
          </>
        ) : null}

        {media.kind === "table" ? (
          <>
            <Button size="xs" variant="outline" onClick={() => copy(media.markdown)}>
              {copied ? <CheckIcon className="size-3.5" /> : <CopyIcon className="size-3.5" />}
              {copied ? <T>Copied Markdown</T> : <T>Copy as Markdown</T>}
            </Button>
            {onAskAi ? (
              <Button
                size="xs"
                onClick={() => {
                  onAskAi(`请提炼并对比分析该表格的数据趋势与物理结论：\n\n${media.markdown}`);
                  onClose();
                }}
              >
                <BotIcon className="size-3.5" />
                <T>AI Table Analysis</T>
              </Button>
            ) : null}
          </>
        ) : null}
      </div>
    </div>
  );
}
