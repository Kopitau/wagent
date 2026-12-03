// @effect-diagnostics nodeBuiltinImport:off globalTimers:off globalDate:off -- Atomic local exclusive file lease lock using populated link() init, single-handle inspect, open-handle utimes() heartbeats, and permanent per-channel one-shot O_CREAT|O_EXCL reclaim tokens.
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import { validateSafeEntityId } from "./secretKeys.ts";

const DEFAULT_LEASE_HEARTBEAT_MS = 15_000;
const DEFAULT_LEASE_STALE_MS = 60_000;
const CORRUPT_LOCK_GRACE_MS = 5_000;
const MAX_CONSECUTIVE_HEARTBEAT_FAILURES = 3;
const SAFE_LEASE_ID_RE = /^[a-zA-Z0-9-]{8,64}$/u;

interface LeaseLockPayload {
  readonly channelId: string;
  readonly leaseId: string;
  readonly pid: number;
  readonly hostEnvironmentId: string;
  readonly acquiredAt: string;
}

export interface ChannelLeaseHandle {
  readonly channelId: string;
  readonly leaseId: string;
  readonly lockPath: string;
  release(): Promise<void>;
}

function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    const code = errorCodeOf(error);
    // EPERM means process exists under another user; ESRCH means dead.
    return code === "EPERM";
  }
}

function errorCodeOf(error: unknown): string {
  return error && typeof error === "object" && "code" in error
    ? String((error as { code?: unknown }).code)
    : "";
}

function isValidLeasePayload(raw: unknown, expectedChannelId: string): raw is LeaseLockPayload {
  if (!raw || typeof raw !== "object") return false;
  const obj = raw as Partial<LeaseLockPayload>;
  return (
    obj.channelId === expectedChannelId &&
    typeof obj.leaseId === "string" &&
    SAFE_LEASE_ID_RE.test(obj.leaseId) &&
    typeof obj.pid === "number" &&
    Number.isInteger(obj.pid) &&
    obj.pid > 0 &&
    typeof obj.hostEnvironmentId === "string" &&
    typeof obj.acquiredAt === "string"
  );
}

function channelTokensDir(locksDir: string, channelId: string): string {
  return NodePath.join(locksDir, "tokens", channelId);
}

function reclaimTokenPathForLease(tokensDir: string, leaseId: string): string {
  return NodePath.join(tokensDir, `lease-${leaseId}.token`);
}

function reclaimTokenPathForInode(tokensDir: string, dev: number, ino: number): string {
  return NodePath.join(tokensDir, `ino-${dev}-${ino}.token`);
}

/**
 * Claims a permanent, never-reused reclamation token via kernel atomic `O_CREAT | O_EXCL`.
 * Tokens are never swept online so a paused contender can never have its unique delete right re-granted.
 */
async function tryClaimOneShotToken(tokenPath: string): Promise<boolean> {
  let fh: NodeFSP.FileHandle | null = null;
  try {
    fh = await NodeFSP.open(tokenPath, "wx", 0o600);
    return true;
  } catch (error) {
    if (errorCodeOf(error) === "EEXIST") return false;
    throw error;
  } finally {
    if (fh) {
      await fh.close().catch(() => undefined);
    }
  }
}

async function tokenExists(tokenPath: string): Promise<boolean> {
  return NodeFSP.access(tokenPath)
    .then(() => true)
    .catch(() => false);
}

/**
 * Reads both `stat` and file contents from the exact same open `FileHandle` so `(dev, ino)`,
 * `mtimeMs`, and payload JSON are kernel-guaranteed to belong to one single inode.
 */
async function inspectLockFileAtomically(lockPath: string): Promise<
  | { readonly kind: "missing" }
  | {
      readonly kind: "ok";
      readonly dev: number;
      readonly ino: number;
      readonly mtimeMs: number;
      readonly rawText: string;
    }
> {
  let fh: NodeFSP.FileHandle | null = null;
  try {
    fh = await NodeFSP.open(lockPath, "r");
    const stat = await fh.stat();
    const rawText = await fh.readFile("utf8");
    return {
      kind: "ok",
      dev: stat.dev,
      ino: stat.ino,
      mtimeMs: stat.mtimeMs,
      rawText,
    };
  } catch (error) {
    if (errorCodeOf(error) === "ENOENT") {
      return { kind: "missing" };
    }
    throw error;
  } finally {
    if (fh) {
      await fh.close().catch(() => undefined);
    }
  }
}

interface ExclusivePopulatedFile {
  readonly fh: NodeFSP.FileHandle;
  readonly dev: number;
  readonly ino: number;
}

/**
 * Writes complete JSON bytes to a private temp file, fsyncs it, sets its mtime to `nowMs`,
 * then atomically `link()`s it to `targetPath` (`EEXIST` if already present).
 * Keeps the open `FileHandle` so subsequent heartbeats update ONLY this inode via `fh.utimes()`.
 */
async function createPopulatedFileExclusive(
  targetPath: string,
  jsonContent: string,
  nowMs: number,
): Promise<ExclusivePopulatedFile | null> {
  const tempPath = `${targetPath}.init.${process.pid}.${NodeCrypto.randomUUID().slice(0, 8)}`;
  let fh: NodeFSP.FileHandle | null = null;
  let keepOpen = false;
  try {
    fh = await NodeFSP.open(tempPath, "wx", 0o600);
    await fh.writeFile(jsonContent, "utf8");
    await fh.sync();
    const sec = nowMs / 1000;
    await fh.utimes(sec, sec);
    const stat = await fh.stat();
    try {
      await NodeFSP.link(tempPath, targetPath);
      keepOpen = true;
      return { fh, dev: stat.dev, ino: stat.ino };
    } catch (error) {
      if (errorCodeOf(error) === "EEXIST") {
        return null;
      }
      throw error;
    }
  } finally {
    if (fh && !keepOpen) {
      await fh.close().catch(() => undefined);
    }
    await NodeFSP.rm(tempPath, { force: true }).catch(() => undefined);
  }
}

/**
 * Acquires an exclusive local file lease using populated `link()` init, single-handle inode
 * inspection, open-handle `fh.utimes()` heartbeats, and permanent per-channel one-shot tokens.
 */
export async function acquireChannelLeaseLock(input: {
  readonly stateDir: string;
  readonly channelId: string;
  readonly hostEnvironmentId: string;
  readonly heartbeatMs?: number | undefined;
  readonly staleMs?: number | undefined;
  readonly now?: (() => number) | undefined;
  readonly isPidAlive?: ((pid: number) => boolean) | undefined;
  readonly onLeaseLost?: ((reason: string) => void) | undefined;
}): Promise<ChannelLeaseHandle | null> {
  const channelId = validateSafeEntityId(input.channelId, "Channel ID");
  const locksDir = NodePath.join(input.stateDir, "locks");
  const tokensDir = channelTokensDir(locksDir, channelId);
  const lockPath = NodePath.join(locksDir, `channel-${channelId}.lock`);
  const heartbeatMs = Math.max(50, Math.floor(input.heartbeatMs ?? DEFAULT_LEASE_HEARTBEAT_MS));
  const staleMs = Math.max(100, Math.floor(input.staleMs ?? DEFAULT_LEASE_STALE_MS));
  const corruptGraceMs = Math.min(staleMs, CORRUPT_LOCK_GRACE_MS);
  const now = input.now ?? (() => Date.now());
  const checkAlive = input.isPidAlive ?? isProcessAlive;

  await NodeFSP.mkdir(tokensDir, { recursive: true });
  const leaseId = NodeCrypto.randomUUID();
  const initialNowMs = now();
  const payloadJson = `${JSON.stringify(
    {
      channelId,
      leaseId,
      pid: process.pid,
      hostEnvironmentId: input.hostEnvironmentId,
      acquiredAt: new Date(initialNowMs).toISOString(),
    } satisfies LeaseLockPayload,
    null,
    2,
  )}\n`;

  let owned = await createPopulatedFileExclusive(lockPath, payloadJson, initialNowMs);

  if (!owned) {
    const inspectNowMs = now();
    const inspected = await inspectLockFileAtomically(lockPath);
    if (inspected.kind === "missing") {
      owned = await createPopulatedFileExclusive(lockPath, payloadJson, now());
    } else {
      let parsed: unknown = null;
      let jsonValid = false;
      try {
        parsed = JSON.parse(inspected.rawText) as unknown;
        jsonValid = true;
      } catch {
        jsonValid = false;
      }

      let tokenPath: string | null = null;
      if (jsonValid && isValidLeasePayload(parsed, channelId)) {
        const pidDead = !checkAlive(parsed.pid);
        const hbExpired = inspectNowMs - inspected.mtimeMs > staleMs;
        if (pidDead || hbExpired) {
          tokenPath = reclaimTokenPathForLease(tokensDir, parsed.leaseId);
        }
      } else {
        // Both invalid JSON and structurally malformed payloads (e.g. `{}`) wait out the grace period.
        if (inspectNowMs - inspected.mtimeMs > corruptGraceMs) {
          tokenPath = reclaimTokenPathForInode(tokensDir, inspected.dev, inspected.ino);
        }
      }

      if (tokenPath !== null) {
        const claimed = await tryClaimOneShotToken(tokenPath);
        if (claimed) {
          const recheckStat = await NodeFSP.stat(lockPath).catch(() => null);
          if (
            recheckStat !== null &&
            recheckStat.dev === inspected.dev &&
            recheckStat.ino === inspected.ino
          ) {
            await NodeFSP.rm(lockPath, { force: true }).catch(() => undefined);
          }
          owned = await createPopulatedFileExclusive(lockPath, payloadJson, now());
        }
      }
    }
  }

  if (!owned) {
    return null;
  }

  const ownedFile = owned;
  const myReclaimToken = reclaimTokenPathForLease(tokensDir, leaseId);

  let released = false;
  let lostNotified = false;
  let lastHeartbeatOkMs = initialNowMs;
  let consecutiveFailures = 0;
  let pendingHeartbeat: Promise<void> = Promise.resolve();

  const closeOwnedHandle = () => {
    void ownedFile.fh.close().catch(() => undefined);
  };

  const notifyLost = (reason: string) => {
    if (released || lostNotified) return;
    lostNotified = true;
    released = true;
    clearInterval(timer);
    closeOwnedHandle();
    try {
      input.onLeaseLost?.(reason);
    } catch {
      // Loss listeners must never throw unhandled errors from timer callbacks.
    }
  };

  const timer = setInterval(() => {
    if (released) return;
    pendingHeartbeat = pendingHeartbeat
      .catch(() => undefined)
      .then(async () => {
        if (released) return;
        try {
          if (await tokenExists(myReclaimToken)) {
            notifyLost("Channel lease lock was reclaimed by another local process.");
            return;
          }
          const preInspect = await inspectLockFileAtomically(lockPath);
          if (preInspect.kind === "missing") {
            notifyLost("Channel lease lock file was removed while running.");
            return;
          }
          if (preInspect.dev !== ownedFile.dev || preInspect.ino !== ownedFile.ino) {
            notifyLost("Channel lease lock was replaced while running.");
            return;
          }
          const preRaw = JSON.parse(preInspect.rawText) as unknown;
          if (!isValidLeasePayload(preRaw, channelId) || preRaw.leaseId !== leaseId) {
            notifyLost("Channel lease lock payload was overwritten while running.");
            return;
          }
          const tickMs = now();
          const sec = tickMs / 1000;
          await ownedFile.fh.utimes(sec, sec);

          // Post-check ensures we detect reclamation racing with utimes on the detached inode.
          const postStat = await NodeFSP.stat(lockPath);
          if (
            postStat.dev !== ownedFile.dev ||
            postStat.ino !== ownedFile.ino ||
            (await tokenExists(myReclaimToken))
          ) {
            notifyLost("Channel lease lock was reclaimed while renewing heartbeat.");
            return;
          }
          lastHeartbeatOkMs = tickMs;
          consecutiveFailures = 0;
        } catch (error) {
          if (released) return;
          if (errorCodeOf(error) === "ENOENT") {
            notifyLost("Channel lease lock file was removed while running.");
            return;
          }
          consecutiveFailures += 1;
          if (
            consecutiveFailures >= MAX_CONSECUTIVE_HEARTBEAT_FAILURES ||
            now() - lastHeartbeatOkMs >= Math.floor(staleMs / 2)
          ) {
            notifyLost("Channel lease heartbeat failed persistently; stopping channel.");
          }
        }
      });
  }, heartbeatMs);
  timer.unref?.();

  return {
    channelId,
    leaseId,
    lockPath,
    async release(): Promise<void> {
      if (released) {
        await pendingHeartbeat.catch(() => undefined);
        return;
      }
      released = true;
      clearInterval(timer);
      await pendingHeartbeat.catch(() => undefined);
      try {
        // Must win the permanent one-shot token for our own leaseId so release() can NEVER delete a successor's lock.
        const claimed = await tryClaimOneShotToken(myReclaimToken).catch(() => false);
        if (claimed) {
          const currentStat = await NodeFSP.stat(lockPath).catch(() => null);
          if (
            currentStat !== null &&
            currentStat.dev === ownedFile.dev &&
            currentStat.ino === ownedFile.ino
          ) {
            await NodeFSP.rm(lockPath, { force: true }).catch(() => undefined);
          }
        }
      } finally {
        await ownedFile.fh.close().catch(() => undefined);
      }
    },
  };
}
