// @effect-diagnostics nodeBuiltinImport:off globalDate:off -- Pure non-Effect BotRegistry persists multi-bot SSOT metadata with CAS revisions and schema-enforced brain constraints.
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import { atomicWriteJson, FileWriteQueue } from "./atomicFs.ts";
import type { BotToolPreset } from "./botToolCore.ts";
import { WagentBridgeError } from "./errors.ts";
import { validateSafeEntityId } from "./secretKeys.ts";
import type { WagentThinkingLevel } from "./types.ts";

export const DEFAULT_BOT_ID = "default";
export const MAX_BOTS = 32;
export const MAX_BOT_ALLOWED_PROJECTS = 32;
export const MAX_BOT_HANDOFF_TARGETS = 32;
const RESERVED_BOT_PROJECT_PREFIXES = ["project:wagent-bot:", "wagent-bot:"];

export function normalizeHandoffAllowedBotIds(
  rawIds: ReadonlyArray<string> | undefined,
  selfBotId: string,
): Array<string> {
  if (!rawIds) return [];
  const seen = new Set<string>();
  const out: Array<string> = [];
  for (const raw of rawIds) {
    if (typeof raw !== "string") {
      throw new WagentBridgeError("validation", "handoffAllowedBotIds entries must be strings.");
    }
    const valid = validateSafeEntityId(raw, "Handoff target Bot ID");
    if (valid === selfBotId) {
      throw new WagentBridgeError(
        "validation",
        `Bot '${selfBotId}' cannot include itself in handoffAllowedBotIds.`,
      );
    }
    if (seen.has(valid)) continue;
    seen.add(valid);
    out.push(valid);
  }
  if (out.length > MAX_BOT_HANDOFF_TARGETS) {
    throw new WagentBridgeError(
      "validation",
      `handoffAllowedBotIds cannot exceed ${MAX_BOT_HANDOFF_TARGETS} bots.`,
    );
  }
  return out;
}

export function normalizeAllowedProjectIds(
  rawIds: ReadonlyArray<string> | undefined,
): Array<string> {
  if (!rawIds) return [];
  const seen = new Set<string>();
  const out: Array<string> = [];
  for (const raw of rawIds) {
    if (typeof raw !== "string") {
      throw new WagentBridgeError("validation", "allowedProjectIds entries must be strings.");
    }
    const trimmed = raw.trim();
    if (!trimmed || trimmed.length > 128 || /[\s\r\n\u0000-\u001F]/u.test(trimmed)) {
      throw new WagentBridgeError(
        "validation",
        `Invalid project ID '${trimmed}' in allowedProjectIds.`,
      );
    }
    if (RESERVED_BOT_PROJECT_PREFIXES.some((prefix) => trimmed.startsWith(prefix))) {
      throw new WagentBridgeError(
        "validation",
        `Managed Wagent Bot project '${trimmed}' cannot be added to allowedProjectIds.`,
      );
    }
    if (seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  if (out.length > MAX_BOT_ALLOWED_PROJECTS) {
    throw new WagentBridgeError(
      "validation",
      `allowedProjectIds cannot exceed ${MAX_BOT_ALLOWED_PROJECTS} projects.`,
    );
  }
  return out;
}

const VALID_THINKING_LEVELS: ReadonlySet<WagentThinkingLevel> = new Set([
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
]);

export type BotT3RuntimeMode = "approval-required" | "auto-accept-edits" | "full-access";

export interface BotBrainDirectApiConfig {
  readonly kind: "direct_api";
  readonly connectionId: string;
  readonly modelId: string;
  readonly thinking?: WagentThinkingLevel | undefined;
}

export interface BotBrainT3ProviderConfig {
  readonly kind: "t3_provider";
  readonly modelSelection: Readonly<Record<string, unknown>>;
  readonly runtimeMode: BotT3RuntimeMode;
}

export type BotBrainConfig = BotBrainDirectApiConfig | BotBrainT3ProviderConfig;

export interface StoredBotConfig {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly timezone: string;
  readonly toolPreset: BotToolPreset;
  readonly brain: BotBrainConfig;
  readonly enabled: boolean;
  readonly allowMcpDispatch: boolean;
  readonly allowedProjectIds: ReadonlyArray<string>;
  readonly enableBrowser: boolean;
  readonly handoffAllowedBotIds: ReadonlyArray<string>;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface BotsStoreSnapshot {
  readonly version: 1;
  readonly revision: number;
  readonly bots: ReadonlyArray<StoredBotConfig>;
}

export interface UpsertBotPatch {
  readonly id: string;
  readonly name?: string | undefined;
  readonly description?: string | undefined;
  readonly timezone?: string | undefined;
  readonly toolPreset?: BotToolPreset | undefined;
  readonly brain?: BotBrainConfig | undefined;
  readonly enabled?: boolean | undefined;
  readonly allowMcpDispatch?: boolean | undefined;
  readonly allowedProjectIds?: ReadonlyArray<string> | undefined;
  readonly enableBrowser?: boolean | undefined;
  readonly handoffAllowedBotIds?: ReadonlyArray<string> | undefined;
}

export interface BotRegistryOptions {
  readonly stateDir: string;
  readonly defaultBrain?: BotBrainDirectApiConfig | undefined;
  readonly defaultTimezone?: string | undefined;
  readonly writeQueue?: FileWriteQueue | undefined;
}

export function detectHostIanaTimezone(): string {
  try {
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
    if (tz && tz.trim().length > 0) {
      return validateIanaTimezone(tz);
    }
  } catch {
    // Fallback to UTC when runtime locale lacks timezone info.
  }
  return "UTC";
}

export function validateIanaTimezone(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 100 || /[\r\n\0]/u.test(trimmed)) {
    throw new WagentBridgeError("validation", "Bot timezone must be a valid IANA timezone name.");
  }
  try {
    const formatter = new Intl.DateTimeFormat("en-US", { timeZone: trimmed });
    formatter.format(0);
  } catch {
    throw new WagentBridgeError(
      "validation",
      `Unsupported IANA timezone '${trimmed}'. Use a valid zone such as 'Asia/Shanghai' or 'UTC'.`,
    );
  }
  return trimmed;
}

export function validateBotBrainConstraint(input: {
  readonly toolPreset: BotToolPreset;
  readonly brain: BotBrainConfig;
}): BotBrainConfig {
  if (input.toolPreset !== "research" && input.toolPreset !== "full") {
    throw new WagentBridgeError(
      "validation",
      `Invalid bot toolPreset '${String(input.toolPreset)}'.`,
    );
  }
  if (input.toolPreset === "research" && input.brain.kind !== "direct_api") {
    throw new WagentBridgeError(
      "validation",
      "Research preset bots must use the 'direct_api' brain for filesystem isolation.",
    );
  }
  if (input.brain.kind === "direct_api") {
    const connectionId = input.brain.connectionId.trim();
    const modelId = input.brain.modelId.trim();
    if (!connectionId || connectionId.length > 120) {
      throw new WagentBridgeError(
        "validation",
        "Direct API brain requires a non-empty connectionId (<= 120 chars).",
      );
    }
    if (!modelId || modelId.length > 200) {
      throw new WagentBridgeError(
        "validation",
        "Direct API brain requires a non-empty modelId (<= 200 chars).",
      );
    }
    const thinking = input.brain.thinking;
    if (thinking !== undefined && !VALID_THINKING_LEVELS.has(thinking)) {
      throw new WagentBridgeError(
        "validation",
        `Unsupported thinking level '${String(thinking)}'.`,
      );
    }
    return {
      kind: "direct_api",
      connectionId,
      modelId,
      ...(thinking !== undefined ? { thinking } : {}),
    };
  }
  if (input.brain.kind === "t3_provider") {
    if (input.toolPreset !== "full") {
      throw new WagentBridgeError(
        "validation",
        "The 't3_provider' brain is only permitted for 'full' preset bots.",
      );
    }
    const mode = input.brain.runtimeMode;
    if (mode !== "approval-required" && mode !== "auto-accept-edits" && mode !== "full-access") {
      throw new WagentBridgeError(
        "validation",
        `Invalid t3_provider runtimeMode '${String(mode)}'.`,
      );
    }
    if (
      !input.brain.modelSelection ||
      typeof input.brain.modelSelection !== "object" ||
      Array.isArray(input.brain.modelSelection)
    ) {
      throw new WagentBridgeError(
        "validation",
        "t3_provider brain requires a valid modelSelection object.",
      );
    }
    return {
      kind: "t3_provider",
      modelSelection: { ...input.brain.modelSelection },
      runtimeMode: mode,
    };
  }
  throw new WagentBridgeError("validation", "Unsupported bot brain kind.");
}

function normalizeStoredBot(
  raw: unknown,
  fallbackBrain: BotBrainDirectApiConfig,
): StoredBotConfig | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  if (typeof obj.id !== "string") return null;
  let id: string;
  try {
    id = validateSafeEntityId(obj.id, "Bot ID");
  } catch {
    return null;
  }
  const name =
    typeof obj.name === "string" && obj.name.trim().length > 0
      ? obj.name.trim().slice(0, 120)
      : id === DEFAULT_BOT_ID
        ? "Wagent"
        : id;
  const description =
    typeof obj.description === "string" ? obj.description.trim().slice(0, 500) : "";
  let timezone = "UTC";
  if (typeof obj.timezone === "string" && obj.timezone.trim()) {
    try {
      timezone = validateIanaTimezone(obj.timezone);
    } catch {
      timezone = detectHostIanaTimezone();
    }
  } else {
    timezone = detectHostIanaTimezone();
  }
  const toolPreset: BotToolPreset = obj.toolPreset === "full" ? "full" : "research";
  let brain: BotBrainConfig = fallbackBrain;
  if (obj.brain && typeof obj.brain === "object" && !Array.isArray(obj.brain)) {
    try {
      brain = validateBotBrainConstraint({
        toolPreset,
        brain: obj.brain as BotBrainConfig,
      });
    } catch {
      // Fail closed to direct_api if persisted config violated hard boundary.
      brain = fallbackBrain;
    }
  }
  const nowIso = new Date().toISOString();
  const effectivePreset: BotToolPreset = brain.kind === "t3_provider" ? "full" : toolPreset;
  const canUseM4Capabilities = effectivePreset === "full" && brain.kind === "t3_provider";
  let allowedProjectIds: Array<string> = [];
  if (canUseM4Capabilities && Array.isArray(obj.allowedProjectIds)) {
    try {
      allowedProjectIds = normalizeAllowedProjectIds(
        obj.allowedProjectIds.filter((item): item is string => typeof item === "string"),
      );
    } catch {
      allowedProjectIds = [];
    }
  }
  const enableBrowser = canUseM4Capabilities && obj.enableBrowser === true;
  let handoffAllowedBotIds: Array<string> = [];
  if (Array.isArray(obj.handoffAllowedBotIds)) {
    try {
      handoffAllowedBotIds = normalizeHandoffAllowedBotIds(
        obj.handoffAllowedBotIds.filter((item): item is string => typeof item === "string"),
        id,
      );
    } catch {
      handoffAllowedBotIds = [];
    }
  }
  return {
    id,
    name,
    description,
    timezone,
    toolPreset: effectivePreset,
    brain,
    enabled: obj.enabled !== false,
    allowMcpDispatch:
      typeof obj.allowMcpDispatch === "boolean" ? obj.allowMcpDispatch : id === DEFAULT_BOT_ID,
    allowedProjectIds,
    enableBrowser,
    handoffAllowedBotIds,
    createdAt: typeof obj.createdAt === "string" && obj.createdAt.trim() ? obj.createdAt : nowIso,
    updatedAt: typeof obj.updatedAt === "string" && obj.updatedAt.trim() ? obj.updatedAt : nowIso,
  };
}

function cloneBot(bot: StoredBotConfig): StoredBotConfig {
  return {
    ...bot,
    allowedProjectIds: [...bot.allowedProjectIds],
    handoffAllowedBotIds: [...bot.handoffAllowedBotIds],
    brain:
      bot.brain.kind === "direct_api"
        ? { ...bot.brain }
        : { ...bot.brain, modelSelection: { ...bot.brain.modelSelection } },
  };
}

async function ensureSafeBotDirectory(botsRoot: string, botId: string): Promise<void> {
  await NodeFSP.mkdir(botsRoot, { recursive: true, mode: 0o700 });
  const rootStat = await NodeFSP.lstat(botsRoot);
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    throw new WagentBridgeError("validation", "Bots storage root must be a real directory.");
  }
  const botDir = NodePath.join(botsRoot, botId);
  try {
    const stat = await NodeFSP.lstat(botDir);
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      throw new WagentBridgeError(
        "validation",
        `Bot directory for '${botId}' must be a real directory (symlinks rejected).`,
      );
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      try {
        await NodeFSP.mkdir(botDir, { recursive: false, mode: 0o700 });
      } catch (mkdirErr) {
        if ((mkdirErr as NodeJS.ErrnoException).code !== "EEXIST") {
          throw mkdirErr;
        }
        const reStat = await NodeFSP.lstat(botDir);
        if (reStat.isSymbolicLink() || !reStat.isDirectory()) {
          throw new WagentBridgeError(
            "validation",
            `Bot directory for '${botId}' must be a real directory (symlinks rejected).`,
          );
        }
      }
    } else {
      throw error;
    }
  }
}

export class BotRegistry {
  readonly #botsPath: string;
  readonly #botsRootDir: string;
  readonly #defaultBrain: BotBrainDirectApiConfig;
  readonly #defaultTimezone: string;
  readonly #writeQueue: FileWriteQueue;
  #snapshot: BotsStoreSnapshot;

  constructor(options: BotRegistryOptions) {
    this.#botsPath = NodePath.join(options.stateDir, "bots.json");
    this.#botsRootDir = NodePath.join(options.stateDir, "bots");
    this.#defaultBrain = options.defaultBrain ?? {
      kind: "direct_api",
      connectionId: "deepseek",
      modelId: "deepseek-v4-pro",
      thinking: "medium",
    };
    this.#defaultTimezone = options.defaultTimezone
      ? validateIanaTimezone(options.defaultTimezone)
      : detectHostIanaTimezone();
    this.#writeQueue = options.writeQueue ?? new FileWriteQueue();
    this.#snapshot = this.#loadInitial();
  }

  get botsRootDir(): string {
    return this.#botsRootDir;
  }

  getSnapshot(): BotsStoreSnapshot {
    return {
      version: 1,
      revision: this.#snapshot.revision,
      bots: this.#snapshot.bots.map(cloneBot),
    };
  }

  listBots(): ReadonlyArray<StoredBotConfig> {
    return this.#snapshot.bots.map(cloneBot);
  }

  getBot(botId: string): StoredBotConfig | null {
    const validId = validateSafeEntityId(botId, "Bot ID");
    const found = this.#snapshot.bots.find((bot) => bot.id === validId);
    return found ? cloneBot(found) : null;
  }

  botDir(botId: string): string {
    const validId = validateSafeEntityId(botId, "Bot ID");
    return NodePath.join(this.#botsRootDir, validId);
  }

  sessionsDir(botId: string): string {
    return NodePath.join(this.botDir(botId), "sessions");
  }

  async ensureBotDir(botId: string): Promise<string> {
    const validId = validateSafeEntityId(botId, "Bot ID");
    await ensureSafeBotDirectory(this.#botsRootDir, validId);
    return NodePath.join(this.#botsRootDir, validId);
  }

  async upsertBot(input: {
    readonly expectedRevision: number;
    readonly bot: UpsertBotPatch;
  }): Promise<{ readonly revision: number; readonly bot: StoredBotConfig }> {
    return await this.#writeQueue.enqueue(this.#botsPath, async () => {
      this.#assertExpectedRevision(input.expectedRevision);
      const id = validateSafeEntityId(input.bot.id, "Bot ID");
      const existing = this.#snapshot.bots.find((b) => b.id === id);

      if (!existing && this.#snapshot.bots.length >= MAX_BOTS) {
        throw new WagentBridgeError("validation", `Maximum number of bots (${MAX_BOTS}) reached.`);
      }

      const name =
        input.bot.name !== undefined
          ? input.bot.name.trim()
          : (existing?.name ?? (id === DEFAULT_BOT_ID ? "Wagent" : id));
      if (!name || name.length > 120) {
        throw new WagentBridgeError("validation", "Bot name must be 1..120 characters.");
      }
      const description =
        input.bot.description !== undefined
          ? input.bot.description.trim().slice(0, 500)
          : (existing?.description ?? "");
      const timezone =
        input.bot.timezone !== undefined
          ? validateIanaTimezone(input.bot.timezone)
          : (existing?.timezone ?? this.#defaultTimezone);
      const toolPreset: BotToolPreset = input.bot.toolPreset ?? existing?.toolPreset ?? "research";
      const candidateBrain: BotBrainConfig =
        input.bot.brain ?? existing?.brain ?? this.#defaultBrain;
      const brain = validateBotBrainConstraint({ toolPreset, brain: candidateBrain });
      const enabled =
        id === DEFAULT_BOT_ID ? true : (input.bot.enabled ?? existing?.enabled ?? true);
      const allowMcpDispatch =
        input.bot.allowMcpDispatch ?? existing?.allowMcpDispatch ?? id === DEFAULT_BOT_ID;
      const canUseM4Capabilities = toolPreset === "full" && brain.kind === "t3_provider";
      const requestedAllowedProjectIds =
        input.bot.allowedProjectIds !== undefined
          ? normalizeAllowedProjectIds(input.bot.allowedProjectIds)
          : undefined;
      if (!canUseM4Capabilities) {
        if (input.bot.enableBrowser === true) {
          throw new WagentBridgeError(
            "validation",
            "Isolated browser control (enableBrowser) requires the 'full' preset with 't3_provider' brain.",
          );
        }
        if (requestedAllowedProjectIds !== undefined && requestedAllowedProjectIds.length > 0) {
          throw new WagentBridgeError(
            "validation",
            "Cross-project coding delegation (allowedProjectIds) requires the 'full' preset with 't3_provider' brain.",
          );
        }
      }
      const allowedProjectIds = canUseM4Capabilities
        ? (requestedAllowedProjectIds ?? [...(existing?.allowedProjectIds ?? [])])
        : [];
      const enableBrowser = canUseM4Capabilities
        ? (input.bot.enableBrowser ?? existing?.enableBrowser ?? false)
        : false;
      const handoffAllowedBotIds =
        input.bot.handoffAllowedBotIds !== undefined
          ? normalizeHandoffAllowedBotIds(input.bot.handoffAllowedBotIds, id)
          : [...(existing?.handoffAllowedBotIds ?? [])];

      await ensureSafeBotDirectory(this.#botsRootDir, id);

      const nowIso = new Date().toISOString();
      const nextBot: StoredBotConfig = {
        id,
        name,
        description,
        timezone,
        toolPreset,
        brain,
        enabled,
        allowMcpDispatch,
        allowedProjectIds,
        enableBrowser,
        handoffAllowedBotIds,
        createdAt: existing?.createdAt ?? nowIso,
        updatedAt: nowIso,
      };

      const nextBots = existing
        ? this.#snapshot.bots.map((b) => (b.id === id ? nextBot : b))
        : [...this.#snapshot.bots, nextBot];

      const nextSnapshot: BotsStoreSnapshot = {
        version: 1,
        revision: this.#snapshot.revision + 1,
        bots: nextBots,
      };
      await atomicWriteJson(this.#botsPath, nextSnapshot, { mode: 0o600 });
      this.#snapshot = nextSnapshot;
      return {
        revision: nextSnapshot.revision,
        bot: cloneBot(nextBot),
      };
    });
  }

  async deleteBot(input: {
    readonly expectedRevision: number;
    readonly botId: string;
  }): Promise<{ readonly revision: number; readonly deleted: boolean }> {
    return await this.#writeQueue.enqueue(this.#botsPath, async () => {
      this.#assertExpectedRevision(input.expectedRevision);
      const id = validateSafeEntityId(input.botId, "Bot ID");
      if (id === DEFAULT_BOT_ID) {
        throw new WagentBridgeError("validation", "The default bot cannot be deleted.");
      }
      const exists = this.#snapshot.bots.some((b) => b.id === id);
      if (!exists) {
        return { revision: this.#snapshot.revision, deleted: false };
      }
      const nextSnapshot: BotsStoreSnapshot = {
        version: 1,
        revision: this.#snapshot.revision + 1,
        bots: this.#snapshot.bots.filter((b) => b.id !== id),
      };
      await atomicWriteJson(this.#botsPath, nextSnapshot, { mode: 0o600 });
      this.#snapshot = nextSnapshot;
      return { revision: nextSnapshot.revision, deleted: true };
    });
  }

  /**
   * Removes a deleted Bot ID from every remaining Bot's `handoffAllowedBotIds` allowlist.
   */
  async removeHandoffTargetFromAllBots(targetBotId: string): Promise<number> {
    return await this.#writeQueue.enqueue(this.#botsPath, async () => {
      const id = validateSafeEntityId(targetBotId, "Bot ID");
      let updatedCount = 0;
      const nowIso = new Date().toISOString();
      const nextBots = this.#snapshot.bots.map((bot) => {
        if (!bot.handoffAllowedBotIds.includes(id)) return bot;
        updatedCount += 1;
        return {
          ...bot,
          handoffAllowedBotIds: bot.handoffAllowedBotIds.filter((entry) => entry !== id),
          updatedAt: nowIso,
        };
      });
      if (updatedCount === 0) return 0;
      const nextSnapshot: BotsStoreSnapshot = {
        version: 1,
        revision: this.#snapshot.revision + 1,
        bots: nextBots,
      };
      await atomicWriteJson(this.#botsPath, nextSnapshot, { mode: 0o600 });
      this.#snapshot = nextSnapshot;
      return updatedCount;
    });
  }

  /**
   * Synchronizes the default bot's direct_api model settings when legacy Wagent config updates,
   * preserving custom name/timezone/preset without bumping unexpected revisions if unchanged.
   */
  async syncDefaultBotModelFromLegacyConfig(input: {
    readonly provider: string;
    readonly modelId: string;
    readonly thinking: WagentThinkingLevel;
  }): Promise<void> {
    await this.#writeQueue.enqueue(this.#botsPath, async () => {
      const existing = this.#snapshot.bots.find((b) => b.id === DEFAULT_BOT_ID);
      if (!existing || existing.brain.kind !== "direct_api") return;
      const nextConnectionId = input.provider.trim();
      const nextModelId = input.modelId.trim();
      if (!nextConnectionId || !nextModelId) return;
      if (
        existing.brain.connectionId === nextConnectionId &&
        existing.brain.modelId === nextModelId &&
        existing.brain.thinking === input.thinking
      ) {
        return;
      }
      const nextBot: StoredBotConfig = {
        ...existing,
        brain: {
          kind: "direct_api",
          connectionId: nextConnectionId,
          modelId: nextModelId,
          thinking: input.thinking,
        },
        updatedAt: new Date().toISOString(),
      };
      const nextSnapshot: BotsStoreSnapshot = {
        version: 1,
        revision: this.#snapshot.revision + 1,
        bots: this.#snapshot.bots.map((b) => (b.id === DEFAULT_BOT_ID ? nextBot : b)),
      };
      await atomicWriteJson(this.#botsPath, nextSnapshot, { mode: 0o600 });
      this.#snapshot = nextSnapshot;
    });
  }

  #assertExpectedRevision(expectedRevision: number): void {
    if (!Number.isInteger(expectedRevision) || expectedRevision !== this.#snapshot.revision) {
      throw new WagentBridgeError(
        "validation",
        `Bots config revision conflict (expected ${expectedRevision}, current ${this.#snapshot.revision}). Refresh and retry.`,
      );
    }
  }

  #makeDefaultBot(): StoredBotConfig {
    const nowIso = new Date().toISOString();
    return {
      id: DEFAULT_BOT_ID,
      name: "Wagent",
      description: "Default personal research and assistant bot.",
      timezone: this.#defaultTimezone,
      toolPreset: "research",
      brain: { ...this.#defaultBrain },
      enabled: true,
      allowMcpDispatch: true,
      allowedProjectIds: [],
      enableBrowser: false,
      handoffAllowedBotIds: [],
      createdAt: nowIso,
      updatedAt: nowIso,
    };
  }

  #loadInitial(): BotsStoreSnapshot {
    try {
      const rawText = NodeFS.readFileSync(this.#botsPath, "utf8");
      const parsed = JSON.parse(rawText) as {
        revision?: unknown;
        bots?: unknown;
      };
      const revision =
        typeof parsed.revision === "number" &&
        Number.isInteger(parsed.revision) &&
        parsed.revision >= 0
          ? parsed.revision
          : 0;
      const bots: Array<StoredBotConfig> = [];
      const seen = new Set<string>();
      if (Array.isArray(parsed.bots)) {
        for (const entry of parsed.bots) {
          const normalized = normalizeStoredBot(entry, this.#defaultBrain);
          if (normalized && !seen.has(normalized.id)) {
            seen.add(normalized.id);
            bots.push(normalized);
          }
        }
      }
      if (!seen.has(DEFAULT_BOT_ID)) {
        bots.unshift(this.#makeDefaultBot());
      }
      return { version: 1, revision, bots };
    } catch {
      return {
        version: 1,
        revision: 0,
        bots: [this.#makeDefaultBot()],
      };
    }
  }
}
