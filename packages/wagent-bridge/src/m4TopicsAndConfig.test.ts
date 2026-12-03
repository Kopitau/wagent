// @effect-diagnostics nodeBuiltinImport:off -- Unit tests for M4 BotRegistry capabilities, TopicBindingsStore, and IM topic slash commands.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { afterEach, describe, expect, it } from "vite-plus/test";

import { ApprovalHub } from "./approvalHub.ts";
import { BotRegistry, MAX_BOT_ALLOWED_PROJECTS } from "./botRegistry.ts";
import { FeishuChannel } from "./feishuChannel.ts";
import type { FeishuPort, FeishuWsHandlers } from "./feishuClient.ts";
import { InteractionHub } from "./interactionHub.ts";
import { MessageBus } from "./messageBus.ts";
import { PairingStore } from "./pairingStore.ts";
import type { TelegramPort, TelegramUpdate } from "./telegram.ts";
import { TelegramChannel } from "./telegramChannel.ts";
import { buildTopicBindingId, TopicBindingsStore } from "./topicBindingsStore.ts";

const tempDirs: Array<string> = [];

function makeTempDir(prefix: string): string {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      NodeFS.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("M4 BotRegistry capabilities & fail-closed validation", () => {
  it("defaults enableBrowser=false and allowedProjectIds=[] and rejects M4 caps on research/direct_api", async () => {
    const stateDir = makeTempDir("wagent-m4-reg-");
    const registry = new BotRegistry({ stateDir });
    const def = registry.getBot("default")!;
    expect(def.enableBrowser).toBe(false);
    expect(def.allowedProjectIds).toEqual([]);

    // Research + direct_api cannot enable browser or assign projects
    await expect(
      registry.upsertBot({
        expectedRevision: registry.getSnapshot().revision,
        bot: {
          id: "researcher",
          name: "Researcher",
          toolPreset: "research",
          brain: { kind: "direct_api", connectionId: "openai", modelId: "gpt-4o" },
          enableBrowser: true,
        },
      }),
    ).rejects.toThrow(/enableBrowser/i);

    await expect(
      registry.upsertBot({
        expectedRevision: registry.getSnapshot().revision,
        bot: {
          id: "researcher",
          name: "Researcher",
          toolPreset: "research",
          brain: { kind: "direct_api", connectionId: "openai", modelId: "gpt-4o" },
          allowedProjectIds: ["proj-a"],
        },
      }),
    ).rejects.toThrow(/allowedProjectIds/i);

    // full + direct_api also rejects M4 caps
    await expect(
      registry.upsertBot({
        expectedRevision: registry.getSnapshot().revision,
        bot: {
          id: "full-direct",
          name: "Full Direct",
          toolPreset: "full",
          brain: { kind: "direct_api", connectionId: "openai", modelId: "gpt-4o" },
          enableBrowser: true,
        },
      }),
    ).rejects.toThrow(/enableBrowser/i);
  });

  it("allows enableBrowser & allowedProjectIds on full + t3_provider, rejects reserved prefixes, enforces max 32, and clears on downgrade", async () => {
    const stateDir = makeTempDir("wagent-m4-reg-full-");
    const registry = new BotRegistry({ stateDir });

    // Rejects managed bot project prefix
    await expect(
      registry.upsertBot({
        expectedRevision: registry.getSnapshot().revision,
        bot: {
          id: "coder",
          name: "Coder",
          toolPreset: "full",
          brain: {
            kind: "t3_provider",
            modelSelection: { provider: "codex", model: "gpt-5" },
            runtimeMode: "approval-required",
          },
          allowedProjectIds: ["project:wagent-bot:default"],
        },
      }),
    ).rejects.toThrow(/Managed Wagent Bot project/i);

    // Rejects > MAX_BOT_ALLOWED_PROJECTS
    const tooMany = Array.from({ length: MAX_BOT_ALLOWED_PROJECTS + 1 }, (_, i) => `proj-${i}`);
    await expect(
      registry.upsertBot({
        expectedRevision: registry.getSnapshot().revision,
        bot: {
          id: "coder",
          name: "Coder",
          toolPreset: "full",
          brain: {
            kind: "t3_provider",
            modelSelection: { provider: "codex", model: "gpt-5" },
            runtimeMode: "approval-required",
          },
          allowedProjectIds: tooMany,
        },
      }),
    ).rejects.toThrow(/cannot exceed 32/i);

    // Valid full + t3_provider bot persists & reloads
    const created = await registry.upsertBot({
      expectedRevision: registry.getSnapshot().revision,
      bot: {
        id: "coder",
        name: "Coder",
        toolPreset: "full",
        brain: {
          kind: "t3_provider",
          modelSelection: { provider: "codex", model: "gpt-5" },
          runtimeMode: "approval-required",
        },
        enableBrowser: true,
        allowedProjectIds: ["proj-web", "proj-api", "proj-web"],
      },
    });
    expect(created.bot.enableBrowser).toBe(true);
    expect(created.bot.allowedProjectIds).toEqual(["proj-web", "proj-api"]);

    const reloaded = new BotRegistry({ stateDir });
    expect(reloaded.getBot("coder")?.enableBrowser).toBe(true);
    expect(reloaded.getBot("coder")?.allowedProjectIds).toEqual(["proj-web", "proj-api"]);

    // Downgrading brain to direct_api automatically clears enableBrowser & allowedProjectIds
    const downgraded = await reloaded.upsertBot({
      expectedRevision: reloaded.getSnapshot().revision,
      bot: {
        id: "coder",
        brain: { kind: "direct_api", connectionId: "openai", modelId: "gpt-4o" },
      },
    });
    expect(downgraded.bot.enableBrowser).toBe(false);
    expect(downgraded.bot.allowedProjectIds).toEqual([]);
  });
});

describe("M4 TopicBindingsStore persistence, resolution & CAS", () => {
  it("resolves exact topic binding over chat-wide fallback, enforces CAS, rejects bot projects, and cascades deletes", async () => {
    const stateDir = makeTempDir("wagent-m4-topics-");
    const store = new TopicBindingsStore({ stateDir });

    await expect(
      store.upsert({
        expectedRevision: 0,
        binding: {
          channelId: "tg-main",
          chatId: "-1001234",
          botId: "coder",
          projectId: "project:wagent-bot:coder",
        },
      }),
    ).rejects.toThrow(/cannot be bound/i);

    const chatWide = await store.upsert({
      expectedRevision: 0,
      binding: {
        channelId: "tg-main",
        chatId: "-1001234",
        botId: "default",
        label: "Chat fallback",
      },
    });
    expect(chatWide.revision).toBe(1);
    expect(chatWide.binding.id).toBe(buildTopicBindingId("tg-main", "-1001234"));

    // CAS mismatch fails
    await expect(
      store.upsert({
        expectedRevision: 0,
        binding: {
          channelId: "tg-main",
          chatId: "-1001234",
          threadId: "42",
          botId: "coder",
        },
      }),
    ).rejects.toThrow(/revision conflict/i);

    const exact = await store.upsert({
      expectedRevision: 1,
      binding: {
        channelId: "tg-main",
        chatId: "-1001234",
        threadId: "42",
        botId: "coder",
        projectId: "proj-web",
      },
    });
    expect(exact.revision).toBe(2);

    // Exact match wins for threadId 42; other thread falls back to chat-wide
    expect(store.resolve({ channelId: "tg-main", chatId: "-1001234", threadId: "42" })?.botId).toBe(
      "coder",
    );
    expect(
      store.resolve({ channelId: "tg-main", chatId: "-1001234", threadId: "42" })?.projectId,
    ).toBe("proj-web");
    expect(store.resolve({ channelId: "tg-main", chatId: "-1001234", threadId: "99" })?.botId).toBe(
      "default",
    );

    // Reload from disk preserves all bindings & revision
    const reloaded = new TopicBindingsStore({ stateDir });
    expect(reloaded.getSnapshot().revision).toBe(2);
    expect(reloaded.list({ botId: "coder" }).bindings).toHaveLength(1);

    expect(await reloaded.deleteForBot("coder")).toBe(1);
    expect(
      reloaded.resolve({ channelId: "tg-main", chatId: "-1001234", threadId: "42" })?.botId,
    ).toBe("default");

    expect(await reloaded.deleteForChannel("tg-main")).toBe(1);
    expect(reloaded.list().bindings).toHaveLength(0);
  });
});

describe("M4 Telegram & Feishu /bind, /unbind, /topic slash commands", () => {
  it("dispatches /bind, /unbind, /topic on TelegramChannel", async () => {
    const stateDir = makeTempDir("wagent-m4-tg-cmd-");
    const sentTexts: Array<string> = [];
    const bindCalls: Array<{
      botId: string;
      projectId?: string | undefined;
      threadId?: string | undefined;
    }> = [];
    let unbindCount = 0;

    const tgPort: TelegramPort = {
      getMe: async () => ({ id: 1, is_bot: true, username: "test_bot" }),
      getUpdates: (_offset, _timeout, signal) =>
        new Promise<ReadonlyArray<TelegramUpdate>>((resolve) => {
          if (signal?.aborted) {
            resolve([]);
            return;
          }
          signal?.addEventListener("abort", () => resolve([]), { once: true });
        }),
      sendMessage: async (_chatId, text) => {
        sentTexts.push(text);
        return { message_id: sentTexts.length, chat: { id: 100 } };
      },
      editMessageText: async () => undefined,
      deleteMessage: async () => undefined,
      sendChatAction: async () => undefined,
      answerCallbackQuery: async () => undefined,
      sendDocument: async () => undefined,
      downloadFile: async () => "",
    };

    const channel = new TelegramChannel({
      channelId: "tg-default",
      telegram: tgPort,
      approvalHub: new ApprovalHub(),
      interactionHub: new InteractionHub(),
      pairingStore: new PairingStore({ stateDir }),
      messageBus: new MessageBus(),
      runtime: {
        getAllowedUserIds: () => [100],
        getInboxDir: () => stateDir,
        getSummaryStatus: () => "ok",
        bindTopic: (ctx, botId, projectId) => {
          bindCalls.push({ botId, projectId, threadId: ctx.threadId });
          return { ok: true, message: `bound:${botId}:${projectId ?? ""}` };
        },
        unbindTopic: () => {
          unbindCount += 1;
          return { ok: true, message: "unbound" };
        },
        describeTopic: () => "topic-status:coder",
        dispatchFromTelegram: () => {
          throw new Error("should not enqueue slash commands");
        },
        abortActive: async () => false,
        resetSession: async () => undefined,
      },
    });

    const mkMsg = (updateId: number, text: string): TelegramUpdate => ({
      update_id: updateId,
      message: {
        message_id: updateId,
        message_thread_id: 77,
        from: { id: 100, first_name: "Owner" },
        chat: { id: 100, type: "private" },
        text,
      },
    });

    await channel.start();
    await channel.processUpdate(mkMsg(1, "/bind coder proj-a"));
    await channel.processUpdate(mkMsg(2, "/topic"));
    await channel.processUpdate(mkMsg(3, "/unbind"));
    await channel.flushAndStop();

    expect(bindCalls).toEqual([{ botId: "coder", projectId: "proj-a", threadId: "77" }]);
    expect(unbindCount).toBe(1);
    expect(sentTexts).toEqual(["bound:coder:proj-a", "topic-status:coder", "unbound"]);
  });

  it("dispatches /bind, /unbind, /topic on FeishuChannel", async () => {
    const stateDir = makeTempDir("wagent-m4-fs-cmd-");
    const sentTexts: Array<string> = [];
    const bindCalls: Array<{
      botId: string;
      projectId?: string | undefined;
      threadId?: string | undefined;
    }> = [];
    let unbindCount = 0;
    let handlers: FeishuWsHandlers | null = null;

    const fsPort: FeishuPort = {
      testConnection: async () => ({ openId: "ou_bot", appName: "Test" }),
      probeCardKit: async () => false,
      createCard: async () => ({ cardId: "c1" }),
      streamCardElementContent: async () => undefined,
      updateCardSettings: async () => undefined,
      sendMessage: async (input) => {
        const parsed = JSON.parse(input.content) as { text?: string };
        sentTexts.push(parsed.text ?? input.content);
        return { messageId: `om_${sentTexts.length}` };
      },
      replyMessage: async (input) => {
        const parsed = JSON.parse(input.content) as { text?: string };
        sentTexts.push(parsed.text ?? input.content);
        return { messageId: `om_${sentTexts.length}` };
      },
      patchMessage: async () => undefined,
      uploadImage: async () => ({ imageKey: "ik1" }),
      uploadFile: async () => ({ fileKey: "fk1" }),
      downloadMessageResource: async () => ({ bytes: new Uint8Array() }),
      startWebSocket: async (h) => {
        handlers = h;
        return { close: async () => undefined };
      },
    };

    const channel = new FeishuChannel({
      channelId: "feishu-main",
      feishu: fsPort,
      approvalHub: new ApprovalHub(),
      interactionHub: new InteractionHub(),
      pairingStore: new PairingStore({ stateDir }),
      messageBus: new MessageBus(),
      runtime: {
        getAllowedUserIds: () => ["ou_owner"],
        getGroupPolicy: () => "allowlist",
        getInboxDir: () => stateDir,
        getSummaryStatus: () => "ok",
        bindTopic: (ctx, botId, projectId) => {
          bindCalls.push({ botId, projectId, threadId: ctx.threadId });
          return { ok: true, message: `fs-bound:${botId}:${projectId ?? ""}` };
        },
        unbindTopic: () => {
          unbindCount += 1;
          return { ok: true, message: "fs-unbound" };
        },
        describeTopic: () => "fs-topic:coder",
        dispatchFromFeishu: () => {
          throw new Error("should not enqueue slash commands");
        },
        saveUrl: async () => ({ title: "", savedRelativePaths: [], warnings: [] }),
        abortActive: async () => false,
        resetSession: async () => undefined,
      },
    });

    await channel.start();
    expect(handlers).not.toBeNull();
    const fire = async (eventId: string, text: string, chatType: "p2p" | "group" = "group") => {
      await handlers!.onMessage({
        event_id: eventId,
        sender: { sender_id: { open_id: "ou_owner" }, sender_type: "user" },
        message: {
          message_id: `msg_${eventId}`,
          chat_id: "oc_chat1",
          chat_type: chatType,
          thread_id: "omt_topic_9",
          message_type: "text",
          content: JSON.stringify({ text }),
        },
      });
    };

    await fire("ev1", "/bind coder proj-api", "group");
    await fire("ev2", "/topic", "group");
    await fire("ev3", "/unbind", "p2p");
    await channel.flushAndStop();

    expect(bindCalls).toEqual([{ botId: "coder", projectId: "proj-api", threadId: "omt_topic_9" }]);
    expect(unbindCount).toBe(1);
    expect(sentTexts).toEqual(["fs-bound:coder:proj-api", "fs-topic:coder", "fs-unbound"]);
  });
});
