import {
  type IntelVpsDeviceRole,
  type IntelVpsSyncConfigSummary,
  type IntelVpsSyncMode,
  type IntelVpsSyncRunResult,
  type IntelVpsSyncStatusResult,
  type IntelVpsSyncTestInput,
  type IntelVpsSyncTestResult,
  type IntelVpsSyncUpdateConfigInput,
  type LibraryRpcError,
  LibraryStorageError,
  LibraryValidationError,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Random from "effect/Random";
import * as Redacted from "effect/Redacted";
import * as Ref from "effect/Ref";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";

import * as IntelService from "./IntelService.ts";
import * as LibraryService from "../library/LibraryService.ts";
import * as ReadingAiRunner from "../library/ReadingAiRunner.ts";

export interface ZhaoxiRelayConfig {
  readonly enabled?: boolean | undefined;
  readonly vpsUrl: string;
  readonly deviceToken: string;
  readonly workerId: string;
  readonly pollIntervalMs: number;
  readonly syncMode?: IntelVpsSyncMode | undefined;
  readonly syncIntel?: boolean | undefined;
  readonly syncLibrary?: boolean | undefined;
  readonly wkbMcpUrl?: string | undefined;
}

class ZhaoxiRelayError extends Schema.TaggedError<ZhaoxiRelayError>()("ZhaoxiRelayError", {
  reason: Schema.String,
}) {}

const RelayTaskWireSchema = Schema.Struct({
  id: Schema.String,
  kind: Schema.String,
  target: Schema.String,
  title: Schema.String,
  prompt: Schema.String,
  payload: Schema.Record(Schema.String, Schema.Unknown),
  status: Schema.String,
});
export type ZhaoxiRelayTaskWire = typeof RelayTaskWireSchema.Type;

const RelayTaskListSchema = Schema.Array(RelayTaskWireSchema);

const RemoteAskAnswerSchema = Schema.Struct({
  summary: Schema.String,
  bullets: Schema.Array(Schema.String),
  nextSteps: Schema.Array(Schema.String),
});

const RelayFileConfigSchema = Schema.Struct({
  enabled: Schema.optional(Schema.Boolean),
  vpsUrl: Schema.String,
  deviceToken: Schema.String,
  workerId: Schema.optional(Schema.String),
  pollIntervalMs: Schema.optional(Schema.Number),
  syncMode: Schema.optional(Schema.Literals(["push_and_pull", "pull_only", "push_only"])),
  syncIntel: Schema.optional(Schema.Boolean),
  syncLibrary: Schema.optional(Schema.Boolean),
  wkbMcpUrl: Schema.optional(Schema.String),
});

const decodeRelayFileJson = Schema.decodeUnknownEffect(
  Schema.fromJsonString(RelayFileConfigSchema),
);
const decodeTaskList = Schema.decodeUnknownEffect(RelayTaskListSchema);

const DEFAULT_POLL_INTERVAL_MS = 15_000;
const DEFAULT_WORKER_ID = "desktop-wagent";
const DEFAULT_SYNC_MODE: IntelVpsSyncMode = "push_and_pull";

function normalizeVpsUrl(raw: string): string | null {
  const trimmed = raw.trim().replace(/\/+$/u, "");
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    if (parsed.username !== "" || parsed.password !== "") return null;
    parsed.hash = "";
    return parsed.toString().replace(/\/+$/u, "");
  } catch {
    return null;
  }
}

function defaultEmptyConfig(): ZhaoxiRelayConfig {
  return {
    enabled: false,
    vpsUrl: "",
    deviceToken: "",
    workerId: DEFAULT_WORKER_ID,
    pollIntervalMs: DEFAULT_POLL_INTERVAL_MS,
    syncMode: DEFAULT_SYNC_MODE,
    syncIntel: true,
    syncLibrary: true,
    wkbMcpUrl: "",
  };
}

function toConfigSummary(config: ZhaoxiRelayConfig): IntelVpsSyncConfigSummary {
  return {
    enabled: config.enabled !== false && Boolean(config.vpsUrl && config.deviceToken),
    vpsUrl: config.vpsUrl,
    hasDeviceToken: config.deviceToken.trim().length > 0,
    workerId: config.workerId || DEFAULT_WORKER_ID,
    syncMode: config.syncMode ?? DEFAULT_SYNC_MODE,
    syncIntel: config.syncIntel !== false,
    syncLibrary: config.syncLibrary !== false,
    wkbMcpUrl: config.wkbMcpUrl ?? "",
    pollIntervalMs: Math.max(
      3_000,
      Math.min(300_000, Math.floor(config.pollIntervalMs || DEFAULT_POLL_INTERVAL_MS)),
    ),
  };
}

const isZhaoxiRelayError = Schema.is(ZhaoxiRelayError);

const getRelayJson = Effect.fn("ZhaoxiRelayWorker.getJson")(function* (
  config: Pick<ZhaoxiRelayConfig, "vpsUrl" | "deviceToken">,
  endpointPath: string,
) {
  const client = yield* HttpClient.HttpClient;
  let req = HttpClientRequest.get(`${config.vpsUrl}${endpointPath}`).pipe(
    HttpClientRequest.setHeader("x-zhaoxi-client", "t3code-desktop"),
  );
  if (config.deviceToken.trim()) {
    req = req.pipe(HttpClientRequest.setHeader("authorization", `Bearer ${config.deviceToken}`));
  }
  return yield* client.execute(req).pipe(
    Effect.timeoutOption(Duration.seconds(12)),
    Effect.flatMap((opt) =>
      Effect.fromOption(opt).pipe(
        Effect.mapError(() => new ZhaoxiRelayError({ reason: "VPS 请求超时（>12s）" })),
      ),
    ),
    Effect.mapError((cause) =>
      isZhaoxiRelayError(cause) ? cause : new ZhaoxiRelayError({ reason: String(cause) }),
    ),
  );
});

const postRelayJson = Effect.fn("ZhaoxiRelayWorker.postJson")(function* (
  config: Pick<ZhaoxiRelayConfig, "vpsUrl" | "deviceToken">,
  endpointPath: string,
  body: unknown,
) {
  const client = yield* HttpClient.HttpClient;
  const req = yield* HttpClientRequest.post(`${config.vpsUrl}${endpointPath}`).pipe(
    HttpClientRequest.setHeader("authorization", `Bearer ${config.deviceToken}`),
    HttpClientRequest.setHeader("x-zhaoxi-client", "t3code-mac"),
    HttpClientRequest.bodyJson(body),
    Effect.mapError((cause) => new ZhaoxiRelayError({ reason: String(cause) })),
  );
  return yield* client.execute(req).pipe(
    Effect.timeoutOption(Duration.seconds(15)),
    Effect.flatMap((opt) =>
      Effect.fromOption(opt).pipe(
        Effect.mapError(() => new ZhaoxiRelayError({ reason: "VPS 推送超时（>15s）" })),
      ),
    ),
    Effect.mapError((cause) =>
      isZhaoxiRelayError(cause) ? cause : new ZhaoxiRelayError({ reason: String(cause) }),
    ),
  );
});

const resolveConfigPath = Effect.fn("ZhaoxiRelayWorker.resolveConfigPath")(function* (
  overridePath?: string,
) {
  if (overridePath?.trim()) {
    return Option.some(overridePath.trim());
  }
  const homeOpt = yield* Config.option(Config.String("HOME")).pipe(
    Effect.orElseSucceed(() => Option.none<string>()),
  );
  if (Option.isNone(homeOpt)) {
    return Option.none<string>();
  }
  const path = yield* Path.Path;
  return Option.some(path.join(homeOpt.value, ".t3", "zhaoxi-relay.json"));
});

const loadZhaoxiRelayConfig = Effect.fn("ZhaoxiRelayWorker.loadConfig")(function* (
  overrideConfigPath?: string,
) {
  const configPathOpt = yield* resolveConfigPath(overrideConfigPath);
  if (Option.isSome(configPathOpt)) {
    const fs = yield* FileSystem.FileSystem;
    const rawOpt = yield* fs.readFileString(configPathOpt.value).pipe(Effect.option);
    if (Option.isSome(rawOpt)) {
      const parsed = yield* decodeRelayFileJson(rawOpt.value).pipe(Effect.option);
      if (Option.isSome(parsed)) {
        const vpsUrl = normalizeVpsUrl(parsed.value.vpsUrl) ?? "";
        const deviceToken = parsed.value.deviceToken.trim();
        const wkbMcpUrl = parsed.value.wkbMcpUrl
          ? (normalizeVpsUrl(parsed.value.wkbMcpUrl) ?? "")
          : "";
        return Option.some<ZhaoxiRelayConfig>({
          enabled: parsed.value.enabled ?? Boolean(vpsUrl && deviceToken),
          vpsUrl,
          deviceToken,
          workerId: parsed.value.workerId?.trim() || DEFAULT_WORKER_ID,
          pollIntervalMs: Math.max(
            3_000,
            Math.min(300_000, parsed.value.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS),
          ),
          syncMode: parsed.value.syncMode ?? DEFAULT_SYNC_MODE,
          syncIntel: parsed.value.syncIntel ?? true,
          syncLibrary: parsed.value.syncLibrary ?? true,
          wkbMcpUrl,
        });
      }
    }
  }

  const envUrlOpt = yield* Config.option(Config.String("T3_ZHAOXI_VPS_URL")).pipe(
    Effect.orElseSucceed(() => Option.none<string>()),
  );
  const envTokenOpt = yield* Config.option(Config.Redacted("T3_ZHAOXI_VPS_TOKEN")).pipe(
    Effect.orElseSucceed(() => Option.none<Redacted.Redacted<string>>()),
  );
  const envWorkerIdOpt = yield* Config.option(Config.String("T3_ZHAOXI_WORKER_ID")).pipe(
    Effect.orElseSucceed(() => Option.none<string>()),
  );

  if (Option.isSome(envUrlOpt) && Option.isSome(envTokenOpt)) {
    const vpsUrl = normalizeVpsUrl(envUrlOpt.value);
    const deviceToken = Redacted.value(envTokenOpt.value).trim();
    if (vpsUrl && deviceToken) {
      return Option.some<ZhaoxiRelayConfig>({
        enabled: true,
        vpsUrl,
        deviceToken,
        workerId: Option.getOrElse(envWorkerIdOpt, () => DEFAULT_WORKER_ID),
        pollIntervalMs: DEFAULT_POLL_INTERVAL_MS,
        syncMode: DEFAULT_SYNC_MODE,
        syncIntel: true,
        syncLibrary: true,
        wkbMcpUrl: "",
      });
    }
  }

  return Option.none<ZhaoxiRelayConfig>();
});

const encodeRelayConfigJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

const persistZhaoxiRelayConfig = Effect.fn("ZhaoxiRelayWorker.persistConfig")(function* (
  config: ZhaoxiRelayConfig,
  overrideConfigPath?: string,
) {
  const configPathOpt = yield* resolveConfigPath(overrideConfigPath);
  if (Option.isNone(configPathOpt)) {
    return yield* new LibraryStorageError({
      operation: "intel.vpsSyncUpdateConfig",
      cause: "Unable to resolve home directory for VPS sync configuration.",
    });
  }
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const targetPath = configPathOpt.value;
  const dirPath = path.dirname(targetPath);
  const nowMs = yield* Clock.currentTimeMillis;
  const randHex = (yield* Random.nextIntBetween(0, 0xffffff)).toString(16).padStart(6, "0");
  const tmpPath = `${targetPath}.tmp-${nowMs}-${randHex}`;
  const encodedJson = yield* encodeRelayConfigJson({
    enabled: config.enabled !== false,
    vpsUrl: config.vpsUrl,
    deviceToken: config.deviceToken,
    workerId: config.workerId,
    pollIntervalMs: config.pollIntervalMs,
    syncMode: config.syncMode ?? DEFAULT_SYNC_MODE,
    syncIntel: config.syncIntel !== false,
    syncLibrary: config.syncLibrary !== false,
    wkbMcpUrl: config.wkbMcpUrl ?? "",
  }).pipe(
    Effect.mapError(
      (cause) =>
        new LibraryStorageError({
          operation: "intel.vpsSyncUpdateConfig",
          cause: `Failed to serialize VPS sync config: ${String(cause)}`,
        }),
    ),
  );
  const serialized = `${encodedJson}\n`;

  yield* fs.makeDirectory(dirPath, { recursive: true }).pipe(
    Effect.mapError(
      (cause) =>
        new LibraryStorageError({
          operation: "intel.vpsSyncUpdateConfig",
          cause: `Failed to prepare config directory: ${String(cause)}`,
        }),
    ),
  );
  yield* fs.writeFileString(tmpPath, serialized, { mode: 0o600 }).pipe(
    Effect.mapError(
      (cause) =>
        new LibraryStorageError({
          operation: "intel.vpsSyncUpdateConfig",
          cause: `Failed to write VPS sync config: ${String(cause)}`,
        }),
    ),
  );
  yield* fs.chmod(tmpPath, 0o600).pipe(Effect.ignore);
  yield* fs.rename(tmpPath, targetPath).pipe(
    Effect.mapError(
      (cause) =>
        new LibraryStorageError({
          operation: "intel.vpsSyncUpdateConfig",
          cause: `Failed to commit VPS sync config: ${String(cause)}`,
        }),
    ),
  );
});

export interface ZhaoxiRelaySyncState {
  readonly intelFingerprint: string | null;
  readonly libraryFingerprint: string | null;
}

function computeIntelSyncFingerprint(
  bootstrap: Effect.Success<ReturnType<IntelService.IntelService["Service"]["getBootstrap"]>>,
): string {
  const itemSummary = bootstrap.items
    .slice(0, 120)
    .map((it) => `${it.id}:${it.fetchedAt}:${it.openedAt ?? ""}:${it.dismissed ? 1 : 0}`)
    .join("|");
  return [
    bootstrap.profile.revision,
    bootstrap.profile.updatedAt,
    bootstrap.latestBrief?.id ?? "",
    bootstrap.latestBrief?.generatedAt ?? "",
    bootstrap.portals.length,
    itemSummary,
  ].join("#");
}

const syncIntelSnapshotToVps = Effect.fn("ZhaoxiRelayWorker.syncIntelSnapshot")(function* (
  config: ZhaoxiRelayConfig,
) {
  const intel = yield* IntelService.IntelService;
  const bootstrap = yield* intel.getBootstrap({});
  const items = bootstrap.items.slice(0, 120);
  const payload = {
    profile_revision: bootstrap.profile.revision,
    profile: {
      focusTopics: bootstrap.profile.currentFocus,
      categoryRules: bootstrap.profile.categoryRules,
      digestFormat: bootstrap.profile.digestFormat,
      preferredInstanceId: bootstrap.profile.preferredInstanceId,
      preferredModel: bootstrap.profile.preferredModel,
    },
    portals: bootstrap.portals,
    brief: bootstrap.latestBrief,
    items,
    director_messages: bootstrap.directorMessages.slice(-20),
  };

  const resOpt = yield* postRelayJson(config, "/api/v1/hub/mac/sync-intel", payload).pipe(
    Effect.option,
  );
  const ok = Option.isSome(resOpt) && resOpt.value.status >= 200 && resOpt.value.status < 300;
  return {
    fingerprint: computeIntelSyncFingerprint(bootstrap),
    pushedCount: ok ? items.length : 0,
    ok,
    status: Option.isSome(resOpt) ? resOpt.value.status : 0,
  };
});

const pullIntelSnapshotFromVps = Effect.fn("ZhaoxiRelayWorker.pullIntelSnapshot")(function* (
  config: ZhaoxiRelayConfig,
) {
  const intel = yield* IntelService.IntelService;
  let resOpt = yield* getRelayJson(config, "/api/v1/hub/intel").pipe(Effect.option);
  let fromOverview = false;
  if (Option.isNone(resOpt) || resOpt.value.status === 404) {
    resOpt = yield* getRelayJson(config, "/api/v1/hub/overview").pipe(Effect.option);
    fromOverview = true;
  }
  if (Option.isNone(resOpt) || resOpt.value.status < 200 || resOpt.value.status >= 300) {
    return { pulledCount: 0, ok: false, status: Option.isSome(resOpt) ? resOpt.value.status : 0 };
  }
  const rawOpt = yield* resOpt.value.json.pipe(Effect.option);
  if (Option.isNone(rawOpt) || typeof rawOpt.value !== "object" || rawOpt.value === null) {
    return { pulledCount: 0, ok: false, status: resOpt.value.status };
  }
  const root = rawOpt.value as Record<string, unknown>;
  const snap = (fromOverview ? root.intel : root) as Record<string, unknown> | undefined;
  if (!snap || typeof snap !== "object") {
    return { pulledCount: 0, ok: true, status: resOpt.value.status };
  }

  const rawItems = Array.isArray(snap.items) ? snap.items : [];
  const rawBrief =
    snap.brief && typeof snap.brief === "object" && !Array.isArray(snap.brief)
      ? (snap.brief as Record<string, unknown>)
      : null;

  const imported = yield* intel
    .importRemoteSnapshot({
      profileRevision:
        typeof snap.profile_revision === "number" ? snap.profile_revision : undefined,
      brief: rawBrief
        ? {
            headline: typeof rawBrief.headline === "string" ? rawBrief.headline : undefined,
            overviewBullets: Array.isArray(rawBrief.overviewBullets)
              ? rawBrief.overviewBullets.filter((b): b is string => typeof b === "string")
              : undefined,
            filteredCount:
              typeof rawBrief.filteredCount === "number" ? rawBrief.filteredCount : undefined,
            modelId: typeof rawBrief.modelId === "string" ? rawBrief.modelId : undefined,
          }
        : null,
      items: rawItems
        .filter((it): it is Record<string, unknown> => Boolean(it) && typeof it === "object")
        .map((it) => ({
          id: typeof it.id === "string" ? it.id : undefined,
          portalId: typeof it.portalId === "string" ? it.portalId : undefined,
          portalName: typeof it.portalName === "string" ? it.portalName : undefined,
          category: typeof it.category === "string" ? it.category : undefined,
          title: typeof it.title === "string" ? it.title : undefined,
          url: typeof it.url === "string" ? it.url : null,
          author: typeof it.author === "string" ? it.author : null,
          publishedAt: typeof it.publishedAt === "string" ? it.publishedAt : null,
          rawExcerpt: typeof it.rawExcerpt === "string" ? it.rawExcerpt : undefined,
          digestBullets: Array.isArray(it.digestBullets)
            ? it.digestBullets.filter((b): b is string => typeof b === "string")
            : undefined,
          whyItMatters: typeof it.whyItMatters === "string" ? it.whyItMatters : undefined,
          relevanceScore: typeof it.relevanceScore === "number" ? it.relevanceScore : undefined,
          matchedFocus: Array.isArray(it.matchedFocus)
            ? it.matchedFocus.filter((f): f is string => typeof f === "string")
            : undefined,
          filteredOut: it.filteredOut === true,
          filterReason: typeof it.filterReason === "string" ? it.filterReason : null,
        })),
    })
    .pipe(Effect.orElseSucceed(() => ({ importedCount: 0 })));

  return { pulledCount: imported.importedCount, ok: true, status: resOpt.value.status };
});

const syncLibrarySnapshotToVps = Effect.fn("ZhaoxiRelayWorker.syncLibrarySnapshot")(function* (
  config: ZhaoxiRelayConfig,
  previousFingerprint: string | null,
) {
  const library = yield* LibraryService.LibraryService;
  const listedOpt = yield* library.list({ limit: 80 }).pipe(Effect.option);
  if (Option.isNone(listedOpt)) {
    return previousFingerprint;
  }
  const entries = listedOpt.value.items;
  const fingerprint = entries.map((e) => `${e.id}:${e.updatedAt}:${e.revision}`).join("|");
  if (previousFingerprint !== null && fingerprint === previousFingerprint) {
    return fingerprint;
  }
  const payload = {
    worker_id: config.workerId,
    total: listedOpt.value.total,
    entries: entries.map((e) => ({
      id: e.id,
      kind: e.kind,
      title: e.title,
      url: e.url,
      tags: e.tags,
      snippet: e.snippet,
      pageCount: e.pageCount,
      updatedAt: e.updatedAt,
      createdAt: e.createdAt,
    })),
  };
  yield* postRelayJson(config, "/api/v1/hub/mac/sync-library", payload).pipe(Effect.ignore);
  return fingerprint;
});

const pullRemoteLibraryAndNotes = Effect.fn("ZhaoxiRelayWorker.pullRemoteLibraryAndNotes")(
  function* (config: ZhaoxiRelayConfig) {
    const library = yield* LibraryService.LibraryService;
    const sourcesResOpt = yield* getRelayJson(config, "/api/v1/sources").pipe(Effect.option);
    if (
      Option.isNone(sourcesResOpt) ||
      sourcesResOpt.value.status < 200 ||
      sourcesResOpt.value.status >= 300
    ) {
      return {
        libraryPulled: 0,
        notesPulled: 0,
        ok: false,
        status: Option.isSome(sourcesResOpt) ? sourcesResOpt.value.status : 0,
      };
    }
    const rawSourcesOpt = yield* sourcesResOpt.value.json.pipe(Effect.option);
    if (Option.isNone(rawSourcesOpt) || !Array.isArray(rawSourcesOpt.value)) {
      return { libraryPulled: 0, notesPulled: 0, ok: true, status: sourcesResOpt.value.status };
    }

    const existingListOpt = yield* library.list({ limit: 200 }).pipe(Effect.option);
    const byUrl = new Map<string, string>();
    if (Option.isSome(existingListOpt)) {
      for (const entry of existingListOpt.value.items) {
        if (entry.url) {
          byUrl.set(entry.url, entry.id);
        }
      }
    }

    let libraryPulled = 0;
    let notesPulled = 0;

    for (const raw of rawSourcesOpt.value.slice(0, 60)) {
      if (!raw || typeof raw !== "object") continue;
      const src = raw as Record<string, unknown>;
      const sourceId = typeof src.id === "string" ? src.id.trim() : "";
      const title = typeof src.title === "string" ? src.title.trim() : "";
      if (!sourceId || !title) continue;

      const canonicalUrl = `${config.vpsUrl}/api/v1/sources/${encodeURIComponent(sourceId)}/file`;
      const progressPct =
        typeof src.progress === "number" && Number.isFinite(src.progress)
          ? `${Math.round(Math.max(0, Math.min(1, src.progress)) * 100)}%`
          : "0%";
      const view = typeof src.view === "string" ? src.view : "";
      const kind =
        view === "epub" ? "epub" : view === "pdf" ? "pdf" : src.kind === "web" ? "web" : "file";

      const annsResOpt = yield* getRelayJson(
        config,
        `/api/v1/sources/${encodeURIComponent(sourceId)}/annotations`,
      ).pipe(Effect.option);
      const annotations: Array<{
        readonly id: string;
        readonly quote: string;
        readonly note: string;
        readonly question: boolean;
        readonly updatedAt: string;
      }> = [];
      if (
        Option.isSome(annsResOpt) &&
        annsResOpt.value.status >= 200 &&
        annsResOpt.value.status < 300
      ) {
        const annsJsonOpt = yield* annsResOpt.value.json.pipe(Effect.option);
        if (Option.isSome(annsJsonOpt) && Array.isArray(annsJsonOpt.value)) {
          for (const rawAnn of annsJsonOpt.value.slice(0, 50)) {
            if (!rawAnn || typeof rawAnn !== "object") continue;
            const ann = rawAnn as Record<string, unknown>;
            const annId = typeof ann.id === "string" ? ann.id.trim() : "";
            const quote = typeof ann.quote === "string" ? ann.quote.trim() : "";
            const note = typeof ann.note === "string" ? ann.note.trim() : "";
            if (!annId || (!quote && !note)) continue;
            annotations.push({
              id: annId,
              quote: quote.slice(0, 600),
              note: note.slice(0, 1200),
              question: ann.question === true,
              updatedAt: typeof ann.updated_at === "string" ? ann.updated_at : "",
            });
          }
        }
      }

      let localEntryId = byUrl.get(canonicalUrl);
      if (!localEntryId) {
        const bodyLines = [
          `# ${title}`,
          "",
          `- 来源：VPS 书库同步（\`${sourceId}\`）`,
          `- 阅读进度：${progressPct}`,
          `- 原件地址：${canonicalUrl}`,
        ];
        if (annotations.length > 0) {
          bodyLines.push("", "## 已同步笔记与划线");
          for (const ann of annotations) {
            const prefix = ann.question ? "[疑问]" : "[笔记]";
            bodyLines.push(
              `- ${prefix} ${ann.quote ? `「${ann.quote}」` : ""}${ann.note ? `: ${ann.note}` : ""}`,
            );
          }
        }
        const savedOpt = yield* library
          .save({
            kind,
            title: title.slice(0, 200),
            url: canonicalUrl,
            body: bodyLines.join("\n"),
            tags: ["vps-sync", "vps-book"],
          })
          .pipe(Effect.option);
        if (Option.isSome(savedOpt)) {
          localEntryId = savedOpt.value.id;
          byUrl.set(canonicalUrl, localEntryId);
          libraryPulled += 1;
          notesPulled += annotations.length;
        }
      } else if (annotations.length > 0) {
        for (const ann of annotations) {
          const prefix = ann.question ? "[VPS 疑问]" : "[VPS 笔记]";
          const text =
            `${prefix} ${ann.quote ? `「${ann.quote}」` : ""}${ann.note ? `: ${ann.note}` : ""}`.trim();
          const appendedOpt = yield* library
            .appendNoteIdempotent({
              entryId: localEntryId,
              idempotencyKey: `vps-ann:${ann.id}:${ann.updatedAt || "v1"}`,
              text,
            })
            .pipe(Effect.option);
          if (Option.isSome(appendedOpt) && !appendedOpt.value.deduplicated) {
            notesPulled += 1;
          }
        }
      }
    }

    return { libraryPulled, notesPulled, ok: true, status: sourcesResOpt.value.status };
  },
);

const executeRelayTask = Effect.fn("ZhaoxiRelayWorker.executeTask")(function* (
  config: ZhaoxiRelayConfig,
  task: ZhaoxiRelayTaskWire,
) {
  const intel = yield* IntelService.IntelService;
  const library = yield* LibraryService.LibraryService;
  const aiRunner = yield* ReadingAiRunner.ReadingAiRunner;

  if (task.kind === "intel_collect") {
    const rawCat = typeof task.payload.category === "string" ? task.payload.category : undefined;
    const category =
      rawCat === "x" || rawCat === "paper" || rawCat === "hf" || rawCat === "blog"
        ? rawCat
        : undefined;
    const refreshed = yield* intel.refresh(category !== undefined ? { category } : {});
    yield* syncIntelSnapshotToVps(config);
    return {
      keptCount: refreshed.items.length,
      filteredCount: refreshed.brief?.filteredCount ?? 0,
      headline: refreshed.brief?.headline ?? "",
      overviewBullets: refreshed.brief?.overviewBullets ?? [],
    };
  }

  if (task.kind === "intel_director") {
    const message = task.prompt.trim() || task.title;
    const sent = yield* intel.directorSend({ message });
    let appliedRevision: number | null = null;
    if (task.payload.autoApply === true && sent.assistantMessage.proposedPatch) {
      const current = yield* intel.getBootstrap({});
      const applied = yield* intel.applyPatch({
        baseRevision: current.profile.revision,
        patch: sent.assistantMessage.proposedPatch,
        messageId: sent.assistantMessage.id,
      });
      appliedRevision = applied.profile.revision;
    }
    yield* syncIntelSnapshotToVps(config);
    return {
      reply: sent.assistantMessage.content,
      proposalSummary: sent.assistantMessage.proposedPatch?.summary ?? null,
      appliedRevision,
    };
  }

  if (task.kind === "remote_ask") {
    const prompt = [
      "你是运行在用户桌面端 T3 Code AgentHarness 上的个人研究与资讯助手。",
      "用户从手机端朝夕 APP 回传了如下询问，请给出简洁、信息密度高的结构化中文回答（JSON）：",
      `标题：${task.title}`,
      `具体问题或要求：${task.prompt || task.title}`,
    ].join("\n");

    return yield* aiRunner
      .executeStructuredPrompt({
        prompt,
        schema: RemoteAskAnswerSchema,
      })
      .pipe(
        Effect.map((out) => ({
          summary: out.payload.summary,
          bullets: out.payload.bullets,
          nextSteps: out.payload.nextSteps,
          modelId: out.modelId,
        })),
        Effect.orElseSucceed(() => ({
          summary: `已由桌面端接收请求「${task.title}」，当前未检测到可用的 T3 AI 模型，已记录供在桌面端继续处理。`,
          bullets: [task.prompt || task.title],
          nextSteps: ["打开桌面端 T3 Code 检查 Provider 登录状态后重试"],
          modelId: "desktop-local-fallback",
        })),
      );
  }

  if (task.kind === "ingest_url") {
    const url = typeof task.payload.url === "string" ? task.payload.url.trim() : task.prompt.trim();
    if (!/^https?:\/\//iu.test(url)) {
      return yield* new ZhaoxiRelayError({ reason: "缺少有效的 http(s) 链接" });
    }
    const saved = yield* library.fetchUrl({
      url,
      ...(typeof task.payload.title === "string" && task.payload.title.trim()
        ? { title: task.payload.title.trim() }
        : {}),
      note: `由手机朝夕 APP 投递（${task.title}）`,
    });
    return {
      entryId: saved.entry.id,
      title: saved.entry.title,
      url: saved.entry.url,
    };
  }

  if (task.kind === "send_to_t3") {
    const body = [
      `# ${task.title}`,
      "",
      task.prompt || "(无附加说明)",
      "",
      ...(typeof task.payload.project === "string" ? [`目标项目：${task.payload.project}`] : []),
      ...(typeof task.payload.url === "string" ? [`参考链接：${task.payload.url}`] : []),
    ].join("\n");
    const created = yield* library.save({
      kind: "note",
      title: `[朝夕→T3] ${task.title}`.slice(0, 120),
      body,
      tags: ["from-zhaoxi-mobile", "t3-draft"],
    });
    return {
      handoffReady: true,
      noteEntryId: created.id,
      targetProject: typeof task.payload.project === "string" ? task.payload.project : null,
      summary: "已送达桌面端并生成未发送草稿记录（绝不自动提交执行）。",
    };
  }

  return {
    acknowledged: true,
    note: `桌面端已记录任务类型 ${task.kind}`,
  };
});

export const runRelayCycle = Effect.fn("ZhaoxiRelayWorker.runCycle")(function* (
  config: ZhaoxiRelayConfig,
  options?: {
    readonly syncIntel?: boolean | undefined;
    readonly syncLibrary?: boolean | undefined;
    readonly pullRemote?: boolean | undefined;
    readonly syncStateRef?: Ref.Ref<ZhaoxiRelaySyncState> | undefined;
  },
) {
  const mode = config.syncMode ?? DEFAULT_SYNC_MODE;
  const allowPush = mode === "push_and_pull" || mode === "push_only";
  const allowPull = mode === "push_and_pull" || mode === "pull_only";
  const wantIntel = config.syncIntel !== false;
  const wantLibrary = config.syncLibrary !== false;

  const intel = yield* IntelService.IntelService;
  const bootstrap = yield* intel.getBootstrap({}).pipe(Effect.option);

  if (allowPush) {
    yield* postRelayJson(config, "/api/v1/hub/mac/heartbeat", {
      name: `${config.workerId || DEFAULT_WORKER_ID} · T3 AgentHarness`,
      capabilities: {
        intel: wantIntel,
        director: wantIntel,
        remote_ask: true,
        send_to_t3: true,
        ingest_url: wantLibrary,
        library_sync: wantLibrary,
      },
      meta: {
        workerId: config.workerId,
        syncMode: mode,
        profileRevision: Option.isSome(bootstrap) ? bootstrap.value.profile.revision : 1,
      },
    }).pipe(Effect.ignore);
  }

  const currentIntelFp = Option.isSome(bootstrap)
    ? computeIntelSyncFingerprint(bootstrap.value)
    : null;
  const prevSyncState = options?.syncStateRef ? yield* Ref.get(options.syncStateRef) : null;
  const intelChanged =
    prevSyncState !== null &&
    currentIntelFp !== null &&
    prevSyncState.intelFingerprint !== currentIntelFp;

  if (allowPush && wantIntel && (options?.syncIntel === true || intelChanged)) {
    const synced = yield* syncIntelSnapshotToVps(config);
    if (options?.syncStateRef) {
      yield* Ref.update(options.syncStateRef, (state) => ({
        ...state,
        intelFingerprint: synced.fingerprint,
      }));
    }
  }

  if (
    allowPush &&
    wantLibrary &&
    (options?.syncLibrary === true || options?.syncStateRef !== undefined)
  ) {
    const nextLibFp = yield* syncLibrarySnapshotToVps(
      config,
      prevSyncState?.libraryFingerprint ?? null,
    );
    if (options?.syncStateRef && nextLibFp !== prevSyncState?.libraryFingerprint) {
      yield* Ref.update(options.syncStateRef, (state) => ({
        ...state,
        libraryFingerprint: nextLibFp,
      }));
    }
  }

  if (allowPull && options?.pullRemote === true) {
    if (wantIntel) {
      yield* pullIntelSnapshotFromVps(config).pipe(Effect.ignore);
    }
    if (wantLibrary) {
      yield* pullRemoteLibraryAndNotes(config).pipe(Effect.ignore);
    }
  }

  if (!allowPush) {
    return 0;
  }

  const claimRes = yield* postRelayJson(config, "/api/v1/hub/mac/claim", {
    worker_id: config.workerId,
    limit: 5,
  }).pipe(Effect.option);

  if (Option.isNone(claimRes) || claimRes.value.status < 200 || claimRes.value.status >= 300) {
    return 0;
  }

  const rawJson = yield* claimRes.value.json.pipe(Effect.option);
  if (Option.isNone(rawJson)) {
    return 0;
  }
  const tasksOpt = yield* decodeTaskList(rawJson.value).pipe(Effect.option);
  if (Option.isNone(tasksOpt)) {
    return 0;
  }

  let processed = 0;
  for (const task of tasksOpt.value) {
    const outcome = yield* executeRelayTask(config, task).pipe(
      Effect.map((result) => ({ ok: true as const, result, error: null })),
      Effect.catch((cause) =>
        Effect.succeed({
          ok: false as const,
          result: null,
          error:
            typeof cause === "object" && cause !== null && "reason" in cause
              ? String((cause as { readonly reason: unknown }).reason)
              : String(cause),
        }),
      ),
    );
    yield* postRelayJson(
      config,
      `/api/v1/hub/mac/complete/${encodeURIComponent(task.id)}`,
      outcome,
    ).pipe(Effect.ignore);
    processed += 1;
  }
  return processed;
});

interface VpsSyncRuntimeState {
  readonly config: ZhaoxiRelayConfig;
  readonly connected: boolean;
  readonly deviceRole: IntelVpsDeviceRole | null;
  readonly lastSyncAt: string | null;
  readonly lastError: string | null;
  readonly lastIntelPushedCount: number;
  readonly lastIntelPulledCount: number;
  readonly lastLibraryPulledCount: number;
  readonly lastNotesPulledCount: number;
}

export class ZhaoxiRelayService extends Context.Service<
  ZhaoxiRelayService,
  {
    readonly getStatus: () => Effect.Effect<IntelVpsSyncStatusResult, LibraryRpcError>;
    readonly updateConfig: (
      input: IntelVpsSyncUpdateConfigInput,
    ) => Effect.Effect<IntelVpsSyncStatusResult, LibraryRpcError>;
    readonly testConnection: (
      input: IntelVpsSyncTestInput,
    ) => Effect.Effect<IntelVpsSyncTestResult, LibraryRpcError>;
    readonly syncNow: () => Effect.Effect<IntelVpsSyncRunResult, LibraryRpcError>;
  }
>()("t3/intel/ZhaoxiRelayWorker/ZhaoxiRelayService") {}

function toStatusResult(state: VpsSyncRuntimeState): IntelVpsSyncStatusResult {
  return {
    config: toConfigSummary(state.config),
    connected: state.connected,
    deviceRole: state.deviceRole,
    lastSyncAt: state.lastSyncAt,
    lastError: state.lastError,
    lastIntelPushedCount: state.lastIntelPushedCount,
    lastIntelPulledCount: state.lastIntelPulledCount,
    lastLibraryPulledCount: state.lastLibraryPulledCount,
    lastNotesPulledCount: state.lastNotesPulledCount,
  };
}

export const makeZhaoxiRelayService = Effect.fn("ZhaoxiRelayService.make")(function* (options?: {
  readonly configPath?: string | undefined;
  readonly enableBackgroundPolling?: boolean | undefined;
}) {
  const httpClient = yield* HttpClient.HttpClient;
  const intel = yield* IntelService.IntelService;
  const library = yield* LibraryService.LibraryService;
  const aiRunner = yield* ReadingAiRunner.ReadingAiRunner;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;

  const provideRuntime = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(
      Effect.provideService(HttpClient.HttpClient, httpClient),
      Effect.provideService(IntelService.IntelService, intel),
      Effect.provideService(LibraryService.LibraryService, library),
      Effect.provideService(ReadingAiRunner.ReadingAiRunner, aiRunner),
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(Path.Path, path),
    );

  const initialOpt = yield* loadZhaoxiRelayConfig(options?.configPath);
  const initialConfig = Option.getOrElse(initialOpt, defaultEmptyConfig);

  const stateRef = yield* Ref.make<VpsSyncRuntimeState>({
    config: initialConfig,
    connected: false,
    deviceRole: null,
    lastSyncAt: null,
    lastError: null,
    lastIntelPushedCount: 0,
    lastIntelPulledCount: 0,
    lastLibraryPulledCount: 0,
    lastNotesPulledCount: 0,
  });

  const syncStateRef = yield* Ref.make<ZhaoxiRelaySyncState>({
    intelFingerprint: null,
    libraryFingerprint: null,
  });

  const getStatus: ZhaoxiRelayService["Service"]["getStatus"] = Effect.fn(
    "ZhaoxiRelayService.getStatus",
  )(function* () {
    const state = yield* Ref.get(stateRef);
    return toStatusResult(state);
  });

  const updateConfig: ZhaoxiRelayService["Service"]["updateConfig"] = Effect.fn(
    "ZhaoxiRelayService.updateConfig",
  )(function* (input: IntelVpsSyncUpdateConfigInput) {
    const prev = (yield* Ref.get(stateRef)).config;

    let nextVpsUrl = prev.vpsUrl;
    if (input.vpsUrl !== undefined) {
      const trimmed = input.vpsUrl.trim();
      if (trimmed === "") {
        nextVpsUrl = "";
      } else {
        const normalized = normalizeVpsUrl(trimmed);
        if (!normalized) {
          return yield* new LibraryValidationError({
            field: "vpsUrl",
            reason: "VPS URL 必须是合法的 http:// 或 https:// 地址，且不能包含内嵌账号密码。",
          });
        }
        nextVpsUrl = normalized;
      }
    }

    let nextWkbMcpUrl = prev.wkbMcpUrl ?? "";
    if (input.wkbMcpUrl !== undefined) {
      const trimmed = input.wkbMcpUrl.trim();
      if (trimmed === "") {
        nextWkbMcpUrl = "";
      } else {
        const normalized = normalizeVpsUrl(trimmed);
        if (!normalized) {
          return yield* new LibraryValidationError({
            field: "wkbMcpUrl",
            reason: "远程 wkb MCP 地址必须是合法的 http:// 或 https:// 地址。",
          });
        }
        nextWkbMcpUrl = normalized;
      }
    }

    let nextToken = prev.deviceToken;
    if (input.clearDeviceToken === true) {
      nextToken = "";
    } else if (input.deviceToken !== undefined && input.deviceToken.trim().length > 0) {
      nextToken = input.deviceToken.trim();
    }

    const nextWorkerId =
      input.workerId !== undefined
        ? input.workerId.trim().slice(0, 120) || DEFAULT_WORKER_ID
        : prev.workerId;

    const nextConfig: ZhaoxiRelayConfig = {
      enabled: input.enabled !== undefined ? input.enabled : prev.enabled !== false,
      vpsUrl: nextVpsUrl,
      deviceToken: nextToken,
      workerId: nextWorkerId,
      pollIntervalMs: input.pollIntervalMs ?? prev.pollIntervalMs,
      syncMode: input.syncMode ?? prev.syncMode ?? DEFAULT_SYNC_MODE,
      syncIntel: input.syncIntel !== undefined ? input.syncIntel : prev.syncIntel !== false,
      syncLibrary: input.syncLibrary !== undefined ? input.syncLibrary : prev.syncLibrary !== false,
      wkbMcpUrl: nextWkbMcpUrl,
    };

    yield* persistZhaoxiRelayConfig(nextConfig, options?.configPath);
    yield* Ref.set(syncStateRef, { intelFingerprint: null, libraryFingerprint: null });
    const updated = yield* Ref.updateAndGet(stateRef, (cur) => ({
      ...cur,
      config: nextConfig,
      connected:
        nextConfig.enabled !== false && Boolean(nextConfig.vpsUrl && nextConfig.deviceToken)
          ? cur.connected
          : false,
      lastError: null,
    }));
    return toStatusResult(updated);
  }, provideRuntime);

  const testConnection: ZhaoxiRelayService["Service"]["testConnection"] = Effect.fn(
    "ZhaoxiRelayService.testConnection",
  )(function* (input: IntelVpsSyncTestInput) {
    const saved = (yield* Ref.get(stateRef)).config;
    const rawUrl = input.vpsUrl !== undefined && input.vpsUrl.trim() ? input.vpsUrl : saved.vpsUrl;
    const vpsUrl = normalizeVpsUrl(rawUrl);
    if (!vpsUrl) {
      return {
        ok: false,
        reachable: false,
        authenticated: false,
        deviceRole: null,
        remoteIntelRevision: null,
        remoteIntelItemCount: 0,
        remoteSourceCount: 0,
        message: "请先填写合法的 VPS 地址（例如 https://your-vps.example.com:8443）。",
      };
    }
    const deviceToken =
      input.deviceToken !== undefined && input.deviceToken.trim()
        ? input.deviceToken.trim()
        : saved.deviceToken;

    const healthRes = yield* getRelayJson({ vpsUrl, deviceToken }, "/api/v1/health").pipe(
      Effect.result,
    );
    if (healthRes._tag === "Failure") {
      return {
        ok: false,
        reachable: false,
        authenticated: false,
        deviceRole: null,
        remoteIntelRevision: null,
        remoteIntelItemCount: 0,
        remoteSourceCount: 0,
        message: `无法连接 VPS：${healthRes.failure.reason.slice(0, 200)}`,
      };
    }
    if (healthRes.success.status >= 500) {
      return {
        ok: false,
        reachable: true,
        authenticated: false,
        deviceRole: null,
        remoteIntelRevision: null,
        remoteIntelItemCount: 0,
        remoteSourceCount: 0,
        message: `VPS 服务响应异常（HTTP ${healthRes.success.status}）。`,
      };
    }

    if (!deviceToken) {
      return {
        ok: false,
        reachable: true,
        authenticated: false,
        deviceRole: null,
        remoteIntelRevision: null,
        remoteIntelItemCount: 0,
        remoteSourceCount: 0,
        message: "VPS 地址可访问，但尚未配置设备令牌（Device Token）。",
      };
    }

    let deviceRole: IntelVpsDeviceRole | null = null;
    const meResOpt = yield* getRelayJson({ vpsUrl, deviceToken }, "/api/v1/devices/me").pipe(
      Effect.option,
    );
    if (Option.isSome(meResOpt) && meResOpt.value.status >= 200 && meResOpt.value.status < 300) {
      const meJsonOpt = yield* meResOpt.value.json.pipe(Effect.option);
      if (Option.isSome(meJsonOpt) && meJsonOpt.value && typeof meJsonOpt.value === "object") {
        const roleVal = (meJsonOpt.value as Record<string, unknown>).role;
        if (roleVal === "desktop" || roleVal === "mobile") {
          deviceRole = roleVal;
        }
      }
    }

    let intelResOpt = yield* getRelayJson({ vpsUrl, deviceToken }, "/api/v1/hub/intel").pipe(
      Effect.option,
    );
    let usedOverview = false;
    if (Option.isNone(intelResOpt) || intelResOpt.value.status === 404) {
      intelResOpt = yield* getRelayJson({ vpsUrl, deviceToken }, "/api/v1/hub/overview").pipe(
        Effect.option,
      );
      usedOverview = true;
    }

    if (Option.isNone(intelResOpt)) {
      return {
        ok: false,
        reachable: true,
        authenticated: false,
        deviceRole,
        remoteIntelRevision: null,
        remoteIntelItemCount: 0,
        remoteSourceCount: 0,
        message: "VPS 健康检查通过，但读取 Hub 同步接口失败。",
      };
    }

    if (intelResOpt.value.status === 401 || intelResOpt.value.status === 403) {
      return {
        ok: false,
        reachable: true,
        authenticated: false,
        deviceRole,
        remoteIntelRevision: null,
        remoteIntelItemCount: 0,
        remoteSourceCount: 0,
        message: `设备令牌未通过认证（HTTP ${intelResOpt.value.status}），请检查令牌是否正确且已批准配对。`,
      };
    }

    let remoteIntelRevision: number | null = null;
    let remoteIntelItemCount = 0;
    if (intelResOpt.value.status >= 200 && intelResOpt.value.status < 300) {
      const rawOpt = yield* intelResOpt.value.json.pipe(Effect.option);
      if (Option.isSome(rawOpt) && rawOpt.value && typeof rawOpt.value === "object") {
        const root = rawOpt.value as Record<string, unknown>;
        const snap = (usedOverview ? root.intel : root) as Record<string, unknown> | undefined;
        if (snap && typeof snap === "object") {
          if (typeof snap.profile_revision === "number") {
            remoteIntelRevision = Math.max(0, Math.floor(snap.profile_revision));
          }
          if (Array.isArray(snap.items)) {
            remoteIntelItemCount = snap.items.length;
          }
        }
      }
    }

    let remoteSourceCount = 0;
    const srcResOpt = yield* getRelayJson({ vpsUrl, deviceToken }, "/api/v1/sources").pipe(
      Effect.option,
    );
    if (Option.isSome(srcResOpt) && srcResOpt.value.status >= 200 && srcResOpt.value.status < 300) {
      const srcJsonOpt = yield* srcResOpt.value.json.pipe(Effect.option);
      if (Option.isSome(srcJsonOpt) && Array.isArray(srcJsonOpt.value)) {
        remoteSourceCount = srcJsonOpt.value.length;
      }
    }

    return {
      ok: true,
      reachable: true,
      authenticated: true,
      deviceRole,
      remoteIntelRevision,
      remoteIntelItemCount,
      remoteSourceCount,
      message: `已成功联通 VPS（角色：${deviceRole ?? "desktop"}，远端资讯 ${remoteIntelItemCount} 条，书库 ${remoteSourceCount} 本）。`,
    };
  }, provideRuntime);

  const syncNow: ZhaoxiRelayService["Service"]["syncNow"] = Effect.fn("ZhaoxiRelayService.syncNow")(
    function* () {
      const current = yield* Ref.get(stateRef);
      const cfg = current.config;
      if (!cfg.vpsUrl || !cfg.deviceToken) {
        return yield* new LibraryValidationError({
          field: "vpsConfig",
          reason: "尚未配置 VPS 地址或设备令牌，请先在「联通 VPS」面板完成配置。",
        });
      }

      const warnings: string[] = [];
      const mode = cfg.syncMode ?? DEFAULT_SYNC_MODE;
      const allowPush = mode === "push_and_pull" || mode === "push_only";
      const allowPull = mode === "push_and_pull" || mode === "pull_only";
      const wantIntel = cfg.syncIntel !== false;
      const wantLibrary = cfg.syncLibrary !== false;

      let deviceRole: IntelVpsDeviceRole | null = current.deviceRole;
      const meResOpt = yield* getRelayJson(cfg, "/api/v1/devices/me").pipe(Effect.option);
      if (Option.isSome(meResOpt) && meResOpt.value.status >= 200 && meResOpt.value.status < 300) {
        const meJsonOpt = yield* meResOpt.value.json.pipe(Effect.option);
        if (Option.isSome(meJsonOpt) && meJsonOpt.value && typeof meJsonOpt.value === "object") {
          const roleVal = (meJsonOpt.value as Record<string, unknown>).role;
          if (roleVal === "desktop" || roleVal === "mobile") {
            deviceRole = roleVal;
          }
        }
      }

      let intelPushed = 0;
      let intelPulled = 0;
      let libraryPulled = 0;
      let notesPulled = 0;
      let anySucceeded = false;

      if (allowPush && wantIntel) {
        const pushed = yield* syncIntelSnapshotToVps(cfg);
        if (pushed.ok) {
          intelPushed = pushed.pushedCount;
          anySucceeded = true;
          yield* Ref.update(syncStateRef, (s) => ({ ...s, intelFingerprint: pushed.fingerprint }));
        } else {
          warnings.push(`推送资讯到 VPS 失败（HTTP ${pushed.status || "network"}）`);
        }
      }

      if (allowPull && wantIntel) {
        const pulled = yield* pullIntelSnapshotFromVps(cfg);
        if (pulled.ok) {
          intelPulled = pulled.pulledCount;
          anySucceeded = true;
        } else {
          warnings.push(`从 VPS 拉取资讯失败（HTTP ${pulled.status || "network"}）`);
        }
      }

      if (allowPush && wantLibrary) {
        const nextLibFp = yield* syncLibrarySnapshotToVps(cfg, null);
        if (nextLibFp !== null) {
          yield* Ref.update(syncStateRef, (s) => ({ ...s, libraryFingerprint: nextLibFp }));
        }
      }

      if (allowPull && wantLibrary) {
        const pulledLib = yield* pullRemoteLibraryAndNotes(cfg);
        if (pulledLib.ok) {
          libraryPulled = pulledLib.libraryPulled;
          notesPulled = pulledLib.notesPulled;
          anySucceeded = true;
        } else {
          warnings.push(`从 VPS 拉取书库与笔记失败（HTTP ${pulledLib.status || "network"}）`);
        }
      }

      if (allowPush) {
        yield* runRelayCycle(cfg, {
          syncIntel: false,
          syncLibrary: false,
          pullRemote: false,
          syncStateRef,
        }).pipe(Effect.ignore);
      }

      const nowIso = DateTime.formatIso(yield* DateTime.now);
      const ok = anySucceeded && warnings.length === 0;
      const updated = yield* Ref.updateAndGet(stateRef, (cur) => ({
        ...cur,
        connected: anySucceeded,
        deviceRole,
        lastSyncAt: nowIso,
        lastError: warnings.length > 0 ? warnings.join("；").slice(0, 500) : null,
        lastIntelPushedCount: intelPushed,
        lastIntelPulledCount: intelPulled,
        lastLibraryPulledCount: libraryPulled,
        lastNotesPulledCount: notesPulled,
      }));

      return {
        ok,
        intelPushed,
        intelPulled,
        libraryPulled,
        notesPulled,
        warnings,
        status: toStatusResult(updated),
      };
    },
    provideRuntime,
  );

  if (options?.enableBackgroundPolling !== false) {
    let cycleIndex = 0;
    const pollTick = Effect.gen(function* () {
      const cur = yield* Ref.get(stateRef);
      const cfg = cur.config;
      if (cfg.enabled === false || !cfg.vpsUrl || !cfg.deviceToken) {
        return;
      }
      cycleIndex += 1;
      // Pull remote intel/books on first cycle and every 10th cycle (~2.5 min) while pushing on change every cycle.
      const shouldPull = cycleIndex === 1 || cycleIndex % 10 === 0;
      yield* runRelayCycle(cfg, {
        syncIntel: cycleIndex === 1,
        syncLibrary: cycleIndex === 1,
        pullRemote: shouldPull,
        syncStateRef,
      }).pipe(
        Effect.tap(() =>
          DateTime.now.pipe(
            Effect.flatMap((now) =>
              Ref.update(stateRef, (s) => ({
                ...s,
                connected: true,
                lastSyncAt: DateTime.formatIso(now),
              })),
            ),
          ),
        ),
        Effect.catch((cause) =>
          Ref.update(stateRef, (s) => ({
            ...s,
            lastError: String(cause).slice(0, 500),
          })),
        ),
      );
    });

    yield* Effect.forkScoped(
      provideRuntime(pollTick).pipe(
        Effect.ignore,
        Effect.repeat(Schedule.spaced(Duration.millis(DEFAULT_POLL_INTERVAL_MS))),
      ),
    );
  }

  return ZhaoxiRelayService.of({
    getStatus,
    updateConfig,
    testConnection,
    syncNow,
  });
});

export const serviceLayer: Layer.Layer<
  ZhaoxiRelayService,
  never,
  | IntelService.IntelService
  | LibraryService.LibraryService
  | ReadingAiRunner.ReadingAiRunner
  | FileSystem.FileSystem
  | Path.Path
> = Layer.effect(ZhaoxiRelayService, makeZhaoxiRelayService()).pipe(
  Layer.provide(FetchHttpClient.layer),
);
