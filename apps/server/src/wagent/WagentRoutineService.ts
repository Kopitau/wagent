// @effect-diagnostics nodeBuiltinImport:off -- Uses NodeCrypto for CSPRNG tokens/SHA-256 keys and atomicFs JSON persistence for independent WagentRoutineService.
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import {
  MIN_SCHEDULED_TASK_INTERVAL_MS,
  WagentRuntimeError,
  WagentValidationError,
  type ScheduledTaskSchedule,
  type ScheduledTaskWebhookSignature,
  type WagentRoutineDeliveryMode,
  type WagentRoutineMissedPolicy,
  type WagentRoutineRecord,
  type WagentRoutineRunRecord,
  type WagentRoutineRunStatus,
  type WagentRoutineRunTrigger,
  type WagentRpcError,
  type WagentUpsertRoutinePayload,
} from "@t3tools/contracts";
import {
  FileWriteQueue,
  WagentBridgeError,
  atomicWriteJson,
  routineSecretKey,
  validateIanaTimezone,
  validateSafeEntityId,
} from "@t3tools/wagent-bridge";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FiberSet from "effect/FiberSet";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Semaphore from "effect/Semaphore";
import * as Digest from "effect/crypto/Digest";
import * as Mac from "effect/crypto/Mac";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import {
  isMissedFixedTimeRun,
  isSameSchedule,
  nextScheduledRunAt,
  parseTimeOfDay,
} from "../scheduledTasks/Schedule.ts";
import {
  describeFailedWebhookFilter,
  findFailedWebhookFilter,
} from "../scheduledTasks/webhookFilter.ts";
import { renderWebhookPrompt, type WebhookRequest } from "../scheduledTasks/webhookTemplate.ts";
import { withoutWebhookUrlToken } from "../scheduledTasks/webhookUrlToken.ts";
import {
  constantTimeEquals,
  verifyWebhookSignature,
} from "../scheduledTasks/webhookVerification.ts";
import * as WagentService from "./WagentService.ts";

/** Hook prefix routed to WagentRoutineService in webhookRoute.ts (zero modification to ScheduledTaskService.ts). */
export const HOOK_PREFIX = "wbr-";
export const WEBHOOK_ROUTE_PREFIX = "/api/hooks";

const MAX_ROUTINES_TOTAL = 64;
const MAX_RUNS_PER_ROUTINE = 20;
const MAX_TOTAL_RECENT_RUNS = 200;
const MAX_REPLAY_KEYS = 2_048;
const REPLAY_KEY_TTL_MS = 7 * 24 * 60 * 60 * 1_000;
const MAX_PENDING_COALESCED_WEBHOOKS = 64;
const WEBHOOK_RATE_LIMIT_MAX_REQUESTS = 60;
const WEBHOOK_RATE_LIMIT_WINDOW_MS = 60_000;
const DEFAULT_SCHEDULER_MAX_SLEEP_MS = 30_000;
const MAX_OUTPUT_PREVIEW_CHARS = 4_000;
const MAX_ERROR_CHARS = 500;
const MINUTE_MS = 60_000;
const DAY_MS = 86_400_000;

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

const WEEKDAY_MAP: Readonly<Record<string, number>> = {
  Sun: 0,
  Mon: 1,
  Tue: 2,
  Wed: 3,
  Thu: 4,
  Fri: 5,
  Sat: 6,
};

interface ZonedLocalParts {
  readonly year: number;
  readonly month: number;
  readonly day: number;
  readonly weekDay: number;
  readonly hour: number;
  readonly minute: number;
  readonly second: number;
}

const formatterCache = new Map<string, Intl.DateTimeFormat>();

function getZonedFormatter(timeZone: string): Intl.DateTimeFormat {
  let formatter = formatterCache.get(timeZone);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat("en-US", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      weekday: "short",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hourCycle: "h23",
    });
    if (formatterCache.size > 128) {
      formatterCache.clear();
    }
    formatterCache.set(timeZone, formatter);
  }
  return formatter;
}

function localPartsInTimezone(epochMs: number, timeZone: string): ZonedLocalParts {
  const parts = getZonedFormatter(timeZone).formatToParts(epochMs);
  let year = 1970;
  let month = 1;
  let day = 1;
  let weekDay = 0;
  let hour = 0;
  let minute = 0;
  let second = 0;
  for (const part of parts) {
    switch (part.type) {
      case "year":
        year = Number(part.value);
        break;
      case "month":
        month = Number(part.value);
        break;
      case "day":
        day = Number(part.value);
        break;
      case "weekday":
        weekDay = WEEKDAY_MAP[part.value] ?? 0;
        break;
      case "hour":
        hour = Number(part.value) % 24;
        break;
      case "minute":
        minute = Number(part.value);
        break;
      case "second":
        second = Number(part.value);
        break;
    }
  }
  return { year, month, day, weekDay, hour, minute, second };
}

function compareLocalWallKey(
  parts: ZonedLocalParts,
  target: {
    readonly year: number;
    readonly month: number;
    readonly day: number;
    readonly hour: number;
    readonly minute: number;
  },
): number {
  if (parts.year !== target.year) return parts.year - target.year;
  if (parts.month !== target.month) return parts.month - target.month;
  if (parts.day !== target.day) return parts.day - target.day;
  if (parts.hour !== target.hour) return parts.hour - target.hour;
  if (parts.minute !== target.minute) return parts.minute - target.minute;
  return parts.second;
}

function timezoneOffsetMsAt(epochMs: number, timeZone: string): number {
  const p = localPartsInTimezone(epochMs, timeZone);
  return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - epochMs;
}

function addCalendarDays(
  year: number,
  month: number,
  day: number,
  offsetDays: number,
): {
  readonly year: number;
  readonly month: number;
  readonly day: number;
  readonly weekDay: number;
} {
  const utc = DateTime.makeUnsafe(Date.UTC(year, month - 1, day + offsetDays));
  const parts = DateTime.toPartsUtc(utc);
  return {
    year: parts.year,
    month: parts.month,
    day: parts.day,
    weekDay: parts.weekDay,
  };
}

/**
 * Resolves the UTC epoch millisecond(s) corresponding to local wall time (Y, M, D, hour, minute)
 * in an IANA timezone, handling standard time, DST fall-back overlap (both instants sorted ascending),
 * and DST spring-forward gaps (exact first post-gap minute where local wall clock >= target).
 */
function resolveLocalWallCandidates(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  timeZone: string,
): ReadonlyArray<number> {
  const approx = Date.UTC(year, month - 1, day, hour, minute, 0, 0);
  // Jump to the target timezone's local neighborhood first so zones from UTC-12 to UTC+14
  // all probe across DST spring-forward and fall-back transitions accurately.
  const base1 = approx - timezoneOffsetMsAt(approx, timeZone);
  const base = approx - timezoneOffsetMsAt(base1, timeZone);
  const probes = [
    base - 3 * 3_600_000,
    base - 2 * 3_600_000,
    base - 3_600_000,
    base,
    base + 3_600_000,
    base + 2 * 3_600_000,
    base + 3 * 3_600_000,
  ];
  const exactMatches = new Set<number>();
  for (const probe of probes) {
    const off1 = timezoneOffsetMsAt(probe, timeZone);
    const cand1 = approx - off1;
    const p1 = localPartsInTimezone(cand1, timeZone);
    if (
      p1.year === year &&
      p1.month === month &&
      p1.day === day &&
      p1.hour === hour &&
      p1.minute === minute &&
      p1.second === 0
    ) {
      exactMatches.add(cand1);
      continue;
    }
    const off2 = timezoneOffsetMsAt(cand1, timeZone);
    const cand2 = approx - off2;
    const p2 = localPartsInTimezone(cand2, timeZone);
    if (
      p2.year === year &&
      p2.month === month &&
      p2.day === day &&
      p2.hour === hour &&
      p2.minute === minute &&
      p2.second === 0
    ) {
      exactMatches.add(cand2);
    }
  }
  if (exactMatches.size > 0) {
    return [...exactMatches].toSorted((a, b) => a - b);
  }

  // DST spring-forward gap: binary-search minute-aligned UTC epoch in [approx - 15h, approx + 15h]
  // for the earliest instant where local wall clock >= (year, month, day, hour, minute).
  const target = { year, month, day, hour, minute };
  let lo = Math.floor((approx - 15 * 3_600_000) / MINUTE_MS);
  let hi = Math.ceil((approx + 15 * 3_600_000) / MINUTE_MS);
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2);
    const parts = localPartsInTimezone(mid * MINUTE_MS, timeZone);
    if (compareLocalWallKey(parts, target) < 0) {
      lo = mid + 1;
    } else {
      hi = mid;
    }
  }
  return [lo * MINUTE_MS];
}

/**
 * Computes the next UTC epoch ms strictly greater than `fromMs` for a `fixed_time` schedule in an IANA timezone.
 */
export function computeNextFixedTimeInTimezone(
  timeOfDay: string,
  weekdays: ReadonlyArray<number> | undefined,
  timeZone: string,
  fromMs: number,
): number | null {
  const validTz = validateIanaTimezone(timeZone);
  const parsed = parseTimeOfDay(timeOfDay);
  if (parsed === null) return null;
  const weekdaySet = weekdays && weekdays.length > 0 ? new Set(weekdays) : null;
  const fromLocal = localPartsInTimezone(fromMs, validTz);

  for (let dayOffset = 0; dayOffset <= 8; dayOffset += 1) {
    const cal = addCalendarDays(fromLocal.year, fromLocal.month, fromLocal.day, dayOffset);
    if (weekdaySet !== null && !weekdaySet.has(cal.weekDay)) continue;
    const candidates = resolveLocalWallCandidates(
      cal.year,
      cal.month,
      cal.day,
      parsed.hour,
      parsed.minute,
      validTz,
    );
    for (const candidateMs of candidates) {
      if (candidateMs > fromMs) {
        return candidateMs;
      }
    }
  }
  return null;
}

/**
 * Computes the next UTC epoch ms strictly greater than `fromMs` for any routine schedule,
 * reusing `Schedule.ts` (`nextScheduledRunAt`) for `interval`/`once` and IANA timezone resolution for `fixed_time`.
 */
function computeNextRoutineRunAt(
  schedule: ScheduledTaskSchedule,
  timeZone: string,
  fromMs: number,
): number | null {
  if (schedule.type === "webhook") return null;
  if (schedule.type === "fixed_time") {
    return computeNextFixedTimeInTimezone(schedule.timeOfDay, schedule.weekdays, timeZone, fromMs);
  }
  const next = nextScheduledRunAt(schedule, DateTime.makeUnsafe(fromMs));
  return next === null ? null : DateTime.toEpochMillis(next);
}

export interface RoutineDueEvaluation {
  readonly shouldRun: boolean;
  readonly skippedMissed: boolean;
  readonly disableAfter: boolean;
  readonly coalescedCount: number;
  readonly effectiveScheduledForMs: number;
  readonly nextRunAtMs: number | null;
}

/**
 * Evaluates sleep/wake coalescing when a scheduled routine's `dueMs <= nowMs`.
 * Guarantees at most ONE catch-up execution after arbitrary sleep duration, with `nextRunAtMs` strictly > `nowMs`.
 */
export function evaluateRoutineDueWindow(input: {
  readonly schedule: ScheduledTaskSchedule;
  readonly timeZone: string;
  readonly missedPolicy: WagentRoutineMissedPolicy;
  readonly dueMs: number;
  readonly nowMs: number;
}): RoutineDueEvaluation {
  const { schedule, timeZone, missedPolicy, dueMs, nowMs } = input;
  if (schedule.type === "interval") {
    const everyMs = Math.max(schedule.everyMs, MIN_SCHEDULED_TASK_INTERVAL_MS);
    const elapsed = Math.max(0, nowMs - dueMs);
    const totalSlots = Math.floor(elapsed / everyMs) + 1;
    const latestDueMs = dueMs + (totalSlots - 1) * everyMs;
    const nextRunAtMs = dueMs + totalSlots * everyMs;
    return {
      shouldRun: true,
      skippedMissed: false,
      disableAfter: false,
      coalescedCount: Math.max(0, totalSlots - 1),
      effectiveScheduledForMs: latestDueMs,
      nextRunAtMs,
    };
  }

  if (schedule.type === "once") {
    return {
      shouldRun: true,
      skippedMissed: false,
      disableAfter: true,
      coalescedCount: 0,
      effectiveScheduledForMs: dueMs,
      nextRunAtMs: null,
    };
  }

  if (schedule.type === "fixed_time") {
    const nextFutureMs = computeNextRoutineRunAt(schedule, timeZone, nowMs);
    let slotCount = 1;
    let latestDueMs = dueMs;
    let cursorMs = dueMs;
    const maxSteps = 400;
    while (slotCount < maxSteps) {
      const nextSlot = computeNextRoutineRunAt(schedule, timeZone, cursorMs);
      if (nextSlot === null || nextSlot > nowMs) break;
      latestDueMs = nextSlot;
      cursorMs = nextSlot;
      slotCount += 1;
    }
    // If sleep exceeded 400 days, fast-forward latestDueMs near nowMs.
    if (slotCount >= maxSteps && nowMs - cursorMs > DAY_MS) {
      const probeStart = nowMs - 8 * DAY_MS;
      let probeCursor = probeStart;
      for (let i = 0; i < 16; i += 1) {
        const nextSlot = computeNextRoutineRunAt(schedule, timeZone, probeCursor);
        if (nextSlot === null || nextSlot > nowMs) break;
        latestDueMs = nextSlot;
        probeCursor = nextSlot;
      }
    }

    const missed = isMissedFixedTimeRun(
      schedule,
      DateTime.makeUnsafe(latestDueMs),
      DateTime.makeUnsafe(nowMs),
    );
    if (missed && missedPolicy === "skip") {
      return {
        shouldRun: false,
        skippedMissed: true,
        disableAfter: false,
        coalescedCount: slotCount,
        effectiveScheduledForMs: latestDueMs,
        nextRunAtMs: nextFutureMs,
      };
    }
    return {
      shouldRun: true,
      skippedMissed: false,
      disableAfter: false,
      coalescedCount: Math.max(0, slotCount - 1),
      effectiveScheduledForMs: latestDueMs,
      nextRunAtMs: nextFutureMs,
    };
  }

  return {
    shouldRun: false,
    skippedMissed: false,
    disableAfter: false,
    coalescedCount: 0,
    effectiveScheduledForMs: dueMs,
    nextRunAtMs: null,
  };
}

function isoFromMs(ms: number): string {
  return DateTime.formatIso(DateTime.makeUnsafe(ms));
}

function toSafePreview(text: string): string {
  const masked = withoutWebhookUrlToken(text);
  if (masked.length <= MAX_OUTPUT_PREVIEW_CHARS) return masked;
  return `${masked.slice(0, MAX_OUTPUT_PREVIEW_CHARS - 16)}\n...[truncated]`;
}

function toSafeError(text: string): string {
  const masked = withoutWebhookUrlToken(text);
  return masked.length <= MAX_ERROR_CHARS ? masked : `${masked.slice(0, MAX_ERROR_CHARS - 3)}...`;
}

function sha256Hex(value: string): string {
  return NodeCrypto.createHash("sha256").update(value, "utf8").digest("hex");
}

function randomUrlToken(): string {
  return NodeCrypto.randomBytes(32).toString("base64url");
}

function randomFrameId(): string {
  return NodeCrypto.randomBytes(8).toString("hex");
}

function renderDedupeKeyHash(template: string | undefined, request: WebhookRequest): string {
  if (template === undefined) return "";
  const rendered = renderWebhookPrompt(template, request, "", true);
  if (rendered.missing.length > 0 || rendered.prompt === "") return "";
  return sha256Hex(rendered.prompt);
}

function buildRoutineHookId(routineId: string): string {
  const validId = validateSafeEntityId(routineId, "Routine ID");
  return `${HOOK_PREFIX}${validId}`;
}

function buildRoutineWebhookPath(hookId: string, token: string): string {
  return `${WEBHOOK_ROUTE_PREFIX}/${encodeURIComponent(hookId)}/${encodeURIComponent(token)}`;
}

function buildMaskedRoutineWebhookPath(hookId: string): string {
  return withoutWebhookUrlToken(buildRoutineWebhookPath(hookId, "placeholder-token"));
}

interface StoredRoutineConfig {
  readonly id: string;
  readonly botId: string;
  readonly name: string;
  readonly prompt: string;
  readonly enabled: boolean;
  readonly timezone: string;
  readonly schedule: ScheduledTaskSchedule;
  readonly missedPolicy: WagentRoutineMissedPolicy;
  readonly delivery: WagentRoutineDeliveryMode;
  readonly deliveryChannelId?: string | undefined;
  readonly hookId: string | null;
  readonly incarnationId?: string | undefined;
  readonly webhookEpoch?: string | undefined;
  readonly webhookAuthVersion?: string | undefined;
  readonly hasWebhookSecret: boolean;
  readonly nextRunAt: string | null;
  readonly lastRunAt: string | null;
  readonly lastRunStatus: WagentRoutineRunStatus | null;
  readonly lastError: string | null;
  readonly coalescedCount: number;
  readonly createdAt: string;
  readonly updatedAt: string;
}

interface StoredRoutinesFile {
  readonly version: 1;
  readonly revision: number;
  readonly routines: ReadonlyArray<StoredRoutineConfig>;
  readonly updatedAt: string;
}

interface StoredReplayKeyEntry {
  readonly routineId: string;
  readonly webhookEpoch?: string | undefined;
  readonly replayKey: string;
  readonly deliveryId: string;
  readonly expiresAtMs: number;
}

interface StoredPendingCoalescedWebhook {
  readonly deliveryId: string;
  readonly routineId: string;
  readonly webhookEpoch?: string | undefined;
  readonly coalesceKey: string;
  readonly dueAtMs: number;
  readonly coalescedDeliveryCount: number;
  readonly request: WebhookRequest;
}

interface StoredPendingRoutineCleanup {
  readonly routineId: string;
  readonly botId: string;
  readonly incarnationId?: string | undefined;
}

interface StoredRoutinesRuntimeState {
  readonly version: 1;
  readonly recentRuns: ReadonlyArray<WagentRoutineRunRecord>;
  readonly replayKeys: ReadonlyArray<StoredReplayKeyEntry>;
  readonly pendingWebhooks: ReadonlyArray<StoredPendingCoalescedWebhook>;
  readonly pendingRoutineCleanups?: ReadonlyArray<StoredPendingRoutineCleanup> | undefined;
  readonly updatedAt: string;
}

export interface WagentRoutineWebhookInput {
  readonly hookId: string;
  readonly token: string;
  readonly method: string;
  readonly path: string;
  readonly query: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: Uint8Array;
  readonly bodyText: string;
  readonly relayDeliveryId?: string | undefined;
  readonly receivedAt?: string | undefined;
}

export type WagentRoutineWebhookResult =
  | { readonly _tag: "accepted"; readonly deliveryId: string; readonly outcome: string }
  | { readonly _tag: "not_found" }
  | { readonly _tag: "rejected_signature" }
  | { readonly _tag: "disabled" }
  | { readonly _tag: "blocked_by_policy" }
  | { readonly _tag: "rate_limited"; readonly outcome: "rate_limited" | "queue_full" }
  | { readonly _tag: "expired" };

export interface WagentRoutineServiceOptions {
  readonly schedulerEnabled?: boolean | undefined;
  readonly maxSchedulerSleepMs?: number | undefined;
  readonly maxReplayKeys?: number | undefined;
  readonly maxPendingWebhooks?: number | undefined;
  readonly resolvePublicOrigin?: Effect.Effect<Option.Option<string>> | undefined;
  readonly writeJsonFile?:
    | ((
        filePath: string,
        payload: unknown,
        options: { readonly queue: FileWriteQueue; readonly mode: number },
      ) => Promise<void>)
    | undefined;
}

export class WagentRoutineService extends Context.Service<
  WagentRoutineService,
  {
    readonly listRoutines: (input?: { readonly botId?: string | undefined }) => Effect.Effect<
      {
        readonly revision: number;
        readonly routines: ReadonlyArray<WagentRoutineRecord>;
        readonly recentRuns: ReadonlyArray<WagentRoutineRunRecord>;
      },
      WagentRpcError
    >;
    readonly upsertRoutine: (input: {
      readonly expectedRevision: number;
      readonly routine: WagentUpsertRoutinePayload;
    }) => Effect.Effect<
      {
        readonly revision: number;
        readonly routine: WagentRoutineRecord;
        readonly webhookUrl: string | null;
        readonly webhookPath: string | null;
      },
      WagentRpcError
    >;
    readonly deleteRoutine: (input: {
      readonly expectedRevision: number;
      readonly routineId: string;
    }) => Effect.Effect<
      {
        readonly revision: number;
        readonly routineId: string;
        readonly deleted: boolean;
      },
      WagentRpcError
    >;
    readonly deleteRoutinesForBot: (botId: string) => Effect.Effect<number, WagentRpcError>;
    readonly runRoutineNow: (input: {
      readonly routineId: string;
    }) => Effect.Effect<WagentRoutineRunRecord, WagentRpcError>;
    readonly rotateRoutineWebhookToken: (input: {
      readonly expectedRevision: number;
      readonly routineId: string;
    }) => Effect.Effect<
      {
        readonly revision: number;
        readonly routine: WagentRoutineRecord;
        readonly webhookUrl: string | null;
        readonly webhookPath: string;
      },
      WagentRpcError
    >;
    readonly triggerWebhook: (
      input: WagentRoutineWebhookInput,
    ) => Effect.Effect<WagentRoutineWebhookResult, WagentRpcError>;
    /** Runs one scheduler tick immediately (used by the timer loop and deterministic tests). */
    readonly runSchedulerTick: Effect.Effect<void>;
    /** Waits until all currently dispatched routine subruns settle (used by tests & graceful drain). */
    readonly awaitIdle: Effect.Effect<void>;
  }
>()("t3/wagent/WagentRoutineService") {}

function toRoutineRecord(stored: StoredRoutineConfig): WagentRoutineRecord {
  return {
    id: stored.id,
    botId: stored.botId,
    name: stored.name,
    prompt: stored.prompt,
    enabled: stored.enabled,
    timezone: stored.timezone,
    schedule: stored.schedule,
    missedPolicy: stored.missedPolicy,
    delivery: stored.delivery,
    ...(stored.deliveryChannelId ? { deliveryChannelId: stored.deliveryChannelId } : {}),
    hookId: stored.hookId,
    webhookPathMasked: stored.hookId ? buildMaskedRoutineWebhookPath(stored.hookId) : null,
    hasWebhookSecret: stored.hasWebhookSecret,
    nextRunAt: stored.nextRunAt,
    lastRunAt: stored.lastRunAt,
    lastRunStatus: stored.lastRunStatus,
    lastError: stored.lastError,
    coalescedCount: stored.coalescedCount,
    createdAt: stored.createdAt,
    updatedAt: stored.updatedAt,
  };
}

function safeReason(text: string): string {
  const masked = withoutWebhookUrlToken(text).trim() || "Wagent routine error";
  return masked.length <= 400 ? masked : `${masked.slice(0, 397)}...`;
}

function mapBridgeOrUnknownError(error: unknown): WagentRpcError {
  if (error instanceof WagentBridgeError) {
    if (error.code === "validation") {
      return new WagentValidationError({ reason: safeReason(error.message) });
    }
    return new WagentRuntimeError({ reason: safeReason(error.message) });
  }
  if (error && typeof error === "object" && "_tag" in error) {
    const tag = String((error as { _tag?: unknown })._tag);
    if (
      tag === "WagentValidationError" ||
      tag === "WagentRuntimeError" ||
      tag === "WagentUnavailableError"
    ) {
      return error as WagentRpcError;
    }
  }
  return new WagentRuntimeError({
    reason: safeReason(
      error instanceof Error ? error.message : String(error ?? "Wagent routine error"),
    ),
  });
}

type ReadJsonFileResult<T> =
  | { readonly _tag: "missing" }
  | { readonly _tag: "found"; readonly value: T };

async function readJsonFileSafe<T>(filePath: string): Promise<ReadJsonFileResult<T>> {
  try {
    const stat = await NodeFSP.lstat(filePath);
    if (stat.isSymbolicLink() || !stat.isFile()) {
      throw new WagentBridgeError(
        "validation",
        `Refused reading non-regular routine state file '${NodePath.basename(filePath)}'.`,
      );
    }
    const raw = await NodeFSP.readFile(filePath, "utf8");
    return { _tag: "found", value: JSON.parse(raw) as T };
  } catch (error) {
    if (error instanceof WagentBridgeError) throw error;
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (code === "ENOENT") return { _tag: "missing" };
    throw new WagentBridgeError(
      "runtime_failed",
      `Failed to read '${NodePath.basename(filePath)}': ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

function validateLoadedRuntimeState(
  raw: unknown,
  routines: ReadonlyMap<string, StoredRoutineConfig>,
):
  | {
      readonly ok: true;
      readonly state: StoredRoutinesRuntimeState;
      readonly pendingRoutineCleanups: Array<StoredPendingRoutineCleanup>;
    }
  | { readonly ok: false; readonly error: string } {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, error: "routines-state.json must be a JSON object" };
  }
  const obj = raw as Record<string, unknown>;
  if (obj.version !== 1) {
    return { ok: false, error: `Unsupported routines-state.json version '${String(obj.version)}'` };
  }
  if (obj.recentRuns !== undefined && !Array.isArray(obj.recentRuns)) {
    return { ok: false, error: "routines-state.json field 'recentRuns' must be an array" };
  }
  if (obj.replayKeys !== undefined && !Array.isArray(obj.replayKeys)) {
    return { ok: false, error: "routines-state.json field 'replayKeys' must be an array" };
  }
  if (obj.pendingWebhooks !== undefined && !Array.isArray(obj.pendingWebhooks)) {
    return { ok: false, error: "routines-state.json field 'pendingWebhooks' must be an array" };
  }

  const parsedPendingCleanups: Array<StoredPendingRoutineCleanup> = [];
  const hasPendingField =
    Object.prototype.hasOwnProperty.call(obj, "pendingRoutineCleanups") &&
    obj.pendingRoutineCleanups !== undefined;
  if (hasPendingField) {
    if (!Array.isArray(obj.pendingRoutineCleanups)) {
      return {
        ok: false,
        error: "routines-state.json field 'pendingRoutineCleanups' must be an array",
      };
    }
    const seenByRoutineId = new Map<string, StoredPendingRoutineCleanup>();
    for (let i = 0; i < obj.pendingRoutineCleanups.length; i += 1) {
      const entry = obj.pendingRoutineCleanups[i];
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
        return {
          ok: false,
          error: `routines-state.json pendingRoutineCleanups[${i}] must be an object`,
        };
      }
      const record = entry as Record<string, unknown>;
      if (typeof record.routineId !== "string" || record.routineId !== record.routineId.trim()) {
        return {
          ok: false,
          error: `routines-state.json pendingRoutineCleanups[${i}].routineId must be a trimmed string`,
        };
      }
      if (typeof record.botId !== "string" || record.botId !== record.botId.trim()) {
        return {
          ok: false,
          error: `routines-state.json pendingRoutineCleanups[${i}].botId must be a trimmed string`,
        };
      }
      let validRoutineId: string;
      let validBotId: string;
      try {
        validRoutineId = validateSafeEntityId(record.routineId, "Routine ID");
        validBotId = validateSafeEntityId(record.botId, "Bot ID");
      } catch (error) {
        return {
          ok: false,
          error: `routines-state.json pendingRoutineCleanups[${i}] invalid ID: ${error instanceof Error ? error.message : String(error)}`,
        };
      }
      let incarnationId: string | undefined;
      if (
        Object.prototype.hasOwnProperty.call(record, "incarnationId") &&
        record.incarnationId !== undefined
      ) {
        if (typeof record.incarnationId !== "string" || record.incarnationId.trim().length === 0) {
          return {
            ok: false,
            error: `routines-state.json pendingRoutineCleanups[${i}].incarnationId must be a non-empty string`,
          };
        }
        incarnationId = record.incarnationId;
      }
      const normalized: StoredPendingRoutineCleanup = {
        routineId: validRoutineId,
        botId: validBotId,
        ...(incarnationId !== undefined ? { incarnationId } : {}),
      };
      const duplicate = seenByRoutineId.get(validRoutineId);
      if (duplicate !== undefined) {
        if (duplicate.botId !== validBotId || duplicate.incarnationId !== incarnationId) {
          return {
            ok: false,
            error: `routines-state.json has conflicting pendingRoutineCleanups entries for '${validRoutineId}'`,
          };
        }
        continue;
      }
      const liveRoutine = routines.get(validRoutineId);
      if (
        liveRoutine !== undefined &&
        (liveRoutine.botId !== validBotId ||
          (incarnationId !== undefined && liveRoutine.incarnationId !== incarnationId))
      ) {
        return {
          ok: false,
          error: `routines-state.json pendingRoutineCleanups entry '${validRoutineId}' conflicts with active routine owner/incarnation`,
        };
      }
      seenByRoutineId.set(validRoutineId, normalized);
      parsedPendingCleanups.push(normalized);
    }
  }

  return {
    ok: true,
    state: obj as unknown as StoredRoutinesRuntimeState,
    pendingRoutineCleanups: parsedPendingCleanups,
  };
}

export function makeLayer(options?: WagentRoutineServiceOptions) {
  return Layer.effect(
    WagentRoutineService,
    Effect.gen(function* () {
      const serverConfig = yield* ServerConfig.ServerConfig;
      const secretStore = yield* ServerSecretStore.ServerSecretStore;
      const wagent = yield* WagentService.WagentService;
      const digest = yield* Digest.Digest;
      const mac = yield* Mac.Mac;
      const managedPolicyOpt = yield* Effect.serviceOption(ManagedPolicy.ManagedPolicy);
      const managedPolicy = Option.getOrUndefined(managedPolicyOpt);

      const wagentStateDir = NodePath.join(serverConfig.stateDir, "wagent");
      const routinesFilePath = NodePath.join(wagentStateDir, "routines.json");
      const runtimeStatePath = NodePath.join(wagentStateDir, "routines-state.json");
      const writeQueue = new FileWriteQueue();
      const mutex = Semaphore.makeUnsafe(1);
      const schedulerFiberSet = yield* FiberSet.make();
      const runFiberSet = yield* FiberSet.make();
      const maxSchedulerSleepMs = Math.max(
        50,
        Math.floor(options?.maxSchedulerSleepMs ?? DEFAULT_SCHEDULER_MAX_SLEEP_MS),
      );
      const maxReplayKeys = Math.max(1, Math.floor(options?.maxReplayKeys ?? MAX_REPLAY_KEYS));
      const maxPendingWebhooks = Math.max(
        1,
        Math.floor(options?.maxPendingWebhooks ?? MAX_PENDING_COALESCED_WEBHOOKS),
      );
      const schedulerEnabled = options?.schedulerEnabled !== false;

      let revision = 0;
      const routines = new Map<string, StoredRoutineConfig>();
      let recentRuns: Array<WagentRoutineRunRecord> = [];
      let replayKeys: Array<StoredReplayKeyEntry> = [];
      let pendingWebhooks: Array<StoredPendingCoalescedWebhook> = [];
      let pendingRoutineCleanups: Array<StoredPendingRoutineCleanup> = [];
      let runtimeStateLedgerError: string | null = null;
      const activeRoutineRunCounts = new Map<string, number>();
      let activeWebhookRunCount = 0;
      const rateLimitBuckets = new Map<string, Array<number>>();
      let shuttingDown = false;
      let wakeDeferred = yield* Deferred.make<void>();

      const isWebhookBlockedByPolicy = (): boolean =>
        managedPolicy !== undefined &&
        ManagedPolicy.deniedBy(managedPolicy, "webhookTasks") !== undefined;

      const isRoutineActive = (routineId: string): boolean =>
        (activeRoutineRunCounts.get(routineId) ?? 0) > 0;

      const reserveRoutineActiveLocked = (routineId: string, isWebhook: boolean): boolean => {
        if (isRoutineActive(routineId)) return false;
        activeRoutineRunCounts.set(routineId, 1);
        if (isWebhook) {
          activeWebhookRunCount += 1;
        }
        return true;
      };

      const releaseRoutineActiveLocked = (routineId: string, isWebhook: boolean): void => {
        activeRoutineRunCounts.delete(routineId);
        if (isWebhook) {
          activeWebhookRunCount = Math.max(0, activeWebhookRunCount - 1);
        }
      };

      const outstandingWebhookCount = (): number => pendingWebhooks.length + activeWebhookRunCount;

      const signalWake = Effect.suspend(() => {
        const current = wakeDeferred;
        return Deferred.succeed(current, undefined).pipe(Effect.asVoid);
      });

      const writeJsonFile =
        options?.writeJsonFile ??
        ((
          filePath: string,
          payload: unknown,
          opts: { readonly queue: FileWriteQueue; readonly mode: number },
        ) => atomicWriteJson(filePath, payload, opts));

      const persistRoutinesLocked = Effect.fn("WagentRoutineService.persistRoutinesLocked")(
        function* () {
          const nowMs = yield* Clock.currentTimeMillis;
          const payload: StoredRoutinesFile = {
            version: 1,
            revision,
            routines: [...routines.values()].toSorted((a, b) => a.id.localeCompare(b.id)),
            updatedAt: isoFromMs(nowMs),
          };
          yield* Effect.tryPromise({
            try: () => writeJsonFile(routinesFilePath, payload, { queue: writeQueue, mode: 0o600 }),
            catch: mapBridgeOrUnknownError,
          });
        },
      );

      const assertRuntimeStateLedgerHealthy = (): Effect.Effect<void, WagentRpcError> =>
        runtimeStateLedgerError === null
          ? Effect.void
          : Effect.fail(
              new WagentRuntimeError({
                reason: safeReason(
                  `Wagent routine runtime-state ledger is unreadable or corrupt; refusing routine mutations and cleanup until repaired (${runtimeStateLedgerError})`,
                ),
              }),
            );

      const persistRuntimeStateLocked = Effect.fn("WagentRoutineService.persistRuntimeStateLocked")(
        function* () {
          yield* assertRuntimeStateLedgerHealthy();
          const nowMs = yield* Clock.currentTimeMillis;
          // Prune ONLY expired replay keys; never slice unexpired entries (preserves 7-day dedupe).
          replayKeys = replayKeys.filter((entry) => entry.expiresAtMs > nowMs);
          recentRuns = recentRuns.slice(0, MAX_TOTAL_RECENT_RUNS);
          const payload: StoredRoutinesRuntimeState = {
            version: 1,
            recentRuns,
            replayKeys,
            pendingWebhooks,
            pendingRoutineCleanups,
            updatedAt: isoFromMs(nowMs),
          };
          yield* Effect.tryPromise({
            try: () => writeJsonFile(runtimeStatePath, payload, { queue: writeQueue, mode: 0o600 }),
            catch: mapBridgeOrUnknownError,
          });
        },
      );

      const appendRunRecordLocked = (record: WagentRoutineRunRecord) => {
        const filtered = recentRuns.filter((r) => r.id !== record.id);
        const perRoutineCount = new Map<string, number>();
        const next: Array<WagentRoutineRunRecord> = [];
        for (const item of [record, ...filtered]) {
          const count = perRoutineCount.get(item.routineId) ?? 0;
          if (count >= MAX_RUNS_PER_ROUTINE) continue;
          perRoutineCount.set(item.routineId, count + 1);
          next.push(item);
          if (next.length >= MAX_TOTAL_RECENT_RUNS) break;
        }
        recentRuns = next;
      };

      const deleteRoutineSecrets = Effect.fn("WagentRoutineService.deleteRoutineSecrets")(
        function* (routineId: string) {
          yield* secretStore
            .remove(routineSecretKey(routineId, "webhook-token"))
            .pipe(Effect.ignore);
          yield* secretStore
            .remove(routineSecretKey(routineId, "webhook-secret"))
            .pipe(Effect.ignore);
        },
      );

      const deleteRoutineSecretsStrict = Effect.fn(
        "WagentRoutineService.deleteRoutineSecretsStrict",
      )(function* (routineId: string) {
        const errors: Array<string> = [];
        for (const suffix of ["webhook-token", "webhook-secret"] as const) {
          const removed = yield* secretStore
            .remove(routineSecretKey(routineId, suffix))
            .pipe(Effect.result);
          if (removed._tag === "Failure") {
            errors.push(`secret(${routineId}/${suffix}): ${safeReason(removed.failure.message)}`);
          }
        }
        return errors;
      });

      const buildPublicWebhookUrl = Effect.fn("WagentRoutineService.buildPublicWebhookUrl")(
        function* (hookId: string, token: string) {
          if (!options?.resolvePublicOrigin) return null;
          const originOpt = yield* options.resolvePublicOrigin.pipe(
            Effect.orElseSucceed(() => Option.none<string>()),
          );
          if (Option.isNone(originOpt)) return null;
          const base = originOpt.value.replace(/\/+$/u, "");
          return `${base}/${encodeURIComponent(hookId)}/${encodeURIComponent(token)}`;
        },
      );

      // Load persisted state on startup (readJsonFileSafe returns _tag: "missing" only on ENOENT; refuse symlinks).
      const loadedRoutinesResult = yield* Effect.tryPromise({
        try: () => readJsonFileSafe<unknown>(routinesFilePath),
        catch: mapBridgeOrUnknownError,
      });
      if (loadedRoutinesResult._tag === "found") {
        const loadedRoutines = loadedRoutinesResult.value;
        if (
          !loadedRoutines ||
          typeof loadedRoutines !== "object" ||
          Array.isArray(loadedRoutines)
        ) {
          return yield* new WagentRuntimeError({
            reason: "Failed to load routines.json: root JSON value must be an object.",
          });
        }
        const routinesFile = loadedRoutines as StoredRoutinesFile;
        revision =
          typeof routinesFile.revision === "number" && Number.isInteger(routinesFile.revision)
            ? Math.max(0, routinesFile.revision)
            : 0;
        if (Array.isArray(routinesFile.routines)) {
          for (const item of routinesFile.routines) {
            if (item && typeof item.id === "string" && typeof item.botId === "string") {
              routines.set(item.id, item);
            }
          }
        }
      }

      const matchesWebhookEpoch = (
        routine: StoredRoutineConfig,
        entryEpoch: string | undefined,
      ): boolean => entryEpoch === routine.webhookEpoch;

      const isSameRoutineIncarnation = (
        expected: StoredRoutineConfig,
        current: StoredRoutineConfig | undefined,
      ): current is StoredRoutineConfig =>
        current !== undefined &&
        current.botId === expected.botId &&
        current.incarnationId === expected.incarnationId &&
        current.createdAt === expected.createdAt &&
        (expected.schedule.type !== "webhook" ||
          (current.schedule.type === "webhook" && current.webhookEpoch === expected.webhookEpoch));

      const startupNowMs = yield* Clock.currentTimeMillis;
      const loadedRuntimeResult = yield* Effect.tryPromise({
        try: () => readJsonFileSafe<unknown>(runtimeStatePath),
        catch: mapBridgeOrUnknownError,
      }).pipe(Effect.result);
      if (loadedRuntimeResult._tag === "Failure") {
        runtimeStateLedgerError = safeReason(loadedRuntimeResult.failure.message);
      } else if (loadedRuntimeResult.success._tag === "found") {
        const validated = validateLoadedRuntimeState(loadedRuntimeResult.success.value, routines);
        if (!validated.ok) {
          runtimeStateLedgerError = validated.error;
        } else {
          const loadedRuntime = validated.state;
          if (Array.isArray(loadedRuntime.recentRuns)) {
            recentRuns = loadedRuntime.recentRuns.slice(0, MAX_TOTAL_RECENT_RUNS);
          }
          if (Array.isArray(loadedRuntime.replayKeys)) {
            replayKeys = loadedRuntime.replayKeys.filter((entry) => {
              if (
                !entry ||
                typeof entry.expiresAtMs !== "number" ||
                entry.expiresAtMs <= startupNowMs
              ) {
                return false;
              }
              const r = routines.get(entry.routineId);
              return (
                r !== undefined &&
                r.schedule.type === "webhook" &&
                matchesWebhookEpoch(r, entry.webhookEpoch)
              );
            });
          }
          if (Array.isArray(loadedRuntime.pendingWebhooks)) {
            pendingWebhooks = loadedRuntime.pendingWebhooks.filter((entry) => {
              if (!entry || typeof entry.routineId !== "string") return false;
              const r = routines.get(entry.routineId);
              return (
                r !== undefined &&
                r.schedule.type === "webhook" &&
                matchesWebhookEpoch(r, entry.webhookEpoch)
              );
            });
          }
          pendingRoutineCleanups = validated.pendingRoutineCleanups;
        }
      }
      if (runtimeStateLedgerError !== null) {
        yield* Effect.logError(
          "Wagent routine runtime-state ledger is unreadable or corrupt; entering fail-closed mode",
          { path: runtimeStatePath, error: runtimeStateLedgerError },
        );
      }

      const executeRoutineRun = Effect.fn("WagentRoutineService.executeRoutineRun")(
        function* (input: {
          readonly routine: StoredRoutineConfig;
          readonly prompt: string;
          readonly trigger: WagentRoutineRunTrigger;
          readonly coalescedCount: number;
          readonly scheduledForMs: number | null;
          readonly forceTaint: boolean;
          readonly preReservedActive: boolean;
          readonly isWebhookSlot: boolean;
          readonly onSlotReleased?: (() => void) | undefined;
        }) {
          let activeHeld = input.preReservedActive;
          const releaseActiveHereLocked = () => {
            if (!activeHeld) return;
            releaseRoutineActiveLocked(input.routine.id, input.isWebhookSlot);
            activeHeld = false;
            input.onSlotReleased?.();
          };
          return yield* Effect.ensuring(
            Effect.gen(function* () {
              const startedAtMs = yield* Clock.currentTimeMillis;
              const runId = `rr_${NodeCrypto.randomUUID().replaceAll("-", "").slice(0, 16)}`;
              const runningRecord: WagentRoutineRunRecord = {
                id: runId,
                routineId: input.routine.id,
                botId: input.routine.botId,
                subrunSessionKey: `bot:${input.routine.botId}:subrun:${runId}`,
                trigger: input.trigger,
                status: "running",
                coalescedCount: input.coalescedCount,
                scheduledFor:
                  input.scheduledForMs === null ? null : isoFromMs(input.scheduledForMs),
                startedAt: isoFromMs(startedAtMs),
                completedAt: null,
                outputPreview: "",
                error: null,
                deliveredToChannels: [],
              };

              // Defense-in-depth ManagedPolicy gate right before webhook execution starts.
              if (
                (input.trigger === "webhook" || input.routine.schedule.type === "webhook") &&
                isWebhookBlockedByPolicy()
              ) {
                const blockedRecord: WagentRoutineRunRecord = {
                  ...runningRecord,
                  subrunSessionKey: null,
                  status: "failed",
                  completedAt: runningRecord.startedAt,
                  error: "Webhook execution blocked by ManagedPolicy.",
                };
                const wroteBlocked = yield* mutex.withPermits(1)(
                  Effect.gen(function* () {
                    releaseActiveHereLocked();
                    const current = routines.get(input.routine.id);
                    if (!isSameRoutineIncarnation(input.routine, current)) {
                      return false;
                    }
                    routines.set(input.routine.id, {
                      ...current,
                      lastRunAt: blockedRecord.startedAt,
                      lastRunStatus: "failed",
                      lastError: blockedRecord.error,
                      updatedAt: blockedRecord.startedAt,
                    });
                    appendRunRecordLocked(blockedRecord);
                    yield* persistRoutinesLocked().pipe(Effect.ignore);
                    yield* persistRuntimeStateLocked().pipe(Effect.ignore);
                    return true;
                  }),
                );
                if (wroteBlocked) {
                  yield* wagent.notifyRoutinesChanged(input.routine.botId).pipe(Effect.ignore);
                }
                return blockedRecord;
              }

              const startOutcome = yield* mutex.withPermits(1)(
                Effect.gen(function* () {
                  const current = routines.get(input.routine.id);
                  if (!isSameRoutineIncarnation(input.routine, current)) {
                    releaseActiveHereLocked();
                    return "stale" as const;
                  }
                  if (!activeHeld) {
                    if (!reserveRoutineActiveLocked(input.routine.id, input.isWebhookSlot)) {
                      return "busy" as const;
                    }
                    activeHeld = true;
                  }
                  routines.set(input.routine.id, {
                    ...current,
                    lastRunAt: runningRecord.startedAt,
                    lastRunStatus: "running",
                    lastError: null,
                    updatedAt: runningRecord.startedAt,
                  });
                  appendRunRecordLocked(runningRecord);
                  yield* persistRoutinesLocked().pipe(Effect.ignore);
                  yield* persistRuntimeStateLocked().pipe(Effect.ignore);
                  return "started" as const;
                }),
              );
              if (startOutcome !== "started") {
                return {
                  ...runningRecord,
                  subrunSessionKey: null,
                  status: startOutcome === "stale" ? ("cancelled" as const) : ("failed" as const),
                  completedAt: runningRecord.startedAt,
                  error:
                    startOutcome === "stale"
                      ? `Routine '${input.routine.id}' was deleted or replaced before execution started.`
                      : `Routine '${input.routine.id}' is already running.`,
                };
              }
              yield* wagent.notifyRoutinesChanged(input.routine.botId).pipe(Effect.ignore);

              const execExit = yield* Effect.exit(
                wagent.runRoutineSubrun({
                  botId: input.routine.botId,
                  routineId: input.routine.id,
                  routineName: input.routine.name,
                  prompt: input.prompt,
                  runId,
                  delivery: input.routine.delivery,
                  ...(input.routine.deliveryChannelId
                    ? { deliveryChannelId: input.routine.deliveryChannelId }
                    : {}),
                  forceTaint: input.forceTaint,
                }),
              );

              const finishedAtMs = yield* Clock.currentTimeMillis;
              const finishedIso = isoFromMs(finishedAtMs);
              let finalRecord: WagentRoutineRunRecord;
              if (Exit.isSuccess(execExit)) {
                const outcome = execExit.value;
                const mappedStatus: WagentRoutineRunStatus =
                  outcome.status === "completed"
                    ? "completed"
                    : outcome.status === "cancelled"
                      ? "cancelled"
                      : "failed";
                finalRecord = {
                  ...runningRecord,
                  subrunSessionKey: outcome.subrunSessionKey,
                  status: mappedStatus,
                  completedAt: finishedIso,
                  outputPreview: toSafePreview(outcome.output),
                  error: outcome.error ? toSafeError(outcome.error) : null,
                  deliveredToChannels: [...outcome.deliveredToChannels],
                };
              } else {
                const errObj = execExit.cause;
                const msg =
                  errObj && typeof errObj === "object" && "message" in errObj
                    ? String((errObj as { message?: unknown }).message)
                    : String(errObj);
                finalRecord = {
                  ...runningRecord,
                  status: "failed",
                  completedAt: finishedIso,
                  error: toSafeError(msg),
                };
              }

              const finishResult = yield* mutex.withPermits(1)(
                Effect.gen(function* () {
                  releaseActiveHereLocked();
                  const current = routines.get(input.routine.id);
                  const stillSameIncarnation = isSameRoutineIncarnation(input.routine, current);
                  if (stillSameIncarnation) {
                    routines.set(input.routine.id, {
                      ...current,
                      lastRunAt: finishedIso,
                      lastRunStatus: finalRecord.status,
                      lastError: finalRecord.error,
                      updatedAt: finishedIso,
                    });
                    appendRunRecordLocked(finalRecord);
                    yield* persistRoutinesLocked().pipe(Effect.ignore);
                    yield* persistRuntimeStateLocked().pipe(Effect.ignore);
                  }
                  return {
                    wroteState: stillSameIncarnation,
                    hasWaitingPending: pendingWebhooks.some(
                      (p) => p.routineId === input.routine.id,
                    ),
                  };
                }),
              );
              if (finishResult.hasWaitingPending) {
                yield* signalWake;
              }
              if (finishResult.wroteState) {
                yield* wagent.notifyRoutinesChanged(input.routine.botId).pipe(Effect.ignore);
              }
              return finalRecord;
            }),
            Effect.suspend(() =>
              activeHeld
                ? mutex
                    .withPermits(1)(
                      Effect.sync(() => {
                        releaseActiveHereLocked();
                        return pendingWebhooks.some((p) => p.routineId === input.routine.id);
                      }),
                    )
                    .pipe(Effect.flatMap((hasWaiting) => (hasWaiting ? signalWake : Effect.void)))
                : Effect.void,
            ),
          );
        },
      );

      const runSchedulerTick: Effect.Effect<void> = Effect.gen(function* () {
        if (shuttingDown || runtimeStateLedgerError !== null) return;
        const nowMs = yield* Clock.currentTimeMillis;
        const touchedBots = new Set<string>();

        // Phase 1 (authoritative file: routines-state.json): drain due pending/coalesced webhook deliveries.
        // Decoupled from Phase 2 so a routines-state.json failure can NEVER roll back or corrupt routines.json.
        yield* mutex.withPermits(1)(
          Effect.uninterruptible(
            Effect.gen(function* () {
              if (shuttingDown) return;
              const prevPendingSnapshot = [...pendingWebhooks];
              const prevRecentRunsSnapshot = [...recentRuns];
              let stateDirty = false;

              const webhookLaunches: Array<{
                readonly routine: StoredRoutineConfig;
                readonly prompt: string;
                readonly trigger: WagentRoutineRunTrigger;
                readonly coalescedCount: number;
                readonly scheduledForMs: number | null;
                readonly forceTaint: boolean;
                readonly preReservedActive: boolean;
                readonly isWebhookSlot: boolean;
              }> = [];
              const routineStatsPatches: Array<{
                readonly routineId: string;
                readonly apply: (current: StoredRoutineConfig) => StoredRoutineConfig;
                readonly botId: string;
              }> = [];

              const stillPending: Array<StoredPendingCoalescedWebhook> = [];
              for (const pending of pendingWebhooks) {
                if (pending.dueAtMs > nowMs) {
                  stillPending.push(pending);
                  continue;
                }
                const routine = routines.get(pending.routineId);
                if (
                  !routine ||
                  !routine.enabled ||
                  routine.schedule.type !== "webhook" ||
                  !matchesWebhookEpoch(routine, pending.webhookEpoch)
                ) {
                  stateDirty = true;
                  continue;
                }
                if (isWebhookBlockedByPolicy()) {
                  const nowIso = isoFromMs(nowMs);
                  const blockedError = "Webhook execution blocked by ManagedPolicy.";
                  appendRunRecordLocked({
                    id: `rr_${NodeCrypto.randomUUID().replaceAll("-", "").slice(0, 16)}`,
                    routineId: routine.id,
                    botId: routine.botId,
                    subrunSessionKey: null,
                    trigger: "webhook",
                    status: "failed",
                    coalescedCount: Math.max(0, pending.coalescedDeliveryCount - 1),
                    scheduledFor: isoFromMs(pending.dueAtMs),
                    startedAt: nowIso,
                    completedAt: nowIso,
                    outputPreview: "",
                    error: blockedError,
                    deliveredToChannels: [],
                  });
                  routineStatsPatches.push({
                    routineId: routine.id,
                    botId: routine.botId,
                    apply: (cur) => ({
                      ...cur,
                      lastRunAt: nowIso,
                      lastRunStatus: "failed",
                      lastError: blockedError,
                      updatedAt: nowIso,
                    }),
                  });
                  stateDirty = true;
                  continue;
                }
                // Enforce single-active overlap per routine: if already active, keep pending item in queue
                // so downstream capacity is not released prematurely and runs stay strictly serialized.
                if (!reserveRoutineActiveLocked(routine.id, true)) {
                  stillPending.push(pending);
                  continue;
                }
                stateDirty = true;
                const rendered = renderWebhookPrompt(
                  routine.prompt,
                  pending.request,
                  randomFrameId(),
                );
                webhookLaunches.push({
                  routine,
                  prompt: rendered.prompt,
                  trigger: "webhook",
                  coalescedCount: Math.max(0, pending.coalescedDeliveryCount - 1),
                  scheduledForMs: pending.dueAtMs,
                  forceTaint: true,
                  preReservedActive: true,
                  isWebhookSlot: true,
                });
                if (pending.coalescedDeliveryCount > 1) {
                  const extraCoalesced = pending.coalescedDeliveryCount - 1;
                  const nowIso = isoFromMs(nowMs);
                  routineStatsPatches.push({
                    routineId: routine.id,
                    botId: routine.botId,
                    apply: (cur) => ({
                      ...cur,
                      coalescedCount: cur.coalescedCount + extraCoalesced,
                      updatedAt: nowIso,
                    }),
                  });
                }
              }

              if (!stateDirty) return;
              pendingWebhooks = stillPending;

              const persistExit = yield* Effect.exit(persistRuntimeStateLocked());
              if (Exit.isFailure(persistExit)) {
                pendingWebhooks = prevPendingSnapshot;
                recentRuns = prevRecentRunsSnapshot;
                for (const item of webhookLaunches) {
                  releaseRoutineActiveLocked(item.routine.id, item.isWebhookSlot);
                }
                return;
              }

              // routines-state.json committed durably: hand off every reserved webhook execution atomically.
              for (const item of webhookLaunches) {
                const forkExit = yield* Effect.exit(
                  FiberSet.run(runFiberSet)(executeRoutineRun(item).pipe(Effect.asVoid)),
                );
                if (Exit.isFailure(forkExit)) {
                  releaseRoutineActiveLocked(item.routine.id, item.isWebhookSlot);
                }
              }

              // Best-effort cosmetic routine stats persistence (never rolls back committed webhook state).
              if (routineStatsPatches.length > 0) {
                for (const patch of routineStatsPatches) {
                  const cur = routines.get(patch.routineId);
                  if (cur) {
                    routines.set(patch.routineId, patch.apply(cur));
                    touchedBots.add(patch.botId);
                  }
                }
                yield* persistRoutinesLocked().pipe(Effect.ignore);
              }
            }),
          ),
        );

        // Phase 2 (authoritative file: routines.json): evaluate due time-based routines (interval / fixed_time / once).
        // Decoupled from Phase 1 so a routines-state.json error can NEVER skip a committed once/interval routine.
        yield* mutex.withPermits(1)(
          Effect.uninterruptible(
            Effect.gen(function* () {
              if (shuttingDown) return;
              const prevRoutinesSnapshot = new Map(routines);
              let routinesDirty = false;

              const scheduledLaunches: Array<{
                readonly routine: StoredRoutineConfig;
                readonly prompt: string;
                readonly trigger: WagentRoutineRunTrigger;
                readonly coalescedCount: number;
                readonly scheduledForMs: number | null;
                readonly forceTaint: boolean;
                readonly preReservedActive: boolean;
                readonly isWebhookSlot: boolean;
              }> = [];
              const skippedRunRecords: Array<WagentRoutineRunRecord> = [];
              const phase2TouchedBots = new Set<string>();

              for (const routine of routines.values()) {
                if (!routine.enabled || routine.schedule.type === "webhook") continue;
                if (routine.nextRunAt === null) {
                  const nextMs = computeNextRoutineRunAt(routine.schedule, routine.timezone, nowMs);
                  routines.set(routine.id, {
                    ...routine,
                    nextRunAt: nextMs === null ? null : isoFromMs(nextMs),
                    ...(nextMs === null && routine.schedule.type === "once"
                      ? { enabled: false }
                      : {}),
                    updatedAt: isoFromMs(nowMs),
                  });
                  routinesDirty = true;
                  continue;
                }

                const dueMs = Date.parse(routine.nextRunAt);
                if (!Number.isFinite(dueMs) || dueMs > nowMs) continue;

                const evaluation = evaluateRoutineDueWindow({
                  schedule: routine.schedule,
                  timeZone: routine.timezone,
                  missedPolicy: routine.missedPolicy,
                  dueMs,
                  nowMs,
                });

                const nextNextRunAt =
                  evaluation.nextRunAtMs === null ? null : isoFromMs(evaluation.nextRunAtMs);

                if (isRoutineActive(routine.id)) {
                  const skippedCount = evaluation.coalescedCount + 1;
                  routines.set(routine.id, {
                    ...routine,
                    nextRunAt: nextNextRunAt,
                    ...(evaluation.disableAfter ? { enabled: false } : {}),
                    coalescedCount: routine.coalescedCount + skippedCount,
                    updatedAt: isoFromMs(nowMs),
                  });
                  routinesDirty = true;
                  phase2TouchedBots.add(routine.botId);
                  continue;
                }

                if (evaluation.skippedMissed) {
                  const nowIso = isoFromMs(nowMs);
                  routines.set(routine.id, {
                    ...routine,
                    nextRunAt: nextNextRunAt,
                    lastRunAt: nowIso,
                    lastRunStatus: "skipped_missed",
                    lastError: "Skipped missed fixed_time run outside grace window.",
                    coalescedCount: routine.coalescedCount + evaluation.coalescedCount,
                    updatedAt: nowIso,
                  });
                  skippedRunRecords.push({
                    id: `rr_${NodeCrypto.randomUUID().replaceAll("-", "").slice(0, 16)}`,
                    routineId: routine.id,
                    botId: routine.botId,
                    subrunSessionKey: null,
                    trigger: "scheduled",
                    status: "skipped_missed",
                    coalescedCount: evaluation.coalescedCount,
                    scheduledFor: isoFromMs(evaluation.effectiveScheduledForMs),
                    startedAt: nowIso,
                    completedAt: nowIso,
                    outputPreview: "",
                    error: "Skipped missed fixed_time run outside grace window.",
                    deliveredToChannels: [],
                  });
                  routinesDirty = true;
                  phase2TouchedBots.add(routine.botId);
                  continue;
                }

                const updatedRoutine: StoredRoutineConfig = {
                  ...routine,
                  nextRunAt: nextNextRunAt,
                  ...(evaluation.disableAfter ? { enabled: false } : {}),
                  coalescedCount: routine.coalescedCount + evaluation.coalescedCount,
                  updatedAt: isoFromMs(nowMs),
                };
                routines.set(routine.id, updatedRoutine);
                routinesDirty = true;
                phase2TouchedBots.add(routine.botId);

                if (evaluation.shouldRun && reserveRoutineActiveLocked(routine.id, false)) {
                  scheduledLaunches.push({
                    routine: updatedRoutine,
                    prompt: updatedRoutine.prompt,
                    trigger: "scheduled",
                    coalescedCount: evaluation.coalescedCount,
                    scheduledForMs: evaluation.effectiveScheduledForMs,
                    forceTaint: false,
                    preReservedActive: true,
                    isWebhookSlot: false,
                  });
                }
              }

              if (!routinesDirty) return;

              const persistExit = yield* Effect.exit(persistRoutinesLocked());
              if (Exit.isFailure(persistExit)) {
                routines.clear();
                for (const [k, v] of prevRoutinesSnapshot) {
                  routines.set(k, v);
                }
                for (const item of scheduledLaunches) {
                  releaseRoutineActiveLocked(item.routine.id, item.isWebhookSlot);
                }
                return;
              }

              // routines.json committed durably: hand off every reserved scheduled execution atomically.
              for (const botId of phase2TouchedBots) {
                touchedBots.add(botId);
              }
              for (const item of scheduledLaunches) {
                const forkExit = yield* Effect.exit(
                  FiberSet.run(runFiberSet)(executeRoutineRun(item).pipe(Effect.asVoid)),
                );
                if (Exit.isFailure(forkExit)) {
                  releaseRoutineActiveLocked(item.routine.id, item.isWebhookSlot);
                }
              }

              // Best-effort skipped_missed history append (never invalidates committed routines.json).
              if (skippedRunRecords.length > 0) {
                for (const rec of skippedRunRecords) {
                  appendRunRecordLocked(rec);
                }
                yield* persistRuntimeStateLocked().pipe(Effect.ignore);
              }
            }),
          ),
        );

        for (const botId of touchedBots) {
          yield* wagent.notifyRoutinesChanged(botId).pipe(Effect.ignore);
        }
      }).pipe(Effect.withSpan("WagentRoutineService.runSchedulerTick"));

      const computeNextWakeDelayMs = Effect.fn("WagentRoutineService.computeNextWakeDelayMs")(
        function* () {
          const nowMs = yield* Clock.currentTimeMillis;
          return yield* mutex.withPermits(1)(
            Effect.sync(() => {
              let earliest = nowMs + maxSchedulerSleepMs;
              for (const routine of routines.values()) {
                if (!routine.enabled || routine.nextRunAt === null) continue;
                const ts = Date.parse(routine.nextRunAt);
                if (Number.isFinite(ts) && ts < earliest) {
                  earliest = ts;
                }
              }
              for (const pending of pendingWebhooks) {
                if (isRoutineActive(pending.routineId)) continue;
                if (pending.dueAtMs < earliest) {
                  earliest = pending.dueAtMs;
                }
              }
              return Math.max(50, Math.min(maxSchedulerSleepMs, earliest - nowMs));
            }),
          );
        },
      );

      if (schedulerEnabled) {
        const isShuttingDown = () => shuttingDown;
        yield* FiberSet.run(schedulerFiberSet)(
          Effect.gen(function* () {
            while (!isShuttingDown()) {
              yield* runSchedulerTick.pipe(Effect.ignore);
              if (isShuttingDown()) break;
              const delayMs = yield* computeNextWakeDelayMs();
              const currentWake = wakeDeferred;
              yield* Deferred.await(currentWake).pipe(
                Effect.timeoutOption(`${delayMs} millis`),
                Effect.asVoid,
                Effect.ignore,
              );
              if (!isShuttingDown()) {
                wakeDeferred = yield* Deferred.make<void>();
              }
            }
          }),
        );
      }

      const listRoutines: WagentRoutineService["Service"]["listRoutines"] = Effect.fn(
        "WagentRoutineService.listRoutines",
      )(function* (input) {
        const filterBotId = input?.botId ? validateSafeEntityId(input.botId, "Bot ID") : undefined;
        return yield* mutex.withPermits(1)(
          Effect.sync(() => {
            const list = [...routines.values()]
              .filter((r) => filterBotId === undefined || r.botId === filterBotId)
              .toSorted((a, b) => a.id.localeCompare(b.id))
              .map(toRoutineRecord);
            const runs = recentRuns.filter(
              (r) => filterBotId === undefined || r.botId === filterBotId,
            );
            return {
              revision,
              routines: list,
              recentRuns: runs,
            };
          }),
        );
      });

      const upsertRoutine: WagentRoutineService["Service"]["upsertRoutine"] = Effect.fn(
        "WagentRoutineService.upsertRoutine",
      )(function* (input) {
        const routineId = yield* Effect.try({
          try: () => validateSafeEntityId(input.routine.id, "Routine ID"),
          catch: mapBridgeOrUnknownError,
        });
        const botId = yield* Effect.try({
          try: () => validateSafeEntityId(input.routine.botId, "Bot ID"),
          catch: mapBridgeOrUnknownError,
        });
        const botCheck = yield* wagent.assertBotCanAttachRoutine(botId);

        const tz = yield* Effect.try({
          try: () => validateIanaTimezone(input.routine.timezone ?? botCheck.timezone),
          catch: mapBridgeOrUnknownError,
        });

        const delivery: WagentRoutineDeliveryMode = input.routine.delivery ?? "none";
        const deliveryChannelId =
          input.routine.deliveryChannelId === null || input.routine.deliveryChannelId === undefined
            ? undefined
            : yield* Effect.try({
                try: () =>
                  validateSafeEntityId(input.routine.deliveryChannelId!, "Delivery channel ID"),
                catch: mapBridgeOrUnknownError,
              });

        const nowMs = yield* Clock.currentTimeMillis;
        const nowIso = isoFromMs(nowMs);

        const outcome = yield* mutex.withPermits(1)(
          Effect.gen(function* () {
            yield* assertRuntimeStateLedgerHealthy();
            if (input.expectedRevision !== revision) {
              return yield* new WagentValidationError({
                reason: `Routines revision mismatch (expected ${input.expectedRevision}, current ${revision}). Reload and retry.`,
              });
            }
            const quarantined = pendingRoutineCleanups.find(
              (entry) => entry.routineId === routineId,
            );
            if (quarantined !== undefined) {
              return yield* new WagentRuntimeError({
                reason: `Routine '${routineId}' is quarantined pending unfinished cleanup for Bot '${quarantined.botId}' and cannot be reused yet.`,
              });
            }
            const existing = routines.get(routineId);
            if (!existing && routines.size >= MAX_ROUTINES_TOTAL) {
              return yield* new WagentValidationError({
                reason: `Maximum of ${MAX_ROUTINES_TOTAL} routines reached.`,
              });
            }
            if (existing && existing.botId !== botId) {
              return yield* new WagentValidationError({
                reason: `Routine '${routineId}' belongs to Bot '${existing.botId}' and cannot be reassigned to '${botId}'.`,
              });
            }

            const enabled = input.routine.enabled ?? existing?.enabled ?? true;
            const missedPolicy: WagentRoutineMissedPolicy =
              input.routine.missedPolicy ??
              existing?.missedPolicy ??
              (input.routine.schedule.type === "fixed_time" ? "skip" : "coalesce_latest");

            let storedSchedule: ScheduledTaskSchedule;
            let hookId: string | null = null;
            let hasWebhookSecret = false;
            let webhookSecretAction:
              | { readonly kind: "keep" }
              | { readonly kind: "set"; readonly value: string }
              | { readonly kind: "remove" } = { kind: "keep" };
            let needsNewWebhookToken = false;

            // Phase 1: Pure validation & planning — ZERO secret writes, secret deletes, or state mutations.
            if (input.routine.schedule.type === "webhook") {
              const incoming = input.routine.schedule;
              hookId = buildRoutineHookId(routineId);
              const existingSig =
                existing?.schedule.type === "webhook" ? existing.schedule.signature : null;

              let nextSig: ScheduledTaskWebhookSignature | null;
              if (incoming.signature === undefined) {
                nextSig = existingSig;
                hasWebhookSecret = existing?.hasWebhookSecret ?? false;
              } else if (incoming.signature === null) {
                nextSig = null;
                hasWebhookSecret = false;
                webhookSecretAction = { kind: "remove" };
              } else {
                if (incoming.signature.secretRef !== undefined) {
                  return yield* new WagentValidationError({
                    reason:
                      "Webhook signature secretRef is not supported for Wagent routines; pass signature.secret directly.",
                  });
                }
                const providedSecret = incoming.signature.secret?.trim();
                if (providedSecret) {
                  webhookSecretAction = { kind: "set", value: providedSecret };
                  hasWebhookSecret = true;
                } else if (existing?.hasWebhookSecret) {
                  hasWebhookSecret = true;
                } else {
                  return yield* new WagentValidationError({
                    reason:
                      "Webhook HMAC signature verification requires providing a non-empty signature secret.",
                  });
                }
                nextSig = {
                  header: incoming.signature.header,
                  encoding: incoming.signature.encoding,
                  prefix: incoming.signature.prefix,
                };
              }

              const existingWebhookSchedule =
                existing?.schedule.type === "webhook" ? existing.schedule : undefined;
              const nextFilters =
                incoming.filters !== undefined
                  ? incoming.filters
                  : existingWebhookSchedule?.filters;
              const nextDedupe =
                incoming.dedupe !== undefined ? incoming.dedupe : existingWebhookSchedule?.dedupe;
              const nextMaxAge =
                incoming.maxDeliveryAgeMinutes !== undefined
                  ? incoming.maxDeliveryAgeMinutes
                  : existingWebhookSchedule?.maxDeliveryAgeMinutes;

              storedSchedule = {
                type: "webhook",
                signature: nextSig,
                ...(nextMaxAge !== undefined ? { maxDeliveryAgeMinutes: nextMaxAge } : {}),
                ...(nextDedupe !== undefined ? { dedupe: nextDedupe } : {}),
                ...(nextFilters !== undefined ? { filters: nextFilters } : {}),
              };

              const hadWebhookToken =
                existing?.schedule.type === "webhook" && existing.hookId !== null;
              needsNewWebhookToken = !hadWebhookToken;
            } else {
              storedSchedule = input.routine.schedule;
            }

            const scheduleChanged =
              !existing ||
              existing.timezone !== tz ||
              !isSameSchedule(existing.schedule, storedSchedule);

            let nextRunAt: string | null = null;
            if (enabled && storedSchedule.type !== "webhook") {
              if (!scheduleChanged && existing?.enabled && existing.nextRunAt !== null) {
                nextRunAt = existing.nextRunAt;
              } else {
                const nextMs = computeNextRoutineRunAt(storedSchedule, tz, nowMs);
                if (nextMs === null && storedSchedule.type === "once") {
                  return yield* new WagentValidationError({
                    reason: "One-time routine runAt must be strictly in the future.",
                  });
                }
                nextRunAt = nextMs === null ? null : isoFromMs(nextMs);
              }
            }

            // Phase 2 & 3: Single uninterruptible commit transaction covering ALL secret mutations,
            // routines.json persistence, failure/defect rollback, and post-commit obsolete state/secret cleanup.
            const incarnationId =
              existing !== undefined
                ? existing.incarnationId
                : `ri_${NodeCrypto.randomUUID().replaceAll("-", "").slice(0, 12)}`;
            const isExistingWebhook = existing?.schedule.type === "webhook";
            const webhookEpoch =
              storedSchedule.type === "webhook"
                ? isExistingWebhook
                  ? existing.webhookEpoch
                  : `we_${NodeCrypto.randomUUID().replaceAll("-", "").slice(0, 12)}`
                : undefined;
            const authConfigChanged =
              !isExistingWebhook ||
              webhookSecretAction.kind !== "keep" ||
              needsNewWebhookToken ||
              !isSameSchedule(existing.schedule, storedSchedule);
            const webhookAuthVersion =
              storedSchedule.type === "webhook"
                ? authConfigChanged
                  ? `wa_${NodeCrypto.randomUUID().replaceAll("-", "").slice(0, 12)}`
                  : existing.webhookAuthVersion
                : undefined;

            const nextStored: StoredRoutineConfig = {
              id: routineId,
              botId,
              name: input.routine.name,
              prompt: input.routine.prompt,
              enabled,
              timezone: tz,
              schedule: storedSchedule,
              missedPolicy,
              delivery,
              ...(deliveryChannelId ? { deliveryChannelId } : {}),
              hookId,
              ...(incarnationId !== undefined ? { incarnationId } : {}),
              ...(webhookEpoch !== undefined ? { webhookEpoch } : {}),
              ...(webhookAuthVersion !== undefined ? { webhookAuthVersion } : {}),
              hasWebhookSecret,
              nextRunAt,
              lastRunAt: existing?.lastRunAt ?? null,
              lastRunStatus: existing?.lastRunStatus ?? null,
              lastError: existing?.lastError ?? null,
              coalescedCount: existing?.coalescedCount ?? 0,
              createdAt: existing?.createdAt ?? nowIso,
              updatedAt: nowIso,
            };

            const prevRevision = revision;
            let newPlainToken: string | null = null;
            yield* Effect.uninterruptible(
              Effect.gen(function* () {
                let previousWebhookSecretBytes: Option.Option<Uint8Array> = Option.none();
                let previousWebhookTokenBytes: Option.Option<Uint8Array> = Option.none();
                let attemptedWebhookSecretWrite = false;
                let attemptedWebhookTokenWrite = false;
                let committed = false;

                return yield* Effect.gen(function* () {
                  if (storedSchedule.type === "webhook") {
                    if (webhookSecretAction.kind === "set") {
                      previousWebhookSecretBytes = yield* secretStore
                        .get(routineSecretKey(routineId, "webhook-secret"))
                        .pipe(Effect.mapError(mapBridgeOrUnknownError));
                      attemptedWebhookSecretWrite = true;
                      yield* secretStore
                        .set(
                          routineSecretKey(routineId, "webhook-secret"),
                          textEncoder.encode(webhookSecretAction.value),
                        )
                        .pipe(Effect.mapError(mapBridgeOrUnknownError));
                    }
                    if (needsNewWebhookToken) {
                      previousWebhookTokenBytes = yield* secretStore
                        .get(routineSecretKey(routineId, "webhook-token"))
                        .pipe(Effect.mapError(mapBridgeOrUnknownError));
                      newPlainToken = randomUrlToken();
                      attemptedWebhookTokenWrite = true;
                      yield* secretStore
                        .set(
                          routineSecretKey(routineId, "webhook-token"),
                          textEncoder.encode(newPlainToken),
                        )
                        .pipe(Effect.mapError(mapBridgeOrUnknownError));
                    }
                  }

                  routines.set(routineId, nextStored);
                  revision += 1;
                  yield* persistRoutinesLocked();
                  committed = true;

                  // Post-commit cleanup runs BEFORE leaving uninterruptible so an interrupt during commit
                  // can never leave obsolete secrets, pending webhooks, or replay keys behind.
                  if (storedSchedule.type === "webhook" && webhookSecretAction.kind === "remove") {
                    yield* secretStore
                      .remove(routineSecretKey(routineId, "webhook-secret"))
                      .pipe(Effect.ignore);
                  } else if (
                    storedSchedule.type !== "webhook" &&
                    existing?.schedule.type === "webhook"
                  ) {
                    yield* deleteRoutineSecrets(routineId);
                    pendingWebhooks = pendingWebhooks.filter((p) => p.routineId !== routineId);
                    replayKeys = replayKeys.filter((k) => k.routineId !== routineId);
                    rateLimitBuckets.delete(routineId);
                    yield* persistRuntimeStateLocked().pipe(Effect.ignore);
                  } else if (
                    storedSchedule.type === "webhook" &&
                    existing?.schedule.type !== "webhook"
                  ) {
                    // Fresh webhook incarnation (new routine or recreated same-ID routine): purge any stale runtime entries.
                    const hadStale =
                      pendingWebhooks.some((p) => p.routineId === routineId) ||
                      replayKeys.some((k) => k.routineId === routineId);
                    if (hadStale) {
                      pendingWebhooks = pendingWebhooks.filter((p) => p.routineId !== routineId);
                      replayKeys = replayKeys.filter((k) => k.routineId !== routineId);
                      rateLimitBuckets.delete(routineId);
                      yield* persistRuntimeStateLocked().pipe(Effect.ignore);
                    }
                  }
                }).pipe(
                  Effect.onExit((exit) =>
                    Exit.isFailure(exit) && !committed
                      ? Effect.gen(function* () {
                          if (existing) {
                            routines.set(routineId, existing);
                          } else {
                            routines.delete(routineId);
                          }
                          revision = prevRevision;
                          if (attemptedWebhookTokenWrite) {
                            if (Option.isSome(previousWebhookTokenBytes)) {
                              yield* secretStore
                                .set(
                                  routineSecretKey(routineId, "webhook-token"),
                                  previousWebhookTokenBytes.value,
                                )
                                .pipe(Effect.ignore);
                            } else {
                              yield* secretStore
                                .remove(routineSecretKey(routineId, "webhook-token"))
                                .pipe(Effect.ignore);
                            }
                          }
                          if (attemptedWebhookSecretWrite) {
                            if (Option.isSome(previousWebhookSecretBytes)) {
                              yield* secretStore
                                .set(
                                  routineSecretKey(routineId, "webhook-secret"),
                                  previousWebhookSecretBytes.value,
                                )
                                .pipe(Effect.ignore);
                            } else {
                              yield* secretStore
                                .remove(routineSecretKey(routineId, "webhook-secret"))
                                .pipe(Effect.ignore);
                            }
                          }
                        })
                      : Effect.void,
                  ),
                );
              }),
            );

            const webhookPath =
              newPlainToken !== null && hookId !== null
                ? buildRoutineWebhookPath(hookId, newPlainToken)
                : null;
            const webhookUrl =
              newPlainToken !== null && hookId !== null
                ? yield* buildPublicWebhookUrl(hookId, newPlainToken)
                : null;

            return {
              revision,
              routine: toRoutineRecord(nextStored),
              webhookUrl,
              webhookPath,
            };
          }),
        );

        yield* signalWake;
        yield* wagent.notifyRoutinesChanged(botId).pipe(Effect.ignore);
        return outcome;
      });

      const deleteRoutine: WagentRoutineService["Service"]["deleteRoutine"] = Effect.fn(
        "WagentRoutineService.deleteRoutine",
      )(function* (input) {
        const routineId = yield* Effect.try({
          try: () => validateSafeEntityId(input.routineId, "Routine ID"),
          catch: mapBridgeOrUnknownError,
        });

        let deletedBotId: string | null = null;
        const result = yield* mutex.withPermits(1)(
          Effect.gen(function* () {
            yield* assertRuntimeStateLedgerHealthy();
            if (input.expectedRevision !== revision) {
              return yield* new WagentValidationError({
                reason: `Routines revision mismatch (expected ${input.expectedRevision}, current ${revision}). Reload and retry.`,
              });
            }
            const existing = routines.get(routineId);
            if (!existing) {
              const quarantined = pendingRoutineCleanups.find(
                (entry) => entry.routineId === routineId,
              );
              if (quarantined !== undefined) {
                return yield* new WagentRuntimeError({
                  reason: `Routine '${routineId}' is still quarantined pending unfinished cleanup for Bot '${quarantined.botId}'.`,
                });
              }
              return { revision, routineId, deleted: false };
            }
            deletedBotId = existing.botId;
            const prevRevision = revision;
            yield* Effect.uninterruptible(
              Effect.gen(function* () {
                let committed = false;
                return yield* Effect.gen(function* () {
                  routines.delete(routineId);
                  revision += 1;
                  yield* persistRoutinesLocked();
                  committed = true;
                  // Cleanup runs inside the SAME uninterruptible block immediately after routines.json commits
                  // so an interrupt during commit can never skip removing secrets, pending webhooks, or replay keys.
                  pendingWebhooks = pendingWebhooks.filter((p) => p.routineId !== routineId);
                  replayKeys = replayKeys.filter((k) => k.routineId !== routineId);
                  recentRuns = recentRuns.filter((r) => r.routineId !== routineId);
                  rateLimitBuckets.delete(routineId);
                  yield* deleteRoutineSecrets(routineId);
                  yield* persistRuntimeStateLocked().pipe(Effect.ignore);
                }).pipe(
                  Effect.onExit((exit) =>
                    Exit.isFailure(exit) && !committed
                      ? Effect.sync(() => {
                          routines.set(routineId, existing);
                          revision = prevRevision;
                        })
                      : Effect.void,
                  ),
                );
              }),
            );
            return { revision, routineId, deleted: true };
          }),
        );

        if (deletedBotId !== null) {
          yield* wagent.notifyRoutinesChanged(deletedBotId).pipe(Effect.ignore);
        }
        return result;
      });

      const deleteRoutinesForBot: WagentRoutineService["Service"]["deleteRoutinesForBot"] =
        Effect.fn("WagentRoutineService.deleteRoutinesForBot")(function* (botId) {
          const validBotId = yield* Effect.try({
            try: () => validateSafeEntityId(botId, "Bot ID"),
            catch: mapBridgeOrUnknownError,
          });
          return yield* mutex.withPermits(1)(
            Effect.gen(function* () {
              yield* assertRuntimeStateLedgerHealthy();
              const targetEntries = [...routines.values()].filter((r) => r.botId === validBotId);
              const targetEntryById = new Map(targetEntries.map((r) => [r.id, r]));
              const pendingForBot = pendingRoutineCleanups.filter(
                (item) => item.botId === validBotId,
              );
              const pendingById = new Map(pendingForBot.map((item) => [item.routineId, item]));
              const targetIdSet = new Set<string>([
                ...targetEntries.map((r) => r.id),
                ...pendingForBot.map((item) => item.routineId),
              ]);
              if (targetIdSet.size === 0) return 0;

              const prevRevision = revision;
              const prevPendingCleanups = pendingRoutineCleanups;
              const existingPendingIds = new Set(
                pendingRoutineCleanups.map((item) => item.routineId),
              );
              const addedPendingCleanups: Array<StoredPendingRoutineCleanup> = [];
              for (const routineId of targetIdSet) {
                if (!existingPendingIds.has(routineId)) {
                  const targetEntry = targetEntryById.get(routineId);
                  addedPendingCleanups.push({
                    routineId,
                    botId: validBotId,
                    ...(targetEntry !== undefined
                      ? { incarnationId: targetEntry.incarnationId }
                      : {}),
                  });
                }
              }

              return yield* Effect.uninterruptible(
                Effect.gen(function* () {
                  // Phase 1: persist cleanup intent BEFORE committing routines.json deletion,
                  // so post-commit secret/runtime-state failures stay retryable across retries and restarts.
                  if (addedPendingCleanups.length > 0) {
                    pendingRoutineCleanups = [...pendingRoutineCleanups, ...addedPendingCleanups];
                    const intentExit = yield* Effect.exit(persistRuntimeStateLocked());
                    if (intentExit._tag === "Failure") {
                      pendingRoutineCleanups = prevPendingCleanups;
                      return yield* Effect.failCause(intentExit.cause);
                    }
                  }

                  // Phase 2: commit routine definition removal from routines.json.
                  if (targetEntries.length > 0) {
                    let committed = false;
                    yield* Effect.gen(function* () {
                      for (const entry of targetEntries) {
                        routines.delete(entry.id);
                      }
                      revision += 1;
                      yield* persistRoutinesLocked();
                      committed = true;
                    }).pipe(
                      Effect.onExit((exit) =>
                        Exit.isFailure(exit) && !committed
                          ? Effect.gen(function* () {
                              for (const entry of targetEntries) {
                                routines.set(entry.id, entry);
                              }
                              revision = prevRevision;
                              if (addedPendingCleanups.length > 0) {
                                pendingRoutineCleanups = prevPendingCleanups;
                                yield* persistRuntimeStateLocked().pipe(Effect.ignore);
                              }
                            })
                          : Effect.void,
                      ),
                    );
                  }

                  // Phase 3: strictly remove secrets and orphaned runtime state; propagate any failure
                  // while keeping unfinished routine IDs in pendingRoutineCleanups for retry/restart.
                  // Defense in depth: never touch secrets/state of any active routine owned by another Bot or incarnation.
                  const failedRoutineIds = new Set<string>();
                  const cleanableRoutineIds = new Set<string>();
                  const errors: Array<string> = [];
                  for (const routineId of targetIdSet) {
                    const liveRoutine = routines.get(routineId);
                    const pendingEntry = pendingById.get(routineId);
                    if (
                      liveRoutine !== undefined &&
                      (liveRoutine.botId !== validBotId ||
                        (pendingEntry?.incarnationId !== undefined &&
                          liveRoutine.incarnationId !== pendingEntry.incarnationId))
                    ) {
                      failedRoutineIds.add(routineId);
                      errors.push(
                        `ownershipConflict(${routineId}): active routine belongs to Bot '${liveRoutine.botId}'`,
                      );
                      continue;
                    }
                    cleanableRoutineIds.add(routineId);
                    rateLimitBuckets.delete(routineId);
                    const secretErrors = yield* deleteRoutineSecretsStrict(routineId);
                    if (secretErrors.length > 0) {
                      failedRoutineIds.add(routineId);
                      errors.push(...secretErrors);
                    }
                  }

                  const prevPendingWebhooks = pendingWebhooks;
                  const prevReplayKeys = replayKeys;
                  const prevRecentRuns = recentRuns;
                  const prevPendingAfterPhase1 = pendingRoutineCleanups;

                  pendingWebhooks = pendingWebhooks.filter(
                    (p) => !cleanableRoutineIds.has(p.routineId),
                  );
                  replayKeys = replayKeys.filter((k) => !cleanableRoutineIds.has(k.routineId));
                  recentRuns = recentRuns.filter((r) => !cleanableRoutineIds.has(r.routineId));
                  pendingRoutineCleanups = pendingRoutineCleanups.filter(
                    (item) => !(item.botId === validBotId && !failedRoutineIds.has(item.routineId)),
                  );

                  const statePersistExit = yield* Effect.exit(persistRuntimeStateLocked());
                  if (statePersistExit._tag === "Failure") {
                    pendingWebhooks = prevPendingWebhooks;
                    replayKeys = prevReplayKeys;
                    recentRuns = prevRecentRuns;
                    pendingRoutineCleanups = prevPendingAfterPhase1;
                    const squashed = Cause.squash(statePersistExit.cause);
                    const detail =
                      squashed instanceof Error && squashed.message
                        ? squashed.message
                        : String(squashed);
                    errors.push(`runtimeState: ${safeReason(detail)}`);
                  }

                  if (errors.length > 0) {
                    return yield* new WagentRuntimeError({
                      reason: safeReason(
                        `Routine cleanup incomplete for bot '${validBotId}': ${errors.join("; ")}`,
                      ),
                    });
                  }

                  return targetEntries.length;
                }),
              );
            }),
          );
        });

      const runRoutineNow: WagentRoutineService["Service"]["runRoutineNow"] = Effect.fn(
        "WagentRoutineService.runRoutineNow",
      )(function* (input) {
        const routineId = yield* Effect.try({
          try: () => validateSafeEntityId(input.routineId, "Routine ID"),
          catch: mapBridgeOrUnknownError,
        });
        return yield* Effect.acquireUseRelease(
          mutex.withPermits(1)(
            Effect.gen(function* () {
              yield* assertRuntimeStateLedgerHealthy();
              const existing = routines.get(routineId);
              if (!existing) {
                return yield* new WagentValidationError({
                  reason: `Routine '${routineId}' does not exist.`,
                });
              }
              const isWebhook = existing.schedule.type === "webhook";
              if (isWebhook && isWebhookBlockedByPolicy()) {
                return yield* new WagentValidationError({
                  reason: "Webhook routines are disabled by organization policy.",
                });
              }
              if (isWebhook && outstandingWebhookCount() >= maxPendingWebhooks) {
                return yield* new WagentValidationError({
                  reason: `Webhook execution capacity reached (${maxPendingWebhooks} active/pending). Retry once in-flight webhooks finish.`,
                });
              }
              if (!reserveRoutineActiveLocked(routineId, isWebhook)) {
                return yield* new WagentValidationError({
                  reason: `Routine '${routineId}' is already running.`,
                });
              }
              return { routine: existing, isWebhook, released: false };
            }),
          ),
          (lease) =>
            executeRoutineRun({
              routine: lease.routine,
              prompt: lease.routine.prompt,
              trigger: "manual",
              coalescedCount: 0,
              scheduledForMs: null,
              forceTaint: false,
              preReservedActive: true,
              isWebhookSlot: lease.isWebhook,
              onSlotReleased: () => {
                lease.released = true;
              },
            }),
          (lease) =>
            lease.released
              ? Effect.void
              : mutex
                  .withPermits(1)(
                    Effect.sync(() => {
                      if (!lease.released) {
                        lease.released = true;
                        releaseRoutineActiveLocked(lease.routine.id, lease.isWebhook);
                      }
                      return pendingWebhooks.some((p) => p.routineId === lease.routine.id);
                    }),
                  )
                  .pipe(Effect.flatMap((hasWaiting) => (hasWaiting ? signalWake : Effect.void))),
        );
      });

      const rotateRoutineWebhookToken: WagentRoutineService["Service"]["rotateRoutineWebhookToken"] =
        Effect.fn("WagentRoutineService.rotateRoutineWebhookToken")(function* (input) {
          const routineId = yield* Effect.try({
            try: () => validateSafeEntityId(input.routineId, "Routine ID"),
            catch: mapBridgeOrUnknownError,
          });
          const nowMs = yield* Clock.currentTimeMillis;

          const result = yield* mutex.withPermits(1)(
            Effect.gen(function* () {
              yield* assertRuntimeStateLedgerHealthy();
              if (input.expectedRevision !== revision) {
                return yield* new WagentValidationError({
                  reason: `Routines revision mismatch (expected ${input.expectedRevision}, current ${revision}). Reload and retry.`,
                });
              }
              const existing = routines.get(routineId);
              if (!existing) {
                return yield* new WagentValidationError({
                  reason: `Routine '${routineId}' does not exist.`,
                });
              }
              if (existing.schedule.type !== "webhook" || existing.hookId === null) {
                return yield* new WagentValidationError({
                  reason: `Routine '${routineId}' is not a webhook routine.`,
                });
              }
              const nextToken = randomUrlToken();
              const updated: StoredRoutineConfig = {
                ...existing,
                webhookAuthVersion: `wa_${NodeCrypto.randomUUID().replaceAll("-", "").slice(0, 12)}`,
                updatedAt: isoFromMs(nowMs),
              };
              const prevRevision = revision;
              yield* Effect.uninterruptible(
                Effect.gen(function* () {
                  let prevTokenOpt: Option.Option<Uint8Array> = Option.none();
                  let attemptedTokenWrite = false;
                  return yield* Effect.gen(function* () {
                    prevTokenOpt = yield* secretStore
                      .get(routineSecretKey(routineId, "webhook-token"))
                      .pipe(Effect.mapError(mapBridgeOrUnknownError));
                    attemptedTokenWrite = true;
                    yield* secretStore
                      .set(
                        routineSecretKey(routineId, "webhook-token"),
                        textEncoder.encode(nextToken),
                      )
                      .pipe(Effect.mapError(mapBridgeOrUnknownError));
                    routines.set(routineId, updated);
                    revision += 1;
                    yield* persistRoutinesLocked();
                  }).pipe(
                    Effect.onExit((exit) =>
                      Exit.isFailure(exit)
                        ? Effect.gen(function* () {
                            routines.set(routineId, existing);
                            revision = prevRevision;
                            if (attemptedTokenWrite) {
                              if (Option.isSome(prevTokenOpt)) {
                                yield* secretStore
                                  .set(
                                    routineSecretKey(routineId, "webhook-token"),
                                    prevTokenOpt.value,
                                  )
                                  .pipe(Effect.ignore);
                              } else {
                                yield* secretStore
                                  .remove(routineSecretKey(routineId, "webhook-token"))
                                  .pipe(Effect.ignore);
                              }
                            }
                          })
                        : Effect.void,
                    ),
                  );
                }),
              );
              const webhookPath = buildRoutineWebhookPath(existing.hookId, nextToken);
              const webhookUrl = yield* buildPublicWebhookUrl(existing.hookId, nextToken);
              return {
                revision,
                routine: toRoutineRecord(updated),
                webhookUrl,
                webhookPath,
              };
            }),
          );

          yield* wagent.notifyRoutinesChanged(result.routine.botId).pipe(Effect.ignore);
          return result;
        });

      const triggerWebhook: WagentRoutineService["Service"]["triggerWebhook"] = Effect.fn(
        "WagentRoutineService.triggerWebhook",
      )(function* (input) {
        if (isWebhookBlockedByPolicy()) {
          return { _tag: "blocked_by_policy" as const };
        }
        if (!input.hookId.startsWith(HOOK_PREFIX)) {
          return { _tag: "not_found" as const };
        }

        const nowMs = yield* Clock.currentTimeMillis;
        const deliveryId = `wbrd_${NodeCrypto.randomUUID().replaceAll("-", "").slice(0, 16)}`;

        // Snapshot routine metadata AND its committed credentials atomically under mutex so a concurrent
        // uncommitted secret write (e.g., an upsertRoutine or rotation that later rolls back) is never visible.
        const authSnapshot = yield* mutex.withPermits(1)(
          Effect.gen(function* () {
            yield* assertRuntimeStateLedgerHealthy();
            let matched: StoredRoutineConfig | null = null;
            for (const candidate of routines.values()) {
              if (candidate.hookId === input.hookId && candidate.schedule.type === "webhook") {
                matched = candidate;
                break;
              }
            }
            if (!matched || matched.schedule.type !== "webhook") {
              return null;
            }
            const tokenOpt = yield* secretStore
              .get(routineSecretKey(matched.id, "webhook-token"))
              .pipe(Effect.orElseSucceed(() => Option.none<Uint8Array>()));
            const sigSecretOpt =
              matched.schedule.signature !== null
                ? yield* secretStore
                    .get(routineSecretKey(matched.id, "webhook-secret"))
                    .pipe(Effect.orElseSucceed(() => Option.none<Uint8Array>()))
                : Option.none<Uint8Array>();
            return { matchedRoutine: matched, tokenOpt, sigSecretOpt };
          }),
        );
        if (!authSnapshot) {
          return { _tag: "not_found" as const };
        }
        const { matchedRoutine, tokenOpt, sigSecretOpt } = authSnapshot;
        if (matchedRoutine.schedule.type !== "webhook") {
          return { _tag: "not_found" as const };
        }

        // 1. Constant-time URL token check via upstream webhookVerification.ts (fail closed).
        if (Option.isNone(tokenOpt)) {
          return { _tag: "not_found" as const };
        }
        const storedToken = textDecoder.decode(tokenOpt.value);
        const tokenOk = yield* constantTimeEquals(storedToken, input.token).pipe(
          Effect.provideService(Digest.Digest, digest),
          Effect.orElseSucceed(() => false),
        );
        if (!tokenOk) {
          return { _tag: "not_found" as const };
        }

        if (!matchedRoutine.enabled) {
          return { _tag: "disabled" as const };
        }

        // Verify target Bot is enabled and uses a subrun-compatible direct_api brain before claiming replay keys.
        const botAttachExit = yield* Effect.exit(
          wagent.assertBotCanAttachRoutine(matchedRoutine.botId, { requireEnabled: true }),
        );
        if (Exit.isFailure(botAttachExit)) {
          return { _tag: "disabled" as const };
        }

        // 2. Relay offline holding age check.
        const maxAgeMin = matchedRoutine.schedule.maxDeliveryAgeMinutes;
        if (maxAgeMin !== undefined && maxAgeMin !== null && input.receivedAt !== undefined) {
          const receivedMs = Date.parse(input.receivedAt);
          if (Number.isFinite(receivedMs) && nowMs - receivedMs > maxAgeMin * MINUTE_MS) {
            return { _tag: "expired" as const };
          }
        }

        // 3. Optional HMAC-SHA256 signature verification over raw body bytes using snapshotted secret.
        if (matchedRoutine.schedule.signature !== null) {
          if (Option.isNone(sigSecretOpt)) {
            return { _tag: "rejected_signature" as const };
          }
          const sigOk = yield* verifyWebhookSignature({
            signature: matchedRoutine.schedule.signature,
            secret: textDecoder.decode(sigSecretOpt.value),
            headers: input.headers,
            body: input.body,
          }).pipe(
            Effect.provideService(Mac.Mac, mac),
            Effect.orElseSucceed(() => false),
          );
          if (!sigOk) {
            return { _tag: "rejected_signature" as const };
          }
        }

        const webhookReq: WebhookRequest = {
          method: input.method,
          path: input.path,
          query: input.query,
          headers: input.headers,
          bodyText: input.bodyText,
        };

        const isSameWebhookAuthIncarnation = (
          candidate: StoredRoutineConfig | undefined,
        ): candidate is StoredRoutineConfig =>
          candidate !== undefined &&
          candidate.schedule.type === "webhook" &&
          candidate.incarnationId === matchedRoutine.incarnationId &&
          candidate.webhookEpoch === matchedRoutine.webhookEpoch &&
          candidate.webhookAuthVersion === matchedRoutine.webhookAuthVersion;

        // 4. Filter check via upstream webhookFilter.ts.
        const filters = matchedRoutine.schedule.filters ?? [];
        const failedFilter = findFailedWebhookFilter(filters, webhookReq);
        if (failedFilter !== null) {
          const nowIso = isoFromMs(nowMs);
          const filteredDecision = yield* mutex.withPermits(1)(
            Effect.gen(function* () {
              const current = routines.get(matchedRoutine.id);
              if (!isSameWebhookAuthIncarnation(current)) {
                return { _tag: "not_found" as const } as WagentRoutineWebhookResult;
              }
              if (!current.enabled) {
                return { _tag: "disabled" as const } as WagentRoutineWebhookResult;
              }
              appendRunRecordLocked({
                id: deliveryId,
                routineId: current.id,
                botId: current.botId,
                subrunSessionKey: null,
                trigger: "webhook",
                status: "filtered",
                coalescedCount: 0,
                scheduledFor: null,
                startedAt: nowIso,
                completedAt: nowIso,
                outputPreview: "",
                error: toSafeError(describeFailedWebhookFilter(failedFilter)),
                deliveredToChannels: [],
              });
              yield* persistRuntimeStateLocked().pipe(Effect.ignore);
              return {
                _tag: "accepted" as const,
                deliveryId,
                outcome: "filtered",
              } as WagentRoutineWebhookResult;
            }),
          );
          return filteredDecision;
        }

        // 5. Rate limit + Replay dedupe + Coalescing + Overlap + Durable commit under mutex.
        const dedupe = matchedRoutine.schedule.dedupe;
        const explicitReplayKey = renderDedupeKeyHash(dedupe?.replayKey, webhookReq);
        const relayReplayKey = input.relayDeliveryId
          ? `relay:${sha256Hex(input.relayDeliveryId)}`
          : "";
        const coalesceKey = renderDedupeKeyHash(dedupe?.coalesceKey, webhookReq);
        const coalesceWindowMs = Math.max(
          10_000,
          Math.min(3_600_000, (dedupe?.coalesceWindowSeconds ?? 120) * 1_000),
        );

        const decision = yield* mutex.withPermits(1)(
          Effect.gen(function* () {
            if (shuttingDown) {
              return { _tag: "disabled" as const } as WagentRoutineWebhookResult;
            }
            if (isWebhookBlockedByPolicy()) {
              return { _tag: "blocked_by_policy" as const } as WagentRoutineWebhookResult;
            }
            const current = routines.get(matchedRoutine.id);
            if (!isSameWebhookAuthIncarnation(current)) {
              return { _tag: "not_found" as const } as WagentRoutineWebhookResult;
            }
            if (!current.enabled) {
              return { _tag: "disabled" as const } as WagentRoutineWebhookResult;
            }

            // Sliding-window rate limit per routine (commit bucket only when delivery is accepted).
            const prevBucket = rateLimitBuckets.get(current.id);
            const bucket = (prevBucket ?? []).filter(
              (ts) => nowMs - ts < WEBHOOK_RATE_LIMIT_WINDOW_MS,
            );
            if (bucket.length >= WEBHOOK_RATE_LIMIT_MAX_REQUESTS) {
              rateLimitBuckets.set(current.id, bucket);
              return {
                _tag: "rate_limited" as const,
                outcome: "rate_limited" as const,
              } as WagentRoutineWebhookResult;
            }

            // Prune strictly expired replay keys & check duplicate FIRST (duplicates are recognized even at capacity).
            const prevReplayKeys = replayKeys;
            const prevPendingWebhooks = pendingWebhooks;
            const unexpiredReplayKeys = replayKeys.filter((entry) => entry.expiresAtMs > nowMs);
            const isDuplicate = unexpiredReplayKeys.some(
              (entry) =>
                entry.routineId === current.id &&
                matchesWebhookEpoch(current, entry.webhookEpoch) &&
                ((explicitReplayKey !== "" && entry.replayKey === explicitReplayKey) ||
                  (relayReplayKey !== "" && entry.replayKey === relayReplayKey)),
            );
            if (isDuplicate) {
              replayKeys = unexpiredReplayKeys;
              rateLimitBuckets.set(current.id, [...bucket, nowMs]);
              const nowIso = isoFromMs(nowMs);
              appendRunRecordLocked({
                id: deliveryId,
                routineId: current.id,
                botId: current.botId,
                subrunSessionKey: null,
                trigger: "webhook",
                status: "duplicate",
                coalescedCount: 1,
                scheduledFor: null,
                startedAt: nowIso,
                completedAt: nowIso,
                outputPreview: "",
                error: "Duplicate webhook delivery suppressed by replayKey.",
                deliveredToChannels: [],
              });
              yield* persistRuntimeStateLocked().pipe(Effect.ignore);
              return {
                _tag: "accepted" as const,
                deliveryId,
                outcome: "duplicate",
              } as WagentRoutineWebhookResult;
            }

            // Enforce replay key capacity WITHOUT evicting unexpired 7-day keys (backpressure via queue_full).
            const keysToClaim: Array<string> = [];
            if (explicitReplayKey !== "") keysToClaim.push(explicitReplayKey);
            if (relayReplayKey !== "" && relayReplayKey !== explicitReplayKey) {
              keysToClaim.push(relayReplayKey);
            }
            if (
              keysToClaim.length > 0 &&
              unexpiredReplayKeys.length + keysToClaim.length > maxReplayKeys
            ) {
              replayKeys = unexpiredReplayKeys;
              return {
                _tag: "rate_limited" as const,
                outcome: "queue_full" as const,
              } as WagentRoutineWebhookResult;
            }

            const buildClaimedReplayKeys = (ownerDeliveryId: string) => {
              const expiresAtMs = nowMs + REPLAY_KEY_TTL_MS;
              return [
                ...unexpiredReplayKeys,
                ...keysToClaim.map((key) => ({
                  routineId: current.id,
                  ...(current.webhookEpoch !== undefined
                    ? { webhookEpoch: current.webhookEpoch }
                    : {}),
                  replayKey: key,
                  deliveryId: ownerDeliveryId,
                  expiresAtMs,
                })),
              ];
            };

            const restoreOnCommitFailure = (releaseImmediateSlot: boolean) =>
              Effect.sync(() => {
                replayKeys = prevReplayKeys;
                pendingWebhooks = prevPendingWebhooks;
                if (prevBucket === undefined) {
                  rateLimitBuckets.delete(current.id);
                } else {
                  rateLimitBuckets.set(current.id, prevBucket);
                }
                if (releaseImmediateSlot) {
                  releaseRoutineActiveLocked(current.id, true);
                }
              });

            // Interrupt-safe atomic commit + persist + handoff transaction: once the state write starts,
            // it MUST run to completion so an in-flight write Promise can never race with rollback; on
            // success the execution handoff (FiberSet.run or signalWake) ALWAYS completes before any
            // pending interrupt is delivered, and on error/defect all memory & active slots roll back.
            if (coalesceKey !== "") {
              const existingIdx = pendingWebhooks.findIndex(
                (p) =>
                  p.routineId === current.id &&
                  matchesWebhookEpoch(current, p.webhookEpoch) &&
                  p.coalesceKey === coalesceKey,
              );
              if (existingIdx >= 0) {
                return yield* Effect.uninterruptible(
                  Effect.gen(function* () {
                    const prev = pendingWebhooks[existingIdx]!;
                    const nextPending = [...pendingWebhooks];
                    nextPending[existingIdx] = {
                      ...prev,
                      coalescedDeliveryCount: prev.coalescedDeliveryCount + 1,
                      request: webhookReq,
                    };
                    pendingWebhooks = nextPending;
                    replayKeys = buildClaimedReplayKeys(prev.deliveryId);
                    rateLimitBuckets.set(current.id, [...bucket, nowMs]);
                    yield* persistRuntimeStateLocked();
                    return {
                      _tag: "accepted" as const,
                      deliveryId,
                      outcome: "coalesced",
                    } as WagentRoutineWebhookResult;
                  }).pipe(
                    Effect.onExit((exit) =>
                      Exit.isFailure(exit) ? restoreOnCommitFailure(false) : Effect.void,
                    ),
                  ),
                );
              }
              if (outstandingWebhookCount() >= maxPendingWebhooks) {
                return {
                  _tag: "rate_limited" as const,
                  outcome: "queue_full" as const,
                } as WagentRoutineWebhookResult;
              }
              return yield* Effect.uninterruptible(
                Effect.gen(function* () {
                  pendingWebhooks = [
                    ...pendingWebhooks,
                    {
                      deliveryId,
                      routineId: current.id,
                      ...(current.webhookEpoch !== undefined
                        ? { webhookEpoch: current.webhookEpoch }
                        : {}),
                      coalesceKey,
                      dueAtMs: nowMs + coalesceWindowMs,
                      coalescedDeliveryCount: 1,
                      request: webhookReq,
                    },
                  ];
                  replayKeys = buildClaimedReplayKeys(deliveryId);
                  rateLimitBuckets.set(current.id, [...bucket, nowMs]);
                  yield* persistRuntimeStateLocked();
                  yield* signalWake;
                  return {
                    _tag: "accepted" as const,
                    deliveryId,
                    outcome: "coalesced_pending",
                  } as WagentRoutineWebhookResult;
                }).pipe(
                  Effect.onExit((exit) =>
                    Exit.isFailure(exit) ? restoreOnCommitFailure(false) : Effect.void,
                  ),
                ),
              );
            }

            // Non-coalesced webhook delivery: enforce both global outstanding cap and per-routine overlap.
            if (outstandingWebhookCount() >= maxPendingWebhooks) {
              return {
                _tag: "rate_limited" as const,
                outcome: "queue_full" as const,
              } as WagentRoutineWebhookResult;
            }

            if (!isRoutineActive(current.id)) {
              return yield* Effect.uninterruptible(
                Effect.gen(function* () {
                  let reserved = false;
                  let handedOff = false;
                  return yield* Effect.gen(function* () {
                    if (!reserveRoutineActiveLocked(current.id, true)) {
                      return yield* new WagentRuntimeError({
                        reason: `Routine '${current.id}' became active concurrently.`,
                      });
                    }
                    reserved = true;
                    replayKeys = buildClaimedReplayKeys(deliveryId);
                    rateLimitBuckets.set(current.id, [...bucket, nowMs]);
                    yield* persistRuntimeStateLocked();
                    const rendered = renderWebhookPrompt(
                      current.prompt,
                      webhookReq,
                      randomFrameId(),
                    );
                    yield* FiberSet.run(runFiberSet)(
                      executeRoutineRun({
                        routine: current,
                        prompt: rendered.prompt,
                        trigger: "webhook",
                        coalescedCount: 0,
                        scheduledForMs: null,
                        forceTaint: true,
                        preReservedActive: true,
                        isWebhookSlot: true,
                      }).pipe(Effect.asVoid),
                    );
                    handedOff = true;
                    return {
                      _tag: "accepted" as const,
                      deliveryId,
                      outcome: "queued",
                    } as WagentRoutineWebhookResult;
                  }).pipe(
                    Effect.onExit((exit) =>
                      Exit.isFailure(exit) && !handedOff
                        ? restoreOnCommitFailure(reserved)
                        : Effect.void,
                    ),
                  );
                }),
              );
            }

            // Routine already active: serialize into durable pendingWebhooks so concurrency stays 1
            // and downstream capacity stays bounded by maxPendingWebhooks.
            return yield* Effect.uninterruptible(
              Effect.gen(function* () {
                pendingWebhooks = [
                  ...pendingWebhooks,
                  {
                    deliveryId,
                    routineId: current.id,
                    ...(current.webhookEpoch !== undefined
                      ? { webhookEpoch: current.webhookEpoch }
                      : {}),
                    coalesceKey: "",
                    dueAtMs: nowMs,
                    coalescedDeliveryCount: 1,
                    request: webhookReq,
                  },
                ];
                replayKeys = buildClaimedReplayKeys(deliveryId);
                rateLimitBuckets.set(current.id, [...bucket, nowMs]);
                yield* persistRuntimeStateLocked();
                yield* signalWake;
                return {
                  _tag: "accepted" as const,
                  deliveryId,
                  outcome: "queued",
                } as WagentRoutineWebhookResult;
              }).pipe(
                Effect.onExit((exit) =>
                  Exit.isFailure(exit) ? restoreOnCommitFailure(false) : Effect.void,
                ),
              ),
            );
          }),
        );

        return decision;
      });

      // Register Bot-deletion cleanup hook on WagentService (zero circular Layer dependency).
      // Propagate real cleanup failures so WagentService keeps the Bot ID quarantined until retry succeeds.
      const unregisterBotDeleted = yield* wagent.registerBotDeletedHook((botId) =>
        deleteRoutinesForBot(botId).pipe(Effect.asVoid),
      );

      yield* Effect.addFinalizer(() =>
        Effect.gen(function* () {
          shuttingDown = true;
          unregisterBotDeleted();
          yield* signalWake;
          yield* Effect.tryPromise({
            try: () => writeQueue.drainAll(),
            catch: () => undefined,
          }).pipe(Effect.ignore);
        }),
      );

      return WagentRoutineService.of({
        listRoutines,
        upsertRoutine,
        deleteRoutine,
        deleteRoutinesForBot,
        runRoutineNow,
        rotateRoutineWebhookToken,
        triggerWebhook,
        runSchedulerTick,
        awaitIdle: FiberSet.awaitEmpty(runFiberSet),
      });
    }),
  );
}
