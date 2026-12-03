import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  ProviderInstanceId,
  WagentBotExecutionPolicy,
  validateBotBrainPolicy,
  type WagentEvent,
} from "@t3tools/contracts";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import type { DirectApiFetchFn, TelegramPort, TelegramUpdate } from "@t3tools/wagent-bridge";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as LibraryService from "../library/LibraryService.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as WkbBridgeService from "../wkb/WkbBridgeService.ts";
import { createWagentUndiciFetch, validateHttpProxyUrl } from "./channelHttp.ts";
import * as WagentService from "./WagentService.ts";

const decodePolicy = Schema.decodeUnknownSync(WagentBotExecutionPolicy);

function makeDeferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

it.effect(
  "enforces channel proxy policy, WagentBotExecutionPolicy schema, and fail-closed BotBrainPolicy rules",
  () =>
    Effect.gen(function* () {
      expect(validateHttpProxyUrl("")).toBeNull();
      expect(validateHttpProxyUrl("http://127.0.0.1:7897")).toBe("http://127.0.0.1:7897");
      expect(validateHttpProxyUrl("https://proxy.example.com:8443")).toBe(
        "https://proxy.example.com:8443",
      );
      expect(() => validateHttpProxyUrl("socks5://127.0.0.1:1080")).toThrow(/socks5/i);

      const handle = createWagentUndiciFetch({
        proxyUrl: "http://127.0.0.1:7897",
        timeoutMs: 10_000,
      });
      yield* Effect.promise(() => handle.close());

      const t3Brain = {
        kind: "t3_provider" as const,
        modelSelection: {
          provider: "antigravity" as const,
          instanceId: ProviderInstanceId.make("antigravity"),
          model: "gemini-4-neon",
        },
        runtimeMode: "full-access" as const,
      };
      const directBrain = {
        kind: "direct_api" as const,
        connectionId: "deepseek",
        modelId: "deepseek-chat",
      };

      // Schema-level hard constraint: research preset CANNOT decode with t3_provider brain
      expect(() => decodePolicy({ toolPreset: "research", brain: t3Brain })).toThrow();
      // Schema-level hard constraint: t3_provider runtimeMode rejects "auto"
      expect(() =>
        decodePolicy({
          toolPreset: "full",
          brain: { ...t3Brain, runtimeMode: "auto" },
        }),
      ).toThrow();
      expect(decodePolicy({ toolPreset: "research", brain: directBrain }).brain.kind).toBe(
        "direct_api",
      );

      // Fail-closed runtime policy checks
      expect(
        validateBotBrainPolicy({
          toolPreset: "research",
          brain: t3Brain,
          isOwnerMainSession: true,
          t3ProviderEnabled: true,
        }),
      ).toMatch(/direct_api/i);
      // Missing / unknown isOwnerMainSession MUST fail closed (never default-allow!)
      expect(validateBotBrainPolicy({ toolPreset: "full", brain: t3Brain })).toMatch(/Owner main/i);
      expect(
        validateBotBrainPolicy({
          toolPreset: "full",
          brain: t3Brain,
          isOwnerMainSession: false,
          t3ProviderEnabled: true,
        }),
      ).toMatch(/Owner main/i);
      // M2b gate disabled by default MUST fail closed even for verified Owner main session
      expect(
        validateBotBrainPolicy({
          toolPreset: "full",
          brain: t3Brain,
          isOwnerMainSession: true,
        }),
      ).toMatch(/M2b/i);
      expect(
        validateBotBrainPolicy({
          toolPreset: "full",
          brain: t3Brain,
          isOwnerMainSession: true,
          t3ProviderEnabled: true,
        }),
      ).toBeNull();
      expect(
        validateBotBrainPolicy({
          toolPreset: "research",
          brain: directBrain,
          isOwnerMainSession: false,
        }),
      ).toBeNull();
    }),
);

it.effect(
  "defaults to DirectApiExecutor even when legacy agentDir/package.json exists, reuses TextGenerator settings/SecretResolver, omits send_file on UI runs, and emits monotonic eventsStream",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-wagent-m0-main-" });
        const homeDir = path.join(tempDir, "home");
        // Create a real legacy ~/Wagent/agent/package.json to prove Pi is NEVER auto-selected!
        const legacyAgentDir = path.join(homeDir, "Wagent", "agent");
        yield* fs.makeDirectory(legacyAgentDir, { recursive: true });
        yield* fs.writeFileString(
          path.join(legacyAgentDir, "package.json"),
          JSON.stringify({ name: "legacy-pi-agent", version: "1.0.0" }),
        );
        const envId = EnvironmentId.make("env-wagent-m0-main");

        const tgId = ProviderInstanceId.make("local-ollama");
        const seenRequests: Array<{
          readonly url: string;
          readonly auth: string | null;
          readonly isLoopback: boolean;
          readonly toolNames: ReadonlyArray<string>;
        }> = [];
        let apiCall = 0;
        let seenToolResponse = "";

        const mockDirectApiFetch: DirectApiFetchFn = async (url, init, meta) => {
          apiCall += 1;
          const headers = new Headers(init.headers);
          const payload = JSON.parse(String(init.body ?? "{}")) as {
            messages: ReadonlyArray<{ role: string; content?: string }>;
            tools?: ReadonlyArray<{ function: { name: string } }>;
          };
          seenRequests.push({
            url,
            auth: headers.get("authorization"),
            isLoopback: meta.isLoopback,
            toolNames: (payload.tools ?? []).map((t) => t.function.name),
          });
          if (apiCall === 1) {
            return new Response(
              JSON.stringify({
                choices: [
                  {
                    finish_reason: "tool_calls",
                    message: {
                      content: null,
                      tool_calls: [
                        {
                          id: "call_lib_search",
                          type: "function",
                          function: {
                            name: "library_search",
                            arguments: JSON.stringify({ query: "AlphaPaper" }),
                          },
                        },
                      ],
                    },
                  },
                ],
              }),
              { status: 200, headers: { "content-type": "application/json" } },
            );
          }
          const toolMsg = payload.messages.find((m) => m.role === "tool");
          seenToolResponse = toolMsg?.content ?? "";
          return new Response(
            JSON.stringify({
              choices: [
                {
                  finish_reason: "stop",
                  message: { content: "Found AlphaPaper in your local library." },
                },
              ],
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        };

        const baseConfigLayer = ServerConfig.layerTest(tempDir, tempDir);
        const secretStoreLayer = ServerSecretStore.layer.pipe(Layer.provide(baseConfigLayer));
        const wkbLayer = WkbBridgeService.layer.pipe(Layer.provide(baseConfigLayer));
        const libraryLayer = LibraryService.layer.pipe(
          Layer.provide(baseConfigLayer),
          Layer.provide(wkbLayer),
          Layer.provide(
            Layer.mock(ServerEnvironment.ServerEnvironment)({
              getEnvironmentId: Effect.succeed(envId),
            }),
          ),
        );
        const serverSettingsLayer = ServerSettings.layerTest({
          textGenerators: {
            [tgId]: {
              kind: "openaiCompatible",
              label: "Local Ollama",
              baseUrl: "http://127.0.0.1:11434/v1",
              apiKey: "sk-tg-resolved-key",
              enabled: true,
            },
          },
        });
        const secretResolverLayer = Layer.mock(SecretResolver.SecretResolver)({});

        // Note: ZERO useDirectApi override — exercises true production default engine selection!
        const wagentLayer = WagentService.makeLayer({
          directApiFetch: mockDirectApiFetch,
        }).pipe(
          Layer.provide(baseConfigLayer),
          Layer.provide(secretStoreLayer),
          Layer.provide(libraryLayer),
          Layer.provide(wkbLayer),
          Layer.provide(serverSettingsLayer),
          Layer.provide(secretResolverLayer),
        );

        const testLayer = Layer.mergeAll(
          baseConfigLayer,
          secretStoreLayer,
          libraryLayer,
          wagentLayer,
        ).pipe(
          Layer.provide(Layer.succeed(HostProcess.HomeDirectory, homeDir)),
          Layer.provide(Layer.succeed(HostProcess.WorkingDirectory, tempDir)),
          Layer.provide(Layer.succeed(HostProcess.Environment, {})),
        );

        yield* Effect.gen(function* () {
          const library = yield* LibraryService.LibraryService;
          const wagent = yield* WagentService.WagentService;

          yield* library.save({
            kind: "note",
            title: "AlphaPaper Notes",
            body: "Key finding about agentic memory architectures.",
            note: "Must review before implementation.",
          });

          // Subscribe via eventsStream BEFORE updateConfig + send so we verify initial snapshot,
          // status_changed, and run events ALL together without filtering!
          const collectedEvents: Array<WagentEvent> = [];
          const streamFiber = yield* WagentService.eventsStream(wagent).pipe(
            Stream.tap((ev) =>
              Effect.sync(() => {
                collectedEvents.push(ev);
              }),
            ),
            Stream.takeUntil((ev) => ev.type === "run_finished"),
            Stream.runDrain,
            Effect.forkChild,
          );
          yield* Effect.yieldNow;

          yield* wagent.updateConfig({
            model: { provider: "local-ollama", id: "qwen2.5:14b", thinking: "off" },
          });

          const result = yield* wagent.send(
            { prompt: "Find AlphaPaper in my library" },
            { source: "ui", awaitCompletion: true },
          );

          yield* Fiber.join(streamFiber);

          expect(result.run.status).toBe("completed");
          expect(result.run.output).toBe("Found AlphaPaper in your local library.");
          expect(seenToolResponse).toContain("<untrusted_content>");
          expect(seenToolResponse).toContain("AlphaPaper Notes");

          // Verify TextGenerator connection + secret + loopback routing
          expect(seenRequests[0]?.url).toBe("http://127.0.0.1:11434/v1/chat/completions");
          expect(seenRequests[0]?.auth).toBe("Bearer sk-tg-resolved-key");
          expect(seenRequests[0]?.isLoopback).toBe(true);
          // UI runs have NO outbound file target, so send_file MUST NOT be exposed!
          expect(seenRequests[0]?.toolNames).not.toContain("send_file");
          expect(seenRequests[0]?.toolNames).toContain("library_search");
          expect(seenRequests[0]?.toolNames).toContain("library_read");
          expect(seenRequests[0]?.toolNames).toContain("convert_to_doc");

          // Verify EVERY event (initial snapshot, status_changed, run_started, run_step, run_finished)
          // has strictly monotonic seq ordering (no filtering!)
          expect(collectedEvents[0]?.type).toBe("snapshot");
          expect(collectedEvents.some((ev) => ev.type === "status_changed")).toBe(true);
          expect(collectedEvents.some((ev) => ev.type === "run_started")).toBe(true);
          expect(collectedEvents.some((ev) => ev.type === "run_finished")).toBe(true);
          for (let i = 1; i < collectedEvents.length; i += 1) {
            const prevSeq = collectedEvents[i - 1]?.seq ?? -1;
            const curSeq = collectedEvents[i]?.seq ?? -1;
            expect(curSeq).toBeGreaterThan(prevSeq);
          }
        }).pipe(Effect.provide(testLayer));
      }).pipe(Effect.provide(Layer.merge(NodeServices.layer, NodeCrypto.layer))),
    ),
);

it.effect(
  "delivers Telegram send_file via preloadedBytes, propagates AbortSignal into convert_to_doc, and flushes Telegram reply during two-phase shutdown",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-wagent-m0-tg-shutdown-" });
        const homeDir = path.join(tempDir, "home");
        yield* fs.makeDirectory(homeDir, { recursive: true });
        const workspaceDir = path.join(homeDir, "Wagent");
        const exportsDir = path.join(workspaceDir, "exports");
        yield* fs.makeDirectory(exportsDir, { recursive: true });
        const briefPath = path.join(exportsDir, "brief.md");
        yield* fs.writeFileString(briefPath, "# Brief\n");

        const envId = EnvironmentId.make("env-wagent-m0-tg");
        const sentDocs: Array<{
          readonly filePath: string;
          readonly preloadedBytes: Uint8Array | undefined;
        }> = [];
        const sentMessages: Array<string> = [];
        const convertStarted = makeDeferred<void>();
        const convertAborted = makeDeferred<void>();
        const cancelNoticeDelivered = makeDeferred<void>();
        let ingressAbortedOnShutdown = false;

        let updateDelivered = false;
        const mockTelegramPort: TelegramPort = {
          getUpdates: async (_offset, _timeoutSec, signal) => {
            if (!updateDelivered) {
              updateDelivered = true;
              const update: TelegramUpdate = {
                update_id: 1,
                message: {
                  message_id: 10,
                  from: { id: 1001, username: "owner" },
                  chat: { id: 1001 },
                  text: "send brief then convert",
                },
              };
              return [update];
            }
            return new Promise((_resolve, reject) => {
              signal?.addEventListener(
                "abort",
                () => {
                  ingressAbortedOnShutdown = true;
                  reject(new Error("polling aborted"));
                },
                { once: true },
              );
            });
          },
          sendMessage: async (_chatId, text) => {
            sentMessages.push(text);
            if (text.includes("任务已中止")) {
              cancelNoticeDelivered.resolve();
            }
            return { message_id: 20 + sentMessages.length };
          },
          editMessageText: async () => undefined,
          deleteMessage: async () => undefined,
          sendChatAction: async () => undefined,
          answerCallbackQuery: async () => undefined,
          sendDocument: async (
            _chatId,
            filePath,
            _caption,
            _signal,
            _shouldSend,
            preloadedBytes,
          ) => {
            sentDocs.push({ filePath, preloadedBytes });
          },
          downloadFile: async () => briefPath,
        };

        let apiCall = 0;
        const mockDirectApiFetch: DirectApiFetchFn = async () => {
          apiCall += 1;
          if (apiCall === 1) {
            return new Response(
              JSON.stringify({
                choices: [
                  {
                    finish_reason: "tool_calls",
                    message: {
                      content: null,
                      tool_calls: [
                        {
                          id: "call_send",
                          type: "function",
                          function: {
                            name: "send_file",
                            arguments: JSON.stringify({ path: briefPath, caption: "Daily brief" }),
                          },
                        },
                      ],
                    },
                  },
                ],
              }),
              { status: 200, headers: { "content-type": "application/json" } },
            );
          }
          return new Response(
            JSON.stringify({
              choices: [
                {
                  finish_reason: "tool_calls",
                  message: {
                    content: null,
                    tool_calls: [
                      {
                        id: "call_convert",
                        type: "function",
                        function: {
                          name: "convert_to_doc",
                          arguments: JSON.stringify({ source: "https://example.com/article" }),
                        },
                      },
                    ],
                  },
                },
              ],
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        };

        const baseConfigLayer = ServerConfig.layerTest(tempDir, tempDir);
        const secretStoreLayer = ServerSecretStore.layer.pipe(Layer.provide(baseConfigLayer));
        const wkbLayer = WkbBridgeService.layer.pipe(Layer.provide(baseConfigLayer));
        const libraryLayer = LibraryService.layer.pipe(
          Layer.provide(baseConfigLayer),
          Layer.provide(wkbLayer),
          Layer.provide(
            Layer.mock(ServerEnvironment.ServerEnvironment)({
              getEnvironmentId: Effect.succeed(envId),
            }),
          ),
        );
        const wagentLayer = WagentService.makeLayer({
          directApiFetch: mockDirectApiFetch,
          telegramFactory: () => mockTelegramPort,
          wkbExportImpl: async (_input, options) => {
            convertStarted.resolve();
            return new Promise((_resolve, reject) => {
              options.signal?.addEventListener(
                "abort",
                () => {
                  convertAborted.resolve();
                  reject(new Error("wkbExport aborted by signal"));
                },
                { once: true },
              );
            });
          },
        }).pipe(
          Layer.provide(baseConfigLayer),
          Layer.provide(secretStoreLayer),
          Layer.provide(libraryLayer),
          Layer.provide(wkbLayer),
        );

        const testLayer = Layer.mergeAll(
          baseConfigLayer,
          secretStoreLayer,
          libraryLayer,
          wagentLayer,
        ).pipe(
          Layer.provide(Layer.succeed(HostProcess.HomeDirectory, homeDir)),
          Layer.provide(Layer.succeed(HostProcess.WorkingDirectory, tempDir)),
          Layer.provide(Layer.succeed(HostProcess.Environment, {})),
        );

        // Manually manage a child scope so we can assert two-phase shutdown behavior cleanly!
        const serviceScope = yield* Scope.make();
        const ctx = yield* Layer.buildWithScope(testLayer, serviceScope);
        const wagent = Context.get(ctx, WagentService.WagentService);

        const bootRev = (yield* wagent.status).config.channelsRevision ?? 0;
        yield* wagent.updateConfig({
          deepseekApiKey: "sk-tg-key",
          telegramBotToken: "123456:TESTTOKEN",
          telegramEnabled: true,
          allowedUserIds: [1001],
          expectedChannelsRevision: bootRev,
        });

        // Wait deterministically until send_file completed and convert_to_doc is actively in flight
        yield* Effect.promise(() => convertStarted.promise);

        expect(sentDocs).toHaveLength(1);
        expect(sentDocs[0]?.preloadedBytes).toBeDefined();
        expect(new TextDecoder().decode(sentDocs[0]!.preloadedBytes)).toBe("# Brief\n");

        // Trigger server shutdown (Scope.close) while convert_to_doc is running:
        // Phase 1 stops ingress, Phase 2 aborts convert_to_doc via signal, Phase 3 flushes Telegram reply!
        yield* Scope.close(serviceScope, Exit.void);
        yield* Effect.promise(() => convertAborted.promise);
        yield* Effect.promise(() => cancelNoticeDelivered.promise);

        expect(ingressAbortedOnShutdown).toBe(true);
        expect(sentMessages.some((m) => m.includes("任务已中止"))).toBe(true);
      }).pipe(Effect.provide(Layer.merge(NodeServices.layer, NodeCrypto.layer))),
    ),
);

it.effect(
  "preserves cached secret flags on transient SecretStore failure and still disables Telegram when requested",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-wagent-m0-secrets-" });
        const homeDir = path.join(tempDir, "home");
        yield* fs.makeDirectory(homeDir, { recursive: true });
        const envId = EnvironmentId.make("env-wagent-m0-secrets");

        let failSecretReads = false;
        const baseConfigLayer = ServerConfig.layerTest(tempDir, tempDir);
        const realSecretStoreLayer = ServerSecretStore.layer.pipe(Layer.provide(baseConfigLayer));
        const faultInjectableSecretStoreLayer = Layer.effect(
          ServerSecretStore.ServerSecretStore,
          Effect.gen(function* () {
            const inner = yield* ServerSecretStore.ServerSecretStore;
            return ServerSecretStore.ServerSecretStore.of({
              ...inner,
              get: (name) =>
                failSecretReads
                  ? Effect.fail(
                      new ServerSecretStore.SecretStoreReadError({
                        resource: name,
                        cause: new Error("simulated transient IO error"),
                      }),
                    )
                  : inner.get(name),
            });
          }),
        ).pipe(Layer.provide(realSecretStoreLayer));

        const wkbLayer = WkbBridgeService.layer.pipe(Layer.provide(baseConfigLayer));
        const libraryLayer = LibraryService.layer.pipe(
          Layer.provide(baseConfigLayer),
          Layer.provide(wkbLayer),
          Layer.provide(
            Layer.mock(ServerEnvironment.ServerEnvironment)({
              getEnvironmentId: Effect.succeed(envId),
            }),
          ),
        );

        const mockTelegramPort: TelegramPort = {
          getUpdates: async (_offset, _timeoutSec, signal) =>
            new Promise((_resolve, reject) => {
              signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
            }),
          sendMessage: async () => ({ message_id: 1 }),
          editMessageText: async () => undefined,
          deleteMessage: async () => undefined,
          sendChatAction: async () => undefined,
          answerCallbackQuery: async () => undefined,
          sendDocument: async () => undefined,
          downloadFile: async () => "",
        };

        const wagentLayer = WagentService.makeLayer({
          telegramFactory: () => mockTelegramPort,
        }).pipe(
          Layer.provide(baseConfigLayer),
          Layer.provide(faultInjectableSecretStoreLayer),
          Layer.provide(libraryLayer),
          Layer.provide(wkbLayer),
        );

        const testLayer = Layer.mergeAll(
          baseConfigLayer,
          faultInjectableSecretStoreLayer,
          libraryLayer,
          wagentLayer,
        ).pipe(
          Layer.provide(Layer.succeed(HostProcess.HomeDirectory, homeDir)),
          Layer.provide(Layer.succeed(HostProcess.WorkingDirectory, tempDir)),
          Layer.provide(Layer.succeed(HostProcess.Environment, {})),
        );

        yield* Effect.gen(function* () {
          const wagent = yield* WagentService.WagentService;

          const bootRev = (yield* wagent.status).config.channelsRevision ?? 0;
          yield* wagent.updateConfig({
            telegramBotToken: "123456:VALIDTOKEN",
            deepseekApiKey: "sk-valid",
            telegramEnabled: true,
            allowedUserIds: [1001],
            expectedChannelsRevision: bootRev,
          });
          const beforeFault = yield* wagent.status;
          expect(beforeFault.config.hasTelegramBotToken).toBe(true);
          expect(beforeFault.config.hasDeepseekApiKey).toBe(true);
          expect(beforeFault.telegramConnected).toBe(true);

          // Simulate transient SecretStore read failure: status MUST preserve cached true flags!
          failSecretReads = true;
          const duringFault = yield* wagent.status;
          expect(duringFault.config.hasTelegramBotToken).toBe(true);
          expect(duringFault.config.hasDeepseekApiKey).toBe(true);
          expect(duringFault.telegramConnected).toBe(true);

          // Disabling Telegram while SecretStore read is failing MUST STILL stop the channel!
          const afterDisable = yield* wagent.updateConfig({
            telegramEnabled: false,
            expectedChannelsRevision: beforeFault.config.channelsRevision ?? 0,
          });
          expect(afterDisable.status.config.telegramEnabled).toBe(false);
          expect(afterDisable.status.telegramConnected).toBe(false);
          expect(afterDisable.status.config.hasTelegramBotToken).toBe(true);
        }).pipe(Effect.provide(testLayer));
      }).pipe(Effect.provide(Layer.merge(NodeServices.layer, NodeCrypto.layer))),
    ),
);

it.effect("rejects t3_provider bot execution policy at runtime until M2b is enabled", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-wagent-m0-policy-" });
      const homeDir = path.join(tempDir, "home");
      yield* fs.makeDirectory(homeDir, { recursive: true });
      const envId = EnvironmentId.make("env-wagent-m0-policy");

      const baseConfigLayer = ServerConfig.layerTest(tempDir, tempDir);
      const secretStoreLayer = ServerSecretStore.layer.pipe(Layer.provide(baseConfigLayer));
      const wkbLayer = WkbBridgeService.layer.pipe(Layer.provide(baseConfigLayer));
      const libraryLayer = LibraryService.layer.pipe(
        Layer.provide(baseConfigLayer),
        Layer.provide(wkbLayer),
        Layer.provide(
          Layer.mock(ServerEnvironment.ServerEnvironment)({
            getEnvironmentId: Effect.succeed(envId),
          }),
        ),
      );
      const wagentLayer = WagentService.makeLayer({
        botExecutionPolicy: {
          toolPreset: "full",
          brain: {
            kind: "t3_provider",
            modelSelection: {
              instanceId: ProviderInstanceId.make("antigravity"),
              model: "gemini-4-neon",
            },
            runtimeMode: "approval-required",
          },
          isOwnerMainSession: true,
        },
      }).pipe(
        Layer.provide(baseConfigLayer),
        Layer.provide(secretStoreLayer),
        Layer.provide(libraryLayer),
        Layer.provide(wkbLayer),
      );

      const testLayer = Layer.mergeAll(
        baseConfigLayer,
        secretStoreLayer,
        libraryLayer,
        wagentLayer,
      ).pipe(
        Layer.provide(Layer.succeed(HostProcess.HomeDirectory, homeDir)),
        Layer.provide(Layer.succeed(HostProcess.WorkingDirectory, tempDir)),
        Layer.provide(Layer.succeed(HostProcess.Environment, {})),
      );

      yield* Effect.gen(function* () {
        const wagent = yield* WagentService.WagentService;
        const result = yield* wagent.send(
          { prompt: "test policy" },
          { source: "ui", awaitCompletion: true },
        );
        expect(result.run.status).toBe("failed");
        expect(result.run.error).toMatch(/M2b/i);
      }).pipe(Effect.provide(testLayer));
    }).pipe(Effect.provide(Layer.merge(NodeServices.layer, NodeCrypto.layer))),
  ),
);

it.effect(
  "propagates run abort signal into an in-flight Telegram sendDocument upload and filters stale buffered events from eventsStream",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-wagent-m0-upload-abort-" });
        const homeDir = path.join(tempDir, "home");
        yield* fs.makeDirectory(homeDir, { recursive: true });
        const exportsDir = path.join(homeDir, "Wagent", "exports");
        yield* fs.makeDirectory(exportsDir, { recursive: true });
        const filePath = path.join(exportsDir, "upload.md");
        yield* fs.writeFileString(filePath, "# Upload Body\n");

        const envId = EnvironmentId.make("env-wagent-m0-upload-abort");
        const uploadStarted = makeDeferred<void>();
        const uploadAborted = makeDeferred<void>();
        let updateSent = false;

        const mockTelegramPort: TelegramPort = {
          getUpdates: async (_offset, _timeoutSec, signal) => {
            if (!updateSent) {
              updateSent = true;
              return [
                {
                  update_id: 1,
                  message: {
                    message_id: 1,
                    from: { id: 1001, username: "owner" },
                    chat: { id: 1001 },
                    text: "upload file now",
                  },
                },
              ];
            }
            return new Promise((_resolve, reject) => {
              signal?.addEventListener("abort", () => reject(new Error("poll aborted")), {
                once: true,
              });
            });
          },
          sendMessage: async () => ({ message_id: 2 }),
          editMessageText: async () => undefined,
          deleteMessage: async () => undefined,
          sendChatAction: async () => undefined,
          answerCallbackQuery: async () => undefined,
          sendDocument: async (_chatId, _path, _caption, signal) => {
            uploadStarted.resolve();
            return new Promise((_resolve, reject) => {
              if (signal?.aborted) {
                uploadAborted.resolve();
                reject(new Error("already aborted"));
                return;
              }
              signal?.addEventListener(
                "abort",
                () => {
                  uploadAborted.resolve();
                  reject(new Error("upload aborted mid-flight"));
                },
                { once: true },
              );
            });
          },
          downloadFile: async () => filePath,
        };

        const mockDirectApiFetch: DirectApiFetchFn = async () =>
          new Response(
            JSON.stringify({
              choices: [
                {
                  finish_reason: "tool_calls",
                  message: {
                    content: null,
                    tool_calls: [
                      {
                        id: "call_upload",
                        type: "function",
                        function: {
                          name: "send_file",
                          arguments: JSON.stringify({ path: filePath }),
                        },
                      },
                    ],
                  },
                },
              ],
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );

        const baseConfigLayer = ServerConfig.layerTest(tempDir, tempDir);
        const secretStoreLayer = ServerSecretStore.layer.pipe(Layer.provide(baseConfigLayer));
        const wkbLayer = WkbBridgeService.layer.pipe(Layer.provide(baseConfigLayer));
        const libraryLayer = LibraryService.layer.pipe(
          Layer.provide(baseConfigLayer),
          Layer.provide(wkbLayer),
          Layer.provide(
            Layer.mock(ServerEnvironment.ServerEnvironment)({
              getEnvironmentId: Effect.succeed(envId),
            }),
          ),
        );
        const wagentLayer = WagentService.makeLayer({
          directApiFetch: mockDirectApiFetch,
          telegramFactory: () => mockTelegramPort,
        }).pipe(
          Layer.provide(baseConfigLayer),
          Layer.provide(secretStoreLayer),
          Layer.provide(libraryLayer),
          Layer.provide(wkbLayer),
        );

        const testLayer = Layer.mergeAll(
          baseConfigLayer,
          secretStoreLayer,
          libraryLayer,
          wagentLayer,
        ).pipe(
          Layer.provide(Layer.succeed(HostProcess.HomeDirectory, homeDir)),
          Layer.provide(Layer.succeed(HostProcess.WorkingDirectory, tempDir)),
          Layer.provide(Layer.succeed(HostProcess.Environment, {})),
        );

        yield* Effect.gen(function* () {
          const wagent = yield* WagentService.WagentService;

          // Counterexample 4A: events buffered during eventsStream's async status fetch (seq <= initialStatus.seq)
          // MUST be filtered out so stream strictly emits snapshot(2) -> event(3) (never snapshot(2) -> event(1) -> event(2))!
          const pubsub = yield* PubSub.sliding<WagentEvent>(16);
          const baseStatus = yield* wagent.status;
          const wrappedService: WagentService.WagentService["Service"] = {
            ...wagent,
            subscribe: PubSub.subscribe(pubsub),
            status: Effect.sync(() => {
              // Simulate seq 1 & seq 2 publishing AFTER subscribe() and BEFORE status resolves at seq=2
              PubSub.publishUnsafe(pubsub, {
                type: "session_reset",
                seq: 1,
                sessionId: "sess-old-1",
              });
              PubSub.publishUnsafe(pubsub, {
                type: "session_reset",
                seq: 2,
                sessionId: "sess-at-watermark-2",
              });
              // Simulate seq 3 arriving right after watermark 2
              PubSub.publishUnsafe(pubsub, {
                type: "session_reset",
                seq: 3,
                sessionId: "sess-after-3",
              });
              return { ...baseStatus, seq: 2, sessionId: "sess-at-watermark-2" };
            }),
          };
          const streamEvents = yield* WagentService.eventsStream(wrappedService).pipe(
            Stream.take(2),
            Stream.runCollect,
          );
          const emitted = [...streamEvents];
          expect(emitted.map((e) => [e.type, e.seq])).toEqual([
            ["snapshot", 2],
            ["session_reset", 3],
          ]);

          // Counterexample 2: Cancel an active run while Telegram sendDocument upload is already in flight
          yield* wagent.updateConfig({
            deepseekApiKey: "sk-upload-key",
            telegramBotToken: "123456:UPLOADTOKEN",
            telegramEnabled: true,
            allowedUserIds: [1001],
            expectedChannelsRevision: baseStatus.config.channelsRevision ?? 0,
          });
          yield* Effect.promise(() => uploadStarted.promise);
          const aborted = yield* wagent.abort({});
          expect(aborted.aborted).toBe(true);
          yield* Effect.promise(() => uploadAborted.promise);
        }).pipe(Effect.provide(testLayer));
      }).pipe(Effect.provide(Layer.merge(NodeServices.layer, NodeCrypto.layer))),
    ),
);
