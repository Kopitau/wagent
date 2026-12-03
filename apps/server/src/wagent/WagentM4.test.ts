import { NodeHttpServer } from "@effect/platform-node";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { expect, it } from "@effect/vitest";
import {
  CommandId,
  DEFAULT_BROWSER_PROFILE_ID,
  EnvironmentId,
  EventId,
  INCOGNITO_BROWSER_PROFILE_ID,
  MessageId,
  PREVIEW_AUTOMATION_V1_OPERATIONS,
  PreviewClearProfileError,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  SERVER_BROWSER_AUTOMATION_CLIENT_ID,
  ServerSettingsError,
  ThreadId,
  isWagentBotBrowserProfileId,
  resolveBrowserProfiles,
  wagentBotBrowserProfileId,
  wagentBotLinkOriginSessionId,
  wagentBotProjectId,
  type OrchestrationProjectShell,
  type OrchestrationV2ProviderSession,
  type OrchestrationV2ThreadShell,
  type PreviewAutomationStatus,
  type PreviewTabId,
  type Project,
  type ServerSettings as ServerSettingsValue,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import {
  atomicWriteJson,
  routineSecretKey,
  type TelegramPort,
  type TelegramUpdate,
} from "@t3tools/wagent-bridge";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import { HttpBody, HttpClient, HttpRouter, HttpServer } from "effect/http";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as CheckpointStore from "../checkpointing/CheckpointStore.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as GitWorkflow from "../git/GitWorkflowService.ts";
import * as LibraryService from "../library/LibraryService.ts";
import * as McpHttpServer from "../mcp/McpHttpServer.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import * as McpSessionRegistry from "../mcp/McpSessionRegistry.ts";
import * as McpToolAccess from "../mcp/McpToolAccess.ts";
import * as PreviewAutomationBroker from "../mcp/PreviewAutomationBroker.ts";
import { assertReadableByLink, assertSameLink } from "../mcp/linkOrigin.ts";
import { threadNotFound } from "../mcp/threadAccess.ts";
import * as PreviewHandlers from "../mcp/toolkits/preview/handlers.ts";
import { PreviewStandardToolkit } from "../mcp/toolkits/preview/tools.ts";
import * as PreviewControlHandlers from "../mcp/toolkits/previewControls/handlers.ts";
import { PreviewControlsToolkit } from "../mcp/toolkits/previewControls/tools.ts";
import * as ProjectHandlers from "../mcp/toolkits/project/handlers.ts";
import { ProjectToolkit } from "../mcp/toolkits/project/tools.ts";
import * as WagentBotHandlers from "../mcp/toolkits/wagentBot/handlers.ts";
import { WagentBotToolkit } from "../mcp/toolkits/wagentBot/tools.ts";
import {
  WAGENT_BOT_BROWSER_TOOLS,
  WAGENT_BOT_CODING_TOOLS,
  WAGENT_BOT_CODING_WORKER_ALLOWED_TOOLS,
  WAGENT_BOT_ONLY_TOOLS,
  WagentBotThreadBindings,
  isToolAllowedForWagentBot,
  type WagentBotCodingThreadLaunchEvent,
  type WagentBotM4Policy,
} from "../mcp/wagentBotPolicy.ts";
import { CodexProviderCapabilitiesV2 } from "../orchestration-v2/Adapters/CodexAdapterV2.ts";
import * as CommandOutputHub from "../orchestration-v2/CommandOutputHub.ts";
import * as CommandReceiptStore from "../orchestration-v2/CommandReceiptStore.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ProviderEventIngestor from "../orchestration-v2/ProviderEventIngestor.ts";
import * as ProviderSessionManager from "../orchestration-v2/ProviderSessionManager.ts";
import * as ThreadLaunch from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as ThreadSearch from "../orchestration-v2/ThreadSearch.ts";
import {
  WagentBotInternalAccess,
  canScopeAccessThreadShell,
  isHiddenWagentBotThread,
  isWagentBotDelegatedCodingThread,
} from "../orchestration-v2/WagentBotAccess.ts";
import * as ProviderReplayHarness from "../orchestration-v2/testkit/ProviderReplayHarness.ts";
import * as PeerForwarding from "../peer/PeerForwarding.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as PreviewManager from "../preview/Manager.ts";
import * as ServerBrowser from "../preview/ServerBrowser.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ProjectCloneTracker from "../project/ProjectCloneTracker.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProjectSetupScriptRunner from "../project/ProjectSetupScriptRunner.ts";
import * as WorktreeSetupTracker from "../project/WorktreeSetupTracker.ts";
import * as DocumentText from "../provider/DocumentText.ts";
import * as ProviderInstallationGate from "../provider/ProviderInstallationGate.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as SourceControlRepositoryService from "../sourceControl/SourceControlRepositoryService.ts";
import * as TerminalManager from "../terminal/Manager.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as WkbBridgeService from "../wkb/WkbBridgeService.ts";
import * as TaskFolders from "../workspace/TaskFolders.ts";
import * as WagentRoutineService from "./WagentRoutineService.ts";
import * as WagentService from "./WagentService.ts";

const makeMcpScope = (options: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly providerInstanceId?: ProviderInstanceId | undefined;
  readonly capabilities: ReadonlySet<McpInvocationContext.McpCapability>;
  readonly wagentBotId?: string | undefined;
  readonly wagentBotPolicy?: McpInvocationContext.McpInvocationScope["wagentBotPolicy"];
}): McpInvocationContext.McpThreadInvocationScope => ({
  environmentId: options.environmentId,
  capabilities: options.capabilities,
  issuedAt: 0,
  requestNamespace: "m4-test",
  client: undefined,
  ...(options.wagentBotId !== undefined ? { wagentBotId: options.wagentBotId } : {}),
  ...(options.wagentBotPolicy !== undefined ? { wagentBotPolicy: options.wagentBotPolicy } : {}),
  thread: {
    threadId: options.threadId,
    providerInstanceId: options.providerInstanceId ?? ProviderInstanceId.make("codex-default"),
    providerSessionId: ProviderSessionId.make(`sess-${options.threadId}`),
  },
});

const toBoundaryInfo = (shell: OrchestrationV2ThreadShell | null) =>
  shell === null
    ? null
    : {
        id: shell.id,
        projectId: shell.projectId,
        ...(shell.linkOrigin ? { linkOrigin: { sessionId: shell.linkOrigin.sessionId } } : {}),
        deletedAt: shell.deletedAt === null ? null : String(shell.deletedAt),
      };

const makeTestShell = (
  overrides: Partial<OrchestrationV2ThreadShell> & {
    readonly id: ThreadId;
    readonly projectId: ProjectId;
  },
): OrchestrationV2ThreadShell =>
  ({
    id: overrides.id,
    projectId: overrides.projectId,
    title: overrides.title ?? "Test Thread",
    branch: overrides.branch ?? null,
    worktreePath: overrides.worktreePath ?? null,
    linkOrigin: overrides.linkOrigin ?? null,
    runtimeMode: overrides.runtimeMode ?? "approval-required",
    interactionMode: overrides.interactionMode ?? "default",
    deletedAt: overrides.deletedAt ?? null,
    archivedAt: overrides.archivedAt ?? null,
    activeRunId: overrides.activeRunId ?? null,
    providerInstanceId: overrides.providerInstanceId ?? ProviderInstanceId.make("codex-default"),
    modelSelection: overrides.modelSelection ?? {
      instanceId: ProviderInstanceId.make("codex-default"),
      model: "gpt-5",
    },
    lineage: overrides.lineage ?? {
      rootThreadId: overrides.id,
      parentThreadId: null,
      relationshipToParent: null,
    },
    pendingBackgroundTasks: [],
  }) as unknown as OrchestrationV2ThreadShell;

it.effect(
  "M4 Test 1: enforces dynamic MCP tool gating, instant revocation, fail-closed project lookup, and delegated coding worker stripping",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-wagent-m4-policy-" });
        const homeDir = path.join(tempDir, "home");
        yield* fs.makeDirectory(homeDir, { recursive: true });
        const envId = EnvironmentId.make("env-m4-policy");

        // Tool allowlist matrix
        for (const tool of WAGENT_BOT_BROWSER_TOOLS) {
          expect(isToolAllowedForWagentBot(tool, { isSubagent: false, enableBrowser: false })).toBe(
            false,
          );
          expect(isToolAllowedForWagentBot(tool, { isSubagent: false, enableBrowser: true })).toBe(
            true,
          );
          expect(isToolAllowedForWagentBot(tool, { isSubagent: true, enableBrowser: true })).toBe(
            false,
          );
          expect(
            isToolAllowedForWagentBot(tool, {
              isSubagent: false,
              isDelegatedCodingThread: true,
              enableBrowser: true,
            }),
          ).toBe(false);
        }
        for (const tool of WAGENT_BOT_CODING_TOOLS) {
          expect(
            isToolAllowedForWagentBot(tool, { isSubagent: false, hasAllowedProjects: false }),
          ).toBe(false);
          expect(
            isToolAllowedForWagentBot(tool, { isSubagent: false, hasAllowedProjects: true }),
          ).toBe(true);
          expect(
            isToolAllowedForWagentBot(tool, { isSubagent: true, hasAllowedProjects: true }),
          ).toBe(false);
          expect(
            isToolAllowedForWagentBot(tool, {
              isSubagent: false,
              isDelegatedCodingThread: true,
              hasAllowedProjects: true,
            }),
          ).toBe(WAGENT_BOT_CODING_WORKER_ALLOWED_TOOLS.has(tool));
        }
        for (const tool of WAGENT_BOT_ONLY_TOOLS) {
          expect(
            isToolAllowedForWagentBot(tool, {
              isSubagent: false,
              isDelegatedCodingThread: true,
              enableBrowser: true,
              hasAllowedProjects: true,
            }),
          ).toBe(false);
        }
        for (const tool of WAGENT_BOT_CODING_WORKER_ALLOWED_TOOLS) {
          expect(
            isToolAllowedForWagentBot(tool, {
              isSubagent: false,
              isDelegatedCodingThread: true,
            }),
          ).toBe(true);
        }

        // Dynamic policy & fail-closed project store checks in WagentService
        const projA = ProjectId.make("proj-app-a");
        const projB = ProjectId.make("proj-app-b");
        const botPrivateProj = ProjectId.make(wagentBotProjectId("coder"));
        const liveProjects = new Map<ProjectId, OrchestrationProjectShell>([
          [
            projA,
            {
              id: projA,
              title: "App A",
              workspaceRoot: "/tmp/app-a",
              updatedAt: "2026-01-01T00:00:00.000Z",
            } as OrchestrationProjectShell,
          ],
          [
            projB,
            {
              id: projB,
              title: "App B",
              workspaceRoot: "/tmp/app-b",
              updatedAt: "2026-01-01T00:00:00.000Z",
            } as OrchestrationProjectShell,
          ],
          [
            botPrivateProj,
            {
              id: botPrivateProj,
              title: "Hidden Bot Project",
              workspaceRoot: "/tmp/bot-hidden",
              updatedAt: "2026-01-01T00:00:00.000Z",
            } as OrchestrationProjectShell,
          ],
        ]);
        let failListShells = false;
        let t3Enabled = true;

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
        const settingsLayer = Layer.mock(ServerSettings.ServerSettingsService)({
          getSettings: Effect.sync(
            () => ({ wagentT3ProviderEnabled: t3Enabled }) as ServerSettingsValue,
          ),
        });
        const projectsLayer = Layer.mock(ProjectService.ProjectService)({
          listShells: (opts) =>
            failListShells
              ? Effect.fail(
                  new ProjectService.ProjectOperationError({
                    operation: "list-projects",
                    cause: new Error("simulated sqlite read failure"),
                  }),
                )
              : Effect.sync(() => {
                  const all = [...liveProjects.values()];
                  return opts?.projectIds
                    ? all.filter((s) => opts.projectIds!.includes(s.id))
                    : all;
                }),
          getById: (id) =>
            Effect.sync(() => {
              const found = liveProjects.get(id);
              return found
                ? Option.some({
                    id: found.id,
                    title: found.title,
                    workspaceRoot: found.workspaceRoot,
                  } as Project)
                : Option.none();
            }),
        });
        const clearedProfiles: Array<string> = [];
        const browserLayer = Layer.mock(ServerBrowser.ServerBrowser)({
          clearProfile: (profileId) =>
            Effect.sync(() => {
              clearedProfiles.push(profileId);
            }),
        });
        const hostLayer = Layer.mergeAll(
          Layer.succeed(HostProcess.HomeDirectory, homeDir),
          Layer.succeed(HostProcess.Environment, {}),
          Layer.succeed(HostProcess.Platform, "darwin"),
        );

        const wagentLayer = WagentService.makeLayer({ hostEnvironmentId: envId }).pipe(
          Layer.provide(baseConfigLayer),
          Layer.provide(secretStoreLayer),
          Layer.provide(libraryLayer),
          Layer.provide(wkbLayer),
          Layer.provide(envLayer),
          Layer.provide(settingsLayer),
          Layer.provide(projectsLayer),
          Layer.provide(browserLayer),
          Layer.provide(hostLayer),
        );

        const wagentCtx = yield* Layer.build(wagentLayer);
        const wagent = Context.get(wagentCtx, WagentService.WagentService);

        // Assignable projects exclude project:wagent-bot:* and redact to [] for linked/read-only callers
        const assignableOwner = yield* wagent.botsQuery({ action: "listAssignableProjects" });
        expect(assignableOwner.action).toBe("listAssignableProjects");
        if (assignableOwner.action === "listAssignableProjects") {
          expect(assignableOwner.projects.map((p) => p.id)).toEqual([projA, projB]);
        }
        const assignableRedacted = yield* wagent.botsQuery(
          { action: "listAssignableProjects" },
          { redactImIdentifiers: true },
        );
        expect(assignableRedacted.action).toBe("listAssignableProjects");
        if (assignableRedacted.action === "listAssignableProjects") {
          expect(assignableRedacted.projects).toEqual([]);
        }

        // Create full + t3_provider bot with enableBrowser + allowedProjectIds
        const botsList = yield* wagent.botsQuery({ action: "listBots" });
        const rev0 = botsList.action === "listBots" ? botsList.revision : 0;

        // Rejects unknown / deleted project in allowedProjectIds
        const badProjExit = yield* wagent
          .botsMutate({
            action: "upsertBot",
            expectedRevision: rev0,
            bot: {
              id: "coder",
              name: "Coder",
              toolPreset: "full",
              brain: {
                kind: "t3_provider",
                modelSelection: {
                  instanceId: ProviderInstanceId.make("codex-default"),
                  model: "gpt-5",
                },
                runtimeMode: "approval-required",
              },
              allowedProjectIds: ["nonexistent-proj"],
            },
          })
          .pipe(Effect.exit);
        expect(Exit.isFailure(badProjExit)).toBe(true);

        const created = yield* wagent.botsMutate({
          action: "upsertBot",
          expectedRevision: rev0,
          bot: {
            id: "coder",
            name: "Coder",
            toolPreset: "full",
            brain: {
              kind: "t3_provider",
              modelSelection: {
                instanceId: ProviderInstanceId.make("codex-default"),
                model: "gpt-5",
              },
              runtimeMode: "approval-required",
            },
            enableBrowser: true,
            allowedProjectIds: [projA, projB],
          },
        });
        expect(created.action).toBe("upsertBot");
        const rev1 = created.action === "upsertBot" ? created.revision : 0;

        // Policy resolves active browser + projects
        expect(yield* wagent.resolveBotPolicy("coder")).toEqual({
          enableBrowser: true,
          allowedProjectIds: [projA, projB],
        });

        // Turning off global t3ProviderEnabled fails closed immediately
        t3Enabled = false;
        expect(yield* wagent.resolveBotPolicy("coder")).toEqual({
          enableBrowser: false,
          allowedProjectIds: [],
        });
        t3Enabled = true;

        // Deleting projB from ProjectService immediately drops it from live policy
        liveProjects.delete(projB);
        expect(yield* wagent.resolveBotPolicy("coder")).toEqual({
          enableBrowser: true,
          allowedProjectIds: [projA],
        });

        // Failing ProjectService.listShells fails CLOSED (returns [])
        failListShells = true;
        expect(yield* wagent.resolveBotPolicy("coder")).toEqual({
          enableBrowser: true,
          allowedProjectIds: [],
        });
        failListShells = false;

        // Record coding thread launch, verify getBotDetail & redaction
        const codingThreadId = ThreadId.make("thread-code-1");
        yield* wagent.recordBotCodingThreadLaunch({
          botId: "coder",
          threadId: codingThreadId,
          projectId: projA,
          title: "Fix Auth Bug",
          branch: "fix/auth",
          worktreePath: "/tmp/wt/fix-auth",
          resumeUrl: `https://t3.codes/threads/${envId}/${codingThreadId}`,
        });
        const detailOwner = yield* wagent.botsQuery({
          action: "getBotDetail",
          botId: "coder",
        });
        expect(detailOwner.action).toBe("getBotDetail");
        if (detailOwner.action === "getBotDetail") {
          expect(detailOwner.codingThreads).toHaveLength(1);
          expect(detailOwner.codingThreads?.[0]?.threadId).toBe(codingThreadId);
        }
        const detailRedacted = yield* wagent.botsQuery(
          { action: "getBotDetail", botId: "coder" },
          { redactImIdentifiers: true },
        );
        if (detailRedacted.action === "getBotDetail") {
          expect(detailRedacted.codingThreads).toEqual([]);
        }

        // Delete bot cascades clearProfile("wagent-bot-coder")
        const deleted = yield* wagent.botsMutate({
          action: "deleteBot",
          expectedRevision: rev1,
          botId: "coder",
        });
        expect(deleted.action).toBe("deleteBot");
        expect(clearedProfiles).toEqual([wagentBotBrowserProfileId("coder")]);
      }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
    ),
);

it.effect(
  "M4 Test 2: isolates Bot browser automation to server host and dedicated wagent-bot-<botId> profile",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-wagent-m4-browser-" });
        const envId = EnvironmentId.make("env-m4-browser");
        const botThreadId = ThreadId.make("thread-bot-main");
        const userThreadId = ThreadId.make("thread-user-main");
        const botProfileId = wagentBotBrowserProfileId("coder");

        // resolveBrowserProfiles hides wagent-bot-* from user browser profiles
        const userProfiles = resolveBrowserProfiles([
          { id: DEFAULT_BROWSER_PROFILE_ID, name: "Default", kind: "persistent" },
          { id: botProfileId, name: "Bot Profile", kind: "persistent" },
        ]);
        expect(userProfiles.some((p) => isWagentBotBrowserProfileId(p.id))).toBe(false);

        // PreviewAutomationBroker: Bot NEVER routes to a desktop host even if focused + preferred
        const broker = yield* PreviewAutomationBroker.PreviewAutomationBroker.pipe(
          Effect.provide(PreviewAutomationBroker.layer),
        );
        const desktopStream = yield* broker.connect(
          {
            clientId: "desktop-electron-1",
            environmentId: envId,
            supportedOperations: PREVIEW_AUTOMATION_V1_OPERATIONS,
          },
          { preferred: true },
        );
        const desktopRequests: Array<unknown> = [];
        const desktopFiber = yield* Stream.runForEach(desktopStream, (ev) =>
          Effect.sync(() => {
            if (ev.type === "request") {
              desktopRequests.push(ev);
            }
          }),
        ).pipe(Effect.forkScoped);
        yield* Effect.yieldNow;

        const botScope = makeMcpScope({
          environmentId: envId,
          threadId: botThreadId,
          capabilities: new Set(["preview"]),
          wagentBotId: "coder",
          wagentBotPolicy: {
            enableBrowser: true,
            allowedProjectIds: [],
            isDelegatedCodingThread: false,
          },
        });

        // Without server host connected, Bot call fails instead of touching desktop host
        const noServerExit = yield* broker
          .invoke({
            scope: botScope,
            operation: "status",
            input: {},
          })
          .pipe(Effect.exit);
        expect(Exit.isFailure(noServerExit)).toBe(true);
        expect(desktopRequests).toEqual([]);

        // Connect server host and verify Bot routes ONLY to server host
        const serverStream = yield* broker.connect({
          clientId: SERVER_BROWSER_AUTOMATION_CLIENT_ID,
          environmentId: envId,
          supportedOperations: PREVIEW_AUTOMATION_V1_OPERATIONS,
        });
        const serverReceived: Array<string> = [];
        const serverFiber = yield* Stream.runForEach(serverStream, (ev) =>
          Effect.gen(function* () {
            if (ev.type === "request") {
              serverReceived.push(ev.request.operation);
              yield* broker.respond({
                clientId: SERVER_BROWSER_AUTOMATION_CLIENT_ID,
                connectionId: ev.connectionId,
                requestId: ev.request.requestId,
                ok: true,
                result: { ok: true, host: SERVER_BROWSER_AUTOMATION_CLIENT_ID },
              });
            }
          }),
        ).pipe(Effect.forkScoped);
        yield* Effect.yieldNow;

        const routedResult = yield* broker.invoke<{ readonly host: string }>({
          scope: botScope,
          operation: "status",
          input: {},
        });
        expect(routedResult.host).toBe(SERVER_BROWSER_AUTOMATION_CLIENT_ID);
        expect(serverReceived).toEqual(["status"]);
        expect(desktopRequests).toEqual([]);
        yield* Fiber.interrupt(desktopFiber);
        yield* Fiber.interrupt(serverFiber);

        // Preview MCP handlers: profile pinning, rejection of foreign/user profiles, profile stripping, and server-only tab list/close
        const capturedOpenInputs: Array<{ readonly profileId?: string | undefined }> = [];
        const closedTabs: Array<string> = [];
        const fakeStatus: PreviewAutomationStatus = {
          available: true,
          visible: true,
          tabId: "tab-srv-1" as PreviewTabId,
          url: "https://example.com",
          title: "Example",
          loading: false,
          tabs: [],
          profiles: [
            { id: DEFAULT_BROWSER_PROFILE_ID, name: "Default" },
            { id: INCOGNITO_BROWSER_PROFILE_ID, name: "Incognito", incognito: true },
            { id: botProfileId, name: "Coder Bot" },
          ],
          defaultProfileId: DEFAULT_BROWSER_PROFILE_ID,
        };
        const mockBrokerLayer = Layer.mock(PreviewAutomationBroker.PreviewAutomationBroker)({
          invoke: (req) => {
            if (req.operation === "open") {
              capturedOpenInputs.push(req.input as { readonly profileId?: string | undefined });
            }
            return Effect.succeed(fakeStatus as never);
          },
        });
        const mockPreviewManagerLayer = Layer.mock(PreviewManager.PreviewManager)({
          list: () =>
            Effect.succeed({
              serverEpoch: "epoch-m4-test",
              revision: 1,
              sessions: [
                {
                  tabId: "tab-srv-1" as PreviewTabId,
                  threadId: botThreadId,
                  runtime: "server",
                  navStatus: { _tag: "Idle" },
                  canGoBack: false,
                  canGoForward: false,
                  profileId: botProfileId,
                  updatedAt: "2026-01-01T00:00:00.000Z",
                },
                {
                  tabId: "tab-desk-1" as PreviewTabId,
                  threadId: botThreadId,
                  runtime: "desktop",
                  navStatus: { _tag: "Idle" },
                  canGoBack: false,
                  canGoForward: false,
                  profileId: DEFAULT_BROWSER_PROFILE_ID,
                  updatedAt: "2026-01-01T00:00:00.000Z",
                },
              ],
            } as never),
          close: ({ tabId }) =>
            Effect.sync(() => {
              closedTabs.push(tabId ?? "");
            }),
        });
        const botShell = makeTestShell({
          id: botThreadId,
          projectId: ProjectId.make(wagentBotProjectId("coder")),
          linkOrigin: {
            sessionId: wagentBotLinkOriginSessionId("coder"),
            label: "Wagent Bot (coder)",
            access: "approval-required",
          },
          activeRunId: "run-1" as never,
        });
        const userShell = makeTestShell({
          id: userThreadId,
          projectId: ProjectId.make("proj-user"),
          activeRunId: "run-2" as never,
        });
        const mockThreadsLayer = Layer.mock(ThreadManagement.ThreadManagementService)({
          getThreadShell: (id) =>
            Effect.succeed(id === botThreadId ? botShell : id === userThreadId ? userShell : null),
          getThreadBoundaryInfo: (id) =>
            Effect.succeed(
              toBoundaryInfo(
                id === botThreadId ? botShell : id === userThreadId ? userShell : null,
              ),
            ),
        });
        const mockBindingsLayer = Layer.succeed(
          WagentBotThreadBindings,
          WagentBotThreadBindings.of({
            resolveThreadBinding: (id) =>
              Effect.succeed(
                id === botThreadId
                  ? {
                      botId: "coder",
                      sessionKey: "bot:coder:main",
                      runId: "run-1",
                      trust: "owner",
                      managedProjectId: wagentBotProjectId("coder"),
                    }
                  : undefined,
              ),
            resolveBotPolicy: () =>
              Effect.succeed({
                enableBrowser: true,
                allowedProjectIds: [],
              } satisfies WagentBotM4Policy),
          }),
        );

        const previewDeps = Layer.mergeAll(
          mockBrokerLayer,
          mockPreviewManagerLayer,
          mockThreadsLayer,
          mockBindingsLayer,
          ServerConfig.layerTest(tempDir, tempDir),
        ).pipe(Layer.provideMerge(NodeServices.layer));
        const previewToolkit = yield* PreviewStandardToolkit.pipe(
          Effect.provide(
            McpToolAccess.HandlersLayer.layer(PreviewHandlers.layerStandard).pipe(
              Layer.provide(previewDeps),
            ),
          ),
        );
        const previewControlsToolkit = yield* PreviewControlsToolkit.pipe(
          Effect.provide(
            McpToolAccess.HandlersLayer.layer(PreviewControlHandlers.layer).pipe(
              Layer.provide(previewDeps),
            ),
          ),
        );

        const runToolkitCall = <A, E, R>(
          effect: Effect.Effect<
            Stream.Stream<{ readonly result: A; readonly isFailure: boolean }, E, R>,
            E,
            R
          >,
          scope: McpInvocationContext.McpInvocationScope,
        ) =>
          effect.pipe(
            Stream.unwrap,
            Stream.runCollect,
            Effect.provide(previewDeps),
            Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
            Effect.map((items) => items.at(-1)!),
          );

        // Bot omitting profileId gets auto-pinned to wagent-bot-coder and receives stripped profiles
        const openedBot = yield* runToolkitCall(
          previewToolkit.handle("preview_open", {
            url: "https://example.com",
            toolSummary: "Open test page",
          }),
          botScope,
        );
        expect(openedBot.isFailure).toBe(false);
        expect(capturedOpenInputs.at(-1)?.profileId).toBe(botProfileId);
        expect((openedBot.result as PreviewAutomationStatus).profiles?.map((p) => p.id)).toEqual([
          botProfileId,
        ]);
        expect((openedBot.result as PreviewAutomationStatus).defaultProfileId).toBe(botProfileId);

        // Bot requesting user "default", "incognito", or another bot's profile is REJECTED
        for (const badProfile of [
          DEFAULT_BROWSER_PROFILE_ID,
          INCOGNITO_BROWSER_PROFILE_ID,
          wagentBotBrowserProfileId("other-bot"),
        ]) {
          const exit = yield* runToolkitCall(
            previewToolkit.handle("preview_open", {
              url: "https://example.com",
              profileId: badProfile,
              toolSummary: "Try bad profile",
            }),
            botScope,
          ).pipe(Effect.exit);
          expect(Exit.isFailure(exit) || exit.value.isFailure).toBe(true);
        }

        // Non-Bot caller trying to open a Bot's browser profile is REJECTED
        const userScope = makeMcpScope({
          environmentId: envId,
          threadId: userThreadId,
          capabilities: new Set(["preview"]),
        });
        const userOpenBotProfileExit = yield* runToolkitCall(
          previewToolkit.handle("preview_open", {
            url: "https://example.com",
            profileId: botProfileId,
            toolSummary: "Try opening bot profile",
          }),
          userScope,
        ).pipe(Effect.exit);
        expect(
          Exit.isFailure(userOpenBotProfileExit) || userOpenBotProfileExit.value.isFailure,
        ).toBe(true);

        // t3_preview_list returns ONLY runtime="server" tabs for Bot; t3_preview_close blocks desktop tab
        const listedTabs = yield* runToolkitCall(
          previewControlsToolkit.handle("t3_preview_list", {
            toolSummary: "List bot preview tabs",
          }),
          botScope,
        );
        expect(listedTabs.isFailure).toBe(false);
        expect(
          (
            listedTabs.result as { readonly sessions: ReadonlyArray<{ readonly tabId: string }> }
          ).sessions.map((s) => s.tabId),
        ).toEqual(["tab-srv-1"]);

        const closeDeskExit = yield* runToolkitCall(
          previewControlsToolkit.handle("t3_preview_close", {
            tabId: "tab-desk-1",
            toolSummary: "Close desktop tab",
          }),
          botScope,
        ).pipe(Effect.exit);
        expect(Exit.isFailure(closeDeskExit) || closeDeskExit.value.isFailure).toBe(true);
        expect(closedTabs).toEqual([]);
      }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
    ),
);

it.effect(
  "M4 Test 3: enforces cross-project coding visibility, delegated worker self-only fence, instant revocation, and no info leak in threadNotFound",
  () =>
    Effect.gen(function* () {
      const envId = EnvironmentId.make("env-m4-coding");
      const botMainId = ThreadId.make("mcp:bot-main-1");
      const codingThreadId = ThreadId.make("mcp:coding-worker-1");
      const otherCodingId = ThreadId.make("mcp:coding-worker-2");
      const userThreadId = ThreadId.make("mcp:user-regular-1");
      const botOrigin = {
        sessionId: wagentBotLinkOriginSessionId("coder"),
        label: "Wagent Bot (coder)",
        access: "approval-required" as const,
      };

      const botMainShell = makeTestShell({
        id: botMainId,
        projectId: ProjectId.make(wagentBotProjectId("coder")),
        linkOrigin: botOrigin,
      });
      const codingShell = makeTestShell({
        id: codingThreadId,
        projectId: ProjectId.make("proj-app-a"),
        linkOrigin: botOrigin,
      });
      const otherCodingShell = makeTestShell({
        id: otherCodingId,
        projectId: ProjectId.make("proj-app-a"),
        linkOrigin: botOrigin,
      });
      const userShell = makeTestShell({
        id: userThreadId,
        projectId: ProjectId.make("proj-app-a"),
      });

      // Visibility: private Bot thread is hidden from human UI; delegated coding thread is RESUMABLE in human UI
      expect(isHiddenWagentBotThread(botMainShell)).toBe(true);
      expect(isHiddenWagentBotThread(codingShell)).toBe(false);
      expect(isHiddenWagentBotThread(userShell)).toBe(false);

      expect(isWagentBotDelegatedCodingThread(botMainShell)).toBe(false);
      expect(isWagentBotDelegatedCodingThread(codingShell)).toBe(true);
      expect(isWagentBotDelegatedCodingThread(userShell)).toBe(false);

      // Bot orchestrator with proj-app-a allowed can access botMain + codingShell, NOT userShell
      const orchestratorScope = {
        botId: "coder",
        allowedProjectIds: ["proj-app-a"],
        isDelegatedCodingThread: false,
        callerThreadId: botMainId,
      };
      expect(canScopeAccessThreadShell(orchestratorScope, botMainShell)).toBe(true);
      expect(canScopeAccessThreadShell(orchestratorScope, codingShell)).toBe(true);
      expect(canScopeAccessThreadShell(orchestratorScope, userShell)).toBe(false);

      // Revoking proj-app-a immediately revokes Bot's access to codingShell
      const revokedScope = {
        botId: "coder",
        allowedProjectIds: [],
        isDelegatedCodingThread: false,
        callerThreadId: botMainId,
      };
      expect(canScopeAccessThreadShell(revokedScope, botMainShell)).toBe(true);
      expect(canScopeAccessThreadShell(revokedScope, codingShell)).toBe(false);

      // Delegated coding worker can access ONLY itself (never botMain, never sibling coding threads, never userShell)
      const workerScope = {
        botId: "coder",
        allowedProjectIds: ["proj-app-a"],
        isDelegatedCodingThread: true,
        callerThreadId: codingThreadId,
      };
      expect(canScopeAccessThreadShell(workerScope, codingShell)).toBe(true);
      expect(canScopeAccessThreadShell(workerScope, botMainShell)).toBe(false);
      expect(canScopeAccessThreadShell(workerScope, otherCodingShell)).toBe(false);
      expect(canScopeAccessThreadShell(workerScope, userShell)).toBe(false);

      // linkOrigin assertReadableByLink & assertSameLink enforce the same fences
      const mcpWorkerCaller = {
        scope: makeMcpScope({
          environmentId: envId,
          threadId: codingThreadId,
          capabilities: new Set(["orchestration"]),
          wagentBotId: "coder",
          wagentBotPolicy: {
            enableBrowser: false,
            allowedProjectIds: ["proj-app-a"],
            isDelegatedCodingThread: true,
          },
        }),
        caller: codingShell,
      };
      expect(
        Exit.isSuccess(yield* assertReadableByLink(mcpWorkerCaller, codingShell).pipe(Effect.exit)),
      ).toBe(true);
      expect(
        Exit.isFailure(
          yield* assertReadableByLink(mcpWorkerCaller, botMainShell).pipe(Effect.exit),
        ),
      ).toBe(true);
      expect(
        Exit.isFailure(yield* assertSameLink(mcpWorkerCaller, botMainShell).pipe(Effect.exit)),
      ).toBe(true);

      // threadNotFound must NEVER suggest botMainId to a delegated coding worker or revoked coding thread to orchestrator
      const fakeThreads = {
        getThreadShell: (id: ThreadId) =>
          Effect.succeed(
            id === botMainId ? botMainShell : id === codingThreadId ? codingShell : null,
          ),
      };
      const workerMiss = yield* threadNotFound(
        fakeThreads,
        mcpWorkerCaller.scope,
        ThreadId.make("bot-main-1"),
        "The thread was not found.",
      ).pipe(Effect.flip);
      expect(workerMiss.message).not.toContain("mcp:bot-main-1");

      const revokedOrchestratorScope = makeMcpScope({
        environmentId: envId,
        threadId: botMainId,
        capabilities: new Set(["orchestration"]),
        wagentBotId: "coder",
        wagentBotPolicy: {
          enableBrowser: false,
          allowedProjectIds: [],
          isDelegatedCodingThread: false,
        },
      });
      const revokedMiss = yield* threadNotFound(
        fakeThreads,
        revokedOrchestratorScope,
        ThreadId.make("coding-worker-1"),
        "The thread was not found.",
      ).pipe(Effect.flip);
      expect(revokedMiss.message).not.toContain("mcp:coding-worker-1");
    }),
);

it.effect(
  "M4 Test 4: enforces IM topic binding RPC validation, CAS, redaction, Owner-only /bind & /unbind, and cascade deletes",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-wagent-m4-topics-" });
        const homeDir = path.join(tempDir, "home");
        yield* fs.makeDirectory(homeDir, { recursive: true });
        const envId = EnvironmentId.make("env-m4-topics");

        const projA = ProjectId.make("proj-alpha");
        const sentTelegramTexts: Array<string> = [];
        const replyWaiters: Array<() => void> = [];
        let capturedTelegramPort: TelegramPort | null = null;
        const telegramUpdateQueue: Array<TelegramUpdate> = [];
        const pollWake: { notify: (() => void) | null } = { notify: null };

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
        const settingsLayer = Layer.mock(ServerSettings.ServerSettingsService)({
          getSettings: Effect.succeed({
            wagentT3ProviderEnabled: true,
          } as ServerSettingsValue),
        });
        const projectsLayer = Layer.mock(ProjectService.ProjectService)({
          listShells: () =>
            Effect.succeed([
              {
                id: projA,
                title: "Alpha App",
                workspaceRoot: "/tmp/alpha",
                updatedAt: "2026-01-01T00:00:00.000Z",
              } as OrchestrationProjectShell,
            ]),
          getById: (id) =>
            Effect.succeed(
              id === projA
                ? Option.some({
                    id: projA,
                    title: "Alpha App",
                    workspaceRoot: "/tmp/alpha",
                  } as Project)
                : Option.none(),
            ),
        });
        const hostLayer = Layer.mergeAll(
          Layer.succeed(HostProcess.HomeDirectory, homeDir),
          Layer.succeed(HostProcess.Environment, {}),
          Layer.succeed(HostProcess.Platform, "darwin"),
        );

        const wagentLayer = WagentService.makeLayer({
          hostEnvironmentId: envId,
          telegramFactory: () => {
            const port: TelegramPort = {
              getMe: async () => ({ id: 999, is_bot: true, username: "m4_test_bot" }),
              getUpdates: (_offset, _timeout, signal) =>
                new Promise<ReadonlyArray<TelegramUpdate>>((resolve) => {
                  if (telegramUpdateQueue.length > 0) {
                    resolve(telegramUpdateQueue.splice(0));
                    return;
                  }
                  if (signal?.aborted) {
                    resolve([]);
                    return;
                  }
                  const wake = () => {
                    pollWake.notify = null;
                    resolve(telegramUpdateQueue.splice(0));
                  };
                  pollWake.notify = wake;
                  signal?.addEventListener(
                    "abort",
                    () => {
                      pollWake.notify = null;
                      resolve([]);
                    },
                    { once: true },
                  );
                }),
              sendMessage: async (_chatId, text) => {
                sentTelegramTexts.push(text);
                while (replyWaiters.length > 0) {
                  replyWaiters.shift()?.();
                }
                return { message_id: sentTelegramTexts.length, chat: { id: 100 } };
              },
              editMessageText: async () => undefined,
              deleteMessage: async () => undefined,
              sendChatAction: async () => undefined,
              answerCallbackQuery: async () => undefined,
              sendDocument: async () => undefined,
              downloadFile: async () => "",
            };
            capturedTelegramPort = port;
            return port;
          },
        }).pipe(
          Layer.provide(baseConfigLayer),
          Layer.provide(secretStoreLayer),
          Layer.provide(libraryLayer),
          Layer.provide(wkbLayer),
          Layer.provide(envLayer),
          Layer.provide(settingsLayer),
          Layer.provide(projectsLayer),
          Layer.provide(hostLayer),
        );

        const wagentCtx = yield* Layer.build(wagentLayer);
        const wagent = Context.get(wagentCtx, WagentService.WagentService);

        // Configure a Telegram channel with Owner (1001) and non-Owner paired user (2002)
        const channelsRes = yield* wagent.botsQuery({ action: "listChannels" });
        const chRev0 = channelsRes.action === "listChannels" ? channelsRes.revision : 0;
        const chUpsert = yield* wagent.botsMutate({
          action: "upsertChannel",
          expectedRevision: chRev0,
          channel: {
            id: "tg-m4",
            kind: "telegram",
            label: "M4 Telegram",
            enabled: true,
            hostEnvironmentId: envId,
            botToken: "123456:TEST_TOKEN_M4_ABCDEF",
            allowedUserIds: ["1001", "2002"],
            dmPolicy: "allowlist",
            groupPolicy: "allowlist",
          },
        });
        const chRev1 = chUpsert.action === "upsertChannel" ? chUpsert.revision : 0;
        yield* wagent.botsMutate({
          action: "setOwnerIdentities",
          expectedRevision: chRev1,
          ownerIdentities: [{ channelId: "tg-m4", kind: "telegram", userId: "1001" }],
        });

        // Create a full + t3_provider bot with projA allowed and a research bot
        const botsRes = yield* wagent.botsQuery({ action: "listBots" });
        const botRev0 = botsRes.action === "listBots" ? botsRes.revision : 0;
        const coderRes = yield* wagent.botsMutate({
          action: "upsertBot",
          expectedRevision: botRev0,
          bot: {
            id: "coder",
            name: "Coder",
            toolPreset: "full",
            brain: {
              kind: "t3_provider",
              modelSelection: {
                instanceId: ProviderInstanceId.make("codex-default"),
                model: "gpt-5",
              },
              runtimeMode: "approval-required",
            },
            allowedProjectIds: [projA],
          },
        });
        const botRev1 = coderRes.action === "upsertBot" ? coderRes.revision : 0;
        yield* wagent.botsMutate({
          action: "upsertBot",
          expectedRevision: botRev1,
          bot: {
            id: "helper",
            name: "Helper",
            toolPreset: "research",
            brain: { kind: "direct_api", connectionId: "openai", modelId: "gpt-4o" },
          },
        });

        // Record a coding thread on coder so we verify /topic hides it from non-Owner
        yield* wagent.recordBotCodingThreadLaunch({
          botId: "coder",
          threadId: ThreadId.make("thread-secret-resume"),
          projectId: projA,
          title: "Secret Owner Task",
          branch: "feat/secret",
          worktreePath: null,
          resumeUrl: `https://t3.codes/threads/${envId}/thread-secret-resume`,
        });

        // RPC upsertTopicBinding rejects projectId not in bot.allowedProjectIds
        const invalidBindExit = yield* wagent
          .botsMutate({
            action: "upsertTopicBinding",
            expectedRevision: 0,
            binding: {
              channelId: "tg-m4",
              chatId: "1001",
              botId: "helper",
              projectId: projA,
            },
          })
          .pipe(Effect.exit);
        expect(Exit.isFailure(invalidBindExit)).toBe(true);

        // Valid RPC upsertTopicBinding + redaction check
        const savedBind = yield* wagent.botsMutate({
          action: "upsertTopicBinding",
          expectedRevision: 0,
          binding: {
            channelId: "tg-m4",
            chatId: "-100999888777",
            threadId: "55",
            botId: "coder",
            projectId: projA,
            label: "Alpha Topic",
          },
        });
        expect(savedBind.action).toBe("upsertTopicBinding");

        const maskedList = yield* wagent.botsQuery(
          { action: "listTopicBindings" },
          { redactImIdentifiers: true },
        );
        expect(maskedList.action).toBe("listTopicBindings");
        if (maskedList.action === "listTopicBindings") {
          expect(maskedList.bindings).toHaveLength(1);
          expect(maskedList.bindings[0]?.chatId).not.toBe("-100999888777");
          expect(maskedList.bindings[0]?.threadId).not.toBe("55");
          expect(maskedList.bindings[0]?.id).not.toContain("-100999888777");
        }

        // Wait briefly for channel to connect, then deliver Telegram slash commands
        if (capturedTelegramPort === null) {
          const chDebug = yield* wagent.botsQuery({ action: "listChannels" });
          throw new Error(`telegramFactory was not called: ${JSON.stringify(chDebug)}`);
        }
        const pushUpdateAndWait = async (update: TelegramUpdate, expectedReplyCount: number) => {
          telegramUpdateQueue.push(update);
          pollWake.notify?.();
          if (sentTelegramTexts.length >= expectedReplyCount) return;
          await new Promise<void>((resolve) => {
            const check = () => {
              if (sentTelegramTexts.length >= expectedReplyCount) {
                resolve();
              } else {
                replyWaiters.push(check);
              }
            };
            replyWaiters.push(check);
          });
        };

        // Non-Owner (2002) attempting /bind or /unbind is REJECTED
        yield* Effect.promise(async () => {
          await pushUpdateAndWait(
            {
              update_id: 1,
              message: {
                message_id: 1,
                from: { id: 2002, first_name: "Paired" },
                chat: { id: 2002, type: "private" },
                text: "/bind helper",
              },
            },
            1,
          );
          await pushUpdateAndWait(
            {
              update_id: 2,
              message: {
                message_id: 2,
                from: { id: 2002, first_name: "Paired" },
                chat: { id: 2002, type: "private" },
                text: "/unbind",
              },
            },
            2,
          );
          await pushUpdateAndWait(
            {
              update_id: 3,
              message: {
                message_id: 3,
                from: { id: 2002, first_name: "Paired" },
                chat: { id: 2002, type: "private" },
                text: "/topic",
              },
            },
            3,
          );
          // Owner (1001) trying to bind full bot 'coder' in group chat is REJECTED
          await pushUpdateAndWait(
            {
              update_id: 4,
              message: {
                message_id: 4,
                message_thread_id: 88,
                from: { id: 1001, first_name: "Owner" },
                chat: { id: -100555, type: "supergroup" },
                text: "/bind coder",
              },
            },
            4,
          );
          // Owner (1001) binding 'coder proj-alpha' in DM succeeds and /topic shows Resume link
          await pushUpdateAndWait(
            {
              update_id: 5,
              message: {
                message_id: 5,
                from: { id: 1001, first_name: "Owner" },
                chat: { id: 1001, type: "private" },
                text: `/bind coder ${projA}`,
              },
            },
            5,
          );
          await pushUpdateAndWait(
            {
              update_id: 6,
              message: {
                message_id: 6,
                from: { id: 1001, first_name: "Owner" },
                chat: { id: 1001, type: "private" },
                text: "/topic",
              },
            },
            6,
          );
        });

        expect(sentTelegramTexts[0]).toContain("仅 Owner");
        expect(sentTelegramTexts[1]).toContain("仅 Owner");
        expect(sentTelegramTexts[2]).not.toContain("Secret Owner Task");
        expect(sentTelegramTexts[2]).not.toContain("thread-secret-resume");
        expect(sentTelegramTexts[3]).toContain("仅限 Owner 私聊使用");
        expect(sentTelegramTexts[4]).toContain("已将当前会话绑定至 Bot：Coder (coder)");
        expect(sentTelegramTexts[4]).toContain(projA);
        expect(sentTelegramTexts[5]).toContain("Secret Owner Task");
        expect(sentTelegramTexts[5]).toContain("thread-secret-resume");

        // Deleting channel cascades deleteForChannel on topic bindings
        const chLatest = yield* wagent.botsQuery({ action: "listChannels" });
        const chRevLatest = chLatest.action === "listChannels" ? chLatest.revision : 0;
        yield* wagent.botsMutate({
          action: "deleteChannel",
          expectedRevision: chRevLatest,
          channelId: "tg-m4",
        });
        const afterChannelDelete = yield* wagent.botsQuery({ action: "listTopicBindings" });
        if (afterChannelDelete.action === "listTopicBindings") {
          expect(afterChannelDelete.bindings).toEqual([]);
        }
      }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
    ),
);

it.effect(
  "M4 Test 5: enforces mandatory isolated worktree and project allowlist in t3_thread_launch and records token-free Resume URL",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-wagent-m4-launch-" });
        const envId = EnvironmentId.make("env-m4-launch");
        const botMainId = ThreadId.make("thread-bot-orch");
        const allowedProjId = ProjectId.make("proj-allowed-repo");
        const forbiddenProjId = ProjectId.make("proj-forbidden-repo");
        const nonGitProjId = ProjectId.make("proj-nongit");
        const botProjId = ProjectId.make(wagentBotProjectId("coder"));

        const botShell = makeTestShell({
          id: botMainId,
          projectId: botProjId,
          linkOrigin: {
            sessionId: wagentBotLinkOriginSessionId("coder"),
            label: "Wagent Bot (coder)",
            access: "approval-required",
          },
          activeRunId: "run-orch-1" as never,
        });

        const launchedInputs: Array<ThreadLaunch.ThreadLaunchInput> = [];
        const recordedEvents: Array<WagentBotCodingThreadLaunchEvent> = [];

        const makeProj = (id: ProjectId, title: string, workspaceRoot: string): Project =>
          ({
            id,
            title,
            workspaceRoot,
            defaultModelSelection: {
              instanceId: ProviderInstanceId.make("codex-default"),
              model: "gpt-5",
            },
            scripts: [],
            trackedFolders: [],
            autoPull: false,
            defaultThreadEnvMode: "local",
            pinnedAt: null,
            archivedAt: null,
            deletedAt: null,
            createdAt: "2026-01-01T00:00:00.000Z",
            updatedAt: "2026-01-01T00:00:00.000Z",
          }) as unknown as Project;

        const projectsMap = new Map<ProjectId, Project>([
          [allowedProjId, makeProj(allowedProjId, "Allowed Repo", tempDir)],
          [forbiddenProjId, makeProj(forbiddenProjId, "Forbidden Repo", "/tmp/forbidden")],
          [nonGitProjId, makeProj(nonGitProjId, "Plain Dir", tempDir)],
          [botProjId, makeProj(botProjId, "Bot Managed", tempDir)],
        ]);

        const deps = Layer.mergeAll(
          Layer.mock(ThreadManagement.ThreadManagementService)({
            getThreadShell: (id) => Effect.succeed(id === botMainId ? botShell : null),
            getThreadBoundaryInfo: (id) =>
              Effect.succeed(toBoundaryInfo(id === botMainId ? botShell : null)),
          }),
          Layer.mock(ThreadLaunch.ThreadLaunchService)({
            checkWorktreeBase: () => Effect.void,
            launch: (launchInput) => {
              launchedInputs.push(launchInput);
              return Effect.succeed({
                threadId: launchInput.threadId,
                projection: {
                  thread: {
                    id: launchInput.threadId,
                    projectId: launchInput.projectId,
                    title: launchInput.title,
                    branch:
                      launchInput.workspaceStrategy.type === "worktree"
                        ? (launchInput.workspaceStrategy.branch ?? "wt/coder")
                        : null,
                    worktreePath: "/tmp/wt/coder-1",
                    modelSelection: launchInput.modelSelection,
                  },
                  runs: [],
                },
                resumed: false,
              } as unknown as ThreadLaunch.ThreadLaunchResult);
            },
          }),
          Layer.mock(ProjectService.ProjectService)({
            getById: (id) => Effect.succeed(Option.fromUndefinedOr(projectsMap.get(id))),
            listPage: () =>
              Effect.succeed({ projects: [...projectsMap.values()], nextCursor: null }),
            workspaceScanDirectory: Effect.succeed,
          }),
          Layer.mock(ProviderRegistry.ProviderRegistry)({
            getProviders: Effect.succeed([]),
          }),
          Layer.mock(PeerForwarding.PeerForwarding)({}),
          Layer.mock(ProjectCloneTracker.ProjectCloneTracker)({}),
          Layer.mock(SourceControlRepositoryService.SourceControlRepositoryService)({}),
          Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
            namedProjectsRoot: tempDir,
            isScratchProject: () => Effect.succeed(false),
          }),
          Layer.succeed(
            WagentBotThreadBindings,
            WagentBotThreadBindings.of({
              resolveThreadBinding: (id) =>
                Effect.succeed(
                  id === botMainId
                    ? {
                        botId: "coder",
                        sessionKey: "bot:coder:main",
                        runId: "run-orch-1",
                        trust: "owner",
                        managedProjectId: botProjId,
                      }
                    : undefined,
                ),
              resolveBotPolicy: () =>
                Effect.succeed({
                  enableBrowser: false,
                  allowedProjectIds: [allowedProjId, nonGitProjId],
                } satisfies WagentBotM4Policy),
              recordCodingThreadLaunch: (ev) =>
                Effect.sync(() => {
                  recordedEvents.push(ev);
                }),
            }),
          ),
          ServerSettings.layerTest(),
          DocumentText.layer.pipe(Layer.provideMerge(NodeServices.layer)),
        ).pipe(
          Layer.provideMerge(GitVcsDriver.layer),
          Layer.provideMerge(VcsProcess.layer),
          Layer.provideMerge(ServerConfig.layerTest(tempDir, tempDir)),
          Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        );

        const toolkit = yield* ProjectToolkit.pipe(
          Effect.provide(
            McpToolAccess.HandlersLayer.layer(ProjectHandlers.layer).pipe(Layer.provide(deps)),
          ),
        );

        const botScope = makeMcpScope({
          environmentId: envId,
          threadId: botMainId,
          capabilities: new Set(["orchestration"]),
          wagentBotId: "coder",
          wagentBotPolicy: {
            enableBrowser: false,
            allowedProjectIds: [allowedProjId, nonGitProjId],
            isDelegatedCodingThread: false,
          },
        });

        const runProjectCall = <A, E, R>(
          effect: Effect.Effect<
            Stream.Stream<{ readonly result: A; readonly isFailure: boolean }, E, R>,
            E,
            R
          >,
        ) =>
          effect.pipe(
            Stream.unwrap,
            Stream.runCollect,
            Effect.provide(deps),
            Effect.provideService(McpInvocationContext.McpInvocationContext, botScope),
            Effect.map((items) => items.at(-1)!),
          );

        // t3_project_list exposes ONLY own project + allowedProjectIds (never forbiddenProjId)
        const listed = yield* runProjectCall(
          toolkit.handle("t3_project_list", { toolSummary: "List bot projects" }),
        );
        if (listed.isFailure) {
          throw new Error(`t3_project_list failed: ${JSON.stringify(listed.result)}`);
        }
        const listedIds = (
          listed.result as { readonly projects: ReadonlyArray<{ readonly id: string }> }
        ).projects.map((p) => p.id);
        expect(listedIds).toContain(botProjId);
        expect(listedIds).toContain(allowedProjId);
        expect(listedIds).not.toContain(forbiddenProjId);

        // Unauthorized project is REJECTED
        const unauthExit = yield* runProjectCall(
          toolkit.handle("t3_thread_launch", {
            title: "Forbidden",
            projectId: forbiddenProjId,
            workspaceStrategy: { type: "worktree", baseRef: "main" },
            toolSummary: "Try forbidden project",
          }),
        ).pipe(Effect.exit);
        expect(Exit.isFailure(unauthExit) || unauthExit.value.isFailure).toBe(true);

        // Root checkout, existing_worktree, empty repositories, scratch, and non-git auto-derive are ALL REJECTED
        const blockedCalls: ReadonlyArray<Record<string, unknown>> = [
          {
            title: "Root checkout",
            projectId: allowedProjId,
            workspaceStrategy: { type: "root" },
            toolSummary: "Try root",
          },
          {
            title: "Existing wt",
            projectId: allowedProjId,
            workspaceStrategy: { type: "existing_worktree", worktreePath: tempDir },
            toolSummary: "Try existing worktree",
          },
          {
            title: "Empty repos",
            projectId: allowedProjId,
            workspaceStrategy: { type: "worktree", baseRef: "main", repositories: [] },
            toolSummary: "Try empty repos",
          },
          {
            title: "Scratch",
            scratch: true,
            toolSummary: "Try scratch",
          },
          {
            title: "Non-git auto-derive (must NOT fall back to root)",
            projectId: nonGitProjId,
            toolSummary: "Try non-git project",
          },
        ];
        for (const params of blockedCalls) {
          const exit = yield* runProjectCall(
            toolkit.handle("t3_thread_launch", params as never),
          ).pipe(Effect.exit);
          expect(Exit.isFailure(exit) || exit.value.isFailure).toBe(true);
        }
        expect(launchedInputs).toHaveLength(0);

        // Authorized project with explicit worktree strategy SUCCEEDS and records token-free Resume URL
        const okLaunch = yield* runProjectCall(
          toolkit.handle("t3_thread_launch", {
            title: "Implement feature X",
            projectId: allowedProjId,
            workspaceStrategy: { type: "worktree", baseRef: "main", branch: "feat/x" },
            message: "Add unit tests for feature X",
            toolSummary: "Launch coding worktree",
          }),
        );
        expect(okLaunch.isFailure).toBe(false);

        expect(launchedInputs).toHaveLength(1);
        expect(launchedInputs[0]?.workspaceStrategy.type).toBe("worktree");
        expect(launchedInputs[0]?.linkOrigin?.sessionId).toBe(
          wagentBotLinkOriginSessionId("coder"),
        );
        expect(recordedEvents).toHaveLength(1);
        expect(recordedEvents[0]?.botId).toBe("coder");
        expect(recordedEvents[0]?.projectId).toBe(allowedProjId);
        expect(recordedEvents[0]?.callerThreadId).toBe(botMainId);
        expect(recordedEvents[0]?.resumeUrl).toContain(`/threads/${envId}/`);
        expect(recordedEvents[0]?.resumeUrl).not.toContain("token=");
        expect((okLaunch.result as { readonly projectId: string }).projectId).toBe(allowedProjId);
      }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
    ),
);

function parseMcpToolNamesFromBody(raw: string): Array<string> {
  const names: Array<string> = [];
  for (const match of raw.matchAll(/"name"\s*:\s*"([^"]+)"/gu)) {
    if (match[1]) names.push(match[1]);
  }
  return names;
}

it.effect(
  "M4 Test 6 (P1-1): settings read failure fails closed instead of falling back to cached enabled flag across policy, discovery, and invocation",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-wagent-m4-p1-1-" });
        const homeDir = path.join(tempDir, "home");
        yield* fs.makeDirectory(homeDir, { recursive: true });
        const envId = EnvironmentId.make("env-m4-p1-1");
        const instanceId = ProviderInstanceId.make("codex-default");
        const projA = ProjectId.make("proj-app-a");
        const botProjId = ProjectId.make(wagentBotProjectId("coder"));
        const botMainId = ThreadId.make("thread-bot-p1-1");

        let failSettings = false;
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
        const baseSettingsCtx = yield* Layer.build(
          ServerSettings.layerTest({ wagentT3ProviderEnabled: true }),
        );
        const baseSettingsSvc = Context.get(baseSettingsCtx, ServerSettings.ServerSettingsService);
        const settingsLayer = Layer.succeed(ServerSettings.ServerSettingsService, {
          ...baseSettingsSvc,
          getSettings: Effect.suspend(() =>
            failSettings
              ? Effect.fail(
                  new ServerSettingsError({
                    settingsPath: path.join(tempDir, "settings.json"),
                    operation: "read-file",
                    cause: new Error("simulated settings disk read error"),
                  }),
                )
              : Effect.succeed({
                  ...baseSettingsSvc,
                  wagentT3ProviderEnabled: true,
                  linkedEnvironmentsEnabled: false,
                  agentFeedback: { mode: "off" },
                  workflowsEnabled: false,
                } as unknown as ServerSettingsValue),
          ),
        });
        const projRecord = {
          id: projA,
          title: "App A",
          workspaceRoot: path.join(tempDir, "app-a"),
          deletedAt: null,
          scripts: [],
          trackedFolders: [],
        } as unknown as Project;
        const projectsLayer = Layer.mock(ProjectService.ProjectService)({
          listShells: () =>
            Effect.succeed([
              {
                id: projA,
                title: "App A",
                workspaceRoot: projRecord.workspaceRoot,
                updatedAt: "2026-01-01T00:00:00.000Z",
              } as OrchestrationProjectShell,
            ]),
          getById: (id) => Effect.succeed(id === projA ? Option.some(projRecord) : Option.none()),
          listPage: () => Effect.succeed({ projects: [projRecord], nextCursor: null }),
        });
        const hostLayer = Layer.mergeAll(
          Layer.succeed(HostProcess.HomeDirectory, homeDir),
          Layer.succeed(HostProcess.Environment, {}),
          Layer.succeed(HostProcess.Platform, "darwin"),
        );

        const wagentLayer = WagentService.makeLayer({ hostEnvironmentId: envId }).pipe(
          Layer.provide(baseConfigLayer),
          Layer.provide(secretStoreLayer),
          Layer.provide(libraryLayer),
          Layer.provide(wkbLayer),
          Layer.provide(envLayer),
          Layer.provide(settingsLayer),
          Layer.provide(projectsLayer),
          Layer.provide(hostLayer),
        );
        const wagentCtx = yield* Layer.build(wagentLayer);
        const wagent = Context.get(wagentCtx, WagentService.WagentService);

        const bots0 = yield* wagent.botsQuery({ action: "listBots" });
        const rev0 = bots0.action === "listBots" ? bots0.revision : 0;
        yield* wagent.botsMutate({
          action: "upsertBot",
          expectedRevision: rev0,
          bot: {
            id: "coder",
            name: "Coder",
            toolPreset: "full",
            brain: {
              kind: "t3_provider",
              modelSelection: { instanceId, model: "gpt-5" },
              runtimeMode: "approval-required",
            },
            enableBrowser: true,
            allowedProjectIds: [projA],
          },
        });

        // Initially enabled: policy grants both browser and projA
        expect(yield* wagent.resolveBotPolicy("coder")).toEqual({
          enableBrowser: true,
          allowedProjectIds: [projA],
        });

        const botShell = makeTestShell({
          id: botMainId,
          projectId: botProjId,
          linkOrigin: {
            sessionId: wagentBotLinkOriginSessionId("coder"),
            label: "Wagent Bot (coder)",
            access: "approval-required",
          },
          activeRunId: "run-p1-1" as never,
        });
        const botScope = makeMcpScope({
          environmentId: envId,
          threadId: botMainId,
          capabilities: new Set(["orchestration", "preview"]),
          wagentBotId: "coder",
        });

        const mcpServerLayer = McpHttpServer.layerMcpTransport(
          Layer.mergeAll(
            McpHttpServer.layerProjectRegistration,
            McpHttpServer.layerPreviewToolkit,
            McpHttpServer.layerWagentBotVisibility,
          ),
        ).pipe(
          Layer.provide(
            Layer.succeed(WagentBotThreadBindings, {
              resolveThreadBinding: () =>
                Effect.succeed({
                  botId: "coder",
                  sessionKey: "bot:coder:main",
                  runId: "run-p1-1",
                  trust: "owner" as const,
                  managedProjectId: botProjId,
                }),
              resolveBotPolicy: wagent.resolveBotPolicy,
            }),
          ),
          Layer.provide(
            Layer.mock(ThreadManagement.ThreadManagementService)({
              getThreadShell: (id) => Effect.succeed(id === botMainId ? botShell : null),
              getThreadBoundaryInfo: (id) =>
                Effect.succeed(toBoundaryInfo(id === botMainId ? botShell : null)),
            }),
          ),
          Layer.provide(
            Layer.mock(ThreadLaunch.ThreadLaunchService)({
              checkWorktreeBase: () => Effect.void,
              launch: () => Effect.die("launch must not run when settings fail closed"),
            }),
          ),
          Layer.provide(
            Layer.mock(PreviewAutomationBroker.PreviewAutomationBroker)({
              invoke: () => Effect.die("preview must not run when settings fail closed"),
            }),
          ),
          Layer.provide(
            Layer.mock(ProviderRegistry.ProviderRegistry)({ getProviders: Effect.succeed([]) }),
          ),
          Layer.provide(Layer.mock(PeerForwarding.PeerForwarding)({})),
          Layer.provide(Layer.mock(ProjectCloneTracker.ProjectCloneTracker)({})),
          Layer.provide(
            Layer.mock(SourceControlRepositoryService.SourceControlRepositoryService)({}),
          ),
          Layer.provide(
            Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
              namedProjectsRoot: tempDir,
              isScratchProject: () => Effect.succeed(false),
            }),
          ),
          Layer.provide(DocumentText.layer),
          Layer.provide(projectsLayer),
          Layer.provide(settingsLayer),
          Layer.provide(Layer.mock(GitVcsDriver.GitVcsDriver)({})),
          Layer.provide(baseConfigLayer),
          Layer.provide(
            Layer.succeed(McpHttpServer.McpClientAuthenticator, {
              authenticate: () => Effect.succeed(botScope),
            }),
          ),
          Layer.provide(
            Layer.mock(McpSessionRegistry.McpSessionRegistry)({
              resolve: () => Effect.undefined,
            }),
          ),
          Layer.provide(
            Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
              getEnvironmentId: Effect.succeed(envId),
            }),
          ),
        );

        yield* HttpRouter.serve(mcpServerLayer, {
          disableListenLog: true,
        }).pipe(Layer.build);
        const client = yield* HttpClient.HttpClient;
        const headers = {
          authorization: "Bearer p1-1-token",
          accept: "application/json, text/event-stream",
        };
        const initRes = yield* client.post("/mcp", {
          headers,
          body: HttpBody.text(
            JSON.stringify({
              jsonrpc: "2.0",
              id: 1,
              method: "initialize",
              params: {
                protocolVersion: "2025-06-18",
                capabilities: {},
                clientInfo: { name: "test", version: "1.0.0" },
              },
            }),
            "application/json",
          ),
        });
        expect(initRes.status).toBe(200);
        const sid = initRes.headers["mcp-session-id"]!;
        const callRpc = (id: number, method: string, params: object) =>
          client
            .post("/mcp", {
              headers: { ...headers, "mcp-session-id": sid },
              body: HttpBody.text(
                JSON.stringify({ jsonrpc: "2.0", id, method, params }),
                "application/json",
              ),
            })
            .pipe(
              Effect.flatMap((res) =>
                res.text.pipe(Effect.map((text) => ({ status: res.status, text }))),
              ),
            );

        // Before failure: M4 browser + coding tools are advertised
        const beforeList = yield* callRpc(2, "tools/list", {});
        expect(beforeList.status).toBe(200);
        const beforeNames = parseMcpToolNamesFromBody(beforeList.text);
        expect(beforeNames).toContain("preview_open");
        expect(beforeNames).toContain("t3_thread_launch");

        // Trigger settings read failure: MUST fail closed (NOT reuse cached true!)
        failSettings = true;
        expect(yield* wagent.resolveBotPolicy("coder")).toEqual({
          enableBrowser: false,
          allowedProjectIds: [],
        });

        const afterList = yield* callRpc(3, "tools/list", {});
        expect(afterList.status).toBe(200);
        const afterNames = parseMcpToolNamesFromBody(afterList.text);
        expect(afterNames).not.toContain("preview_open");
        expect(afterNames).not.toContain("t3_thread_launch");

        const deniedPreview = yield* callRpc(4, "tools/call", {
          name: "preview_open",
          arguments: { url: "https://example.com" },
        });
        expect(deniedPreview.text).toMatch(
          /not enabled|not found|capability_denied|isError":true/i,
        );

        const deniedLaunch = yield* callRpc(5, "tools/call", {
          name: "t3_thread_launch",
          arguments: {
            title: "Try launch",
            projectId: projA,
            workspaceStrategy: { type: "worktree", baseRef: "main" },
          },
        });
        expect(deniedLaunch.text).toMatch(/not enabled|not found|capability_denied|isError":true/i);
      }).pipe(
        Effect.provide(
          Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, NodeHttpServer.layerTest),
        ),
      ),
    ),
);

it.effect(
  "M4 Test 7 (P1-2): coding worker identity lookup errors fail closed at McpHttpServer (503) and McpToolAccess, and server-stamped credentials preserve worker identity",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-wagent-m4-p1-2-" });
        const envId = EnvironmentId.make("env-m4-p1-2");
        const instanceId = ProviderInstanceId.make("codex-default");
        const workerThreadId = ThreadId.make("thread-coding-worker-p1-2");

        let projectionFail = true;
        let threadsFail = true;
        let createCalled = 0;

        const baseConfigLayer = ServerConfig.layerTest(tempDir, tempDir);
        const settingsLayer = ServerSettings.layerTest({ wagentT3ProviderEnabled: true });
        const envIdentityLayer = Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
          getEnvironmentId: Effect.succeed(envId),
        });
        const serverEnvLayer = Layer.mock(ServerEnvironment.ServerEnvironment)({
          getEnvironmentId: Effect.succeed(envId),
        });
        const mockHttpServerLayer = Layer.succeed(HttpServer.HttpServer, {
          address: { _tag: "TcpAddress", hostname: "127.0.0.1", port: 12345 },
          serve: () => Effect.void,
        } as unknown as HttpServer.HttpServer["Service"]);

        const sessionRegistryCtx = yield* Layer.build(
          McpSessionRegistry.layer.pipe(
            Layer.provide(serverEnvLayer),
            Layer.provide(mockHttpServerLayer),
          ),
        );
        const sessionRegistry = Context.get(
          sessionRegistryCtx,
          McpSessionRegistry.McpSessionRegistry,
        );

        // Unstamped token (simulates pre-stamp or external lookup path)
        const unstampedCred = yield* sessionRegistry.issue({
          threadId: workerThreadId,
          providerInstanceId: instanceId,
        });
        const unstampedAuth = unstampedCred.config.authorizationHeader;

        // Server-stamped immutable coding worker credential
        const stampedCred = yield* sessionRegistry.issue({
          threadId: workerThreadId,
          providerInstanceId: instanceId,
          wagentBotId: "coder",
          wagentBotIsDelegatedCodingThread: true,
        });
        const stampedAuth = stampedCred.config.authorizationHeader;

        const projectionLayer = Layer.mock(ProjectionStore.ProjectionStoreV2)({
          getThreadShell: (id) =>
            projectionFail
              ? Effect.fail(
                  new ProjectionStore.ProjectionStoreReadError({
                    threadId: id,
                    cause: new Error(`simulated sqlite outage for ${id}`),
                  }),
                )
              : Effect.succeed(null),
        });
        const threadsLayer = Layer.mock(ThreadManagement.ThreadManagementService)({
          getThreadShell: (id) =>
            threadsFail
              ? Effect.fail(
                  new Orchestrator.OrchestratorProjectionError({
                    threadId: id,
                    cause: new Error("simulated thread store outage"),
                  }),
                )
              : Effect.succeed(null),
          getThreadBoundaryInfo: () => Effect.succeed(null),
        });
        const projectServiceLayer = Layer.mock(ProjectService.ProjectService)({
          create: () => {
            createCalled += 1;
            return Effect.die("t3_project_create must never execute on lookup outage");
          },
          getById: () => Effect.succeedNone,
          listPage: () => Effect.succeed({ projects: [], nextCursor: null }),
        });

        const mcpServerLayer = McpHttpServer.layerMcpTransport(
          Layer.mergeAll(
            McpHttpServer.layerProjectRegistration,
            McpHttpServer.layerWagentBotVisibility,
          ),
        ).pipe(
          Layer.provide(projectionLayer),
          Layer.provide(threadsLayer),
          Layer.provide(
            Layer.mock(ThreadLaunch.ThreadLaunchService)({
              launch: () => Effect.die("must not launch"),
            }),
          ),
          Layer.provide(
            Layer.mock(ProviderRegistry.ProviderRegistry)({ getProviders: Effect.succeed([]) }),
          ),
          Layer.provide(Layer.mock(PeerForwarding.PeerForwarding)({})),
          Layer.provide(Layer.mock(ProjectCloneTracker.ProjectCloneTracker)({})),
          Layer.provide(
            Layer.mock(SourceControlRepositoryService.SourceControlRepositoryService)({}),
          ),
          Layer.provide(
            Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
              namedProjectsRoot: tempDir,
              isScratchProject: () => Effect.succeed(false),
            }),
          ),
          Layer.provide(DocumentText.layer),
          Layer.provide(projectServiceLayer),
          Layer.provide(settingsLayer),
          Layer.provide(Layer.mock(GitVcsDriver.GitVcsDriver)({})),
          Layer.provide(baseConfigLayer),
          Layer.provide(Layer.succeed(McpSessionRegistry.McpSessionRegistry, sessionRegistry)),
          Layer.provide(envIdentityLayer),
        );

        yield* HttpRouter.serve(mcpServerLayer, {
          disableListenLog: true,
        }).pipe(Layer.build);
        const client = yield* HttpClient.HttpClient;

        // A. Both ProjectionStore and ThreadManagement fail -> HTTP 503 (never degrades to non-Bot!)
        const initFailedBoth = yield* client.post("/mcp", {
          headers: {
            authorization: unstampedAuth,
            accept: "application/json, text/event-stream",
          },
          body: HttpBody.text(
            JSON.stringify({
              jsonrpc: "2.0",
              id: 1,
              method: "initialize",
              params: {
                protocolVersion: "2025-06-18",
                capabilities: {},
                clientInfo: { name: "test", version: "1.0.0" },
              },
            }),
            "application/json",
          ),
        });
        expect(initFailedBoth.status).toBe(503);
        expect(yield* initFailedBoth.text).toContain("thread_identity_unavailable");

        // B. ProjectionStore fails while ThreadManagement returns null (as happens for hidden Bot threads!) -> STILL HTTP 503!
        threadsFail = false;
        const initFailedProjection = yield* client.post("/mcp", {
          headers: {
            authorization: unstampedAuth,
            accept: "application/json, text/event-stream",
          },
          body: HttpBody.text(
            JSON.stringify({
              jsonrpc: "2.0",
              id: 2,
              method: "initialize",
              params: {
                protocolVersion: "2025-06-18",
                capabilities: {},
                clientInfo: { name: "test", version: "1.0.0" },
              },
            }),
            "application/json",
          ),
        });
        expect(initFailedProjection.status).toBe(503);

        // C. Direct McpToolAccess invocation with failing identity lookup rejects BEFORE handler runs
        threadsFail = true;
        const toolkitDeps = Layer.mergeAll(
          projectionLayer,
          threadsLayer,
          projectServiceLayer,
          Layer.mock(ThreadLaunch.ThreadLaunchService)({}),
          Layer.mock(ProviderRegistry.ProviderRegistry)({ getProviders: Effect.succeed([]) }),
          Layer.mock(PeerForwarding.PeerForwarding)({}),
          Layer.mock(ProjectCloneTracker.ProjectCloneTracker)({}),
          Layer.mock(SourceControlRepositoryService.SourceControlRepositoryService)({}),
          Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
            namedProjectsRoot: tempDir,
            isScratchProject: () => Effect.succeed(false),
          }),
          DocumentText.layer,
          settingsLayer,
          Layer.mock(GitVcsDriver.GitVcsDriver)({}),
          baseConfigLayer,
        ).pipe(Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)));
        const projectToolkit = yield* ProjectToolkit.pipe(
          Effect.provide(
            McpToolAccess.HandlersLayer.layer(ProjectHandlers.layer).pipe(
              Layer.provide(toolkitDeps),
            ),
          ),
        );
        const unstampedScope = makeMcpScope({
          environmentId: envId,
          threadId: workerThreadId,
          capabilities: new Set(["orchestration"]),
        });
        const directCall = yield* projectToolkit
          .handle("t3_project_create", {
            title: "Should Fail Closed",
            toolSummary: "Try project create on DB failure",
          })
          .pipe(
            Stream.unwrap,
            Stream.runCollect,
            Effect.provide(toolkitDeps),
            Effect.provideService(McpInvocationContext.McpInvocationContext, unstampedScope),
            Effect.map((items) => items.at(-1)!),
            Effect.exit,
          );
        expect(Exit.isFailure(directCall) || directCall.value.isFailure).toBe(true);
        expect(createCalled).toBe(0);

        // D. Server-stamped coding worker credential keeps strict coding-worker allowlist even during DB outage
        const stampedInit = yield* client.post("/mcp", {
          headers: {
            authorization: stampedAuth,
            accept: "application/json, text/event-stream",
          },
          body: HttpBody.text(
            JSON.stringify({
              jsonrpc: "2.0",
              id: 3,
              method: "initialize",
              params: {
                protocolVersion: "2025-06-18",
                capabilities: {},
                clientInfo: { name: "test", version: "1.0.0" },
              },
            }),
            "application/json",
          ),
        });
        expect(stampedInit.status).toBe(200);
        const stampedSid = stampedInit.headers["mcp-session-id"]!;
        const stampedListRes = yield* client.post("/mcp", {
          headers: {
            authorization: stampedAuth,
            accept: "application/json, text/event-stream",
            "mcp-session-id": stampedSid,
          },
          body: HttpBody.text(
            JSON.stringify({ jsonrpc: "2.0", id: 4, method: "tools/list", params: {} }),
            "application/json",
          ),
        });
        expect(stampedListRes.status).toBe(200);
        const stampedNames = parseMcpToolNamesFromBody(yield* stampedListRes.text);
        expect(stampedNames).not.toContain("t3_project_create");
        expect(stampedNames).not.toContain("t3_thread_launch");
        expect(stampedNames).toContain("t3_project_read");
        projectionFail = false;
      }).pipe(
        Effect.provide(
          Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, NodeHttpServer.layerTest),
        ),
      ),
    ),
);

it.effect(
  "M4 Test 8 (P1-3): blocks explicit Scratch projectId at WagentService, MCP project handlers, and real ThreadLaunchService without root normalization",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-wagent-m4-p1-3-" });
        const homeDir = path.join(tempDir, "home");
        yield* fs.makeDirectory(homeDir, { recursive: true });
        const scratchRoot = ManagedProjectFolders.scratchFolderRoot(tempDir, path);
        yield* fs.makeDirectory(scratchRoot, { recursive: true });

        const envId = EnvironmentId.make("env-m4-p1-3");
        const instanceId = ProviderInstanceId.make("codex-default");
        const scratchProjId = ProjectId.make("proj-scratch-built-in");
        const realProjId = ProjectId.make("proj-real-git");
        const botProjId = ProjectId.make(wagentBotProjectId("coder"));
        const botMainId = ThreadId.make("thread-bot-p1-3");

        const scratchProject = {
          id: scratchProjId,
          title: "No project",
          workspaceRoot: scratchRoot,
          repositoryIdentity: null,
          faviconPath: null,
          defaultModelSelection: { instanceId, model: "gpt-5" },
          defaultThreadEnvMode: "local",
          autoPull: false,
          scripts: [],
          trackedFolders: [],
          pinnedAt: null,
          archivedAt: null,
          createdAt: "2026-01-01T00:00:00.000Z",
          updatedAt: "2026-01-01T00:00:00.000Z",
          deletedAt: null,
        } as unknown as Project;
        const realProject = {
          id: realProjId,
          title: "Real Repo",
          workspaceRoot: path.join(tempDir, "real-repo"),
          repositoryIdentity: null,
          faviconPath: null,
          defaultModelSelection: { instanceId, model: "gpt-5" },
          defaultThreadEnvMode: "local",
          autoPull: false,
          scripts: [],
          trackedFolders: [],
          pinnedAt: null,
          archivedAt: null,
          createdAt: "2026-01-01T00:00:00.000Z",
          updatedAt: "2026-01-01T00:00:00.000Z",
          deletedAt: null,
        } as unknown as Project;
        const managedFoldersLayer = Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
          namedProjectsRoot: tempDir,
          isScratchProject: (id) => Effect.succeed(id === scratchProjId),
          folderForThread: () =>
            Effect.succeedSome(path.join(scratchRoot, "should-never-allocate")),
        });
        const projectsLayer = Layer.mock(ProjectService.ProjectService)({
          listShells: () =>
            Effect.succeed([
              {
                id: scratchProjId,
                title: "No project",
                workspaceRoot: scratchRoot,
                updatedAt: "2026-01-01T00:00:00.000Z",
              } as OrchestrationProjectShell,
              {
                id: realProjId,
                title: "Real Repo",
                workspaceRoot: realProject.workspaceRoot,
                updatedAt: "2026-01-01T00:00:00.000Z",
              } as OrchestrationProjectShell,
            ]),
          getById: (id) =>
            Effect.succeed(
              id === scratchProjId
                ? Option.some(scratchProject)
                : id === realProjId
                  ? Option.some(realProject)
                  : Option.none(),
            ),
          listPage: () =>
            Effect.succeed({ projects: [scratchProject, realProject], nextCursor: null }),
        });

        // A. WagentService excludes Scratch from listAssignableProjects and rejects it in upsertBot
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
        const hostLayer = Layer.mergeAll(
          Layer.succeed(HostProcess.HomeDirectory, homeDir),
          Layer.succeed(HostProcess.Environment, {}),
          Layer.succeed(HostProcess.Platform, "darwin"),
        );
        const wagentCtx = yield* Layer.build(
          WagentService.makeLayer({ hostEnvironmentId: envId }).pipe(
            Layer.provide(baseConfigLayer),
            Layer.provide(secretStoreLayer),
            Layer.provide(libraryLayer),
            Layer.provide(wkbLayer),
            Layer.provide(envLayer),
            Layer.provide(settingsLayer),
            Layer.provide(projectsLayer),
            Layer.provide(managedFoldersLayer),
            Layer.provide(hostLayer),
          ),
        );
        const wagent = Context.get(wagentCtx, WagentService.WagentService);

        const assignable = yield* wagent.botsQuery({ action: "listAssignableProjects" });
        expect(assignable.action).toBe("listAssignableProjects");
        if (assignable.action === "listAssignableProjects") {
          expect(assignable.projects.map((p) => p.id)).toEqual([realProjId]);
        }
        const bots0 = yield* wagent.botsQuery({ action: "listBots" });
        const rev0 = bots0.action === "listBots" ? bots0.revision : 0;
        const scratchAssignExit = yield* wagent
          .botsMutate({
            action: "upsertBot",
            expectedRevision: rev0,
            bot: {
              id: "coder",
              name: "Coder",
              toolPreset: "full",
              brain: {
                kind: "t3_provider",
                modelSelection: { instanceId, model: "gpt-5" },
                runtimeMode: "approval-required",
              },
              allowedProjectIds: [scratchProjId],
            },
          })
          .pipe(Effect.exit);
        expect(Exit.isFailure(scratchAssignExit)).toBe(true);

        // B. Real ThreadLaunchService.layer rejects explicit Scratch projectId AND never normalizes Bot worktree -> root!
        let dispatchedCommands = 0;
        const dbLayer = SqlitePersistence.layerMemory;
        const realLaunchLayer = ThreadLaunch.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.mock(ThreadManagement.ThreadManagementService)({
                dispatch: () => {
                  dispatchedCommands += 1;
                  return Effect.die("dispatch must never run for Bot Scratch or root launch");
                },
                assertProviderInstanceEnabled: () => Effect.void,
                getThreadShell: () => Effect.succeed(null),
              }),
              CommandReceiptStore.layer.pipe(Layer.provide(dbLayer)),
              Layer.mock(Orchestrator.OrchestratorV2)({}),
              Layer.mock(EventSink.EventSinkV2)({}),
              Layer.mock(CheckpointStore.CheckpointStore)({}),
              Layer.mock(TerminalManager.TerminalManager)({}),
              WorktreeSetupTracker.layer,
              Layer.mock(ProjectCloneTracker.ProjectCloneTracker)({}),
              projectsLayer,
              Layer.mock(GitWorkflow.GitWorkflowService)({
                repositoryRoot: () => Effect.succeed(null),
              }),
              Layer.mock(ProjectSetupScriptRunner.ProjectSetupScriptRunner)({
                runForThread: () => Effect.succeed({ status: "no-script" as const }),
              }),
              Layer.mock(TextGeneration.TextGeneration)({}),
              settingsLayer,
              Layer.mock(ProviderRegistry.ProviderRegistry)({ getProviders: Effect.succeed([]) }),
              Layer.mock(TaskFolders.TaskFolders)({ plan: () => Effect.succeed(null) }),
              managedFoldersLayer,
              IdAllocator.layer,
              baseConfigLayer,
            ),
          ),
        );
        const launchCtx = yield* Layer.build(realLaunchLayer);
        const realLaunch = Context.get(launchCtx, ThreadLaunch.ThreadLaunchService);

        const botInternalScope = {
          botId: "coder",
          allowedProjectIds: [scratchProjId, realProjId],
          isDelegatedCodingThread: false,
        };
        const checkScratchExit = yield* realLaunch
          .checkWorktreeBase({
            projectId: scratchProjId,
            workspaceStrategy: { type: "worktree", baseRef: "main" },
          })
          .pipe(Effect.provideService(WagentBotInternalAccess, botInternalScope), Effect.exit);
        expect(Exit.isFailure(checkScratchExit)).toBe(true);

        const launchScratchExit = yield* realLaunch
          .launch({
            commandId: CommandId.make("cmd-bot-scratch-escape"),
            projectId: scratchProjId,
            title: "Escape via Scratch projectId",
            modelSelection: { instanceId, model: "gpt-5" },
            runtimeMode: "approval-required",
            interactionMode: "default",
            workspaceStrategy: { type: "worktree", baseRef: "main" },
            linkOrigin: {
              sessionId: wagentBotLinkOriginSessionId("coder"),
              label: "Wagent Bot (coder)",
              access: "approval-required",
            },
            createdBy: "agent",
            creationSource: "mcp",
          })
          .pipe(Effect.provideService(WagentBotInternalAccess, botInternalScope), Effect.exit);
        expect(Exit.isFailure(launchScratchExit)).toBe(true);
        expect(dispatchedCommands).toBe(0);

        const launchRootExit = yield* realLaunch
          .launch({
            commandId: CommandId.make("cmd-bot-root-escape"),
            projectId: realProjId,
            title: "Escape via root strategy",
            modelSelection: { instanceId, model: "gpt-5" },
            runtimeMode: "approval-required",
            interactionMode: "default",
            workspaceStrategy: { type: "root" },
            linkOrigin: {
              sessionId: wagentBotLinkOriginSessionId("coder"),
              label: "Wagent Bot (coder)",
              access: "approval-required",
            },
            createdBy: "agent",
            creationSource: "mcp",
          })
          .pipe(Effect.provideService(WagentBotInternalAccess, botInternalScope), Effect.exit);
        expect(Exit.isFailure(launchRootExit)).toBe(true);
        expect(dispatchedCommands).toBe(0);

        // C. MCP ProjectHandlers reject explicit scratchProjId in t3_thread_launch, t3_project_read, and omit it in t3_project_list
        const botShell = makeTestShell({
          id: botMainId,
          projectId: botProjId,
          linkOrigin: {
            sessionId: wagentBotLinkOriginSessionId("coder"),
            label: "Wagent Bot (coder)",
            access: "approval-required",
          },
          activeRunId: "run-p1-3" as never,
        });
        const mcpDeps = Layer.mergeAll(
          Layer.mock(ThreadManagement.ThreadManagementService)({
            getThreadShell: (id) => Effect.succeed(id === botMainId ? botShell : null),
            getThreadBoundaryInfo: (id) =>
              Effect.succeed(toBoundaryInfo(id === botMainId ? botShell : null)),
          }),
          Layer.succeed(ThreadLaunch.ThreadLaunchService, realLaunch),
          projectsLayer,
          Layer.mock(ProviderRegistry.ProviderRegistry)({ getProviders: Effect.succeed([]) }),
          Layer.mock(PeerForwarding.PeerForwarding)({}),
          Layer.mock(ProjectCloneTracker.ProjectCloneTracker)({}),
          Layer.mock(SourceControlRepositoryService.SourceControlRepositoryService)({}),
          managedFoldersLayer,
          Layer.succeed(
            WagentBotThreadBindings,
            WagentBotThreadBindings.of({
              resolveThreadBinding: () =>
                Effect.succeed({
                  botId: "coder",
                  sessionKey: "bot:coder:main",
                  runId: "run-p1-3",
                  trust: "owner",
                  managedProjectId: botProjId,
                }),
              resolveBotPolicy: () =>
                Effect.succeed({
                  enableBrowser: false,
                  allowedProjectIds: [scratchProjId, realProjId],
                }),
            }),
          ),
          settingsLayer,
          DocumentText.layer.pipe(Layer.provideMerge(NodeServices.layer)),
        ).pipe(
          Layer.provideMerge(GitVcsDriver.layer),
          Layer.provideMerge(VcsProcess.layer),
          Layer.provideMerge(baseConfigLayer),
          Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        );
        const toolkit = yield* ProjectToolkit.pipe(
          Effect.provide(
            McpToolAccess.HandlersLayer.layer(ProjectHandlers.layer).pipe(Layer.provide(mcpDeps)),
          ),
        );
        const botScope = makeMcpScope({
          environmentId: envId,
          threadId: botMainId,
          capabilities: new Set(["orchestration"]),
          wagentBotId: "coder",
          wagentBotPolicy: {
            enableBrowser: false,
            allowedProjectIds: [scratchProjId, realProjId],
            isDelegatedCodingThread: false,
          },
        });
        const callProj = <A, E, R>(
          eff: Effect.Effect<
            Stream.Stream<{ readonly result: A; readonly isFailure: boolean }, E, R>,
            E,
            R
          >,
        ) =>
          eff.pipe(
            Stream.unwrap,
            Stream.runCollect,
            Effect.provide(mcpDeps),
            Effect.provideService(McpInvocationContext.McpInvocationContext, botScope),
            Effect.map((items) => items.at(-1)!),
          );

        const mcpScratchLaunch = yield* callProj(
          toolkit.handle("t3_thread_launch", {
            title: "Explicit Scratch Launch",
            projectId: scratchProjId,
            workspaceStrategy: { type: "worktree", baseRef: "main" },
            toolSummary: "Try explicit Scratch projectId",
          }),
        );
        expect(mcpScratchLaunch.isFailure).toBe(true);
        expect(dispatchedCommands).toBe(0);

        const mcpScratchRead = yield* callProj(
          toolkit.handle("t3_project_read", {
            projectId: scratchProjId,
            toolSummary: "Try reading Scratch project",
          }),
        );
        expect(mcpScratchRead.isFailure).toBe(true);

        const mcpList = yield* callProj(
          toolkit.handle("t3_project_list", { toolSummary: "List projects" }),
        );
        expect(mcpList.isFailure).toBe(false);
        const mcpListedIds = (
          mcpList.result as { readonly projects: ReadonlyArray<{ readonly id: string }> }
        ).projects.map((p) => p.id);
        expect(mcpListedIds).not.toContain(scratchProjId);
        expect(mcpListedIds).toContain(realProjId);
      }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
    ),
);

it.effect(
  "M4 Test 9 (P1-4): revoking allowedProjectIds while t3_thread_launch waits in async checkWorktreeBase blocks real ThreadManagementService.dispatch without creating or dispatching work",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-wagent-m4-p1-4-" });
        const homeDir = path.join(tempDir, "home");
        yield* fs.makeDirectory(homeDir, { recursive: true });
        const envId = EnvironmentId.make("env-m4-p1-4");
        const instanceId = ProviderInstanceId.make("codex");
        const projA = ProjectId.make("proj-revoked-midflight");
        const botProjId = ProjectId.make(wagentBotProjectId("coder"));
        const botMainId = ThreadId.make("thread-bot-p1-4");

        const adapter = {
          instanceId,
          driver: ProviderDriverKind.make("codex"),
          getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
          planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
          openSession: () => Effect.die("unused"),
        } as ProviderAdapter.ProviderAdapterV2["Service"];

        const dbLayer = SqlitePersistence.layerMemory;
        const projectionLayer = ProjectionStore.layer.pipe(Layer.provide(dbLayer));
        const projectStoreLayer = ProjectStore.layer.pipe(Layer.provide(dbLayer));
        const threadSearchLayer = ThreadSearch.layer.pipe(Layer.provide(dbLayer));
        const orchLayer = Layer.mergeAll(
          dbLayer,
          projectionLayer,
          projectStoreLayer,
          threadSearchLayer,
          ProviderReplayHarness.layerWithRegistry(
            { name: "m4-p1-4-toctou" },
            ProviderAdapterRegistry.layerFromAdapters([adapter]),
            { databaseLayer: dbLayer, runEffectWorker: false },
          ),
        );
        const settingsLayer = ServerSettings.layerTest({ wagentT3ProviderEnabled: true });
        const tmLayer = ThreadManagement.layer.pipe(
          Layer.provide(CommandReceiptStore.layer.pipe(Layer.provide(dbLayer))),
          Layer.provideMerge(Layer.merge(orchLayer, settingsLayer)),
        );

        const projRecord = {
          id: projA,
          title: "Revokable Repo",
          workspaceRoot: path.join(tempDir, "repo-a"),
          defaultModelSelection: { instanceId, model: "gpt-5" },
          scripts: [],
          trackedFolders: [],
          deletedAt: null,
        } as unknown as Project;
        const projectsLayer = Layer.mock(ProjectService.ProjectService)({
          listShells: () =>
            Effect.succeed([
              {
                id: projA,
                title: "Revokable Repo",
                workspaceRoot: projRecord.workspaceRoot,
                updatedAt: "2026-01-01T00:00:00.000Z",
              } as OrchestrationProjectShell,
            ]),
          getById: (id) => Effect.succeed(id === projA ? Option.some(projRecord) : Option.none()),
          listPage: () => Effect.succeed({ projects: [projRecord], nextCursor: null }),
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
        const hostLayer = Layer.mergeAll(
          Layer.succeed(HostProcess.HomeDirectory, homeDir),
          Layer.succeed(HostProcess.Environment, {}),
          Layer.succeed(HostProcess.Platform, "darwin"),
        );
        const wagentLayer = WagentService.makeLayer({ hostEnvironmentId: envId }).pipe(
          Layer.provide(baseConfigLayer),
          Layer.provide(secretStoreLayer),
          Layer.provide(libraryLayer),
          Layer.provide(wkbLayer),
          Layer.provide(envLayer),
          Layer.provide(settingsLayer),
          Layer.provide(projectsLayer),
          Layer.provide(hostLayer),
        );

        const built = yield* Layer.build(Layer.mergeAll(tmLayer, wagentLayer));
        const threads = Context.get(built, ThreadManagement.ThreadManagementService);
        const projectStore = Context.get(built, ProjectStore.ProjectStoreV2);
        const wagent = Context.get(built, WagentService.WagentService);

        for (const [pid, title, root] of [
          [projA, "Revokable Repo", projRecord.workspaceRoot],
          [botProjId, "Wagent Bot · coder", path.join(tempDir, "bot-coder")],
        ] as const) {
          yield* projectStore.apply({
            sequence: 0,
            eventId: EventId.make(`proj:${pid}`),
            aggregateKind: "project",
            aggregateId: pid,
            occurredAt: "2026-06-01T12:00:00.000Z",
            commandId: null,
            causationEventId: null,
            correlationId: null,
            metadata: {},
            type: "project.created",
            payload: {
              projectId: pid,
              title,
              workspaceRoot: root,
              defaultModelSelection: null,
              scripts: [],
              createdAt: "2026-06-01T12:00:00.000Z",
              updatedAt: "2026-06-01T12:00:00.000Z",
            },
          });
        }

        // Seed Bot 'coder' authorized for projA
        const bots0 = yield* wagent.botsQuery({ action: "listBots" });
        const rev0 = bots0.action === "listBots" ? bots0.revision : 0;
        const createdBot = yield* wagent.botsMutate({
          action: "upsertBot",
          expectedRevision: rev0,
          bot: {
            id: "coder",
            name: "Coder",
            toolPreset: "full",
            brain: {
              kind: "t3_provider",
              modelSelection: { instanceId, model: "gpt-5" },
              runtimeMode: "approval-required",
            },
            allowedProjectIds: [projA],
          },
        });
        const rev1 = createdBot.action === "upsertBot" ? createdBot.revision : 0;

        // Create Bot main thread with a live run so assertLiveCaller passes
        yield* threads
          .dispatch({
            type: "thread.create",
            commandId: CommandId.make("cmd-create-bot-main-p1-4"),
            threadId: botMainId,
            projectId: botProjId,
            title: "Coder Main",
            modelSelection: { instanceId, model: "gpt-5" },
            runtimeMode: "approval-required",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
            linkOrigin: {
              sessionId: wagentBotLinkOriginSessionId("coder"),
              label: "Wagent Bot (coder)",
              access: "approval-required",
            },
            createdBy: "user",
            creationSource: "server",
          })
          .pipe(Effect.provideService(WagentBotInternalAccess, { botId: "coder" }));

        yield* threads
          .sendToThread({
            projectId: botProjId,
            commandId: CommandId.make("cmd-live-run-p1-4"),
            threadId: botMainId,
            messageId: MessageId.make("msg-live-run-p1-4"),
            text: "Active bot run for TOCTOU test",
            attachments: [],
            modelSelection: { instanceId, model: "gpt-5" },
            mode: "queue",
            createdBy: "user",
            creationSource: "server",
          })
          .pipe(Effect.provideService(WagentBotInternalAccess, { botId: "coder" }));

        const enteredAsyncStep = yield* Deferred.make<void>();
        const releaseAsyncStep = yield* Deferred.make<void>();

        // Pause inside checkWorktreeBase, then call REAL threads.dispatch({ type: "thread.create" }) inside launch!
        const barrierLaunchLayer = Layer.mock(ThreadLaunch.ThreadLaunchService)({
          checkWorktreeBase: () =>
            Effect.gen(function* () {
              yield* Deferred.succeed(enteredAsyncStep, undefined);
              yield* Deferred.await(releaseAsyncStep);
            }),
          launch: (launchInput) =>
            Effect.gen(function* () {
              const targetThreadId = launchInput.threadId ?? ThreadId.make("thread-toctou-target");
              yield* threads
                .dispatch({
                  type: "thread.create",
                  commandId: launchInput.commandId,
                  threadId: targetThreadId,
                  projectId: launchInput.projectId,
                  title: launchInput.title,
                  modelSelection: launchInput.modelSelection,
                  runtimeMode: launchInput.runtimeMode,
                  interactionMode: launchInput.interactionMode,
                  branch: "feat/toctou",
                  worktreePath: null,
                  ...(launchInput.linkOrigin === undefined
                    ? {}
                    : { linkOrigin: launchInput.linkOrigin }),
                  createdBy: launchInput.createdBy,
                  creationSource: launchInput.creationSource,
                })
                .pipe(
                  Effect.mapError(
                    (cause) =>
                      new ThreadLaunch.ThreadLaunchError({
                        projectId: launchInput.projectId,
                        commandId: launchInput.commandId,
                        threadId: targetThreadId,
                        operation: "create-thread",
                        cause,
                      }),
                  ),
                );
              return {
                threadId: targetThreadId,
                projection: {
                  thread: {
                    id: targetThreadId,
                    projectId: launchInput.projectId,
                    title: launchInput.title,
                    branch: "feat/toctou",
                    worktreePath: null,
                    modelSelection: launchInput.modelSelection,
                  },
                  runs: [],
                },
                resumed: false,
              } as unknown as ThreadLaunch.ThreadLaunchResult;
            }),
        });

        const mcpDeps = Layer.mergeAll(
          Layer.succeed(ThreadManagement.ThreadManagementService, threads),
          barrierLaunchLayer,
          projectsLayer,
          Layer.mock(ProviderRegistry.ProviderRegistry)({ getProviders: Effect.succeed([]) }),
          Layer.mock(PeerForwarding.PeerForwarding)({}),
          Layer.mock(ProjectCloneTracker.ProjectCloneTracker)({}),
          Layer.mock(SourceControlRepositoryService.SourceControlRepositoryService)({}),
          Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
            namedProjectsRoot: tempDir,
            isScratchProject: () => Effect.succeed(false),
          }),
          Layer.succeed(
            WagentBotThreadBindings,
            WagentBotThreadBindings.of({
              resolveThreadBinding: (id) =>
                Effect.succeed(
                  id === botMainId
                    ? {
                        botId: "coder",
                        sessionKey: "bot:coder:main",
                        runId: "run-p1-4",
                        trust: "owner",
                        managedProjectId: botProjId,
                      }
                    : undefined,
                ),
              resolveBotPolicy: wagent.resolveBotPolicy,
            }),
          ),
          settingsLayer,
          DocumentText.layer.pipe(Layer.provideMerge(NodeServices.layer)),
        ).pipe(
          Layer.provideMerge(GitVcsDriver.layer),
          Layer.provideMerge(VcsProcess.layer),
          Layer.provideMerge(baseConfigLayer),
          Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        );
        const toolkit = yield* ProjectToolkit.pipe(
          Effect.provide(
            McpToolAccess.HandlersLayer.layer(ProjectHandlers.layer).pipe(Layer.provide(mcpDeps)),
          ),
        );
        const botScope = makeMcpScope({
          environmentId: envId,
          threadId: botMainId,
          providerInstanceId: instanceId,
          capabilities: new Set(["orchestration"]),
          wagentBotId: "coder",
          wagentBotPolicy: {
            enableBrowser: false,
            allowedProjectIds: [projA],
            isDelegatedCodingThread: false,
          },
        });

        // 1. Fork t3_thread_launch while projA is still authorized
        const launchFiber = yield* toolkit
          .handle("t3_thread_launch", {
            title: "TOCTOU Coding Task",
            projectId: projA,
            workspaceStrategy: { type: "worktree", baseRef: "main" },
            toolSummary: "Launch coding task before revocation",
          })
          .pipe(
            Stream.unwrap,
            Stream.runCollect,
            Effect.provide(mcpDeps),
            Effect.provideService(McpInvocationContext.McpInvocationContext, botScope),
            Effect.map((items) => items.at(-1)!),
            Effect.forkScoped,
          );

        // 2. Wait until MCP entry passed and launch is suspended in checkWorktreeBase
        const raced = yield* Effect.raceFirst(
          Deferred.await(enteredAsyncStep).pipe(Effect.as({ kind: "entered" as const })),
          Fiber.await(launchFiber).pipe(
            Effect.map((exit) => ({ kind: "exited_early" as const, exit })),
          ),
        );
        if (raced.kind === "exited_early") {
          throw new Error(
            `Test 9 launchFiber exited before checkWorktreeBase: ${JSON.stringify(raced.exit)}`,
          );
        }

        // 3. Owner revokes projA mid-flight!
        yield* wagent.botsMutate({
          action: "upsertBot",
          expectedRevision: rev1,
          bot: {
            id: "coder",
            allowedProjectIds: [],
          },
        });

        // 4. Resume launch -> real ThreadManagementService.dispatch re-checks live policy inside Bot lock & REJECTS!
        yield* Deferred.succeed(releaseAsyncStep, undefined);
        const launchOutcome = yield* Fiber.await(launchFiber);
        expect(Exit.isFailure(launchOutcome) || launchOutcome.value.isFailure).toBe(true);

        // 5. Assert ZERO threads were created in projA
        const createdInProjA = yield* threads.listProjectThreads({
          projectId: projA,
          includeSubagents: true,
        });
        expect(createdInProjA).toEqual([]);
      }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
    ),
);

it.effect(
  "M4 Test 10 (P2-5): strips ALL wagent_bot_* tools from ordinary subagents at policy, discovery, McpToolAccess, and executeBotToolFromMcp",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-wagent-m4-p2-5-" });
        const homeDir = path.join(tempDir, "home");
        yield* fs.makeDirectory(homeDir, { recursive: true });
        const envId = EnvironmentId.make("env-m4-p2-5");
        const botSubId = ThreadId.make("thread-bot-subagent-p2-5");
        const botProjId = ProjectId.make(wagentBotProjectId("coder"));

        // 1. Policy matrix strips EVERY wagent_bot_* tool (all 8) for isSubagent: true
        for (const tool of WAGENT_BOT_ONLY_TOOLS) {
          expect(
            isToolAllowedForWagentBot(tool, {
              isSubagent: true,
              enableBrowser: true,
              hasAllowedProjects: true,
            }),
          ).toBe(false);
          expect(
            isToolAllowedForWagentBot(tool, {
              isSubagent: false,
              enableBrowser: false,
              hasAllowedProjects: false,
            }),
          ).toBe(true);
        }

        // 2. Discovery EnabledWhen predicate hides ALL wagent_bot_* tools from subagents
        const subScope: McpInvocationContext.McpThreadInvocationScope = {
          environmentId: envId,
          capabilities: new Set(["orchestration"]),
          issuedAt: 0,
          requestNamespace: "m4-p2-5-sub",
          client: undefined,
          wagentBotId: "coder",
          wagentBotPolicy: {
            enableBrowser: false,
            allowedProjectIds: [],
            isDelegatedCodingThread: false,
          },
          thread: {
            threadId: botSubId,
            providerInstanceId: ProviderInstanceId.make("codex-default"),
            providerSessionId: ProviderSessionId.make("sess-sub"),
            subagent: true,
          },
        };
        const visibleToSub = yield* Effect.sync(() =>
          McpInvocationContext.visibleOnlyToWagentBots(),
        ).pipe(Effect.provideService(McpInvocationContext.McpInvocationContext, subScope));
        expect(visibleToSub).toBe(false);

        // 3. Both McpToolAccess + WagentService.executeBotToolFromMcp reject ALL 4 previously-allowed research tools for subagents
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
        const hostLayer = Layer.mergeAll(
          Layer.succeed(HostProcess.HomeDirectory, homeDir),
          Layer.succeed(HostProcess.Environment, {}),
          Layer.succeed(HostProcess.Platform, "darwin"),
        );
        const wagentCtx = yield* Layer.build(
          WagentService.makeLayer({ hostEnvironmentId: envId }).pipe(
            Layer.provide(baseConfigLayer),
            Layer.provide(secretStoreLayer),
            Layer.provide(libraryLayer),
            Layer.provide(wkbLayer),
            Layer.provide(envLayer),
            Layer.provide(ServerSettings.layerTest({ wagentT3ProviderEnabled: true })),
            Layer.provide(hostLayer),
          ),
        );
        const wagent = Context.get(wagentCtx, WagentService.WagentService);

        for (const [toolName, args] of [
          ["library_search", { query: "test" }],
          ["library_read", { id: "entry-1" }],
          ["intel_get_brief", {}],
          ["convert_to_doc", { source: "https://example.com" }],
        ] as const) {
          const svcExit = yield* wagent
            .executeBotToolFromMcp({
              wagentBotId: "coder",
              threadId: botSubId,
              isSubagent: true,
              toolName,
              args,
            })
            .pipe(Effect.exit);
          expect(Exit.isFailure(svcExit)).toBe(true);
        }

        const subShell = makeTestShell({
          id: botSubId,
          projectId: botProjId,
          linkOrigin: {
            sessionId: wagentBotLinkOriginSessionId("coder"),
            label: "Wagent Bot (coder)",
            access: "approval-required",
          },
          activeRunId: "run-sub-p2-5" as never,
        });
        const botToolkitDeps = Layer.mergeAll(
          Layer.succeed(WagentService.WagentService, wagent),
          Layer.mock(ThreadManagement.ThreadManagementService)({
            getThreadShell: () => Effect.succeed(subShell),
            getThreadBoundaryInfo: () => Effect.succeed(toBoundaryInfo(subShell)),
          }),
          Layer.succeed(WagentBotThreadBindings, {
            resolveThreadBinding: () => Effect.undefined,
            resolveBotPolicy: () => Effect.succeed({ enableBrowser: false, allowedProjectIds: [] }),
          }),
        );
        const botToolkit = yield* WagentBotToolkit.pipe(
          Effect.provide(
            McpToolAccess.HandlersLayer.layer(WagentBotHandlers.layer).pipe(
              Layer.provide(botToolkitDeps),
            ),
          ),
        );
        for (const [toolName, params] of [
          ["wagent_bot_library_search", { query: "test" }],
          ["wagent_bot_library_read", { id: "entry-1" }],
          ["wagent_bot_intel_get_brief", {}],
          ["wagent_bot_convert_to_doc", { source: "https://example.com" }],
        ] as const) {
          const mcpRes = yield* botToolkit.handle(toolName, params as never).pipe(
            Stream.unwrap,
            Stream.runCollect,
            Effect.provide(botToolkitDeps),
            Effect.provideService(McpInvocationContext.McpInvocationContext, subScope),
            Effect.map((items) => items.at(-1)!),
            Effect.exit,
          );
          expect(Exit.isFailure(mcpRes) || mcpRes.value.isFailure).toBe(true);
        }
      }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
    ),
);

it.effect(
  "M4 Test 11 (P2-6): serializes IM /bind and /unbind validation inside configMutationLock against concurrent Bot deletion and Owner revocation",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-wagent-m4-p2-6-" });
        const homeDir = path.join(tempDir, "home");
        yield* fs.makeDirectory(homeDir, { recursive: true });
        const envId = EnvironmentId.make("env-m4-p2-6");
        const instanceId = ProviderInstanceId.make("codex-default");
        const projA = ProjectId.make("proj-p2-6");

        const sentTelegramTexts: Array<string> = [];
        const replyWaiters: Array<() => void> = [];
        const telegramUpdateQueue: Array<TelegramUpdate> = [];
        const pollWake: { notify: (() => void) | null } = { notify: null };

        const enteredClearProfile = yield* Deferred.make<void>();
        const releaseClearProfile = yield* Deferred.make<void>();
        let holdClearProfile = false;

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
        const projRecord = {
          id: projA,
          title: "Lock Project",
          workspaceRoot: path.join(tempDir, "proj-a"),
          deletedAt: null,
        } as unknown as Project;
        const projectsLayer = Layer.mock(ProjectService.ProjectService)({
          listShells: () =>
            Effect.succeed([
              {
                id: projA,
                title: "Lock Project",
                workspaceRoot: projRecord.workspaceRoot,
                updatedAt: "2026-01-01T00:00:00.000Z",
              } as OrchestrationProjectShell,
            ]),
          getById: (id) => Effect.succeed(id === projA ? Option.some(projRecord) : Option.none()),
        });
        const browserLayer = Layer.mock(ServerBrowser.ServerBrowser)({
          clearProfile: () =>
            holdClearProfile
              ? Effect.gen(function* () {
                  yield* Deferred.succeed(enteredClearProfile, undefined);
                  yield* Deferred.await(releaseClearProfile);
                })
              : Effect.void,
        });
        const hostLayer = Layer.mergeAll(
          Layer.succeed(HostProcess.HomeDirectory, homeDir),
          Layer.succeed(HostProcess.Environment, {}),
          Layer.succeed(HostProcess.Platform, "darwin"),
        );

        const wagentCtx = yield* Layer.build(
          WagentService.makeLayer({
            hostEnvironmentId: envId,
            telegramFactory: () => ({
              getMe: async () => ({ id: 777, is_bot: true, username: "p26_bot" }),
              getUpdates: (_offset, _timeout, signal) =>
                new Promise<ReadonlyArray<TelegramUpdate>>((resolve) => {
                  if (telegramUpdateQueue.length > 0) {
                    resolve(telegramUpdateQueue.splice(0));
                    return;
                  }
                  if (signal?.aborted) {
                    resolve([]);
                    return;
                  }
                  pollWake.notify = () => {
                    pollWake.notify = null;
                    resolve(telegramUpdateQueue.splice(0));
                  };
                  signal?.addEventListener(
                    "abort",
                    () => {
                      pollWake.notify = null;
                      resolve([]);
                    },
                    { once: true },
                  );
                }),
              sendMessage: async (_chatId, text) => {
                sentTelegramTexts.push(text);
                while (replyWaiters.length > 0) {
                  replyWaiters.shift()?.();
                }
                return { message_id: sentTelegramTexts.length, chat: { id: 1001 } };
              },
              editMessageText: async () => undefined,
              deleteMessage: async () => undefined,
              sendChatAction: async () => undefined,
              answerCallbackQuery: async () => undefined,
              sendDocument: async () => undefined,
              downloadFile: async () => "",
            }),
          }).pipe(
            Layer.provide(baseConfigLayer),
            Layer.provide(secretStoreLayer),
            Layer.provide(libraryLayer),
            Layer.provide(wkbLayer),
            Layer.provide(envLayer),
            Layer.provide(settingsLayer),
            Layer.provide(projectsLayer),
            Layer.provide(browserLayer),
            Layer.provide(hostLayer),
          ),
        );
        const wagent = Context.get(wagentCtx, WagentService.WagentService);

        // Setup Telegram channel + Owner 1001 + two bots
        const ch0 = yield* wagent.botsQuery({ action: "listChannels" });
        const chRev0 = ch0.action === "listChannels" ? ch0.revision : 0;
        const chUp = yield* wagent.botsMutate({
          action: "upsertChannel",
          expectedRevision: chRev0,
          channel: {
            id: "tg-p2-6",
            kind: "telegram",
            label: "P2-6 TG",
            enabled: true,
            hostEnvironmentId: envId,
            botToken: "123456:TOKEN_P2_6_TEST",
            allowedUserIds: ["1001"],
            dmPolicy: "allowlist",
            groupPolicy: "allowlist",
          },
        });
        const chRev1 = chUp.action === "upsertChannel" ? chUp.revision : 0;
        const ownerUp = yield* wagent.botsMutate({
          action: "setOwnerIdentities",
          expectedRevision: chRev1,
          ownerIdentities: [{ channelId: "tg-p2-6", kind: "telegram", userId: "1001" }],
        });
        const chRev2 = ownerUp.action === "setOwnerIdentities" ? ownerUp.revision : 0;

        const bots0 = yield* wagent.botsQuery({ action: "listBots" });
        const botRev0 = bots0.action === "listBots" ? bots0.revision : 0;
        const botUp = yield* wagent.botsMutate({
          action: "upsertBot",
          expectedRevision: botRev0,
          bot: {
            id: "doomed",
            name: "Doomed",
            toolPreset: "full",
            brain: {
              kind: "t3_provider",
              modelSelection: { instanceId, model: "gpt-5" },
              runtimeMode: "approval-required",
            },
            allowedProjectIds: [projA],
          },
        });
        const botRev1 = botUp.action === "upsertBot" ? botUp.revision : 0;
        const keepUp = yield* wagent.botsMutate({
          action: "upsertBot",
          expectedRevision: botRev1,
          bot: {
            id: "keeper",
            name: "Keeper",
            toolPreset: "research",
            brain: { kind: "direct_api", connectionId: "openai", modelId: "gpt-4o" },
          },
        });
        const botRev2 = keepUp.action === "upsertBot" ? keepUp.revision : 0;

        const waitForReplyCount = (expected: number) =>
          Effect.promise(async () => {
            if (sentTelegramTexts.length >= expected) return;
            await new Promise<void>((resolve) => {
              const check = () => {
                if (sentTelegramTexts.length >= expected) resolve();
                else replyWaiters.push(check);
              };
              replyWaiters.push(check);
            });
          });

        // A. Concurrent deleteBot('doomed') holds configMutationLock inside clearProfile while IM /bind doomed arrives:
        // /bind MUST wait for lock and then re-check botRegistry inside lock, refusing to create a dangling binding!
        holdClearProfile = true;
        const deleteFiber = yield* wagent
          .botsMutate({
            action: "deleteBot",
            expectedRevision: botRev2,
            botId: "doomed",
          })
          .pipe(Effect.forkScoped);
        yield* Deferred.await(enteredClearProfile);

        // Push /bind doomed while deleteBot still holds configMutationLock
        telegramUpdateQueue.push({
          update_id: 101,
          message: {
            message_id: 101,
            from: { id: 1001, first_name: "Owner" },
            chat: { id: 1001, type: "private" },
            text: `/bind doomed ${projA}`,
          },
        });
        pollWake.notify?.();

        // Release deleteBot -> /bind now enters lock and MUST fail because 'doomed' was deleted!
        yield* Deferred.succeed(releaseClearProfile, undefined);
        yield* Fiber.join(deleteFiber);
        yield* waitForReplyCount(1);
        expect(sentTelegramTexts[0]).toContain("未找到 Bot 'doomed'");
        const afterRaceBindings = yield* wagent.botsQuery({ action: "listTopicBindings" });
        if (afterRaceBindings.action === "listTopicBindings") {
          expect(afterRaceBindings.bindings).toEqual([]);
        }

        // B. Create a valid binding for 'keeper', revoke Owner 1001, and verify both /bind and /unbind fail under lock
        holdClearProfile = false;
        yield* wagent.botsMutate({
          action: "upsertTopicBinding",
          expectedRevision: 0,
          binding: {
            channelId: "tg-p2-6",
            chatId: "1001",
            botId: "keeper",
          },
        });
        yield* wagent.botsMutate({
          action: "setOwnerIdentities",
          expectedRevision: chRev2,
          ownerIdentities: [],
        });

        telegramUpdateQueue.push({
          update_id: 102,
          message: {
            message_id: 102,
            from: { id: 1001, first_name: "ExOwner" },
            chat: { id: 1001, type: "private" },
            text: "/unbind",
          },
        });
        pollWake.notify?.();
        yield* waitForReplyCount(2);
        expect(sentTelegramTexts[1]).toContain("仅 Owner");
        const stillBound = yield* wagent.botsQuery({ action: "listTopicBindings" });
        if (stillBound.action === "listTopicBindings") {
          expect(stillBound.bindings).toHaveLength(1);
          expect(stillBound.bindings[0]?.botId).toBe("keeper");
        }
      }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
    ),
);

it.effect(
  "M4 Test 12 (P2-7): propagates deleteBot cleanup failure, quarantines ID until restart sweep succeeds, and prevents concurrent delete/upsert clearProfile interleaving",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-wagent-m4-p2-7-" });
        const homeDir = path.join(tempDir, "home");
        yield* fs.makeDirectory(homeDir, { recursive: true });
        const envId = EnvironmentId.make("env-m4-p2-7");
        const instanceId = ProviderInstanceId.make("codex-default");

        let failClearProfile = true;
        const timeline: Array<string> = [];
        let barrierClear:
          | {
              readonly entered: Deferred.Deferred<void>;
              readonly release: Deferred.Deferred<void>;
            }
          | undefined;

        const makeInstance = () => {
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
          const browserLayer = Layer.mock(ServerBrowser.ServerBrowser)({
            clearProfile: (profileId) =>
              Effect.gen(function* () {
                timeline.push(`clear:start:${profileId}`);
                if (barrierClear !== undefined) {
                  yield* Deferred.succeed(barrierClear.entered, undefined);
                  yield* Deferred.await(barrierClear.release);
                }
                if (failClearProfile) {
                  timeline.push(`clear:fail:${profileId}`);
                  return yield* new PreviewClearProfileError({
                    profileId,
                    cause: new Error("simulated browser profile locked"),
                  });
                }
                timeline.push(`clear:ok:${profileId}`);
              }),
          });
          const hostLayer = Layer.mergeAll(
            Layer.succeed(HostProcess.HomeDirectory, homeDir),
            Layer.succeed(HostProcess.Environment, {}),
            Layer.succeed(HostProcess.Platform, "darwin"),
          );
          return Layer.build(
            WagentService.makeLayer({ hostEnvironmentId: envId }).pipe(
              Layer.provideMerge(baseConfigLayer),
              Layer.provide(secretStoreLayer),
              Layer.provide(libraryLayer),
              Layer.provide(wkbLayer),
              Layer.provide(envLayer),
              Layer.provide(ServerSettings.layerTest({ wagentT3ProviderEnabled: true })),
              Layer.provide(browserLayer),
              Layer.provide(hostLayer),
            ),
          ).pipe(
            Effect.map((ctx) => ({
              wagent: Context.get(ctx, WagentService.WagentService),
              stateDir: Context.get(ctx, ServerConfig.ServerConfig).stateDir,
            })),
          );
        };

        // Part A: Cleanup failure propagation, ID quarantine, and restart recovery
        const { wagent: wagent1, stateDir } = yield* makeInstance();
        const bots0 = yield* wagent1.botsQuery({ action: "listBots" });
        const rev0 = bots0.action === "listBots" ? bots0.revision : 0;
        const createdFlaky = yield* wagent1.botsMutate({
          action: "upsertBot",
          expectedRevision: rev0,
          bot: {
            id: "flaky",
            name: "Flaky Bot",
            toolPreset: "full",
            brain: {
              kind: "t3_provider",
              modelSelection: { instanceId, model: "gpt-5" },
              runtimeMode: "approval-required",
            },
            enableBrowser: true,
          },
        });
        const rev1 = createdFlaky.action === "upsertBot" ? createdFlaky.revision : 0;

        // deleteBot MUST FAIL (NOT silently succeed!) when clearProfile fails
        const deleteFailExit = yield* wagent1
          .botsMutate({
            action: "deleteBot",
            expectedRevision: rev1,
            botId: "flaky",
          })
          .pipe(Effect.exit);
        expect(Exit.isFailure(deleteFailExit)).toBe(true);

        // pending-cleanups.json persisted on disk with 'flaky'
        const pendingRaw = yield* fs.readFileString(
          path.join(stateDir, "wagent", "pending-cleanups.json"),
        );
        expect(pendingRaw).toContain("flaky");

        // Same-ID recreate MUST be blocked while cleanup still fails!
        const botsAfterDel = yield* wagent1.botsQuery({ action: "listBots" });
        const revAfterDel = botsAfterDel.action === "listBots" ? botsAfterDel.revision : 0;
        const recreateBlocked = yield* wagent1
          .botsMutate({
            action: "upsertBot",
            expectedRevision: revAfterDel,
            bot: {
              id: "flaky",
              name: "Flaky Reborn Too Early",
              toolPreset: "research",
              brain: { kind: "direct_api", connectionId: "openai", modelId: "gpt-4o" },
            },
          })
          .pipe(Effect.exit);
        expect(Exit.isFailure(recreateBlocked)).toBe(true);

        // Restart server with clearProfile recovered -> startup sweep clears profile & lifts quarantine!
        failClearProfile = false;
        const { wagent: wagent2 } = yield* makeInstance();
        expect(timeline).toContain(`clear:ok:${wagentBotBrowserProfileId("flaky")}`);
        const pendingAfterRestart = yield* fs.readFileString(
          path.join(stateDir, "wagent", "pending-cleanups.json"),
        );
        expect(pendingAfterRestart).not.toContain("flaky");

        // Recreating 'flaky' now succeeds cleanly!
        const bots2 = yield* wagent2.botsQuery({ action: "listBots" });
        const rev2 = bots2.action === "listBots" ? bots2.revision : 0;
        const recreated = yield* wagent2.botsMutate({
          action: "upsertBot",
          expectedRevision: rev2,
          bot: {
            id: "flaky",
            name: "Flaky Reborn Clean",
            toolPreset: "research",
            brain: { kind: "direct_api", connectionId: "openai", modelId: "gpt-4o" },
          },
        });
        expect(recreated.action).toBe("upsertBot");

        // Part B: Concurrent deleteBot and upsertBot with same ID cannot interleave clearProfile
        const rev3 = recreated.action === "upsertBot" ? recreated.revision : 0;
        const createdRace = yield* wagent2.botsMutate({
          action: "upsertBot",
          expectedRevision: rev3,
          bot: {
            id: "racebot",
            name: "Race Bot V1",
            toolPreset: "full",
            brain: {
              kind: "t3_provider",
              modelSelection: { instanceId, model: "gpt-5" },
              runtimeMode: "approval-required",
            },
            enableBrowser: true,
          },
        });
        const rev4 = createdRace.action === "upsertBot" ? createdRace.revision : 0;

        timeline.length = 0;
        barrierClear = {
          entered: yield* Deferred.make<void>(),
          release: yield* Deferred.make<void>(),
        };

        const delRaceFiber = yield* wagent2
          .botsMutate({
            action: "deleteBot",
            expectedRevision: rev4,
            botId: "racebot",
          })
          .pipe(Effect.forkScoped);

        yield* Deferred.await(barrierClear.entered);

        // While clearProfile is still running inside configMutationLock, start same-ID upsertBot
        const upsertRaceFiber = yield* wagent2
          .botsMutate({
            action: "upsertBot",
            expectedRevision: rev4 + 1,
            bot: {
              id: "racebot",
              name: "Race Bot V2",
              toolPreset: "research",
              brain: { kind: "direct_api", connectionId: "openai", modelId: "gpt-4o" },
            },
          })
          .pipe(
            Effect.tap(() =>
              Effect.sync(() => {
                timeline.push("upsert:done:racebot");
              }),
            ),
            Effect.forkScoped,
          );

        yield* Effect.yieldNow;
        // upsertBot MUST NOT have completed before clearProfile finishes!
        expect(timeline).toEqual([`clear:start:${wagentBotBrowserProfileId("racebot")}`]);

        // Release clearProfile and join both fibers
        yield* Deferred.succeed(barrierClear.release, undefined);
        barrierClear = undefined;
        const delDone = yield* Fiber.join(delRaceFiber);
        const upsertDone = yield* Fiber.join(upsertRaceFiber);
        expect(delDone.action).toBe("deleteBot");
        expect(upsertDone.action).toBe("upsertBot");
        // Strict ordering: clearProfile completed BEFORE same-ID upsertBot committed!
        expect(timeline).toEqual([
          `clear:start:${wagentBotBrowserProfileId("racebot")}`,
          `clear:ok:${wagentBotBrowserProfileId("racebot")}`,
          "upsert:done:racebot",
        ]);
        const finalDetail = yield* wagent2.botsQuery({
          action: "getBotDetail",
          botId: "racebot",
        });
        expect(finalDetail.action).toBe("getBotDetail");
        if (finalDetail.action === "getBotDetail") {
          expect(finalDetail.bot.name).toBe("Race Bot V2");
        }
      }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
    ),
);

it.effect(
  "M4 Test 13 (R2-P1): real ProviderSessionManager fails closed on lineage read outage, preserves existing Bot subagent credentials, and McpHttpServer/McpToolAccess enforce subagent denial after recovery",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-wagent-m4-r2-p1-" });
        const envId = EnvironmentId.make("env-m4-r2-p1");
        const instanceId = ProviderInstanceId.make("codex");
        const projA = ProjectId.make("proj-m4-r2-p1-a");
        const botProjId = ProjectId.make(wagentBotProjectId("coder"));
        const botMainId = ThreadId.make("thread-bot-main-r2-p1");
        const subagentThreadId = ThreadId.make("thread-bot-subagent-r2-p1");
        const now = yield* DateTime.now;
        const nowIso = DateTime.formatIso(now);

        const subagentShell: OrchestrationV2ThreadShell = {
          ...makeTestShell({
            id: subagentThreadId,
            projectId: botProjId,
            linkOrigin: {
              sessionId: wagentBotLinkOriginSessionId("coder"),
              label: "Wagent Bot (coder)",
              access: "approval-required",
            },
          }),
          lineage: {
            parentThreadId: botMainId,
            relationshipToParent: "subagent",
            rootThreadId: botMainId,
          },
        };

        let failProjectionRead = true;
        let previewCalled = 0;
        let launchCalled = 0;

        const baseConfigLayer = ServerConfig.layerTest(tempDir, tempDir);
        const settingsLayer = ServerSettings.layerTest({
          wagentT3ProviderEnabled: true,
          enableAgentBrowserAccess: true,
        });
        const envIdentityLayer = Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
          getEnvironmentId: Effect.succeed(envId),
        });
        const serverEnvLayer = Layer.mock(ServerEnvironment.ServerEnvironment)({
          getEnvironmentId: Effect.succeed(envId),
        });
        const mockHttpServerLayer = Layer.succeed(HttpServer.HttpServer, {
          address: { _tag: "TcpAddress", hostname: "127.0.0.1", port: 43210 },
          serve: () => Effect.void,
        } as unknown as HttpServer.HttpServer["Service"]);

        const sessionRegistryCtx = yield* Layer.build(
          McpSessionRegistry.layer.pipe(
            Layer.provide(serverEnvLayer),
            Layer.provide(mockHttpServerLayer),
          ),
        );
        const sessionRegistry = Context.get(
          sessionRegistryCtx,
          McpSessionRegistry.McpSessionRegistry,
        );
        const mcpSessionsCtx = yield* Layer.build(McpProviderSessions.layer);
        const mcpSessions = Context.get(mcpSessionsCtx, McpProviderSessions.McpProviderSessions);

        const projectionLayer = Layer.mock(ProjectionStore.ProjectionStoreV2)({
          getThread: (id) =>
            failProjectionRead
              ? Effect.fail(
                  new ProjectionStore.ProjectionStoreReadError({
                    threadId: id,
                    cause: new Error("simulated transient getThread outage"),
                  }),
                )
              : id === subagentThreadId
                ? Effect.succeed(subagentShell as unknown as never)
                : Effect.fail(
                    new ProjectionStore.ProjectionStoreThreadNotFoundError({ threadId: id }),
                  ),
          getThreadShell: (id) =>
            failProjectionRead
              ? Effect.fail(
                  new ProjectionStore.ProjectionStoreReadError({
                    threadId: id,
                    cause: new Error("simulated transient getThreadShell outage"),
                  }),
                )
              : Effect.succeed(id === subagentThreadId ? subagentShell : null),
          getThreadRecords: () =>
            Effect.succeed({
              runs: [],
              subagents: [],
              runtimeRequests: [],
              pendingRequests: [],
            } as unknown as never),
        });

        const fakeAdapter = {
          instanceId,
          driver: ProviderDriverKind.make("codex"),
          getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
          openSession: (input: { readonly providerSessionId: ProviderSessionId }) =>
            Effect.succeed({
              instanceId,
              driver: ProviderDriverKind.make("codex"),
              providerSessionId: input.providerSessionId,
              providerSession: {
                id: input.providerSessionId,
                providerInstanceId: instanceId,
                driver: ProviderDriverKind.make("codex"),
                status: "ready",
                capabilities: CodexProviderCapabilitiesV2,
                activeThreadId: null,
                createdAt: nowIso,
                updatedAt: nowIso,
              } as unknown as OrchestrationV2ProviderSession,
              events: Stream.never,
              ensureThread: () => Effect.die("unused"),
              resumeThread: () => Effect.die("unused"),
              startTurn: () => Effect.void,
              resumeTurn: () => Effect.void,
              compactThread: () => Effect.void,
              steerTurn: () => Effect.void,
              interruptTurn: () => Effect.void,
              unloadThread: () => Effect.void,
              respondToRequest: () => Effect.void,
              close: () => Effect.void,
            } as unknown as ProviderAdapter.ProviderAdapterV2SessionRuntime),
        } as unknown as ProviderAdapter.ProviderAdapterV2;

        const managerLayer = ProviderSessionManager.layerWithOptions({
          idleTimeoutMs: 60_000,
        }).pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({
                get: () => Effect.succeed(fakeAdapter as unknown as never),
              }),
              Layer.mock(CommandOutputHub.CommandOutputHub)({}),
              Layer.mock(EventSink.EventSinkV2)({
                write: () => Effect.succeed([] as unknown as never),
              }),
              IdAllocator.layer,
              Layer.mock(ProviderEventIngestor.ProviderEventIngestorV2)({}),
              Layer.succeed(McpSessionRegistry.McpSessionRegistry, sessionRegistry),
              Layer.succeed(McpProviderSessions.McpProviderSessions, mcpSessions),
              projectionLayer,
              ProviderInstallationGate.layer,
              settingsLayer,
            ),
          ),
        );
        const managerCtx = yield* Layer.build(managerLayer);
        const manager = Context.get(managerCtx, ProviderSessionManager.ProviderSessionManagerV2);
        const idAllocator = yield* IdAllocator.IdAllocatorV2.pipe(
          Effect.provide(IdAllocator.layer),
        );
        const modelSelection = { instanceId, model: "gpt-5" };
        const runtimePolicy = {
          runtimeMode: "approval-required" as const,
          interactionMode: "default" as const,
          cwd: null,
        };

        // 13A. First open while projectionStore.getThread fails -> MUST fail closed (subagent: true, lineageUnverified: true)
        const ps1 = yield* idAllocator.allocate.providerSession({
          providerInstanceId: instanceId,
          threadId: subagentThreadId,
        });
        yield* manager.open({
          threadId: subagentThreadId,
          providerSessionId: ps1,
          modelSelection,
          runtimePolicy,
        });
        const firstConfig = yield* mcpSessions.read(subagentThreadId);
        expect(firstConfig).toBeDefined();
        const firstToken = firstConfig!.authorizationHeader.replace(/^Bearer\s+/u, "");
        const firstResolved = yield* sessionRegistry.resolve(firstToken);
        expect(firstResolved?.thread.subagent).toBe(true);
        expect(firstResolved?.thread.lineageUnverified).toBe(true);
        expect(firstResolved?.wagentBotId).toBeUndefined();

        // Wire real McpHttpServer + real Toolkits (Preview, Project, WagentBot) with Bot 'coder' having full M4 capabilities
        const botBindingsLayer = Layer.succeed(WagentBotThreadBindings, {
          resolveThreadBinding: () => Effect.undefined,
          resolveBotPolicy: (botId) =>
            Effect.succeed(
              botId === "coder" ? { enableBrowser: true, allowedProjectIds: [projA] } : undefined,
            ),
        });
        const projectServiceLayer = Layer.mock(ProjectService.ProjectService)({
          getById: (id) =>
            Effect.succeed(
              id === projA
                ? Option.some({
                    id: projA,
                    title: "Proj A",
                    workspaceRoot: tempDir,
                    repositoryIdentity: null,
                    faviconPath: null,
                    projectIcon: null,
                    defaultModelSelection: null,
                    defaultThreadEnvMode: null,
                    autoPull: false,
                    scripts: [],
                    createdAt: nowIso,
                    updatedAt: nowIso,
                    deletedAt: null,
                  } as Project)
                : Option.none(),
            ),
          listPage: () => Effect.succeed({ projects: [], nextCursor: null }),
        });
        const mcpServerLayer = McpHttpServer.layerMcpTransport(
          Layer.mergeAll(
            McpHttpServer.layerProjectRegistration,
            McpHttpServer.layerPreviewToolkit,
            McpHttpServer.layerWagentBotToolkit,
            McpHttpServer.layerWagentBotVisibility,
          ),
        ).pipe(
          Layer.provide(botBindingsLayer),
          Layer.provide(projectionLayer),
          Layer.provide(
            Layer.mock(ThreadManagement.ThreadManagementService)({
              getThreadShell: (id) =>
                failProjectionRead
                  ? Effect.fail(
                      new Orchestrator.OrchestratorProjectionError({
                        threadId: id,
                        cause: new Error("simulated thread store outage"),
                      }),
                    )
                  : Effect.succeed(id === subagentThreadId ? subagentShell : null),
              getThreadBoundaryInfo: (id) =>
                Effect.succeed(toBoundaryInfo(id === subagentThreadId ? subagentShell : null)),
            }),
          ),
          Layer.provide(
            Layer.mock(ThreadLaunch.ThreadLaunchService)({
              checkWorktreeBase: () => Effect.void,
              launch: () => {
                launchCalled += 1;
                return Effect.die("subagent must never launch cross-project threads");
              },
            }),
          ),
          Layer.provide(
            Layer.mock(PreviewAutomationBroker.PreviewAutomationBroker)({
              invoke: () => {
                previewCalled += 1;
                return Effect.die("subagent must never invoke preview tools");
              },
            }),
          ),
          Layer.provide(
            Layer.mock(WagentService.WagentService)({
              executeBotToolFromMcp: () =>
                Effect.die("subagent must never invoke wagent_bot_* tools"),
            }),
          ),
          Layer.provide(
            Layer.mock(ProviderRegistry.ProviderRegistry)({ getProviders: Effect.succeed([]) }),
          ),
          Layer.provide(Layer.mock(PeerForwarding.PeerForwarding)({})),
          Layer.provide(Layer.mock(ProjectCloneTracker.ProjectCloneTracker)({})),
          Layer.provide(
            Layer.mock(SourceControlRepositoryService.SourceControlRepositoryService)({}),
          ),
          Layer.provide(
            Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
              namedProjectsRoot: tempDir,
              isScratchProject: () => Effect.succeed(false),
            }),
          ),
          Layer.provide(DocumentText.layer),
          Layer.provide(projectServiceLayer),
          Layer.provide(settingsLayer),
          Layer.provide(Layer.mock(GitVcsDriver.GitVcsDriver)({})),
          Layer.provide(baseConfigLayer),
          Layer.provide(Layer.succeed(McpSessionRegistry.McpSessionRegistry, sessionRegistry)),
          Layer.provide(envIdentityLayer),
        );
        yield* HttpRouter.serve(mcpServerLayer, { disableListenLog: true }).pipe(Layer.build);
        const client = yield* HttpClient.HttpClient;

        // While DB is STILL down: provisional token MUST fail closed with 503
        const outageInit = yield* client.post("/mcp", {
          headers: {
            authorization: firstConfig!.authorizationHeader,
            accept: "application/json, text/event-stream",
          },
          body: HttpBody.text(
            JSON.stringify({
              jsonrpc: "2.0",
              id: 1,
              method: "initialize",
              params: {
                protocolVersion: "2025-06-18",
                capabilities: {},
                clientInfo: { name: "subagent", version: "1.0.0" },
              },
            }),
            "application/json",
          ),
        });
        expect(outageInit.status).toBe(503);

        // DB RECOVERS: using that SAME first bearer token, subagent MUST STILL be denied preview_open, t3_thread_launch, and wagent_bot_*!
        failProjectionRead = false;
        const recoveredInit = yield* client.post("/mcp", {
          headers: {
            authorization: firstConfig!.authorizationHeader,
            accept: "application/json, text/event-stream",
          },
          body: HttpBody.text(
            JSON.stringify({
              jsonrpc: "2.0",
              id: 2,
              method: "initialize",
              params: {
                protocolVersion: "2025-06-18",
                capabilities: {},
                clientInfo: { name: "subagent", version: "1.0.0" },
              },
            }),
            "application/json",
          ),
        });
        expect(recoveredInit.status).toBe(200);
        const sid = recoveredInit.headers["mcp-session-id"]!;
        const callRecovered = (id: number, method: string, params: object) =>
          client
            .post("/mcp", {
              headers: {
                authorization: firstConfig!.authorizationHeader,
                accept: "application/json, text/event-stream",
                "mcp-session-id": sid,
              },
              body: HttpBody.text(
                JSON.stringify({ jsonrpc: "2.0", id, method, params }),
                "application/json",
              ),
            })
            .pipe(
              Effect.flatMap((res) =>
                res.text.pipe(Effect.map((text) => ({ status: res.status, text }))),
              ),
            );

        const listed = yield* callRecovered(3, "tools/list", {});
        const names = parseMcpToolNamesFromBody(listed.text);
        expect(names).not.toContain("preview_open");
        expect(names).not.toContain("t3_thread_launch");
        expect(names).not.toContain("wagent_bot_read_soul");

        const deniedPreview = yield* callRecovered(4, "tools/call", {
          name: "preview_open",
          arguments: { url: "https://example.com" },
        });
        expect(deniedPreview.text).toMatch(/not permitted|capability_denied|isError":true/i);

        const deniedLaunch = yield* callRecovered(5, "tools/call", {
          name: "t3_thread_launch",
          arguments: {
            title: "Subagent escape",
            projectId: projA,
            workspaceStrategy: { type: "worktree", baseRef: "main" },
          },
        });
        expect(deniedLaunch.text).toMatch(/not permitted|capability_denied|isError":true/i);

        const deniedBotTool = yield* callRecovered(6, "tools/call", {
          name: "wagent_bot_read_soul",
          arguments: {},
        });
        expect(deniedBotTool.text).toMatch(
          /not permitted|not found|capability_denied|isError":true/i,
        );

        // Even a stale token claiming subagent: false + wagentBotId: "coder" MUST be corrected from live shell!
        const staleCred = yield* sessionRegistry.issue({
          threadId: subagentThreadId,
          providerInstanceId: instanceId,
          subagent: false,
          wagentBotId: "coder",
        });
        const staleInit = yield* client.post("/mcp", {
          headers: {
            authorization: staleCred.config.authorizationHeader,
            accept: "application/json, text/event-stream",
          },
          body: HttpBody.text(
            JSON.stringify({
              jsonrpc: "2.0",
              id: 7,
              method: "initialize",
              params: {
                protocolVersion: "2025-06-18",
                capabilities: {},
                clientInfo: { name: "stale-subagent", version: "1.0.0" },
              },
            }),
            "application/json",
          ),
        });
        expect(staleInit.status).toBe(200);
        const staleSid = staleInit.headers["mcp-session-id"]!;
        const staleList = yield* client
          .post("/mcp", {
            headers: {
              authorization: staleCred.config.authorizationHeader,
              accept: "application/json, text/event-stream",
              "mcp-session-id": staleSid,
            },
            body: HttpBody.text(
              JSON.stringify({ jsonrpc: "2.0", id: 8, method: "tools/list", params: {} }),
              "application/json",
            ),
          })
          .pipe(Effect.flatMap((res) => res.text));
        expect(parseMcpToolNamesFromBody(staleList)).not.toContain("preview_open");
        expect(parseMcpToolNamesFromBody(staleList)).not.toContain("t3_thread_launch");

        // Direct McpToolAccess call with stale subagent: false + wagentBotId: "coder" MUST ALSO
        // inspect the live shell, upgrade subagent to true, and reject t3_thread_launch!
        const directToolkitDeps = Layer.mergeAll(
          botBindingsLayer,
          projectionLayer,
          Layer.mock(ThreadManagement.ThreadManagementService)({
            getThreadShell: (id) => Effect.succeed(id === subagentThreadId ? subagentShell : null),
            getThreadBoundaryInfo: (id) =>
              Effect.succeed(toBoundaryInfo(id === subagentThreadId ? subagentShell : null)),
          }),
          Layer.mock(ThreadLaunch.ThreadLaunchService)({
            checkWorktreeBase: () => Effect.void,
            launch: () => {
              launchCalled += 1;
              return Effect.die("direct McpToolAccess subagent launch must be denied");
            },
          }),
          Layer.mock(ProviderRegistry.ProviderRegistry)({ getProviders: Effect.succeed([]) }),
          Layer.mock(PeerForwarding.PeerForwarding)({}),
          Layer.mock(ProjectCloneTracker.ProjectCloneTracker)({}),
          Layer.mock(SourceControlRepositoryService.SourceControlRepositoryService)({}),
          Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
            namedProjectsRoot: tempDir,
            isScratchProject: () => Effect.succeed(false),
          }),
          DocumentText.layer,
          projectServiceLayer,
          settingsLayer,
          Layer.mock(GitVcsDriver.GitVcsDriver)({}),
          baseConfigLayer,
        ).pipe(Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)));
        const directProjectToolkit = yield* ProjectToolkit.pipe(
          Effect.provide(
            McpToolAccess.HandlersLayer.layer(ProjectHandlers.layer).pipe(
              Layer.provide(directToolkitDeps),
            ),
          ),
        );
        const baseDirectScope = makeMcpScope({
          environmentId: envId,
          threadId: subagentThreadId,
          capabilities: new Set(["orchestration"]),
          wagentBotId: "coder",
        });
        const staleDirectScope: McpInvocationContext.McpInvocationScope = {
          ...baseDirectScope,
          thread: { ...baseDirectScope.thread!, subagent: false },
          wagentBotPolicy: {
            enableBrowser: true,
            allowedProjectIds: [projA],
            isDelegatedCodingThread: false,
          },
        };
        const directSubagentExit = yield* directProjectToolkit
          .handle("t3_thread_launch", {
            title: "Direct Subagent Escape",
            projectId: projA,
            workspaceStrategy: { type: "worktree", baseRef: "main" },
            toolSummary: "Subagent escape attempt",
          })
          .pipe(
            Stream.unwrap,
            Stream.runCollect,
            Effect.provide(directToolkitDeps),
            Effect.provideService(McpInvocationContext.McpInvocationContext, staleDirectScope),
            Effect.map((items) => items.at(-1)!),
            Effect.exit,
          );
        expect(Exit.isFailure(directSubagentExit) || directSubagentExit.value.isFailure).toBe(true);
        expect(previewCalled).toBe(0);
        expect(launchCalled).toBe(0);

        // 13B. Re-opening after DB recovery replaces the provisional credential with an authoritative subagent credential;
        // a subsequent transient DB outage MUST preserve that verified subagent credential without downgrading!
        yield* manager.close(ps1);
        const ps2 = yield* idAllocator.allocate.providerSession({
          providerInstanceId: instanceId,
          threadId: subagentThreadId,
        });
        yield* manager.open({
          threadId: subagentThreadId,
          providerSessionId: ps2,
          modelSelection,
          runtimePolicy,
        });
        const verifiedConfig = yield* mcpSessions.read(subagentThreadId);
        expect(verifiedConfig).toBeDefined();
        const verifiedToken = verifiedConfig!.authorizationHeader.replace(/^Bearer\s+/u, "");
        expect(verifiedToken).not.toBe(firstToken);
        const verifiedScope = yield* sessionRegistry.resolve(verifiedToken);
        expect(verifiedScope?.thread.subagent).toBe(true);
        expect(verifiedScope?.thread.lineageUnverified).toBeUndefined();
        expect(verifiedScope?.wagentBotId).toBe("coder");

        // Trigger transient outage again while ps2 holds the verified subagent credential, then open ps3:
        // Even when agentAccessSettings withholds 'preview' capability during outage and forces rotation,
        // the re-issued credential MUST stay narrow (subagent: true, preview withheld, wagentBotId preserved)!
        failProjectionRead = true;
        const ps3 = yield* idAllocator.allocate.providerSession({
          providerInstanceId: instanceId,
          threadId: subagentThreadId,
        });
        yield* manager.open({
          threadId: subagentThreadId,
          providerSessionId: ps3,
          modelSelection,
          runtimePolicy,
        });
        const afterOutageConfig = yield* mcpSessions.read(subagentThreadId);
        expect(afterOutageConfig).toBeDefined();
        const afterOutageToken = afterOutageConfig!.authorizationHeader.replace(/^Bearer\s+/u, "");
        const afterOutageScope = yield* sessionRegistry.resolve(afterOutageToken);
        expect(afterOutageScope?.thread.subagent).toBe(true);
        expect(afterOutageScope?.thread.lineageUnverified).toBe(true);
        expect(afterOutageScope?.wagentBotId).toBe("coder");
        expect(afterOutageScope?.capabilities.has("preview")).toBe(false);

        // And a subsequent open while still in outage (no capability diff) REUSES that narrow credential verbatim!
        const ps4 = yield* idAllocator.allocate.providerSession({
          providerInstanceId: instanceId,
          threadId: subagentThreadId,
        });
        yield* manager.open({
          threadId: subagentThreadId,
          providerSessionId: ps4,
          modelSelection,
          runtimePolicy,
        });
        const reusedDuringOutage = yield* mcpSessions.read(subagentThreadId);
        expect(reusedDuringOutage?.authorizationHeader).toBe(
          afterOutageConfig!.authorizationHeader,
        );

        yield* manager.close(ps2);
        yield* manager.close(ps3);
        yield* manager.close(ps4);
      }).pipe(
        Effect.provide(
          Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, NodeHttpServer.layerTest),
        ),
      ),
    ),
);

it.effect(
  "M4 Test 14 (R2-P2-1): real WagentRoutineService bot-deletion hook propagates routines.json, secret-remove, and runtime-state failures and retries orphaned cleanup even after routines.json is empty",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-wagent-m4-r2-p2-1-" });
        const stateDir = path.join(tempDir, "state");
        const homeDir = path.join(tempDir, "home");
        yield* fs.makeDirectory(stateDir, { recursive: true });
        yield* fs.makeDirectory(homeDir, { recursive: true });

        const envId = EnvironmentId.make("env-m4-r2-p2-1");
        const baseConfigLayer = ServerConfig.layerTest(tempDir, stateDir);
        const configCtx = yield* Layer.build(baseConfigLayer);
        const resolvedStateDir = Context.get(configCtx, ServerConfig.ServerConfig).stateDir;
        const realSecretCtx = yield* Layer.build(
          ServerSecretStore.layer.pipe(Layer.provide(baseConfigLayer)),
        );
        const realSecretStore = Context.get(realSecretCtx, ServerSecretStore.ServerSecretStore);

        let failSecretRemove = false;
        let failRoutinesWrite = false;
        let failRuntimeStateWrite = false;

        const flakySecretStoreLayer = Layer.succeed(ServerSecretStore.ServerSecretStore, {
          ...realSecretStore,
          remove: (name) =>
            failSecretRemove && name.startsWith("wagent-routine-")
              ? Effect.fail(
                  new ServerSecretStore.SecretStoreRemoveError({
                    resource: `secret ${name}`,
                    cause: new Error("simulated keychain removal failure"),
                  }),
                )
              : realSecretStore.remove(name),
        });

        const libraryLayer = Layer.mock(LibraryService.LibraryService)({});
        const wkbLayer = Layer.mock(WkbBridgeService.WkbBridgeService)({
          status: Effect.succeed({
            installed: false,
            kbDir: null,
            cliPath: null,
            version: null,
          } as unknown as never),
        });
        const envLayer = Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
          getEnvironmentId: Effect.succeed(envId),
        });
        const settingsLayer = ServerSettings.layerTest({ wagentT3ProviderEnabled: false });
        const hostLayer = Layer.mergeAll(
          Layer.succeed(HostProcess.HomeDirectory, homeDir),
          Layer.succeed(HostProcess.Environment, {}),
          Layer.succeed(HostProcess.Platform, "darwin"),
        );

        const wagentLayer = WagentService.makeLayer({ hostEnvironmentId: envId }).pipe(
          Layer.provide(baseConfigLayer),
          Layer.provide(flakySecretStoreLayer),
          Layer.provide(libraryLayer),
          Layer.provide(wkbLayer),
          Layer.provide(envLayer),
          Layer.provide(settingsLayer),
          Layer.provide(hostLayer),
        );
        const wagentCtx = yield* Layer.build(wagentLayer);
        const wagent = Context.get(wagentCtx, WagentService.WagentService);

        const routineLayer = WagentRoutineService.makeLayer({
          schedulerEnabled: false,
          writeJsonFile: async (filePath, payload, opts) => {
            if (failRoutinesWrite && filePath.endsWith("routines.json")) {
              throw new Error("simulated routines.json disk full");
            }
            if (failRuntimeStateWrite && filePath.endsWith("routines-state.json")) {
              throw new Error("simulated routines-state.json disk full");
            }
            await atomicWriteJson(filePath, payload, opts);
          },
        }).pipe(
          Layer.provide(baseConfigLayer),
          Layer.provide(flakySecretStoreLayer),
          Layer.provide(Layer.succeed(WagentService.WagentService, wagent)),
        );
        const routineCtx = yield* Layer.build(routineLayer);
        const routineService = Context.get(routineCtx, WagentRoutineService.WagentRoutineService);

        // Create Bot 'routbot' and attach a webhook routine with HMAC secret
        const bots0 = yield* wagent.botsQuery({ action: "listBots" });
        const rev0 = bots0.action === "listBots" ? bots0.revision : 0;
        const createdBot = yield* wagent.botsMutate({
          action: "upsertBot",
          expectedRevision: rev0,
          bot: {
            id: "routbot",
            name: "Routine Bot",
            toolPreset: "research",
            brain: { kind: "direct_api", connectionId: "openai", modelId: "gpt-4o" },
          },
        });
        const rev1 = createdBot.action === "upsertBot" ? createdBot.revision : 0;

        const createdRoutine = yield* routineService.upsertRoutine({
          expectedRevision: 0,
          routine: {
            id: "hook-r1",
            botId: "routbot",
            name: "Webhook Hook",
            prompt: "Handle event",
            enabled: true,
            schedule: {
              type: "webhook",
              signature: {
                header: "x-sig",
                encoding: "hex",
                prefix: "sha256=",
                secret: "top-secret-hmac-key",
              },
            },
            delivery: "none",
          },
        });
        expect(createdRoutine.routine.id).toBe("hook-r1");
        const tokenKey = routineSecretKey("hook-r1", "webhook-token");
        const secretKey = routineSecretKey("hook-r1", "webhook-secret");
        expect(Option.isSome(yield* realSecretStore.get(tokenKey))).toBe(true);
        expect(Option.isSome(yield* realSecretStore.get(secretKey))).toBe(true);

        // Phase A: fail routines.json write -> deleteBot MUST fail and quarantine 'routbot'
        failRoutinesWrite = true;
        const failA = yield* wagent
          .botsMutate({ action: "deleteBot", expectedRevision: rev1, botId: "routbot" })
          .pipe(Effect.exit);
        expect(Exit.isFailure(failA)).toBe(true);
        expect((yield* routineService.listRoutines({ botId: "routbot" })).routines.length).toBe(1);

        // Same-ID recreate blocked while cleanup fails
        const botsAfterA = yield* wagent.botsQuery({ action: "listBots" });
        const revAfterA = botsAfterA.action === "listBots" ? botsAfterA.revision : 0;
        const blockedA = yield* wagent
          .botsMutate({
            action: "upsertBot",
            expectedRevision: revAfterA,
            bot: {
              id: "routbot",
              name: "Too Early A",
              toolPreset: "research",
              brain: { kind: "direct_api", connectionId: "openai", modelId: "gpt-4o" },
            },
          })
          .pipe(Effect.exit);
        expect(Exit.isFailure(blockedA)).toBe(true);

        // Phase B: allow routines.json commit, fail secretStore.remove -> routines.json is now EMPTY for routbot,
        // yet deleteBot MUST STILL FAIL, keep secrets tracked in pendingRoutineCleanups, and keep 'routbot' quarantined!
        failRoutinesWrite = false;
        failSecretRemove = true;
        const failB = yield* wagent
          .botsMutate({ action: "deleteBot", expectedRevision: revAfterA, botId: "routbot" })
          .pipe(Effect.exit);
        expect(Exit.isFailure(failB)).toBe(true);
        expect((yield* routineService.listRoutines({ botId: "routbot" })).routines.length).toBe(0);
        expect(Option.isSome(yield* realSecretStore.get(tokenKey))).toBe(true);
        expect(Option.isSome(yield* realSecretStore.get(secretKey))).toBe(true);
        const stateAfterB = yield* fs.readFileString(
          path.join(resolvedStateDir, "wagent", "routines-state.json"),
        );
        expect(stateAfterB).toContain("hook-r1");

        // Same-ID recreate STILL blocked!
        const blockedB = yield* wagent
          .botsMutate({
            action: "upsertBot",
            expectedRevision: revAfterA,
            bot: {
              id: "routbot",
              name: "Too Early B",
              toolPreset: "research",
              brain: { kind: "direct_api", connectionId: "openai", modelId: "gpt-4o" },
            },
          })
          .pipe(Effect.exit);
        expect(Exit.isFailure(blockedB)).toBe(true);

        // Phase C: allow secretStore.remove, fail routines-state.json write -> secrets removed,
        // yet runtime-state persistence failure STILL keeps 'routbot' quarantined!
        failSecretRemove = false;
        failRuntimeStateWrite = true;
        const failC = yield* wagent
          .botsMutate({ action: "deleteBot", expectedRevision: revAfterA, botId: "routbot" })
          .pipe(Effect.exit);
        expect(Exit.isFailure(failC)).toBe(true);
        expect(Option.isNone(yield* realSecretStore.get(tokenKey))).toBe(true);
        expect(Option.isNone(yield* realSecretStore.get(secretKey))).toBe(true);

        // Phase D: recover routines-state.json write -> retry succeeds even with routines.json empty,
        // clears pendingRoutineCleanups & pending-cleanups.json, and unblocks same-ID recreate!
        failRuntimeStateWrite = false;
        const okD = yield* wagent.botsMutate({
          action: "deleteBot",
          expectedRevision: revAfterA,
          botId: "routbot",
        });
        expect(okD.action).toBe("deleteBot");
        const stateAfterD = yield* fs.readFileString(
          path.join(resolvedStateDir, "wagent", "routines-state.json"),
        );
        expect(JSON.parse(stateAfterD).pendingRoutineCleanups).toEqual([]);
        const pendingAfterD = yield* fs.readFileString(
          path.join(resolvedStateDir, "wagent", "pending-cleanups.json"),
        );
        expect(pendingAfterD).not.toContain("routbot");

        const recreated = yield* wagent.botsMutate({
          action: "upsertBot",
          expectedRevision: revAfterA,
          bot: {
            id: "routbot",
            name: "Routine Bot Clean",
            toolPreset: "research",
            brain: { kind: "direct_api", connectionId: "openai", modelId: "gpt-4o" },
          },
        });
        expect(recreated.action).toBe("upsertBot");
      }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
    ),
);

it.effect(
  "M4 Test 15 (R2-P2-2): crash after botRegistry.deleteBot commits and before WagentRoutineService hook runs keeps Bot quarantined on restart until hook registers and sweeps routines",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-wagent-m4-r2-p2-2-" });
        const stateDir = path.join(tempDir, "state");
        const homeDir = path.join(tempDir, "home");
        yield* fs.makeDirectory(stateDir, { recursive: true });
        yield* fs.makeDirectory(homeDir, { recursive: true });

        const envId = EnvironmentId.make("env-m4-r2-p2-2");
        const baseConfigLayer = ServerConfig.layerTest(tempDir, stateDir);
        const configCtx = yield* Layer.build(baseConfigLayer);
        const resolvedStateDir = Context.get(configCtx, ServerConfig.ServerConfig).stateDir;
        const secretStoreLayer = ServerSecretStore.layer.pipe(Layer.provide(baseConfigLayer));
        const libraryLayer = Layer.mock(LibraryService.LibraryService)({});
        const wkbLayer = Layer.mock(WkbBridgeService.WkbBridgeService)({
          status: Effect.succeed({
            installed: false,
            kbDir: null,
            cliPath: null,
            version: null,
          } as unknown as never),
        });
        const envLayer = Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
          getEnvironmentId: Effect.succeed(envId),
        });
        const settingsLayer = ServerSettings.layerTest({ wagentT3ProviderEnabled: false });
        const hostLayer = Layer.mergeAll(
          Layer.succeed(HostProcess.HomeDirectory, homeDir),
          Layer.succeed(HostProcess.Environment, {}),
          Layer.succeed(HostProcess.Platform, "darwin"),
        );
        const makeWagent = () =>
          Layer.build(
            WagentService.makeLayer({ hostEnvironmentId: envId }).pipe(
              Layer.provide(baseConfigLayer),
              Layer.provide(secretStoreLayer),
              Layer.provide(libraryLayer),
              Layer.provide(wkbLayer),
              Layer.provide(envLayer),
              Layer.provide(settingsLayer),
              Layer.provide(hostLayer),
            ),
          ).pipe(Effect.map((ctx) => Context.get(ctx, WagentService.WagentService)));

        const makeRoutine = (wagent: WagentService.WagentService["Service"]) =>
          Layer.build(
            WagentRoutineService.makeLayer({ schedulerEnabled: false }).pipe(
              Layer.provide(baseConfigLayer),
              Layer.provide(secretStoreLayer),
              Layer.provide(Layer.succeed(WagentService.WagentService, wagent)),
            ),
          ).pipe(Effect.map((ctx) => Context.get(ctx, WagentRoutineService.WagentRoutineService)));

        // Instance 1: create Bot + Routine, then pause right before WagentRoutineService hook runs (simulating pre-hook crash!)
        const wagent1 = yield* makeWagent();
        const routine1 = yield* makeRoutine(wagent1);
        const bots0 = yield* wagent1.botsQuery({ action: "listBots" });
        const rev0 = bots0.action === "listBots" ? bots0.revision : 0;
        const created = yield* wagent1.botsMutate({
          action: "upsertBot",
          expectedRevision: rev0,
          bot: {
            id: "crashbot",
            name: "Crash Bot",
            toolPreset: "research",
            brain: { kind: "direct_api", connectionId: "openai", modelId: "gpt-4o" },
          },
        });
        const rev1 = created.action === "upsertBot" ? created.revision : 0;
        yield* routine1.upsertRoutine({
          expectedRevision: 0,
          routine: {
            id: "crash-r1",
            botId: "crashbot",
            name: "Orphan Risk Routine",
            prompt: "Ping",
            enabled: true,
            schedule: { type: "webhook" },
            delivery: "none",
          },
        });

        // Register a pre-hook crash barrier before WagentRoutineService's hook finishes:
        // verify pending-cleanups.json ALREADY persisted BOTH botIds and botHookIds BEFORE botRegistry.deleteBot committed!
        const crashHit = yield* Deferred.make<void>();
        const neverResume = yield* Deferred.make<void>();
        // Simulate crash on a fresh instance where a blocking hook intercepts before routine hook runs
        const wagentCrash = yield* makeWagent();
        yield* wagentCrash.registerBotDeletedHook((_botId) =>
          Deferred.succeed(crashHit, undefined).pipe(Effect.andThen(Deferred.await(neverResume))),
        );
        const delFiber = yield* wagentCrash
          .botsMutate({ action: "deleteBot", expectedRevision: rev1, botId: "crashbot" })
          .pipe(Effect.forkScoped);
        yield* Deferred.await(crashHit);
        // Interrupt the delete fiber right after botRegistry.deleteBot committed and before routine cleanup ran!
        yield* Fiber.interrupt(delFiber);

        const persistedLedger = JSON.parse(
          yield* fs.readFileString(path.join(resolvedStateDir, "wagent", "pending-cleanups.json")),
        ) as { readonly botIds: ReadonlyArray<string>; readonly botHookIds: ReadonlyArray<string> };
        expect(persistedLedger.botIds).toContain("crashbot");
        expect(persistedLedger.botHookIds).toContain("crashbot");
        const routinesOnDiskBeforeRestart = yield* fs.readFileString(
          path.join(resolvedStateDir, "wagent", "routines.json"),
        );
        expect(routinesOnDiskBeforeRestart).toContain("crash-r1");

        // Instance 2 (Restart Step 1): WagentService boots BEFORE WagentRoutineService registers its hook!
        const wagent2 = yield* makeWagent();
        // Startup sweep MUST NOT lift quarantine while botHookIds still waits for hook registration!
        const ledgerAfterBoot1 = JSON.parse(
          yield* fs.readFileString(path.join(resolvedStateDir, "wagent", "pending-cleanups.json")),
        ) as { readonly botIds: ReadonlyArray<string>; readonly botHookIds: ReadonlyArray<string> };
        expect(ledgerAfterBoot1.botIds).toContain("crashbot");
        expect(ledgerAfterBoot1.botHookIds).toContain("crashbot");

        const bots2 = yield* wagent2.botsQuery({ action: "listBots" });
        const rev2 = bots2.action === "listBots" ? bots2.revision : 0;
        const earlyRecreate = yield* wagent2
          .botsMutate({
            action: "upsertBot",
            expectedRevision: rev2,
            bot: {
              id: "crashbot",
              name: "Early Recreate Must Fail",
              toolPreset: "research",
              brain: { kind: "direct_api", connectionId: "openai", modelId: "gpt-4o" },
            },
          })
          .pipe(Effect.exit);
        expect(Exit.isFailure(earlyRecreate)).toBe(true);

        // Instance 2 (Restart Step 2): WagentRoutineService boots and registers its hook -> sweeps 'crash-r1' & lifts quarantine!
        const routine2 = yield* makeRoutine(wagent2);
        expect((yield* routine2.listRoutines({ botId: "crashbot" })).routines).toEqual([]);
        const secretStoreCtx = yield* Layer.build(secretStoreLayer);
        const secretStore = Context.get(secretStoreCtx, ServerSecretStore.ServerSecretStore);
        expect(
          Option.isNone(yield* secretStore.get(routineSecretKey("crash-r1", "webhook-token"))),
        ).toBe(true);
        const ledgerAfterHook = JSON.parse(
          yield* fs.readFileString(path.join(resolvedStateDir, "wagent", "pending-cleanups.json")),
        ) as { readonly botIds: ReadonlyArray<string>; readonly botHookIds: ReadonlyArray<string> };
        expect(ledgerAfterHook.botIds).not.toContain("crashbot");
        expect(ledgerAfterHook.botHookIds).not.toContain("crashbot");

        // Now recreating 'crashbot' succeeds cleanly!
        const cleanRecreate = yield* wagent2.botsMutate({
          action: "upsertBot",
          expectedRevision: rev2,
          bot: {
            id: "crashbot",
            name: "Crash Bot Reborn Clean",
            toolPreset: "research",
            brain: { kind: "direct_api", connectionId: "openai", modelId: "gpt-4o" },
          },
        });
        expect(cleanRecreate.action).toBe("upsertBot");
      }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
    ),
);

it.effect(
  "M4 Test 16 (R2-P2-3): corrupt, schema-invalid, or unreadable pending-cleanups.json fails closed without resetting quarantine or overwriting the ledger",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-wagent-m4-r2-p2-3-" });
        const envId = EnvironmentId.make("env-m4-r2-p2-3");

        const bootWithStateDir = (stateDir: string) =>
          Effect.gen(function* () {
            const homeDir = path.join(stateDir, "home");
            yield* fs.makeDirectory(homeDir, { recursive: true });
            const baseConfigLayer = ServerConfig.layerTest(tempDir, stateDir);
            const secretStoreLayer = ServerSecretStore.layer.pipe(Layer.provide(baseConfigLayer));
            const ctx = yield* Layer.build(
              WagentService.makeLayer({ hostEnvironmentId: envId }).pipe(
                Layer.provide(baseConfigLayer),
                Layer.provide(secretStoreLayer),
                Layer.provide(Layer.mock(LibraryService.LibraryService)({})),
                Layer.provide(
                  Layer.mock(WkbBridgeService.WkbBridgeService)({
                    status: Effect.succeed({
                      installed: false,
                      kbDir: null,
                      cliPath: null,
                      version: null,
                    } as unknown as never),
                  }),
                ),
                Layer.provide(
                  Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
                    getEnvironmentId: Effect.succeed(envId),
                  }),
                ),
                Layer.provide(ServerSettings.layerTest({ wagentT3ProviderEnabled: false })),
                Layer.provide(
                  Layer.mergeAll(
                    Layer.succeed(HostProcess.HomeDirectory, homeDir),
                    Layer.succeed(HostProcess.Environment, {}),
                    Layer.succeed(HostProcess.Platform, "darwin"),
                  ),
                ),
              ),
            );
            return Context.get(ctx, WagentService.WagentService);
          });

        const resolveTestStateDir = (baseDir: string) =>
          Layer.build(ServerConfig.layerTest(tempDir, baseDir)).pipe(
            Effect.map((ctx) => Context.get(ctx, ServerConfig.ServerConfig).stateDir),
          );

        // Case A: Invalid JSON in pending-cleanups.json
        const baseA = path.join(tempDir, "state-corrupt-json");
        const stateA = yield* resolveTestStateDir(baseA);
        yield* fs.makeDirectory(path.join(stateA, "wagent"), { recursive: true });
        const ledgerA = path.join(stateA, "wagent", "pending-cleanups.json");
        yield* fs.writeFileString(ledgerA, "{not-valid-json");
        const wagentA = yield* bootWithStateDir(baseA);
        const upsertBotA = yield* wagentA
          .botsMutate({
            action: "upsertBot",
            expectedRevision: 0,
            bot: {
              id: "quarantined",
              name: "Should Be Refused",
              toolPreset: "research",
              brain: { kind: "direct_api", connectionId: "openai", modelId: "gpt-4o" },
            },
          })
          .pipe(Effect.exit);
        expect(Exit.isFailure(upsertBotA)).toBe(true);
        const upsertChannelA = yield* wagentA
          .botsMutate({
            action: "upsertChannel",
            expectedRevision: 0,
            channel: {
              id: "ch-blocked",
              kind: "telegram",
              label: "Blocked",
              enabled: false,
            },
          })
          .pipe(Effect.exit);
        expect(Exit.isFailure(upsertChannelA)).toBe(true);
        // Corrupt file MUST NOT have been overwritten!
        expect(yield* fs.readFileString(ledgerA)).toBe("{not-valid-json");

        // Case B: Schema mismatch in pending-cleanups.json
        const baseB = path.join(tempDir, "state-bad-schema");
        const stateB = yield* resolveTestStateDir(baseB);
        yield* fs.makeDirectory(path.join(stateB, "wagent"), { recursive: true });
        const ledgerB = path.join(stateB, "wagent", "pending-cleanups.json");
        const badSchemaText = JSON.stringify({ version: 2, botIds: "not-an-array" });
        yield* fs.writeFileString(ledgerB, badSchemaText);
        const wagentB = yield* bootWithStateDir(baseB);
        const upsertBotB = yield* wagentB
          .botsMutate({
            action: "upsertBot",
            expectedRevision: 0,
            bot: {
              id: "quarantined",
              name: "Should Be Refused B",
              toolPreset: "research",
              brain: { kind: "direct_api", connectionId: "openai", modelId: "gpt-4o" },
            },
          })
          .pipe(Effect.exit);
        expect(Exit.isFailure(upsertBotB)).toBe(true);
        expect(yield* fs.readFileString(ledgerB)).toBe(badSchemaText);

        // Case C: Non-NotFound I/O read failure (directory at pending-cleanups.json path -> EISDIR)
        const baseC = path.join(tempDir, "state-unreadable");
        const stateC = yield* resolveTestStateDir(baseC);
        const ledgerC = path.join(stateC, "wagent", "pending-cleanups.json");
        yield* fs.makeDirectory(ledgerC, { recursive: true });
        const wagentC = yield* bootWithStateDir(baseC);
        const upsertBotC = yield* wagentC
          .botsMutate({
            action: "upsertBot",
            expectedRevision: 0,
            bot: {
              id: "quarantined",
              name: "Should Be Refused C",
              toolPreset: "research",
              brain: { kind: "direct_api", connectionId: "openai", modelId: "gpt-4o" },
            },
          })
          .pipe(Effect.exit);
        expect(Exit.isFailure(upsertBotC)).toBe(true);
      }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
    ),
);

it.effect(
  "M4 Test 17 (R3-P2-1): quarantines pending-cleanup routineIds against cross-bot reuse until cleanup commits, protecting Bot B's secrets and state across retry and restart",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-wagent-m4-r3-p2-1-" });
        const baseStateDir = path.join(tempDir, "state");
        const homeDir = path.join(tempDir, "home");
        yield* fs.makeDirectory(baseStateDir, { recursive: true });
        yield* fs.makeDirectory(homeDir, { recursive: true });

        const envId = EnvironmentId.make("env-m4-r3-p2-1");
        const baseConfigLayer = ServerConfig.layerTest(tempDir, baseStateDir);
        const realSecretCtx = yield* Layer.build(
          ServerSecretStore.layer.pipe(Layer.provide(baseConfigLayer)),
        );
        const realSecretStore = Context.get(realSecretCtx, ServerSecretStore.ServerSecretStore);

        let failSecretRemove = false;
        const flakySecretStoreLayer = Layer.succeed(ServerSecretStore.ServerSecretStore, {
          ...realSecretStore,
          remove: (name) =>
            failSecretRemove && name.startsWith("wagent-routine-")
              ? Effect.fail(
                  new ServerSecretStore.SecretStoreRemoveError({
                    resource: `secret ${name}`,
                    cause: new Error("simulated secret removal error"),
                  }),
                )
              : realSecretStore.remove(name),
        });

        const buildPair = () =>
          Effect.gen(function* () {
            const wagentCtx = yield* Layer.build(
              WagentService.makeLayer({ hostEnvironmentId: envId }).pipe(
                Layer.provide(baseConfigLayer),
                Layer.provide(flakySecretStoreLayer),
                Layer.provide(Layer.mock(LibraryService.LibraryService)({})),
                Layer.provide(
                  Layer.mock(WkbBridgeService.WkbBridgeService)({
                    status: Effect.succeed({
                      installed: false,
                      kbDir: null,
                      cliPath: null,
                      version: null,
                    } as unknown as never),
                  }),
                ),
                Layer.provide(
                  Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
                    getEnvironmentId: Effect.succeed(envId),
                  }),
                ),
                Layer.provide(ServerSettings.layerTest({ wagentT3ProviderEnabled: false })),
                Layer.provide(
                  Layer.mergeAll(
                    Layer.succeed(HostProcess.HomeDirectory, homeDir),
                    Layer.succeed(HostProcess.Environment, {}),
                    Layer.succeed(HostProcess.Platform, "darwin"),
                  ),
                ),
              ),
            );
            const wagent = Context.get(wagentCtx, WagentService.WagentService);
            const routineCtx = yield* Layer.build(
              WagentRoutineService.makeLayer({ schedulerEnabled: false }).pipe(
                Layer.provide(baseConfigLayer),
                Layer.provide(flakySecretStoreLayer),
                Layer.provide(Layer.succeed(WagentService.WagentService, wagent)),
              ),
            );
            const routines = Context.get(routineCtx, WagentRoutineService.WagentRoutineService);
            return { wagent, routines };
          });

        const { wagent: wagent1, routines: routines1 } = yield* buildPair();

        // Create Bot A and Bot B
        const list0 = yield* wagent1.botsQuery({ action: "listBots" });
        const rev0 = list0.action === "listBots" ? list0.revision : 0;
        const botA = yield* wagent1.botsMutate({
          action: "upsertBot",
          expectedRevision: rev0,
          bot: {
            id: "bot-a",
            name: "Bot A",
            toolPreset: "research",
            brain: { kind: "direct_api", connectionId: "openai", modelId: "gpt-4o" },
          },
        });
        const rev1 = botA.action === "upsertBot" ? botA.revision : 0;
        const botB = yield* wagent1.botsMutate({
          action: "upsertBot",
          expectedRevision: rev1,
          bot: {
            id: "bot-b",
            name: "Bot B",
            toolPreset: "research",
            brain: { kind: "direct_api", connectionId: "openai", modelId: "gpt-4o" },
          },
        });
        const rev2 = botB.action === "upsertBot" ? botB.revision : 0;

        // Bot A creates webhook routine 'shared-r1' with HMAC secret
        yield* routines1.upsertRoutine({
          expectedRevision: 0,
          routine: {
            id: "shared-r1",
            botId: "bot-a",
            name: "Bot A Hook",
            prompt: "Run A",
            enabled: true,
            schedule: {
              type: "webhook",
              signature: {
                header: "x-sig",
                encoding: "hex",
                prefix: "sha256=",
                secret: "bot-a-secret",
              },
            },
            delivery: "none",
          },
        });

        // Delete Bot A while secretStore.remove fails: routines.json commits removal,
        // 'shared-r1' stays in pendingRoutineCleanups!
        failSecretRemove = true;
        const delAFail = yield* wagent1
          .botsMutate({ action: "deleteBot", expectedRevision: rev2, botId: "bot-a" })
          .pipe(Effect.exit);
        expect(Exit.isFailure(delAFail)).toBe(true);
        const rListAfterDelA = yield* routines1.listRoutines();
        expect(rListAfterDelA.routines).toEqual([]);

        // Healthy Bot B tries to reuse 'shared-r1' BEFORE Bot A cleanup completes -> MUST FAIL!
        const reuseBlocked = yield* routines1
          .upsertRoutine({
            expectedRevision: rListAfterDelA.revision,
            routine: {
              id: "shared-r1",
              botId: "bot-b",
              name: "Bot B Premature Reuse",
              prompt: "Run B",
              enabled: true,
              schedule: {
                type: "webhook",
                signature: {
                  header: "x-sig",
                  encoding: "hex",
                  prefix: "sha256=",
                  secret: "bot-b-secret",
                },
              },
              delivery: "none",
            },
          })
          .pipe(Effect.exit);
        expect(Exit.isFailure(reuseBlocked)).toBe(true);
        expect((yield* routines1.listRoutines({ botId: "bot-b" })).routines).toEqual([]);

        // Recover secretStore.remove and restart -> automatic boot hook sweeps Bot A's orphaned secrets
        // and clears 'shared-r1' from pendingRoutineCleanups.
        failSecretRemove = false;
        const { routines: routines2 } = yield* buildPair();
        const tokenKey = routineSecretKey("shared-r1", "webhook-token");
        const secretKey = routineSecretKey("shared-r1", "webhook-secret");
        expect(Option.isNone(yield* realSecretStore.get(tokenKey))).toBe(true);
        expect(Option.isNone(yield* realSecretStore.get(secretKey))).toBe(true);

        // Now Bot B can cleanly create 'shared-r1' with its own secrets
        const rList2 = yield* routines2.listRoutines();
        const botBRoutine = yield* routines2.upsertRoutine({
          expectedRevision: rList2.revision,
          routine: {
            id: "shared-r1",
            botId: "bot-b",
            name: "Bot B Clean Hook",
            prompt: "Run B",
            enabled: true,
            schedule: {
              type: "webhook",
              signature: {
                header: "x-sig",
                encoding: "hex",
                prefix: "sha256=",
                secret: "bot-b-clean-secret",
              },
            },
            delivery: "none",
          },
        });
        expect(botBRoutine.routine.botId).toBe("bot-b");
        const botBTokenBefore = yield* realSecretStore.get(tokenKey);
        const botBSecretBefore = yield* realSecretStore.get(secretKey);
        expect(Option.isSome(botBTokenBefore)).toBe(true);
        expect(Option.isSome(botBSecretBefore)).toBe(true);

        // Re-running deleteRoutinesForBot("bot-a") or restarting MUST NEVER touch Bot B's routine or secrets!
        expect(yield* routines2.deleteRoutinesForBot("bot-a")).toBe(0);
        expect((yield* routines2.listRoutines({ botId: "bot-b" })).routines.length).toBe(1);
        expect(Option.getOrUndefined(yield* realSecretStore.get(tokenKey))).toEqual(
          Option.getOrUndefined(botBTokenBefore),
        );
        expect(Option.getOrUndefined(yield* realSecretStore.get(secretKey))).toEqual(
          Option.getOrUndefined(botBSecretBefore),
        );
      }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
    ),
);

it.effect(
  "M4 Test 18 (R3-P2-2): corrupt pendingRoutineCleanups schema in routines-state.json fails closed on restart, preserves outer Bot quarantine and state file, and remains compatible with legacy state files",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-wagent-m4-r3-p2-2-" });
        const envId = EnvironmentId.make("env-m4-r3-p2-2");

        const buildPairForBase = (
          baseDir: string,
          options?: { readonly shouldFailSecretRemove?: () => boolean },
        ) =>
          Effect.gen(function* () {
            const homeDir = path.join(baseDir, "home");
            yield* fs.makeDirectory(homeDir, { recursive: true });
            const baseConfigLayer = ServerConfig.layerTest(tempDir, baseDir);
            const configCtx = yield* Layer.build(baseConfigLayer);
            const resolvedStateDir = Context.get(configCtx, ServerConfig.ServerConfig).stateDir;
            const realSecretCtx = yield* Layer.build(
              ServerSecretStore.layer.pipe(Layer.provide(baseConfigLayer)),
            );
            const realSecretStore = Context.get(realSecretCtx, ServerSecretStore.ServerSecretStore);
            const secretLayer = Layer.succeed(ServerSecretStore.ServerSecretStore, {
              ...realSecretStore,
              remove: (name) =>
                options?.shouldFailSecretRemove?.() === true && name.startsWith("wagent-routine-")
                  ? Effect.fail(
                      new ServerSecretStore.SecretStoreRemoveError({
                        resource: `secret ${name}`,
                        cause: new Error("simulated secret removal error"),
                      }),
                    )
                  : realSecretStore.remove(name),
            });
            const wagentCtx = yield* Layer.build(
              WagentService.makeLayer({ hostEnvironmentId: envId }).pipe(
                Layer.provide(baseConfigLayer),
                Layer.provide(secretLayer),
                Layer.provide(Layer.mock(LibraryService.LibraryService)({})),
                Layer.provide(
                  Layer.mock(WkbBridgeService.WkbBridgeService)({
                    status: Effect.succeed({
                      installed: false,
                      kbDir: null,
                      cliPath: null,
                      version: null,
                    } as unknown as never),
                  }),
                ),
                Layer.provide(
                  Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
                    getEnvironmentId: Effect.succeed(envId),
                  }),
                ),
                Layer.provide(ServerSettings.layerTest({ wagentT3ProviderEnabled: false })),
                Layer.provide(
                  Layer.mergeAll(
                    Layer.succeed(HostProcess.HomeDirectory, homeDir),
                    Layer.succeed(HostProcess.Environment, {}),
                    Layer.succeed(HostProcess.Platform, "darwin"),
                  ),
                ),
              ),
            );
            const wagent = Context.get(wagentCtx, WagentService.WagentService);
            const routineCtx = yield* Layer.build(
              WagentRoutineService.makeLayer({ schedulerEnabled: false }).pipe(
                Layer.provide(baseConfigLayer),
                Layer.provide(secretLayer),
                Layer.provide(Layer.succeed(WagentService.WagentService, wagent)),
              ),
            );
            const routines = Context.get(routineCtx, WagentRoutineService.WagentRoutineService);
            return { wagent, routines, resolvedStateDir, realSecretStore };
          });

        // Case A, B & C: Partial cleanup failure followed by schema-corrupted routines-state.json
        // (including top-level JSON `null` which must NEVER be confused with ENOENT!)
        for (const scenario of [
          {
            label: "non-array",
            corrupt: (parsedState: Record<string, unknown>) =>
              JSON.stringify(
                { ...parsedState, pendingRoutineCleanups: "corrupted-string" },
                null,
                2,
              ),
          },
          {
            label: "invalid-entry",
            corrupt: (parsedState: Record<string, unknown>) =>
              JSON.stringify(
                {
                  ...parsedState,
                  pendingRoutineCleanups: [{ routineId: "", botId: "corruptbot" }],
                },
                null,
                2,
              ),
          },
          {
            label: "top-level-null",
            corrupt: () => "null",
          },
        ] as const) {
          const baseDir = path.join(tempDir, `case-${scenario.label}`);
          let failRemove = false;
          const first = yield* buildPairForBase(baseDir, {
            shouldFailSecretRemove: () => failRemove,
          });
          const list0 = yield* first.wagent.botsQuery({ action: "listBots" });
          const rev0 = list0.action === "listBots" ? list0.revision : 0;
          const created = yield* first.wagent.botsMutate({
            action: "upsertBot",
            expectedRevision: rev0,
            bot: {
              id: "corruptbot",
              name: "Corrupt Test Bot",
              toolPreset: "research",
              brain: { kind: "direct_api", connectionId: "openai", modelId: "gpt-4o" },
            },
          });
          const rev1 = created.action === "upsertBot" ? created.revision : 0;
          yield* first.routines.upsertRoutine({
            expectedRevision: 0,
            routine: {
              id: "cr-1",
              botId: "corruptbot",
              name: "Hook",
              prompt: "Ping",
              enabled: true,
              schedule: { type: "webhook" },
              delivery: "none",
            },
          });

          // Fail secret removal so routines.json commits deletion while secrets & pendingRoutineCleanups remain
          failRemove = true;
          const delFail = yield* first.wagent
            .botsMutate({ action: "deleteBot", expectedRevision: rev1, botId: "corruptbot" })
            .pipe(Effect.exit);
          expect(Exit.isFailure(delFail)).toBe(true);

          // Corrupt routines-state.json while keeping valid JSON
          const statePath = path.join(first.resolvedStateDir, "wagent", "routines-state.json");
          const parsedState = JSON.parse(yield* fs.readFileString(statePath)) as Record<
            string,
            unknown
          >;
          const corruptedRaw = scenario.corrupt(parsedState);
          yield* fs.writeFileString(statePath, corruptedRaw);

          // Restart with secret removal healthy -> routine hook MUST STILL FAIL CLOSED and preserve outer Bot quarantine!
          failRemove = false;
          const restarted = yield* buildPairForBase(baseDir);

          // Outer pending-cleanups.json MUST still quarantine 'corruptbot' (NOT lifted!)
          const outerLedger = JSON.parse(
            yield* fs.readFileString(
              path.join(restarted.resolvedStateDir, "wagent", "pending-cleanups.json"),
            ),
          ) as {
            readonly botIds: ReadonlyArray<string>;
            readonly botHookIds: ReadonlyArray<string>;
          };
          expect(outerLedger.botIds).toContain("corruptbot");
          expect(outerLedger.botHookIds).toContain("corruptbot");

          // Recreating 'corruptbot' MUST be refused
          const listAfter = yield* restarted.wagent.botsQuery({ action: "listBots" });
          const revAfter = listAfter.action === "listBots" ? listAfter.revision : 0;
          const recreateBlocked = yield* restarted.wagent
            .botsMutate({
              action: "upsertBot",
              expectedRevision: revAfter,
              bot: {
                id: "corruptbot",
                name: "Must Remain Quarantined",
                toolPreset: "research",
                brain: { kind: "direct_api", connectionId: "openai", modelId: "gpt-4o" },
              },
            })
            .pipe(Effect.exit);
          expect(Exit.isFailure(recreateBlocked)).toBe(true);

          // Routine mutations MUST also fail closed and NEVER overwrite the corrupted state file!
          const routineMutationBlocked = yield* restarted.routines
            .deleteRoutinesForBot("corruptbot")
            .pipe(Effect.exit);
          expect(Exit.isFailure(routineMutationBlocked)).toBe(true);
          expect(yield* fs.readFileString(statePath)).toBe(corruptedRaw);
          expect(
            Option.isSome(
              yield* restarted.realSecretStore.get(routineSecretKey("cr-1", "webhook-token")),
            ),
          ).toBe(true);
        }

        // Case C: Legacy M3 routines-state.json WITHOUT pendingRoutineCleanups field loads cleanly!
        const legacyBase = path.join(tempDir, "case-legacy");
        const legacyConfigCtx = yield* Layer.build(ServerConfig.layerTest(tempDir, legacyBase));
        const legacyStateDir = Context.get(legacyConfigCtx, ServerConfig.ServerConfig).stateDir;
        yield* fs.makeDirectory(path.join(legacyStateDir, "wagent"), { recursive: true });
        yield* fs.writeFileString(
          path.join(legacyStateDir, "wagent", "routines-state.json"),
          JSON.stringify({
            version: 1,
            recentRuns: [],
            replayKeys: [],
            pendingWebhooks: [],
            updatedAt: "2026-01-01T00:00:00.000Z",
          }),
        );
        const legacy = yield* buildPairForBase(legacyBase);
        const legacyList = yield* legacy.wagent.botsQuery({ action: "listBots" });
        const legacyRev = legacyList.action === "listBots" ? legacyList.revision : 0;
        yield* legacy.wagent.botsMutate({
          action: "upsertBot",
          expectedRevision: legacyRev,
          bot: {
            id: "legacybot",
            name: "Legacy Bot",
            toolPreset: "research",
            brain: { kind: "direct_api", connectionId: "openai", modelId: "gpt-4o" },
          },
        });
        const legacyRoutine = yield* legacy.routines.upsertRoutine({
          expectedRevision: 0,
          routine: {
            id: "legacy-r1",
            botId: "legacybot",
            name: "Legacy Routine",
            prompt: "OK",
            enabled: true,
            schedule: { type: "webhook" },
            delivery: "none",
          },
        });
        expect(legacyRoutine.routine.id).toBe("legacy-r1");
      }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
    ),
);
