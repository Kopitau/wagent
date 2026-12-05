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

  it.effect(
    "lists and runs Antigravity (Gemini) models, parses multi-item numbered rules in fallback, keeps unread items pinned, and runs daily auto-refresh once per day",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-intel-agy-test-" });
          const envId = EnvironmentId.make("env-intel-agy-test");

          const antigravityInstanceId = ProviderInstanceId.make("antigravity");
          let failAntigravity = false;
          const antigravityCalls: string[] = [];

          const mockAntigravityInstance = {
            instanceId: antigravityInstanceId,
            snapshot: {
              getSnapshot: Effect.succeed({
                instanceId: antigravityInstanceId,
                driver: "antigravity",
                displayName: "Antigravity",
                enabled: true,
                installed: true,
                status: "ready",
                auth: { status: "authenticated" },
                models: [
                  { slug: "gemini-4-hydrogen", name: "Gemini 4 Hydrogen" },
                  { slug: "gemini-4-neon", name: "Gemini 4 Neon" },
                ],
              }),
            },
            textGeneration: {
              runStructured: (req: { modelSelection: { model: string }; prompt: string }) => {
                antigravityCalls.push(req.modelSelection.model);
                if (failAntigravity) {
                  return Effect.fail({
                    _tag: "TextGenerationError",
                    operation: "generateCommitMessage",
                    detail: "Simulated Antigravity timeout",
                  });
                }
                return Effect.succeed({
                  reply: "已使用 Gemini 4 Hydrogen 解析 3 个关注方向。",
                  patch: {
                    summary: "3 个关注方向 + Hydrogen 中文翻译",
                    preferredInstanceId: "antigravity",
                    preferredModel: "gemini-4-hydrogen",
                    digestFormatPatch: { language: "zh-CN" },
                    addFocus: [
                      { id: "f-1", label: "模型与 Agent RSI", weight: 1, expiresAt: null },
                      {
                        id: "f-2",
                        label: "具身智能（触觉、模型、RSI）",
                        weight: 1,
                        expiresAt: null,
                      },
                      { id: "f-3", label: "AI4S（生物与材料）", weight: 1, expiresAt: null },
                    ],
                  },
                });
              },
            },
          };

          const mockTextGenerators = Layer.mock(TextGenerators.TextGenerators)({
            listModels: () => Effect.succeed({ models: [] }),
            runner: () => Effect.undefined,
          });
          const mockRegistry = Layer.mock(ProviderInstanceRegistry.ProviderInstanceRegistry)({
            listInstances: Effect.succeed([mockAntigravityInstance as never]),
            getInstance: (id) =>
              Effect.succeed(
                id === antigravityInstanceId ? (mockAntigravityInstance as never) : undefined,
              ),
          });
          const baseLayers = Layer.mergeAll(
            ServerConfig.layerTest(tempDir, tempDir),
            Layer.mock(ServerEnvironment.ServerEnvironment)({
              getEnvironmentId: Effect.succeed(envId),
            }),
            ServerSettings.layerTest({}),
            mockTextGenerators,
            mockRegistry,
          );
          const readingAiLayer = ReadingAiRunner.layer.pipe(Layer.provide(baseLayers));
          const libraryLayer = LibraryService.layer.pipe(
            Layer.provide(Layer.mergeAll(baseLayers, readingAiLayer)),
          );
          const intelLayer = IntelService.layer.pipe(
            Layer.provide(Layer.mergeAll(libraryLayer, readingAiLayer)),
          );

          yield* Effect.gen(function* () {
            const intel = yield* IntelService.IntelService;

            // 1. Antigravity (Gemini 4 Hydrogen / Neon) appears in Intel bootstrap models
            const boot = yield* intel.getBootstrap({});
            expect(boot.models.some((m) => m.model === "gemini-4-hydrogen")).toBe(true);
            expect(boot.models.some((m) => m.model === "gemini-4-neon")).toBe(true);

            // 2. Director uses Antigravity structured runner directly
            const userPrompt =
              "需要你把论文以及资讯信息 博客等全部用 hydrogen 模型翻译成中文，提升我的阅读效率。目前主要给我关注 1 模型方面：模型或者 agent RSI，以及模型大厂相应的模型架构，训练等进展和技术报告。2具身智能的大进展包含触觉 模型和RSI。3 AI4S 主要看生物和材料领域。这个应该每天更新，同时如果你推送的我没有点开就保持在页面上。";
            const llmTurn = yield* intel.directorSend({
              message: userPrompt,
              instanceId: "antigravity",
              model: "gemini-4-hydrogen",
            });
            expect(antigravityCalls).toEqual(["gemini-4-hydrogen"]);
            expect(llmTurn.assistantMessage.proposedPatch?.addFocus).toHaveLength(3);
            expect(llmTurn.assistantMessage.proposedPatch?.preferredModel).toBe(
              "gemini-4-hydrogen",
            );

            // 3. Even when LLM fails, fallback parses ALL 3 numbered items, model, language, multiple categories, and surfaces error reason
            failAntigravity = true;
            const fbTurn = yield* intel.directorSend({
              message: userPrompt,
              instanceId: "antigravity",
              model: "gemini-4-hydrogen",
            });
            expect(fbTurn.assistantMessage.content).toContain("Simulated Antigravity timeout");
            const fbPatch = fbTurn.assistantMessage.proposedPatch;
            expect(fbPatch?.addFocus).toHaveLength(3);
            expect(fbPatch?.addFocus?.[0]?.label).toContain("模型方面");
            expect(fbPatch?.addFocus?.[1]?.label).toContain("具身智能");
            expect(fbPatch?.addFocus?.[2]?.label).toContain("AI4S");
            expect(fbPatch?.digestFormatPatch?.language).toBe("zh-CN");
            expect(fbPatch?.preferredInstanceId).toBe("antigravity");
            expect(fbPatch?.preferredModel).toBe("gemini-4-hydrogen");
            expect(fbPatch?.upsertCategoryRules?.map((r) => r.category)).toEqual(
              expect.arrayContaining(["paper", "blog"]),
            );

            // 4. Daily refresh runs once and skips on second call same day; unopened items stay pinned above opened items
            let fetchCounter = 0;
            const fakeFetch: IntelService.PortalFetchFn = async (portal) => {
              if (portal.category !== "paper") {
                return { status: "ok", error: null, candidates: [] };
              }
              fetchCounter += 1;
              return {
                status: "ok",
                error: null,
                candidates: [
                  {
                    dedupeKey: "paper-high-opened",
                    portalId: portal.id,
                    portalName: portal.name,
                    category: "paper",
                    title: "High Relevance Paper (will be opened)",
                    url: "https://arxiv.org/abs/2604.10001",
                    author: "Alice",
                    publishedAt: "2026-12-05T00:00:00Z",
                    rawExcerpt: "RSI model architecture paper",
                  },
                  {
                    dedupeKey: "paper-unread-pinned",
                    portalId: portal.id,
                    portalName: portal.name,
                    category: "paper",
                    title: "Unread Paper (must stay pinned)",
                    url: "https://arxiv.org/abs/2604.10002",
                    author: "Bob",
                    publishedAt: "2026-12-05T00:00:00Z",
                    rawExcerpt: "Embodied intelligence tactile paper",
                  },
                ],
              };
            };

            const ranFirst = yield* intel.runDailyRefreshIfDue({
              fetchPortalCandidatesFn: fakeFetch,
            });
            expect(ranFirst).toBe(true);
            expect(fetchCounter).toBeGreaterThan(0);

            const ranSecond = yield* intel.runDailyRefreshIfDue({
              fetchPortalCandidatesFn: fakeFetch,
            });
            expect(ranSecond).toBe(false);

            const afterRefresh = yield* intel.getBootstrap({ category: "paper" });
            const firstItem = afterRefresh.items[0]!;
            const secondItem = afterRefresh.items[1]!;
            expect(firstItem.openedAt).toBeNull();
            expect(secondItem.openedAt).toBeNull();

            // Mark first item opened; second (unread) item should now be sorted first
            const openedState = yield* intel.updateItemState({
              id: firstItem.id,
              markOpened: true,
            });
            expect(openedState.openedAt).toBeTruthy();

            const afterOpen = yield* intel.getBootstrap({ category: "paper" });
            expect(afterOpen.items[0]?.id).toBe(secondItem.id);
            expect(afterOpen.items[0]?.openedAt).toBeNull();
            expect(afterOpen.items[1]?.id).toBe(firstItem.id);
            expect(afterOpen.items[1]?.openedAt).toBeTruthy();
          }).pipe(Effect.provide(Layer.mergeAll(libraryLayer, intelLayer)));
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );
});
