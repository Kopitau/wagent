// @effect-diagnostics nodeBuiltinImport:off -- End-to-end M5 integration tests for WagentService bot_handoff (Direct API + MCP), GroupRoom RPC & budgets, and deleteBot cascade quarantine.
import * as NodeCryptoLayer from "@effect/platform-node/NodeCrypto";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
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
  CONTROL_PLANE_BOT_TOOLS,
  DEFAULT_BOT_ID,
  GROUP_ROOM_SAFE_TOOLS,
  type DirectApiFetchFn,
} from "@t3tools/wagent-bridge";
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
import { HttpBody, HttpClient, HttpRouter } from "effect/http";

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
import * as ProjectService from "../project/ProjectService.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as WkbBridgeService from "../wkb/WkbBridgeService.ts";
import * as WagentService from "./WagentService.ts";

function makeOpenAiToolResponse(
  content: string | null,
  toolCalls?: ReadonlyArray<unknown>,
  usage?: {
    readonly prompt_tokens: number;
    readonly completion_tokens: number;
    readonly total_tokens: number;
  },
) {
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
      ...(usage ? { usage } : {}),
    }),
    { status: 200, headers: { "content-type": "application/json" } },
  );
}

const makeWagentTestLayer = (options: {
  readonly tempDir: string;
  readonly envId: EnvironmentId;
  readonly directApiFetch: DirectApiFetchFn;
  readonly overrides?: WagentService.WagentServiceTestOverrides;
  readonly extraLayers?: Layer.Layer<never, never, never>;
}) => {
  const baseConfigLayer = ServerConfig.layerTest(options.tempDir, options.tempDir);
  const secretStoreLayer = ServerSecretStore.layer.pipe(Layer.provide(baseConfigLayer));
  const wkbLayer = WkbBridgeService.layer.pipe(Layer.provide(baseConfigLayer));
  const envLayer = Layer.mock(ServerEnvironment.ServerEnvironment)({
    getEnvironmentId: Effect.succeed(options.envId),
  });
  const libraryLayer = LibraryService.layer.pipe(
    Layer.provide(baseConfigLayer),
    Layer.provide(envLayer),
    Layer.provide(wkbLayer),
  );
  const settingsLayer = ServerSettings.layerTest();
  const hostProcessLayer = Layer.mergeAll(
    Layer.succeed(HostProcess.HomeDirectory, options.tempDir),
    Layer.succeed(HostProcess.WorkingDirectory, options.tempDir),
  );
  return WagentService.makeLayer({
    directApiFetch: options.directApiFetch,
    autoRecoverInterrupted: false,
    ...options.overrides,
  }).pipe(
    Layer.provideMerge(secretStoreLayer),
    Layer.provideMerge(libraryLayer),
    Layer.provideMerge(wkbLayer),
    Layer.provideMerge(envLayer),
    Layer.provideMerge(settingsLayer),
    Layer.provideMerge(baseConfigLayer),
    Layer.provideMerge(hostProcessLayer),
    Layer.provideMerge(NodeCryptoLayer.layer),
    Layer.provideMerge(NodeServices.layer),
  );
};

it.live(
  "executes Direct API bot_handoff end-to-end with isolated subrun, stripped control plane, taint propagation, and upsertBot target validation",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-wagent-m5-handoff-" });
        const envId = EnvironmentId.make("env-m5-handoff");

        const capturedCalls: Array<{
          readonly system: string;
          readonly user: string;
          readonly toolNames: ReadonlyArray<string>;
          readonly messages: ReadonlyArray<{ role: string; content: string | null }>;
        }> = [];
        let defaultTurn = 0;

        const mockFetch: DirectApiFetchFn = async (_url, init) => {
          const body = JSON.parse(String(init?.body ?? "{}")) as {
            messages: ReadonlyArray<{ role: string; content: string | null }>;
            tools?: ReadonlyArray<{ function: { name: string } }>;
          };
          const system = body.messages.find((m) => m.role === "system")?.content ?? "";
          const user = body.messages.find((m) => m.role === "user")?.content ?? "";
          const toolNames = (body.tools ?? []).map((t) => t.function.name).toSorted();
          capturedCalls.push({ system, user, toolNames, messages: body.messages });

          if (system.includes("Wagent Bot: researcher")) {
            return makeOpenAiToolResponse(
              "RESEARCHER_FINDING: Paper A beats baseline by 12%.",
              undefined,
              {
                prompt_tokens: 40,
                completion_tokens: 20,
                total_tokens: 60,
              },
            );
          }

          defaultTurn += 1;
          if (defaultTurn === 1) {
            return makeOpenAiToolResponse(null, [
              {
                id: "call_handoff_1",
                type: "function",
                function: {
                  name: "bot_handoff",
                  arguments: JSON.stringify({
                    targetBotId: "researcher",
                    task: "Verify Paper A numbers",
                    context: "Compare against baseline",
                  }),
                },
              },
            ]);
          }
          if (defaultTurn === 2) {
            // After receiving untrusted handoff result, log a daily note so we can verify tainted=true.
            return makeOpenAiToolResponse(null, [
              {
                id: "call_note_1",
                type: "function",
                function: {
                  name: "append_daily_note",
                  arguments: JSON.stringify({
                    note: "Received researcher handoff summary.",
                  }),
                },
              },
            ]);
          }
          return makeOpenAiToolResponse("Final synthesized answer using researcher findings.");
        };

        const layer = makeWagentTestLayer({
          tempDir,
          envId,
          directApiFetch: mockFetch,
          overrides: { t3ProviderEnabled: true },
        });
        const built = yield* Layer.build(layer);
        const wagent = built.mapUnsafe.get(
          WagentService.WagentService.key,
        ) as WagentService.WagentService["Service"];

        yield* wagent.updateConfig({
          model: { provider: "deepseek", id: "deepseek-chat", thinking: "off" },
          deepseekApiKey: "sk-test-m5",
        });

        // Create researcher (direct_api) + t3-only (t3_provider) bots:
        const list0 = yield* wagent.botsQuery({ action: "listBots" });
        if (list0.action !== "listBots") throw new Error("unexpected");
        const up1 = yield* wagent.botsMutate({
          action: "upsertBot",
          expectedRevision: list0.revision,
          bot: {
            id: "researcher",
            name: "Researcher",
            toolPreset: "research",
            brain: { kind: "direct_api", connectionId: "deepseek", modelId: "deepseek-chat" },
          },
        });
        if (up1.action !== "upsertBot") throw new Error("unexpected");

        const up2 = yield* wagent.botsMutate({
          action: "upsertBot",
          expectedRevision: up1.revision,
          bot: {
            id: "t3-only",
            name: "T3 Only",
            toolPreset: "full",
            brain: {
              kind: "t3_provider",
              modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
              runtimeMode: "approval-required",
            },
          },
        });
        if (up2.action !== "upsertBot") throw new Error("unexpected");

        // Reject self-handoff, missing target, and t3_provider target in upsertBot:
        const selfExit = yield* Effect.exit(
          wagent.botsMutate({
            action: "upsertBot",
            expectedRevision: up2.revision,
            bot: { id: DEFAULT_BOT_ID, handoffAllowedBotIds: [DEFAULT_BOT_ID] },
          }),
        );
        expect(Exit.isFailure(selfExit)).toBe(true);

        const missingExit = yield* Effect.exit(
          wagent.botsMutate({
            action: "upsertBot",
            expectedRevision: up2.revision,
            bot: { id: DEFAULT_BOT_ID, handoffAllowedBotIds: ["ghost-bot"] },
          }),
        );
        expect(Exit.isFailure(missingExit)).toBe(true);

        const t3TargetExit = yield* Effect.exit(
          wagent.botsMutate({
            action: "upsertBot",
            expectedRevision: up2.revision,
            bot: { id: DEFAULT_BOT_ID, handoffAllowedBotIds: ["t3-only"] },
          }),
        );
        expect(Exit.isFailure(t3TargetExit)).toBe(true);

        // Authorize default -> researcher:
        const up3 = yield* wagent.botsMutate({
          action: "upsertBot",
          expectedRevision: up2.revision,
          bot: { id: DEFAULT_BOT_ID, handoffAllowedBotIds: ["researcher"] },
        });
        if (up3.action !== "upsertBot") throw new Error("unexpected");
        expect(up3.bot.handoffAllowedBotIds).toEqual(["researcher"]);

        // Seed SOUL.md and secret Owner MEMORY.md on researcher:
        const detail = yield* wagent.botsQuery({ action: "getBotDetail", botId: "researcher" });
        if (detail.action !== "getBotDetail") throw new Error("unexpected");
        yield* wagent.botsMutate({
          action: "updateBotSoul",
          botId: "researcher",
          expectedHash: detail.soul.hash,
          content: "RESEARCHER_ISOLATED_SOUL",
        });
        yield* wagent.botsMutate({
          action: "updateBotMemory",
          botId: "researcher",
          expectedHash: detail.memory.hash,
          content: "RESEARCHER_OWNER_SECRET_MEMORY_FORBIDDEN",
        });

        // Subscribe to bot event stream and await initial snapshot so PubSub subscription is active before dispatching:
        const runSubReady = yield* Deferred.make<void>();
        const runFinishedFiber = yield* WagentService.botEventsStream(wagent).pipe(
          Stream.tap((event) =>
            event.type === "snapshot"
              ? Deferred.succeed(runSubReady, undefined).pipe(Effect.ignore)
              : Effect.void,
          ),
          Stream.filter((event) => event.type === "run_finished" && event.botId === DEFAULT_BOT_ID),
          Stream.runHead,
          Effect.forkScoped,
        );
        yield* Deferred.await(runSubReady);
        yield* wagent.send({ botId: DEFAULT_BOT_ID, prompt: "Analyze Paper A" });
        const finishedEvent = yield* Fiber.join(runFinishedFiber);
        expect(Option.isSome(finishedEvent)).toBe(true);
        if (Option.isSome(finishedEvent) && finishedEvent.value.type === "run_finished") {
          expect(finishedEvent.value.run.status).toBe("completed");
        }

        // Verify isolated child call properties:
        const researcherCall = capturedCalls.find((c) =>
          c.system.includes("Wagent Bot: researcher"),
        );
        expect(researcherCall).toBeDefined();
        expect(researcherCall!.system).toContain("RESEARCHER_ISOLATED_SOUL");
        expect(researcherCall!.system).not.toContain("RESEARCHER_OWNER_SECRET_MEMORY_FORBIDDEN");
        for (const controlTool of CONTROL_PLANE_BOT_TOOLS) {
          expect(researcherCall!.toolNames).not.toContain(controlTool);
        }
        expect(researcherCall!.toolNames).not.toContain("bot_handoff");

        // Verify parent received <untrusted_handoff_result> tool message:
        const secondDefaultCall = capturedCalls[2]!;
        const handoffToolMsg = secondDefaultCall.messages.find((m) => m.role === "tool");
        expect(handoffToolMsg?.content).toContain("<untrusted_handoff_result>");
        expect(handoffToolMsg?.content).toContain("RESEARCHER_FINDING");

        // Verify daily note on default was stamped tainted=true!
        const defDetail = yield* wagent.botsQuery({
          action: "getBotDetail",
          botId: DEFAULT_BOT_ID,
        });
        if (defDetail.action !== "getBotDetail") throw new Error("unexpected");
        expect(defDetail.dailyNotes.length).toBeGreaterThan(0);
        const dailyNote = yield* wagent.botsQuery({
          action: "getDailyNote",
          botId: DEFAULT_BOT_ID,
          date: defDetail.dailyNotes[0]!.date,
        });
        if (dailyNote.action !== "getDailyNote") throw new Error("unexpected");
        expect(dailyNote.doc.content).toContain("tainted=true");

        // Verify researcher left ZERO L1 JSONL session files on disk:
        const researcherSessionsDir = path.join(
          tempDir,
          "userdata",
          "wagent",
          "bots",
          "researcher",
          "sessions",
        );
        const hasSessionsDir = yield* fs.exists(researcherSessionsDir);
        const sessionFiles = hasSessionsDir ? yield* fs.readDirectory(researcherSessionsDir) : [];
        expect(sessionFiles).toEqual([]);
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.live(
  "exposes wagent_bot_handoff via MCP ONLY to non-subagent Bot main runs (zero identity params) and executes isolated direct_api handoff from T3Provider Bot",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-wagent-m5-mcp-" });
        const envId = EnvironmentId.make("env-m5-mcp");

        const mockFetch: DirectApiFetchFn = async (_url, init) => {
          const body = JSON.parse(String(init?.body ?? "{}")) as {
            messages: ReadonlyArray<{ role: string; content: string | null }>;
          };
          const user = body.messages.find((m) => m.role === "user")?.content ?? "";
          return makeOpenAiToolResponse(`MCP_HANDOFF_OK:${user.slice(0, 60)}`, undefined, {
            prompt_tokens: 30,
            completion_tokens: 15,
            total_tokens: 45,
          });
        };

        // Wire minimal ThreadLaunch + ThreadManagement mock to host an active T3Provider Bot run:
        let launchedThreadId = ThreadId.make("thread:m5-t3-bot-main");
        const launchedProjectId = ProjectId.make("project:wagent-bot:t3-lead");
        const domainEventsPubSub = yield* PubSub.unbounded<OrchestrationV2StoredEvent>();
        const releaseT3Run = yield* Deferred.make<void>();
        const t3RunActive = yield* Deferred.make<void>();

        const baseConfigLayer = ServerConfig.layerTest(tempDir, tempDir);
        const secretStoreLayer = ServerSecretStore.layer.pipe(Layer.provide(baseConfigLayer));
        const wkbLayer = WkbBridgeService.layer.pipe(Layer.provide(baseConfigLayer));
        const envLayer = Layer.mock(ServerEnvironment.ServerEnvironment)({
          getEnvironmentId: Effect.succeed(envId),
        });
        const libraryLayer = LibraryService.layer.pipe(
          Layer.provide(baseConfigLayer),
          Layer.provide(envLayer),
          Layer.provide(wkbLayer),
        );
        const settingsLayer = ServerSettings.layerTest();
        const hostProcessLayer = Layer.mergeAll(
          Layer.succeed(HostProcess.HomeDirectory, tempDir),
          Layer.succeed(HostProcess.WorkingDirectory, tempDir),
        );
        const projectsById = new Map<ProjectId, Project>();
        const projectLayer = Layer.mock(ProjectService.ProjectService)({
          getById: (id) => Effect.succeed(Option.fromNullishOr(projectsById.get(id))),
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
                createdAt: "2026-06-01T00:00:00.000Z",
                updatedAt: "2026-06-01T00:00:00.000Z",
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
                archivedAt: input.archived ? "2026-06-01T00:00:01.000Z" : prev.archivedAt,
              };
              projectsById.set(input.projectId, next);
              return next;
            }),
        });
        const gitWorkflowLayer = Layer.mock(GitWorkflowService.GitWorkflowService)({
          repositoryRoot: () => Effect.succeed(null),
        });
        const fixedTime = DateTime.makeUnsafe("2026-06-01T00:00:00.000Z");
        const instanceId = ProviderInstanceId.make("codex");
        const activeRunId = RunId.make("run:t3-lead-1");
        let threadState: "running" | "idle" = "running";
        const makeProjectionThread = (
          tid: ThreadId,
          projectId: ProjectId,
        ): OrchestrationV2ThreadProjection["thread"] => ({
          id: tid,
          projectId,
          title: "T3 Lead Main",
          providerInstanceId: instanceId,
          modelSelection: { instanceId, model: "gpt-5.4" },
          runtimeMode: "approval-required",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          activeProviderThreadId: ProviderThreadId.make("pt:m5-1"),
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
        const threadLaunchLayer = Layer.mock(ThreadLaunchService.ThreadLaunchService)({
          launch: (input) =>
            Effect.sync(() => {
              launchedThreadId = input.threadId ?? launchedThreadId;
              const thread = makeProjectionThread(launchedThreadId, input.projectId);
              const run: OrchestrationV2Run = {
                id: activeRunId,
                threadId: launchedThreadId,
                ordinal: 1 as never,
                providerInstanceId: instanceId,
                modelSelection: input.modelSelection,
                providerThreadId: ProviderThreadId.make("pt:m5-1"),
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
                threadId: launchedThreadId,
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
        const threadManagementLayer = Layer.mock(ThreadManagement.ThreadManagementService)({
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
                  threadId: launchedThreadId,
                  ordinal: 1 as never,
                  providerInstanceId: instanceId,
                  modelSelection: { instanceId, model: "gpt-5.4" },
                  providerThreadId: ProviderThreadId.make("pt:m5-1"),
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
              runtimeRequests: [],
              pendingRequests: [],
            } as never),
          streamStoredEventsFrom: () =>
            Stream.unwrap(
              Effect.gen(function* () {
                const sub = yield* PubSub.subscribe(domainEventsPubSub);
                yield* Deferred.succeed(t3RunActive, undefined).pipe(Effect.ignore);
                return Stream.fromSubscription(sub);
              }),
            ),
        });

        const wagentLayer = WagentService.makeLayer({
          directApiFetch: mockFetch,
          t3ProviderEnabled: true,
          autoRecoverInterrupted: false,
        }).pipe(
          Layer.provideMerge(secretStoreLayer),
          Layer.provideMerge(libraryLayer),
          Layer.provideMerge(wkbLayer),
          Layer.provideMerge(envLayer),
          Layer.provideMerge(settingsLayer),
          Layer.provideMerge(baseConfigLayer),
          Layer.provideMerge(hostProcessLayer),
          Layer.provideMerge(projectLayer),
          Layer.provideMerge(gitWorkflowLayer),
          Layer.provideMerge(threadLaunchLayer),
          Layer.provideMerge(threadManagementLayer),
          Layer.provideMerge(NodeCryptoLayer.layer),
          Layer.provideMerge(NodeServices.layer),
        );

        const built = yield* Layer.build(wagentLayer);
        const wagent = built.mapUnsafe.get(
          WagentService.WagentService.key,
        ) as WagentService.WagentService["Service"];

        yield* wagent.updateConfig({
          model: { provider: "deepseek", id: "deepseek-chat", thinking: "off" },
          deepseekApiKey: "sk-test-m5-mcp",
        });

        const list0 = yield* wagent.botsQuery({ action: "listBots" });
        if (list0.action !== "listBots") throw new Error("unexpected");
        const upPeer = yield* wagent.botsMutate({
          action: "upsertBot",
          expectedRevision: list0.revision,
          bot: {
            id: "direct-helper",
            name: "Direct Helper",
            toolPreset: "research",
            brain: { kind: "direct_api", connectionId: "deepseek", modelId: "deepseek-chat" },
          },
        });
        if (upPeer.action !== "upsertBot") throw new Error("unexpected");

        const upT3 = yield* wagent.botsMutate({
          action: "upsertBot",
          expectedRevision: upPeer.revision,
          bot: {
            id: "t3-lead",
            name: "T3 Lead",
            toolPreset: "full",
            brain: {
              kind: "t3_provider",
              modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
              runtimeMode: "approval-required",
            },
            handoffAllowedBotIds: ["direct-helper"],
          },
        });
        if (upT3.action !== "upsertBot") throw new Error("unexpected");

        // Start active run on t3-lead so active binding exists for MCP execution:
        yield* wagent.send({ botId: "t3-lead", prompt: "Coordinate with direct-helper" });
        yield* Deferred.await(t3RunActive);

        // Build real McpHttpServer with 4 caller identities:
        const subagentThreadId = ThreadId.make("thread:m5-bot-sub");
        const codingWorkerThreadId = ThreadId.make("thread:m5-coding-worker");
        const normalThreadId = ThreadId.make("thread:m5-normal");

        const scopesByToken: Record<string, McpInvocationContext.McpThreadInvocationScope> = {
          "bot-main": {
            environmentId: envId,
            requestNamespace: "bot-main",
            wagentBotId: "t3-lead",
            thread: {
              threadId: launchedThreadId,
              providerSessionId: "bot-main",
              providerInstanceId: instanceId,
            },
            client: undefined,
            capabilities: new Set(["orchestration"]),
            issuedAt: 1,
          },
          "bot-sub": {
            environmentId: envId,
            requestNamespace: "bot-sub",
            wagentBotId: "t3-lead",
            thread: {
              threadId: subagentThreadId,
              providerSessionId: "bot-sub",
              providerInstanceId: instanceId,
              subagent: true,
            },
            client: undefined,
            capabilities: new Set(["orchestration"]),
            issuedAt: 1,
          },
          "coding-worker": {
            environmentId: envId,
            requestNamespace: "coding-worker",
            wagentBotId: "t3-lead",
            wagentBotPolicy: {
              enableBrowser: false,
              allowedProjectIds: [],
              isDelegatedCodingThread: true,
            },
            thread: {
              threadId: codingWorkerThreadId,
              providerSessionId: "coding-worker",
              providerInstanceId: instanceId,
            },
            client: undefined,
            capabilities: new Set(["orchestration"]),
            issuedAt: 1,
          },
          normal: {
            environmentId: envId,
            requestNamespace: "normal",
            thread: {
              threadId: normalThreadId,
              providerSessionId: "normal",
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
          Layer.provide(
            McpSessionRegistry.layer.pipe(
              Layer.provide(envLayer),
              Layer.provide(NodeCryptoLayer.layer),
            ),
          ),
          Layer.provide(Layer.succeed(WagentService.WagentService, wagent)),
          Layer.provide(
            Layer.succeed(WagentBotThreadBindings, {
              resolveThreadBinding: (tid) =>
                Effect.succeed(
                  tid === launchedThreadId
                    ? {
                        botId: "t3-lead",
                        sessionKey: "bot:t3-lead:main",
                        runId: "run:t3-lead-1",
                        trust: "owner" as const,
                        managedProjectId: launchedProjectId,
                      }
                    : undefined,
                ),
            }),
          ),
          Layer.provide(ServerSettings.layerTest()),
          Layer.provide(threadManagementLayer),
          Layer.provide(
            Layer.succeed(McpHttpServer.McpClientAuthenticator, {
              authenticate: (req) => {
                const token = (req.headers.authorization ?? "").replace(/^Bearer\s+/iu, "").trim();
                return Effect.succeed(scopesByToken[token]);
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

        const initAndList = (token: string) =>
          Effect.gen(function* () {
            const initRes = yield* callMcp(token, {
              jsonrpc: "2.0",
              id: 1,
              method: "initialize",
              params: {
                protocolVersion: "2025-03-26",
                capabilities: {},
                clientInfo: { name: "m5-test", version: "1.0.0" },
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

        const mainList = yield* initAndList("bot-main");
        const subList = yield* initAndList("bot-sub");
        const workerList = yield* initAndList("coding-worker");
        const normalList = yield* initAndList("normal");

        // Bidirectional visibility + v7 §0.2 zero identity params check:
        expect(mainList.body).toContain("wagent_bot_handoff");
        expect(subList.body).not.toContain("wagent_bot_handoff");
        expect(workerList.body).not.toContain("wagent_bot_handoff");
        expect(normalList.body).not.toContain("wagent_bot_handoff");

        const parsedMainTools = JSON.parse(
          mainList.body
            .replace(/^data:\s*/gmu, "")
            .trim()
            .split("\n")
            .pop()!,
        ) as {
          result: {
            tools: ReadonlyArray<{
              name: string;
              inputSchema: { properties: Record<string, unknown> };
            }>;
          };
        };
        const handoffSpec = parsedMainTools.result.tools.find(
          (t) => t.name === "wagent_bot_handoff",
        );
        expect(handoffSpec).toBeDefined();
        const propKeys = Object.keys(handoffSpec!.inputSchema.properties);
        expect(propKeys).not.toContain("botId");
        expect(propKeys).not.toContain("sessionKey");
        expect(propKeys).not.toContain("trust");
        expect(propKeys).not.toContain("runId");

        // Subagent direct invocation MUST be denied at BOTH MCP visibility (-32602 not found) and WagentService layer:
        const subCallRes = yield* callMcp(
          "bot-sub",
          {
            jsonrpc: "2.0",
            id: 3,
            method: "tools/call",
            params: {
              name: "wagent_bot_handoff",
              arguments: { targetBotId: "direct-helper", task: "Sneak" },
            },
          },
          subList.sid,
        );
        const subCallBody = yield* subCallRes.text;
        expect(subCallBody).toMatch(
          /not found|isError":true|capability_denied|blocked|not allowed/i,
        );

        const directSubExit = yield* Effect.exit(
          wagent.executeBotToolFromMcp({
            threadId: launchedThreadId,
            wagentBotId: "t3-lead",
            isSubagent: true,
            toolName: "bot_handoff",
            args: { targetBotId: "direct-helper", task: "Sneak directly" },
          }),
        );
        expect(Exit.isFailure(directSubExit)).toBe(true);

        // Authorized Bot main invocation succeeds and wraps output in <untrusted_handoff_result>:
        const mainCallRes = yield* callMcp(
          "bot-main",
          {
            jsonrpc: "2.0",
            id: 4,
            method: "tools/call",
            params: {
              name: "wagent_bot_handoff",
              arguments: { targetBotId: "direct-helper", task: "Collect metrics" },
            },
          },
          mainList.sid,
        );
        const mainCallBody = yield* mainCallRes.text;
        expect(mainCallBody).toContain("untrusted_handoff_result");
        expect(mainCallBody).toContain("MCP_HANDOFF_OK");

        // Release T3Provider run cleanly before scope exit:
        threadState = "idle";
        yield* PubSub.publish(domainEventsPubSub, {
          sequence: 1,
          commandId: null,
          event: {
            id: EventId.make("evt:m5-1"),
            threadId: launchedThreadId,
            occurredAt: fixedTime,
            payload: {
              type: "run.completed",
              runId: activeRunId,
              providerThreadId: ProviderThreadId.make("pt:m5-1"),
              status: "completed",
              finalMessageText: "T3 lead finished",
            },
          } as unknown as OrchestrationV2DomainEvent,
        });
        yield* Deferred.succeed(releaseT3Run, undefined).pipe(Effect.ignore);
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.live(
  "executes GroupRoom RPC lifecycle, enforces Owner scope redaction, strict budgets, and deleteBot cascade cleanup with fail-closed quarantine on corrupt group-rooms.json",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-wagent-m5-rooms-" });
        const envId = EnvironmentId.make("env-m5-rooms");

        let tokensPerTurn = 900;
        let callCount = 0;
        const seenRoomToolNames: Array<ReadonlyArray<string>> = [];

        const mockFetch: DirectApiFetchFn = async (_url, init) => {
          callCount += 1;
          const body = JSON.parse(String(init?.body ?? "{}")) as {
            tools?: ReadonlyArray<{ function: { name: string } }>;
          };
          seenRoomToolNames.push((body.tools ?? []).map((t) => t.function.name).toSorted());
          return makeOpenAiToolResponse(`Discussion contribution #${callCount}`, undefined, {
            prompt_tokens: 150,
            completion_tokens: tokensPerTurn - 150,
            total_tokens: tokensPerTurn,
          });
        };

        const layer = makeWagentTestLayer({
          tempDir,
          envId,
          directApiFetch: mockFetch,
          overrides: { t3ProviderEnabled: true },
        });
        const built = yield* Layer.build(layer);
        const wagent = built.mapUnsafe.get(
          WagentService.WagentService.key,
        ) as WagentService.WagentService["Service"];

        yield* wagent.updateConfig({
          model: { provider: "deepseek", id: "deepseek-chat", thinking: "off" },
          deepseekApiKey: "sk-test-m5-rooms",
        });

        const l0 = yield* wagent.botsQuery({ action: "listBots" });
        if (l0.action !== "listBots") throw new Error("unexpected");
        const bPeerA = yield* wagent.botsMutate({
          action: "upsertBot",
          expectedRevision: l0.revision,
          bot: {
            id: "peer-a",
            name: "Peer A",
            toolPreset: "research",
            brain: { kind: "direct_api", connectionId: "deepseek", modelId: "deepseek-chat" },
          },
        });
        if (bPeerA.action !== "upsertBot") throw new Error("unexpected");
        const bPeerB = yield* wagent.botsMutate({
          action: "upsertBot",
          expectedRevision: bPeerA.revision,
          bot: {
            id: "peer-b",
            name: "Peer B",
            toolPreset: "research",
            brain: { kind: "direct_api", connectionId: "deepseek", modelId: "deepseek-chat" },
          },
        });
        if (bPeerB.action !== "upsertBot") throw new Error("unexpected");
        const bT3 = yield* wagent.botsMutate({
          action: "upsertBot",
          expectedRevision: bPeerB.revision,
          bot: {
            id: "peer-t3",
            name: "Peer T3",
            toolPreset: "full",
            brain: {
              kind: "t3_provider",
              modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
              runtimeMode: "approval-required",
            },
          },
        });
        if (bT3.action !== "upsertBot") throw new Error("unexpected");
        const bDefault = yield* wagent.botsMutate({
          action: "upsertBot",
          expectedRevision: bT3.revision,
          bot: {
            id: DEFAULT_BOT_ID,
            handoffAllowedBotIds: ["peer-a", "peer-b"],
          },
        });
        if (bDefault.action !== "upsertBot") throw new Error("unexpected");

        // 1. Read-only/linked client (redactImIdentifiers=true) MUST be rejected from reading private GroupRooms:
        const redactedListExit = yield* Effect.exit(
          wagent.botsQuery({ action: "listGroupRooms" }, { redactImIdentifiers: true }),
        );
        expect(Exit.isFailure(redactedListExit)).toBe(true);

        // 2. Reject GroupRoom with t3_provider member:
        const badRoomExit = yield* Effect.exit(
          wagent.botsMutate({
            action: "upsertGroupRoom",
            expectedRevision: 0,
            room: {
              id: "bad-t3-room",
              name: "Bad Room",
              topic: "Should fail",
              memberBotIds: ["peer-a", "peer-t3"],
            },
          }),
        );
        expect(Exit.isFailure(badRoomExit)).toBe(true);

        // 3. Create 3-bot room and 2-bot room:
        const r1 = yield* wagent.botsMutate({
          action: "upsertGroupRoom",
          expectedRevision: 0,
          room: {
            id: "trio-panel",
            name: "Trio Panel",
            topic: "Debate architecture",
            memberBotIds: [DEFAULT_BOT_ID, "peer-a", "peer-b"],
            maxTurns: 3,
            maxTotalTokens: 16_000,
            perTurnMaxTokens: 4_096,
          },
        });
        if (r1.action !== "upsertGroupRoom") throw new Error("unexpected");
        const r2 = yield* wagent.botsMutate({
          action: "upsertGroupRoom",
          expectedRevision: r1.revision,
          room: {
            id: "duo-budget",
            name: "Duo Budget",
            topic: "Tight budget test",
            memberBotIds: [DEFAULT_BOT_ID, "peer-a"],
            maxTurns: 6,
            maxTotalTokens: 4_200,
            perTurnMaxTokens: 4_200,
          },
        });
        if (r2.action !== "upsertGroupRoom") throw new Error("unexpected");

        // 4. Start trio-panel and await terminal state via bot event stream (zero polling):
        const subscribeRoomTerminal = (roomId: string) =>
          Effect.gen(function* () {
            const subReady = yield* Deferred.make<void>();
            const fiber = yield* WagentService.botEventsStream(wagent).pipe(
              Stream.tap((event) =>
                event.type === "snapshot"
                  ? Deferred.succeed(subReady, undefined).pipe(Effect.ignore)
                  : Effect.void,
              ),
              Stream.filter((event) => event.type === "bots_changed"),
              Stream.mapEffect(() => wagent.botsQuery({ action: "getGroupRoom", roomId })),
              Stream.filter(
                (res) =>
                  res.action === "getGroupRoom" &&
                  res.room.status !== "running" &&
                  res.room.status !== "idle",
              ),
              Stream.runHead,
              Effect.forkScoped,
            );
            yield* Deferred.await(subReady);
            return fiber;
          });

        const trioFiber = yield* subscribeRoomTerminal("trio-panel");
        yield* wagent.botsMutate({
          action: "startGroupRoom",
          roomId: "trio-panel",
          prompt: "Kick off debate",
        });
        const trioResult = yield* Fiber.join(trioFiber);
        expect(Option.isSome(trioResult)).toBe(true);
        if (Option.isSome(trioResult) && trioResult.value.action === "getGroupRoom") {
          expect(trioResult.value.room.status).toBe("budget_exhausted");
          expect(trioResult.value.room.lastError).toMatch(/Turn budget reached/i);
          expect(trioResult.value.room.turnsCompleted).toBe(3);
          expect(trioResult.value.room.totalTokensUsed).toBe(2_700);
        }
        expect(seenRoomToolNames[0]).toEqual([...GROUP_ROOM_SAFE_TOOLS].toSorted());

        // 5. Start duo-budget with 3,200 tokens on Turn 1 over 4,200 budget -> Turn 2 blocked pre-flight (UTF-8 byte upper bound > remaining 1,000),
        //    stops with budget_exhausted and totalTokensUsed <= 4,200:
        tokensPerTurn = 3_200;
        const callsBeforeDuo = callCount;
        const duoFiber = yield* subscribeRoomTerminal("duo-budget");
        yield* wagent.botsMutate({
          action: "startGroupRoom",
          roomId: "duo-budget",
        });
        const duoResult = yield* Fiber.join(duoFiber);
        expect(Option.isSome(duoResult)).toBe(true);
        if (Option.isSome(duoResult) && duoResult.value.action === "getGroupRoom") {
          expect(duoResult.value.room.status).toBe("budget_exhausted");
          expect(duoResult.value.room.turnsCompleted).toBe(1);
          expect(duoResult.value.room.totalTokensUsed).toBe(3_200);
          expect(duoResult.value.room.totalTokensUsed).toBeLessThanOrEqual(
            duoResult.value.room.maxTotalTokens,
          );
        }
        expect(callCount - callsBeforeDuo).toBe(1);

        // 6. deleteBot("peer-a") cascades cleanly and returns the FINAL post-cascade registry revision for consecutive CAS mutations:
        const delA = yield* wagent.botsMutate({
          action: "deleteBot",
          expectedRevision: bDefault.revision,
          botId: "peer-a",
        });
        if (delA.action !== "deleteBot") throw new Error("unexpected");
        expect(delA.deleted).toBe(true);

        // Immediately perform a consecutive CAS upsertBot using delA.revision (MUST succeed with zero revision conflict!):
        const followUp = yield* wagent.botsMutate({
          action: "upsertBot",
          expectedRevision: delA.revision,
          bot: {
            id: DEFAULT_BOT_ID,
            description: "Updated immediately using post-cascade deleteBot revision",
          },
        });
        if (followUp.action !== "upsertBot") throw new Error("unexpected");
        expect(followUp.bot.handoffAllowedBotIds).toEqual(["peer-b"]);
        expect(followUp.revision).toBe(delA.revision + 1);

        const afterRooms = yield* wagent.botsQuery({ action: "listGroupRooms" });
        if (afterRooms.action !== "listGroupRooms") throw new Error("unexpected");
        expect(afterRooms.rooms.map((r) => r.id)).toEqual(["trio-panel"]);
        expect(afterRooms.rooms[0]!.memberBotIds).toEqual([DEFAULT_BOT_ID, "peer-b"]);
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.live(
  "fails closed on corrupt group-rooms.json (top-level null) and keeps deleted Bot quarantined in pending-cleanups.json until repaired",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-wagent-m5-corrupt-" });
        const envId = EnvironmentId.make("env-m5-corrupt");
        const wagentDir = path.join(tempDir, "userdata", "wagent");
        const groupRoomsPath = path.join(wagentDir, "group-rooms.json");
        yield* fs.makeDirectory(wagentDir, { recursive: true });

        const noopFetch: DirectApiFetchFn = async () => makeOpenAiToolResponse("ok");

        // Phase 1: Seed a bot "peer-c" cleanly before corrupting group-rooms.json.
        let seededRevision = 0;
        yield* Effect.scoped(
          Effect.gen(function* () {
            const built = yield* Layer.build(
              makeWagentTestLayer({ tempDir, envId, directApiFetch: noopFetch }),
            );
            const wagent = built.mapUnsafe.get(
              WagentService.WagentService.key,
            ) as WagentService.WagentService["Service"];
            const l0 = yield* wagent.botsQuery({ action: "listBots" });
            if (l0.action !== "listBots") throw new Error("unexpected");
            const up = yield* wagent.botsMutate({
              action: "upsertBot",
              expectedRevision: l0.revision,
              bot: {
                id: "peer-c",
                name: "Peer C",
                toolPreset: "research",
                brain: { kind: "direct_api", connectionId: "deepseek", modelId: "deepseek-chat" },
              },
            });
            if (up.action !== "upsertBot") throw new Error("unexpected");
            seededRevision = up.revision;
          }),
        );

        // Corrupt group-rooms.json with top-level JSON `null`:
        yield* fs.writeFileString(groupRoomsPath, "null\n");

        // Phase 2: Restart WagentService; listGroupRooms fails closed, deleteBot quarantines peer-c without overwriting disk!
        yield* Effect.scoped(
          Effect.gen(function* () {
            const built = yield* Layer.build(
              makeWagentTestLayer({ tempDir, envId, directApiFetch: noopFetch }),
            );
            const wagent = built.mapUnsafe.get(
              WagentService.WagentService.key,
            ) as WagentService.WagentService["Service"];

            const listExit = yield* Effect.exit(wagent.botsQuery({ action: "listGroupRooms" }));
            expect(Exit.isFailure(listExit)).toBe(true);

            const delExit = yield* Effect.exit(
              wagent.botsMutate({
                action: "deleteBot",
                expectedRevision: seededRevision,
                botId: "peer-c",
              }),
            );
            expect(Exit.isFailure(delExit)).toBe(true);
            // Corrupt file MUST NOT be overwritten!
            expect(yield* fs.readFileString(groupRoomsPath)).toBe("null\n");

            // Re-creating quarantined "peer-c" MUST be refused while group-rooms.json stays corrupt:
            const botsSnap = yield* wagent.botsQuery({ action: "listBots" });
            if (botsSnap.action !== "listBots") throw new Error("unexpected");
            const recreateExit = yield* Effect.exit(
              wagent.botsMutate({
                action: "upsertBot",
                expectedRevision: botsSnap.revision,
                bot: { id: "peer-c", name: "Reused Peer C" },
              }),
            );
            expect(Exit.isFailure(recreateExit)).toBe(true);
          }),
        );

        // Phase 3: Repair (remove) corrupt group-rooms.json and restart; boot sweep clears quarantine automatically!
        yield* fs.remove(groupRoomsPath);
        yield* Effect.scoped(
          Effect.gen(function* () {
            const built = yield* Layer.build(
              makeWagentTestLayer({ tempDir, envId, directApiFetch: noopFetch }),
            );
            const wagent = built.mapUnsafe.get(
              WagentService.WagentService.key,
            ) as WagentService.WagentService["Service"];

            // listGroupRooms is now healthy again:
            const healthyRooms = yield* wagent.botsQuery({ action: "listGroupRooms" });
            if (healthyRooms.action !== "listGroupRooms") throw new Error("unexpected");
            expect(healthyRooms.rooms).toEqual([]);

            // Quarantine was swept cleanly at boot, so recreating peer-c succeeds immediately!
            const botsSnap = yield* wagent.botsQuery({ action: "listBots" });
            if (botsSnap.action !== "listBots") throw new Error("unexpected");
            const recreate = yield* wagent.botsMutate({
              action: "upsertBot",
              expectedRevision: botsSnap.revision,
              bot: { id: "peer-c", name: "Recovered Peer C" },
            });
            if (recreate.action !== "upsertBot") throw new Error("unexpected");
            expect(recreate.bot.id).toBe("peer-c");
          }),
        );
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);
