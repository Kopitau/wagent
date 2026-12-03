// @effect-diagnostics nodeBuiltinImport:off globalDate:off -- Pure non-Effect OpenClaw-spec DM pairing store with atomic persistence, independent notification cooldowns, and two-phase verification/consumption.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { FileWriteQueue, atomicWriteJson } from "./atomicFs.ts";
import { WagentBridgeError } from "./errors.ts";
import type { ChannelKind } from "./messageBus.ts";
import { validateSafeEntityId } from "./secretKeys.ts";

export const PAIRING_CODE_LENGTH = 8;
export const PAIRING_TTL_MS = 60 * 60 * 1000;
export const MAX_PENDING_PAIRINGS_PER_CHANNEL = 3;
const MAX_FAILED_APPROVAL_ATTEMPTS = 5;
const FAILED_ATTEMPT_WINDOW_MS = 5 * 60 * 1000;

// Unambiguous 32-character uppercase alphabet (excludes 0, O, 1, I).
const PAIRING_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

interface StoredPendingPairing {
  readonly id: string;
  readonly channelId: string;
  readonly kind: ChannelKind;
  readonly userId: string;
  readonly username?: string | undefined;
  readonly chatId: string;
  readonly codeHashHex: string;
  readonly createdAt: string;
  readonly expiresAt: string;
}

export interface PendingPairingSummary {
  readonly id: string;
  readonly channelId: string;
  readonly kind: ChannelKind;
  readonly userId: string;
  readonly username?: string | undefined;
  readonly chatId: string;
  readonly createdAt: string;
  readonly expiresAt: string;
}

export type PairingRequestOutcome =
  | {
      readonly kind: "created";
      readonly pairing: PendingPairingSummary;
      readonly code: string;
    }
  | { readonly kind: "already_notified" }
  | { readonly kind: "silently_ignored" };

function normalizePairingCode(raw: string): string {
  return raw
    .trim()
    .replaceAll(/[\s-]+/gu, "")
    .toUpperCase();
}

function hashPairingCode(channelId: string, normalizedCode: string): string {
  return NodeCrypto.createHash("sha256").update(`${channelId}:${normalizedCode}`).digest("hex");
}

function generatePairingCode(): string {
  const bytes = NodeCrypto.randomBytes(PAIRING_CODE_LENGTH);
  let code = "";
  for (let i = 0; i < PAIRING_CODE_LENGTH; i += 1) {
    // 256 is an exact multiple of 32 (PAIRING_ALPHABET.length), so modulo has zero bias.
    code += PAIRING_ALPHABET[bytes[i]! & 31]!;
  }
  return code;
}

function constantTimeHexEquals(leftHex: string, rightHex: string): boolean {
  const left = Buffer.from(leftHex, "hex");
  const right = Buffer.from(rightHex, "hex");
  if (left.length !== right.length || left.length === 0) return false;
  return NodeCrypto.timingSafeEqual(left, right);
}

function toSummary(entry: StoredPendingPairing): PendingPairingSummary {
  return {
    id: entry.id,
    channelId: entry.channelId,
    kind: entry.kind,
    userId: entry.userId,
    ...(entry.username !== undefined ? { username: entry.username } : {}),
    chatId: entry.chatId,
    createdAt: entry.createdAt,
    expiresAt: entry.expiresAt,
  };
}

function notificationKey(channelId: string, userId: string): string {
  return `${channelId}:${userId}`;
}

/**
 * OpenClaw-spec DM pairing store:
 * 8-char random code, 1h TTL, max 3 pending per channel (4th silently ignored),
 * max 1 reply per stranger per TTL (independent of rejection), Owner enters code on desktop to approve.
 */
export class PairingStore {
  readonly #filePath: string;
  readonly #writeQueue: FileWriteQueue;
  readonly #now: () => number;
  readonly #ttlMs: number;
  readonly #maxPerChannel: number;
  readonly #failedAttemptsByChannel = new Map<string, Array<number>>();
  #entries: Array<StoredPendingPairing> = [];
  #notifiedUntil = new Map<string, string>();

  constructor(options: {
    readonly stateDir: string;
    readonly writeQueue?: FileWriteQueue | undefined;
    readonly now?: (() => number) | undefined;
    readonly ttlMs?: number | undefined;
    readonly maxPerChannel?: number | undefined;
  }) {
    this.#filePath = NodePath.join(options.stateDir, "pairings.json");
    this.#writeQueue = options.writeQueue ?? new FileWriteQueue();
    this.#now = options.now ?? (() => Date.now());
    this.#ttlMs = Math.max(1_000, Math.floor(options.ttlMs ?? PAIRING_TTL_MS));
    this.#maxPerChannel = Math.max(
      1,
      Math.floor(options.maxPerChannel ?? MAX_PENDING_PAIRINGS_PER_CHANNEL),
    );
    const loaded = this.#loadSync();
    this.#entries = loaded.entries;
    this.#notifiedUntil = loaded.notifiedUntil;
  }

  #loadSync(): {
    readonly entries: Array<StoredPendingPairing>;
    readonly notifiedUntil: Map<string, string>;
  } {
    const empty = { entries: [], notifiedUntil: new Map<string, string>() };
    try {
      if (!NodeFS.existsSync(this.#filePath)) return empty;
      const raw = JSON.parse(NodeFS.readFileSync(this.#filePath, "utf8")) as unknown;
      if (!raw || typeof raw !== "object") return empty;
      const obj = raw as {
        pairings?: unknown;
        notifiedUntil?: unknown;
      };
      const nowMs = this.#now();
      const loadedEntries: Array<StoredPendingPairing> = [];
      if (Array.isArray(obj.pairings)) {
        for (const item of obj.pairings) {
          if (!item || typeof item !== "object") continue;
          const p = item as Partial<StoredPendingPairing>;
          if (
            typeof p.id !== "string" ||
            typeof p.channelId !== "string" ||
            (p.kind !== "telegram" && p.kind !== "feishu") ||
            typeof p.userId !== "string" ||
            typeof p.chatId !== "string" ||
            typeof p.codeHashHex !== "string" ||
            typeof p.createdAt !== "string" ||
            typeof p.expiresAt !== "string"
          ) {
            continue;
          }
          const expMs = Date.parse(p.expiresAt);
          if (!Number.isFinite(expMs) || expMs <= nowMs) continue;
          loadedEntries.push({
            id: p.id,
            channelId: p.channelId,
            kind: p.kind,
            userId: p.userId,
            ...(typeof p.username === "string" && p.username.trim().length > 0
              ? { username: p.username.trim() }
              : {}),
            chatId: p.chatId,
            codeHashHex: p.codeHashHex,
            createdAt: p.createdAt,
            expiresAt: p.expiresAt,
          });
        }
      }

      const notifiedUntil = new Map<string, string>();
      if (obj.notifiedUntil && typeof obj.notifiedUntil === "object") {
        for (const [key, value] of Object.entries(obj.notifiedUntil as Record<string, unknown>)) {
          if (typeof value !== "string") continue;
          const expMs = Date.parse(value);
          if (Number.isFinite(expMs) && expMs > nowMs) {
            notifiedUntil.set(key, value);
          }
        }
      }
      for (const entry of loadedEntries) {
        const key = notificationKey(entry.channelId, entry.userId);
        if (!notifiedUntil.has(key)) {
          notifiedUntil.set(key, entry.expiresAt);
        }
      }
      return { entries: loadedEntries, notifiedUntil };
    } catch {
      return empty;
    }
  }

  #pruneExpired(): boolean {
    const nowMs = this.#now();
    const beforeEntries = this.#entries.length;
    this.#entries = this.#entries.filter((entry) => Date.parse(entry.expiresAt) > nowMs);
    let prunedNotified = false;
    for (const [key, expiresAt] of this.#notifiedUntil.entries()) {
      const expMs = Date.parse(expiresAt);
      if (!Number.isFinite(expMs) || expMs <= nowMs) {
        this.#notifiedUntil.delete(key);
        prunedNotified = true;
      }
    }
    return this.#entries.length !== beforeEntries || prunedNotified;
  }

  async #persist(): Promise<void> {
    await atomicWriteJson(
      this.#filePath,
      {
        version: 1,
        pairings: this.#entries,
        notifiedUntil: Object.fromEntries(this.#notifiedUntil.entries()),
      },
      { queue: this.#writeQueue, mode: 0o600 },
    );
  }

  listPending(channelId?: string): ReadonlyArray<PendingPairingSummary> {
    const pruned = this.#pruneExpired();
    if (pruned) {
      void this.#persist().catch(() => undefined);
    }
    const filtered = channelId
      ? this.#entries.filter((entry) => entry.channelId === channelId)
      : this.#entries;
    return filtered.map(toSummary);
  }

  async requestPairing(input: {
    readonly channelId: string;
    readonly kind: ChannelKind;
    readonly userId: string;
    readonly username?: string | undefined;
    readonly chatId: string;
  }): Promise<PairingRequestOutcome> {
    const channelId = validateSafeEntityId(input.channelId, "Channel ID");
    const userId = input.userId.trim();
    const chatId = input.chatId.trim();
    if (!userId || !chatId) {
      return { kind: "silently_ignored" };
    }

    const pruned = this.#pruneExpired();
    const channelEntries = this.#entries.filter((entry) => entry.channelId === channelId);
    const key = notificationKey(channelId, userId);

    // Same stranger already notified within active TTL (even if rejected) -> silently ignore.
    if (channelEntries.some((entry) => entry.userId === userId) || this.#notifiedUntil.has(key)) {
      if (pruned) await this.#persist();
      return { kind: "already_notified" };
    }

    // Channel already at pending cap (3) -> silently ignore new strangers.
    if (channelEntries.length >= this.#maxPerChannel) {
      if (pruned) await this.#persist();
      return { kind: "silently_ignored" };
    }

    const nowMs = this.#now();
    const code = generatePairingCode();
    const expiresAt = new Date(nowMs + this.#ttlMs).toISOString();
    const entry: StoredPendingPairing = {
      id: NodeCrypto.randomUUID(),
      channelId,
      kind: input.kind,
      userId,
      ...(input.username?.trim() ? { username: input.username.trim().slice(0, 120) } : {}),
      chatId,
      codeHashHex: hashPairingCode(channelId, code),
      createdAt: new Date(nowMs).toISOString(),
      expiresAt,
    };
    this.#entries.push(entry);
    this.#notifiedUntil.set(key, expiresAt);
    await this.#persist();
    return { kind: "created", pairing: toSummary(entry), code };
  }

  /**
   * Verifies a pairing code in constant time without consuming it yet so callers can commit
   * `channels.json` first and only consume the pairing after allowlist persistence succeeds.
   */
  verifyCodeForApproval(input: {
    readonly channelId: string;
    readonly code: string;
  }): PendingPairingSummary {
    const channelId = validateSafeEntityId(input.channelId, "Channel ID");
    const normalized = normalizePairingCode(input.code);
    if (normalized.length !== PAIRING_CODE_LENGTH) {
      throw new WagentBridgeError(
        "validation",
        `Pairing code must be ${PAIRING_CODE_LENGTH} characters.`,
      );
    }

    const nowMs = this.#now();
    const recentFailures = (this.#failedAttemptsByChannel.get(channelId) ?? []).filter(
      (ts) => nowMs - ts < FAILED_ATTEMPT_WINDOW_MS,
    );
    if (recentFailures.length >= MAX_FAILED_APPROVAL_ATTEMPTS) {
      this.#failedAttemptsByChannel.set(channelId, recentFailures);
      throw new WagentBridgeError(
        "validation",
        "Too many invalid pairing code attempts for this channel; please wait a few minutes.",
      );
    }

    this.#pruneExpired();
    const targetHash = hashPairingCode(channelId, normalized);
    let matched: StoredPendingPairing | undefined;
    for (const entry of this.#entries) {
      if (entry.channelId !== channelId) continue;
      if (constantTimeHexEquals(entry.codeHashHex, targetHash)) {
        matched = entry;
      }
    }

    if (!matched) {
      recentFailures.push(nowMs);
      this.#failedAttemptsByChannel.set(channelId, recentFailures);
      throw new WagentBridgeError("validation", "Pairing code is invalid or expired.");
    }

    return toSummary(matched);
  }

  /**
   * Consumes a previously verified pending pairing after allowlist persistence succeeds.
   */
  async consumeApprovedPairing(input: {
    readonly channelId: string;
    readonly pairingId: string;
  }): Promise<void> {
    const channelId = validateSafeEntityId(input.channelId, "Channel ID");
    const idx = this.#entries.findIndex(
      (entry) => entry.channelId === channelId && entry.id === input.pairingId,
    );
    if (idx >= 0) {
      this.#entries.splice(idx, 1);
    }
    this.#failedAttemptsByChannel.delete(channelId);
    await this.#persist();
  }

  async approveByCode(input: {
    readonly channelId: string;
    readonly code: string;
  }): Promise<PendingPairingSummary> {
    const verified = this.verifyCodeForApproval(input);
    await this.consumeApprovedPairing({ channelId: input.channelId, pairingId: verified.id });
    return verified;
  }

  async rejectPairing(input: {
    readonly channelId: string;
    readonly pairingId?: string | undefined;
    readonly code?: string | undefined;
  }): Promise<PendingPairingSummary> {
    const channelId = validateSafeEntityId(input.channelId, "Channel ID");
    this.#pruneExpired();

    let matchedIndex = -1;
    if (input.pairingId?.trim()) {
      const targetId = input.pairingId.trim();
      matchedIndex = this.#entries.findIndex(
        (entry) => entry.channelId === channelId && entry.id === targetId,
      );
    } else if (input.code?.trim()) {
      const normalized = normalizePairingCode(input.code);
      const targetHash = hashPairingCode(channelId, normalized);
      matchedIndex = this.#entries.findIndex(
        (entry) =>
          entry.channelId === channelId && constantTimeHexEquals(entry.codeHashHex, targetHash),
      );
    } else {
      throw new WagentBridgeError("validation", "Rejecting a pairing requires pairingId or code.");
    }

    if (matchedIndex < 0) {
      throw new WagentBridgeError(
        "validation",
        "Pending pairing was not found or already expired.",
      );
    }

    // Keep `#notifiedUntil` intact so rejected strangers cannot trigger a second reply within TTL.
    const [removed] = this.#entries.splice(matchedIndex, 1);
    await this.#persist();
    return toSummary(removed!);
  }

  async removeForChannel(channelId: string): Promise<void> {
    const before = this.#entries.length;
    this.#entries = this.#entries.filter((entry) => entry.channelId !== channelId);
    let removedNotified = false;
    const prefix = `${channelId}:`;
    for (const key of this.#notifiedUntil.keys()) {
      if (key.startsWith(prefix)) {
        this.#notifiedUntil.delete(key);
        removedNotified = true;
      }
    }
    if (this.#entries.length !== before || removedNotified) {
      await this.#persist();
    }
  }

  async drain(): Promise<void> {
    await this.#writeQueue.drainAll();
  }
}
