// @effect-diagnostics nodeBuiltinImport:off -- Pure non-Effect EPUB extractor reads ZIP/XML directly via node:fs, node:path, and node:zlib.
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeZlib from "node:zlib";

import { LibraryPdfExtractionError, LibraryValidationError } from "../errors.ts";
import {
  LIBRARY_MAX_BODY_CHARS,
  LIBRARY_PDF_MAX_EXTRACT_CHARS,
  type LibraryBookChapter,
  type LibraryEntryPage,
  type LibraryExtractedEpub,
} from "../types.ts";

const ZIP_LOCAL_FILE_MAGIC = 0x04034b50;
const ZIP_CENTRAL_DIR_MAGIC = 0x02014b50;
const ZIP_EOCD_MAGIC = 0x06054b50;
const MAX_ZIP_COMMENT_BYTES = 65_535;
const MAX_EPUB_ARCHIVE_ENTRIES = 2_000;
const MAX_EPUB_UNCOMPRESSED_BYTES = 64 * 1024 * 1024;
const MAX_CHAPTER_TEXT_CHARS = 180_000;

interface ZipCentralEntry {
  readonly fileName: string;
  readonly compressionMethod: number;
  readonly compressedSize: number;
  readonly uncompressedSize: number;
  readonly localHeaderOffset: number;
}

function normalizeArchivePath(rawPath: string): string {
  const forward = rawPath.replace(/\\/gu, "/").replace(/^\/+/u, "");
  const parts: string[] = [];
  for (const segment of forward.split("/")) {
    if (!segment || segment === ".") continue;
    if (segment === "..") {
      parts.pop();
      continue;
    }
    parts.push(segment);
  }
  return parts.join("/");
}

function findEndOfCentralDirectory(buf: Buffer): number {
  const minEocdSize = 22;
  if (buf.byteLength < minEocdSize) return -1;
  const searchStart = Math.max(0, buf.byteLength - (minEocdSize + MAX_ZIP_COMMENT_BYTES));
  for (let offset = buf.byteLength - minEocdSize; offset >= searchStart; offset -= 1) {
    if (buf.readUInt32LE(offset) === ZIP_EOCD_MAGIC) {
      return offset;
    }
  }
  return -1;
}

function parseZipEntries(buf: Buffer): Map<string, Buffer> {
  if (buf.byteLength < 4 || buf.readUInt32LE(0) !== ZIP_LOCAL_FILE_MAGIC) {
    throw new LibraryValidationError("file", "Uploaded file is not a valid EPUB archive.");
  }

  const eocdOffset = findEndOfCentralDirectory(buf);
  if (eocdOffset < 0) {
    throw new LibraryPdfExtractionError("EPUB archive is missing its ZIP central directory.");
  }

  const totalEntries = buf.readUInt16LE(eocdOffset + 10);
  const centralDirSize = buf.readUInt32LE(eocdOffset + 12);
  const centralDirOffset = buf.readUInt32LE(eocdOffset + 16);

  if (totalEntries > MAX_EPUB_ARCHIVE_ENTRIES) {
    throw new LibraryPdfExtractionError(
      `EPUB archive has too many entries (${totalEntries} > ${MAX_EPUB_ARCHIVE_ENTRIES}).`,
    );
  }
  if (centralDirOffset + centralDirSize > buf.byteLength) {
    throw new LibraryPdfExtractionError("EPUB central directory exceeds archive bounds.");
  }

  const directory: ZipCentralEntry[] = [];
  let cursor = centralDirOffset;
  const endCursor = centralDirOffset + centralDirSize;
  while (cursor + 46 <= endCursor && directory.length < totalEntries) {
    if (buf.readUInt32LE(cursor) !== ZIP_CENTRAL_DIR_MAGIC) {
      throw new LibraryPdfExtractionError("Corrupted EPUB ZIP central directory entry.");
    }
    const compressionMethod = buf.readUInt16LE(cursor + 10);
    const compressedSize = buf.readUInt32LE(cursor + 20);
    const uncompressedSize = buf.readUInt32LE(cursor + 24);
    const fileNameLen = buf.readUInt16LE(cursor + 28);
    const extraLen = buf.readUInt16LE(cursor + 30);
    const commentLen = buf.readUInt16LE(cursor + 32);
    const localHeaderOffset = buf.readUInt32LE(cursor + 42);
    const nameStart = cursor + 46;
    const nameEnd = nameStart + fileNameLen;
    if (nameEnd > endCursor) {
      throw new LibraryPdfExtractionError("Truncated EPUB central directory filename.");
    }
    const rawName = buf.subarray(nameStart, nameEnd).toString("utf8");
    const fileName = normalizeArchivePath(rawName);
    cursor = nameEnd + extraLen + commentLen;
    if (!fileName || rawName.endsWith("/")) continue;
    directory.push({
      fileName,
      compressionMethod,
      compressedSize,
      uncompressedSize,
      localHeaderOffset,
    });
  }

  let totalUncompressed = 0;
  const files = new Map<string, Buffer>();
  for (const entry of directory) {
    if (entry.uncompressedSize > MAX_EPUB_UNCOMPRESSED_BYTES) {
      throw new LibraryPdfExtractionError("EPUB entry exceeds safe uncompressed size limit.");
    }
    const localOffset = entry.localHeaderOffset;
    if (
      localOffset + 30 > buf.byteLength ||
      buf.readUInt32LE(localOffset) !== ZIP_LOCAL_FILE_MAGIC
    ) {
      throw new LibraryPdfExtractionError(`Invalid local header for EPUB entry ${entry.fileName}.`);
    }
    const localNameLen = buf.readUInt16LE(localOffset + 26);
    const localExtraLen = buf.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + localNameLen + localExtraLen;
    const dataEnd = dataStart + entry.compressedSize;
    if (dataEnd > buf.byteLength) {
      throw new LibraryPdfExtractionError(`Truncated compressed data for ${entry.fileName}.`);
    }
    const compressedSlice = buf.subarray(dataStart, dataEnd);
    const remainingBudget = MAX_EPUB_UNCOMPRESSED_BYTES - totalUncompressed;
    if (remainingBudget <= 0) {
      throw new LibraryPdfExtractionError("EPUB total uncompressed bytes exceed safe limit.");
    }

    let content: Buffer;
    if (entry.compressionMethod === 0) {
      if (compressedSlice.byteLength > remainingBudget) {
        throw new LibraryPdfExtractionError("EPUB total uncompressed bytes exceed safe limit.");
      }
      content = Buffer.from(compressedSlice);
    } else if (entry.compressionMethod === 8) {
      try {
        content = NodeZlib.inflateRawSync(compressedSlice, {
          maxOutputLength: remainingBudget,
        });
      } catch (error) {
        throw new LibraryPdfExtractionError(
          `Failed to decompress EPUB entry ${entry.fileName}: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    } else {
      continue;
    }

    totalUncompressed += content.byteLength;
    files.set(entry.fileName, content);
  }

  return files;
}

function decodeXmlEntities(input: string): string {
  return input
    .replace(/&#x([0-9a-fA-F]+);/gu, (_, hex: string) => {
      const code = Number.parseInt(hex, 16);
      return Number.isFinite(code) && code > 0 ? String.fromCodePoint(code) : "";
    })
    .replace(/&#([0-9]+);/gu, (_, dec: string) => {
      const code = Number.parseInt(dec, 10);
      return Number.isFinite(code) && code > 0 ? String.fromCodePoint(code) : "";
    })
    .replace(/&nbsp;/giu, " ")
    .replace(/&mdash;/giu, String.fromCodePoint(0x2014))
    .replace(/&ndash;/giu, String.fromCodePoint(0x2013))
    .replace(/&rsquo;/giu, "’")
    .replace(/&lsquo;/giu, "‘")
    .replace(/&rdquo;/giu, "”")
    .replace(/&ldquo;/giu, "“")
    .replace(/&hellip;/giu, "…")
    .replace(/&quot;/giu, '"')
    .replace(/&apos;/giu, "'")
    .replace(/&lt;/giu, "<")
    .replace(/&gt;/giu, ">")
    .replace(/&amp;/giu, "&");
}

function extractXmlAttr(tagText: string, attrName: string): string | null {
  const pattern = new RegExp(`\\b${attrName}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, "iu");
  const match = pattern.exec(tagText);
  if (!match) return null;
  return decodeXmlEntities((match[1] ?? match[2] ?? "").trim());
}

function resolveRelativeArchiveHref(baseDir: string, rawHref: string): string {
  const withoutFragment = rawHref.split("#")[0] ?? rawHref;
  let decoded = withoutFragment;
  try {
    decoded = decodeURIComponent(withoutFragment);
  } catch {
    // Keep raw path when percent-encoding is malformed.
  }
  if (!baseDir) return normalizeArchivePath(decoded);
  return normalizeArchivePath(NodePath.posix.join(baseDir, decoded));
}

function parseNcxLabels(ncxXml: string, ncxDir: string): Map<string, string> {
  const labels = new Map<string, string>();
  const navPointRegex =
    /<navPoint\b[\s\S]*?<navLabel[\s\S]*?<text[^>]*>([\s\S]*?)<\/text>[\s\S]*?<content\b([^>]*?)\/?>/giu;
  let match: RegExpExecArray | null;
  while ((match = navPointRegex.exec(ncxXml)) !== null) {
    const rawText = decodeXmlEntities((match[1] ?? "").replace(/<[^>]+>/gu, ""))
      .replace(/\s+/gu, " ")
      .trim();
    const src = extractXmlAttr(match[2] ?? "", "src");
    if (rawText && src) {
      const key = resolveRelativeArchiveHref(ncxDir, src);
      if (!labels.has(key)) {
        labels.set(key, rawText);
      }
    }
  }
  return labels;
}

function parseNavXhtmlLabels(navXml: string, navDir: string): Map<string, string> {
  const labels = new Map<string, string>();
  const anchorRegex = /<a\b([^>]*)>([\s\S]*?)<\/a>/giu;
  let match: RegExpExecArray | null;
  while ((match = anchorRegex.exec(navXml)) !== null) {
    const href = extractXmlAttr(match[1] ?? "", "href");
    const rawText = decodeXmlEntities((match[2] ?? "").replace(/<[^>]+>/gu, ""))
      .replace(/\s+/gu, " ")
      .trim();
    if (rawText && href) {
      const key = resolveRelativeArchiveHref(navDir, href);
      if (!labels.has(key)) {
        labels.set(key, rawText);
      }
    }
  }
  return labels;
}

function cleanInlineCellText(rawHtml: string, chapterDir: string): string {
  const withInlineImages = rawHtml.replace(/<img\b([^>]*?)\/?>/giu, (_, attrs: string) => {
    const srcAttr = extractXmlAttr(attrs, "src");
    const mdSrc = srcAttr ? resolveImgMarkdownSrc(chapterDir, srcAttr) : null;
    if (!mdSrc) return "";
    const altAttr = (extractXmlAttr(attrs, "alt") ?? "").replace(/[[\]\r\n|]+/gu, " ").trim();
    return ` ![${altAttr}](${mdSrc}) `;
  });
  const withoutTags = withInlineImages.replace(/<br\s*\/?>/giu, " ").replace(/<[^>]+>/gu, "");
  return decodeXmlEntities(withoutTags).replace(/\s+/gu, " ").trim().replace(/\|/gu, "\\|");
}

function htmlTableToMarkdownBlock(tableInnerHtml: string, chapterDir: string): string {
  const rows: string[][] = [];
  const trRegex = /<tr\b[^>]*>([\s\S]*?)<\/tr>/giu;
  let trMatch: RegExpExecArray | null;
  while ((trMatch = trRegex.exec(tableInnerHtml)) !== null) {
    const rowHtml = trMatch[1] ?? "";
    const cells: string[] = [];
    const cellRegex = /<(?:th|td)\b[^>]*>([\s\S]*?)<\/(?:th|td)>/giu;
    let cellMatch: RegExpExecArray | null;
    while ((cellMatch = cellRegex.exec(rowHtml)) !== null) {
      cells.push(cleanInlineCellText(cellMatch[1] ?? "", chapterDir));
    }
    if (cells.some((c) => c.length > 0)) {
      rows.push(cells);
    }
  }
  if (rows.length === 0) return "";
  const colCount = Math.max(...rows.map((r) => r.length));
  if (colCount === 0) return "";
  const padRow = (r: ReadonlyArray<string>) => {
    const padded = [...r];
    while (padded.length < colCount) padded.push("");
    return `| ${padded.join(" | ")} |`;
  };
  const headerLine = padRow(rows[0]!);
  const sepLine = `| ${Array.from({ length: colCount }, () => "---").join(" | ")} |`;
  const bodyLines = rows.slice(1).map(padRow);
  return `\n\n${[headerLine, sepLine, ...bodyLines].join("\n")}\n\n`;
}

function resolveImgMarkdownSrc(chapterDir: string, rawSrc: string): string | null {
  const trimmed = rawSrc.trim();
  if (!trimmed) return null;
  if (/^(?:https?:\/\/|data:image\/)/iu.test(trimmed)) {
    return trimmed.replace(/\s+/gu, "%20");
  }
  const resolved = resolveRelativeArchiveHref(chapterDir, trimmed);
  if (!resolved) return null;
  return `epub-asset://${resolved.replace(/\s+/gu, "%20")}`;
}

function extractChapterTitleAndText(
  xhtml: string,
  chapterDir = "",
): {
  readonly headingTitle: string | null;
  readonly text: string;
} {
  const stripped = xhtml
    .replace(/<!--[\s\S]*?-->/gu, "")
    .replace(/<(script|style|svg|head)\b[^>]*>[\s\S]*?<\/\1>/giu, "");

  let headingTitle: string | null = null;
  const headingMatch = /<(h1|h2|h3)\b[^>]*>([\s\S]*?)<\/\1>/iu.exec(stripped);
  if (headingMatch?.[2]) {
    const candidate = decodeXmlEntities(headingMatch[2].replace(/<[^>]+>/gu, ""))
      .replace(/\s+/gu, " ")
      .trim();
    if (candidate.length > 0) {
      headingTitle = candidate.slice(0, 240);
    }
  }
  if (!headingTitle) {
    const titleMatch = /<title\b[^>]*>([\s\S]*?)<\/title>/iu.exec(xhtml);
    if (titleMatch?.[1]) {
      const candidate = decodeXmlEntities(titleMatch[1].replace(/<[^>]+>/gu, ""))
        .replace(/\s+/gu, " ")
        .trim();
      if (candidate.length > 0) {
        headingTitle = candidate.slice(0, 240);
      }
    }
  }

  // Protect converted Markdown image & pipe-table blocks with placeholders before stripping remaining HTML tags
  const preservedBlocks: string[] = [];
  const stashBlock = (blockMd: string): string => {
    const idx = preservedBlocks.length;
    preservedBlocks.push(blockMd);
    return `\n\n@@EPUBMD_BLOCK_${idx}@@\n\n`;
  };

  // Convert HTML tables FIRST (preserving any <img> inside table cells as inline ![alt](epub-asset://...)),
  // then convert standalone <figure> and <img> elements.
  const withFiguresAndTables = stripped
    .replace(/<table\b[^>]*>([\s\S]*?)<\/table>/giu, (_, tableInner: string) => {
      const mdTable = htmlTableToMarkdownBlock(tableInner, chapterDir).trim();
      return mdTable ? stashBlock(mdTable) : "";
    })
    .replace(/<figure\b[^>]*>([\s\S]*?)<\/figure>/giu, (full, inner: string) => {
      const imgMatches = [...inner.matchAll(/<img\b([^>]*?)\/?>/giu)];
      if (imgMatches.length === 0) return full;
      const capMatch = /<figcaption\b[^>]*>([\s\S]*?)<\/figcaption>/iu.exec(inner);
      const capText = capMatch?.[1]
        ? decodeXmlEntities(capMatch[1].replace(/<[^>]+>/gu, ""))
            .replace(/\s+/gu, " ")
            .trim()
        : "";
      const blocks: string[] = [];
      for (const m of imgMatches) {
        const srcAttr = extractXmlAttr(m[1] ?? "", "src");
        const mdSrc = srcAttr ? resolveImgMarkdownSrc(chapterDir, srcAttr) : null;
        if (!mdSrc) continue;
        const altAttr = (extractXmlAttr(m[1] ?? "", "alt") ?? "").trim();
        const finalAlt = (altAttr || capText).replace(/[[\]\r\n]+/gu, " ").trim();
        blocks.push(stashBlock(`![${finalAlt}](${mdSrc})`));
      }
      return blocks.length > 0 ? blocks.join("\n\n") : full;
    })
    .replace(/<img\b([^>]*?)\/?>/giu, (_, attrs: string) => {
      const srcAttr = extractXmlAttr(attrs, "src");
      const mdSrc = srcAttr ? resolveImgMarkdownSrc(chapterDir, srcAttr) : null;
      if (!mdSrc) return "";
      const altAttr = (extractXmlAttr(attrs, "alt") ?? "").replace(/[[\]\r\n]+/gu, " ").trim();
      return stashBlock(`![${altAttr}](${mdSrc})`);
    });

  const withMarkdownBlocks = withFiguresAndTables
    .replace(/<h1\b[^>]*>([\s\S]*?)<\/h1>/giu, "\n\n# $1\n\n")
    .replace(/<h2\b[^>]*>([\s\S]*?)<\/h2>/giu, "\n\n## $1\n\n")
    .replace(/<h3\b[^>]*>([\s\S]*?)<\/h3>/giu, "\n\n### $1\n\n")
    .replace(/<li\b[^>]*>([\s\S]*?)<\/li>/giu, "\n- $1\n")
    .replace(/<br\s*\/?>/giu, "\n")
    .replace(/<\/(p|div|section|article|blockquote|pre|tr|ul|ol)>/giu, "\n\n")
    .replace(/<[^>]+>/gu, "");

  const decoded = decodeXmlEntities(withMarkdownBlocks)
    .replace(
      /@@EPUBMD_BLOCK_(\d+)@@/gu,
      (_, rawIdx: string) => preservedBlocks[Number(rawIdx)] ?? "",
    )
    .replace(/\u0000/gu, "")
    .replace(/[ \t]+\n/gu, "\n")
    .replace(/\n{3,}/gu, "\n\n")
    .trim();

  return {
    headingTitle,
    text: decoded.slice(0, MAX_CHAPTER_TEXT_CHARS),
  };
}

export function extractEpubFromBuffer(bytes: Buffer): LibraryExtractedEpub {
  const files = parseZipEntries(bytes);

  const containerBytes = files.get("META-INF/container.xml");
  if (!containerBytes) {
    throw new LibraryPdfExtractionError("EPUB archive is missing META-INF/container.xml.");
  }
  const containerXml = containerBytes.toString("utf8");
  const rootfileMatch = /<rootfile\b([^>]*?)\/?>/iu.exec(containerXml);
  const opfPathRaw = rootfileMatch ? extractXmlAttr(rootfileMatch[1] ?? "", "full-path") : null;
  if (!opfPathRaw) {
    throw new LibraryPdfExtractionError("EPUB container.xml is missing a rootfile full-path.");
  }

  const opfPath = normalizeArchivePath(opfPathRaw);
  const opfBytes = files.get(opfPath);
  if (!opfBytes) {
    throw new LibraryPdfExtractionError(`EPUB package document not found at ${opfPath}.`);
  }
  const opfXml = opfBytes.toString("utf8");
  const opfDir = NodePath.posix.dirname(opfPath) === "." ? "" : NodePath.posix.dirname(opfPath);

  const dcTitleMatch = /<(?:dc:)?title\b[^>]*>([\s\S]*?)<\/(?:dc:)?title>/iu.exec(opfXml);
  const packageTitle = dcTitleMatch?.[1]
    ? decodeXmlEntities(dcTitleMatch[1].replace(/<[^>]+>/gu, ""))
        .replace(/\s+/gu, " ")
        .trim()
    : null;

  const manifest = new Map<
    string,
    {
      readonly href: string;
      readonly resolvedPath: string;
      readonly mediaType: string;
      readonly properties: string;
    }
  >();
  const itemRegex = /<item\b([^>]*?)\/?>/giu;
  let itemMatch: RegExpExecArray | null;
  while ((itemMatch = itemRegex.exec(opfXml)) !== null) {
    const attrs = itemMatch[1] ?? "";
    const id = extractXmlAttr(attrs, "id");
    const href = extractXmlAttr(attrs, "href");
    if (!id || !href) continue;
    const mediaType = (extractXmlAttr(attrs, "media-type") ?? "").toLowerCase();
    const properties = extractXmlAttr(attrs, "properties") ?? "";
    manifest.set(id, {
      href,
      resolvedPath: resolveRelativeArchiveHref(opfDir, href),
      mediaType,
      properties,
    });
  }

  const tocLabels = new Map<string, string>();
  for (const item of manifest.values()) {
    if (item.properties.split(/\s+/u).includes("nav")) {
      const navBytes = files.get(item.resolvedPath);
      if (navBytes) {
        const navDir =
          NodePath.posix.dirname(item.resolvedPath) === "."
            ? ""
            : NodePath.posix.dirname(item.resolvedPath);
        for (const [k, v] of parseNavXhtmlLabels(navBytes.toString("utf8"), navDir)) {
          tocLabels.set(k, v);
        }
      }
    } else if (item.mediaType.includes("dtbncx")) {
      const ncxBytes = files.get(item.resolvedPath);
      if (ncxBytes) {
        const ncxDir =
          NodePath.posix.dirname(item.resolvedPath) === "."
            ? ""
            : NodePath.posix.dirname(item.resolvedPath);
        for (const [k, v] of parseNcxLabels(ncxBytes.toString("utf8"), ncxDir)) {
          if (!tocLabels.has(k)) tocLabels.set(k, v);
        }
      }
    }
  }

  const spineIds: string[] = [];
  const itemrefRegex = /<itemref\b([^>]*?)\/?>/giu;
  let itemrefMatch: RegExpExecArray | null;
  while ((itemrefMatch = itemrefRegex.exec(opfXml)) !== null) {
    const attrs = itemrefMatch[1] ?? "";
    const linear = (extractXmlAttr(attrs, "linear") ?? "yes").toLowerCase();
    if (linear === "no") continue;
    const idref = extractXmlAttr(attrs, "idref");
    if (idref) spineIds.push(idref);
  }

  const chapters: LibraryBookChapter[] = [];
  const pages: LibraryEntryPage[] = [];
  const bodyChunks: string[] = [];
  let totalChars = 0;

  const candidateItems =
    spineIds.length > 0
      ? spineIds
          .map((id) => manifest.get(id))
          .filter((item): item is NonNullable<typeof item> => item !== undefined)
      : [...manifest.values()].filter(
          (item) => item.mediaType.includes("html") || item.resolvedPath.endsWith(".xhtml"),
        );

  for (let spineIndex = 0; spineIndex < candidateItems.length; spineIndex += 1) {
    const item = candidateItems[spineIndex]!;
    if (item.properties.split(/\s+/u).includes("nav") && candidateItems.length > 1) {
      continue;
    }
    const rawBytes = files.get(item.resolvedPath);
    if (!rawBytes) continue;
    const chapterDir =
      NodePath.posix.dirname(item.resolvedPath) === "."
        ? ""
        : NodePath.posix.dirname(item.resolvedPath);
    const { headingTitle, text } = extractChapterTitleAndText(
      rawBytes.toString("utf8"),
      chapterDir,
    );
    if (text.trim().length === 0) continue;

    const chapterIndex = chapters.length + 1;
    const title = tocLabels.get(item.resolvedPath) ?? headingTitle ?? `Chapter ${chapterIndex}`;
    const cfi = `epubcfi(/6/${(spineIndex + 1) * 2}!)`;
    const remainingExtract = LIBRARY_PDF_MAX_EXTRACT_CHARS - totalChars;
    const clampedText =
      remainingExtract > 0 ? text.slice(0, remainingExtract) : text.slice(0, 2_000);
    const truncated = clampedText.length < text.length;
    totalChars += clampedText.length;

    chapters.push({
      chapterIndex,
      cfi,
      title: title.slice(0, 300),
      href: item.href.slice(0, 512),
      text: clampedText,
    });

    const pageText = clampedText.startsWith("#") ? clampedText : `# ${title}\n\n${clampedText}`;
    pages.push({
      physicalPage: chapterIndex,
      text: pageText,
      extractionStatus: truncated ? "truncated" : "ok",
    });

    if (bodyChunks.join("\n\n").length < LIBRARY_MAX_BODY_CHARS) {
      bodyChunks.push(pageText);
    }
  }

  if (chapters.length === 0) {
    throw new LibraryPdfExtractionError("EPUB archive contains no readable text chapters.");
  }

  return {
    pageCount: chapters.length,
    title: packageTitle && packageTitle.length > 0 ? packageTitle.slice(0, 300) : null,
    body: bodyChunks.join("\n\n").slice(0, LIBRARY_MAX_BODY_CHARS),
    pages,
    chapters,
  };
}

export async function extractEpubFromFile(filePath: string): Promise<LibraryExtractedEpub> {
  const bytes = await NodeFSP.readFile(filePath);
  return extractEpubFromBuffer(bytes);
}

function crc32(buf: Buffer): number {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.byteLength; i += 1) {
    crc ^= buf[i]!;
    for (let bit = 0; bit < 8; bit += 1) {
      crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

/**
 * Builds a standards-compliant uncompressed EPUB 3 buffer from chapters (used in tests and fixtures).
 */
export function buildMinimalEpubBuffer(spec: {
  readonly title: string;
  readonly chapters: ReadonlyArray<{ readonly title: string; readonly html: string }>;
}): Buffer {
  const escapeXml = (str: string) =>
    str
      .replace(/&/gu, "&amp;")
      .replace(/</gu, "&lt;")
      .replace(/>/gu, "&gt;")
      .replace(/"/gu, "&quot;");

  const entries: Array<{ readonly name: string; readonly data: Buffer }> = [
    {
      name: "mimetype",
      data: Buffer.from("application/epub+zip", "utf8"),
    },
    {
      name: "META-INF/container.xml",
      data: Buffer.from(
        `<?xml version="1.0" encoding="UTF-8"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
  <rootfiles>
    <rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/>
  </rootfiles>
</container>`,
        "utf8",
      ),
    },
  ];

  const manifestLines: string[] = [];
  const spineLines: string[] = [];
  spec.chapters.forEach((chapter, idx) => {
    const id = `ch${idx + 1}`;
    const href = `chapter-${idx + 1}.xhtml`;
    manifestLines.push(`    <item id="${id}" href="${href}" media-type="application/xhtml+xml"/>`);
    spineLines.push(`    <itemref idref="${id}"/>`);
    entries.push({
      name: `OEBPS/${href}`,
      data: Buffer.from(
        `<?xml version="1.0" encoding="UTF-8"?>
<html xmlns="http://www.w3.org/1999/xhtml">
  <head><title>${escapeXml(chapter.title)}</title></head>
  <body>
    <h1>${escapeXml(chapter.title)}</h1>
    ${chapter.html}
  </body>
</html>`,
        "utf8",
      ),
    });
  });

  entries.push({
    name: "OEBPS/content.opf",
    data: Buffer.from(
      `<?xml version="1.0" encoding="UTF-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="uid">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
    <dc:identifier id="uid">urn:uuid:00000000-0000-0000-0000-000000000001</dc:identifier>
    <dc:title>${escapeXml(spec.title)}</dc:title>
    <dc:language>zh-CN</dc:language>
  </metadata>
  <manifest>
${manifestLines.join("\n")}
  </manifest>
  <spine>
${spineLines.join("\n")}
  </spine>
</package>`,
      "utf8",
    ),
  });

  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, "utf8");
    const checksum = crc32(entry.data);
    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(ZIP_LOCAL_FILE_MAGIC, 0);
    localHeader.writeUInt16LE(20, 4);
    localHeader.writeUInt16LE(0, 6);
    localHeader.writeUInt16LE(0, 8);
    localHeader.writeUInt16LE(0, 10);
    localHeader.writeUInt16LE(0, 12);
    localHeader.writeUInt32LE(checksum, 14);
    localHeader.writeUInt32LE(entry.data.byteLength, 18);
    localHeader.writeUInt32LE(entry.data.byteLength, 22);
    localHeader.writeUInt16LE(nameBuf.byteLength, 26);
    localHeader.writeUInt16LE(0, 28);

    localParts.push(localHeader, nameBuf, entry.data);

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(ZIP_CENTRAL_DIR_MAGIC, 0);
    centralHeader.writeUInt16LE(20, 4);
    centralHeader.writeUInt16LE(20, 6);
    centralHeader.writeUInt16LE(0, 8);
    centralHeader.writeUInt16LE(0, 10);
    centralHeader.writeUInt16LE(0, 12);
    centralHeader.writeUInt16LE(0, 14);
    centralHeader.writeUInt32LE(checksum, 16);
    centralHeader.writeUInt32LE(entry.data.byteLength, 20);
    centralHeader.writeUInt32LE(entry.data.byteLength, 24);
    centralHeader.writeUInt16LE(nameBuf.byteLength, 28);
    centralHeader.writeUInt16LE(0, 30);
    centralHeader.writeUInt16LE(0, 32);
    centralHeader.writeUInt16LE(0, 34);
    centralHeader.writeUInt16LE(0, 36);
    centralHeader.writeUInt32LE(0, 38);
    centralHeader.writeUInt32LE(offset, 42);

    centralParts.push(centralHeader, nameBuf);
    offset += localHeader.byteLength + nameBuf.byteLength + entry.data.byteLength;
  }

  const centralDirBuf = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(ZIP_EOCD_MAGIC, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralDirBuf.byteLength, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, centralDirBuf, eocd]);
}
