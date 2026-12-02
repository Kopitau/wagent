import * as Config from "effect/Config";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Redacted from "effect/Redacted";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";

import * as IntelService from "./IntelService.ts";
import * as LibraryService from "../library/LibraryService.ts";
import * as ReadingAiRunner from "../library/ReadingAiRunner.ts";

export interface ZhaoxiRelayConfig {
  readonly vpsUrl: string;
  readonly deviceToken: string;
  readonly workerId: string;
  readonly pollIntervalMs: number;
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
  vpsUrl: Schema.String,
  deviceToken: Schema.String,
  workerId: Schema.optional(Schema.String),
  pollIntervalMs: Schema.optional(Schema.Number),
});

const decodeRelayFileJson = Schema.decodeUnknownEffect(
  Schema.fromJsonString(RelayFileConfigSchema),
);
const decodeTaskList = Schema.decodeUnknownEffect(RelayTaskListSchema);

const DEFAULT_POLL_INTERVAL_MS = 6_000;

function normalizeVpsUrl(raw: string): string | null {
  const trimmed = raw.trim().replace(/\/+$/u, "");
  if (!trimmed) return null;
  if (!/^https?:\/\//iu.test(trimmed)) return null;
  return trimmed;
}

const postRelayJson = Effect.fn("ZhaoxiRelayWorker.postJson")(function* (
  config: ZhaoxiRelayConfig,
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
  return yield* client
    .execute(req)
    .pipe(Effect.mapError((cause) => new ZhaoxiRelayError({ reason: String(cause) })));
});

const loadZhaoxiRelayConfig = Effect.fn("ZhaoxiRelayWorker.loadConfig")(function* () {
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
        vpsUrl,
        deviceToken,
        workerId: Option.getOrElse(envWorkerIdOpt, () => "mac-t3code"),
        pollIntervalMs: DEFAULT_POLL_INTERVAL_MS,
      });
    }
  }

  const homeOpt = yield* Config.option(Config.String("HOME")).pipe(
    Effect.orElseSucceed(() => Option.none<string>()),
  );
  if (Option.isNone(homeOpt)) {
    return Option.none<ZhaoxiRelayConfig>();
  }

  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const configPath = path.join(homeOpt.value, ".t3", "zhaoxi-relay.json");
  const rawOpt = yield* fs.readFileString(configPath).pipe(Effect.option);
  if (Option.isNone(rawOpt)) {
    return Option.none<ZhaoxiRelayConfig>();
  }

  const parsed = yield* decodeRelayFileJson(rawOpt.value).pipe(Effect.option);
  if (Option.isNone(parsed)) {
    return Option.none<ZhaoxiRelayConfig>();
  }

  const vpsUrl = normalizeVpsUrl(parsed.value.vpsUrl);
  const deviceToken = parsed.value.deviceToken.trim();
  if (!vpsUrl || !deviceToken) {
    return Option.none<ZhaoxiRelayConfig>();
  }

  return Option.some<ZhaoxiRelayConfig>({
    vpsUrl,
    deviceToken,
    workerId: parsed.value.workerId?.trim() || "mac-t3code",
    pollIntervalMs: Math.max(
      2_000,
      Math.min(60_000, parsed.value.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS),
    ),
  });
});

const syncIntelSnapshotToVps = Effect.fn("ZhaoxiRelayWorker.syncIntelSnapshot")(function* (
  config: ZhaoxiRelayConfig,
) {
  const intel = yield* IntelService.IntelService;
  const bootstrap = yield* intel.getBootstrap({});
  const payload = {
    profile_revision: bootstrap.profile.revision,
    profile: {
      focusTopics: bootstrap.profile.currentFocus,
      categoryRules: bootstrap.profile.categoryRules,
      digestFormat: bootstrap.profile.digestFormat,
    },
    portals: bootstrap.portals,
    brief: bootstrap.latestBrief,
    items: bootstrap.items.slice(0, 80),
    director_messages: bootstrap.directorMessages.slice(-20),
  };

  yield* postRelayJson(config, "/api/v1/hub/mac/sync-intel", payload).pipe(Effect.ignore);
});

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
      "你是运行在用户 Mac 端 T3 Code AgentHarness 上的个人研究与资讯助手。",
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
          summary: `已由 Mac 端接收请求「${task.title}」，当前未检测到可用的 T3 AI 模型，已记录供在 Mac 端继续处理。`,
          bullets: [task.prompt || task.title],
          nextSteps: ["打开 Mac 端 T3 Code 检查 Provider 登录状态后重试"],
          modelId: "mac-local-fallback",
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
      summary: "已送达 Mac 端并生成未发送草稿记录（绝不自动提交执行）。",
    };
  }

  return {
    acknowledged: true,
    note: `Mac 端已记录任务类型 ${task.kind}`,
  };
});

export const runRelayCycle = Effect.fn("ZhaoxiRelayWorker.runCycle")(function* (
  config: ZhaoxiRelayConfig,
  options?: { readonly syncIntel?: boolean | undefined },
) {
  const intel = yield* IntelService.IntelService;
  const bootstrap = yield* intel.getBootstrap({}).pipe(Effect.option);

  yield* postRelayJson(config, "/api/v1/hub/mac/heartbeat", {
    name: "Mac · T3 AgentHarness",
    capabilities: {
      intel: true,
      director: true,
      remote_ask: true,
      send_to_t3: true,
      ingest_url: true,
    },
    meta: {
      workerId: config.workerId,
      profileRevision: Option.isSome(bootstrap) ? bootstrap.value.profile.revision : 1,
    },
  }).pipe(Effect.ignore);

  if (options?.syncIntel === true) {
    yield* syncIntelSnapshotToVps(config);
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

export const layer: Layer.Layer<
  never,
  never,
  | IntelService.IntelService
  | LibraryService.LibraryService
  | ReadingAiRunner.ReadingAiRunner
  | FileSystem.FileSystem
  | Path.Path
> = Layer.effectDiscard(
  Effect.gen(function* () {
    const configOpt = yield* loadZhaoxiRelayConfig();
    if (Option.isNone(configOpt)) {
      return;
    }
    const config = configOpt.value;
    yield* Effect.logInfo("ZhaoxiRelayWorker connected to VPS relay queue", {
      vpsUrl: config.vpsUrl,
      workerId: config.workerId,
      pollIntervalMs: config.pollIntervalMs,
    });

    yield* runRelayCycle(config, { syncIntel: true }).pipe(Effect.ignore);

    yield* Effect.forkScoped(
      runRelayCycle(config).pipe(
        Effect.ignore,
        Effect.repeat(Schedule.spaced(Duration.millis(config.pollIntervalMs))),
      ),
    );
  }),
).pipe(Layer.provide(FetchHttpClient.layer));
