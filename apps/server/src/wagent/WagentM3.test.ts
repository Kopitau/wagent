// @effect-diagnostics nodeBuiltinImport:off -- Integration tests for M3 WagentRoutineService (IANA TZ, DST, sleep/wake coalescing, real WebhookRoute HTTP, secret lifecycle) and Skills (propose_skill Direct API + MCP + Owner CAS approval).
import * as NodeCrypto from "node:crypto";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeCryptoLayer from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  EnvironmentHttpApi,
  EnvironmentId,
  EventId,
  ProjectId,
  ProviderInstanceId,
  ProviderThreadId,
  RunId,
  ThreadId,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2Run,
  type OrchestrationV2StoredEvent,
  type OrchestrationV2ThreadProjection,
  type Project,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import {
  DEFAULT_BOT_ID,
  atomicWriteJson,
  routineSecretKey,
  sha256HexUtf8,
  type DirectApiFetchFn,
  type TelegramPort,
} from "@t3tools/wagent-bridge";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { HttpBody, HttpClient, HttpRouter } from "effect/http";
import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as GitWorkflowService from "../git/GitWorkflowService.ts";
import * as LibraryService from "../library/LibraryService.ts";
import * as McpHttpServer from "../mcp/McpHttpServer.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import * as McpSessionRegistry from "../mcp/McpSessionRegistry.ts";
import * as McpToolAccessTestkit from "../mcp/McpToolAccess.testkit.ts";
import { WagentBotThreadBindings } from "../mcp/wagentBotPolicy.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as RelayDeliveryProof from "../scheduledTasks/RelayDeliveryProof.ts";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import * as WebhookRoute from "../scheduledTasks/webhookRoute.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as WkbBridgeService from "../wkb/WkbBridgeService.ts";
import * as Workflows from "../workflows/Workflows.ts";
import * as WagentRoutineService from "./WagentRoutineService.ts";
import * as WagentService from "./WagentService.ts";

class WebhookTestApi extends HttpApi.make("environment").add(EnvironmentHttpApi.groups.webhooks) {}

function makeOpenAiToolResponse(content: string | null, toolCalls?: ReadonlyArray<unknown>) {
  return new Response(
    JSON.stringify({
      choices: [
        {
          finish_reason: toolCalls && toolCalls.length > 0 ? "tool_calls" : "stop",
          message: {
            role: "assistant",
            content,
            ...(toolCalls ? { tool_calls: toolCalls } : {}),
          },
        },
      ],
    }),
    { status: 200, headers: { "content-type": "application/json" } },
  );
}

function hmacSha256Hex(secret: string, body: string): string {
  return `sha256=${NodeCrypto.createHmac("sha256", secret).update(body, "utf8").digest("hex")}`;
}

it.effect(
  "computes IANA timezone schedules across DST spring-forward/fall-back and coalesces sleep/wake intervals",
  () =>
    Effect.sync(() => {
      // 1. Asia/Shanghai (+08:00): from 2026-06-01T00:30:00Z (08:30 CST) -> 09:00 CST = 01:00Z
      const shanghaiNext = WagentRoutineService.computeNextFixedTimeInTimezone(
        "09:00",
        undefined,
        "Asia/Shanghai",
        Date.parse("2026-06-01T00:30:00.000Z"),
      );
      expect(shanghaiNext).toBe(Date.parse("2026-06-01T01:00:00.000Z"));

      // 2. Pacific/Chatham (+12:45 standard time in June): 09:00 CHAST = previous day 20:15Z
      const chathamNext = WagentRoutineService.computeNextFixedTimeInTimezone(
        "09:00",
        undefined,
        "Pacific/Chatham",
        Date.parse("2026-06-01T20:00:00.000Z"),
      );
      expect(chathamNext).toBe(Date.parse("2026-06-01T20:15:00.000Z"));

      // 3. America/New_York DST spring-forward gap (2026-03-08 02:30 does not exist; jumps 02:00 EST -> 03:00 EDT = 07:00Z)
      const springGap = WagentRoutineService.computeNextFixedTimeInTimezone(
        "02:30",
        undefined,
        "America/New_York",
        Date.parse("2026-03-08T06:00:00.000Z"),
      );
      expect(springGap).toBe(Date.parse("2026-03-08T07:00:00.000Z"));

      // 4. America/New_York DST fall-back overlap (2026-11-01 01:30 occurs at 05:30Z EDT and 06:30Z EST)
      const fallFirst = WagentRoutineService.computeNextFixedTimeInTimezone(
        "01:30",
        undefined,
        "America/New_York",
        Date.parse("2026-11-01T05:00:00.000Z"),
      );
      expect(fallFirst).toBe(Date.parse("2026-11-01T05:30:00.000Z"));
      const fallSecond = WagentRoutineService.computeNextFixedTimeInTimezone(
        "01:30",
        undefined,
        "America/New_York",
        Date.parse("2026-11-01T05:30:00.000Z"),
      );
      expect(fallSecond).toBe(Date.parse("2026-11-01T06:30:00.000Z"));

      // 5. Sleep/wake coalescing for interval: 5h sleep over 1h interval -> 1 run, 4 coalesced, next > now
      const intervalDue = Date.parse("2026-06-01T10:00:00.000Z");
      const intervalNow = Date.parse("2026-06-01T14:20:00.000Z");
      const intervalEval = WagentRoutineService.evaluateRoutineDueWindow({
        schedule: { type: "interval", everyMs: 3_600_000 },
        timeZone: "UTC",
        missedPolicy: "coalesce_latest",
        dueMs: intervalDue,
        nowMs: intervalNow,
      });
      expect(intervalEval.shouldRun).toBe(true);
      expect(intervalEval.coalescedCount).toBe(4);
      expect(intervalEval.nextRunAtMs).toBe(Date.parse("2026-06-01T15:00:00.000Z"));

      // 6. Sleep/wake for fixed_time past 10m grace: "skip" skips, "coalesce_latest" runs ONCE
      const fixedDue = Date.parse("2026-06-01T01:00:00.000Z"); // 09:00 Asia/Shanghai
      const fixedNowLate = Date.parse("2026-06-03T04:00:00.000Z"); // 3 days later (3 missed slots)
      const skipEval = WagentRoutineService.evaluateRoutineDueWindow({
        schedule: { type: "fixed_time", timeOfDay: "09:00" },
        timeZone: "Asia/Shanghai",
        missedPolicy: "skip",
        dueMs: fixedDue,
        nowMs: fixedNowLate,
      });
      expect(skipEval.shouldRun).toBe(false);
      expect(skipEval.skippedMissed).toBe(true);
      expect(skipEval.coalescedCount).toBe(3);
      expect(skipEval.nextRunAtMs).toBe(Date.parse("2026-06-04T01:00:00.000Z"));

      const coalesceEval = WagentRoutineService.evaluateRoutineDueWindow({
        schedule: { type: "fixed_time", timeOfDay: "09:00" },
        timeZone: "Asia/Shanghai",
        missedPolicy: "coalesce_latest",
        dueMs: fixedDue,
        nowMs: fixedNowLate,
      });
      expect(coalesceEval.shouldRun).toBe(true);
      expect(coalesceEval.skippedMissed).toBe(false);
      expect(coalesceEval.coalescedCount).toBe(2);
      expect(coalesceEval.nextRunAtMs).toBe(Date.parse("2026-06-04T01:00:00.000Z"));

      // 7. fixed_time within 10m grace runs normally even with "skip" policy.
      const graceEval = WagentRoutineService.evaluateRoutineDueWindow({
        schedule: { type: "fixed_time", timeOfDay: "09:00" },
        timeZone: "Asia/Shanghai",
        missedPolicy: "skip",
        dueMs: fixedDue,
        nowMs: fixedDue + 5 * 60_000,
      });
      expect(graceEval.shouldRun).toBe(true);
      expect(graceEval.skippedMissed).toBe(false);
    }),
);

it.effect(
  "runs WagentRoutineService end-to-end: sleep coalescing, subrun isolation, t3_provider rejection, Owner IM delivery, and Bot-deletion secret cleanup",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-wagent-m3-routine-" });
        const homeDir = path.join(tempDir, "home");
        yield* fs.makeDirectory(homeDir, { recursive: true });
        const envId = EnvironmentId.make("env-m3-routine");

        const capturedPrompts: Array<{ readonly system: string; readonly user: string }> = [];
        const sentTelegramMessages: Array<{ readonly chatId: number; readonly text: string }> = [];

        const mockDirectApiFetch: DirectApiFetchFn = async (_url, init) => {
          const parsed = JSON.parse(String(init?.body ?? "{}")) as {
            messages?: ReadonlyArray<{ role: string; content: string }>;
          };
          const system = parsed.messages?.find((m) => m.role === "system")?.content ?? "";
          const user = parsed.messages?.find((m) => m.role === "user")?.content ?? "";
          capturedPrompts.push({ system, user });
          return makeOpenAiToolResponse(`Routine done: ${user.slice(0, 40)}`);
        };

        const mockTelegramPort: TelegramPort = {
          getMe: async () => ({ id: 1, username: "m3_bot" }),
          getUpdates: async (_offset, _timeoutSec, signal) =>
            await new Promise((resolve) => {
              if (signal?.aborted) {
                resolve([]);
                return;
              }
              signal?.addEventListener("abort", () => resolve([]), { once: true });
            }),
          sendMessage: async (chatId, text) => {
            sentTelegramMessages.push({ chatId, text });
            return { message_id: sentTelegramMessages.length };
          },
          editMessageText: async () => undefined,
          deleteMessage: async () => undefined,
          sendChatAction: async () => undefined,
          answerCallbackQuery: async () => undefined,
          sendDocument: async () => undefined,
          downloadFile: async () => "",
        };

        const baseConfigLayer = ServerConfig.layerTest(tempDir, tempDir);
        const secretStoreLayer = ServerSecretStore.layer.pipe(Layer.provide(baseConfigLayer));
        const wkbLayer = WkbBridgeService.layer.pipe(Layer.provide(baseConfigLayer));
        const envLayer = Layer.mock(ServerEnvironment.ServerEnvironment)({
          getEnvironmentId: Effect.succeed(envId),
        });
        const libraryLayer = LibraryService.layer.pipe(
          Layer.provide(baseConfigLayer),
          Layer.provide(wkbLayer),
          Layer.provide(envLayer),
        );
        const settingsLayer = ServerSettings.layerTest({
          wagentT3ProviderEnabled: true,
        });
        const wagentLayer = WagentService.makeLayer({
          directApiFetch: mockDirectApiFetch,
          telegramFactory: () => mockTelegramPort,
          t3ProviderEnabled: true,
        }).pipe(
          Layer.provide(baseConfigLayer),
          Layer.provide(secretStoreLayer),
          Layer.provide(libraryLayer),
          Layer.provide(wkbLayer),
          Layer.provide(envLayer),
          Layer.provide(settingsLayer),
          Layer.provide(Layer.succeed(HostProcess.HomeDirectory, homeDir)),
          Layer.provide(Layer.succeed(HostProcess.WorkingDirectory, tempDir)),
        );
        const routineLayer = WagentRoutineService.makeLayer({
          schedulerEnabled: false,
          resolvePublicOrigin: Effect.succeedSome(
            "https://relay.example.com/v1/hooks/0123456789abcdef",
          ),
        }).pipe(
          Layer.provide(baseConfigLayer),
          Layer.provide(secretStoreLayer),
          Layer.provide(wagentLayer),
          Layer.provide(NodeCryptoLayer.layer),
        );

        // Set TestClock to 2026 BEFORE building layers (avoids 56 years of intermediate ticks on LibraryService's 60s scheduler).
        yield* TestClock.setTime(Date.parse("2026-06-01T10:00:00.000Z"));
        const built = yield* Layer.build(
          Layer.mergeAll(baseConfigLayer, secretStoreLayer, wagentLayer, routineLayer),
        );
        const wagent = built.mapUnsafe.get(
          WagentService.WagentService.key,
        ) as WagentService.WagentService["Service"];
        const routines = built.mapUnsafe.get(
          WagentRoutineService.WagentRoutineService.key,
        ) as WagentRoutineService.WagentRoutineService["Service"];
        const secrets = built.mapUnsafe.get(
          ServerSecretStore.ServerSecretStore.key,
        ) as ServerSecretStore.ServerSecretStore["Service"];

        // Configure default bot with direct_api + private MEMORY.md, plus an enabled TG channel + ownerIdentity.
        yield* wagent.updateConfig({
          deepseekApiKey: "sk-test-m3-routine",
          model: { provider: "deepseek", id: "deepseek-chat", thinking: "off" },
        });
        yield* wagent.botsMutate({
          action: "updateBotMemory",
          botId: DEFAULT_BOT_ID,
          content: "PRIVATE_MEMORY_NEVER_IN_SUBRUN",
          expectedHash: sha256HexUtf8(""),
        });
        const listBots0 = yield* wagent.botsQuery({ action: "listBots" });
        let botRev = listBots0.action === "listBots" ? listBots0.revision : 0;
        const upDef = yield* wagent.botsMutate({
          action: "upsertBot",
          expectedRevision: botRev,
          bot: {
            id: DEFAULT_BOT_ID,
            name: "Default Direct",
            toolPreset: "full",
            brain: { kind: "direct_api", connectionId: "deepseek", modelId: "deepseek-chat" },
          },
        });
        if (upDef.action === "upsertBot") botRev = upDef.revision;

        // Create a t3_provider bot and verify attaching a routine is strictly rejected!
        const upT3 = yield* wagent.botsMutate({
          action: "upsertBot",
          expectedRevision: botRev,
          bot: {
            id: "t3-bot",
            name: "T3 Bot",
            toolPreset: "full",
            brain: {
              kind: "t3_provider",
              modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
              runtimeMode: "full-access",
            },
          },
        });
        if (upT3.action === "upsertBot") botRev = upT3.revision;

        const t3RoutineErr = yield* routines
          .upsertRoutine({
            expectedRevision: 0,
            routine: {
              id: "bad-t3-routine",
              botId: "t3-bot",
              name: "Should Fail",
              prompt: "ping",
              schedule: { type: "interval", everyMs: 60_000 },
            },
          })
          .pipe(Effect.flip);
        expect(t3RoutineErr._tag).toBe("WagentValidationError");
        expect(t3RoutineErr.message).toMatch(/direct_api/iu);

        // Configure Telegram channel + Owner identity with UI-configured dmChatId for proactive delivery.
        const chList0 = yield* wagent.botsQuery({ action: "listChannels" });
        let chRev = chList0.action === "listChannels" ? chList0.revision : 0;
        const upCh = yield* wagent.botsMutate({
          action: "upsertChannel",
          expectedRevision: chRev,
          channel: {
            id: "tg-owner",
            kind: "telegram",
            label: "Owner TG",
            enabled: true,
            defaultBotId: DEFAULT_BOT_ID,
            allowedUserIds: ["777"],
            approverUserIds: ["777"],
            botToken: "123456:TEST_TOKEN",
          },
        });
        if (upCh.action === "upsertChannel") chRev = upCh.revision;
        yield* wagent.botsMutate({
          action: "setOwnerIdentities",
          expectedRevision: chRev,
          ownerIdentities: [
            { channelId: "tg-owner", kind: "telegram", userId: "777", dmChatId: "777" },
          ],
        });

        // Clock is at 2026-06-01T10:00:00Z; create an hourly interval routine + a one-time routine.
        const createdInterval = yield* routines.upsertRoutine({
          expectedRevision: 0,
          routine: {
            id: "hourly-digest",
            botId: DEFAULT_BOT_ID,
            name: "Hourly Digest",
            prompt: "Summarize latest updates",
            enabled: true,
            timezone: "Asia/Shanghai",
            schedule: { type: "interval", everyMs: 3_600_000 },
            delivery: "owner_im",
            deliveryChannelId: "tg-owner",
          },
        });
        expect(createdInterval.routine.nextRunAt).toBe("2026-06-01T11:00:00.000Z");

        yield* routines.upsertRoutine({
          expectedRevision: createdInterval.revision,
          routine: {
            id: "one-shot",
            botId: DEFAULT_BOT_ID,
            name: "One Shot",
            prompt: "Run exactly once",
            enabled: true,
            schedule: { type: "once", runAt: "2026-06-01T12:00:00.000Z" },
          },
        });

        // Simulate 5-hour laptop sleep (10:00 -> 15:10): 5 missed hourly slots + 1 one-shot slot!
        yield* TestClock.setTime(Date.parse("2026-06-01T15:10:00.000Z"));
        yield* routines.runSchedulerTick;
        yield* routines.awaitIdle;

        const afterSleep = yield* routines.listRoutines({ botId: DEFAULT_BOT_ID });
        const hourlyAfter = afterSleep.routines.find((r) => r.id === "hourly-digest")!;
        const onceAfter = afterSleep.routines.find((r) => r.id === "one-shot")!;
        expect(hourlyAfter.lastRunStatus).toBe("completed");
        // 5 missed slots (11,12,13,14,15) coalesced into 1 run (4 coalesced), next strictly future (16:00Z)!
        expect(hourlyAfter.coalescedCount).toBe(4);
        expect(hourlyAfter.nextRunAt).toBe("2026-06-01T16:00:00.000Z");
        expect(onceAfter.lastRunStatus).toBe("completed");
        expect(onceAfter.enabled).toBe(false);
        expect(onceAfter.nextRunAt).toBeNull();

        // Exactly 2 DirectApi invocations total (1 coalesced hourly + 1 one-shot), NEVER 5+1!
        expect(capturedPrompts.length).toBe(2);
        // Subruns MUST NOT leak private Owner MEMORY.md!
        for (const call of capturedPrompts) {
          expect(call.system).not.toContain("PRIVATE_MEMORY_NEVER_IN_SUBRUN");
        }
        // Proactive Owner IM delivery succeeded for hourly-digest only!
        expect(sentTelegramMessages.length).toBe(1);
        expect(sentTelegramMessages[0]?.chatId).toBe(777);
        expect(sentTelegramMessages[0]?.text).toContain("[Hourly Digest]");

        // Create a disposable bot + webhook routine, then delete the bot -> routine & secrets MUST be purged!
        const upTemp = yield* wagent.botsMutate({
          action: "upsertBot",
          expectedRevision: botRev,
          bot: {
            id: "temp-routine-bot",
            name: "Temp Bot",
            toolPreset: "research",
            brain: { kind: "direct_api", connectionId: "deepseek", modelId: "deepseek-chat" },
          },
        });
        if (upTemp.action === "upsertBot") botRev = upTemp.revision;

        const createdWh = yield* routines.upsertRoutine({
          expectedRevision: afterSleep.revision,
          routine: {
            id: "temp-hook",
            botId: "temp-routine-bot",
            name: "Temp Hook",
            prompt: "Handle {{body.msg}}",
            schedule: {
              type: "webhook",
              signature: {
                header: "x-sig",
                prefix: "sha256=",
                encoding: "hex",
                secret: "top-secret-hmac",
              },
            },
          },
        });
        expect(createdWh.webhookUrl).toContain(
          "https://relay.example.com/v1/hooks/0123456789abcdef/wbr-temp-hook/",
        );
        expect(
          Option.isSome(yield* secrets.get(routineSecretKey("temp-hook", "webhook-token"))),
        ).toBe(true);
        expect(
          Option.isSome(yield* secrets.get(routineSecretKey("temp-hook", "webhook-secret"))),
        ).toBe(true);

        yield* wagent.botsMutate({
          action: "deleteBot",
          expectedRevision: botRev,
          botId: "temp-routine-bot",
        });

        const afterBotDelete = yield* routines.listRoutines({});
        expect(afterBotDelete.routines.some((r) => r.id === "temp-hook")).toBe(false);
        expect(
          Option.isNone(yield* secrets.get(routineSecretKey("temp-hook", "webhook-token"))),
        ).toBe(true);
        expect(
          Option.isNone(yield* secrets.get(routineSecretKey("temp-hook", "webhook-secret"))),
        ).toBe(true);
      }),
    ).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCryptoLayer.layer))),
);

it.effect(
  "routes wbr- webhooks through real WebhookRoute.layer with HMAC verification, filters, replay dedupe, coalescing, token rotation, and ManagedPolicy",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-wagent-m3-webhook-" });
        const homeDir = path.join(tempDir, "home");
        yield* fs.makeDirectory(homeDir, { recursive: true });
        const envId = EnvironmentId.make("env-m3-webhook");

        const receivedUserPrompts: Array<string> = [];
        const mockDirectApiFetch: DirectApiFetchFn = async (_url, init) => {
          const parsed = JSON.parse(String(init?.body ?? "{}")) as {
            messages?: ReadonlyArray<{ role: string; content: string }>;
          };
          const user = parsed.messages?.find((m) => m.role === "user")?.content ?? "";
          receivedUserPrompts.push(user);
          return makeOpenAiToolResponse("Webhook processed cleanly.");
        };

        const baseConfigLayer = ServerConfig.layerTest(tempDir, tempDir);
        const secretStoreLayer = ServerSecretStore.layer.pipe(Layer.provide(baseConfigLayer));
        const wkbLayer = WkbBridgeService.layer.pipe(Layer.provide(baseConfigLayer));
        const envLayer = Layer.mock(ServerEnvironment.ServerEnvironment)({
          getEnvironmentId: Effect.succeed(envId),
        });
        const libraryLayer = LibraryService.layer.pipe(
          Layer.provide(baseConfigLayer),
          Layer.provide(wkbLayer),
          Layer.provide(envLayer),
        );
        const settingsLayer = ServerSettings.layerTest({});
        const wagentLayer = WagentService.makeLayer({
          directApiFetch: mockDirectApiFetch,
        }).pipe(
          Layer.provide(baseConfigLayer),
          Layer.provide(secretStoreLayer),
          Layer.provide(libraryLayer),
          Layer.provide(wkbLayer),
          Layer.provide(envLayer),
          Layer.provide(settingsLayer),
          Layer.provide(Layer.succeed(HostProcess.HomeDirectory, homeDir)),
          Layer.provide(Layer.succeed(HostProcess.WorkingDirectory, tempDir)),
        );
        const routineLayer = WagentRoutineService.makeLayer({
          schedulerEnabled: false,
        }).pipe(
          Layer.provide(baseConfigLayer),
          Layer.provide(secretStoreLayer),
          Layer.provide(wagentLayer),
          Layer.provide(NodeCryptoLayer.layer),
        );

        let denyWebhooksByPolicy = false;
        const mockPolicyLayer = Layer.succeed(ManagedPolicy.ManagedPolicy, {
          path: "test-policy",
          get document() {
            return denyWebhooksByPolicy
              ? ({ organization: "TestOrg", limits: { webhookTasks: false } } as never)
              : undefined;
          },
        } as unknown as ManagedPolicy.ManagedPolicy["Service"]);

        const sharedLayer = Layer.mergeAll(
          baseConfigLayer,
          secretStoreLayer,
          wagentLayer,
          routineLayer,
        );
        const webhookHttpLayer = HttpApiBuilder.layer(WebhookTestApi, {
          openapiPath: undefined,
        }).pipe(
          Layer.provide(
            WebhookRoute.layer.pipe(
              Layer.provide(
                Layer.mergeAll(
                  Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
                  Layer.mock(Workflows.Workflows)({}),
                  Layer.mock(RelayDeliveryProof.RelayDeliveryProof)({
                    verify: () => Effect.succeedNone,
                  }),
                  mockPolicyLayer,
                ),
              ),
            ),
          ),
        );
        const serverLayer = HttpRouter.serve(webhookHttpLayer, {
          disableListenLog: true,
          disableLogger: true,
        }).pipe(Layer.provideMerge(sharedLayer), Layer.provideMerge(NodeHttpServer.layerTest));

        yield* TestClock.setTime(Date.parse("2026-06-01T12:00:00.000Z"));
        const built = yield* Layer.build(serverLayer);
        const wagent = built.mapUnsafe.get(
          WagentService.WagentService.key,
        ) as WagentService.WagentService["Service"];
        const routines = built.mapUnsafe.get(
          WagentRoutineService.WagentRoutineService.key,
        ) as WagentRoutineService.WagentRoutineService["Service"];
        const client = built.mapUnsafe.get(HttpClient.HttpClient.key) as HttpClient.HttpClient;

        yield* wagent.updateConfig({
          deepseekApiKey: "sk-test-m3-wh",
          model: { provider: "deepseek", id: "deepseek-chat", thinking: "off" },
        });
        const listBots0 = yield* wagent.botsQuery({ action: "listBots" });
        const botRev = listBots0.action === "listBots" ? listBots0.revision : 0;
        yield* wagent.botsMutate({
          action: "upsertBot",
          expectedRevision: botRev,
          bot: {
            id: DEFAULT_BOT_ID,
            name: "Webhook Bot",
            brain: { kind: "direct_api", connectionId: "deepseek", modelId: "deepseek-chat" },
          },
        });

        const hmacSecret = "super-secret-signing-key";
        const created = yield* routines.upsertRoutine({
          expectedRevision: 0,
          routine: {
            id: "gh-push",
            botId: DEFAULT_BOT_ID,
            name: "GitHub Push",
            prompt: "Review push to {{body.repo}}: {{body.commit}}",
            enabled: true,
            schedule: {
              type: "webhook",
              signature: {
                header: "x-hub-signature-256",
                prefix: "sha256=",
                encoding: "hex",
                secret: hmacSecret,
              },
              filters: [{ path: "headers.x-event", op: "equals", value: "push" }],
              dedupe: {
                replayKey: "{{headers.x-delivery}}",
                coalesceKey: "{{body.repo}}",
                coalesceWindowSeconds: 60,
              },
            },
          },
        });
        expect(created.webhookPath).toMatch(/^\/api\/hooks\/wbr-gh-push\/[A-Za-z0-9_-]+$/u);
        const webhookPath = created.webhookPath!;

        // List query MUST mask the token and never reveal secrets!
        const listed = yield* routines.listRoutines({ botId: DEFAULT_BOT_ID });
        expect(listed.routines[0]?.webhookPathMasked).toBe("/api/hooks/wbr-gh-push/[withheld]");
        expect(listed.routines[0]?.hasWebhookSecret).toBe(true);

        const postHook = (pathWithToken: string, body: string, headers: Record<string, string>) =>
          client.post(pathWithToken, {
            headers: { "content-type": "application/json", ...headers },
            body: HttpBody.uint8Array(new TextEncoder().encode(body), "application/json"),
          });

        // 1. Bad token -> 404
        const badTokenRes = yield* postHook("/api/hooks/wbr-gh-push/wrong-token", "{}", {});
        expect(badTokenRes.status).toBe(404);

        // 2. Bad HMAC signature -> 401
        const badSigRes = yield* postHook(
          webhookPath,
          JSON.stringify({ repo: "a", commit: "c1" }),
          {
            "x-event": "push",
            "x-delivery": "d-bad",
            "x-hub-signature-256": "sha256=deadbeef",
          },
        );
        expect(badSigRes.status).toBe(401);

        // 3. Non-matching filter -> 202 filtered
        const bodyFiltered = JSON.stringify({ repo: "a", commit: "c0" });
        const filteredRes = yield* postHook(webhookPath, bodyFiltered, {
          "x-event": "issue",
          "x-delivery": "d-filtered",
          "x-hub-signature-256": hmacSha256Hex(hmacSecret, bodyFiltered),
        });
        expect(filteredRes.status).toBe(202);
        expect(filteredRes.headers["x-t3-hook-outcome"]).toBe("filtered");

        // 4. Two valid requests with same coalesceKey -> coalesced_pending + coalesced!
        const body1 = JSON.stringify({ repo: "org/repo", commit: "sha-111" });
        const ok1 = yield* postHook(webhookPath, body1, {
          "x-event": "push",
          "x-delivery": "d-1",
          "x-hub-signature-256": hmacSha256Hex(hmacSecret, body1),
        });
        expect(ok1.status).toBe(202);
        expect(ok1.headers["x-t3-hook-outcome"]).toBe("coalesced_pending");

        // Duplicate replayKey d-1 -> suppressed as duplicate!
        const dup1 = yield* postHook(webhookPath, body1, {
          "x-event": "push",
          "x-delivery": "d-1",
          "x-hub-signature-256": hmacSha256Hex(hmacSecret, body1),
        });
        expect(dup1.status).toBe(202);
        expect(dup1.headers["x-t3-hook-outcome"]).toBe("duplicate");

        // Second commit on same repo within 60s window -> coalesced with latest payload!
        const body2 = JSON.stringify({ repo: "org/repo", commit: "sha-222" });
        const ok2 = yield* postHook(webhookPath, body2, {
          "x-event": "push",
          "x-delivery": "d-2",
          "x-hub-signature-256": hmacSha256Hex(hmacSecret, body2),
        });
        expect(ok2.status).toBe(202);
        expect(ok2.headers["x-t3-hook-outcome"]).toBe("coalesced");

        // Advance clock past 60s coalesce window -> single coalesced subrun fires with sha-222 framed in <webhook-data-*>!
        yield* TestClock.setTime(Date.parse("2026-06-01T12:01:05.000Z"));
        yield* routines.runSchedulerTick;
        yield* routines.awaitIdle;
        expect(receivedUserPrompts.length).toBe(1);
        expect(receivedUserPrompts[0]).toContain("sha-222");
        expect(receivedUserPrompts[0]).not.toContain("sha-111");
        expect(receivedUserPrompts[0]).toMatch(/<webhook-data-[0-9a-f]+>/u);

        // 5. Rotate webhook token -> old URL returns 404, new URL works!
        const rotated = yield* routines.rotateRoutineWebhookToken({
          expectedRevision: created.revision,
          routineId: "gh-push",
        });
        const oldAfterRotate = yield* postHook(webhookPath, body2, {
          "x-event": "push",
          "x-delivery": "d-3",
          "x-hub-signature-256": hmacSha256Hex(hmacSecret, body2),
        });
        expect(oldAfterRotate.status).toBe(404);
        const newAfterRotate = yield* postHook(rotated.webhookPath, body2, {
          "x-event": "push",
          "x-delivery": "d-3",
          "x-hub-signature-256": hmacSha256Hex(hmacSecret, body2),
        });
        expect(newAfterRotate.status).toBe(202);

        // 6. ManagedPolicy blocking webhookTasks -> HTTP 403!
        denyWebhooksByPolicy = true;
        const blockedRes = yield* postHook(rotated.webhookPath, body2, {
          "x-event": "push",
          "x-delivery": "d-4",
          "x-hub-signature-256": hmacSha256Hex(hmacSecret, body2),
        });
        expect(blockedRes.status).toBe(403);
      }),
    ).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCryptoLayer.layer))),
);

it.effect(
  "enforces propose_skill across Direct API and MCP (visibility/subagent fences, tainted badge, Owner CAS approval, and prompt activation)",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-wagent-m3-skills-srv-" });
        const homeDir = path.join(tempDir, "home");
        yield* fs.makeDirectory(homeDir, { recursive: true });
        const envId = EnvironmentId.make("env-m3-skills");

        let directApiStep = 0;
        const systemPromptsSeen: Array<string> = [];
        const mockDirectApiFetch: DirectApiFetchFn = async (_url, init) => {
          directApiStep += 1;
          const parsed = JSON.parse(String(init?.body ?? "{}")) as {
            messages?: ReadonlyArray<{ role: string; content: string }>;
          };
          const system = parsed.messages?.find((m) => m.role === "system")?.content ?? "";
          systemPromptsSeen.push(system);

          // Turn 1: call library_search (taints run!), then call propose_skill, then reply!
          if (directApiStep === 1) {
            return makeOpenAiToolResponse(null, [
              {
                id: "call_lib_1",
                type: "function",
                function: {
                  name: "library_search",
                  arguments: JSON.stringify({ query: "transformers", limit: 3 }),
                },
              },
            ]);
          }
          if (directApiStep === 2) {
            return makeOpenAiToolResponse(null, [
              {
                id: "call_skill_1",
                type: "function",
                function: {
                  name: "propose_skill",
                  arguments: JSON.stringify({
                    skillId: "arxiv-checklist",
                    name: "arXiv Checklist",
                    description: "Evaluate paper contributions systematically",
                    content: "CHECKLIST_ACTIVE_SENTINEL",
                    rationale: "Helpful for literature triage",
                  }),
                },
              },
            ]);
          }
          return makeOpenAiToolResponse(`Direct turn complete (${directApiStep})`);
        };

        const baseConfigLayer = ServerConfig.layerTest(tempDir, tempDir);
        const secretStoreLayer = ServerSecretStore.layer.pipe(Layer.provide(baseConfigLayer));
        const wkbLayer = WkbBridgeService.layer.pipe(Layer.provide(baseConfigLayer));
        const envLayer = Layer.mock(ServerEnvironment.ServerEnvironment)({
          getEnvironmentId: Effect.succeed(envId),
        });
        const libraryLayer = LibraryService.layer.pipe(
          Layer.provide(baseConfigLayer),
          Layer.provide(wkbLayer),
          Layer.provide(envLayer),
        );
        const settingsLayer = ServerSettings.layerTest({});
        const wagentLayer = WagentService.makeLayer({
          directApiFetch: mockDirectApiFetch,
        }).pipe(
          Layer.provide(baseConfigLayer),
          Layer.provide(secretStoreLayer),
          Layer.provide(libraryLayer),
          Layer.provide(wkbLayer),
          Layer.provide(envLayer),
          Layer.provide(settingsLayer),
          Layer.provide(Layer.succeed(HostProcess.HomeDirectory, homeDir)),
          Layer.provide(Layer.succeed(HostProcess.WorkingDirectory, tempDir)),
        );

        const built = yield* Layer.build(Layer.mergeAll(baseConfigLayer, wagentLayer));
        const wagent = built.mapUnsafe.get(
          WagentService.WagentService.key,
        ) as WagentService.WagentService["Service"];

        yield* wagent.updateConfig({
          deepseekApiKey: "sk-test-m3-skills",
          model: { provider: "deepseek", id: "deepseek-chat", thinking: "off" },
        });
        const listBots0 = yield* wagent.botsQuery({ action: "listBots" });
        const botRev = listBots0.action === "listBots" ? listBots0.revision : 0;
        yield* wagent.botsMutate({
          action: "upsertBot",
          expectedRevision: botRev,
          bot: {
            id: DEFAULT_BOT_ID,
            name: "Skill Bot",
            brain: { kind: "direct_api", connectionId: "deepseek", modelId: "deepseek-chat" },
          },
        });

        // 1. Direct API Owner main turn calls library_search + propose_skill -> creates tainted pending proposal!
        const turn1 = yield* wagent.send(
          { prompt: "Search papers and propose a checklist skill", botId: DEFAULT_BOT_ID },
          { source: "ui", awaitCompletion: true },
        );
        expect(turn1.run.status).toBe("completed");

        // Readonly client (redactImIdentifiers: true) MUST be denied listSkills.
        const readonlyErr = yield* wagent
          .botsQuery({ action: "listSkills", botId: DEFAULT_BOT_ID }, { redactImIdentifiers: true })
          .pipe(Effect.flip);
        expect(readonlyErr._tag).toBe("WagentValidationError");

        const skillsBefore = yield* wagent.botsQuery({
          action: "listSkills",
          botId: DEFAULT_BOT_ID,
        });
        expect(skillsBefore.action).toBe("listSkills");
        if (skillsBefore.action !== "listSkills") return;
        expect(skillsBefore.skills.length).toBe(0);
        expect(skillsBefore.proposals.length).toBe(1);
        const proposal = skillsBefore.proposals[0]!;
        expect(proposal.skillId).toBe("arxiv-checklist");
        expect(proposal.status).toBe("pending");
        expect(proposal.proposedFromTaintedRun).toBe(true);

        // 2. Turn 2 BEFORE Owner approval: draft skill MUST NOT be injected!
        yield* wagent.send(
          { prompt: "Second turn before approval", botId: DEFAULT_BOT_ID },
          { source: "ui", awaitCompletion: true },
        );
        expect(systemPromptsSeen[systemPromptsSeen.length - 1]).not.toContain(
          "CHECKLIST_ACTIVE_SENTINEL",
        );

        // 3. Owner approves with matching expectedHash -> Turn 3 receives <wagent_bot_skills>!
        const approved = yield* wagent.botsMutate({
          action: "reviewSkillProposal",
          botId: DEFAULT_BOT_ID,
          proposalId: proposal.id,
          decision: "approve",
          expectedHash: proposal.contentHash,
        });
        expect(approved.action).toBe("reviewSkillProposal");
        if (approved.action === "reviewSkillProposal") {
          expect(approved.proposal.status).toBe("approved");
          expect(approved.skill?.id).toBe("arxiv-checklist");
        }

        yield* wagent.send(
          { prompt: "Third turn after approval", botId: DEFAULT_BOT_ID },
          { source: "ui", awaitCompletion: true },
        );
        expect(systemPromptsSeen[systemPromptsSeen.length - 1]).toContain(
          "CHECKLIST_ACTIVE_SENTINEL",
        );

        // 4. Verify MCP bidirectional policy for wagent_bot_propose_skill:
        //    visible to Bot main thread, HIDDEN from regular coding thread AND Bot delegated subagent!
        const instanceId = ProviderInstanceId.make("codex");
        const botThreadId = ThreadId.make("thread:m3-bot-main");
        const botSubagentId = ThreadId.make("thread:m3-bot-sub");
        const codingThreadId = ThreadId.make("thread:m3-coding");

        const scopesByToken: Record<string, McpInvocationContext.McpThreadInvocationScope> = {
          "bot-main-tok": {
            environmentId: envId,
            requestNamespace: "bot-main-tok",
            wagentBotId: DEFAULT_BOT_ID,
            thread: {
              threadId: botThreadId,
              providerSessionId: "bot-main-tok",
              providerInstanceId: instanceId,
            },
            client: undefined,
            capabilities: new Set(["orchestration"]),
            issuedAt: 1,
          },
          "bot-sub-tok": {
            environmentId: envId,
            requestNamespace: "bot-sub-tok",
            wagentBotId: DEFAULT_BOT_ID,
            thread: {
              threadId: botSubagentId,
              providerSessionId: "bot-sub-tok",
              providerInstanceId: instanceId,
              subagent: true,
            },
            client: undefined,
            capabilities: new Set(["orchestration"]),
            issuedAt: 1,
          },
          "coding-tok": {
            environmentId: envId,
            requestNamespace: "coding-tok",
            thread: {
              threadId: codingThreadId,
              providerSessionId: "coding-tok",
              providerInstanceId: instanceId,
            },
            client: undefined,
            capabilities: new Set(["orchestration"]),
            issuedAt: 1,
          },
        };

        const mcpServerLayer = McpHttpServer.layerMcpTransport(
          Layer.mergeAll(
            McpHttpServer.layerWagentBotToolkit,
            McpHttpServer.layerWagentBotVisibility,
          ),
        ).pipe(
          Layer.provide(McpSessionRegistry.layer.pipe(Layer.provide(envLayer))),
          Layer.provide(Layer.succeed(WagentService.WagentService, wagent)),
          Layer.provide(
            Layer.succeed(WagentBotThreadBindings, {
              resolveThreadBinding: (tid) =>
                Effect.succeed(
                  tid === botThreadId || tid === botSubagentId
                    ? {
                        botId: DEFAULT_BOT_ID,
                        sessionKey: `bot:${DEFAULT_BOT_ID}:main`,
                        runId: "run-mcp-1",
                        trust: "owner" as const,
                        managedProjectId: `project:wagent-bot:${DEFAULT_BOT_ID}`,
                      }
                    : undefined,
                ),
            }),
          ),
          Layer.provide(ServerSettings.layerTest()),
          Layer.provide(
            Layer.mock(ThreadManagement.ThreadManagementService)({
              getThreadShell: (tid) => Effect.succeed(McpToolAccessTestkit.liveThreadShell(tid)),
            }),
          ),
          Layer.provide(
            Layer.succeed(McpHttpServer.McpClientAuthenticator, {
              authenticate: (req) => {
                const auth = req.headers.authorization ?? "";
                const token = auth.replace(/^Bearer\s+/iu, "").trim();
                const matched = scopesByToken[token];
                return Effect.succeed(matched ?? undefined);
              },
            }),
          ),
        );

        const mcpServed = HttpRouter.serve(mcpServerLayer, {
          disableListenLog: true,
          disableLogger: true,
        }).pipe(Layer.provideMerge(NodeHttpServer.layerTest));

        const mcpBuilt = yield* Layer.build(mcpServed);
        const mcpClient = mcpBuilt.mapUnsafe.get(
          HttpClient.HttpClient.key,
        ) as HttpClient.HttpClient;

        const callMcp = (
          token: string,
          payload: Readonly<Record<string, unknown>>,
          sessionId?: string,
        ) =>
          mcpClient.post("/mcp", {
            headers: {
              authorization: `Bearer ${token}`,
              "content-type": "application/json",
              accept: "application/json, text/event-stream",
              ...(sessionId ? { "mcp-session-id": sessionId } : {}),
            },
            body: HttpBody.uint8Array(
              new TextEncoder().encode(JSON.stringify(payload)),
              "application/json",
            ),
          });

        const listToolsFor = (token: string) =>
          Effect.gen(function* () {
            const initRes = yield* callMcp(token, {
              jsonrpc: "2.0",
              id: 1,
              method: "initialize",
              params: {
                protocolVersion: "2025-03-26",
                capabilities: {},
                clientInfo: { name: "test", version: "1.0" },
              },
            });
            const sid = initRes.headers["mcp-session-id"];
            const listRes = yield* callMcp(
              token,
              { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} },
              sid,
            );
            return { sid, body: yield* listRes.text };
          });

        const botMainTools = yield* listToolsFor("bot-main-tok");
        const botSubTools = yield* listToolsFor("bot-sub-tok");
        const codingTools = yield* listToolsFor("coding-tok");

        expect(botMainTools.body).toContain("wagent_bot_propose_skill");
        expect(botSubTools.body).not.toContain("wagent_bot_propose_skill");
        expect(codingTools.body).not.toContain("wagent_bot_propose_skill");

        // Direct invocation of wagent_bot_propose_skill by a delegated subagent MUST be refused!
        const subInvokeRes = yield* callMcp(
          "bot-sub-tok",
          {
            jsonrpc: "2.0",
            id: 3,
            method: "tools/call",
            params: {
              name: "wagent_bot_propose_skill",
              arguments: {
                skillId: "subagent-hack",
                name: "Hack",
                description: "Must be blocked",
                content: "Blocked",
              },
            },
          },
          botSubTools.sid,
        );
        const subInvokeText = yield* subInvokeRes.text;
        expect(subInvokeText).toMatch(/error|blocked|not found|denied/iu);
      }),
    ).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCryptoLayer.layer))),
);

it.effect(
  "enforces M3 audit hardening: ManagedPolicy across restart/manual run, webhook overlap & active+pending cap, 2048 replay-key backpressure, persistence rollback, and validation-before-secret-delete",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "wagent-m3-audit-" });
        const homeDir = path.join(tempDir, "home");
        yield* fs.makeDirectory(homeDir, { recursive: true });
        const envId = EnvironmentId.make("env-m3-audit");

        let activeSubruns = 0;
        let maxConcurrentSubruns = 0;
        let totalSubruns = 0;
        let gateNextSubrun = false;
        let releaseSubrunGate: (() => void) | null = null;
        let notifySubrunEntered: (() => void) | null = null;

        const mockDirectApiFetch: DirectApiFetchFn = async () => {
          activeSubruns += 1;
          totalSubruns += 1;
          if (activeSubruns > maxConcurrentSubruns) {
            maxConcurrentSubruns = activeSubruns;
          }
          try {
            if (gateNextSubrun) {
              gateNextSubrun = false;
              notifySubrunEntered?.();
              await new Promise<void>((resolve) => {
                releaseSubrunGate = resolve;
              });
            }
            return makeOpenAiToolResponse(`audit-ok-${totalSubruns}`);
          } finally {
            activeSubruns -= 1;
          }
        };

        const buildStack = (opts: {
          readonly denyWebhooks: boolean;
          readonly maxPendingWebhooks?: number;
        }) => {
          const baseConfigLayer = ServerConfig.layerTest(tempDir, tempDir);
          const secretStoreLayer = ServerSecretStore.layer.pipe(Layer.provide(baseConfigLayer));
          const wkbLayer = WkbBridgeService.layer.pipe(Layer.provide(baseConfigLayer));
          const envLayer = Layer.mock(ServerEnvironment.ServerEnvironment)({
            getEnvironmentId: Effect.succeed(envId),
          });
          const libraryLayer = LibraryService.layer.pipe(
            Layer.provide(baseConfigLayer),
            Layer.provide(wkbLayer),
            Layer.provide(envLayer),
          );
          const settingsLayer = ServerSettings.layerTest({});
          const wagentLayer = WagentService.makeLayer({
            directApiFetch: mockDirectApiFetch,
          }).pipe(
            Layer.provide(baseConfigLayer),
            Layer.provide(secretStoreLayer),
            Layer.provide(libraryLayer),
            Layer.provide(wkbLayer),
            Layer.provide(envLayer),
            Layer.provide(settingsLayer),
            Layer.provide(Layer.succeed(HostProcess.HomeDirectory, homeDir)),
            Layer.provide(Layer.succeed(HostProcess.WorkingDirectory, tempDir)),
          );
          const mockPolicyLayer = Layer.succeed(ManagedPolicy.ManagedPolicy, {
            path: "audit-policy",
            document: opts.denyWebhooks
              ? ({ organization: "AuditOrg", limits: { webhookTasks: false } } as never)
              : undefined,
          } as unknown as ManagedPolicy.ManagedPolicy["Service"]);

          const routineLayer = WagentRoutineService.makeLayer({
            schedulerEnabled: false,
            ...(opts.maxPendingWebhooks !== undefined
              ? { maxPendingWebhooks: opts.maxPendingWebhooks }
              : {}),
          }).pipe(
            Layer.provide(baseConfigLayer),
            Layer.provide(secretStoreLayer),
            Layer.provide(wagentLayer),
            Layer.provide(mockPolicyLayer),
            Layer.provide(NodeCryptoLayer.layer),
          );

          const sharedLayer = Layer.mergeAll(
            baseConfigLayer,
            secretStoreLayer,
            wagentLayer,
            routineLayer,
          );
          const webhookHttpLayer = HttpApiBuilder.layer(WebhookTestApi, {
            openapiPath: undefined,
          }).pipe(
            Layer.provide(
              WebhookRoute.layer.pipe(
                Layer.provide(
                  Layer.mergeAll(
                    Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
                    Layer.mock(Workflows.Workflows)({}),
                    Layer.mock(RelayDeliveryProof.RelayDeliveryProof)({
                      verify: () => Effect.succeedNone,
                    }),
                    mockPolicyLayer,
                  ),
                ),
              ),
            ),
          );
          return HttpRouter.serve(webhookHttpLayer, {
            disableListenLog: true,
            disableLogger: true,
          }).pipe(Layer.provideMerge(sharedLayer), Layer.provideMerge(NodeHttpServer.layerTest));
        };

        const startMs = Date.parse("2026-07-01T10:00:00.000Z");
        yield* TestClock.setTime(startMs);

        // Phase A: verify validation-before-secret-delete, persistence rollback, and pending persistence before restart.
        const secretValue = "audit-hmac-secret";
        const signBody = (raw: string) =>
          `sha256=${NodeCrypto.createHmac("sha256", secretValue).update(raw).digest("hex")}`;

        let hookPath = "";
        let hookToken = "";
        let resolvedStateDir = "";
        yield* Effect.scoped(
          Effect.gen(function* () {
            const built = yield* Layer.build(
              buildStack({ denyWebhooks: false, maxPendingWebhooks: 3 }),
            );
            const serverCfg = built.mapUnsafe.get(
              ServerConfig.ServerConfig.key,
            ) as ServerConfig.ServerConfig["Service"];
            resolvedStateDir = serverCfg.stateDir;
            const wagent = built.mapUnsafe.get(
              WagentService.WagentService.key,
            ) as WagentService.WagentService["Service"];
            const routines = built.mapUnsafe.get(
              WagentRoutineService.WagentRoutineService.key,
            ) as WagentRoutineService.WagentRoutineService["Service"];
            const secrets = built.mapUnsafe.get(
              ServerSecretStore.ServerSecretStore.key,
            ) as ServerSecretStore.ServerSecretStore["Service"];
            const client = built.mapUnsafe.get(HttpClient.HttpClient.key) as HttpClient.HttpClient;

            yield* wagent.updateConfig({
              deepseekApiKey: "sk-test-m3-audit",
              model: { provider: "deepseek", id: "deepseek-chat" },
            });

            // Create webhook routine with HMAC + replayKey + coalesceKey.
            const created = yield* routines.upsertRoutine({
              expectedRevision: 0,
              routine: {
                id: "audit-hook",
                botId: DEFAULT_BOT_ID,
                name: "Audit Webhook",
                prompt: "Handle {{body.id}}",
                enabled: true,
                timezone: "UTC",
                schedule: {
                  type: "webhook",
                  signature: {
                    header: "x-hub-sig",
                    encoding: "hex",
                    prefix: "sha256=",
                    secret: secretValue,
                  },
                  dedupe: {
                    replayKey: "{{body.id}}",
                    coalesceKey: "{{body.group}}",
                    coalesceWindowSeconds: 60,
                  },
                },
                delivery: "none",
              },
            });
            hookPath = created.webhookPath!;
            hookToken = hookPath.split("/").pop()!;

            // Finding 5: Updating webhook routine to invalid past `once` MUST fail WITHOUT deleting secrets!
            const badOnceExit = yield* Effect.exit(
              routines.upsertRoutine({
                expectedRevision: created.revision,
                routine: {
                  id: "audit-hook",
                  botId: DEFAULT_BOT_ID,
                  name: "Audit Webhook",
                  prompt: "Handle",
                  enabled: true,
                  timezone: "UTC",
                  schedule: {
                    type: "once",
                    runAt: "2020-01-01T00:00:00.000Z",
                  },
                  delivery: "none",
                },
              }),
            );
            expect(Exit.isFailure(badOnceExit)).toBe(true);
            const afterBadOnce = yield* routines.listRoutines({ botId: DEFAULT_BOT_ID });
            expect(afterBadOnce.revision).toBe(created.revision);
            expect(afterBadOnce.routines[0]?.schedule.type).toBe("webhook");
            expect(afterBadOnce.routines[0]?.hasWebhookSecret).toBe(true);
            expect(
              Option.isSome(yield* secrets.get(routineSecretKey("audit-hook", "webhook-token"))),
            ).toBe(true);
            expect(
              Option.isSome(yield* secrets.get(routineSecretKey("audit-hook", "webhook-secret"))),
            ).toBe(true);

            // Finding 4: Persistence failure MUST return HTTP 500, NOT accept, and roll back replayKey!
            const statePath = path.join(resolvedStateDir, "wagent", "routines-state.json");
            yield* fs.remove(statePath, { force: true });
            yield* fs.makeDirectory(statePath, { recursive: true });

            const failBody = JSON.stringify({ id: "persist-retry-1", group: "grp-a" });
            const failRes = yield* client.post(hookPath, {
              headers: { "content-type": "application/json", "x-hub-sig": signBody(failBody) },
              body: HttpBody.uint8Array(new TextEncoder().encode(failBody), "application/json"),
            });
            expect(failRes.status).toBe(500);
            expect(totalSubruns).toBe(0);

            // Remove blocking directory -> retrying the EXACT same replayKey MUST now succeed (not phantom duplicate!).
            yield* fs.remove(statePath, { recursive: true });
            const retryRes = yield* client.post(hookPath, {
              headers: { "content-type": "application/json", "x-hub-sig": signBody(failBody) },
              body: HttpBody.uint8Array(new TextEncoder().encode(failBody), "application/json"),
            });
            expect(retryRes.status).toBe(202);
            expect(yield* retryRes.json).toMatchObject({ deliveryId: expect.any(String) });

            // Verify Finding 1 setup: leave "persist-retry-1" (grp-a) persisted in pendingWebhooks for restart!
            const persistedState = JSON.parse(yield* fs.readFileString(statePath)) as {
              pendingWebhooks: ReadonlyArray<{ routineId: string }>;
            };
            expect(persistedState.pendingWebhooks).toHaveLength(1);
          }),
        );

        // Phase B: restart with ManagedPolicy webhookTasks=false so persisted pending items and manual runs are blocked.
        yield* TestClock.adjust("70 seconds");
        yield* Effect.scoped(
          Effect.gen(function* () {
            const built = yield* Layer.build(buildStack({ denyWebhooks: true }));
            const routines = built.mapUnsafe.get(
              WagentRoutineService.WagentRoutineService.key,
            ) as WagentRoutineService.WagentRoutineService["Service"];

            yield* routines.runSchedulerTick;
            yield* routines.awaitIdle;
            expect(totalSubruns).toBe(0);

            const listed = yield* routines.listRoutines({ botId: DEFAULT_BOT_ID });
            expect(listed.routines[0]?.lastRunStatus).toBe("failed");
            expect(listed.routines[0]?.lastError).toContain("ManagedPolicy");

            // Manual runRoutineNow on a webhook routine MUST also enforce ManagedPolicy!
            const manualExit = yield* Effect.exit(
              routines.runRoutineNow({ routineId: "audit-hook" }),
            );
            expect(Exit.isFailure(manualExit)).toBe(true);
            expect(totalSubruns).toBe(0);
          }),
        );

        // Phase C: verify webhook overlap serialization and active+pending capacity cap.
        yield* Effect.scoped(
          Effect.gen(function* () {
            const built = yield* Layer.build(
              buildStack({ denyWebhooks: false, maxPendingWebhooks: 3 }),
            );
            const routines = built.mapUnsafe.get(
              WagentRoutineService.WagentRoutineService.key,
            ) as WagentRoutineService.WagentRoutineService["Service"];
            const listed0 = yield* routines.listRoutines({ botId: DEFAULT_BOT_ID });

            // Create a non-coalesced webhook routine to test immediate overlap + active+pending cap=3.
            const immCreated = yield* routines.upsertRoutine({
              expectedRevision: listed0.revision,
              routine: {
                id: "imm-hook",
                botId: DEFAULT_BOT_ID,
                name: "Immediate Hook",
                prompt: "Run {{body.seq}}",
                enabled: true,
                timezone: "UTC",
                schedule: { type: "webhook" },
                delivery: "none",
              },
            });
            const immToken = immCreated.webhookPath!.split("/").pop()!;

            // Gate run #1 so it remains active while requests #2, #3, #4 arrive.
            let subrun1EnteredResolve!: () => void;
            const subrun1Entered = new Promise<void>((r) => {
              subrun1EnteredResolve = r;
            });
            gateNextSubrun = true;
            notifySubrunEntered = subrun1EnteredResolve;

            const fireImm = (seq: number) =>
              routines.triggerWebhook({
                hookId: "wbr-imm-hook",
                token: immToken,
                method: "POST",
                path: "/api/hooks/wbr-imm-hook",
                query: "",
                headers: { "content-type": "application/json" },
                body: new TextEncoder().encode(JSON.stringify({ seq })),
                bodyText: JSON.stringify({ seq }),
              });

            const r1 = yield* fireImm(1); // active=1, pending=0 (total=1)
            expect(r1).toMatchObject({ _tag: "accepted", outcome: "queued" });
            yield* Effect.promise(() => subrun1Entered);

            const r2 = yield* fireImm(2); // active=1, pending=1 (total=2)
            expect(r2).toMatchObject({ _tag: "accepted", outcome: "queued" });
            const r3 = yield* fireImm(3); // active=1, pending=2 (total=3 === maxPendingWebhooks)
            expect(r3).toMatchObject({ _tag: "accepted", outcome: "queued" });
            // 4th request exceeds active(1) + pending(2) === 3 -> MUST return queue_full!
            const r4 = yield* fireImm(4);
            expect(r4).toEqual({ _tag: "rate_limited", outcome: "queue_full" });

            // Even if scheduler ticks while run #1 is active, concurrency MUST remain 1!
            yield* routines.runSchedulerTick;
            expect(maxConcurrentSubruns).toBe(1);

            // Release run #1 -> drain run #2 -> drain run #3 sequentially, never exceeding concurrency 1!
            releaseSubrunGate?.();
            yield* routines.awaitIdle;
            yield* routines.runSchedulerTick;
            yield* routines.awaitIdle;
            yield* routines.runSchedulerTick;
            yield* routines.awaitIdle;
            expect(maxConcurrentSubruns).toBe(1);
            expect(totalSubruns).toBe(3);
          }),
        );

        // Phase D: verify 2,048 unexpired 7-day replay keys are preserved via backpressure instead of eviction.
        const routinesJsonPath = path.join(resolvedStateDir, "wagent", "routines.json");
        const parsedRoutines = JSON.parse(yield* fs.readFileString(routinesJsonPath)) as {
          readonly routines: ReadonlyArray<{
            readonly id: string;
            readonly webhookEpoch?: string;
          }>;
        };
        const auditHookEpoch = parsedRoutines.routines.find(
          (r) => r.id === "audit-hook",
        )?.webhookEpoch;
        expect(typeof auditHookEpoch).toBe("string");

        const statePath = path.join(resolvedStateDir, "wagent", "routines-state.json");
        const nowBeforeSeed = yield* Clock.currentTimeMillis;
        const sevenDaysMs = 7 * 24 * 60 * 60 * 1_000;
        const seededReplayKeys = Array.from({ length: 2_048 }, (_, idx) => ({
          routineId: "audit-hook",
          ...(auditHookEpoch !== undefined ? { webhookEpoch: auditHookEpoch } : {}),
          replayKey: sha256HexUtf8(`seed-evt-${idx}`),
          deliveryId: `wbrd_seed_${idx}`,
          expiresAtMs: nowBeforeSeed + sevenDaysMs,
        }));
        yield* fs.writeFileString(
          statePath,
          JSON.stringify({
            version: 1,
            recentRuns: [],
            replayKeys: seededReplayKeys,
            pendingWebhooks: [],
            updatedAt: DateTime.formatIso(DateTime.makeUnsafe(nowBeforeSeed)),
          }),
        );

        const makeReplayPayload = (id: string) => {
          const raw = JSON.stringify({ id, group: "grp-replay" });
          return {
            hookId: "wbr-audit-hook",
            token: hookToken,
            method: "POST",
            path: "/api/hooks/wbr-audit-hook",
            query: "",
            headers: {
              "content-type": "application/json",
              "x-hub-sig": signBody(raw),
            },
            body: new TextEncoder().encode(raw),
            bodyText: raw,
          };
        };

        yield* Effect.scoped(
          Effect.gen(function* () {
            const built = yield* Layer.build(buildStack({ denyWebhooks: false }));
            const routines = built.mapUnsafe.get(
              WagentRoutineService.WagentRoutineService.key,
            ) as WagentRoutineService.WagentRoutineService["Service"];

            // Existing key #0 MUST be recognized as duplicate even at 2,048 capacity.
            expect(yield* routines.triggerWebhook(makeReplayPayload("seed-evt-0"))).toMatchObject({
              _tag: "accepted",
              outcome: "duplicate",
            });
            // New key at full 2,048 capacity must apply backpressure (queue_full) instead of evicting the oldest unexpired key.
            expect(yield* routines.triggerWebhook(makeReplayPayload("brand-new-2049"))).toEqual({
              _tag: "rate_limited",
              outcome: "queue_full",
            });
            // Key #0 MUST STILL be recognized as duplicate (was NOT evicted!).
            expect(yield* routines.triggerWebhook(makeReplayPayload("seed-evt-0"))).toMatchObject({
              _tag: "accepted",
              outcome: "duplicate",
            });
          }),
        );

        // Advance TestClock outside scoped LibraryService so 7-day jump is instant, then verify expiry!
        yield* TestClock.adjust(`${sevenDaysMs + 60_000} millis`);
        yield* Effect.scoped(
          Effect.gen(function* () {
            const built = yield* Layer.build(buildStack({ denyWebhooks: false }));
            const routines = built.mapUnsafe.get(
              WagentRoutineService.WagentRoutineService.key,
            ) as WagentRoutineService.WagentRoutineService["Service"];

            expect(
              yield* routines.triggerWebhook(makeReplayPayload("brand-new-2049")),
            ).toMatchObject({
              _tag: "accepted",
              outcome: "coalesced_pending",
            });
          }),
        );
      }),
    ).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCryptoLayer.layer))),
);

it.effect(
  "enforces M3 Finding 6: MCP wagent_bot_propose_skill shares max 3 proposals per active T3 run across separate MCP calls",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "wagent-m3-mcp-quota-" });
        const homeDir = path.join(tempDir, "home");
        yield* fs.makeDirectory(homeDir, { recursive: true });

        const envId = EnvironmentId.make("env-m3-mcp-quota");
        const instanceId = ProviderInstanceId.make("codex");
        let activeThreadId = ThreadId.make("thread-m3-quota-1");
        const activeRunId = RunId.make("run-m3-quota-1");
        const fixedTime = DateTime.makeUnsafe("2026-07-01T12:00:00.000Z");

        const eventPubSub = yield* PubSub.unbounded<OrchestrationV2StoredEvent>();
        let streamSubscribedResolve!: () => void;
        const streamSubscribed = new Promise<void>((r) => {
          streamSubscribedResolve = r;
        });

        const projectsById = new Map<ProjectId, Project>();
        const mockProjectsLayer = Layer.mock(ProjectService.ProjectService)({
          getById: (pid) => Effect.succeed(Option.fromNullishOr(projectsById.get(pid))),
          create: (input) =>
            Effect.sync(() => {
              const project: Project = {
                id: input.projectId,
                title: input.title,
                workspaceRoot: input.workspaceRoot,
                repositoryIdentity: null,
                faviconPath: null,
                defaultModelSelection: null,
                defaultThreadEnvMode: null,
                scripts: [],
                trackedFolders: [],
                pinnedAt: null,
                archivedAt: null,
                createdAt: "2026-07-01T12:00:00.000Z",
                updatedAt: "2026-07-01T12:00:00.000Z",
                deletedAt: null,
              };
              projectsById.set(input.projectId, project);
              return project;
            }),
          update: (input) =>
            Effect.sync(() => {
              const prev = projectsById.get(input.projectId)!;
              const next: Project = {
                ...prev,
                archivedAt: input.archived ? "2026-07-01T12:00:01.000Z" : prev.archivedAt,
              };
              projectsById.set(input.projectId, next);
              return next;
            }),
        });
        const mockGitLayer = Layer.mock(GitWorkflowService.GitWorkflowService)({
          repositoryRoot: () => Effect.succeed(null),
        });
        let launchedProjectId = ProjectId.make("project:wagent-bot:default");
        let threadState: "running" | "idle" = "running";
        const makeProjectionThread = (
          tid: ThreadId,
          projectId: ProjectId,
        ): OrchestrationV2ThreadProjection["thread"] => ({
          id: tid,
          projectId,
          title: "Bot Main",
          providerInstanceId: instanceId,
          modelSelection: { instanceId, model: "gpt-5.4" },
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          activeProviderThreadId: ProviderThreadId.make("pt-quota-1"),
          lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: tid },
          forkedFrom: null,
          createdBy: "user",
          creationSource: "server",
          createdAt: fixedTime,
          updatedAt: fixedTime,
          archivedAt: null,
          settledOverride: null,
          settledAt: null,
          lastVisitedAt: null,
          deletedAt: null,
        });
        const mockLaunchLayer = Layer.mock(ThreadLaunchService.ThreadLaunchService)({
          launch: (input) =>
            Effect.sync(() => {
              launchedProjectId = input.projectId;
              activeThreadId = input.threadId ?? activeThreadId;
              const thread = makeProjectionThread(activeThreadId, launchedProjectId);
              const run: OrchestrationV2Run = {
                id: activeRunId,
                threadId: activeThreadId,
                ordinal: 1 as never,
                providerInstanceId: instanceId,
                modelSelection: input.modelSelection,
                providerThreadId: ProviderThreadId.make("pt-quota-1"),
                userMessageId: input.initialMessage!.messageId!,
                rootNodeId: null,
                activeAttemptId: null,
                status: "running",
                requestedAt: fixedTime,
                startedAt: fixedTime,
                completedAt: null,
                checkpointId: null,
                contextHandoffId: null,
              };
              return {
                threadId: activeThreadId,
                resumed: false,
                projection: {
                  thread,
                  runs: [run],
                  attempts: [],
                  nodes: [],
                  subagents: [],
                  providerSessions: [],
                  providerThreads: [],
                  providerTurns: [],
                  runtimeRequests: [],
                  messages: [],
                  plans: [],
                  turnItems: [],
                  checkpointScopes: [],
                  checkpoints: [],
                  contextHandoffs: [],
                  contextTransfers: [],
                  visibleTurnItems: [],
                  updatedAt: fixedTime,
                },
              };
            }),
        });
        const mockThreadsLayer = Layer.mock(ThreadManagement.ThreadManagementService)({
          listProjectThreads: () => Effect.succeed([]),
          getThreadShell: (tid) => Effect.succeed(McpToolAccessTestkit.liveThreadShell(tid)),
          getThreadBoundaryInfo: () =>
            Effect.succeed({
              projectId: launchedProjectId,
              deletedAt: null,
            }),
          stopDelegatedTasks: () => Effect.void,
          getThreadEventSequence: () => Effect.succeed(0),
          settleThread: () => Effect.succeed({ sequence: 0, storedEvents: [] }),
          interruptThread: () => Effect.succeed({ type: "no_active_run" as const }),
          getThreadRecords: () =>
            Effect.succeed({
              runs: [
                {
                  id: activeRunId,
                  threadId: activeThreadId,
                  ordinal: 1 as never,
                  providerInstanceId: instanceId,
                  modelSelection: { instanceId, model: "gpt-5.4" },
                  providerThreadId: ProviderThreadId.make("pt-quota-1"),
                  userMessageId: "msg-1" as never,
                  rootNodeId: null,
                  activeAttemptId: null,
                  status: threadState === "running" ? ("running" as const) : ("completed" as const),
                  requestedAt: fixedTime,
                  startedAt: fixedTime,
                  completedAt: threadState === "running" ? null : fixedTime,
                  checkpointId: null,
                  contextHandoffId: null,
                },
              ],
              turnItems: [],
              providerThreads: [],
            } as never),
          streamStoredEventsFrom: () =>
            Stream.unwrap(
              Effect.gen(function* () {
                const sub = yield* PubSub.subscribe(eventPubSub);
                streamSubscribedResolve();
                return Stream.fromSubscription(sub);
              }),
            ),
        });

        const baseConfigLayer = ServerConfig.layerTest(tempDir, tempDir);
        const secretStoreLayer = ServerSecretStore.layer.pipe(Layer.provide(baseConfigLayer));
        const wkbLayer = WkbBridgeService.layer.pipe(Layer.provide(baseConfigLayer));
        const envLayer = Layer.mock(ServerEnvironment.ServerEnvironment)({
          getEnvironmentId: Effect.succeed(envId),
        });
        const libraryLayer = LibraryService.layer.pipe(
          Layer.provide(baseConfigLayer),
          Layer.provide(wkbLayer),
          Layer.provide(envLayer),
        );
        const settingsLayer = ServerSettings.layerTest({ wagentT3ProviderEnabled: true });

        const wagentLayer = WagentService.makeLayer().pipe(
          Layer.provide(baseConfigLayer),
          Layer.provide(secretStoreLayer),
          Layer.provide(libraryLayer),
          Layer.provide(wkbLayer),
          Layer.provide(envLayer),
          Layer.provide(settingsLayer),
          Layer.provide(mockLaunchLayer),
          Layer.provide(mockThreadsLayer),
          Layer.provide(mockProjectsLayer),
          Layer.provide(mockGitLayer),
          Layer.provide(Layer.succeed(HostProcess.HomeDirectory, homeDir)),
          Layer.provide(Layer.succeed(HostProcess.WorkingDirectory, tempDir)),
        );

        const built = yield* Layer.build(wagentLayer);
        const wagent = built.mapUnsafe.get(
          WagentService.WagentService.key,
        ) as WagentService.WagentService["Service"];

        // Switch default bot to t3_provider (full) and start a live T3 run.
        const bots0 = yield* wagent.botsQuery({ action: "listBots" });
        if (bots0.action !== "listBots") return;
        yield* wagent.botsMutate({
          action: "upsertBot",
          expectedRevision: bots0.revision,
          bot: {
            id: DEFAULT_BOT_ID,
            name: "T3 Quota Bot",
            toolPreset: "full",
            brain: {
              kind: "t3_provider",
              modelSelection: { instanceId, model: "gpt-5.4" },
              runtimeMode: "full-access",
            },
          },
        });

        yield* wagent.send({ botId: DEFAULT_BOT_ID, prompt: "propose skills" });
        yield* Effect.promise(() => streamSubscribed);

        // Call wagent.executeBotToolFromMcp("propose_skill", ...) 4 separate times against the
        // SAME active T3 run -> first 3 succeed, 4th MUST be rejected with per-run limit!
        for (let i = 1; i <= 3; i++) {
          const ok = yield* wagent.executeBotToolFromMcp({
            wagentBotId: DEFAULT_BOT_ID,
            threadId: activeThreadId,
            isSubagent: false,
            toolName: "propose_skill",
            args: {
              skillId: `mcp-run-skill-${i}`,
              name: `MCP Skill ${i}`,
              description: "Test MCP per-run quota",
              content: `Instructions ${i}`,
            },
          });
          expect(JSON.parse(ok)).toMatchObject({
            status: "pending_owner_confirmation",
            skillId: `mcp-run-skill-${i}`,
          });
        }
        const fourthExit = yield* Effect.exit(
          wagent.executeBotToolFromMcp({
            wagentBotId: DEFAULT_BOT_ID,
            threadId: activeThreadId,
            isSubagent: false,
            toolName: "propose_skill",
            args: {
              skillId: "mcp-run-skill-4",
              name: "MCP Skill 4",
              description: "Must exceed 3-per-run quota",
              content: "Instructions 4",
            },
          }),
        );
        expect(Exit.isFailure(fourthExit)).toBe(true);

        // Finish the active T3 run cleanly so scope closes immediately.
        threadState = "idle";
        const completeEvent: OrchestrationV2DomainEvent = {
          id: EventId.make("ev-quota-done"),
          threadId: activeThreadId,
          occurredAt: fixedTime,
          type: "run.updated",
          payload: {
            id: activeRunId,
            threadId: activeThreadId,
            ordinal: 1 as never,
            providerInstanceId: instanceId,
            modelSelection: { instanceId, model: "gpt-5.4" },
            providerThreadId: ProviderThreadId.make("pt-quota-1"),
            userMessageId: "msg-1" as never,
            rootNodeId: null,
            activeAttemptId: null,
            status: "completed",
            requestedAt: fixedTime,
            startedAt: fixedTime,
            completedAt: fixedTime,
            checkpointId: null,
            contextHandoffId: null,
          },
        };
        yield* PubSub.publish(eventPubSub, {
          sequence: 1,
          commandId: null,
          event: completeEvent,
        });

        const skillsList = yield* wagent.botsQuery({
          action: "listSkills",
          botId: DEFAULT_BOT_ID,
        });
        if (skillsList.action !== "listSkills") return;
        expect(skillsList.proposals).toHaveLength(3);
      }),
    ).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCryptoLayer.layer))),
);

it.effect(
  "enforces M3 Round-2 hardening: interrupt-safe webhook commit/handoff, split two-file failure across restart, and cross-routine manual webhook capacity cap",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "wagent-m3-r2-" });
        const homeDir = path.join(tempDir, "home");
        yield* fs.makeDirectory(homeDir, { recursive: true });
        const envId = EnvironmentId.make("env-m3-r2");

        const executedPrompts: Array<string> = [];
        let gateSubrun = false;
        let subrunEnteredResolve: (() => void) | null = null;
        let releaseSubrunGate: (() => void) | null = null;

        const mockDirectApiFetch: DirectApiFetchFn = async (_url, init) => {
          const bodyText = typeof init?.body === "string" ? init.body : "";
          executedPrompts.push(bodyText);
          if (gateSubrun) {
            gateSubrun = false;
            subrunEnteredResolve?.();
            await new Promise<void>((resolve) => {
              releaseSubrunGate = resolve;
            });
          }
          return makeOpenAiToolResponse(`r2-ok-${executedPrompts.length}`);
        };

        let writeInterceptor:
          | ((
              filePath: string,
              payload: unknown,
              opts: {
                readonly queue: import("@t3tools/wagent-bridge").FileWriteQueue;
                readonly mode: number;
              },
            ) => Promise<void>)
          | null = null;

        const buildR2Layer = (opts?: { readonly maxPendingWebhooks?: number }) => {
          const baseConfigLayer = ServerConfig.layerTest(tempDir, tempDir);
          const secretStoreLayer = ServerSecretStore.layer.pipe(Layer.provide(baseConfigLayer));
          const wkbLayer = WkbBridgeService.layer.pipe(Layer.provide(baseConfigLayer));
          const envLayer = Layer.mock(ServerEnvironment.ServerEnvironment)({
            getEnvironmentId: Effect.succeed(envId),
          });
          const libraryLayer = LibraryService.layer.pipe(
            Layer.provide(baseConfigLayer),
            Layer.provide(wkbLayer),
            Layer.provide(envLayer),
          );
          const settingsLayer = ServerSettings.layerTest({});
          const wagentLayer = WagentService.makeLayer({
            directApiFetch: mockDirectApiFetch,
          }).pipe(
            Layer.provide(baseConfigLayer),
            Layer.provide(secretStoreLayer),
            Layer.provide(libraryLayer),
            Layer.provide(wkbLayer),
            Layer.provide(envLayer),
            Layer.provide(settingsLayer),
            Layer.provide(Layer.succeed(HostProcess.HomeDirectory, homeDir)),
            Layer.provide(Layer.succeed(HostProcess.WorkingDirectory, tempDir)),
          );
          const routineLayer = WagentRoutineService.makeLayer({
            schedulerEnabled: false,
            ...(opts?.maxPendingWebhooks !== undefined
              ? { maxPendingWebhooks: opts.maxPendingWebhooks }
              : {}),
            writeJsonFile: (filePath, payload, writeOpts) =>
              writeInterceptor
                ? writeInterceptor(filePath, payload, writeOpts)
                : atomicWriteJson(filePath, payload, writeOpts),
          }).pipe(
            Layer.provide(baseConfigLayer),
            Layer.provide(secretStoreLayer),
            Layer.provide(wagentLayer),
            Layer.provide(NodeCryptoLayer.layer),
          );
          return Layer.mergeAll(baseConfigLayer, secretStoreLayer, wagentLayer, routineLayer);
        };

        const t0 = Date.parse("2026-08-01T10:00:00.000Z");
        yield* TestClock.setTime(t0);

        let tokenA = "";
        let tokenSplit = "";

        // Part 1: Interruption during webhook persistence (both resolve and reject outcomes) + cross-routine manual webhook capacity cap.
        yield* Effect.scoped(
          Effect.gen(function* () {
            const built = yield* Layer.build(buildR2Layer({ maxPendingWebhooks: 2 }));
            const wagent = built.mapUnsafe.get(
              WagentService.WagentService.key,
            ) as WagentService.WagentService["Service"];
            const routines = built.mapUnsafe.get(
              WagentRoutineService.WagentRoutineService.key,
            ) as WagentRoutineService.WagentRoutineService["Service"];

            yield* wagent.updateConfig({
              deepseekApiKey: "sk-test-m3-r2",
              model: { provider: "deepseek", id: "deepseek-chat" },
            });

            const createdA = yield* routines.upsertRoutine({
              expectedRevision: 0,
              routine: {
                id: "hook-a",
                botId: DEFAULT_BOT_ID,
                name: "Hook A",
                prompt: "HookA {{body.evt}}",
                enabled: true,
                timezone: "UTC",
                schedule: {
                  type: "webhook",
                  dedupe: { replayKey: "{{body.evt}}" },
                },
                delivery: "none",
              },
            });
            tokenA = createdA.webhookPath!.split("/").pop()!;

            const createdB = yield* routines.upsertRoutine({
              expectedRevision: createdA.revision,
              routine: {
                id: "hook-b",
                botId: DEFAULT_BOT_ID,
                name: "Hook B",
                prompt: "HookB manual",
                enabled: true,
                timezone: "UTC",
                schedule: { type: "webhook" },
                delivery: "none",
              },
            });
            expect(createdB.routine.id).toBe("hook-b");

            const sendA = (evt: string) => {
              const bodyText = JSON.stringify({ evt });
              return routines.triggerWebhook({
                hookId: "wbr-hook-a",
                token: tokenA,
                method: "POST",
                path: "/api/hooks/wbr-hook-a",
                query: "",
                headers: { "content-type": "application/json" },
                body: new TextEncoder().encode(bodyText),
                bodyText,
              });
            };

            // Subcase 1a: Interrupt caller fiber while routines-state.json write is suspended, then let write RESOLVE.
            // Must NOT leak active slot and MUST hand off subrun execution since disk write committed!
            let writeEnteredResolve!: () => void;
            const writeEntered = new Promise<void>((r) => {
              writeEnteredResolve = r;
            });
            let allowWriteResolve!: () => void;
            const allowWrite = new Promise<void>((r) => {
              allowWriteResolve = r;
            });
            let interceptedOnce = false;
            writeInterceptor = async (filePath, payload, writeOpts) => {
              if (!interceptedOnce && filePath.endsWith("routines-state.json")) {
                interceptedOnce = true;
                writeEnteredResolve();
                await allowWrite;
              }
              return atomicWriteJson(filePath, payload, writeOpts);
            };

            const interruptedFiber = yield* Effect.forkChild(sendA("interrupt-commit-1"));
            yield* Effect.promise(() => writeEntered);
            const interruptJoinFiber = yield* Effect.forkChild(Fiber.interrupt(interruptedFiber), {
              startImmediately: true,
            });
            yield* Effect.yieldNow;
            expect(interruptedFiber.pollUnsafe()).toBeUndefined();
            allowWriteResolve();
            yield* Fiber.join(interruptJoinFiber);
            const commitInterruptExit = yield* Fiber.await(interruptedFiber);
            expect(
              Exit.isFailure(commitInterruptExit) &&
                Cause.hasInterruptsOnly(commitInterruptExit.cause),
            ).toBe(true);
            writeInterceptor = null;

            yield* routines.awaitIdle;
            // Subrun WAS launched (disk write succeeded) and active slot was cleanly released!
            expect(executedPrompts.some((p) => p.includes("interrupt-commit-1"))).toBe(true);
            // Retry with same replayKey truthfully returns duplicate (committed & executed).
            expect(yield* sendA("interrupt-commit-1")).toMatchObject({
              _tag: "accepted",
              outcome: "duplicate",
            });
            // Manual run on hook-a succeeds immediately (active slot was NOT leaked!).
            const manualAfterInterrupt = yield* routines.runRoutineNow({ routineId: "hook-a" });
            expect(manualAfterInterrupt.status).toBe("completed");

            // Subcase 1b: Interrupt caller fiber while routines-state.json write is suspended, then REJECT the write.
            // Must roll back replayKey & active slot, NOT launch subrun, and allow retrying the same replayKey!
            let failWriteEnteredResolve!: () => void;
            const failWriteEntered = new Promise<void>((r) => {
              failWriteEnteredResolve = r;
            });
            let rejectWriteTrigger!: () => void;
            const rejectWriteGate = new Promise<void>((r) => {
              rejectWriteTrigger = r;
            });
            let interceptedFailOnce = false;
            writeInterceptor = async (filePath, payload, writeOpts) => {
              if (!interceptedFailOnce && filePath.endsWith("routines-state.json")) {
                interceptedFailOnce = true;
                failWriteEnteredResolve();
                await rejectWriteGate;
                throw new Error("simulated disk failure during interrupted write");
              }
              return atomicWriteJson(filePath, payload, writeOpts);
            };

            const beforeFailCount = executedPrompts.length;
            const failFiber = yield* Effect.forkChild(sendA("interrupt-reject-1"));
            yield* Effect.promise(() => failWriteEntered);
            const failInterruptJoin = yield* Effect.forkChild(Fiber.interrupt(failFiber), {
              startImmediately: true,
            });
            yield* Effect.yieldNow;
            expect(failFiber.pollUnsafe()).toBeUndefined();
            rejectWriteTrigger();
            yield* Fiber.join(failInterruptJoin);
            const failExit = yield* Fiber.await(failFiber);
            expect(Exit.isFailure(failExit)).toBe(true);
            if (Exit.isFailure(failExit)) {
              // Inside Effect.uninterruptible, the injected disk write error produces a typed failure,
              // and exiting the uninterruptible region also attaches the pending interrupt (compound Cause).
              expect(Cause.hasFails(failExit.cause)).toBe(true);
              expect(Cause.hasInterrupts(failExit.cause)).toBe(true);
            }
            writeInterceptor = null;

            yield* routines.awaitIdle;
            expect(executedPrompts.length).toBe(beforeFailCount);
            // Retrying the same replayKey MUST succeed (not phantom duplicate and slot not leaked!).
            expect(yield* sendA("interrupt-reject-1")).toMatchObject({
              _tag: "accepted",
              outcome: "queued",
            });
            yield* routines.awaitIdle;
            expect(executedPrompts.length).toBe(beforeFailCount + 1);

            // Subcase 1c: Cross-routine manual runRoutineNow MUST respect maxPendingWebhooks = 2!
            let aEnteredResolve!: () => void;
            const aEntered = new Promise<void>((r) => {
              aEnteredResolve = r;
            });
            gateSubrun = true;
            subrunEnteredResolve = aEnteredResolve;

            expect(yield* sendA("cap-a-1")).toMatchObject({ _tag: "accepted", outcome: "queued" }); // 1 active
            yield* Effect.promise(() => aEntered);
            expect(yield* sendA("cap-a-2")).toMatchObject({ _tag: "accepted", outcome: "queued" }); // 1 active + 1 pending = 2

            // Manual run on DIFFERENT webhook routine hook-b MUST fail because total active+pending === 2!
            const manualBFullExit = yield* Effect.exit(
              routines.runRoutineNow({ routineId: "hook-b" }),
            );
            expect(Exit.isFailure(manualBFullExit)).toBe(true);

            // Release hook-a run #1 and drain pending run #2 -> now manual hook-b succeeds!
            releaseSubrunGate?.();
            yield* routines.awaitIdle;
            yield* routines.runSchedulerTick;
            yield* routines.awaitIdle;
            const manualBOk = yield* routines.runRoutineNow({ routineId: "hook-b" });
            expect(manualBOk.status).toBe("completed");
          }),
        );

        // Part 2a: Two-file split failure (routines.json SUCCEEDS, routines-state.json FAILS) in the SAME tick, followed by restart!
        yield* Effect.scoped(
          Effect.gen(function* () {
            const built = yield* Layer.build(buildR2Layer());
            const routines = built.mapUnsafe.get(
              WagentRoutineService.WagentRoutineService.key,
            ) as WagentRoutineService.WagentRoutineService["Service"];
            const listed = yield* routines.listRoutines({ botId: DEFAULT_BOT_ID });

            const splitHook = yield* routines.upsertRoutine({
              expectedRevision: listed.revision,
              routine: {
                id: "split-hook",
                botId: DEFAULT_BOT_ID,
                name: "Split Hook",
                prompt: "SPLIT_WEBHOOK_{{body.tag}}",
                enabled: true,
                timezone: "UTC",
                schedule: {
                  type: "webhook",
                  dedupe: { coalesceKey: "{{body.tag}}", coalesceWindowSeconds: 30 },
                },
                delivery: "none",
              },
            });
            tokenSplit = splitHook.webhookPath!.split("/").pop()!;

            yield* routines.upsertRoutine({
              expectedRevision: splitHook.revision,
              routine: {
                id: "split-once-a",
                botId: DEFAULT_BOT_ID,
                name: "Split Once A",
                prompt: "SPLIT_ONCE_A_MARKER",
                enabled: true,
                timezone: "UTC",
                schedule: {
                  type: "once",
                  runAt: DateTime.formatIso(DateTime.makeUnsafe(t0 + 25_000)),
                },
                delivery: "none",
              },
            });

            const whBody = JSON.stringify({ tag: "SPLIT_TAG_DIR1" });
            expect(
              yield* routines.triggerWebhook({
                hookId: "wbr-split-hook",
                token: tokenSplit,
                method: "POST",
                path: "/api/hooks/wbr-split-hook",
                query: "",
                headers: { "content-type": "application/json" },
                body: new TextEncoder().encode(whBody),
                bodyText: whBody,
              }),
            ).toMatchObject({ _tag: "accepted", outcome: "coalesced_pending" });
          }),
        );

        // Advance past BOTH the 30s coalesce window and the 25s once deadline outside scoped LibraryService.
        yield* TestClock.adjust("40 seconds");

        // Tick 1 with ONLY routines-state.json failing: once-a commits routines.json & EXECUTES, while pending webhook rolls back cleanly!
        yield* Effect.scoped(
          Effect.gen(function* () {
            writeInterceptor = async (filePath, payload, writeOpts) => {
              if (filePath.endsWith("routines-state.json")) {
                throw new Error("injected routines-state.json failure");
              }
              return atomicWriteJson(filePath, payload, writeOpts);
            };
            const built = yield* Layer.build(buildR2Layer());
            const routines = built.mapUnsafe.get(
              WagentRoutineService.WagentRoutineService.key,
            ) as WagentRoutineService.WagentRoutineService["Service"];

            yield* routines.runSchedulerTick;
            yield* routines.awaitIdle;
            writeInterceptor = null;

            expect(executedPrompts.filter((p) => p.includes("SPLIT_ONCE_A_MARKER"))).toHaveLength(
              1,
            );
            expect(executedPrompts.filter((p) => p.includes("SPLIT_TAG_DIR1"))).toHaveLength(0);
          }),
        );

        // Restart with healthy disk: once-a MUST stay disabled without double-executing, and pending webhook MUST now execute!
        yield* Effect.scoped(
          Effect.gen(function* () {
            const built = yield* Layer.build(buildR2Layer());
            const routines = built.mapUnsafe.get(
              WagentRoutineService.WagentRoutineService.key,
            ) as WagentRoutineService.WagentRoutineService["Service"];

            const beforeRestartTick = yield* routines.listRoutines({ botId: DEFAULT_BOT_ID });
            const onceA = beforeRestartTick.routines.find((r) => r.id === "split-once-a");
            expect(onceA?.enabled).toBe(false);
            expect(onceA?.nextRunAt).toBeNull();

            yield* routines.runSchedulerTick;
            yield* routines.awaitIdle;

            expect(executedPrompts.filter((p) => p.includes("SPLIT_ONCE_A_MARKER"))).toHaveLength(
              1,
            );
            expect(executedPrompts.filter((p) => p.includes("SPLIT_TAG_DIR1"))).toHaveLength(1);

            // Part 2b: Reverse split failure (routines.json FAILS, routines-state.json SUCCEEDS) + restart!
            const tNow = yield* Clock.currentTimeMillis;
            yield* routines.upsertRoutine({
              expectedRevision: beforeRestartTick.revision,
              routine: {
                id: "split-once-b",
                botId: DEFAULT_BOT_ID,
                name: "Split Once B",
                prompt: "SPLIT_ONCE_B_MARKER",
                enabled: true,
                timezone: "UTC",
                schedule: {
                  type: "once",
                  runAt: DateTime.formatIso(DateTime.makeUnsafe(tNow + 25_000)),
                },
                delivery: "none",
              },
            });
            const whBody2 = JSON.stringify({ tag: "SPLIT_TAG_DIR2" });
            expect(
              yield* routines.triggerWebhook({
                hookId: "wbr-split-hook",
                token: tokenSplit,
                method: "POST",
                path: "/api/hooks/wbr-split-hook",
                query: "",
                headers: { "content-type": "application/json" },
                body: new TextEncoder().encode(whBody2),
                bodyText: whBody2,
              }),
            ).toMatchObject({ _tag: "accepted", outcome: "coalesced_pending" });
          }),
        );

        yield* TestClock.adjust("40 seconds");

        // Tick with ONLY routines.json failing: pending webhook commits & EXECUTES, while once-b rolls back & stays enabled on disk!
        yield* Effect.scoped(
          Effect.gen(function* () {
            writeInterceptor = async (filePath, payload, writeOpts) => {
              if (filePath.endsWith("routines.json")) {
                throw new Error("injected routines.json failure");
              }
              return atomicWriteJson(filePath, payload, writeOpts);
            };
            const built = yield* Layer.build(buildR2Layer());
            const routines = built.mapUnsafe.get(
              WagentRoutineService.WagentRoutineService.key,
            ) as WagentRoutineService.WagentRoutineService["Service"];

            yield* routines.runSchedulerTick;
            yield* routines.awaitIdle;
            writeInterceptor = null;

            expect(executedPrompts.filter((p) => p.includes("SPLIT_TAG_DIR2"))).toHaveLength(1);
            expect(executedPrompts.filter((p) => p.includes("SPLIT_ONCE_B_MARKER"))).toHaveLength(
              0,
            );
          }),
        );

        // Restart with healthy disk: once-b MUST still be enabled on disk and now execute once; DIR2 webhook MUST NOT double-run!
        yield* Effect.scoped(
          Effect.gen(function* () {
            const built = yield* Layer.build(buildR2Layer());
            const routines = built.mapUnsafe.get(
              WagentRoutineService.WagentRoutineService.key,
            ) as WagentRoutineService.WagentRoutineService["Service"];

            const beforeRestartTick = yield* routines.listRoutines({ botId: DEFAULT_BOT_ID });
            const onceB = beforeRestartTick.routines.find((r) => r.id === "split-once-b");
            expect(onceB?.enabled).toBe(true);
            expect(onceB?.nextRunAt).not.toBeNull();

            yield* routines.runSchedulerTick;
            yield* routines.awaitIdle;

            expect(executedPrompts.filter((p) => p.includes("SPLIT_ONCE_B_MARKER"))).toHaveLength(
              1,
            );
            expect(executedPrompts.filter((p) => p.includes("SPLIT_TAG_DIR2"))).toHaveLength(1);

            const afterRestartTick = yield* routines.listRoutines({ botId: DEFAULT_BOT_ID });
            const onceBAfter = afterRestartTick.routines.find((r) => r.id === "split-once-b");
            expect(onceBAfter?.enabled).toBe(false);
            expect(onceBAfter?.nextRunAt).toBeNull();
          }),
        );
      }),
    ).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCryptoLayer.layer))),
);

it.effect(
  "enforces M3 Round-3 lifecycle interrupt safety: upsertRoutine secret+token transaction & defect rollback, and delete/transition post-commit cleanup across same-ID rebuild",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "wagent-m3-r3-" });
        const homeDir = path.join(tempDir, "home");
        yield* fs.makeDirectory(homeDir, { recursive: true });
        const envId = EnvironmentId.make("env-m3-r3");

        const executedPrompts: Array<string> = [];
        let subrunFetchHook: ((bodyText: string) => Promise<void>) | null = null;
        const mockDirectApiFetch: DirectApiFetchFn = async (_url, init) => {
          const bodyText = typeof init?.body === "string" ? init.body : "";
          executedPrompts.push(bodyText);
          if (subrunFetchHook) {
            await subrunFetchHook(bodyText);
          }
          return makeOpenAiToolResponse(`r3-ok-${executedPrompts.length}`);
        };

        const secretMap = new Map<string, Uint8Array>();
        let secretSetHook: ((key: string, value: Uint8Array) => Effect.Effect<void>) | null = null;
        const mockSecretStoreLayer = Layer.mock(ServerSecretStore.ServerSecretStore)({
          get: (key) => Effect.sync(() => Option.fromNullishOr(secretMap.get(key))),
          set: (key, value) =>
            Effect.gen(function* () {
              secretMap.set(key, new Uint8Array(value));
              if (secretSetHook) {
                yield* secretSetHook(key, value);
              }
            }),
          remove: (key) =>
            Effect.sync(() => {
              secretMap.delete(key);
            }),
        });

        let botAttachHook: ((botId: string) => Effect.Effect<void>) | null = null;
        let writeInterceptor:
          | ((
              filePath: string,
              payload: unknown,
              opts: {
                readonly queue: import("@t3tools/wagent-bridge").FileWriteQueue;
                readonly mode: number;
              },
            ) => Promise<void>)
          | null = null;

        const baseConfigLayer = ServerConfig.layerTest(tempDir, tempDir);
        const wkbLayer = WkbBridgeService.layer.pipe(Layer.provide(baseConfigLayer));
        const envLayer = Layer.mock(ServerEnvironment.ServerEnvironment)({
          getEnvironmentId: Effect.succeed(envId),
        });
        const libraryLayer = LibraryService.layer.pipe(
          Layer.provide(baseConfigLayer),
          Layer.provide(wkbLayer),
          Layer.provide(envLayer),
        );
        const settingsLayer = ServerSettings.layerTest({});
        const baseWagentLayer = WagentService.makeLayer({
          directApiFetch: mockDirectApiFetch,
        }).pipe(
          Layer.provide(baseConfigLayer),
          Layer.provide(mockSecretStoreLayer),
          Layer.provide(libraryLayer),
          Layer.provide(wkbLayer),
          Layer.provide(envLayer),
          Layer.provide(settingsLayer),
          Layer.provide(Layer.succeed(HostProcess.HomeDirectory, homeDir)),
          Layer.provide(Layer.succeed(HostProcess.WorkingDirectory, tempDir)),
        );
        const wagentLayer = Layer.effect(
          WagentService.WagentService,
          Effect.gen(function* () {
            const inner = yield* WagentService.WagentService;
            return WagentService.WagentService.of({
              ...inner,
              assertBotCanAttachRoutine: (botId, options) =>
                Effect.gen(function* () {
                  if (botAttachHook) {
                    yield* botAttachHook(botId);
                  }
                  return yield* inner.assertBotCanAttachRoutine(botId, options);
                }),
            });
          }),
        ).pipe(Layer.provide(baseWagentLayer));
        const routineLayer = WagentRoutineService.makeLayer({
          schedulerEnabled: false,
          writeJsonFile: (filePath, payload, writeOpts) =>
            writeInterceptor
              ? writeInterceptor(filePath, payload, writeOpts)
              : atomicWriteJson(filePath, payload, writeOpts),
        }).pipe(
          Layer.provide(baseConfigLayer),
          Layer.provide(mockSecretStoreLayer),
          Layer.provide(wagentLayer),
          Layer.provide(NodeCryptoLayer.layer),
        );

        const t0 = Date.parse("2026-09-01T10:00:00.000Z");
        yield* TestClock.setTime(t0);

        const built = yield* Layer.build(
          Layer.mergeAll(baseConfigLayer, mockSecretStoreLayer, wagentLayer, routineLayer),
        );
        const serverConfig = built.mapUnsafe.get(
          ServerConfig.ServerConfig.key,
        ) as ServerConfig.ServerConfig["Service"];
        const wagent = built.mapUnsafe.get(
          WagentService.WagentService.key,
        ) as WagentService.WagentService["Service"];
        const routines = built.mapUnsafe.get(
          WagentRoutineService.WagentRoutineService.key,
        ) as WagentRoutineService.WagentRoutineService["Service"];

        yield* wagent.updateConfig({
          deepseekApiKey: "sk-test-m3-r3",
          model: { provider: "deepseek", id: "deepseek-chat" },
        });

        // 1a. Create webhook with initial HMAC secret, then update HMAC secret + header while interrupting
        //     AFTER secretStore.set replaced the secret but BEFORE set returns.
        const initial = yield* routines.upsertRoutine({
          expectedRevision: 0,
          routine: {
            id: "r3-secret-hook",
            botId: DEFAULT_BOT_ID,
            name: "Secret Hook",
            prompt: "Run {{body.k}}",
            enabled: true,
            timezone: "UTC",
            schedule: {
              type: "webhook",
              signature: {
                header: "x-sig-v1",
                encoding: "hex",
                prefix: "sha256=",
                secret: "old-secret-v1",
              },
            },
            delivery: "none",
          },
        });

        const secretEntered = yield* Deferred.make<void>();
        const allowSecretReturn = yield* Deferred.make<void>();
        secretSetHook = (key) =>
          key === routineSecretKey("r3-secret-hook", "webhook-secret")
            ? Deferred.succeed(secretEntered, undefined).pipe(
                Effect.andThen(Deferred.await(allowSecretReturn)),
              )
            : Effect.void;

        const updateFiber = yield* Effect.forkChild(
          routines.upsertRoutine({
            expectedRevision: initial.revision,
            routine: {
              id: "r3-secret-hook",
              botId: DEFAULT_BOT_ID,
              name: "Secret Hook V2",
              prompt: "Run {{body.k}}",
              enabled: true,
              timezone: "UTC",
              schedule: {
                type: "webhook",
                signature: {
                  header: "x-sig-v2",
                  encoding: "hex",
                  prefix: "sha256=",
                  secret: "new-secret-v2",
                },
              },
              delivery: "none",
            },
          }),
        );
        yield* Deferred.await(secretEntered);
        const interruptUpdate = yield* Effect.forkChild(Fiber.interrupt(updateFiber), {
          startImmediately: true,
        });
        yield* Effect.yieldNow;
        // Must still be running inside Effect.uninterruptible despite queued interrupt!
        expect(updateFiber.pollUnsafe()).toBeUndefined();
        yield* Deferred.succeed(allowSecretReturn, undefined);
        yield* Fiber.join(interruptUpdate);
        const updateExit = yield* Fiber.await(updateFiber);
        expect(Exit.isFailure(updateExit) && Cause.hasInterruptsOnly(updateExit.cause)).toBe(true);
        secretSetHook = null;

        // Transaction completed atomically before delivering interrupt: secret, header, and revision match!
        const afterSecretInterrupt = yield* routines.listRoutines({ botId: DEFAULT_BOT_ID });
        const updatedHook = afterSecretInterrupt.routines.find((r) => r.id === "r3-secret-hook");
        expect(afterSecretInterrupt.revision).toBe(initial.revision + 1);
        expect(updatedHook?.schedule.type).toBe("webhook");
        if (updatedHook?.schedule.type === "webhook") {
          expect(updatedHook.schedule.signature?.header).toBe("x-sig-v2");
        }
        expect(
          new TextDecoder().decode(
            secretMap.get(routineSecretKey("r3-secret-hook", "webhook-secret")),
          ),
        ).toBe("new-secret-v2");

        // 1b. Defect during new webhook-token write MUST roll back previously written webhook-secret & config!
        secretSetHook = (key) =>
          key === routineSecretKey("r3-defect-hook", "webhook-token")
            ? Effect.die(new Error("simulated token store defect"))
            : Effect.void;
        const defectExit = yield* Effect.exit(
          routines.upsertRoutine({
            expectedRevision: afterSecretInterrupt.revision,
            routine: {
              id: "r3-defect-hook",
              botId: DEFAULT_BOT_ID,
              name: "Defect Hook",
              prompt: "Should rollback",
              enabled: true,
              timezone: "UTC",
              schedule: {
                type: "webhook",
                signature: {
                  header: "x-sig",
                  encoding: "hex",
                  prefix: "sha256=",
                  secret: "must-rollback-secret",
                },
              },
              delivery: "none",
            },
          }),
        );
        secretSetHook = null;
        expect(Exit.isFailure(defectExit)).toBe(true);
        expect(secretMap.has(routineSecretKey("r3-defect-hook", "webhook-secret"))).toBe(false);
        expect(secretMap.has(routineSecretKey("r3-defect-hook", "webhook-token"))).toBe(false);
        const afterDefect = yield* routines.listRoutines({ botId: DEFAULT_BOT_ID });
        expect(afterDefect.revision).toBe(afterSecretInterrupt.revision);
        expect(afterDefect.routines.some((r) => r.id === "r3-defect-hook")).toBe(false);

        // 2a. deleteRoutine interrupted DURING routines.json commit -> write succeeds -> recreate SAME ID:
        //     old pending payload MUST NOT run and old replayKey MUST NOT be inherited!
        const rec1 = yield* routines.upsertRoutine({
          expectedRevision: afterDefect.revision,
          routine: {
            id: "recreate-hook",
            botId: DEFAULT_BOT_ID,
            name: "Recreate V1",
            prompt: "OLD_PAYLOAD_{{body.tag}}",
            enabled: true,
            timezone: "UTC",
            schedule: {
              type: "webhook",
              dedupe: {
                replayKey: "{{body.evt}}",
                coalesceKey: "{{body.grp}}",
                coalesceWindowSeconds: 30,
              },
            },
            delivery: "none",
          },
        });
        const rec1Token = rec1.webhookPath!.split("/").pop()!;
        const oldBody = JSON.stringify({ evt: "shared-key-1", grp: "g1", tag: "STALE_FROM_V1" });
        expect(
          yield* routines.triggerWebhook({
            hookId: "wbr-recreate-hook",
            token: rec1Token,
            method: "POST",
            path: "/api/hooks/wbr-recreate-hook",
            query: "",
            headers: { "content-type": "application/json" },
            body: new TextEncoder().encode(oldBody),
            bodyText: oldBody,
          }),
        ).toMatchObject({ _tag: "accepted", outcome: "coalesced_pending" });

        let delWriteEnteredResolve!: () => void;
        const delWriteEntered = new Promise<void>((r) => {
          delWriteEnteredResolve = r;
        });
        let allowDelWriteResolve!: () => void;
        const allowDelWrite = new Promise<void>((r) => {
          allowDelWriteResolve = r;
        });
        let interceptedDel = false;
        writeInterceptor = async (filePath, payload, writeOpts) => {
          if (!interceptedDel && filePath.endsWith("routines.json")) {
            interceptedDel = true;
            delWriteEnteredResolve();
            await allowDelWrite;
          }
          return atomicWriteJson(filePath, payload, writeOpts);
        };

        const delFiber = yield* Effect.forkChild(
          routines.deleteRoutine({
            expectedRevision: rec1.revision,
            routineId: "recreate-hook",
          }),
        );
        yield* Effect.promise(() => delWriteEntered);
        const interruptDel = yield* Effect.forkChild(Fiber.interrupt(delFiber), {
          startImmediately: true,
        });
        yield* Effect.yieldNow;
        expect(delFiber.pollUnsafe()).toBeUndefined();
        allowDelWriteResolve();
        yield* Fiber.join(interruptDel);
        const delExit = yield* Fiber.await(delFiber);
        expect(Exit.isFailure(delExit) && Cause.hasInterruptsOnly(delExit.cause)).toBe(true);
        writeInterceptor = null;

        // Secrets were cleaned up inside uninterruptible block before interrupt delivered!
        expect(secretMap.has(routineSecretKey("recreate-hook", "webhook-token"))).toBe(false);
        const afterDel = yield* routines.listRoutines({ botId: DEFAULT_BOT_ID });
        expect(afterDel.routines.some((r) => r.id === "recreate-hook")).toBe(false);

        // Recreate webhook with the EXACT SAME routineId!
        const rec2 = yield* routines.upsertRoutine({
          expectedRevision: afterDel.revision,
          routine: {
            id: "recreate-hook",
            botId: DEFAULT_BOT_ID,
            name: "Recreate V2",
            prompt: "NEW_PAYLOAD_{{body.tag}}",
            enabled: true,
            timezone: "UTC",
            schedule: {
              type: "webhook",
              dedupe: {
                replayKey: "{{body.evt}}",
                coalesceKey: "{{body.grp}}",
                coalesceWindowSeconds: 30,
              },
            },
            delivery: "none",
          },
        });
        const rec2Token = rec2.webhookPath!.split("/").pop()!;

        // Advance clock past V1's coalesce window & tick: V1's stale payload MUST NOT execute!
        yield* TestClock.adjust("40 seconds");
        yield* routines.runSchedulerTick;
        yield* routines.awaitIdle;
        expect(executedPrompts.some((p) => p.includes("STALE_FROM_V1"))).toBe(false);

        // Reusing the exact same replayKey on V2 MUST be accepted (NOT suppressed as duplicate!).
        const newBody = JSON.stringify({ evt: "shared-key-1", grp: "g1", tag: "FRESH_V2" });
        expect(
          yield* routines.triggerWebhook({
            hookId: "wbr-recreate-hook",
            token: rec2Token,
            method: "POST",
            path: "/api/hooks/wbr-recreate-hook",
            query: "",
            headers: { "content-type": "application/json" },
            body: new TextEncoder().encode(newBody),
            bodyText: newBody,
          }),
        ).toMatchObject({ _tag: "accepted", outcome: "coalesced_pending" });

        // 2b. Transition webhook -> interval interrupted DURING routines.json commit -> cleans old secrets & pending!
        let transWriteEnteredResolve!: () => void;
        const transWriteEntered = new Promise<void>((r) => {
          transWriteEnteredResolve = r;
        });
        let allowTransWriteResolve!: () => void;
        const allowTransWrite = new Promise<void>((r) => {
          allowTransWriteResolve = r;
        });
        let interceptedTrans = false;
        writeInterceptor = async (filePath, payload, writeOpts) => {
          if (!interceptedTrans && filePath.endsWith("routines.json")) {
            interceptedTrans = true;
            transWriteEnteredResolve();
            await allowTransWrite;
          }
          return atomicWriteJson(filePath, payload, writeOpts);
        };

        const transFiber = yield* Effect.forkChild(
          routines.upsertRoutine({
            expectedRevision: rec2.revision,
            routine: {
              id: "recreate-hook",
              botId: DEFAULT_BOT_ID,
              name: "Now Interval",
              prompt: "INTERVAL_RUN",
              enabled: true,
              timezone: "UTC",
              schedule: { type: "interval", everyMs: 600_000 },
              delivery: "none",
            },
          }),
        );
        yield* Effect.promise(() => transWriteEntered);
        const interruptTrans = yield* Effect.forkChild(Fiber.interrupt(transFiber), {
          startImmediately: true,
        });
        yield* Effect.yieldNow;
        expect(transFiber.pollUnsafe()).toBeUndefined();
        allowTransWriteResolve();
        yield* Fiber.join(interruptTrans);
        const transExit = yield* Fiber.await(transFiber);
        expect(Exit.isFailure(transExit) && Cause.hasInterruptsOnly(transExit.cause)).toBe(true);
        writeInterceptor = null;

        expect(secretMap.has(routineSecretKey("recreate-hook", "webhook-token"))).toBe(false);

        // 2c. deleteRoutinesForBot interrupted DURING routines.json commit -> cleans secrets & pending!
        const beforeBotDel = yield* routines.listRoutines({ botId: DEFAULT_BOT_ID });
        let botDelEnteredResolve!: () => void;
        const botDelEntered = new Promise<void>((r) => {
          botDelEnteredResolve = r;
        });
        let allowBotDelResolve!: () => void;
        const allowBotDel = new Promise<void>((r) => {
          allowBotDelResolve = r;
        });
        let interceptedBotDel = false;
        writeInterceptor = async (filePath, payload, writeOpts) => {
          if (!interceptedBotDel && filePath.endsWith("routines.json")) {
            interceptedBotDel = true;
            botDelEnteredResolve();
            await allowBotDel;
          }
          return atomicWriteJson(filePath, payload, writeOpts);
        };
        expect(beforeBotDel.routines.some((r) => r.id === "r3-secret-hook")).toBe(true);
        const botDelFiber = yield* Effect.forkChild(routines.deleteRoutinesForBot(DEFAULT_BOT_ID));
        yield* Effect.promise(() => botDelEntered);
        const interruptBotDel = yield* Effect.forkChild(Fiber.interrupt(botDelFiber), {
          startImmediately: true,
        });
        yield* Effect.yieldNow;
        expect(botDelFiber.pollUnsafe()).toBeUndefined();
        allowBotDelResolve();
        yield* Fiber.join(interruptBotDel);
        const botDelExit = yield* Fiber.await(botDelFiber);
        expect(Exit.isFailure(botDelExit) && Cause.hasInterruptsOnly(botDelExit.cause)).toBe(true);
        writeInterceptor = null;

        expect(secretMap.has(routineSecretKey("r3-secret-hook", "webhook-token"))).toBe(false);
        expect(secretMap.has(routineSecretKey("r3-secret-hook", "webhook-secret"))).toBe(false);
        const afterBotDel = yield* routines.listRoutines({ botId: DEFAULT_BOT_ID });
        expect(afterBotDel.routines).toHaveLength(0);

        // 3a. In-flight triggerWebhook authenticated with V1's token MUST NOT cross deleteRoutine + same-ID recreate!
        const inflightV1 = yield* routines.upsertRoutine({
          expectedRevision: afterBotDel.revision,
          routine: {
            id: "inflight-hook",
            botId: DEFAULT_BOT_ID,
            name: "Inflight V1",
            prompt: "INFLIGHT_{{body.tag}}",
            enabled: true,
            timezone: "UTC",
            schedule: {
              type: "webhook",
              dedupe: { replayKey: "{{body.evt}}" },
            },
            delivery: "none",
          },
        });
        const inflightV1Token = inflightV1.webhookPath!.split("/").pop()!;
        const authPaused = yield* Deferred.make<void>();
        const resumeInflight = yield* Deferred.make<void>();
        let pausedOnce = false;
        botAttachHook = () => {
          if (!pausedOnce) {
            pausedOnce = true;
            return Deferred.succeed(authPaused, undefined).pipe(
              Effect.andThen(Deferred.await(resumeInflight)),
            );
          }
          return Effect.void;
        };

        const inflightBody = JSON.stringify({ evt: "inflight-evt-1", tag: "STALE_INFLIGHT" });
        const inflightFiber = yield* Effect.forkChild(
          routines.triggerWebhook({
            hookId: "wbr-inflight-hook",
            token: inflightV1Token,
            method: "POST",
            path: "/api/hooks/wbr-inflight-hook",
            query: "",
            headers: { "content-type": "application/json" },
            body: new TextEncoder().encode(inflightBody),
            bodyText: inflightBody,
          }),
        );
        yield* Deferred.await(authPaused);
        botAttachHook = null;

        // While V1 request is paused in the unlocked auth window, delete & recreate the EXACT SAME routineId!
        const delInflight = yield* routines.deleteRoutine({
          expectedRevision: inflightV1.revision,
          routineId: "inflight-hook",
        });
        const inflightV2 = yield* routines.upsertRoutine({
          expectedRevision: delInflight.revision,
          routine: {
            id: "inflight-hook",
            botId: DEFAULT_BOT_ID,
            name: "Inflight V2",
            prompt: "V2_PROMPT_{{body.tag}}",
            enabled: true,
            timezone: "UTC",
            schedule: {
              type: "webhook",
              dedupe: { replayKey: "{{body.evt}}" },
            },
            delivery: "none",
          },
        });
        const inflightV2Token = inflightV2.webhookPath!.split("/").pop()!;

        yield* Deferred.succeed(resumeInflight, undefined);
        const inflightRes = yield* Fiber.join(inflightFiber);
        expect(inflightRes).toEqual({ _tag: "not_found" });
        yield* routines.awaitIdle;
        expect(executedPrompts.some((p) => p.includes("STALE_INFLIGHT"))).toBe(false);

        // 3b. In-flight triggerWebhook authenticated before rotateRoutineWebhookToken MUST also be rejected!
        const rotPaused = yield* Deferred.make<void>();
        const resumeRot = yield* Deferred.make<void>();
        let pausedRotOnce = false;
        botAttachHook = () => {
          if (!pausedRotOnce) {
            pausedRotOnce = true;
            return Deferred.succeed(rotPaused, undefined).pipe(
              Effect.andThen(Deferred.await(resumeRot)),
            );
          }
          return Effect.void;
        };
        const rotBody = JSON.stringify({ evt: "inflight-evt-1", tag: "STALE_AFTER_ROTATE" });
        const rotInflightFiber = yield* Effect.forkChild(
          routines.triggerWebhook({
            hookId: "wbr-inflight-hook",
            token: inflightV2Token,
            method: "POST",
            path: "/api/hooks/wbr-inflight-hook",
            query: "",
            headers: { "content-type": "application/json" },
            body: new TextEncoder().encode(rotBody),
            bodyText: rotBody,
          }),
        );
        yield* Deferred.await(rotPaused);
        botAttachHook = null;

        const rotated = yield* routines.rotateRoutineWebhookToken({
          expectedRevision: inflightV2.revision,
          routineId: "inflight-hook",
        });
        const inflightV3Token = rotated.webhookPath.split("/").pop()!;
        yield* Deferred.succeed(resumeRot, undefined);
        expect(yield* Fiber.join(rotInflightFiber)).toEqual({ _tag: "not_found" });
        yield* routines.awaitIdle;
        expect(executedPrompts.some((p) => p.includes("STALE_AFTER_ROTATE"))).toBe(false);

        // 3c. Epochless legacy entries in routines-state.json MUST NOT match a routine that has webhookEpoch!
        const legacyStatePath = path.join(serverConfig.stateDir, "wagent", "routines-state.json");
        const now3c = yield* Clock.currentTimeMillis;
        yield* fs.writeFileString(
          legacyStatePath,
          JSON.stringify({
            version: 1,
            recentRuns: [],
            replayKeys: [
              {
                routineId: "inflight-hook",
                replayKey: sha256HexUtf8("inflight-evt-1"),
                deliveryId: "wbrd_legacy_no_epoch",
                expiresAtMs: now3c + 86_400_000,
              },
            ],
            pendingWebhooks: [
              {
                deliveryId: "wbrd_legacy_pending",
                routineId: "inflight-hook",
                coalesceKey: "",
                dueAtMs: now3c - 1_000,
                coalescedDeliveryCount: 1,
                request: {
                  method: "POST",
                  path: "/api/hooks/wbr-inflight-hook",
                  query: "",
                  headers: { "content-type": "application/json" },
                  bodyText: JSON.stringify({ evt: "x", tag: "LEGACY_NO_EPOCH_PENDING" }),
                },
              },
            ],
            updatedAt: DateTime.formatIso(DateTime.makeUnsafe(now3c)),
          }),
        );

        yield* Effect.scoped(
          Effect.gen(function* () {
            const rebuilt = yield* Layer.build(routineLayer);
            const restartedRoutines = rebuilt.mapUnsafe.get(
              WagentRoutineService.WagentRoutineService.key,
            ) as WagentRoutineService.WagentRoutineService["Service"];
            yield* restartedRoutines.runSchedulerTick;
            yield* restartedRoutines.awaitIdle;
            expect(executedPrompts.some((p) => p.includes("LEGACY_NO_EPOCH_PENDING"))).toBe(false);

            // Valid V3 delivery with replayKey "inflight-evt-1" MUST succeed (legacy epochless replayKey discarded!).
            const freshV3Body = JSON.stringify({ evt: "inflight-evt-1", tag: "FRESH_V3_OK" });
            expect(
              yield* restartedRoutines.triggerWebhook({
                hookId: "wbr-inflight-hook",
                token: inflightV3Token,
                method: "POST",
                path: "/api/hooks/wbr-inflight-hook",
                query: "",
                headers: { "content-type": "application/json" },
                body: new TextEncoder().encode(freshV3Body),
                bodyText: freshV3Body,
              }),
            ).toMatchObject({ _tag: "accepted", outcome: "queued" });
            yield* restartedRoutines.awaitIdle;
            expect(executedPrompts.some((p) => p.includes("FRESH_V3_OK"))).toBe(true);
          }),
        );

        // 3d. Dirty-read isolation: triggerWebhook MUST NOT observe an uncommitted HMAC secret written
        //     during an upsertRoutine transaction whose routines.json persist subsequently fails & rolls back!
        const beforeDirty = yield* routines.listRoutines({ botId: DEFAULT_BOT_ID });
        const dirtyInitial = yield* routines.upsertRoutine({
          expectedRevision: beforeDirty.revision,
          routine: {
            id: "dirty-read-hook",
            botId: DEFAULT_BOT_ID,
            name: "Dirty Read Hook",
            prompt: "DIRTY_{{body.tag}}",
            enabled: true,
            timezone: "UTC",
            schedule: {
              type: "webhook",
              signature: {
                header: "x-dirty-sig",
                encoding: "hex",
                prefix: "sha256=",
                secret: "committed-secret-s1",
              },
            },
            delivery: "none",
          },
        });
        const dirtyToken = dirtyInitial.webhookPath!.split("/").pop()!;
        const signWith = (secret: string, raw: string) =>
          `sha256=${NodeCrypto.createHmac("sha256", secret).update(raw).digest("hex")}`;

        let dirtyWriteEnteredResolve!: () => void;
        const dirtyWriteEntered = new Promise<void>((r) => {
          dirtyWriteEnteredResolve = r;
        });
        let failDirtyWriteResolve!: () => void;
        const failDirtyWrite = new Promise<void>((r) => {
          failDirtyWriteResolve = r;
        });
        let interceptedDirty = false;
        writeInterceptor = async (filePath, payload, writeOpts) => {
          if (!interceptedDirty && filePath.endsWith("routines.json")) {
            interceptedDirty = true;
            dirtyWriteEnteredResolve();
            await failDirtyWrite;
            throw new Error("simulated routines.json persist failure after S2 write");
          }
          return atomicWriteJson(filePath, payload, writeOpts);
        };

        const upsertS2Fiber = yield* Effect.forkChild(
          Effect.exit(
            routines.upsertRoutine({
              expectedRevision: dirtyInitial.revision,
              routine: {
                id: "dirty-read-hook",
                botId: DEFAULT_BOT_ID,
                name: "Dirty Read Hook S2",
                prompt: "DIRTY_{{body.tag}}",
                enabled: true,
                timezone: "UTC",
                schedule: {
                  type: "webhook",
                  signature: {
                    header: "x-dirty-sig",
                    encoding: "hex",
                    prefix: "sha256=",
                    secret: "uncommitted-secret-s2",
                  },
                },
                delivery: "none",
              },
            }),
          ),
        );
        yield* Effect.promise(() => dirtyWriteEntered);
        // Secret S2 has been written to SecretStore, while routines.json has NOT committed yet!
        expect(
          new TextDecoder().decode(
            secretMap.get(routineSecretKey("dirty-read-hook", "webhook-secret")),
          ),
        ).toBe("uncommitted-secret-s2");

        const s2Body = JSON.stringify({ tag: "UNCOMMITTED_S2_MUST_FAIL" });
        const s2TriggerFiber = yield* Effect.forkChild(
          routines.triggerWebhook({
            hookId: "wbr-dirty-read-hook",
            token: dirtyToken,
            method: "POST",
            path: "/api/hooks/wbr-dirty-read-hook",
            query: "",
            headers: {
              "content-type": "application/json",
              "x-dirty-sig": signWith("uncommitted-secret-s2", s2Body),
            },
            body: new TextEncoder().encode(s2Body),
            bodyText: s2Body,
          }),
        );
        yield* Effect.yieldNow;
        // triggerWebhook MUST block on mutex instead of dirty-reading uncommitted S2!
        expect(s2TriggerFiber.pollUnsafe()).toBeUndefined();

        failDirtyWriteResolve();
        const upsertS2Exit = yield* Fiber.join(upsertS2Fiber);
        writeInterceptor = null;
        expect(Exit.isFailure(upsertS2Exit)).toBe(true);

        // Secret rolled back to S1, and triggerWebhook signed with S2 MUST be rejected!
        expect(yield* Fiber.join(s2TriggerFiber)).toEqual({ _tag: "rejected_signature" });
        yield* routines.awaitIdle;
        expect(executedPrompts.some((p) => p.includes("UNCOMMITTED_S2_MUST_FAIL"))).toBe(false);

        // Committed S1 MUST still authenticate cleanly!
        const s1Body = JSON.stringify({ tag: "COMMITTED_S1_OK" });
        expect(
          yield* routines.triggerWebhook({
            hookId: "wbr-dirty-read-hook",
            token: dirtyToken,
            method: "POST",
            path: "/api/hooks/wbr-dirty-read-hook",
            query: "",
            headers: {
              "content-type": "application/json",
              "x-dirty-sig": signWith("committed-secret-s1", s1Body),
            },
            body: new TextEncoder().encode(s1Body),
            bodyText: s1Body,
          }),
        ).toMatchObject({ _tag: "accepted", outcome: "queued" });
        yield* routines.awaitIdle;
        expect(executedPrompts.some((p) => p.includes("COMMITTED_S1_OK"))).toBe(true);

        // 3e. Stale in-flight executeRoutineRun from V1 MUST NOT write back status/history into
        //     a deleted or same-ID recreated V2 routine!
        const beforeStaleExec = yield* routines.listRoutines({ botId: DEFAULT_BOT_ID });
        const execV1 = yield* routines.upsertRoutine({
          expectedRevision: beforeStaleExec.revision,
          routine: {
            id: "stale-exec-hook",
            botId: DEFAULT_BOT_ID,
            name: "Exec V1",
            prompt: "EXEC_V1_MARKER",
            enabled: true,
            timezone: "UTC",
            schedule: { type: "interval", everyMs: 600_000 },
            delivery: "none",
          },
        });

        let v1SubrunEnteredResolve!: () => void;
        const v1SubrunEntered = new Promise<void>((r) => {
          v1SubrunEnteredResolve = r;
        });
        let releaseV1Subrun!: () => void;
        const v1SubrunGate = new Promise<void>((r) => {
          releaseV1Subrun = r;
        });
        subrunFetchHook = async (bodyText) => {
          if (bodyText.includes("EXEC_V1_MARKER")) {
            v1SubrunEnteredResolve();
            await v1SubrunGate;
          }
        };

        const v1RunFiber = yield* Effect.forkChild(
          routines.runRoutineNow({ routineId: "stale-exec-hook" }),
        );
        yield* Effect.promise(() => v1SubrunEntered);

        // Delete V1 and recreate V2 with the EXACT SAME routineId while V1 subrun is still running!
        const delV1 = yield* routines.deleteRoutine({
          expectedRevision: execV1.revision,
          routineId: "stale-exec-hook",
        });
        const execV2 = yield* routines.upsertRoutine({
          expectedRevision: delV1.revision,
          routine: {
            id: "stale-exec-hook",
            botId: DEFAULT_BOT_ID,
            name: "Exec V2",
            prompt: "EXEC_V2_MARKER",
            enabled: true,
            timezone: "UTC",
            schedule: { type: "interval", everyMs: 600_000 },
            delivery: "none",
          },
        });

        // Release V1 subrun and wait for completion: V2 MUST remain completely untouched!
        releaseV1Subrun();
        yield* Fiber.join(v1RunFiber);
        subrunFetchHook = null;

        const afterV1Finish = yield* routines.listRoutines({ botId: DEFAULT_BOT_ID });
        const v2Record = afterV1Finish.routines.find((r) => r.id === "stale-exec-hook");
        expect(v2Record?.name).toBe("Exec V2");
        expect(v2Record?.lastRunAt).toBeNull();
        expect(v2Record?.lastRunStatus).toBeNull();
        expect(v2Record?.lastError).toBeNull();
        expect(
          afterV1Finish.recentRuns.filter((r) => r.routineId === "stale-exec-hook"),
        ).toHaveLength(0);

        // Delete-only (without recreate) while V2 subrun is running: V2 completion MUST NOT re-insert history!
        let v2SubrunEnteredResolve!: () => void;
        const v2SubrunEntered = new Promise<void>((r) => {
          v2SubrunEnteredResolve = r;
        });
        let releaseV2Subrun!: () => void;
        const v2SubrunGate = new Promise<void>((r) => {
          releaseV2Subrun = r;
        });
        subrunFetchHook = async (bodyText) => {
          if (bodyText.includes("EXEC_V2_MARKER")) {
            v2SubrunEnteredResolve();
            await v2SubrunGate;
          }
        };

        const v2RunFiber = yield* Effect.forkChild(
          routines.runRoutineNow({ routineId: "stale-exec-hook" }),
        );
        yield* Effect.promise(() => v2SubrunEntered);

        yield* routines.deleteRoutine({
          expectedRevision: execV2.revision,
          routineId: "stale-exec-hook",
        });

        releaseV2Subrun();
        yield* Fiber.join(v2RunFiber);
        subrunFetchHook = null;

        const afterV2DelFinish = yield* routines.listRoutines({ botId: DEFAULT_BOT_ID });
        expect(afterV2DelFinish.routines.some((r) => r.id === "stale-exec-hook")).toBe(false);
        expect(
          afterV2DelFinish.recentRuns.filter((r) => r.routineId === "stale-exec-hook"),
        ).toHaveLength(0);
      }),
    ).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCryptoLayer.layer))),
);
