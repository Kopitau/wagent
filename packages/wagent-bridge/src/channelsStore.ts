// @effect-diagnostics nodeBuiltinImport:off globalDate:off -- Pure non-Effect channels.json SSOT store with CAS revisions, cross-host exclusivity, and legacy migration.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { FileWriteQueue, atomicWriteJson } from "./atomicFs.ts";
import { WagentBridgeError } from "./errors.ts";
import type { ChannelKind } from "./messageBus.ts";
import { sanitizeProxyUrl } from "./runtime.ts";
import { validateSafeEntityId } from "./secretKeys.ts";

export const DEFAULT_TELEGRAM_CHANNEL_ID = "telegram-default";

export type ChannelDmPolicy = "pairing" | "allowlist";
export type ChannelGroupPolicy = "mention" | "allowlist" | "disabled";
export type ChannelStreamMode = "edit" | "draft" | "off";
export type FeishuDomain = "feishu" | "lark";

export interface StoredOwnerIdentity {
  readonly channelId: string;
  readonly kind: ChannelKind;
  readonly userId: string;
  readonly dmChatId?: string | undefined;
}

export interface StoredChannelConfig {
  readonly id: string;
  readonly kind: ChannelKind;
  readonly label: string;
  readonly enabled: boolean;
  readonly defaultBotId: string;
  readonly hostEnvironmentId: string | null;
  readonly allowedUserIds: ReadonlyArray<string>;
  readonly approverUserIds: ReadonlyArray<string>;
  readonly proxy: string;
  readonly appId?: string | undefined;
  readonly feishuDomain?: FeishuDomain | undefined;
  readonly dmPolicy: ChannelDmPolicy;
  readonly groupPolicy: ChannelGroupPolicy;
  readonly streamMode: ChannelStreamMode;
  readonly configVersion: number;
  readonly updatedAt: string;
}

export interface ChannelsStoreSnapshot {
  readonly version: 1;
  readonly revision: number;
  readonly legacyConfigMigrated: boolean;
  readonly ownerIdentities: ReadonlyArray<StoredOwnerIdentity>;
  readonly channels: ReadonlyArray<StoredChannelConfig>;
}

export interface UpsertChannelInput {
  readonly id: string;
  readonly kind: ChannelKind;
  readonly label?: string | undefined;
  readonly enabled: boolean;
  readonly defaultBotId?: string | undefined;
  readonly hostEnvironmentId?: string | null | undefined;
  readonly allowedUserIds?: ReadonlyArray<string> | undefined;
  readonly approverUserIds?: ReadonlyArray<string> | undefined;
  readonly proxy?: string | undefined;
  readonly appId?: string | undefined;
  readonly feishuDomain?: FeishuDomain | undefined;
  readonly dmPolicy?: ChannelDmPolicy | undefined;
  readonly groupPolicy?: ChannelGroupPolicy | undefined;
  readonly streamMode?: ChannelStreamMode | undefined;
}

function normalizeUserIds(ids: ReadonlyArray<string> | undefined): Array<string> {
  if (!ids) return [];
  const seen = new Set<string>();
  const out: Array<string> = [];
  for (const raw of ids) {
    const trimmed = raw.trim();
    if (!trimmed || trimmed.length > 128 || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

function normalizeChannel(
  input: UpsertChannelInput,
  existing: StoredChannelConfig | undefined,
  defaultHostEnvId: string,
  nowIso: string,
  configVersionOverride?: number,
): StoredChannelConfig {
  const id = validateSafeEntityId(input.id, "Channel ID");
  const defaultBotId = validateSafeEntityId(
    input.defaultBotId ?? existing?.defaultBotId ?? "default",
    "Bot ID",
  );
  const label = (
    input.label ??
    existing?.label ??
    (input.kind === "telegram" ? "Telegram" : "Feishu")
  )
    .trim()
    .slice(0, 120);
  if (!label) {
    throw new WagentBridgeError("validation", "Channel label must not be empty.");
  }

  let redactedProxy = existing?.proxy ?? "";
  if (input.proxy !== undefined) {
    const parsed = sanitizeProxyUrl(input.proxy);
    if (parsed.redacted.toLowerCase().startsWith("socks5:")) {
      throw new WagentBridgeError(
        "validation",
        "IM channels do not support socks5:// proxy; configure an http:// or https:// proxy.",
      );
    }
    redactedProxy = parsed.redacted;
  }

  const hostEnvironmentId =
    input.hostEnvironmentId !== undefined
      ? input.hostEnvironmentId
      : (existing?.hostEnvironmentId ?? defaultHostEnvId);

  const allowedUserIds =
    input.allowedUserIds !== undefined
      ? normalizeUserIds(input.allowedUserIds)
      : [...(existing?.allowedUserIds ?? [])];

  const approverUserIds =
    input.approverUserIds !== undefined
      ? normalizeUserIds(input.approverUserIds)
      : [...(existing?.approverUserIds ?? [])];

  let appId: string | undefined;
  let feishuDomain: FeishuDomain | undefined;
  if (input.kind === "feishu") {
    const rawAppId = input.appId !== undefined ? input.appId : existing?.appId;
    if (rawAppId !== undefined) {
      const trimmed = rawAppId.trim();
      if (trimmed.length > 0) {
        if (trimmed.length > 128 || /[\s\r\n\u0000-\u001F]/u.test(trimmed)) {
          throw new WagentBridgeError(
            "validation",
            "Feishu appId must not contain whitespace or control characters.",
          );
        }
        appId = trimmed;
      }
    }
    feishuDomain = input.feishuDomain ?? existing?.feishuDomain ?? "feishu";
  }

  return {
    id,
    kind: input.kind,
    label,
    enabled: Boolean(input.enabled),
    defaultBotId,
    hostEnvironmentId: hostEnvironmentId ? hostEnvironmentId.trim() : null,
    allowedUserIds,
    approverUserIds,
    proxy: redactedProxy,
    ...(appId !== undefined ? { appId } : {}),
    ...(feishuDomain !== undefined ? { feishuDomain } : {}),
    dmPolicy: input.dmPolicy ?? existing?.dmPolicy ?? "pairing",
    groupPolicy: input.groupPolicy ?? existing?.groupPolicy ?? "disabled",
    streamMode: input.streamMode ?? existing?.streamMode ?? "edit",
    configVersion:
      configVersionOverride !== undefined
        ? configVersionOverride
        : existing !== undefined
          ? existing.configVersion + 1
          : 1,
    updatedAt: nowIso,
  };
}

function normalizeOwnerIdentities(
  identities: ReadonlyArray<StoredOwnerIdentity>,
): Array<StoredOwnerIdentity> {
  const seen = new Set<string>();
  const out: Array<StoredOwnerIdentity> = [];
  for (const item of identities) {
    const channelId = validateSafeEntityId(item.channelId, "Channel ID");
    const userId = item.userId.trim();
    if (!userId || userId.length > 128) {
      throw new WagentBridgeError("validation", "Owner identity userId must be non-empty.");
    }
    const key = `${channelId}:${userId}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const dmChatId = item.dmChatId?.trim();
    out.push({
      channelId,
      kind: item.kind,
      userId,
      ...(dmChatId ? { dmChatId: dmChatId.slice(0, 128) } : {}),
    });
  }
  return out;
}

export class ChannelsStore {
  readonly #filePath: string;
  readonly #writeQueue: FileWriteQueue;
  readonly #hostEnvironmentId: string;
  #snapshot: ChannelsStoreSnapshot;

  constructor(options: {
    readonly stateDir: string;
    readonly hostEnvironmentId: string;
    readonly writeQueue?: FileWriteQueue | undefined;
  }) {
    this.#filePath = NodePath.join(options.stateDir, "channels.json");
    this.#writeQueue = options.writeQueue ?? new FileWriteQueue();
    this.#hostEnvironmentId = options.hostEnvironmentId.trim() || "local";
    this.#snapshot = this.#loadSync();
  }

  get filePath(): string {
    return this.#filePath;
  }

  get hostEnvironmentId(): string {
    return this.#hostEnvironmentId;
  }

  getSnapshot(): ChannelsStoreSnapshot {
    return {
      ...this.#snapshot,
      ownerIdentities: this.#snapshot.ownerIdentities.map((id) => ({ ...id })),
      channels: this.#snapshot.channels.map((ch) => ({
        ...ch,
        allowedUserIds: [...ch.allowedUserIds],
        approverUserIds: [...ch.approverUserIds],
      })),
    };
  }

  getChannel(channelId: string): StoredChannelConfig | undefined {
    return this.#snapshot.channels.find((ch) => ch.id === channelId);
  }

  #assertRevision(expectedRevision: number): void {
    if (expectedRevision !== this.#snapshot.revision) {
      throw new WagentBridgeError(
        "validation",
        `Channel configuration revision mismatch (expected ${expectedRevision}, current ${this.#snapshot.revision}); reload and retry.`,
      );
    }
  }

  #loadSync(): ChannelsStoreSnapshot {
    const empty: ChannelsStoreSnapshot = {
      version: 1,
      revision: 0,
      legacyConfigMigrated: false,
      ownerIdentities: [],
      channels: [],
    };
    try {
      if (!NodeFS.existsSync(this.#filePath)) return empty;
      const raw = JSON.parse(
        NodeFS.readFileSync(this.#filePath, "utf8"),
      ) as Partial<ChannelsStoreSnapshot>;
      if (!raw || typeof raw !== "object") return empty;
      const revision =
        typeof raw.revision === "number" && Number.isInteger(raw.revision) && raw.revision >= 0
          ? raw.revision
          : 0;
      const channels: Array<StoredChannelConfig> = [];
      if (Array.isArray(raw.channels)) {
        for (const item of raw.channels) {
          if (!item || typeof item !== "object") continue;
          const ch = item as Partial<StoredChannelConfig>;
          if (typeof ch.id !== "string" || (ch.kind !== "telegram" && ch.kind !== "feishu"))
            continue;
          try {
            channels.push(
              normalizeChannel(
                {
                  id: ch.id,
                  kind: ch.kind,
                  label: typeof ch.label === "string" ? ch.label : undefined,
                  enabled: Boolean(ch.enabled),
                  defaultBotId: typeof ch.defaultBotId === "string" ? ch.defaultBotId : "default",
                  hostEnvironmentId:
                    typeof ch.hostEnvironmentId === "string" ? ch.hostEnvironmentId : null,
                  allowedUserIds: Array.isArray(ch.allowedUserIds)
                    ? ch.allowedUserIds.filter((v): v is string => typeof v === "string")
                    : [],
                  approverUserIds: Array.isArray(ch.approverUserIds)
                    ? ch.approverUserIds.filter((v): v is string => typeof v === "string")
                    : [],
                  proxy: typeof ch.proxy === "string" ? ch.proxy : "",
                  appId: typeof ch.appId === "string" ? ch.appId : undefined,
                  feishuDomain:
                    ch.feishuDomain === "lark"
                      ? "lark"
                      : ch.feishuDomain === "feishu"
                        ? "feishu"
                        : undefined,
                  dmPolicy: ch.dmPolicy === "allowlist" ? "allowlist" : "pairing",
                  groupPolicy:
                    ch.groupPolicy === "mention" || ch.groupPolicy === "allowlist"
                      ? ch.groupPolicy
                      : "disabled",
                  streamMode:
                    ch.streamMode === "draft" || ch.streamMode === "off" ? ch.streamMode : "edit",
                },
                undefined,
                this.#hostEnvironmentId,
                typeof ch.updatedAt === "string" ? ch.updatedAt : new Date().toISOString(),
                typeof ch.configVersion === "number" &&
                  Number.isInteger(ch.configVersion) &&
                  ch.configVersion >= 1
                  ? ch.configVersion
                  : 1,
              ),
            );
          } catch {
            // Skip malformed channel entries on disk rather than crashing startup.
          }
        }
      }
      let ownerIdentities: Array<StoredOwnerIdentity> = [];
      if (Array.isArray(raw.ownerIdentities)) {
        try {
          ownerIdentities = normalizeOwnerIdentities(
            raw.ownerIdentities.filter(
              (item): item is StoredOwnerIdentity =>
                Boolean(item) &&
                typeof item === "object" &&
                typeof (item as StoredOwnerIdentity).channelId === "string" &&
                ((item as StoredOwnerIdentity).kind === "telegram" ||
                  (item as StoredOwnerIdentity).kind === "feishu") &&
                typeof (item as StoredOwnerIdentity).userId === "string",
            ),
          );
        } catch {
          ownerIdentities = [];
        }
      }
      return {
        version: 1,
        revision,
        legacyConfigMigrated: Boolean(raw.legacyConfigMigrated),
        ownerIdentities,
        channels,
      };
    } catch {
      return empty;
    }
  }

  async #commit(next: ChannelsStoreSnapshot): Promise<ChannelsStoreSnapshot> {
    await atomicWriteJson(this.#filePath, next, { queue: this.#writeQueue, mode: 0o600 });
    this.#snapshot = next;
    return this.getSnapshot();
  }

  /**
   * One-time migration from legacy config.json Telegram fields into channels.json SSOT.
   * Subsequent runs leave legacy config.json Telegram fields frozen/read-only projection.
   */
  async migrateLegacyTelegramConfig(legacy: {
    readonly telegramEnabled: boolean;
    readonly allowedUserIds: ReadonlyArray<number>;
    readonly proxy: string;
    readonly hasLegacyBotToken: boolean;
  }): Promise<boolean> {
    if (this.#snapshot.legacyConfigMigrated) return false;
    const nowIso = new Date().toISOString();
    const hasLegacySetup =
      legacy.telegramEnabled ||
      legacy.allowedUserIds.length > 0 ||
      legacy.hasLegacyBotToken ||
      legacy.proxy.trim().length > 0;

    const existingDefault = this.#snapshot.channels.find(
      (ch) => ch.id === DEFAULT_TELEGRAM_CHANNEL_ID,
    );
    const nextChannels = [...this.#snapshot.channels];
    const nextOwners = [...this.#snapshot.ownerIdentities];

    if (hasLegacySetup && !existingDefault) {
      const userIdStrings = legacy.allowedUserIds.map((id) => String(id));
      let safeProxy = "";
      if (legacy.proxy.trim()) {
        try {
          const parsed = sanitizeProxyUrl(legacy.proxy);
          if (!parsed.redacted.toLowerCase().startsWith("socks5:")) {
            safeProxy = parsed.redacted;
          }
        } catch {
          safeProxy = "";
        }
      }
      const migrated: StoredChannelConfig = {
        id: DEFAULT_TELEGRAM_CHANNEL_ID,
        kind: "telegram",
        label: "Telegram (Default)",
        enabled: legacy.telegramEnabled,
        defaultBotId: "default",
        hostEnvironmentId: this.#hostEnvironmentId,
        allowedUserIds: userIdStrings,
        // Existing pre-M1a allowed users were owners; preserve their approval authority.
        approverUserIds: userIdStrings,
        proxy: safeProxy,
        dmPolicy: "pairing",
        groupPolicy: "disabled",
        streamMode: "edit",
        configVersion: 1,
        updatedAt: nowIso,
      };
      nextChannels.push(migrated);
      for (const userId of userIdStrings) {
        if (
          !nextOwners.some(
            (o) => o.channelId === DEFAULT_TELEGRAM_CHANNEL_ID && o.userId === userId,
          )
        ) {
          nextOwners.push({
            channelId: DEFAULT_TELEGRAM_CHANNEL_ID,
            kind: "telegram",
            userId,
          });
        }
      }
    }

    await this.#commit({
      version: 1,
      revision: this.#snapshot.revision + 1,
      legacyConfigMigrated: true,
      ownerIdentities: nextOwners,
      channels: nextChannels,
    });
    return true;
  }

  async upsertChannel(input: {
    readonly expectedRevision: number;
    readonly channel: UpsertChannelInput;
  }): Promise<{ readonly revision: number; readonly channel: StoredChannelConfig }> {
    this.#assertRevision(input.expectedRevision);
    const existing = this.#snapshot.channels.find((ch) => ch.id === input.channel.id.trim());
    const normalized = normalizeChannel(
      input.channel,
      existing,
      this.#hostEnvironmentId,
      new Date().toISOString(),
    );
    const nextChannels = existing
      ? this.#snapshot.channels.map((ch) => (ch.id === normalized.id ? normalized : ch))
      : [...this.#snapshot.channels, normalized];

    const committed = await this.#commit({
      ...this.#snapshot,
      revision: this.#snapshot.revision + 1,
      channels: nextChannels,
    });
    const saved = committed.channels.find((ch) => ch.id === normalized.id)!;
    return { revision: committed.revision, channel: saved };
  }

  async deleteChannel(input: {
    readonly expectedRevision: number;
    readonly channelId: string;
  }): Promise<{ readonly revision: number; readonly channelId: string }> {
    this.#assertRevision(input.expectedRevision);
    const channelId = validateSafeEntityId(input.channelId, "Channel ID");
    const exists = this.#snapshot.channels.some((ch) => ch.id === channelId);
    if (!exists) {
      throw new WagentBridgeError("validation", `Channel '${channelId}' does not exist.`);
    }
    const committed = await this.#commit({
      ...this.#snapshot,
      revision: this.#snapshot.revision + 1,
      channels: this.#snapshot.channels.filter((ch) => ch.id !== channelId),
      ownerIdentities: this.#snapshot.ownerIdentities.filter((o) => o.channelId !== channelId),
    });
    return { revision: committed.revision, channelId };
  }

  /**
   * Adds a paired DM user to `allowedUserIds` ONLY — NEVER adds them to `approverUserIds` or `ownerIdentities`.
   */
  async addPairedAllowedUser(input: {
    readonly expectedRevision: number;
    readonly channelId: string;
    readonly userId: string;
  }): Promise<{ readonly revision: number; readonly channel: StoredChannelConfig }> {
    this.#assertRevision(input.expectedRevision);
    const channelId = validateSafeEntityId(input.channelId, "Channel ID");
    const userId = input.userId.trim();
    if (!userId) {
      throw new WagentBridgeError("validation", "Paired userId must not be empty.");
    }
    const existing = this.#snapshot.channels.find((ch) => ch.id === channelId);
    if (!existing) {
      throw new WagentBridgeError("validation", `Channel '${channelId}' does not exist.`);
    }
    const nextAllowed = existing.allowedUserIds.includes(userId)
      ? existing.allowedUserIds
      : [...existing.allowedUserIds, userId];
    const updated: StoredChannelConfig = {
      ...existing,
      allowedUserIds: nextAllowed,
      updatedAt: new Date().toISOString(),
    };
    const committed = await this.#commit({
      ...this.#snapshot,
      revision: this.#snapshot.revision + 1,
      channels: this.#snapshot.channels.map((ch) => (ch.id === channelId ? updated : ch)),
    });
    return {
      revision: committed.revision,
      channel: committed.channels.find((ch) => ch.id === channelId)!,
    };
  }

  async setOwnerIdentities(input: {
    readonly expectedRevision: number;
    readonly ownerIdentities: ReadonlyArray<StoredOwnerIdentity>;
  }): Promise<{
    readonly revision: number;
    readonly ownerIdentities: ReadonlyArray<StoredOwnerIdentity>;
  }> {
    this.#assertRevision(input.expectedRevision);
    const normalized = normalizeOwnerIdentities(input.ownerIdentities);
    const committed = await this.#commit({
      ...this.#snapshot,
      revision: this.#snapshot.revision + 1,
      ownerIdentities: normalized,
    });
    return { revision: committed.revision, ownerIdentities: committed.ownerIdentities };
  }

  async drain(): Promise<void> {
    await this.#writeQueue.drainAll();
  }
}
