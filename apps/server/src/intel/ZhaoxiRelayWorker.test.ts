import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { HttpClient, HttpClientResponse } from "effect/http";
import * as Layer from "effect/Layer";

import * as IntelService from "./IntelService.ts";
import {
  runRelayCycle,
  type ZhaoxiRelayConfig,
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
});
