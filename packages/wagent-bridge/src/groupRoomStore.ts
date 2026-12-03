// @effect-diagnostics nodeBuiltinImport:off globalDate:off -- Pure non-Effect GroupRoomStore persists multi-bot discussion rooms with CAS revisions, strict fail-closed loading, and atomic writes.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { atomicWriteJson, FileWriteQueue } from "./atomicFs.ts";
import { WagentBridgeError } from "./errors.ts";
import { validateSafeEntityId } from "./secretKeys.ts";

export const MAX_GROUP_ROOMS = 32;
export const MIN_GROUP_ROOM_MEMBERS = 2;
export const MAX_GROUP_ROOM_MEMBERS = 8;
export const DEFAULT_GROUP_ROOM_MAX_TURNS = 6;
export const MAX_GROUP_ROOM_MAX_TURNS = 24;
export const MIN_GROUP_ROOM_TOTAL_TOKENS = 500;
export const DEFAULT_GROUP_ROOM_TOTAL_TOKENS = 16_000;
export const MAX_GROUP_ROOM_TOTAL_TOKENS = 200_000;
export const MIN_GROUP_ROOM_PER_TURN_TOKENS = 256;
export const DEFAULT_GROUP_ROOM_PER_TURN_TOKENS = 4_096;
export const MAX_GROUP_ROOM_PER_TURN_TOKENS = 16_384;
export const MIN_GROUP_ROOM_TURN_TIMEOUT_SECONDS = 5;
export const DEFAULT_GROUP_ROOM_TURN_TIMEOUT_SECONDS = 60;
export const MAX_GROUP_ROOM_TURN_TIMEOUT_SECONDS = 300;
export const MAX_GROUP_ROOM_MESSAGES = 200;
export const MAX_GROUP_ROOM_MESSAGE_CHARS = 16_384;

export type GroupRoomStatus =
  | "idle"
  | "running"
  | "completed"
  | "stopped"
  | "failed"
  | "budget_exhausted";

export interface StoredGroupRoomMessage {
  readonly id: string;
  readonly runId: string;
  readonly turnIndex: number;
  readonly role: "owner" | "bot" | "system";
  readonly botId: string | null;
  readonly botName: string;
  readonly content: string;
  readonly tokensUsed: number;
  readonly createdAt: string;
}

export interface StoredGroupRoom {
  readonly id: string;
  readonly name: string;
  readonly topic: string;
  readonly memberBotIds: ReadonlyArray<string>;
  readonly maxTurns: number;
  readonly maxTotalTokens: number;
  readonly perTurnMaxTokens: number;
  readonly turnTimeoutSeconds: number;
  readonly status: GroupRoomStatus;
  readonly activeRunId: string | null;
  readonly turnsCompleted: number;
  readonly totalTokensUsed: number;
  readonly lastError: string | null;
  readonly messages: ReadonlyArray<StoredGroupRoomMessage>;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface GroupRoomsSnapshot {
  readonly version: 1;
  readonly revision: number;
  readonly rooms: ReadonlyArray<StoredGroupRoom>;
}

export interface UpsertGroupRoomInput {
  readonly id: string;
  readonly name: string;
  readonly topic?: string | undefined;
  readonly memberBotIds: ReadonlyArray<string>;
  readonly maxTurns?: number | undefined;
  readonly maxTotalTokens?: number | undefined;
  readonly perTurnMaxTokens?: number | undefined;
  readonly turnTimeoutSeconds?: number | undefined;
}

export interface GroupRoomStoreOptions {
  readonly stateDir: string;
  readonly writeQueue?: FileWriteQueue | undefined;
  readonly now?: (() => Date) | undefined;
}

const VALID_STATUSES: ReadonlySet<string> = new Set<GroupRoomStatus>([
  "idle",
  "running",
  "completed",
  "stopped",
  "failed",
  "budget_exhausted",
]);

const VALID_ROLES: ReadonlySet<string> = new Set(["owner", "bot", "system"]);
const ISO_DATETIME_RE =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,9})?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/u;

function isValidIsoDateTime(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const m = ISO_DATETIME_RE.exec(value);
  if (!m) return false;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  const hour = Number(m[4]);
  const minute = Number(m[5]);
  const second = Number(m[6]);
  if (month < 1 || month > 12 || hour > 23 || minute > 59 || second > 59) return false;
  const maxDay = new Date(Date.UTC(year, month, 0)).getUTCDate();
  if (day < 1 || day > maxDay) return false;
  return Number.isFinite(Date.parse(value));
}

function isTrimmedNonEmptyWithin(value: unknown, maxLength: number): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= maxLength &&
    value === value.trim()
  );
}

function cloneMessage(msg: StoredGroupRoomMessage): StoredGroupRoomMessage {
  return { ...msg };
}

function cloneRoom(room: StoredGroupRoom): StoredGroupRoom {
  return {
    ...room,
    memberBotIds: [...room.memberBotIds],
    messages: room.messages.map(cloneMessage),
  };
}

function validateMemberBotIds(rawIds: ReadonlyArray<string>): Array<string> {
  if (!Array.isArray(rawIds)) {
    throw new WagentBridgeError("validation", "GroupRoom memberBotIds must be an array.");
  }
  const seen = new Set<string>();
  const out: Array<string> = [];
  for (const raw of rawIds) {
    if (typeof raw !== "string") {
      throw new WagentBridgeError("validation", "GroupRoom memberBotIds entries must be strings.");
    }
    const valid = validateSafeEntityId(raw, "GroupRoom member Bot ID");
    if (seen.has(valid)) continue;
    seen.add(valid);
    out.push(valid);
  }
  if (out.length < MIN_GROUP_ROOM_MEMBERS || out.length > MAX_GROUP_ROOM_MEMBERS) {
    throw new WagentBridgeError(
      "validation",
      `GroupRoom requires between ${MIN_GROUP_ROOM_MEMBERS} and ${MAX_GROUP_ROOM_MEMBERS} unique member Bots.`,
    );
  }
  return out;
}

function validateIntInRange(
  value: number | undefined,
  min: number,
  max: number,
  fallback: number,
  label: string,
): number {
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
    throw new WagentBridgeError(
      "validation",
      `${label} must be an integer between ${min} and ${max}.`,
    );
  }
  return value;
}

type ReadFileTaggedResult =
  | { readonly _tag: "missing" }
  | { readonly _tag: "found"; readonly raw: string }
  | { readonly _tag: "error"; readonly error: string };

function readGroupRoomsFileTagged(filePath: string): ReadFileTaggedResult {
  try {
    const stat = NodeFS.lstatSync(filePath);
    if (stat.isSymbolicLink() || !stat.isFile()) {
      return { _tag: "error", error: "group-rooms.json must be a regular file (symlinks refused)" };
    }
    const raw = NodeFS.readFileSync(filePath, "utf8");
    return { _tag: "found", raw };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (code === "ENOENT") return { _tag: "missing" };
    return {
      _tag: "error",
      error: `Failed to read group-rooms.json: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
}

function validatePersistedSnapshot(
  rawText: string,
  nowIso: string,
):
  | { readonly ok: true; readonly snapshot: GroupRoomsSnapshot; readonly reconciled: boolean }
  | { readonly ok: false; readonly error: string } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch (error) {
    return {
      ok: false,
      error: `Invalid JSON in group-rooms.json: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { ok: false, error: "group-rooms.json root must be a JSON object" };
  }
  const obj = parsed as Record<string, unknown>;
  if (obj.version !== 1) {
    return { ok: false, error: `Unsupported group-rooms.json version '${String(obj.version)}'` };
  }
  if (typeof obj.revision !== "number" || !Number.isInteger(obj.revision) || obj.revision < 0) {
    return { ok: false, error: "group-rooms.json revision must be a non-negative integer" };
  }
  if (!Array.isArray(obj.rooms)) {
    return { ok: false, error: "group-rooms.json rooms field must be an array" };
  }
  if (obj.rooms.length > MAX_GROUP_ROOMS) {
    return { ok: false, error: `group-rooms.json exceeds maximum ${MAX_GROUP_ROOMS} rooms` };
  }

  const rooms: Array<StoredGroupRoom> = [];
  const seenIds = new Set<string>();
  let reconciled = false;

  for (let i = 0; i < obj.rooms.length; i += 1) {
    const item = obj.rooms[i];
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      return { ok: false, error: `group-rooms.json rooms[${i}] must be an object` };
    }
    const r = item as Record<string, unknown>;
    if (typeof r.id !== "string" || r.id !== r.id.trim()) {
      return { ok: false, error: `group-rooms.json rooms[${i}].id must be a trimmed string` };
    }
    let id: string;
    try {
      id = validateSafeEntityId(r.id, "GroupRoom ID");
      if (id !== r.id) {
        return { ok: false, error: `group-rooms.json rooms[${i}].id must be canonical lowercase` };
      }
    } catch (error) {
      return {
        ok: false,
        error: `group-rooms.json rooms[${i}]: ${error instanceof Error ? error.message : String(error)}`,
      };
    }
    if (seenIds.has(id)) {
      return { ok: false, error: `Duplicate GroupRoom ID '${id}' in group-rooms.json` };
    }
    seenIds.add(id);

    if (!Array.isArray(r.memberBotIds)) {
      return { ok: false, error: `group-rooms.json rooms[${i}].memberBotIds must be an array` };
    }
    const memberBotIds: Array<string> = [];
    const seenMembers = new Set<string>();
    for (let mIdx = 0; mIdx < r.memberBotIds.length; mIdx += 1) {
      const rawMember = r.memberBotIds[mIdx];
      if (typeof rawMember !== "string" || rawMember !== rawMember.trim()) {
        return {
          ok: false,
          error: `group-rooms.json rooms[${i}].memberBotIds[${mIdx}] must be a trimmed string`,
        };
      }
      let validMember: string;
      try {
        validMember = validateSafeEntityId(rawMember, "GroupRoom member Bot ID");
        if (validMember !== rawMember) {
          return {
            ok: false,
            error: `group-rooms.json rooms[${i}].memberBotIds[${mIdx}] must be canonical lowercase`,
          };
        }
      } catch (error) {
        return {
          ok: false,
          error: `group-rooms.json rooms[${i}].memberBotIds[${mIdx}]: ${error instanceof Error ? error.message : String(error)}`,
        };
      }
      if (seenMembers.has(validMember)) {
        return {
          ok: false,
          error: `group-rooms.json rooms[${i}].memberBotIds contains duplicate '${validMember}'`,
        };
      }
      seenMembers.add(validMember);
      memberBotIds.push(validMember);
    }
    if (
      memberBotIds.length < MIN_GROUP_ROOM_MEMBERS ||
      memberBotIds.length > MAX_GROUP_ROOM_MEMBERS
    ) {
      return {
        ok: false,
        error: `group-rooms.json rooms[${i}].memberBotIds must contain ${MIN_GROUP_ROOM_MEMBERS}..${MAX_GROUP_ROOM_MEMBERS} unique Bot IDs`,
      };
    }

    if (!isTrimmedNonEmptyWithin(r.name, 120)) {
      return { ok: false, error: `group-rooms.json rooms[${i}].name is invalid` };
    }
    if (typeof r.topic !== "string" || r.topic.length > 2_000) {
      return { ok: false, error: `group-rooms.json rooms[${i}].topic is invalid` };
    }
    if (
      typeof r.maxTurns !== "number" ||
      !Number.isInteger(r.maxTurns) ||
      r.maxTurns < 1 ||
      r.maxTurns > MAX_GROUP_ROOM_MAX_TURNS
    ) {
      return { ok: false, error: `group-rooms.json rooms[${i}].maxTurns is invalid` };
    }
    if (
      typeof r.maxTotalTokens !== "number" ||
      !Number.isInteger(r.maxTotalTokens) ||
      r.maxTotalTokens < MIN_GROUP_ROOM_TOTAL_TOKENS ||
      r.maxTotalTokens > MAX_GROUP_ROOM_TOTAL_TOKENS
    ) {
      return { ok: false, error: `group-rooms.json rooms[${i}].maxTotalTokens is invalid` };
    }
    if (
      typeof r.perTurnMaxTokens !== "number" ||
      !Number.isInteger(r.perTurnMaxTokens) ||
      r.perTurnMaxTokens < MIN_GROUP_ROOM_PER_TURN_TOKENS ||
      r.perTurnMaxTokens > MAX_GROUP_ROOM_PER_TURN_TOKENS ||
      r.perTurnMaxTokens > r.maxTotalTokens
    ) {
      return { ok: false, error: `group-rooms.json rooms[${i}].perTurnMaxTokens is invalid` };
    }
    if (
      typeof r.turnTimeoutSeconds !== "number" ||
      !Number.isInteger(r.turnTimeoutSeconds) ||
      r.turnTimeoutSeconds < MIN_GROUP_ROOM_TURN_TIMEOUT_SECONDS ||
      r.turnTimeoutSeconds > MAX_GROUP_ROOM_TURN_TIMEOUT_SECONDS
    ) {
      return { ok: false, error: `group-rooms.json rooms[${i}].turnTimeoutSeconds is invalid` };
    }
    if (typeof r.status !== "string" || !VALID_STATUSES.has(r.status)) {
      return { ok: false, error: `group-rooms.json rooms[${i}].status is invalid` };
    }
    if (
      typeof r.turnsCompleted !== "number" ||
      !Number.isInteger(r.turnsCompleted) ||
      r.turnsCompleted < 0
    ) {
      return { ok: false, error: `group-rooms.json rooms[${i}].turnsCompleted is invalid` };
    }
    if (
      typeof r.totalTokensUsed !== "number" ||
      !Number.isInteger(r.totalTokensUsed) ||
      r.totalTokensUsed < 0
    ) {
      return { ok: false, error: `group-rooms.json rooms[${i}].totalTokensUsed is invalid` };
    }
    if (r.activeRunId !== null && !isTrimmedNonEmptyWithin(r.activeRunId, 128)) {
      return {
        ok: false,
        error: `group-rooms.json rooms[${i}].activeRunId must be null or trimmed 1..128 string`,
      };
    }
    if (r.status === "running" && r.activeRunId === null) {
      return {
        ok: false,
        error: `group-rooms.json rooms[${i}].activeRunId must be non-null when status is 'running'`,
      };
    }
    if (r.status !== "running" && r.activeRunId !== null) {
      return {
        ok: false,
        error: `group-rooms.json rooms[${i}].activeRunId must be null when status is '${r.status}'`,
      };
    }
    if (r.lastError !== null && (typeof r.lastError !== "string" || r.lastError.length > 500)) {
      return {
        ok: false,
        error: `group-rooms.json rooms[${i}].lastError must be null or string <= 500 chars`,
      };
    }
    if (!isValidIsoDateTime(r.createdAt)) {
      return {
        ok: false,
        error: `group-rooms.json rooms[${i}].createdAt must be a valid IsoDateTime`,
      };
    }
    if (!isValidIsoDateTime(r.updatedAt)) {
      return {
        ok: false,
        error: `group-rooms.json rooms[${i}].updatedAt must be a valid IsoDateTime`,
      };
    }
    if (!Array.isArray(r.messages)) {
      return { ok: false, error: `group-rooms.json rooms[${i}].messages must be an array` };
    }
    if (r.messages.length > MAX_GROUP_ROOM_MESSAGES) {
      return {
        ok: false,
        error: `group-rooms.json rooms[${i}].messages exceeds maximum ${MAX_GROUP_ROOM_MESSAGES} messages`,
      };
    }

    const messages: Array<StoredGroupRoomMessage> = [];
    for (let j = 0; j < r.messages.length; j += 1) {
      const m = r.messages[j];
      if (!m || typeof m !== "object" || Array.isArray(m)) {
        return {
          ok: false,
          error: `group-rooms.json rooms[${i}].messages[${j}] must be an object`,
        };
      }
      const msg = m as Record<string, unknown>;
      if (
        !isTrimmedNonEmptyWithin(msg.id, 128) ||
        !isTrimmedNonEmptyWithin(msg.runId, 128) ||
        typeof msg.turnIndex !== "number" ||
        !Number.isInteger(msg.turnIndex) ||
        msg.turnIndex < 0 ||
        typeof msg.role !== "string" ||
        !VALID_ROLES.has(msg.role) ||
        (msg.botId !== null && typeof msg.botId !== "string") ||
        !isTrimmedNonEmptyWithin(msg.botName, 120) ||
        typeof msg.content !== "string" ||
        msg.content.length > MAX_GROUP_ROOM_MESSAGE_CHARS ||
        typeof msg.tokensUsed !== "number" ||
        !Number.isInteger(msg.tokensUsed) ||
        msg.tokensUsed < 0 ||
        !isValidIsoDateTime(msg.createdAt)
      ) {
        return {
          ok: false,
          error: `group-rooms.json rooms[${i}].messages[${j}] has invalid fields`,
        };
      }
      let safeMsgBotId: string | null = null;
      if (msg.botId !== null) {
        if (msg.botId !== msg.botId.trim()) {
          return {
            ok: false,
            error: `group-rooms.json rooms[${i}].messages[${j}].botId must be trimmed`,
          };
        }
        try {
          safeMsgBotId = validateSafeEntityId(msg.botId, "Message Bot ID");
          if (safeMsgBotId !== msg.botId) {
            return {
              ok: false,
              error: `group-rooms.json rooms[${i}].messages[${j}].botId must be canonical lowercase`,
            };
          }
        } catch (error) {
          return {
            ok: false,
            error: `group-rooms.json rooms[${i}].messages[${j}].botId: ${error instanceof Error ? error.message : String(error)}`,
          };
        }
      }
      messages.push({
        id: msg.id,
        runId: msg.runId,
        turnIndex: msg.turnIndex,
        role: msg.role as "owner" | "bot" | "system",
        botId: safeMsgBotId,
        botName: msg.botName,
        content: msg.content,
        tokensUsed: msg.tokensUsed,
        createdAt: msg.createdAt,
      });
    }

    const wasRunning = r.status === "running";
    if (wasRunning) {
      reconciled = true;
    }

    rooms.push({
      id,
      name: r.name,
      topic: r.topic,
      memberBotIds,
      maxTurns: r.maxTurns,
      maxTotalTokens: r.maxTotalTokens,
      perTurnMaxTokens: r.perTurnMaxTokens,
      turnTimeoutSeconds: r.turnTimeoutSeconds,
      status: wasRunning ? "stopped" : (r.status as GroupRoomStatus),
      activeRunId: wasRunning ? null : r.activeRunId,
      turnsCompleted: r.turnsCompleted,
      totalTokensUsed: r.totalTokensUsed,
      lastError: wasRunning ? "Interrupted by server restart." : r.lastError,
      messages,
      createdAt: r.createdAt,
      updatedAt: wasRunning ? nowIso : r.updatedAt,
    });
  }

  return {
    ok: true,
    snapshot: { version: 1, revision: obj.revision, rooms },
    reconciled,
  };
}

export class GroupRoomStore {
  readonly #filePath: string;
  readonly #writeQueue: FileWriteQueue;
  readonly #now: () => Date;
  #snapshot: GroupRoomsSnapshot;
  #ledgerError: string | null = null;

  constructor(options: GroupRoomStoreOptions) {
    this.#filePath = NodePath.join(options.stateDir, "group-rooms.json");
    this.#writeQueue = options.writeQueue ?? new FileWriteQueue();
    this.#now = options.now ?? (() => new Date());
    const read = readGroupRoomsFileTagged(this.#filePath);
    if (read._tag === "missing") {
      this.#snapshot = { version: 1, revision: 0, rooms: [] };
    } else if (read._tag === "error") {
      this.#ledgerError = read.error;
      this.#snapshot = { version: 1, revision: 0, rooms: [] };
    } else {
      const validated = validatePersistedSnapshot(read.raw, this.#now().toISOString());
      if (!validated.ok) {
        this.#ledgerError = validated.error;
        this.#snapshot = { version: 1, revision: 0, rooms: [] };
      } else {
        this.#snapshot = validated.snapshot;
        if (validated.reconciled) {
          void this.#writeQueue
            .enqueue(this.#filePath, async () => {
              await this.#persistSnapshot(this.#snapshot);
            })
            .catch(() => undefined);
        }
      }
    }
  }

  get ledgerError(): string | null {
    return this.#ledgerError;
  }

  assertHealthy(): void {
    if (this.#ledgerError !== null) {
      throw new WagentBridgeError(
        "runtime_failed",
        `GroupRoom ledger is unreadable or corrupt; refusing mutations until repaired (${this.#ledgerError}).`,
      );
    }
  }

  getSnapshot(): GroupRoomsSnapshot {
    return {
      version: 1,
      revision: this.#snapshot.revision,
      rooms: this.#snapshot.rooms.map(cloneRoom),
    };
  }

  getRoom(roomId: string): StoredGroupRoom | null {
    const id = validateSafeEntityId(roomId, "GroupRoom ID");
    const found = this.#snapshot.rooms.find((r) => r.id === id);
    return found ? cloneRoom(found) : null;
  }

  async upsertRoom(input: {
    readonly expectedRevision: number;
    readonly room: UpsertGroupRoomInput;
  }): Promise<{ readonly revision: number; readonly room: StoredGroupRoom }> {
    return await this.#writeQueue.enqueue(this.#filePath, async () => {
      this.assertHealthy();
      this.#assertExpectedRevision(input.expectedRevision);
      const id = validateSafeEntityId(input.room.id, "GroupRoom ID");
      const existing = this.#snapshot.rooms.find((r) => r.id === id);
      if (existing && existing.status === "running") {
        throw new WagentBridgeError(
          "validation",
          `GroupRoom '${id}' is currently running; stop it before modifying configuration.`,
        );
      }
      if (!existing && this.#snapshot.rooms.length >= MAX_GROUP_ROOMS) {
        throw new WagentBridgeError(
          "validation",
          `Maximum number of GroupRooms (${MAX_GROUP_ROOMS}) reached.`,
        );
      }

      const name = input.room.name.trim();
      if (!name || name.length > 120) {
        throw new WagentBridgeError("validation", "GroupRoom name must be 1..120 characters.");
      }
      const topic = (input.room.topic ?? existing?.topic ?? "").trim().slice(0, 2_000);
      const memberBotIds = validateMemberBotIds(input.room.memberBotIds);
      const maxTurns = validateIntInRange(
        input.room.maxTurns,
        1,
        MAX_GROUP_ROOM_MAX_TURNS,
        existing?.maxTurns ?? DEFAULT_GROUP_ROOM_MAX_TURNS,
        "maxTurns",
      );
      const maxTotalTokens = validateIntInRange(
        input.room.maxTotalTokens,
        MIN_GROUP_ROOM_TOTAL_TOKENS,
        MAX_GROUP_ROOM_TOTAL_TOKENS,
        existing?.maxTotalTokens ?? DEFAULT_GROUP_ROOM_TOTAL_TOKENS,
        "maxTotalTokens",
      );
      const perTurnMaxTokens = Math.min(
        maxTotalTokens,
        validateIntInRange(
          input.room.perTurnMaxTokens,
          MIN_GROUP_ROOM_PER_TURN_TOKENS,
          MAX_GROUP_ROOM_PER_TURN_TOKENS,
          existing?.perTurnMaxTokens ?? DEFAULT_GROUP_ROOM_PER_TURN_TOKENS,
          "perTurnMaxTokens",
        ),
      );
      const turnTimeoutSeconds = validateIntInRange(
        input.room.turnTimeoutSeconds,
        MIN_GROUP_ROOM_TURN_TIMEOUT_SECONDS,
        MAX_GROUP_ROOM_TURN_TIMEOUT_SECONDS,
        existing?.turnTimeoutSeconds ?? DEFAULT_GROUP_ROOM_TURN_TIMEOUT_SECONDS,
        "turnTimeoutSeconds",
      );

      const nowIso = this.#now().toISOString();
      const nextRoom: StoredGroupRoom = {
        id,
        name,
        topic,
        memberBotIds,
        maxTurns,
        maxTotalTokens,
        perTurnMaxTokens,
        turnTimeoutSeconds,
        status: existing?.status ?? "idle",
        activeRunId: null,
        turnsCompleted: existing?.turnsCompleted ?? 0,
        totalTokensUsed: existing?.totalTokensUsed ?? 0,
        lastError: existing?.lastError ?? null,
        messages: existing ? existing.messages.map(cloneMessage) : [],
        createdAt: existing?.createdAt ?? nowIso,
        updatedAt: nowIso,
      };
      const nextRooms = existing
        ? this.#snapshot.rooms.map((r) => (r.id === id ? nextRoom : r))
        : [...this.#snapshot.rooms, nextRoom];
      const nextSnapshot: GroupRoomsSnapshot = {
        version: 1,
        revision: this.#snapshot.revision + 1,
        rooms: nextRooms,
      };
      await this.#persistSnapshot(nextSnapshot);
      this.#snapshot = nextSnapshot;
      return { revision: nextSnapshot.revision, room: cloneRoom(nextRoom) };
    });
  }

  async deleteRoom(input: {
    readonly expectedRevision: number;
    readonly roomId: string;
  }): Promise<{ readonly revision: number; readonly deleted: boolean }> {
    return await this.#writeQueue.enqueue(this.#filePath, async () => {
      this.assertHealthy();
      this.#assertExpectedRevision(input.expectedRevision);
      const id = validateSafeEntityId(input.roomId, "GroupRoom ID");
      const existing = this.#snapshot.rooms.find((r) => r.id === id);
      if (!existing) {
        return { revision: this.#snapshot.revision, deleted: false };
      }
      if (existing.status === "running") {
        throw new WagentBridgeError(
          "validation",
          `GroupRoom '${id}' is currently running; stop it before deleting.`,
        );
      }
      const nextSnapshot: GroupRoomsSnapshot = {
        version: 1,
        revision: this.#snapshot.revision + 1,
        rooms: this.#snapshot.rooms.filter((r) => r.id !== id),
      };
      await this.#persistSnapshot(nextSnapshot);
      this.#snapshot = nextSnapshot;
      return { revision: nextSnapshot.revision, deleted: true };
    });
  }

  /**
   * Updates runtime execution state (status, budgets, messages) atomically without requiring a UI CAS revision.
   */
  async mutateRoomState(
    roomId: string,
    updater: (current: StoredGroupRoom) => StoredGroupRoom,
  ): Promise<StoredGroupRoom> {
    return await this.#writeQueue.enqueue(this.#filePath, async () => {
      this.assertHealthy();
      const id = validateSafeEntityId(roomId, "GroupRoom ID");
      const existing = this.#snapshot.rooms.find((r) => r.id === id);
      if (!existing) {
        throw new WagentBridgeError("validation", `GroupRoom '${id}' does not exist.`);
      }
      const updated = updater(cloneRoom(existing));
      const boundedMessages = updated.messages.slice(-MAX_GROUP_ROOM_MESSAGES).map((m) => ({
        ...m,
        content: m.content.slice(0, MAX_GROUP_ROOM_MESSAGE_CHARS),
      }));
      const nextRoom: StoredGroupRoom = {
        ...updated,
        messages: boundedMessages,
        lastError: updated.lastError ? updated.lastError.slice(0, 500) : null,
        updatedAt: this.#now().toISOString(),
      };
      const nextSnapshot: GroupRoomsSnapshot = {
        version: 1,
        revision: this.#snapshot.revision,
        rooms: this.#snapshot.rooms.map((r) => (r.id === id ? nextRoom : r)),
      };
      await this.#persistSnapshot(nextSnapshot);
      this.#snapshot = nextSnapshot;
      return cloneRoom(nextRoom);
    });
  }

  /**
   * Cascade cleanup when a Bot is deleted: removes `botId` from every GroupRoom's `memberBotIds`;
   * deletes any room whose remaining member count drops below 2.
   */
  async removeBotFromAllRooms(
    botId: string,
  ): Promise<{ readonly updated: number; readonly deleted: number }> {
    return await this.#writeQueue.enqueue(this.#filePath, async () => {
      this.assertHealthy();
      const id = validateSafeEntityId(botId, "Bot ID");
      let updated = 0;
      let deleted = 0;
      const nowIso = this.#now().toISOString();
      const nextRooms: Array<StoredGroupRoom> = [];

      for (const room of this.#snapshot.rooms) {
        if (!room.memberBotIds.includes(id)) {
          nextRooms.push(room);
          continue;
        }
        const remaining = room.memberBotIds.filter((memberId) => memberId !== id);
        if (remaining.length < MIN_GROUP_ROOM_MEMBERS) {
          deleted += 1;
          continue;
        }
        updated += 1;
        nextRooms.push({
          ...room,
          memberBotIds: remaining,
          status: room.status === "running" ? "stopped" : room.status,
          activeRunId: null,
          updatedAt: nowIso,
        });
      }

      if (updated === 0 && deleted === 0) {
        return { updated: 0, deleted: 0 };
      }

      const nextSnapshot: GroupRoomsSnapshot = {
        version: 1,
        revision: this.#snapshot.revision + 1,
        rooms: nextRooms,
      };
      await this.#persistSnapshot(nextSnapshot);
      this.#snapshot = nextSnapshot;
      return { updated, deleted };
    });
  }

  #assertExpectedRevision(expectedRevision: number): void {
    if (!Number.isInteger(expectedRevision) || expectedRevision !== this.#snapshot.revision) {
      throw new WagentBridgeError(
        "validation",
        `GroupRooms revision conflict (expected ${expectedRevision}, current ${this.#snapshot.revision}). Refresh and retry.`,
      );
    }
  }

  async #persistSnapshot(snapshot: GroupRoomsSnapshot): Promise<void> {
    this.assertHealthy();
    await atomicWriteJson(this.#filePath, snapshot, { mode: 0o600 });
  }
}
