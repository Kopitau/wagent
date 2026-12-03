import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { EnvironmentId } from "@t3tools/contracts";
import { TelegramApiError, type TelegramPort, type TelegramUpdate } from "@t3tools/wagent-bridge";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";

import { selectCliRuntimeExternalDependencies } from "../../../../scripts/lib/cli-external-packages.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as LibraryService from "../library/LibraryService.ts";
import * as WkbBridgeService from "../wkb/WkbBridgeService.ts";
import * as WagentService from "./WagentService.ts";

function makeDeferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

it.effect(
  "wires botsQuery/botsMutate CAS, OpenClaw Owner-typed pairing code approval, non-approver isolation, IM ID redaction, and testChannel probes",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-wagent-m1a-rpc-" });
        const homeDir = path.join(tempDir, "home");
        yield* fs.makeDirectory(homeDir, { recursive: true });
        const envId = EnvironmentId.make("env-m1a-main");

        const sentMessages: Array<{ readonly chatId: number; readonly text: string }> = [];
        const pairingReplyReady = makeDeferred<string>();
        const approvalNoticeReady = makeDeferred<string>();
        let strangerDelivered = false;
        let testProbeMode: "ok" | "unauth" = "ok";

        const fakeTelegramFactory = (_token: string): TelegramPort => ({
          getMe: async () => {
            if (testProbeMode === "unauth") {
              throw new TelegramApiError(
                "unauthorized",
                "Telegram getMe: Unauthorized bot9999:TOP_SECRET_TOKEN",
                { status: 401 },
              );
            }
            return { id: 1234, username: "wagent_m1a_bot" };
          },
          sendMessageDraft: async () => {
            throw new TelegramApiError("method_not_found", "Not Found", { status: 404 });
          },
          getUpdates: async (_offset, _timeoutSec, signal) => {
            if (!strangerDelivered) {
              strangerDelivered = true;
              const update: TelegramUpdate = {
                update_id: 1,
                message: {
                  message_id: 10,
                  from: { id: 888001, username: "alice_dm" },
                  chat: { id: 888001, type: "private" },
                  text: "hello bot",
                },
              };
              return [update];
            }
            return new Promise((resolve) => {
              signal?.addEventListener("abort", () => resolve([]), { once: true });
            });
          },
          sendMessage: async (chatId, text) => {
            sentMessages.push({ chatId, text });
            const codeMatch = /配对码是：([A-HJ-NP-Z2-9]{8})/u.exec(text);
            if (codeMatch) {
              pairingReplyReady.resolve(codeMatch[1]!);
            }
            if (text.includes("配对已通过")) {
              approvalNoticeReady.resolve(text);
            }
            return { message_id: sentMessages.length + 1 };
          },
          editMessageText: async () => undefined,
          deleteMessage: async () => undefined,
          sendChatAction: async () => undefined,
          answerCallbackQuery: async () => undefined,
          sendDocument: async () => undefined,
          downloadFile: async () => "",
        });

        const baseConfigLayer = ServerConfig.layerTest(tempDir, tempDir);
        const secretStoreLayer = ServerSecretStore.layer.pipe(Layer.provide(baseConfigLayer));
        const wkbLayer = WkbBridgeService.layer.pipe(Layer.provide(baseConfigLayer));
        const serverEnvLayer = Layer.mock(ServerEnvironment.ServerEnvironment)({
          getEnvironmentId: Effect.succeed(envId),
        });
        const libraryLayer = LibraryService.layer.pipe(
          Layer.provide(baseConfigLayer),
          Layer.provide(wkbLayer),
          Layer.provide(serverEnvLayer),
        );
        const wagentLayer = WagentService.makeLayer({
          telegramFactory: fakeTelegramFactory,
          hostEnvironmentId: envId,
        }).pipe(
          Layer.provide(baseConfigLayer),
          Layer.provide(secretStoreLayer),
          Layer.provide(libraryLayer),
          Layer.provide(wkbLayer),
          Layer.provide(serverEnvLayer),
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
          const secretStore = yield* ServerSecretStore.ServerSecretStore;

          const initialList = yield* wagent.botsQuery({ action: "listChannels" });
          expect(initialList.action).toBe("listChannels");
          if (initialList.action !== "listChannels") return;
          expect(initialList.hostEnvironmentId).toBe(envId);

          // 1. Upsert telegram-default with Windows-safe secret key and approver 1001
          const upserted = yield* wagent.botsMutate({
            action: "upsertChannel",
            expectedRevision: initialList.revision,
            channel: {
              id: "telegram-default",
              kind: "telegram",
              label: "Primary Telegram",
              enabled: true,
              allowedUserIds: ["1001"],
              approverUserIds: ["1001"],
              dmPolicy: "pairing",
              botToken: "1234:REAL_BOT_TOKEN",
            },
          });
          expect(upserted.action).toBe("upsertChannel");
          if (upserted.action !== "upsertChannel") return;
          expect(upserted.channel.hasBotToken).toBe(true);

          // Verify secret stored under Windows-safe hyphenated key
          const storedToken = yield* secretStore.get("wagent-channel-telegram-default-bot-token");
          expect(Option.isSome(storedToken)).toBe(true);

          // Set owner identity
          const ownerRes = yield* wagent.botsMutate({
            action: "setOwnerIdentities",
            expectedRevision: upserted.revision,
            ownerIdentities: [
              {
                channelId: "telegram-default",
                kind: "telegram",
                userId: "1001",
                dmChatId: "100100",
              },
            ],
          });
          if (ownerRes.action !== "setOwnerIdentities") return;

          // 2. Wait for stranger DM pairing code issued on Telegram
          const issuedCode = yield* Effect.promise(() => pairingReplyReady.promise);
          expect(issuedCode).toMatch(/^[A-HJ-NP-Z2-9]{8}$/);

          // Admin query shows unredacted IDs (and NEVER exposes raw pairing code!)
          const adminPairings = yield* wagent.botsQuery({
            action: "listPendingPairings",
            channelId: "telegram-default",
          });
          expect(adminPairings.action).toBe("listPendingPairings");
          if (adminPairings.action !== "listPendingPairings") return;
          expect(adminPairings.pairings).toHaveLength(1);
          expect(adminPairings.pairings[0]?.userId).toBe("888001");
          expect(JSON.stringify(adminPairings)).not.toContain(issuedCode);

          // Read-only / linked query redacts IM user/chat IDs and usernames
          const redactedChannels = yield* wagent.botsQuery(
            { action: "listChannels" },
            { redactImIdentifiers: true },
          );
          if (redactedChannels.action !== "listChannels") return;
          expect(redactedChannels.channels[0]?.allowedUserIds).toEqual(["1***1"]);
          expect(redactedChannels.channels[0]?.approverUserIds).toEqual(["1***1"]);
          expect(redactedChannels.ownerIdentities[0]?.userId).toBe("1***1");
          expect(redactedChannels.ownerIdentities[0]?.dmChatId).toBe("10***00");

          const redactedPairings = yield* wagent.botsQuery(
            { action: "listPendingPairings" },
            { redactImIdentifiers: true },
          );
          if (redactedPairings.action !== "listPendingPairings") return;
          expect(redactedPairings.pairings[0]?.userId).toBe("88***01");
          expect(redactedPairings.pairings[0]?.username).toBe("al***dm");

          // 3. Approving WITHOUT entering the 8-char code MUST fail closed
          const missingCodeErr = yield* wagent
            .botsMutate({
              action: "resolvePairing",
              expectedRevision: ownerRes.revision,
              channelId: "telegram-default",
              decision: "approve",
            })
            .pipe(Effect.flip);
          expect(missingCodeErr._tag).toBe("WagentValidationError");

          // Stale revision MUST fail BEFORE consuming the pairing code
          const staleRevErr = yield* wagent
            .botsMutate({
              action: "resolvePairing",
              expectedRevision: 0,
              channelId: "telegram-default",
              decision: "approve",
              code: issuedCode,
            })
            .pipe(Effect.flip);
          expect(staleRevErr._tag).toBe("WagentValidationError");

          // 4. Owner enters the exact 8-char code -> paired user added ONLY to allowedUserIds, NEVER approverUserIds
          const approved = yield* wagent.botsMutate({
            action: "resolvePairing",
            expectedRevision: ownerRes.revision,
            channelId: "telegram-default",
            decision: "approve",
            code: issuedCode,
          });
          expect(approved.action).toBe("resolvePairing");
          if (approved.action !== "resolvePairing") return;
          expect(approved.status).toBe("approved");
          expect(approved.userId).toBe("888001");

          yield* Effect.promise(() => approvalNoticeReady.promise);

          const afterApprove = yield* wagent.botsQuery({ action: "listChannels" });
          if (afterApprove.action !== "listChannels") return;
          const tgAfter = afterApprove.channels.find((c) => c.id === "telegram-default")!;
          expect(tgAfter.allowedUserIds).toEqual(["1001", "888001"]);
          expect(tgAfter.approverUserIds).toEqual(["1001"]);
          expect(afterApprove.ownerIdentities).toHaveLength(1);

          // 5. Cross-host exclusivity: channel assigned to another host stays standby_other_host
          const remoteChannel = yield* wagent.botsMutate({
            action: "upsertChannel",
            expectedRevision: afterApprove.revision,
            channel: {
              id: "tg-remote",
              kind: "telegram",
              enabled: true,
              hostEnvironmentId: "other-machine-env",
              botToken: "5555:OTHER_TOKEN",
            },
          });
          if (remoteChannel.action !== "upsertChannel") return;
          expect(remoteChannel.channel.status).toBe("standby_other_host");

          // 6. testChannel probes: success + draft fallback, 401 token redaction, and socks5 rejection
          const okProbe = yield* wagent.botsMutate({
            action: "testChannel",
            channelId: "telegram-default",
          });
          expect(okProbe.action).toBe("testChannel");
          if (okProbe.action !== "testChannel") return;
          expect(okProbe.ok).toBe(true);
          expect(okProbe.botUsername).toBe("wagent_m1a_bot");
          expect(okProbe.supportsDraftStreaming).toBe(false);

          testProbeMode = "unauth";
          const unauthProbe = yield* wagent.botsMutate({
            action: "testChannel",
            botToken: "9999:TOP_SECRET_TOKEN",
          });
          if (unauthProbe.action !== "testChannel") return;
          expect(unauthProbe.ok).toBe(false);
          expect(unauthProbe.errorCode).toBe("unauthorized");
          expect(unauthProbe.message).not.toContain("TOP_SECRET_TOKEN");
          expect(unauthProbe.message).toContain("bot<redacted>");

          const socksProbe = yield* wagent.botsMutate({
            action: "testChannel",
            botToken: "9999:ANY",
            proxy: "socks5://127.0.0.1:1080",
          });
          if (socksProbe.action !== "testChannel") return;
          expect(socksProbe.ok).toBe(false);
          expect(socksProbe.errorCode).toBe("validation");
          expect(socksProbe.message).toMatch(/socks5/i);
        }).pipe(Effect.provide(testLayer));
      }).pipe(Effect.provide(Layer.merge(NodeServices.layer, NodeCrypto.layer))),
    ),
);

it.effect(
  "migrates legacy config.json + wagent-telegram-bot-token into channels.json SSOT once, enforces legacy updateConfig expectedChannelsRevision CAS, and keeps undici in CLI/sidecar external dependencies",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-wagent-m1a-migrate-" });
        const homeDir = path.join(tempDir, "home");
        const wagentDir = path.join(tempDir, "userdata", "wagent");
        yield* fs.makeDirectory(wagentDir, { recursive: true });
        yield* fs.writeFileString(
          path.join(wagentDir, "config.json"),
          JSON.stringify({
            workspace: path.join(homeDir, "Wagent"),
            telegramEnabled: true,
            allowedUserIds: [4242],
            proxy: "http://127.0.0.1:7897",
          }),
        );

        const startedTokens: Array<string> = [];
        const envId = EnvironmentId.make("env-m1a-migrate");
        const baseConfigLayer = ServerConfig.layerTest(tempDir, tempDir);
        const secretStoreLayer = ServerSecretStore.layer.pipe(Layer.provide(baseConfigLayer));
        const wkbLayer = WkbBridgeService.layer.pipe(Layer.provide(baseConfigLayer));
        const serverEnvLayer = Layer.mock(ServerEnvironment.ServerEnvironment)({
          getEnvironmentId: Effect.succeed(envId),
        });
        const libraryLayer = LibraryService.layer.pipe(
          Layer.provide(baseConfigLayer),
          Layer.provide(wkbLayer),
          Layer.provide(serverEnvLayer),
        );

        // Pre-seed legacy secret key before WagentService starts
        yield* Effect.gen(function* () {
          const store = yield* ServerSecretStore.ServerSecretStore;
          yield* store.set(
            "wagent-telegram-bot-token",
            new TextEncoder().encode("7777:LEGACY_TOK"),
          );
        }).pipe(Effect.provide(secretStoreLayer));

        const wagentLayer = WagentService.makeLayer({
          hostEnvironmentId: envId,
          telegramFactory: (token) => {
            startedTokens.push(token);
            return {
              getUpdates: (_o, _t, signal) =>
                new Promise((resolve) => {
                  signal?.addEventListener("abort", () => resolve([]), { once: true });
                }),
              sendMessage: async () => ({ message_id: 1 }),
              editMessageText: async () => undefined,
              deleteMessage: async () => undefined,
              sendChatAction: async () => undefined,
              answerCallbackQuery: async () => undefined,
              sendDocument: async () => undefined,
              downloadFile: async () => "",
            };
          },
        }).pipe(
          Layer.provide(baseConfigLayer),
          Layer.provide(secretStoreLayer),
          Layer.provide(libraryLayer),
          Layer.provide(wkbLayer),
          Layer.provide(serverEnvLayer),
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
          const store = yield* ServerSecretStore.ServerSecretStore;

          // Legacy token migrated to Windows-safe canonical key and legacy key removed
          expect(Option.isSome(yield* store.get("wagent-channel-telegram-default-bot-token"))).toBe(
            true,
          );
          expect(Option.isNone(yield* store.get("wagent-telegram-bot-token"))).toBe(true);
          expect(startedTokens).toEqual(["7777:LEGACY_TOK"]);

          const status = yield* wagent.status;
          expect(status.telegramConnected).toBe(true);
          expect(status.config.telegramEnabled).toBe(true);
          expect(status.config.allowedUserIds).toEqual([4242]);
          expect(status.config.channelsRevision).toBe(1);

          // Legacy updateConfig rejects stale expectedChannelsRevision
          const staleErr = yield* wagent
            .updateConfig({
              telegramEnabled: false,
              expectedChannelsRevision: 0,
            })
            .pipe(Effect.flip);
          expect(staleErr._tag).toBe("WagentValidationError");

          // Legacy updateConfig with valid expectedChannelsRevision updates channels.json SSOT while freezing config.json Telegram fields
          const updated = yield* wagent.updateConfig({
            telegramEnabled: false,
            allowedUserIds: [4242, 5555],
            expectedChannelsRevision: 1,
          });
          expect(updated.status.config.telegramEnabled).toBe(false);
          expect(updated.status.config.allowedUserIds).toEqual([4242, 5555]);
          expect(updated.status.config.channelsRevision).toBe(2);
          expect(updated.status.telegramConnected).toBe(false);

          // Adding 5555 via legacy updateConfig on an existing channel MUST NOT auto-promote 5555 to approver!
          const listAfter = yield* wagent.botsQuery({ action: "listChannels" });
          if (listAfter.action !== "listChannels") return;
          const defTg = listAfter.channels.find((c) => c.id === "telegram-default")!;
          expect(defTg.allowedUserIds).toEqual(["4242", "5555"]);
          expect(defTg.approverUserIds).toEqual(["4242"]);

          // Verify legacy config.json Telegram fields stayed frozen at pre-migration values
          const rawConfig = JSON.parse(
            yield* fs.readFileString(path.join(wagentDir, "config.json")),
          ) as { telegramEnabled?: boolean; allowedUserIds?: ReadonlyArray<number> };
          expect(rawConfig.telegramEnabled).toBe(true);
          expect(rawConfig.allowedUserIds).toEqual([4242]);

          // Verify Windows/macOS/Linux server sidecar packaging includes `undici`
          const selectedExternals = selectCliRuntimeExternalDependencies({
            undici: "catalog:",
            effect: "catalog:",
          });
          expect(Object.keys(selectedExternals)).toContain("undici");
          expect(selectedExternals.undici).toBe("catalog:");
        }).pipe(Effect.provide(testLayer));
      }).pipe(Effect.provide(Layer.merge(NodeServices.layer, NodeCrypto.layer))),
    ),
);

it.effect(
  "redacts allowedUserIds on read-only status & eventsStream, enforces mandatory expectedChannelsRevision on legacy channel updates, prevents zombie legacy token resurrection, syncs per-channel proxy on legacy edits, and keeps pairing retryable on channels.json IO failure",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-wagent-m1a-sec-" });
        const homeDir = path.join(tempDir, "home");
        yield* fs.makeDirectory(homeDir, { recursive: true });
        const envId = EnvironmentId.make("env-m1a-sec");

        const seenProxyUrls: Array<string | undefined> = [];
        const pairingCodeReady = makeDeferred<string>();
        let strangerSent = false;

        const baseConfigLayer = ServerConfig.layerTest(tempDir, tempDir);
        const secretStoreLayer = ServerSecretStore.layer.pipe(Layer.provide(baseConfigLayer));
        const wkbLayer = WkbBridgeService.layer.pipe(Layer.provide(baseConfigLayer));
        const serverEnvLayer = Layer.mock(ServerEnvironment.ServerEnvironment)({
          getEnvironmentId: Effect.succeed(envId),
        });
        const libraryLayer = LibraryService.layer.pipe(
          Layer.provide(baseConfigLayer),
          Layer.provide(wkbLayer),
          Layer.provide(serverEnvLayer),
        );

        const wagentLayer = WagentService.makeLayer({
          hostEnvironmentId: envId,
          telegramFactory: (_token, meta) => {
            seenProxyUrls.push(meta?.proxyUrl);
            return {
              getUpdates: async (_o, _t, signal) => {
                if (!strangerSent) {
                  strangerSent = true;
                  return [
                    {
                      update_id: 1,
                      message: {
                        message_id: 1,
                        from: { id: 777001, username: "retry_user" },
                        chat: { id: 777001, type: "private" },
                        text: "pair me",
                      },
                    },
                  ];
                }
                return new Promise((resolve) => {
                  signal?.addEventListener("abort", () => resolve([]), { once: true });
                });
              },
              sendMessage: async (_chatId, text) => {
                const match = /配对码是：([A-HJ-NP-Z2-9]{8})/u.exec(text);
                if (match) pairingCodeReady.resolve(match[1]!);
                return { message_id: 1 };
              },
              editMessageText: async () => undefined,
              deleteMessage: async () => undefined,
              sendChatAction: async () => undefined,
              answerCallbackQuery: async () => undefined,
              sendDocument: async () => undefined,
              downloadFile: async () => "",
            };
          },
        }).pipe(
          Layer.provide(baseConfigLayer),
          Layer.provide(secretStoreLayer),
          Layer.provide(libraryLayer),
          Layer.provide(wkbLayer),
          Layer.provide(serverEnvLayer),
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
          const store = yield* ServerSecretStore.ServerSecretStore;
          const bootStatus = yield* wagent.status;
          const bootRev = bootStatus.config.channelsRevision ?? 0;

          // 1. Configure channel with credentials proxy A via botsMutate
          const up1 = yield* wagent.botsMutate({
            action: "upsertChannel",
            expectedRevision: bootRev,
            channel: {
              id: "telegram-default",
              kind: "telegram",
              enabled: true,
              allowedUserIds: ["1001"],
              approverUserIds: ["1001"],
              dmPolicy: "pairing",
              botToken: "1111:ACTIVE_TOK",
              proxy: "http://userA:passA@127.0.0.1:7891",
            },
          });
          if (up1.action !== "upsertChannel") return;
          expect(seenProxyUrls.at(-1)).toBe("http://userA:passA@127.0.0.1:7891");

          // 2. Read-only status & eventsStream MUST redact config.allowedUserIds to []
          const redactedStatus = yield* wagent.getStatus({ redactImIdentifiers: true });
          expect(redactedStatus.config.allowedUserIds).toEqual([]);
          const adminStatus = yield* wagent.getStatus({ redactImIdentifiers: false });
          expect(adminStatus.config.allowedUserIds).toEqual([1001]);

          const collectedRedacted: Array<ReadonlyArray<number>> = [];
          const streamFiber = yield* WagentService.eventsStream(wagent, {
            redactImIdentifiers: true,
          }).pipe(
            Stream.filter((ev) => ev.type === "snapshot" || ev.type === "status_changed"),
            Stream.tap((ev) =>
              Effect.sync(() => {
                if (ev.type === "snapshot" || ev.type === "status_changed") {
                  collectedRedacted.push(ev.status.config.allowedUserIds);
                }
              }),
            ),
            Stream.take(2),
            Stream.runDrain,
            Effect.forkChild,
          );
          yield* Effect.yieldNow;

          // 3. Omitting expectedChannelsRevision when editing channel fields via legacy updateConfig MUST fail
          const missingRevErr = yield* wagent
            .updateConfig({
              allowedUserIds: [1001, 2002],
            })
            .pipe(Effect.flip);
          expect(missingRevErr._tag).toBe("WagentValidationError");

          // 4. Clearing proxy via legacy updateConfig MUST clear per-channel proxy secret (no stale proxy A!)
          const clearedProxy = yield* wagent.updateConfig({
            proxy: "",
            expectedChannelsRevision: up1.revision,
          });
          yield* Fiber.join(streamFiber);
          expect(collectedRedacted).toEqual([[], []]);
          expect(seenProxyUrls.at(-1)).toBeUndefined();
          expect(Option.isNone(yield* store.get("wagent-channel-telegram-default-proxy-url"))).toBe(
            true,
          );

          // 5. Two-phase pairing approval: if channels.json write fails, pairing code is NOT consumed and remains retryable!
          const code = yield* Effect.promise(() => pairingCodeReady.promise);
          const channelsJsonPath = path.join(tempDir, "userdata", "wagent", "channels.json");
          const backupChannels = yield* fs.readFileString(channelsJsonPath);
          // Replace channels.json with a directory temporarily so atomic rename fails with EISDIR/ENOTEMPTY
          yield* fs.remove(channelsJsonPath);
          yield* fs.makeDirectory(channelsJsonPath);
          const failedPair = yield* wagent
            .botsMutate({
              action: "resolvePairing",
              expectedRevision: clearedProxy.status.config.channelsRevision ?? 0,
              channelId: "telegram-default",
              decision: "approve",
              code,
            })
            .pipe(Effect.flip);
          expect(failedPair._tag).toBe("WagentRuntimeError");

          // Restore channels.json and retry with the EXACT SAME pairing code -> succeeds!
          yield* fs.remove(channelsJsonPath, { recursive: true });
          yield* fs.writeFileString(channelsJsonPath, backupChannels);
          const retriedPair = yield* wagent.botsMutate({
            action: "resolvePairing",
            expectedRevision: clearedProxy.status.config.channelsRevision ?? 0,
            channelId: "telegram-default",
            decision: "approve",
            code,
          });
          expect(retriedPair.action).toBe("resolvePairing");
          if (retriedPair.action !== "resolvePairing") return;
          expect(retriedPair.status).toBe("approved");

          // 6. Residual legacy `wagent-telegram-bot-token` MUST NOT resurrect after user clears botToken via botsMutate!
          yield* store.set(
            "wagent-telegram-bot-token",
            new TextEncoder().encode("9999:ZOMBIE_TOK"),
          );
          const clearedToken = yield* wagent.botsMutate({
            action: "upsertChannel",
            expectedRevision: retriedPair.revision,
            channel: {
              id: "telegram-default",
              kind: "telegram",
              enabled: true,
              botToken: null,
            },
          });
          if (clearedToken.action !== "upsertChannel") return;
          expect(clearedToken.channel.hasBotToken).toBe(false);
          expect(clearedToken.channel.status).toBe("stopped");
          expect(Option.isNone(yield* store.get("wagent-telegram-bot-token"))).toBe(true);

          // 7. deleteChannel fails visibly if removing legacy token fails, and post-migration restart NEVER resurrects legacy token!
          const upForDel = yield* wagent.botsMutate({
            action: "upsertChannel",
            expectedRevision: clearedToken.revision,
            channel: {
              id: "telegram-default",
              kind: "telegram",
              enabled: false,
              botToken: "2222:TO_DELETE",
            },
          });
          if (upForDel.action !== "upsertChannel") return;
          const delRes = yield* wagent.botsMutate({
            action: "deleteChannel",
            expectedRevision: upForDel.revision,
            channelId: "telegram-default",
          });
          expect(delRes.action).toBe("deleteChannel");
          expect(Option.isNone(yield* store.get("wagent-channel-telegram-default-bot-token"))).toBe(
            true,
          );

          // Plant a stale legacy token AFTER legacyConfigMigrated=true and boot a fresh WagentService instance:
          // startup MUST NOT copy legacy token back into canonical key!
          yield* store.set(
            "wagent-telegram-bot-token",
            new TextEncoder().encode("8888:SHOULD_NEVER_RESURRECT"),
          );
          const rebootedCtx = yield* Layer.build(
            WagentService.makeLayer({ hostEnvironmentId: envId }).pipe(
              Layer.provide(baseConfigLayer),
              Layer.provide(secretStoreLayer),
              Layer.provide(libraryLayer),
              Layer.provide(wkbLayer),
              Layer.provide(serverEnvLayer),
              Layer.provide(Layer.succeed(HostProcess.HomeDirectory, homeDir)),
              Layer.provide(Layer.succeed(HostProcess.WorkingDirectory, tempDir)),
              Layer.provide(Layer.succeed(HostProcess.Environment, {})),
            ),
          );
          expect(rebootedCtx).toBeDefined();
          expect(Option.isNone(yield* store.get("wagent-channel-telegram-default-bot-token"))).toBe(
            true,
          );
          expect(Option.isNone(yield* store.get("wagent-telegram-bot-token"))).toBe(true);
        }).pipe(Effect.provide(testLayer));

        // 8. Fault-injected remove failure on legacy token during deleteChannel fails visibly AND rolls back canonical token deletion!
        const faultMap = new Map<string, Uint8Array>();
        faultMap.set(
          "wagent-channel-telegram-default-bot-token",
          new TextEncoder().encode("3333:CANON_TOK"),
        );
        let failLegacyRemove = false;
        const faultStoreLayer = Layer.mock(ServerSecretStore.ServerSecretStore)({
          get: (key) => Effect.succeed(Option.fromNullishOr(faultMap.get(key))),
          set: (key, value) =>
            Effect.sync(() => {
              faultMap.set(key, value);
            }),
          remove: (key) =>
            failLegacyRemove && key === "wagent-telegram-bot-token"
              ? Effect.fail(
                  new ServerSecretStore.SecretStorePersistError({
                    resource: key,
                    cause: new Error("simulated legacy remove EIO"),
                  }),
                )
              : Effect.sync(() => {
                  faultMap.delete(key);
                }),
        });
        const faultDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-wagent-m1a-del-fault-" });
        const faultCfgLayer = ServerConfig.layerTest(faultDir, faultDir);
        const faultWkbLayer = WkbBridgeService.layer.pipe(
          Layer.provide(faultCfgLayer),
          Layer.provide(faultStoreLayer),
        );
        const faultLibLayer = LibraryService.layer.pipe(
          Layer.provide(faultCfgLayer),
          Layer.provide(faultWkbLayer),
          Layer.provide(serverEnvLayer),
        );
        const faultWagentLayer = WagentService.makeLayer({ hostEnvironmentId: envId }).pipe(
          Layer.provide(faultCfgLayer),
          Layer.provide(faultStoreLayer),
          Layer.provide(faultLibLayer),
          Layer.provide(faultWkbLayer),
          Layer.provide(serverEnvLayer),
          Layer.provide(Layer.succeed(HostProcess.HomeDirectory, homeDir)),
          Layer.provide(Layer.succeed(HostProcess.WorkingDirectory, faultDir)),
          Layer.provide(Layer.succeed(HostProcess.Environment, {})),
        );
        yield* Effect.gen(function* () {
          const faultWagent = yield* WagentService.WagentService;
          const q1 = yield* faultWagent.botsQuery({ action: "listChannels" });
          if (q1.action !== "listChannels") return;
          const up = yield* faultWagent.botsMutate({
            action: "upsertChannel",
            expectedRevision: q1.revision,
            channel: {
              id: "telegram-default",
              kind: "telegram",
              enabled: false,
              botToken: "3333:CANON_TOK",
            },
          });
          if (up.action !== "upsertChannel") return;
          faultMap.set("wagent-telegram-bot-token", new TextEncoder().encode("3333:LEGACY_STUB"));
          failLegacyRemove = true;
          const delFail = yield* faultWagent
            .botsMutate({
              action: "deleteChannel",
              expectedRevision: up.revision,
              channelId: "telegram-default",
            })
            .pipe(Effect.flip);
          expect(delFail._tag).toBe("WagentRuntimeError");
          expect(
            new TextDecoder().decode(faultMap.get("wagent-channel-telegram-default-bot-token")!),
          ).toBe("3333:CANON_TOK");
          const q2 = yield* faultWagent.botsQuery({ action: "listChannels" });
          if (q2.action !== "listChannels") return;
          expect(q2.channels.some((c) => c.id === "telegram-default")).toBe(true);
        }).pipe(Effect.provide(faultWagentLayer));
      }).pipe(Effect.provide(Layer.merge(NodeServices.layer, NodeCrypto.layer))),
    ),
);
