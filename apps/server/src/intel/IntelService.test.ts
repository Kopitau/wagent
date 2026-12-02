import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import { EnvironmentId, ProviderInstanceId } from "@t3tools/contracts";
import { buildMinimalEpubBuffer } from "@t3tools/research-library/server";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";

import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as LibraryService from "../library/LibraryService.ts";
import * as ReadingAiRunner from "../library/ReadingAiRunner.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TextGenerators from "../textGeneration/TextGenerators.ts";
import * as IntelService from "./IntelService.ts";

describe("IntelService + Study + EPUB DeepRead pipeline", () => {
  it.effect(
    "drives Intel Director proposals, profile revisions, T3 AgentHarness curation, X needs_login warning, EPUB upload, and Study modules",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-intel-test-" });
          const envId = EnvironmentId.make("env-intel-test");

          const mockTextGenerators = Layer.mock(TextGenerators.TextGenerators)({
            listModels: () =>
              Effect.succeed({
                models: [{ id: "claude-sonnet-4-5", name: "Claude Sonnet 4.5" }],
              }),
            runner: () =>
              Effect.succeed(((req: { prompt: string }) =>
                Effect.sync(() => {
                  if (req.prompt.includes("采编指示台")) {
                    return {
                      reply: "已将未来两周重点调整为 Browser-Use 评测，并切换为五点速览。",
                      patch: {
                        summary: "新增 Browser-Use 评测关注点 + 五点速览",
                        addFocus: [
                          {
                            id: "focus-browser-eval",
                            label: "Browser-Use Eval",
                            weight: 1,
                            expiresAt: null,
                          },
                        ],
                        digestFormatPatch: {
                          style: "5_bullets",
                        },
                      },
                    } as never;
                  }
                  return {
                    headline: "今日聚焦：Browser-Use 与多模态评测新基线",
                    overviewBullets: ["arXiv 发布 OSWorld-Verified 可复现浏览器评测集"],
                    items: [
                      {
                        idx: 0,
                        relevanceScore: 0.94,
                        matchedFocus: ["Browser-Use Eval"],
                        filteredOut: false,
                        filterReason: null,
                        digestBullets: [
                          "提出 360 个真实桌面与浏览器任务基准",
                          "开源完整评测容器与重放轨迹",
                          "揭示长链路状态恢复是主要瓶颈",
                        ],
                        whyItMatters: "可直接作为我们 Agent 评测模块的对照基线。",
                      },
                    ],
                  } as never;
                })) as never),
          });

          const mockRegistry = Layer.mock(ProviderInstanceRegistry.ProviderInstanceRegistry)({
            listInstances: Effect.succeed([]),
            getInstance: () => Effect.undefined,
          });

          const baseLayers = Layer.mergeAll(
            ServerConfig.layerTest(tempDir, tempDir),
            Layer.mock(ServerEnvironment.ServerEnvironment)({
              getEnvironmentId: Effect.succeed(envId),
            }),
            ServerSettings.layerTest({
              textGenerators: {
                [ProviderInstanceId.make("tg-main")]: {
                  kind: "openaiCompatible" as const,
                  label: "Anthropic Proxy",
                  enabled: true,
                  apiKey: "sk-test-intel",
                  baseUrl: "https://api.example.invalid/v1",
                },
              },
            }),
            mockTextGenerators,
            mockRegistry,
          );

          const runnerLayer = ReadingAiRunner.layer.pipe(Layer.provide(baseLayers));
          const libraryLayer = LibraryService.layer.pipe(
            Layer.provide(Layer.mergeAll(baseLayers, runnerLayer)),
          );
          const intelLayer = IntelService.layer.pipe(
            Layer.provide(Layer.mergeAll(libraryLayer, runnerLayer)),
          );

          yield* Effect.gen(function* () {
            const intel = yield* IntelService.IntelService;
            const library = yield* LibraryService.LibraryService;

            const boot = yield* intel.getBootstrap({});
            expect(boot.profile.revision).toBe(1);
            expect(boot.models.length).toBeGreaterThanOrEqual(1);

            const turn = yield* intel.directorSend({
              message: "这两周重点看 Browser-Use 评测，改成五点速览",
            });
            expect(turn.assistantMessage.patchStatus).toBe("pending");
            expect(turn.assistantMessage.proposedPatch?.digestFormatPatch?.style).toBe("5_bullets");

            const applied = yield* intel.applyPatch({
              baseRevision: 1,
              patch: turn.assistantMessage.proposedPatch!,
              messageId: turn.assistantMessage.id,
            });
            expect(applied.profile.revision).toBe(2);
            expect(applied.updatedMessage?.patchStatus).toBe("applied");

            const refreshed = yield* intel.refresh(
              {},
              {
                fetchPortalCandidatesFn: async (portal) => {
                  if (portal.category === "x") {
                    return {
                      status: "needs_login",
                      error: "需要登录 X 账号",
                      candidates: [],
                    };
                  }
                  if (portal.id === "portal-arxiv-ai-cl") {
                    return {
                      status: "ok",
                      error: null,
                      candidates: [
                        {
                          dedupeKey: "arxiv:2611.00001",
                          portalId: portal.id,
                          portalName: portal.name,
                          category: "paper",
                          title: "OSWorld-Verified: Reproducible Browser Agent Evaluation",
                          url: null,
                          author: "Xie et al.",
                          publishedAt: "2026-11-29T12:00:00Z",
                          rawExcerpt:
                            "We introduce a reproducible benchmark for browser and OS agents.",
                        },
                      ],
                    };
                  }
                  return { status: "ok", error: null, candidates: [] };
                },
              },
            );

            expect(refreshed.curatedCount).toBe(1);
            expect(refreshed.brief?.modelId).toBe("tg-main/claude-sonnet-4-5");
            expect(refreshed.warnings.some((w) => w.includes("需要登录 X"))).toBe(true);
            const xPortal = refreshed.portals.find((p) => p.category === "x");
            expect(xPortal?.lastStatus).toBe("needs_login");

            const topItem = refreshed.items[0]!;
            expect(topItem.matchedFocus).toContain("Browser-Use Eval");

            const opened = yield* intel.openInDeepRead({ id: topItem.id });
            expect(opened.entry.title).toContain("OSWorld-Verified");
            expect(opened.item.savedEntryId).toBe(opened.entry.id);

            // Upload an EPUB book and file both items into a Study Subject -> Plan -> Module
            const epubBuf = buildMinimalEpubBuffer({
              title: "Agent Engineering Handbook",
              chapters: [
                { title: "Part I: Foundations", html: "<p>Structured tool use.</p>" },
                { title: "Part II: Evaluation", html: "<p>Ablations and replay.</p>" },
              ],
            });
            async function* epubChunks() {
              yield epubBuf;
            }
            const bookEntry = yield* library.uploadPdfStream({
              fileName: "agent-handbook.epub",
              chunks: epubChunks(),
              tags: ["book"],
            });
            expect(bookEntry.kind).toBe("epub");
            expect(bookEntry.pageCount).toBe(2);

            const bookState = yield* library.getReadingState({ entryId: bookEntry.id });
            expect(bookState.chapters).toHaveLength(2);

            const subject = yield* library.studyUpsertSubject({
              name: "Agent Systems",
              icon: "🧭",
            });
            const plan = yield* library.studyUpsertPlan({
              subjectId: subject.id,
              name: "Core Module Library",
              mode: "library",
            });
            const mod = yield* library.studyUpsertModule({
              planId: plan.id,
              name: "Benchmarks & Books",
              goal: "Compare benchmarks and foundational chapters",
            });
            yield* library.studyAddItem({
              moduleId: mod.id,
              entryId: opened.entry.id,
              addedFrom: "intel",
            });
            yield* library.studyAddItem({
              moduleId: mod.id,
              entryId: bookEntry.id,
              addedFrom: "manual",
            });

            const tree = yield* library.studyListTree();
            expect(tree.items).toHaveLength(2);
            expect(tree.unfiledEntries).toHaveLength(0);
          }).pipe(Effect.provide(Layer.mergeAll(libraryLayer, intelLayer)));
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );
});
