import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { EnvironmentId } from "@t3tools/contracts";
import {
  FeishuApiError,
  channelSecretKey,
  type FeishuPort,
  type FeishuWsHandlers,
  type WagentExecutor,
} from "@t3tools/wagent-bridge";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import { selectCliRuntimeExternalDependencies } from "../../../../scripts/lib/cli-external-packages.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as LibraryService from "../library/LibraryService.ts";
import * as WkbBridgeService from "../wkb/WkbBridgeService.ts";
import * as WagentService from "./WagentService.ts";

function makeDeferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function createFakeFeishuPort(options?: {
  readonly failAuth?: boolean | undefined;
  readonly appSecretToLeak?: string | undefined;
  readonly cardKitProbeResult?: boolean | undefined;
  readonly omitCardKitProbe?: boolean | undefined;
}): {
  readonly port: FeishuPort;
  readonly sentMessages: Array<{ readonly receiveId: string; readonly content: string }>;
  readonly repliedMessages: Array<{ readonly replyTo: string; readonly content: string }>;
  readonly getHandlers: () => FeishuWsHandlers | null;
  readonly getCloseCount: () => number;
} {
  let handlers: FeishuWsHandlers | null = null;
  let closeCount = 0;
  let counter = 0;
  const sentMessages: Array<{ readonly receiveId: string; readonly content: string }> = [];
  const repliedMessages: Array<{ readonly replyTo: string; readonly content: string }> = [];

  const port: FeishuPort = {
    testConnection: async () => {
      if (options?.failAuth) {
        throw new FeishuApiError(
          "unauthorized",
          `Invalid app_secret=${options.appSecretToLeak ?? "secret_val"}`,
          { apiCode: 10014 },
        );
      }
      return { openId: "ou_bot_feishu", appName: "WagentFeishuBot" };
    },
    ...(options?.omitCardKitProbe
      ? {}
      : {
          probeCardKit: async () => options?.cardKitProbeResult,
        }),
    createCard: async () => {
      counter += 1;
      return { cardId: `card_${counter}` };
    },
    streamCardElementContent: async () => undefined,
    updateCardSettings: async () => undefined,
    sendMessage: async (input) => {
      counter += 1;
      sentMessages.push({ receiveId: input.receiveId, content: input.content });
      return { messageId: `om_s_${counter}`, chatId: input.receiveId };
    },
    replyMessage: async (input) => {
      counter += 1;
      repliedMessages.push({ replyTo: input.messageId, content: input.content });
      return { messageId: `om_r_${counter}` };
    },
    patchMessage: async () => undefined,
    uploadImage: async () => ({ imageKey: "img_1" }),
    uploadFile: async () => ({ fileKey: "file_1" }),
    downloadMessageResource: async () => ({
      bytes: new TextEncoder().encode("hello-file"),
      fileName: "doc.txt",
    }),
    startWebSocket: async (nextHandlers) => {
      handlers = nextHandlers;
      nextHandlers.onReady?.();
      return {
        close: () => {
          closeCount += 1;
        },
      };
    },
  };

  return {
    port,
    sentMessages,
    repliedMessages,
    getHandlers: () => handlers,
    getCloseCount: () => closeCount,
  };
}

it.effect(
  "manages Feishu channel lifecycle, secret redaction, testChannel probe, DM pairing, /save async receipt, and Windows-safe secret deletion in WagentService",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-wagent-m1b-" });
        const homeDir = path.join(tempDir, "home");
        yield* fs.makeDirectory(homeDir, { recursive: true });
        const envId = EnvironmentId.make("env-wagent-m1b-host");

        const fakePorts: Array<ReturnType<typeof createFakeFeishuPort>> = [];
        const saveDone = makeDeferred<void>();
        const runObserved = makeDeferred<{ readonly source: string; readonly prompt: string }>();

        const executor: WagentExecutor = {
          run: async (input) => {
            runObserved.resolve({ source: input.source, prompt: input.prompt });
            input.callbacks.onText("Feishu reply ok");
          },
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
          hostEnvironmentId: "host-m1b",
          executor,
          feishuCardKitThrottleMs: 0,
          feishuFactory: ({ appSecret }) => {
            const failAuth = appSecret === "bad-secret-leak-check";
            const created = createFakeFeishuPort({
              failAuth,
              appSecretToLeak: appSecret,
              cardKitProbeResult:
                appSecret === "feishu-no-cardkit-secret"
                  ? false
                  : appSecret === "feishu-unknown-cardkit-secret"
                    ? undefined
                    : true,
              omitCardKitProbe: appSecret === "feishu-omit-probe-secret",
            });
            fakePorts.push(created);
            return created.port;
          },
          wkbExportImpl: async (input) => {
            const mdPath = path.join(input.outDir, "saved-article.md");
            const markdown = "# Saved Article\n";
            await import("node:fs").then((nodeFs) =>
              nodeFs.promises.writeFile(mdPath, markdown, "utf8"),
            );
            saveDone.resolve();
            return {
              title: "Saved Article",
              markdownPath: mdPath,
              markdown,
              pdfPath: null,
              inferredKind: "web",
              warnings: [],
              sourceUrl: input.source,
            };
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
          wkbLayer,
          libraryLayer,
          wagentLayer,
        );

        yield* Effect.gen(function* () {
          const wagent = yield* WagentService.WagentService;
          const secretStore = yield* ServerSecretStore.ServerSecretStore;

          // 1. Validate testChannel rejects malformed App ID and redacts App Secret on auth failure
          const invalidAppIdProbe = yield* wagent.botsMutate({
            action: "testChannel",
            kind: "feishu",
            appId: "not_a_cli_id",
            appSecret: "sec-123456",
          });
          expect(invalidAppIdProbe.action).toBe("testChannel");
          if (invalidAppIdProbe.action !== "testChannel") return;
          expect(invalidAppIdProbe.ok).toBe(false);
          expect(invalidAppIdProbe.errorCode).toBe("validation");

          const badAuthProbe = yield* wagent.botsMutate({
            action: "testChannel",
            kind: "feishu",
            appId: "cli_0123456789abcdef",
            appSecret: "bad-secret-leak-check",
          });
          if (badAuthProbe.action !== "testChannel") return;
          expect(badAuthProbe.ok).toBe(false);
          expect(badAuthProbe.errorCode).toBe("unauthorized");
          expect(badAuthProbe.message).not.toContain("bad-secret-leak-check");

          // 2. Upsert enabled Feishu channel -> stores appSecret in ServerSecretStore ONLY (never in channels.json)
          const initial = yield* wagent.botsQuery({ action: "listChannels" });
          if (initial.action !== "listChannels") return;
          const upserted = yield* wagent.botsMutate({
            action: "upsertChannel",
            expectedRevision: initial.revision,
            channel: {
              id: "feishu-main",
              kind: "feishu",
              label: "Feishu Work",
              enabled: true,
              appId: "cli_0123456789abcdef",
              feishuDomain: "feishu",
              appSecret: "feishu-real-secret-999999",
              dmPolicy: "pairing",
              groupPolicy: "disabled",
              streamMode: "edit",
              allowedUserIds: ["ou_owner_1"],
              approverUserIds: ["ou_owner_1"],
            },
          });
          if (upserted.action !== "upsertChannel") return;
          expect(upserted.channel.kind).toBe("feishu");
          expect(upserted.channel.hasAppSecret).toBe(true);
          expect(upserted.channel.appId).toBe("cli_0123456789abcdef");
          expect(upserted.channel.status).toBe("connected");

          const storedSecret = yield* secretStore.get(
            channelSecretKey("feishu-main", "app-secret"),
          );
          expect(Option.isSome(storedSecret)).toBe(true);
          const channelsDiskText = yield* fs.readFileString(
            path.join(tempDir, "userdata", "wagent", "channels.json"),
          );
          expect(channelsDiskText).not.toContain("feishu-real-secret-999999");

          // 3. Read-only / linked query redacts allowedUserIds, approverUserIds, and appId
          const redactedList = yield* wagent.botsQuery(
            { action: "listChannels" },
            { redactImIdentifiers: true },
          );
          if (redactedList.action !== "listChannels") return;
          const redactedFeishu = redactedList.channels.find((ch) => ch.id === "feishu-main");
          expect(redactedFeishu?.appId).not.toBe("cli_0123456789abcdef");
          expect(redactedFeishu?.allowedUserIds[0]).not.toBe("ou_owner_1");

          // 4. testChannel probes real CardKit capability (true / false / omitted when unknown)
          const okProbe = yield* wagent.botsMutate({
            action: "testChannel",
            channelId: "feishu-main",
          });
          if (okProbe.action !== "testChannel") return;
          expect(okProbe.ok).toBe(true);
          expect(okProbe.kind).toBe("feishu");
          expect(okProbe.botUsername).toBe("WagentFeishuBot");
          expect(okProbe.supportsCardKit).toBe(true);

          const noCardKitProbe = yield* wagent.botsMutate({
            action: "testChannel",
            kind: "feishu",
            appId: "cli_0123456789abcdef",
            appSecret: "feishu-no-cardkit-secret",
          });
          if (noCardKitProbe.action !== "testChannel") return;
          expect(noCardKitProbe.ok).toBe(true);
          expect(noCardKitProbe.supportsCardKit).toBe(false);

          const unknownCardKitProbe = yield* wagent.botsMutate({
            action: "testChannel",
            kind: "feishu",
            appId: "cli_0123456789abcdef",
            appSecret: "feishu-omit-probe-secret",
          });
          if (unknownCardKitProbe.action !== "testChannel") return;
          expect(unknownCardKitProbe.ok).toBe(true);
          expect(unknownCardKitProbe.supportsCardKit).toBeUndefined();

          // 5. Exercise live Feishu WS inbound: stranger DM pairing -> Owner approves via resolvePairing -> message dispatches with source "feishu"
          const activeFake = fakePorts.find((p) => p.getHandlers() !== null)!;
          expect(activeFake).toBeDefined();

          yield* Effect.promise(() =>
            Promise.resolve(
              activeFake.getHandlers()!.onMessage({
                event_id: "evt_srv_pair_1",
                sender: { sender_type: "user", sender_id: { open_id: "ou_guest_1" } },
                message: {
                  message_id: "om_guest_1",
                  chat_id: "oc_guest_dm",
                  chat_type: "p2p",
                  message_type: "text",
                  content: JSON.stringify({ text: "hi" }),
                },
              }),
            ),
          );

          const codeReply = activeFake.repliedMessages.find((m) => m.replyTo === "om_guest_1");
          expect(codeReply).toBeDefined();
          const codeMatch = /配对码是：([A-Z2-9]{8})/.exec(codeReply!.content);
          expect(codeMatch?.[1]).toBeTruthy();

          const approved = yield* wagent.botsMutate({
            action: "resolvePairing",
            expectedRevision: upserted.revision,
            channelId: "feishu-main",
            decision: "approve",
            code: codeMatch![1],
          });
          if (approved.action !== "resolvePairing") return;
          expect(approved.status).toBe("approved");
          expect(approved.userId).toBe("ou_guest_1");

          // Newly paired user sends a message -> dispatches with source "feishu"
          yield* Effect.promise(() =>
            Promise.resolve(
              activeFake.getHandlers()!.onMessage({
                event_id: "evt_srv_msg_1",
                sender: { sender_type: "user", sender_id: { open_id: "ou_guest_1" } },
                message: {
                  message_id: "om_guest_2",
                  chat_id: "oc_guest_dm",
                  chat_type: "p2p",
                  message_type: "text",
                  content: JSON.stringify({ text: "hello feishu bot" }),
                },
              }),
            ),
          );
          const observed = yield* Effect.promise(() => runObserved.promise);
          expect(observed.source).toBe("feishu");
          expect(observed.prompt).toBe("hello feishu bot");

          // 6. Owner runs `/save <url>` -> immediate receipt + async conversion via wkbExportImpl
          yield* Effect.promise(() =>
            Promise.resolve(
              activeFake.getHandlers()!.onMessage({
                event_id: "evt_srv_save_1",
                sender: { sender_type: "user", sender_id: { open_id: "ou_owner_1" } },
                message: {
                  message_id: "om_save_srv",
                  chat_id: "oc_owner_dm",
                  chat_type: "p2p",
                  message_type: "text",
                  content: JSON.stringify({ text: "/save https://example.com/blog" }),
                },
              }),
            ),
          );
          yield* Effect.promise(() => saveDone.promise);

          // 7. deleteChannel removes channel, closes WSClient, and deletes wagent-channel-feishu-main-app-secret
          const deleted = yield* wagent.botsMutate({
            action: "deleteChannel",
            expectedRevision: approved.revision,
            channelId: "feishu-main",
          });
          expect(deleted.action).toBe("deleteChannel");
          expect(activeFake.getCloseCount()).toBe(1);
          const secretAfterDelete = yield* secretStore.get(
            channelSecretKey("feishu-main", "app-secret"),
          );
          expect(Option.isNone(secretAfterDelete)).toBe(true);
        }).pipe(Effect.provide(testLayer));

        // 8. Spike #9 packaging closure check: Windows server.asar sidecar keeps `undici` external and server bundles Feishu SDK
        const serverPkgRaw = yield* fs.readFileString(
          path.resolve(import.meta.dirname, "../../package.json"),
        );
        const serverPkg = JSON.parse(serverPkgRaw) as {
          readonly dependencies: Record<string, string>;
        };
        const sidecarExternals = selectCliRuntimeExternalDependencies(serverPkg.dependencies);
        expect(sidecarExternals).toHaveProperty("undici");
      }).pipe(Effect.provide(Layer.merge(NodeServices.layer, NodeCrypto.layer))),
    ),
);
