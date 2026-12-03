// @effect-diagnostics nodeBuiltinImport:off -- Host-side path containment with kernel O_NOFOLLOW, Linux procfs openat pinning, and fail-closed fallback.
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import { WagentBridgeError } from "./errors.ts";

export const MAX_SEND_FILE_BYTES = 50 * 1024 * 1024;

const SENSITIVE_BASENAME_PATTERNS: ReadonlyArray<RegExp> = [
  /^\.env/iu,
  /\.(?:pem|key|p12|pfx|kdbx|jks|keystore)$/iu,
  /^id_(?:rsa|ed25519|ecdsa|dsa)/iu,
  /^\.(?:npmrc|netrc|pypirc|git-credentials|DS_Store)/iu,
  /^(?:auth|credentials)\.json$/iu,
];

export interface ContainedFileStats {
  readonly dev: number | bigint;
  readonly ino: number | bigint;
  readonly nlink: number;
  readonly size: number;
  isFile(): boolean;
  isDirectory(): boolean;
  isSymbolicLink(): boolean;
}

export interface ContainedFileHandle {
  readonly fd?: number | undefined;
  stat(): Promise<ContainedFileStats>;
  readFile(): Promise<Uint8Array>;
  close(): Promise<void>;
}

export interface ContainedFileFsOps {
  realpath(targetPath: string): Promise<string>;
  lstat(targetPath: string): Promise<ContainedFileStats>;
  open(targetPath: string, flags: number): Promise<ContainedFileHandle>;
  readonly hasProcSelfFd?: boolean | undefined;
  readonly supportsNoFollow?: boolean | undefined;
  readonly pathImpl?: Pick<
    typeof NodePath,
    "basename" | "dirname" | "isAbsolute" | "join" | "relative" | "resolve" | "sep"
  >;
}

const DEFAULT_SUPPORTS_NOFOLLOW = typeof NodeFS.constants.O_NOFOLLOW === "number";
const DEFAULT_HAS_PROC_SELF_FD =
  DEFAULT_SUPPORTS_NOFOLLOW &&
  typeof NodeFS.constants.O_DIRECTORY === "number" &&
  NodePath.sep === "/" &&
  NodeFS.existsSync("/proc/self/fd");

const DEFAULT_FS_OPS: ContainedFileFsOps = {
  realpath: (targetPath) => NodeFSP.realpath(targetPath),
  lstat: (targetPath) => NodeFSP.lstat(targetPath),
  open: (targetPath, flags) => NodeFSP.open(targetPath, flags),
  hasProcSelfFd: DEFAULT_HAS_PROC_SELF_FD,
  supportsNoFollow: DEFAULT_SUPPORTS_NOFOLLOW,
  pathImpl: NodePath,
};

/**
 * Returns true when this platform supports kernel-enforced O_NOFOLLOW file opening
 * (full arbitrary-depth openat via /proc/self/fd on Linux; flat direct-child open with O_NOFOLLOW on macOS/BSD).
 */
export function isContainedFileSendSupported(): boolean {
  return DEFAULT_SUPPORTS_NOFOLLOW;
}

export function isSensitiveFileName(fileName: string): boolean {
  const base = NodePath.basename(fileName).trim();
  if (!base) return true;
  return SENSITIVE_BASENAME_PATTERNS.some((pattern) => pattern.test(base));
}

function isPathInsideRoot(
  pathImpl: NonNullable<ContainedFileFsOps["pathImpl"]>,
  root: string,
  candidate: string,
): boolean {
  const rel = pathImpl.relative(root, candidate);
  return rel.length > 0 && !rel.startsWith("..") && !pathImpl.isAbsolute(rel);
}

function isSameDirectChild(
  pathImpl: NonNullable<ContainedFileFsOps["pathImpl"]>,
  parentDir: string,
  expectedSegment: string,
  resolvedPath: string,
): boolean {
  const resolvedParent = pathImpl.dirname(resolvedPath);
  if (resolvedParent !== parentDir) {
    return false;
  }
  const resolvedBase = pathImpl.basename(resolvedPath);
  return (
    resolvedBase === expectedSegment || resolvedBase.toLowerCase() === expectedSegment.toLowerCase()
  );
}

function sameInode(left: ContainedFileStats, right: ContainedFileStats): boolean {
  return left.dev === right.dev && left.ino === right.ino;
}

export interface ContainedFileReadResult {
  readonly bytes: Uint8Array;
  readonly fileName: string;
  readonly realPath: string;
  readonly size: number;
}

/**
 * Host-side safe file opener for `send_file`: fails closed without kernel O_NOFOLLOW, uses
 * /proc/self/fd handle-relative traversal for subdirectories on Linux, and rejects nested subdirs elsewhere.
 */
export async function openContainedFileForSend(input: {
  readonly filePath: string;
  readonly allowedRoots: ReadonlyArray<string>;
  readonly maxBytes?: number | undefined;
  readonly fsOps?: ContainedFileFsOps | undefined;
}): Promise<ContainedFileReadResult> {
  const fsOps = input.fsOps ?? DEFAULT_FS_OPS;
  const pathImpl = fsOps.pathImpl ?? NodePath;
  const supportsNoFollow = fsOps.supportsNoFollow ?? DEFAULT_SUPPORTS_NOFOLLOW;

  if (!supportsNoFollow) {
    throw new WagentBridgeError(
      "unavailable",
      "Safe kernel O_NOFOLLOW file containment is not supported on this platform.",
    );
  }

  const trimmed = input.filePath.trim();
  if (!trimmed || trimmed.includes("\0") || !pathImpl.isAbsolute(trimmed)) {
    throw new WagentBridgeError("validation", "File path must be a valid absolute path.");
  }
  if (input.allowedRoots.length === 0) {
    throw new WagentBridgeError("validation", "No allowed roots configured for file transfer.");
  }
  const baseName = pathImpl.basename(trimmed);
  if (isSensitiveFileName(baseName)) {
    throw new WagentBridgeError("validation", `Refused to send sensitive file '${baseName}'.`);
  }

  const maxBytes = Math.min(
    MAX_SEND_FILE_BYTES,
    Math.max(1, Math.floor(input.maxBytes ?? MAX_SEND_FILE_BYTES)),
  );

  const resolvedCandidate = pathImpl.resolve(trimmed);
  const canonicalRoots: Array<{ readonly rawResolved: string; readonly realRoot: string }> = [];
  for (const root of input.allowedRoots) {
    const trimmedRoot = root.trim();
    if (!trimmedRoot || !pathImpl.isAbsolute(trimmedRoot)) continue;
    const rawResolved = pathImpl.resolve(trimmedRoot);
    try {
      const realRoot = await fsOps.realpath(rawResolved);
      const rootStat = await fsOps.lstat(realRoot);
      if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) continue;
      canonicalRoots.push({ rawResolved, realRoot });
    } catch {
      // Non-existent allowed root cannot contain an existing file.
    }
  }

  let matchedRoot: { readonly realRoot: string; readonly candidateUnderRealRoot: string } | null =
    null;

  for (const entry of canonicalRoots) {
    if (isPathInsideRoot(pathImpl, entry.realRoot, resolvedCandidate)) {
      matchedRoot = { realRoot: entry.realRoot, candidateUnderRealRoot: resolvedCandidate };
      break;
    }
    if (isPathInsideRoot(pathImpl, entry.rawResolved, resolvedCandidate)) {
      matchedRoot = {
        realRoot: entry.realRoot,
        candidateUnderRealRoot: pathImpl.join(
          entry.realRoot,
          pathImpl.relative(entry.rawResolved, resolvedCandidate),
        ),
      };
      break;
    }
    // Support case-insensitive filesystems (macOS APFS) ONLY when realpath confirms
    // the candidate's root prefix resolves to the exact canonical allowed root.
    for (const candidateRoot of [entry.realRoot, entry.rawResolved]) {
      const rootWithSep = candidateRoot.endsWith(pathImpl.sep)
        ? candidateRoot
        : `${candidateRoot}${pathImpl.sep}`;
      if (
        resolvedCandidate.length > rootWithSep.length &&
        resolvedCandidate.slice(0, rootWithSep.length).toLowerCase() === rootWithSep.toLowerCase()
      ) {
        const prefixSlice = resolvedCandidate.slice(0, candidateRoot.length);
        const prefixReal = await fsOps.realpath(prefixSlice).catch(() => null);
        if (prefixReal === entry.realRoot) {
          const suffix = resolvedCandidate.slice(rootWithSep.length);
          matchedRoot = {
            realRoot: entry.realRoot,
            candidateUnderRealRoot: pathImpl.join(entry.realRoot, suffix),
          };
          break;
        }
      }
    }
    if (matchedRoot) break;
  }

  if (!matchedRoot) {
    throw new WagentBridgeError("validation", "File path is outside allowed Wagent directories.");
  }

  const rel = pathImpl.relative(matchedRoot.realRoot, matchedRoot.candidateUnderRealRoot);
  if (!rel || rel.startsWith("..") || pathImpl.isAbsolute(rel)) {
    throw new WagentBridgeError("validation", "File path escapes allowed directory roots.");
  }
  const segments = rel.split(pathImpl.sep).filter((segment) => segment.length > 0);
  if (segments.length === 0) {
    throw new WagentBridgeError("validation", "File path must target a file inside allowed roots.");
  }

  const useProcSelfFd =
    fsOps.hasProcSelfFd === true && typeof NodeFS.constants.O_DIRECTORY === "number";

  // Without kernel handle-relative traversal (/proc/self/fd), intermediate subdirectories cannot
  // be protected against multi-swap directory TOCTOU; fail closed for nested paths.
  if (segments.length > 1 && !useProcSelfFd) {
    throw new WagentBridgeError(
      "validation",
      "Nested subdirectories are not permitted for file transfer on platforms without handle-relative openat traversal; place files directly inside exports or inbox.",
    );
  }

  const dirFlags =
    NodeFS.constants.O_RDONLY |
    (typeof NodeFS.constants.O_NOFOLLOW === "number" ? NodeFS.constants.O_NOFOLLOW : 0) |
    (typeof NodeFS.constants.O_DIRECTORY === "number" ? NodeFS.constants.O_DIRECTORY : 0);
  const fileOpenFlags =
    NodeFS.constants.O_RDONLY |
    (typeof NodeFS.constants.O_NOFOLLOW === "number" ? NodeFS.constants.O_NOFOLLOW : 0);

  const openedDirHandles: Array<ContainedFileHandle> = [];
  let fh: ContainedFileHandle | null = null;
  try {
    let parentDirFh: ContainedFileHandle | null = null;
    if (useProcSelfFd) {
      const rootFh = await fsOps.open(matchedRoot.realRoot, dirFlags);
      openedDirHandles.push(rootFh);
      const rootFhStat = await rootFh.stat();
      if (!rootFhStat.isDirectory()) {
        throw new WagentBridgeError("validation", "Allowed root is not a directory.");
      }
      parentDirFh = rootFh;
    }

    let cursorDir = matchedRoot.realRoot;
    for (let i = 0; i < segments.length - 1; i += 1) {
      const segment = segments[i]!;
      const nextCandidate = pathImpl.join(cursorDir, segment);
      if (!parentDirFh || typeof parentDirFh.fd !== "number") {
        throw new WagentBridgeError(
          "validation",
          "Missing pinned directory descriptor for nested traversal.",
        );
      }
      let nextDirFh: ContainedFileHandle;
      try {
        nextDirFh = await fsOps.open(`/proc/self/fd/${parentDirFh.fd}/${segment}`, dirFlags);
      } catch (error) {
        const code =
          error && typeof error === "object" && "code" in error
            ? String((error as { code?: unknown }).code)
            : "";
        if (code === "ELOOP" || code === "ENOTDIR") {
          throw new WagentBridgeError(
            "validation",
            "Symbolic links and reparse points are not allowed for file transfer.",
          );
        }
        if (code === "ENOENT") {
          throw new WagentBridgeError("export_not_found", `File '${baseName}' does not exist.`);
        }
        throw error;
      }
      openedDirHandles.push(nextDirFh);
      const nextDirFhStat = await nextDirFh.stat();
      if (!nextDirFhStat.isDirectory()) {
        throw new WagentBridgeError(
          "validation",
          "Symbolic links and reparse points are not allowed for file transfer.",
        );
      }
      parentDirFh = nextDirFh;
      cursorDir = nextCandidate;
    }

    const finalSegment = segments[segments.length - 1]!;
    const targetCandidate = pathImpl.join(cursorDir, finalSegment);

    // For flat direct-child files (segments.length === 1) or procfs-pinned leaves, validate leaf
    // basename and open atomically with kernel O_NOFOLLOW (via /proc/self/fd/<parentFd>/<seg> on Linux).
    const openTarget =
      useProcSelfFd && parentDirFh && typeof parentDirFh.fd === "number"
        ? `/proc/self/fd/${parentDirFh.fd}/${finalSegment}`
        : targetCandidate;

    let preFileStat: ContainedFileStats | null = null;
    if (!useProcSelfFd) {
      try {
        preFileStat = await fsOps.lstat(targetCandidate);
      } catch {
        throw new WagentBridgeError("export_not_found", `File '${baseName}' does not exist.`);
      }
      if (preFileStat.isSymbolicLink()) {
        throw new WagentBridgeError(
          "validation",
          "Symbolic links and reparse points are not allowed for file transfer.",
        );
      }
      if (!preFileStat.isFile()) {
        throw new WagentBridgeError("validation", `Target '${baseName}' is not a regular file.`);
      }
      if (preFileStat.nlink !== 1) {
        throw new WagentBridgeError(
          "validation",
          "Hard-linked files are not permitted for file transfer.",
        );
      }
    }

    try {
      fh = await fsOps.open(openTarget, fileOpenFlags);
    } catch (error) {
      const code =
        error && typeof error === "object" && "code" in error
          ? String((error as { code?: unknown }).code)
          : "";
      if (code === "ELOOP") {
        throw new WagentBridgeError(
          "validation",
          "Symbolic links and reparse points are not allowed for file transfer.",
        );
      }
      if (code === "ENOENT") {
        throw new WagentBridgeError("export_not_found", `File '${baseName}' does not exist.`);
      }
      throw error;
    }

    const fhStat = await fh.stat();
    if (!fhStat.isFile()) {
      throw new WagentBridgeError("validation", `Target '${baseName}' is not a regular file.`);
    }
    if (fhStat.nlink !== 1) {
      throw new WagentBridgeError(
        "validation",
        "Hard-linked files are not permitted for file transfer.",
      );
    }
    if (preFileStat !== null && !sameInode(fhStat, preFileStat)) {
      throw new WagentBridgeError("validation", "File changed concurrently during open check.");
    }
    if (fhStat.size > maxBytes) {
      throw new WagentBridgeError(
        "validation",
        `File '${baseName}' exceeds maximum allowed size of ${Math.floor(maxBytes / (1024 * 1024))} MiB.`,
      );
    }

    // Resolve canonical display path; on non-procfs flat paths, confirm it stayed a direct child of realRoot.
    const realTarget = await fsOps.realpath(targetCandidate).catch(() => null);
    if (
      !realTarget ||
      !isPathInsideRoot(pathImpl, matchedRoot.realRoot, realTarget) ||
      (!useProcSelfFd &&
        !isSameDirectChild(pathImpl, matchedRoot.realRoot, finalSegment, realTarget))
    ) {
      throw new WagentBridgeError("validation", "Resolved file path escapes allowed directories.");
    }
    if (isSensitiveFileName(pathImpl.basename(realTarget))) {
      throw new WagentBridgeError(
        "validation",
        `Refused to send sensitive file '${pathImpl.basename(realTarget)}'.`,
      );
    }

    const buf = await fh.readFile();
    if (buf.byteLength > maxBytes) {
      throw new WagentBridgeError(
        "validation",
        `File '${baseName}' exceeds maximum allowed size of ${Math.floor(maxBytes / (1024 * 1024))} MiB.`,
      );
    }
    return {
      bytes: Uint8Array.from(buf),
      fileName: pathImpl.basename(realTarget),
      realPath: realTarget,
      size: buf.byteLength,
    };
  } finally {
    if (fh) {
      await fh.close().catch(() => undefined);
    }
    for (let i = openedDirHandles.length - 1; i >= 0; i -= 1) {
      await openedDirHandles[i]!.close().catch(() => undefined);
    }
  }
}
