// @effect-diagnostics nodeBuiltinImport:off -- Pure non-Effect channel lifecycle manager coordinating cross-host exclusivity, local lease locks, MessageBus outbound routing, and two-phase shutdown.
import type {
  BotChannelAdapter,
  ChannelHealthState,
  ChannelRuntimeStatus,
} from "./channelAdapter.ts";
import { acquireChannelLeaseLock, type ChannelLeaseHandle } from "./channelLeaseLock.ts";
import type { ChannelsStore, StoredChannelConfig } from "./channelsStore.ts";
import type { ChannelKind, MessageBus } from "./messageBus.ts";
import type { PairingStore } from "./pairingStore.ts";

export type ChannelRuntimeResolution =
  | {
      readonly kind: "ready";
      readonly fingerprint: string;
      readonly createAdapter: (
        onHealthChange: (health: ChannelHealthState) => void,
      ) => BotChannelAdapter;
    }
  | {
      readonly kind: "unready";
      readonly status: ChannelRuntimeStatus;
      readonly lastError: string | null;
    }
  | {
      readonly kind: "preserve_existing";
    };

export interface ChannelManagerOptions {
  readonly stateDir: string;
  readonly channelsStore: ChannelsStore;
  readonly pairingStore: PairingStore;
  readonly messageBus: MessageBus;
  readonly resolveChannelRuntime: (
    config: StoredChannelConfig,
  ) => Promise<ChannelRuntimeResolution>;
  readonly leaseHeartbeatMs?: number | undefined;
  readonly leaseStaleMs?: number | undefined;
  readonly isPidAlive?: ((pid: number) => boolean) | undefined;
  readonly onHealthChange?: ((channelId: string, health: ChannelHealthState) => void) | undefined;
}

interface ActiveChannelEntry {
  readonly adapter: BotChannelAdapter;
  readonly fingerprint: string;
  configVersion: number;
  lease: ChannelLeaseHandle | null;
  unregisterOutbound: (() => void) | null;
}

export class ChannelManager {
  readonly #stateDir: string;
  readonly #channelsStore: ChannelsStore;
  readonly #pairingStore: PairingStore;
  readonly #messageBus: MessageBus;
  readonly #resolveChannelRuntime: ChannelManagerOptions["resolveChannelRuntime"];
  readonly #leaseHeartbeatMs: number | undefined;
  readonly #leaseStaleMs: number | undefined;
  readonly #isPidAlive: ((pid: number) => boolean) | undefined;
  readonly #onHealthChange: ChannelManagerOptions["onHealthChange"];

  readonly #active = new Map<string, ActiveChannelEntry>();
  readonly #health = new Map<string, ChannelHealthState>();
  #syncChain: Promise<void> = Promise.resolve();
  #disposing = false;
  #ingressStopPromise: Promise<void> | null = null;

  constructor(options: ChannelManagerOptions) {
    this.#stateDir = options.stateDir;
    this.#channelsStore = options.channelsStore;
    this.#pairingStore = options.pairingStore;
    this.#messageBus = options.messageBus;
    this.#resolveChannelRuntime = options.resolveChannelRuntime;
    this.#leaseHeartbeatMs = options.leaseHeartbeatMs;
    this.#leaseStaleMs = options.leaseStaleMs;
    this.#isPidAlive = options.isPidAlive;
    this.#onHealthChange = options.onHealthChange;
  }

  getHealth(channelId: string): ChannelHealthState {
    const active = this.#active.get(channelId);
    if (active) {
      return active.adapter.getHealth();
    }
    const recorded = this.#health.get(channelId);
    if (recorded) return { ...recorded };
    const stored = this.#channelsStore.getChannel(channelId);
    if (!stored) return { status: "stopped", lastError: null };
    if (!stored.enabled) return { status: "disabled", lastError: null };
    if (
      stored.hostEnvironmentId !== null &&
      stored.hostEnvironmentId !== this.#channelsStore.hostEnvironmentId
    ) {
      return { status: "standby_other_host", lastError: null };
    }
    return { status: "stopped", lastError: null };
  }

  isChannelRunning(channelId: string): boolean {
    return Boolean(this.#active.get(channelId)?.adapter.isRunning);
  }

  getAdapter(channelId: string): BotChannelAdapter | null {
    const entry = this.#active.get(channelId);
    return entry?.adapter.isRunning ? entry.adapter : null;
  }

  hasRunningChannel(kind?: ChannelKind): boolean {
    for (const entry of this.#active.values()) {
      if (kind !== undefined && entry.adapter.kind !== kind) continue;
      if (entry.adapter.isRunning) return true;
    }
    return false;
  }

  #setHealth(channelId: string, next: ChannelHealthState): void {
    const prev = this.#health.get(channelId);
    if (prev && prev.status === next.status && prev.lastError === next.lastError) {
      return;
    }
    this.#health.set(channelId, { ...next });
    try {
      this.#onHealthChange?.(channelId, { ...next });
    } catch {
      // Health notifications are best-effort.
    }
  }

  async #stopEntry(
    channelId: string,
    graceMs = 2_000,
    nextHealth?: ChannelHealthState,
  ): Promise<void> {
    const entry = this.#active.get(channelId);
    if (entry) {
      this.#active.delete(channelId);
      entry.unregisterOutbound?.();
      entry.unregisterOutbound = null;
      if (nextHealth) {
        this.#setHealth(channelId, nextHealth);
      }
      await entry.adapter.flushAndStop({ graceMs }).catch(() => undefined);
      const lease = entry.lease;
      entry.lease = null;
      if (lease) {
        await lease.release().catch(() => undefined);
      }
    }
    if (nextHealth) {
      this.#setHealth(channelId, nextHealth);
    }
  }

  syncChannels(): Promise<void> {
    if (this.#disposing) return this.#syncChain;
    const run = this.#syncChain.then(() => this.#syncChannelsInner());
    this.#syncChain = run.catch(() => undefined);
    return run;
  }

  async #syncChannelsInner(): Promise<void> {
    if (this.#disposing) return;
    const snapshot = this.#channelsStore.getSnapshot();
    const desiredIds = new Set(snapshot.channels.map((ch) => ch.id));

    const removedActiveIds = [...this.#active.keys()].filter((id) => !desiredIds.has(id));
    for (const existingId of removedActiveIds) {
      await this.#stopEntry(existingId);
      this.#health.delete(existingId);
    }
    for (const healthId of this.#health.keys()) {
      if (!desiredIds.has(healthId)) {
        this.#health.delete(healthId);
      }
    }

    for (const channel of snapshot.channels) {
      if (this.#disposing) return;

      if (!channel.enabled) {
        await this.#stopEntry(channel.id, 2_000, { status: "disabled", lastError: null });
        continue;
      }

      if (
        channel.hostEnvironmentId !== null &&
        channel.hostEnvironmentId !== this.#channelsStore.hostEnvironmentId
      ) {
        await this.#stopEntry(channel.id, 2_000, {
          status: "standby_other_host",
          lastError: null,
        });
        continue;
      }

      const resolution = await this.#resolveChannelRuntime(channel);
      if (this.#disposing) return;

      if (resolution.kind === "preserve_existing") {
        if (!this.#active.has(channel.id)) {
          this.#setHealth(channel.id, {
            status: "error",
            lastError: "Failed to read channel credentials from SecretStore.",
          });
        }
        continue;
      }

      if (resolution.kind === "unready") {
        await this.#stopEntry(channel.id, 2_000, {
          status: resolution.status,
          lastError: resolution.lastError,
        });
        continue;
      }

      const existing = this.#active.get(channel.id);
      if (existing && existing.fingerprint === resolution.fingerprint) {
        const configSaved = existing.configVersion !== channel.configVersion;
        if (existing.adapter.isRunning) {
          if (configSaved) {
            existing.configVersion = channel.configVersion;
            try {
              existing.adapter.onConfigSaved?.();
            } catch {
              // Config-saved hooks must not destabilize channel synchronization.
            }
          }
          continue;
        }
        // Keep stopped-on-error adapter paused until settings are saved again (advancing configVersion).
        if (existing.adapter.getHealth().status === "error" && !configSaved) {
          continue;
        }
      }

      await this.#stopEntry(channel.id);
      if (this.#disposing) return;

      let activeEntry: ActiveChannelEntry | null = null;
      const lease = await acquireChannelLeaseLock({
        stateDir: this.#stateDir,
        channelId: channel.id,
        hostEnvironmentId: this.#channelsStore.hostEnvironmentId,
        heartbeatMs: this.#leaseHeartbeatMs,
        staleMs: this.#leaseStaleMs,
        isPidAlive: this.#isPidAlive,
        onLeaseLost: (reason) => {
          if (!activeEntry || this.#active.get(channel.id) !== activeEntry) return;
          activeEntry.lease = null;
          void this.#stopEntry(channel.id, 0, {
            status: "error",
            lastError: reason,
          }).catch(() => undefined);
        },
      });

      if (this.#disposing) {
        if (lease) {
          await lease.release().catch(() => undefined);
        }
        return;
      }

      if (!lease) {
        this.#setHealth(channel.id, {
          status: "error",
          lastError: "Channel lease is already held by another active local process.",
        });
        continue;
      }

      const adapter = resolution.createAdapter((health) => {
        if (!activeEntry || this.#active.get(channel.id) !== activeEntry) return;
        this.#setHealth(channel.id, health);
        if (!activeEntry.adapter.isRunning && activeEntry.lease) {
          const leaseToRelease = activeEntry.lease;
          activeEntry.lease = null;
          void leaseToRelease.release().catch(() => undefined);
        }
      });

      const unregisterOutbound = this.#messageBus.registerOutbound(channel.id, async (outbound) => {
        if (outbound.file && adapter.sendFile) {
          await adapter.sendFile(
            {
              chatId: outbound.chatId,
              threadId: outbound.threadId,
              replyToMessageId: outbound.replyToMessageId,
            },
            outbound.file.path,
            outbound.file.caption,
            undefined,
            outbound.file.preloadedBytes,
          );
        }
        if (outbound.text !== undefined) {
          await adapter.sendText(
            {
              chatId: outbound.chatId,
              threadId: outbound.threadId,
              replyToMessageId: outbound.replyToMessageId,
            },
            outbound.text,
          );
        }
      });

      activeEntry = {
        adapter,
        fingerprint: resolution.fingerprint,
        configVersion: channel.configVersion,
        lease,
        unregisterOutbound,
      };
      this.#active.set(channel.id, activeEntry);

      try {
        await adapter.start();
        this.#setHealth(channel.id, adapter.getHealth());
      } catch (error) {
        this.#active.delete(channel.id);
        unregisterOutbound();
        await lease.release().catch(() => undefined);
        const reason = error instanceof Error ? error.message : String(error);
        this.#setHealth(channel.id, { status: "error", lastError: reason.slice(0, 500) });
      }
    }
  }

  /**
   * Phase 1 shutdown: blocks new syncs, waits for any in-flight sync, then stops ingress on all adapters.
   */
  async stopAllIngress(): Promise<void> {
    this.#disposing = true;
    if (!this.#ingressStopPromise) {
      this.#ingressStopPromise = (async () => {
        await this.#syncChain.catch(() => undefined);
        await Promise.allSettled(
          [...this.#active.values()].map((entry) => entry.adapter.stopIngress()),
        );
      })();
    }
    await this.#ingressStopPromise;
  }

  /**
   * Phase 2 shutdown: flushes outbound deliveries, releases all leases, and drains stores and MessageBus.
   */
  async flushAndStopAll(options?: { readonly graceMs?: number | undefined }): Promise<void> {
    await this.stopAllIngress();
    const graceMs = Math.max(0, options?.graceMs ?? 2_000);
    const entries = [...this.#active.entries()];
    this.#active.clear();
    await Promise.allSettled(
      entries.map(async ([channelId, entry]) => {
        entry.unregisterOutbound?.();
        entry.unregisterOutbound = null;
        await entry.adapter.flushAndStop({ graceMs }).catch(() => undefined);
        const lease = entry.lease;
        entry.lease = null;
        if (lease) {
          await lease.release().catch(() => undefined);
        }
        this.#health.set(channelId, { status: "stopped", lastError: null });
      }),
    );
    await this.#messageBus.dispose().catch(() => undefined);
    await this.#pairingStore.drain().catch(() => undefined);
    await this.#channelsStore.drain().catch(() => undefined);
  }
}
