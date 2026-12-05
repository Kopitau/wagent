import { describe, expect, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import { HttpClient, HttpClientResponse } from "effect/http";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";

import * as IntelService from "./IntelService.ts";
import {
  makeZhaoxiRelayService,
  runRelayCycle,
  type ZhaoxiRelayConfig,
  type ZhaoxiRelaySyncState,
  type ZhaoxiRelayTaskWire,
} from "./ZhaoxiRelayWorker.ts";
import * as LibraryService from "../library/LibraryService.ts";
import * as ReadingAiRunner from "../library/ReadingAiRunner.ts";

describe("ZhaoxiRelayWorker", () => {
  it.effect(
    "sends heartbeat, claims queued Mac tasks from VPS, executes via AgentHarness, syncs intel, and completes",
    () =>
      Effect.gen(function* () {
        const calls: Array<{ readonly path: string; readonly body: unknown }> = [];
        const queued: ZhaoxiRelayTaskWire[] = [
          {
            id: "rly_1",
            kind: "intel_director",
            target: "mac",
            title: "调整关注重点",
            prompt: "两周内重点关注 Browser-Use",
            payload: { autoApply: true },
            status: "claimed",
          },
          {
            id: "rly_2",
            kind: "remote_ask",
            target: "mac",
            title: "调研问题",
            prompt: "对比移动端离线阅读方案",
            payload: {},
            status: "claimed",
          },
          {
            id: "rly_3",
            kind: "send_to_t3",
            target: "mac",
            title: "新架构草稿",
            prompt: "请检查 VPS 中继队列接口",
            payload: { project: "t3code" },
            status: "claimed",
          },
        ];

        const mockHttp = Layer.succeed(
          HttpClient.HttpClient,
          HttpClient.make((request) =>
            Effect.sync(() => {
              const url = new URL(request.url);
              const rawBody =
                request.body._tag === "Uint8Array"
                  ? new TextDecoder().decode(request.body.body)
                  : "";
              const parsedBody = rawBody ? (JSON.parse(rawBody) as unknown) : null;
              calls.push({ path: url.pathname, body: parsedBody });
              expect(request.headers.authorization).toBe("Bearer secret-device-token");
              expect(request.headers["x-zhaoxi-client"]).toBe("t3code-mac");

              const responseJson = url.pathname === "/api/v1/hub/mac/claim" ? queued : { ok: true };
              return HttpClientResponse.fromWeb(
                request,
                new Response(JSON.stringify(responseJson), {
                  status: 200,
                  headers: { "content-type": "application/json" },
                }),
              );
            }),
          ),
        );

        const config: ZhaoxiRelayConfig = {
          vpsUrl: "https://zhaoxi.example.com",
          deviceToken: "secret-device-token",
          workerId: "mac-test",
          pollIntervalMs: 5_000,
        };

        const mockIntel = Layer.succeed(IntelService.IntelService, {
          getBootstrap: () =>
            Effect.succeed({
              profile: {
                revision: 2,
                currentFocus: [],
                categoryRules: [],
                digestFormat: { style: "5_bullets", language: "zh", includeWhyItMatters: true },
                preferredInstanceId: null,
                preferredModel: null,
                summaryNote: "",
                updatedAt: "2026-11-30T00:00:00Z",
              },
              revisions: [],
              portals: [],
              latestBrief: {
                id: "brief-1",
                headline: "测试简报",
                overviewBullets: ["要点 1"],
                keptCount: 1,
                filteredCount: 0,
                profileRevision: 2,
                createdAt: "2026-11-30T00:00:00Z",
              },
              items: [],
              directorMessages: [],
              models: [],
            }),
          refresh: () =>
            Effect.succeed({
              brief: {
                id: "brief-2",
                headline: "刷新后简报",
                overviewBullets: ["要点 A"],
                keptCount: 3,
                filteredCount: 2,
                profileRevision: 2,
                createdAt: "2026-11-30T00:00:00Z",
              },
              keptCount: 3,
              filteredCount: 2,
              items: [],
              portalResults: [],
            }),
          directorSend: (input: { readonly message: string }) =>
            Effect.succeed({
              userMessage: {
                id: "m1",
                role: "user" as const,
                content: input.message,
                proposal: null,
                createdAt: "2026-11-30T00:00:00Z",
              },
              assistantMessage: {
                id: "m2",
                role: "assistant" as const,
                content: "已生成 Browser-Use 变更草案",
                proposalStatus: "pending" as const,
                appliedRevision: null,
                proposedPatch: {
                  summary: "新增关注重点 Browser-Use",
                  addFocus: [{ id: "f1", label: "Browser-Use", weight: 1, expiresAt: null }],
                },
                createdAt: "2026-11-30T00:00:00Z",
              },
            }),
          applyPatch: () =>
            Effect.succeed({
              profile: {
                revision: 3,
                currentFocus: [{ id: "f1", label: "Browser-Use", weight: 1, expiresAt: null }],
                categoryRules: [],
                digestFormat: { style: "5_bullets", language: "zh", includeWhyItMatters: true },
                preferredInstanceId: null,
                preferredModel: null,
                summaryNote: "",
                updatedAt: "2026-11-30T00:00:00Z",
              },
              appliedRevision: 3,
            }),
        } as unknown as IntelService.IntelService["Service"]);

        const mockLibrary = Layer.succeed(LibraryService.LibraryService, {
          save: (input: { readonly title: string }) =>
            Effect.succeed({
              id: "note_1",
              title: input.title,
            }),
        } as unknown as LibraryService.LibraryService["Service"]);

        const mockAi = Layer.succeed(ReadingAiRunner.ReadingAiRunner, {
          executeStructuredPrompt: () =>
            Effect.succeed({
              route: "cli_subscription" as const,
              modelId: "claude/sonnet",
              payload: {
                summary: "建议使用 IndexedDB 存储离线 EPUB/PDF 原件",
                bullets: ["支持零流量重读", "自动回写离线批注"],
                nextSteps: ["接入本地出站同步队列"],
              },
            }),
        } as unknown as ReadingAiRunner.ReadingAiRunner["Service"]);

        const processed = yield* runRelayCycle(config, { syncIntel: true }).pipe(
          Effect.provide(Layer.mergeAll(mockHttp, mockIntel, mockLibrary, mockAi)),
        );

        expect(processed).toBe(3);
        expect(calls.map((c) => c.path)).toEqual([
          "/api/v1/hub/mac/heartbeat",
          "/api/v1/hub/mac/sync-intel",
          "/api/v1/hub/mac/claim",
          "/api/v1/hub/mac/sync-intel",
          "/api/v1/hub/mac/complete/rly_1",
          "/api/v1/hub/mac/complete/rly_2",
          "/api/v1/hub/mac/complete/rly_3",
        ]);

        const r1Done = calls.find((c) => c.path === "/api/v1/hub/mac/complete/rly_1")?.body as {
          ok: boolean;
          result: { appliedRevision: number };
        };
        expect(r1Done.ok).toBe(true);
        expect(r1Done.result.appliedRevision).toBe(3);

        const r2Done = calls.find((c) => c.path === "/api/v1/hub/mac/complete/rly_2")?.body as {
          ok: boolean;
          result: { summary: string };
        };
        expect(r2Done.ok).toBe(true);
        expect(r2Done.result.summary).toContain("IndexedDB");

        const r3Done = calls.find((c) => c.path === "/api/v1/hub/mac/complete/rly_3")?.body as {
          ok: boolean;
          result: { handoffReady: boolean; noteEntryId: string };
        };
        expect(r3Done.ok).toBe(true);
        expect(r3Done.result.handoffReady).toBe(true);
        expect(r3Done.result.noteEntryId).toBe("note_1");
      }),
  );

  it.effect(
    "automatically syncs Intel and Library snapshots to VPS when local Mac state changes and skips redundant syncs",
    () =>
      Effect.gen(function* () {
        const syncedPaths: string[] = [];
        const mockHttp = Layer.succeed(
          HttpClient.HttpClient,
          HttpClient.make((request) =>
            Effect.sync(() => {
              const url = new URL(request.url);
              syncedPaths.push(url.pathname);
              const responseJson = url.pathname === "/api/v1/hub/mac/claim" ? [] : { ok: true };
              return HttpClientResponse.fromWeb(
                request,
                new Response(JSON.stringify(responseJson), {
                  status: 200,
                  headers: { "content-type": "application/json" },
                }),
              );
            }),
          ),
        );

        let intelRevision = 1;
        let libraryRevision = 1;

        const mockIntel = Layer.succeed(IntelService.IntelService, {
          getBootstrap: () =>
            Effect.succeed({
              profile: {
                revision: intelRevision,
                currentFocus: [],
                categoryRules: [],
                digestFormat: {
                  style: "3_sentence_summary",
                  language: "zh-CN",
                  includeWhyItMatters: true,
                  maxItemsPerRun: 12,
                },
                preferredInstanceId: "antigravity",
                preferredModel: "gemini-4-hydrogen",
                summaryNote: "",
                updatedAt: `2026-12-05T00:00:0${intelRevision}Z`,
              },
              revisions: [],
              portals: [],
              latestBrief: null,
              items: [],
              directorMessages: [],
              models: [],
            }),
        } as unknown as IntelService.IntelService["Service"]);

        const mockLibrary = Layer.succeed(LibraryService.LibraryService, {
          list: () =>
            Effect.succeed({
              total: 1,
              hasMore: false,
              items: [
                {
                  id: "book_1",
                  kind: "epub",
                  title: "Deep Learning Book",
                  url: null,
                  tags: ["book"],
                  snippet: "Chapter 1",
                  pageCount: 12,
                  revision: libraryRevision,
                  updatedAt: `2026-12-05T00:00:0${libraryRevision}Z`,
                  createdAt: "2026-12-05T00:00:00Z",
                },
              ],
            }),
        } as unknown as LibraryService.LibraryService["Service"]);

        const mockAi = Layer.succeed(ReadingAiRunner.ReadingAiRunner, {
          listModels: Effect.succeed([]),
        } as unknown as ReadingAiRunner.ReadingAiRunner["Service"]);

        const config: ZhaoxiRelayConfig = {
          vpsUrl: "https://zhaoxi.example.com",
          deviceToken: "secret-device-token",
          workerId: "mac-test",
          pollIntervalMs: 5_000,
        };

        const syncStateRef = yield* Ref.make<ZhaoxiRelaySyncState>({
          intelFingerprint: null,
          libraryFingerprint: null,
        });

        const env = Layer.mergeAll(mockHttp, mockIntel, mockLibrary, mockAi);

        // Cycle 1: initial state -> syncs both intel and library
        yield* runRelayCycle(config, { syncStateRef }).pipe(Effect.provide(env));
        expect(syncedPaths).toEqual([
          "/api/v1/hub/mac/heartbeat",
          "/api/v1/hub/mac/sync-intel",
          "/api/v1/hub/mac/sync-library",
          "/api/v1/hub/mac/claim",
        ]);

        // Cycle 2: nothing changed -> skips both syncs
        syncedPaths.length = 0;
        yield* runRelayCycle(config, { syncStateRef }).pipe(Effect.provide(env));
        expect(syncedPaths).toEqual(["/api/v1/hub/mac/heartbeat", "/api/v1/hub/mac/claim"]);

        // Cycle 3: Mac collected new intel & updated a book -> syncs both automatically
        intelRevision = 2;
        libraryRevision = 2;
        syncedPaths.length = 0;
        yield* runRelayCycle(config, { syncStateRef }).pipe(Effect.provide(env));
        expect(syncedPaths).toEqual([
          "/api/v1/hub/mac/heartbeat",
          "/api/v1/hub/mac/sync-intel",
          "/api/v1/hub/mac/sync-library",
          "/api/v1/hub/mac/claim",
        ]);
      }),
  );

  it.effect(
    "supports per-user VPS sync config (no hardcoded URLs), connection test, two-way intel/book/note sync, and pull_only isolation",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-vps-sync-test-" });
          const cfgPath = path.join(tempDir, "zhaoxi-relay.json");

          const seenCalls: Array<{ readonly method: string; readonly path: string }> = [];
          const importedSnapshots: Array<IntelService.IntelRemoteSnapshotInput> = [];
          const savedEntries: Array<{
            id: string;
            title: string;
            url: string | null;
            body: string;
            notes: string[];
          }> = [];
          const seenIdempotencyKeys = new Set<string>();

          const mockHttp = Layer.succeed(
            HttpClient.HttpClient,
            HttpClient.make((request) =>
              Effect.sync(() => {
                const url = new URL(request.url);
                seenCalls.push({ method: request.method, path: url.pathname });
                const auth = request.headers.authorization ?? "";
                if (url.pathname === "/api/v1/health") {
                  return HttpClientResponse.fromWeb(
                    request,
                    new Response(JSON.stringify({ ok: true }), {
                      status: 200,
                      headers: { "content-type": "application/json" },
                    }),
                  );
                }
                if (auth !== "Bearer user-configured-token") {
                  return HttpClientResponse.fromWeb(
                    request,
                    new Response(JSON.stringify({ code: "device_unpaired" }), {
                      status: 401,
                      headers: { "content-type": "application/json" },
                    }),
                  );
                }
                if (url.pathname === "/api/v1/devices/me") {
                  return HttpClientResponse.fromWeb(
                    request,
                    new Response(
                      JSON.stringify({
                        id: "dev_1",
                        name: "Win Laptop",
                        status: "active",
                        role: "desktop",
                      }),
                      { status: 200, headers: { "content-type": "application/json" } },
                    ),
                  );
                }
                if (url.pathname === "/api/v1/hub/intel") {
                  return HttpClientResponse.fromWeb(
                    request,
                    new Response(
                      JSON.stringify({
                        profile_revision: 5,
                        brief: {
                          headline: "今日前沿速览",
                          overviewBullets: ["要点 A"],
                          filteredCount: 2,
                        },
                        items: [
                          {
                            id: "vps-item-1",
                            title: "Agent RSI Technical Report",
                            category: "paper",
                            url: "https://arxiv.org/abs/2612.00001",
                            digestBullets: ["核心进展"],
                          },
                        ],
                      }),
                      { status: 200, headers: { "content-type": "application/json" } },
                    ),
                  );
                }
                if (url.pathname === "/api/v1/sources") {
                  return HttpClientResponse.fromWeb(
                    request,
                    new Response(
                      JSON.stringify([
                        {
                          id: "src_book_1",
                          title: "量子力学概论（第3版）",
                          kind: "book",
                          view: "epub",
                          progress: 0.42,
                        },
                      ]),
                      { status: 200, headers: { "content-type": "application/json" } },
                    ),
                  );
                }
                if (url.pathname === "/api/v1/sources/src_book_1/annotations") {
                  return HttpClientResponse.fromWeb(
                    request,
                    new Response(
                      JSON.stringify([
                        {
                          id: "ann_1",
                          quote: "波函数的统计诠释",
                          note: "手机端补充的笔记",
                          question: false,
                          updated_at: "2026-12-05T03:00:00Z",
                        },
                      ]),
                      { status: 200, headers: { "content-type": "application/json" } },
                    ),
                  );
                }
                const fallback = url.pathname === "/api/v1/hub/mac/claim" ? [] : { ok: true };
                return HttpClientResponse.fromWeb(
                  request,
                  new Response(JSON.stringify(fallback), {
                    status: 200,
                    headers: { "content-type": "application/json" },
                  }),
                );
              }),
            ),
          );

          const mockIntel = Layer.succeed(IntelService.IntelService, {
            getBootstrap: () =>
              Effect.succeed({
                profile: {
                  revision: 1,
                  currentFocus: [],
                  categoryRules: [],
                  digestFormat: {
                    style: "5_bullets",
                    language: "zh-CN",
                    includeWhyItMatters: true,
                    maxItemsPerRun: 12,
                  },
                  preferredInstanceId: null,
                  preferredModel: null,
                  summaryNote: "",
                  updatedAt: "2026-12-05T00:00:00Z",
                },
                revisions: [],
                portals: [],
                latestBrief: null,
                items: [],
                directorMessages: [],
                models: [],
              }),
            importRemoteSnapshot: (snap: IntelService.IntelRemoteSnapshotInput) =>
              Effect.sync(() => {
                importedSnapshots.push(snap);
                return { importedCount: snap.items?.length ?? 0 };
              }),
          } as unknown as IntelService.IntelService["Service"]);

          const mockLibrary = Layer.succeed(LibraryService.LibraryService, {
            list: () =>
              Effect.succeed({
                total: savedEntries.length,
                items: savedEntries.map((e) => ({
                  id: e.id,
                  kind: "epub",
                  title: e.title,
                  url: e.url,
                  tags: ["vps-sync"],
                  snippet: e.body.slice(0, 60),
                  pageCount: 0,
                  revision: 1,
                  updatedAt: "2026-12-05T00:00:00Z",
                  createdAt: "2026-12-05T00:00:00Z",
                })),
              }),
            save: (input: {
              readonly kind: string;
              readonly title: string;
              readonly url?: string;
              readonly body?: string;
            }) =>
              Effect.sync(() => {
                const entry = {
                  id: `lib_${savedEntries.length + 1}`,
                  title: input.title,
                  url: input.url ?? null,
                  body: input.body ?? "",
                  notes: [],
                };
                savedEntries.push(entry);
                return {
                  id: entry.id,
                  kind: input.kind,
                  title: entry.title,
                  url: entry.url,
                } as never;
              }),
            appendNoteIdempotent: (input: {
              readonly entryId: string;
              readonly idempotencyKey: string;
              readonly text: string;
            }) =>
              Effect.sync(() => {
                const dup = seenIdempotencyKeys.has(input.idempotencyKey);
                seenIdempotencyKeys.add(input.idempotencyKey);
                if (!dup) {
                  const found = savedEntries.find((e) => e.id === input.entryId);
                  found?.notes.push(input.text);
                }
                return { deduplicated: dup } as never;
              }),
          } as unknown as LibraryService.LibraryService["Service"]);

          const mockAi = Layer.succeed(ReadingAiRunner.ReadingAiRunner, {
            listModels: Effect.succeed([]),
          } as unknown as ReadingAiRunner.ReadingAiRunner["Service"]);

          const svc = yield* makeZhaoxiRelayService({
            configPath: cfgPath,
            enableBackgroundPolling: false,
          }).pipe(Effect.provide(Layer.mergeAll(mockHttp, mockIntel, mockLibrary, mockAi)));

          // 1. Starts completely unconfigured (zero hardcoded VPS URLs)
          const st0 = yield* svc.getStatus();
          expect(st0.config.enabled).toBe(false);
          expect(st0.config.vpsUrl).toBe("");
          expect(st0.config.hasDeviceToken).toBe(false);

          // 2. Rejects invalid / credentialed URLs
          const badRes = yield* svc
            .updateConfig({ vpsUrl: "https://user:pass@evil.example.com" })
            .pipe(Effect.result);
          expect(badRes._tag).toBe("Failure");

          // 3. Test with wrong token reports authenticated=false
          const badTest = yield* svc.testConnection({
            vpsUrl: "https://my-vps.example.com:8443",
            deviceToken: "wrong-token",
          });
          expect(badTest.ok).toBe(false);
          expect(badTest.reachable).toBe(true);
          expect(badTest.authenticated).toBe(false);

          // 4. Save user config & verify testConnection succeeds with desktop role
          const st1 = yield* svc.updateConfig({
            enabled: true,
            vpsUrl: "https://my-vps.example.com:8443/",
            deviceToken: "user-configured-token",
            workerId: "win-workstation",
            syncMode: "push_and_pull",
            wkbMcpUrl: "https://my-vps.example.com/kb/mcp",
          });
          expect(st1.config.vpsUrl).toBe("https://my-vps.example.com:8443");
          expect(st1.config.hasDeviceToken).toBe(true);
          expect(st1.config.wkbMcpUrl).toBe("https://my-vps.example.com/kb/mcp");

          const okTest = yield* svc.testConnection({});
          expect(okTest.ok).toBe(true);
          expect(okTest.deviceRole).toBe("desktop");
          expect(okTest.remoteIntelRevision).toBe(5);
          expect(okTest.remoteIntelItemCount).toBe(1);
          expect(okTest.remoteSourceCount).toBe(1);

          // 5. Two-way sync pulls remote intel + book + mobile notes and pushes local snapshot
          const run1 = yield* svc.syncNow();
          expect(run1.ok).toBe(true);
          expect(run1.intelPulled).toBe(1);
          expect(run1.libraryPulled).toBe(1);
          expect(run1.notesPulled).toBe(1);
          expect(importedSnapshots).toHaveLength(1);
          expect(savedEntries).toHaveLength(1);
          expect(savedEntries[0]?.body).toContain("手机端补充的笔记");

          // 6. pull_only mode NEVER posts to /api/v1/hub/mac/*
          yield* svc.updateConfig({ syncMode: "pull_only" });
          seenCalls.length = 0;
          const run2 = yield* svc.syncNow();
          expect(run2.ok).toBe(true);
          expect(seenCalls.some((c) => c.path.startsWith("/api/v1/hub/mac/"))).toBe(false);
          expect(savedEntries).toHaveLength(1); // idempotent: no duplicate book created
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );
});
