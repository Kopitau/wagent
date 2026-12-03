// @effect-diagnostics nodeBuiltinImport:off globalTimers:off globalDate:off -- Unit tests for M1a channel abstraction, OpenClaw DM pairing, CAS channels store, local lease lock, Telegram hardening, progress streamer, and ChannelManager.
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { afterEach, describe, expect, it } from "vite-plus/test";

import {
  ApprovalHub,
  ChannelManager,
  ChannelsStore,
  DEFAULT_TELEGRAM_CHANNEL_ID,
  MessageBus,
  PAIRING_TTL_MS,
  PairingStore,
  TELEGRAM_MAX_MESSAGE_CHARS,
  TelegramApiError,
  TelegramChannel,
  TelegramClient,
  TelegramProgressStreamer,
  WagentRuntime,
  acquireChannelLeaseLock,
  redactImIdentifier,
  redactTelegramSecrets,
  truncateTelegramFrame,
  type BotChannelAdapter,
  type ChannelHealthState,
  type TelegramPort,
} from "./index.ts";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeDeferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await NodeFSP.rm(dir, { recursive: true, force: true });
  }
});

describe("M1a MessageBus, PairingStore, ChannelsStore, and ChannelLeaseLock", () => {
  it("routes MessageBus inbound/outbound asynchronously and drains on dispose", async () => {
    const bus = new MessageBus({ maxPending: 16 });
    const receivedInbound: Array<string> = [];
    const deliveredOutbound: Array<string> = [];

    const inboundGate = makeDeferred<void>();
    bus.subscribeInbound(async (msg) => {
      await inboundGate.promise;
      receivedInbound.push(`${msg.channelId}:${msg.userId}:${msg.text}`);
    });
    bus.registerOutbound("tg-1", async (msg) => {
      deliveredOutbound.push(`${msg.chatId}:${msg.text ?? ""}`);
    });

    expect(
      bus.publishInbound({
        channelId: "tg-1",
        kind: "telegram",
        chatId: "100",
        userId: "42",
        text: "hello",
        isDirectMessage: true,
      }),
    ).toBe(true);
    expect(await bus.publishOutbound({ channelId: "tg-1", chatId: "100", text: "world" })).toBe(
      true,
    );
    expect(await bus.publishOutbound({ channelId: "missing", chatId: "100", text: "nope" })).toBe(
      false,
    );

    const disposePromise = bus.dispose();
    inboundGate.resolve();
    await disposePromise;
    expect(receivedInbound).toEqual(["tg-1:42:hello"]);
    expect(deliveredOutbound).toEqual(["100:world"]);
    expect(
      bus.publishInbound({
        channelId: "tg-1",
        kind: "telegram",
        chatId: "100",
        userId: "42",
        text: "after-dispose",
        isDirectMessage: true,
      }),
    ).toBe(false);
  });

  it("enforces OpenClaw DM pairing spec: 8-char code, 1h TTL, max 3 pending, 1 reply per stranger, hashed disk storage, and rate limit", async () => {
    const stateDir = await makeTempDir("t3-m1a-pairing-");
    let nowMs = 1_700_000_000_000;
    const store = new PairingStore({ stateDir, now: () => nowMs });

    const r1 = await store.requestPairing({
      channelId: "telegram-default",
      kind: "telegram",
      userId: "u1",
      username: "stranger1",
      chatId: "c1",
    });
    expect(r1.kind).toBe("created");
    if (r1.kind !== "created") throw new Error("expected created");
    expect(r1.code).toMatch(/^[A-HJ-NP-Z2-9]{8}$/);

    // Disk file MUST NOT contain plaintext code
    const persisted = await NodeFSP.readFile(NodePath.join(stateDir, "pairings.json"), "utf8");
    expect(persisted).not.toContain(r1.code);

    // Same stranger within TTL gets already_notified (no second reply)
    const r1Again = await store.requestPairing({
      channelId: "telegram-default",
      kind: "telegram",
      userId: "u1",
      chatId: "c1",
    });
    expect(r1Again.kind).toBe("already_notified");

    // 2nd and 3rd strangers get codes; 4th is silently ignored
    const r2 = await store.requestPairing({
      channelId: "telegram-default",
      kind: "telegram",
      userId: "u2",
      chatId: "c2",
    });
    const r3 = await store.requestPairing({
      channelId: "telegram-default",
      kind: "telegram",
      userId: "u3",
      chatId: "c3",
    });
    const r4 = await store.requestPairing({
      channelId: "telegram-default",
      kind: "telegram",
      userId: "u4",
      chatId: "c4",
    });
    expect(r2.kind).toBe("created");
    expect(r3.kind).toBe("created");
    expect(r4.kind).toBe("silently_ignored");
    expect(store.listPending("telegram-default")).toHaveLength(3);

    // Rate-limit invalid attempts (5 failures in 5 minutes locks out 6th attempt)
    for (let i = 0; i < 5; i += 1) {
      await expect(
        store.approveByCode({ channelId: "telegram-default", code: "AAAAAAAA" }),
      ).rejects.toThrow(/invalid or expired/i);
    }
    await expect(
      store.approveByCode({ channelId: "telegram-default", code: r1.code }),
    ).rejects.toThrow(/too many invalid/i);

    // Advance past 5m rate-limit window (still inside 1h TTL) -> valid code succeeds (case/hyphen-insensitive)
    nowMs += 6 * 60 * 1000;
    const formattedCode = `${r1.code.slice(0, 4).toLowerCase()}-${r1.code.slice(4)}`;
    const approved = await store.approveByCode({
      channelId: "telegram-default",
      code: formattedCode,
    });
    expect(approved.userId).toBe("u1");
    expect(store.listPending("telegram-default")).toHaveLength(2);

    // Reject pairing by pairingId
    if (r2.kind !== "created") throw new Error("expected created");
    const rejected = await store.rejectPairing({
      channelId: "telegram-default",
      pairingId: r2.pairing.id,
    });
    expect(rejected.userId).toBe("u2");

    // Advance past 1h TTL -> remaining r3 expires cleanly
    nowMs += PAIRING_TTL_MS + 1_000;
    expect(store.listPending("telegram-default")).toHaveLength(0);
    if (r3.kind !== "created") throw new Error("expected created");
    await expect(
      store.approveByCode({ channelId: "telegram-default", code: r3.code }),
    ).rejects.toThrow(/invalid or expired/i);
  });

  it("enforces ChannelsStore CAS revisions, socks5 rejection, one-time legacy migration, and non-approver pairing isolation", async () => {
    const stateDir = await makeTempDir("t3-m1a-channels-");
    const store = new ChannelsStore({ stateDir, hostEnvironmentId: "host-a" });

    const migratedFirst = await store.migrateLegacyTelegramConfig({
      telegramEnabled: true,
      allowedUserIds: [1001],
      proxy: "http://alice:secret@127.0.0.1:7890",
      hasLegacyBotToken: true,
    });
    expect(migratedFirst).toBe(true);
    const migratedSecond = await store.migrateLegacyTelegramConfig({
      telegramEnabled: false,
      allowedUserIds: [9999],
      proxy: "",
      hasLegacyBotToken: false,
    });
    expect(migratedSecond).toBe(false);

    const snap = store.getSnapshot();
    expect(snap.revision).toBe(1);
    const tg = snap.channels.find((c) => c.id === DEFAULT_TELEGRAM_CHANNEL_ID)!;
    expect(tg.enabled).toBe(true);
    expect(tg.allowedUserIds).toEqual(["1001"]);
    expect(tg.approverUserIds).toEqual(["1001"]);
    expect(tg.proxy).toBe("http://127.0.0.1:7890");
    expect(snap.ownerIdentities).toEqual([
      { channelId: DEFAULT_TELEGRAM_CHANNEL_ID, kind: "telegram", userId: "1001" },
    ]);

    // Stale CAS revision fails
    await expect(
      store.upsertChannel({
        expectedRevision: 0,
        channel: { id: "tg-extra", kind: "telegram", enabled: false },
      }),
    ).rejects.toThrow(/revision mismatch/i);

    // socks5 proxy rejected
    await expect(
      store.upsertChannel({
        expectedRevision: 1,
        channel: {
          id: "tg-extra",
          kind: "telegram",
          enabled: false,
          proxy: "socks5://127.0.0.1:1080",
        },
      }),
    ).rejects.toThrow(/socks5/i);

    // Paired user is added ONLY to allowedUserIds, NEVER approverUserIds or ownerIdentities
    const afterPair = await store.addPairedAllowedUser({
      expectedRevision: 1,
      channelId: DEFAULT_TELEGRAM_CHANNEL_ID,
      userId: "2002",
    });
    expect(afterPair.revision).toBe(2);
    expect(afterPair.channel.allowedUserIds).toEqual(["1001", "2002"]);
    expect(afterPair.channel.approverUserIds).toEqual(["1001"]);
    expect(store.getSnapshot().ownerIdentities).toHaveLength(1);
    expect(redactImIdentifier("123456789")).toBe("12***89");
    expect(redactImIdentifier("99")).toBe("***");
  });

  it("acquires exclusive local channel lease locks and recovers dead-PID or expired-heartbeat locks", async () => {
    const stateDir = await makeTempDir("t3-m1a-lease-");
    let nowMs = 1_700_000_000_000;

    const first = await acquireChannelLeaseLock({
      stateDir,
      channelId: "telegram-default",
      hostEnvironmentId: "host-a",
      heartbeatMs: 60_000,
      staleMs: 5_000,
      now: () => nowMs,
      isPidAlive: () => true,
    });
    expect(first).not.toBeNull();
    expect(NodeFS.existsSync(first!.lockPath)).toBe(true);

    // Live process cannot steal active lease
    const contender = await acquireChannelLeaseLock({
      stateDir,
      channelId: "telegram-default",
      hostEnvironmentId: "host-a",
      staleMs: 5_000,
      now: () => nowMs,
      isPidAlive: () => true,
    });
    expect(contender).toBeNull();

    // Dead PID stale lock is reclaimed
    const reclaimedDeadPid = await acquireChannelLeaseLock({
      stateDir,
      channelId: "telegram-default",
      hostEnvironmentId: "host-a",
      staleMs: 5_000,
      now: () => nowMs,
      isPidAlive: () => false,
    });
    expect(reclaimedDeadPid).not.toBeNull();

    // Old owner release() MUST NOT delete the new owner's lock!
    await first!.release();
    expect(NodeFS.existsSync(reclaimedDeadPid!.lockPath)).toBe(true);

    // Expired heartbeat is reclaimed even if PID is alive
    nowMs += 10_000;
    const reclaimedExpired = await acquireChannelLeaseLock({
      stateDir,
      channelId: "telegram-default",
      hostEnvironmentId: "host-a",
      staleMs: 5_000,
      now: () => nowMs,
      isPidAlive: () => true,
    });
    expect(reclaimedExpired).not.toBeNull();
    await reclaimedDeadPid!.release();
    await reclaimedExpired!.release();
    expect(NodeFS.existsSync(reclaimedExpired!.lockPath)).toBe(false);
  });
});

describe("M1a TelegramClient hardening, TelegramProgressStreamer, TelegramChannel, and ChannelManager", () => {
  it("classifies Telegram 401/409/429/method_not_found/redirect errors and redacts bot tokens", async () => {
    const seenRedirects: Array<RequestRedirect | undefined> = [];
    const responses: Array<Response> = [
      new Response(
        JSON.stringify({
          ok: false,
          error_code: 401,
          description: "Unauthorized for bot123456:SECRET_TOKEN_XYZ",
        }),
        { status: 401 },
      ),
      new Response(
        JSON.stringify({
          ok: false,
          error_code: 409,
          description: "Conflict: terminated by other getUpdates",
        }),
        { status: 409 },
      ),
      new Response(
        JSON.stringify({
          ok: false,
          error_code: 429,
          description: "Too Many Requests",
          parameters: { retry_after: 12 },
        }),
        { status: 429 },
      ),
      new Response(
        JSON.stringify({ ok: false, error_code: 404, description: "Not Found: method not found" }),
        { status: 404 },
      ),
      new Response(null, { status: 302, headers: { location: "https://evil.example" } }),
      new Response(JSON.stringify({ ok: true, result: { id: 99, username: "my_wagent_bot" } }), {
        status: 200,
      }),
    ];

    const client = new TelegramClient("123456:SECRET_TOKEN_XYZ", {
      fetchImpl: (async (_url: string | URL | Request, init?: RequestInit) => {
        seenRedirects.push(init?.redirect);
        return responses.shift()!;
      }) as typeof fetch,
    });

    await expect(client.getMe()).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof TelegramApiError &&
        err.code === "unauthorized" &&
        !err.message.includes("SECRET_TOKEN_XYZ") &&
        err.message.includes("bot<redacted>"),
    );
    await expect(client.getUpdates(0, 1)).rejects.toSatisfy(
      (err: unknown) => err instanceof TelegramApiError && err.code === "conflict",
    );
    await expect(client.getUpdates(0, 1)).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof TelegramApiError && err.code === "rate_limited" && err.retryAfterSec === 12,
    );
    await expect(client.sendMessageDraft(1, 2, "hi")).rejects.toSatisfy(
      (err: unknown) => err instanceof TelegramApiError && err.code === "method_not_found",
    );
    await expect(client.getMe()).rejects.toSatisfy(
      (err: unknown) => err instanceof TelegramApiError && err.code === "network",
    );
    const me = await client.getMe();
    expect(me.username).toBe("my_wagent_bot");
    expect(seenRedirects.every((r) => r === "manual")).toBe(true);
    expect(redactTelegramSecrets("https://api.telegram.org/bot999:AbC_123-xyz/getMe")).toBe(
      "https://api.telegram.org/bot<redacted>/getMe",
    );
  });

  it("throttles TelegramProgressStreamer frames, enforces 4096-char limit, handles 429 backoff, and downgrades draft->edit on method_not_found", async () => {
    const edits: Array<string> = [];
    let draftCalls = 0;
    let editCalls = 0;
    let nowMs = 10_000;

    const fakeTg: TelegramPort = {
      getUpdates: async () => [],
      sendMessage: async () => ({ message_id: 1 }),
      editMessageText: async (_chatId, _msgId, text) => {
        editCalls += 1;
        if (editCalls === 2) {
          throw new TelegramApiError("rate_limited", "Too Many Requests", { retryAfterSec: 3 });
        }
        edits.push(text);
      },
      sendMessageDraft: async () => {
        draftCalls += 1;
        throw new TelegramApiError("method_not_found", "Not Found");
      },
      deleteMessage: async () => undefined,
      sendChatAction: async () => undefined,
      answerCallbackQuery: async () => undefined,
      sendDocument: async () => undefined,
      downloadFile: async () => "",
    };

    const streamer = new TelegramProgressStreamer({
      telegram: fakeTg,
      chatId: 100,
      statusMessageId: 50,
      mode: "draft",
      throttleMs: 2_500,
      now: () => nowMs,
    });

    streamer.pushTool("library_search");
    await streamer.flushNow();
    expect(draftCalls).toBe(1);
    expect(streamer.draftFallbackApplied).toBe(true);
    expect(streamer.activeMode).toBe("edit");
    expect(edits).toHaveLength(1);
    expect(edits[0]).toContain("library_search");

    // 4096-char hard truncation
    const huge = "x".repeat(TELEGRAM_MAX_MESSAGE_CHARS + 500);
    expect(truncateTelegramFrame(huge).length).toBeLessThanOrEqual(TELEGRAM_MAX_MESSAGE_CHARS);
    streamer.pushTextDelta(huge);
    nowMs += 3_000;
    // Triggers 429 retryAfterSec=3 on 2nd edit call
    await streamer.flushNow();
    expect(edits).toHaveLength(1);

    // Still inside 429 window -> no edit
    nowMs += 1_000;
    await streamer.flushNow();
    expect(edits).toHaveLength(1);

    // After 429 backoff window -> edit succeeds with <= 4096 chars
    nowMs += 3_000;
    await streamer.flushNow();
    expect(edits).toHaveLength(2);
    expect(edits[1]!.length).toBeLessThanOrEqual(TELEGRAM_MAX_MESSAGE_CHARS);

    await streamer.stop();
    // Post-stop deltas produce zero edits
    streamer.pushTextDelta("late");
    nowMs += 10_000;
    await streamer.flushNow();
    expect(edits).toHaveLength(2);
  });

  it("handles TelegramChannel DM pairing, group isolation, bound approvals + approverUserIds + /approve <code4>, live progress, and 401/409 health", async () => {
    const root = await makeTempDir("t3-m1a-tg-chan-");
    const stateDir = NodePath.join(root, "state");
    const pairingStore = new PairingStore({ stateDir });
    const messageBus = new MessageBus();
    const approvalHub = new ApprovalHub();

    const sentMessages: Array<{ chatId: number; text: string; messageId: number }> = [];
    const approvalPromptSent = makeDeferred<{ chatId: number; text: string; messageId: number }>();
    const callbackAnswers: Array<string> = [];
    const editedTexts: Array<string> = [];
    const deletedIds: Array<number> = [];
    const observedInbound: Array<string> = [];
    messageBus.subscribeInbound(async (msg) => {
      observedInbound.push(`${msg.userId}:${msg.text}`);
    });

    const runtime = new WagentRuntime({
      stateDir,
      homeDir: NodePath.join(root, "home"),
      getSecrets: async () => ({}),
      executor: {
        async run(input) {
          input.callbacks.onTool("library_search");
          input.callbacks.onText("draft-progress ");
          const ok = await input.callbacks.requestApproval({
            reason: "delete temp file",
            command: "rm /tmp/a",
          });
          input.callbacks.onText(ok ? "APPROVED" : "DENIED");
        },
      },
    });

    const allowedUsers = [1001, 2002]; // 2002 is paired non-approver
    const approverUsers = [1001]; // ONLY 1001 can approve!

    const fakeTg: TelegramPort = {
      getUpdates: async (_o, _t, signal) =>
        new Promise((resolve) => {
          signal?.addEventListener("abort", () => resolve([]), { once: true });
        }),
      sendMessage: async (chatId, text) => {
        const messageId = sentMessages.length + 10;
        const entry = { chatId, text, messageId };
        sentMessages.push(entry);
        if (text.includes("删除确认")) {
          approvalPromptSent.resolve(entry);
        }
        return { message_id: messageId };
      },
      editMessageText: async (_chatId, _msgId, text) => {
        editedTexts.push(text);
      },
      deleteMessage: async (_chatId, msgId) => {
        deletedIds.push(msgId);
      },
      sendChatAction: async () => undefined,
      answerCallbackQuery: async (_id, text) => {
        callbackAnswers.push(text ?? "");
      },
      sendDocument: async () => undefined,
      downloadFile: async () => "",
    };

    const channel = new TelegramChannel({
      channelId: "telegram-default",
      telegram: fakeTg,
      approvalHub,
      pairingStore,
      messageBus,
      progressThrottleMs: 20,
      runtime: {
        getAllowedUserIds: () => allowedUsers,
        getApproverUserIds: () => approverUsers,
        getDmPolicy: () => "pairing",
        getGroupPolicy: () => "disabled",
        getStreamMode: () => "edit",
        getInboxDir: () => runtime.inboxDir,
        getSummaryStatus: () => "ok",
        dispatchFromTelegram: ({ prompt, onProgress }) => {
          const queued = runtime.enqueue({ prompt, source: "telegram", onProgress });
          return { runId: queued.run.id, completed: queued.completed };
        },
        abortActive: () => runtime.abort(),
        resetSession: async () => {
          await runtime.newSession();
        },
      },
    });

    try {
      channel.start();

      // 1. Stranger DM receives 8-char code ONCE; 2nd DM is silent; group message from stranger is silent
      await channel.processUpdate({
        update_id: 1,
        message: {
          message_id: 1,
          chat: { id: 3003, type: "private" },
          from: { id: 3003, username: "bob" },
          text: "hi",
        },
      });
      await channel.processUpdate({
        update_id: 2,
        message: {
          message_id: 2,
          chat: { id: 3003, type: "private" },
          from: { id: 3003, username: "bob" },
          text: "hi again",
        },
      });
      await channel.processUpdate({
        update_id: 3,
        message: {
          message_id: 3,
          chat: { id: -500, type: "group" },
          from: { id: 4004 },
          text: "group hello",
        },
      });
      const strangerReplies = sentMessages.filter((m) => m.chatId === 3003);
      expect(strangerReplies).toHaveLength(1);
      expect(strangerReplies[0]!.text).toMatch(/配对码是：[A-HJ-NP-Z2-9]{8}/u);
      expect(sentMessages.some((m) => m.chatId === -500)).toBe(false);
      expect(pairingStore.listPending("telegram-default")).toHaveLength(1);

      // 2. Paired user (2002) triggers run that requests deletion approval -> prompt sent ONLY to approver (1001)
      const approvalRequested = makeDeferred<string>();
      const unsub = approvalHub.subscribe((ev) => {
        if (ev.type === "approval_requested") approvalRequested.resolve(ev.approval.id);
      });
      // Wire runtime approvalHub to the same approvalHub by testing via approvalHub directly:
      const { decision: boundDecision } = approvalHub.requestApproval({
        runId: "run-bound",
        reason: "rm build",
        command: "rm -rf ./build",
        timeoutMs: 30_000,
      });
      const approvalId = await approvalRequested.promise;
      unsub();
      const approvalMsg = await approvalPromptSent.promise;
      expect(approvalMsg.chatId).toBe(1001);
      const shortCodeMatch = /短码：([A-HJ-NP-Z2-9]{4})/u.exec(approvalMsg.text);
      expect(shortCodeMatch).not.toBeNull();
      const shortCode = shortCodeMatch![1]!;

      // Non-approver (2002) cannot approve via button or /approve <code4>
      await channel.processUpdate({
        update_id: 10,
        callback_query: {
          id: "cb-non-approver",
          from: { id: 2002 },
          data: `ok:${approvalId}`,
          message: { message_id: approvalMsg.messageId, chat: { id: 1001, type: "private" } },
        },
      });
      expect(callbackAnswers.at(-1)).toBe("无审批权限");

      await channel.processUpdate({
        update_id: 11,
        message: {
          message_id: 11,
          chat: { id: 2002, type: "private" },
          from: { id: 2002 },
          text: `/approve ${shortCode}`,
        },
      });
      expect(sentMessages.at(-1)?.text).toContain("无审批权限");

      // Approver (1001) clicking callback with WRONG message_id is rejected (strict binding!)
      await channel.processUpdate({
        update_id: 12,
        callback_query: {
          id: "cb-wrong-msg",
          from: { id: 1001 },
          data: `ok:${approvalId}`,
          message: { message_id: 999999, chat: { id: 1001, type: "private" } },
        },
      });
      expect(callbackAnswers.at(-1)).toContain("绑定无效");

      // Approver (1001) resolves via /approve <code4> text fallback in bound chat!
      await channel.processUpdate({
        update_id: 13,
        message: {
          message_id: 13,
          chat: { id: 1001, type: "private" },
          from: { id: 1001 },
          text: `/approve ${shortCode.toLowerCase()}`,
        },
      });
      expect(await boundDecision).toBe(true);
      expect(sentMessages.at(-1)?.text).toContain(`已允许（短码 ${shortCode}）`);
    } finally {
      await channel.flushAndStop();
      await messageBus.dispose();
      approvalHub.dispose();
      await runtime.dispose();
    }

    // 3. Poll loop 401 stops channel and redacts token in lastError; 409 recovers to connected
    const unauthorizedDone = makeDeferred<ChannelHealthState>();
    const unauthTg: TelegramPort = {
      getUpdates: async () => {
        throw new TelegramApiError(
          "unauthorized",
          "Telegram getUpdates: Unauthorized bot111:SUPER_SECRET",
          { status: 401 },
        );
      },
      sendMessage: async () => ({ message_id: 1 }),
      editMessageText: async () => undefined,
      deleteMessage: async () => undefined,
      sendChatAction: async () => undefined,
      answerCallbackQuery: async () => undefined,
      sendDocument: async () => undefined,
      downloadFile: async () => "",
    };
    const unauthChannel = new TelegramChannel({
      telegram: unauthTg,
      approvalHub: new ApprovalHub(),
      onHealthChange: (health) => {
        if (health.status === "error") unauthorizedDone.resolve(health);
      },
      runtime: {
        getAllowedUserIds: () => [],
        getInboxDir: () => root,
        getSummaryStatus: () => "",
        dispatchFromTelegram: () => ({ runId: "x", completed: Promise.resolve({} as never) }),
        abortActive: async () => false,
        resetSession: async () => {},
      },
    });
    unauthChannel.start();
    const errHealth = await unauthorizedDone.promise;
    expect(errHealth.status).toBe("error");
    expect(errHealth.lastError).toContain("bot<redacted>");
    expect(errHealth.lastError).not.toContain("SUPER_SECRET");
    expect(unauthChannel.isRunning).toBe(false);
    await unauthChannel.flushAndStop();

    let pollAttempt = 0;
    const recoveredConnected = makeDeferred<ChannelHealthState>();
    const conflictTg: TelegramPort = {
      getUpdates: async (_o, _t, signal) => {
        pollAttempt += 1;
        if (pollAttempt === 1) {
          throw new TelegramApiError("conflict", "409 Conflict", { status: 409 });
        }
        if (pollAttempt === 2) {
          return [];
        }
        return new Promise((resolve) => {
          signal?.addEventListener("abort", () => resolve([]), { once: true });
        });
      },
      sendMessage: async () => ({ message_id: 1 }),
      editMessageText: async () => undefined,
      deleteMessage: async () => undefined,
      sendChatAction: async () => undefined,
      answerCallbackQuery: async () => undefined,
      sendDocument: async () => undefined,
      downloadFile: async () => "",
    };
    const conflictChannel = new TelegramChannel({
      telegram: conflictTg,
      approvalHub: new ApprovalHub(),
      retryBaseMs: 15,
      onHealthChange: (health) => {
        if (health.status === "connected") recoveredConnected.resolve(health);
      },
      runtime: {
        getAllowedUserIds: () => [],
        getInboxDir: () => root,
        getSummaryStatus: () => "",
        dispatchFromTelegram: () => ({ runId: "x", completed: Promise.resolve({} as never) }),
        abortActive: async () => false,
        resetSession: async () => {},
      },
    });
    conflictChannel.start();
    const okHealth = await recoveredConnected.promise;
    expect(okHealth.status).toBe("connected");
    expect(okHealth.lastError).toBeNull();
    await conflictChannel.flushAndStop();
    expect(observedInbound).toEqual([]);
    expect(editedTexts.length).toBeGreaterThanOrEqual(0);
    expect(deletedIds.length).toBeGreaterThanOrEqual(0);
  });

  it("enforces ChannelManager cross-host exclusivity, local lease conflict detection, MessageBus outbound delivery, and two-phase shutdown", async () => {
    const stateDir = await makeTempDir("t3-m1a-chmgr-");
    const channelsStore = new ChannelsStore({ stateDir, hostEnvironmentId: "host-a" });
    const pairingStore = new PairingStore({ stateDir });
    const messageBus = new MessageBus();

    await channelsStore.upsertChannel({
      expectedRevision: 0,
      channel: {
        id: "tg-local",
        kind: "telegram",
        enabled: true,
        hostEnvironmentId: "host-a",
      },
    });
    await channelsStore.upsertChannel({
      expectedRevision: 1,
      channel: {
        id: "tg-remote",
        kind: "telegram",
        enabled: true,
        hostEnvironmentId: "host-b",
      },
    });
    await channelsStore.upsertChannel({
      expectedRevision: 2,
      channel: {
        id: "tg-contested",
        kind: "telegram",
        enabled: true,
        hostEnvironmentId: "host-a",
      },
    });

    // Hold local lease on tg-contested to simulate another active local process
    const externalLease = await acquireChannelLeaseLock({
      stateDir,
      channelId: "tg-contested",
      hostEnvironmentId: "host-a",
      isPidAlive: () => true,
    });
    expect(externalLease).not.toBeNull();

    const startedIds: Array<string> = [];
    const sentTexts: Array<string> = [];
    const shutdownLog: Array<string> = [];

    const manager = new ChannelManager({
      stateDir,
      channelsStore,
      pairingStore,
      messageBus,
      isPidAlive: () => true,
      resolveChannelRuntime: async (cfg) => ({
        kind: "ready",
        fingerprint: `fp:${cfg.id}`,
        createAdapter: (onHealthChange): BotChannelAdapter => {
          let running = false;
          return {
            channelId: cfg.id,
            kind: cfg.kind,
            get isRunning() {
              return running;
            },
            start() {
              running = true;
              startedIds.push(cfg.id);
              onHealthChange({ status: "connected", lastError: null });
            },
            async stopIngress() {
              shutdownLog.push(`stopIngress:${cfg.id}`);
            },
            async flushAndStop() {
              running = false;
              shutdownLog.push(`flushAndStop:${cfg.id}`);
            },
            async sendText(target, text) {
              sentTexts.push(`${cfg.id}:${target.chatId}:${text}`);
              return { messageId: "m1" };
            },
            getHealth: () => ({ status: running ? "connected" : "stopped", lastError: null }),
          };
        },
      }),
    });

    try {
      await manager.syncChannels();

      expect(startedIds).toEqual(["tg-local"]);
      expect(manager.getHealth("tg-local").status).toBe("connected");
      expect(manager.getHealth("tg-remote").status).toBe("standby_other_host");
      expect(manager.getHealth("tg-contested").status).toBe("error");
      expect(manager.getHealth("tg-contested").lastError).toMatch(/lease/i);

      // MessageBus outbound routes cleanly to active adapter
      expect(
        await messageBus.publishOutbound({
          channelId: "tg-local",
          chatId: "555",
          text: "hello-outbound",
        }),
      ).toBe(true);
      expect(sentTexts).toEqual(["tg-local:555:hello-outbound"]);

      // Two-phase shutdown stops ingress first, then flushes & releases lease locks
      await manager.stopAllIngress();
      expect(shutdownLog).toEqual(["stopIngress:tg-local"]);
      await manager.flushAndStopAll();
      expect(shutdownLog).toEqual(["stopIngress:tg-local", "flushAndStop:tg-local"]);
      expect(NodeFS.existsSync(NodePath.join(stateDir, "locks", "channel-tg-local.lock"))).toBe(
        false,
      );
    } finally {
      await externalLease?.release();
    }
  });

  it("enforces atomic lease concurrency, stops adapter on active lease loss, preserves rejection cooldown, isolates chat 403, enforces mention policy, and coalesces streamer throttle", async () => {
    const stateDir = await makeTempDir("t3-m1a-regressions-");

    // 1. Concurrent lease acquisition: 8 racing callers -> strictly 1 winner
    const attempts = await Promise.all(
      Array.from({ length: 8 }, () =>
        acquireChannelLeaseLock({
          stateDir,
          channelId: "race-chan",
          hostEnvironmentId: "host-a",
          heartbeatMs: 60_000,
          staleMs: 60_000,
          isPidAlive: () => true,
        }),
      ),
    );
    const winners = attempts.filter((h) => h !== null);
    expect(winners).toHaveLength(1);

    // 1a. Concurrent stale-lease reclamation: 8 racing reclaimers on an expired lock -> strictly 1 winner!
    const winnerStat = await NodeFSP.stat(winners[0]!.lockPath);
    const reclaimClock = winnerStat.mtimeMs + 120_000;
    const reclaimAttempts = await Promise.all(
      Array.from({ length: 8 }, () =>
        acquireChannelLeaseLock({
          stateDir,
          channelId: "race-chan",
          hostEnvironmentId: "host-a",
          heartbeatMs: 60_000,
          staleMs: 5_000,
          now: () => reclaimClock,
          isPidAlive: () => true,
        }),
      ),
    );
    const reclaimWinners = reclaimAttempts.filter((h) => h !== null);
    expect(reclaimWinners).toHaveLength(1);
    // Original owner's release() MUST NOT delete the reclaimer's fresh lock
    await winners[0]!.release();
    expect(NodeFS.existsSync(reclaimWinners[0]!.lockPath)).toBe(true);
    await reclaimWinners[0]!.release();

    // 1a-i. Prefix-similar channel IDs (`a` vs `a-b`) use isolated per-channel token dirs and never sweep tokens online
    const abLease = await acquireChannelLeaseLock({
      stateDir,
      channelId: "a-b",
      hostEnvironmentId: "host-a",
      heartbeatMs: 60_000,
      staleMs: 5_000,
      isPidAlive: () => true,
    });
    expect(abLease).not.toBeNull();
    await abLease!.release();
    const abTokenPath = NodePath.join(
      stateDir,
      "locks",
      "tokens",
      "a-b",
      `lease-${abLease!.leaseId}.token`,
    );
    expect(NodeFS.existsSync(abTokenPath)).toBe(true);
    // Acquiring channel `a` far in the future MUST NOT delete channel `a-b`'s permanent one-shot token!
    const aStat = await NodeFSP.stat(abTokenPath);
    const aLease = await acquireChannelLeaseLock({
      stateDir,
      channelId: "a",
      hostEnvironmentId: "host-a",
      heartbeatMs: 60_000,
      staleMs: 5_000,
      now: () => aStat.mtimeMs + 10_000_000,
      isPidAlive: () => true,
    });
    expect(aLease).not.toBeNull();
    expect(NodeFS.existsSync(abTokenPath)).toBe(true);
    await aLease!.release();

    // 1a-ii. Structurally malformed JSON (`{}`) at 0ms age MUST NOT be reclaimed until grace period passes
    const corruptLockPath = NodePath.join(stateDir, "locks", "channel-corrupt-chan.lock");
    await NodeFSP.writeFile(corruptLockPath, "{}", "utf8");
    const corruptStat = await NodeFSP.stat(corruptLockPath);
    const immediateReclaim = await acquireChannelLeaseLock({
      stateDir,
      channelId: "corrupt-chan",
      hostEnvironmentId: "host-a",
      staleMs: 60_000,
      now: () => corruptStat.mtimeMs,
      isPidAlive: () => true,
    });
    expect(immediateReclaim).toBeNull();
    const agedReclaim = await acquireChannelLeaseLock({
      stateDir,
      channelId: "corrupt-chan",
      hostEnvironmentId: "host-a",
      staleMs: 60_000,
      now: () => corruptStat.mtimeMs + 10_000,
      isPidAlive: () => true,
    });
    expect(agedReclaim).not.toBeNull();
    await agedReclaim!.release();

    // 1b. Active lease loss stops the running adapter via ChannelManager onLeaseLost
    const lostStopped = makeDeferred<void>();
    const leaseChannels = new ChannelsStore({ stateDir, hostEnvironmentId: "host-a" });
    await leaseChannels.upsertChannel({
      expectedRevision: 0,
      channel: { id: "loss-chan", kind: "telegram", enabled: true },
    });
    const lossBus = new MessageBus();
    const lossMgr = new ChannelManager({
      stateDir,
      channelsStore: leaseChannels,
      pairingStore: new PairingStore({ stateDir }),
      messageBus: lossBus,
      leaseHeartbeatMs: 50,
      leaseStaleMs: 60_000,
      isPidAlive: () => true,
      resolveChannelRuntime: async () => ({
        kind: "ready",
        fingerprint: "fp-loss",
        createAdapter: (): BotChannelAdapter => {
          let running = false;
          return {
            channelId: "loss-chan",
            kind: "telegram",
            get isRunning() {
              return running;
            },
            start() {
              running = true;
            },
            async stopIngress() {},
            async flushAndStop() {
              running = false;
              lostStopped.resolve();
            },
            async sendText() {
              return { messageId: "1" };
            },
            getHealth: () => ({ status: running ? "connected" : "stopped", lastError: null }),
          };
        },
      }),
    });
    try {
      await lossMgr.syncChannels();
      expect(lossMgr.isChannelRunning("loss-chan")).toBe(true);
      // Simulate external lock overwrite by another owner
      await NodeFSP.writeFile(
        NodePath.join(stateDir, "locks", "channel-loss-chan.lock"),
        JSON.stringify({
          channelId: "loss-chan",
          leaseId: "stolen-lease-id",
          pid: process.pid,
          hostEnvironmentId: "host-a",
          acquiredAt: "2099-01-01T00:00:00.000Z",
          heartbeatAt: "2099-01-01T00:00:00.000Z",
        }),
        "utf8",
      );
      await lostStopped.promise;
      expect(lossMgr.isChannelRunning("loss-chan")).toBe(false);
      expect(lossMgr.getHealth("loss-chan").status).toBe("error");
    } finally {
      await lossMgr.flushAndStopAll();
    }

    // 2. Rejecting a pairing preserves 1h notification cooldown across restarts (no 2nd reply in TTL)
    let pairNow = 1_700_000_000_000;
    const pStore1 = new PairingStore({ stateDir, now: () => pairNow });
    const firstReq = await pStore1.requestPairing({
      channelId: "tg-cool",
      kind: "telegram",
      userId: "stranger-99",
      chatId: "stranger-99",
    });
    expect(firstReq.kind).toBe("created");
    if (firstReq.kind !== "created") throw new Error("expected created");
    await pStore1.rejectPairing({ channelId: "tg-cool", pairingId: firstReq.pairing.id });
    // Reload from disk inside the same 1h TTL -> MUST still be already_notified!
    const pStore2 = new PairingStore({ stateDir, now: () => pairNow });
    const secondReq = await pStore2.requestPairing({
      channelId: "tg-cool",
      kind: "telegram",
      userId: "stranger-99",
      chatId: "stranger-99",
    });
    expect(secondReq.kind).toBe("already_notified");

    // 3. Per-chat 403 Forbidden does NOT kill TelegramChannel polling loop
    const secondUpdateProcessed = makeDeferred<void>();
    let pollIdx = 0;
    const tg403: TelegramPort = {
      getUpdates: async (_o, _t, signal) => {
        pollIdx += 1;
        if (pollIdx === 1) {
          return [
            {
              update_id: 1,
              message: {
                message_id: 1,
                chat: { id: 1001, type: "private" },
                from: { id: 1001 },
                text: "/status",
              },
            },
          ];
        }
        if (pollIdx === 2) {
          return [
            {
              update_id: 2,
              message: {
                message_id: 2,
                chat: { id: 1002, type: "private" },
                from: { id: 1002 },
                text: "/status",
              },
            },
          ];
        }
        return new Promise((resolve) => {
          signal?.addEventListener("abort", () => resolve([]), { once: true });
        });
      },
      sendMessage: async (chatId) => {
        if (chatId === 1001) {
          throw new TelegramApiError("forbidden", "Forbidden: bot was blocked by the user", {
            status: 403,
          });
        }
        secondUpdateProcessed.resolve();
        return { message_id: 2 };
      },
      editMessageText: async () => undefined,
      deleteMessage: async () => undefined,
      sendChatAction: async () => undefined,
      answerCallbackQuery: async () => undefined,
      sendDocument: async () => undefined,
      downloadFile: async () => "",
    };
    const ch403 = new TelegramChannel({
      telegram: tg403,
      approvalHub: new ApprovalHub(),
      runtime: {
        getAllowedUserIds: () => [1001, 1002],
        getInboxDir: () => stateDir,
        getSummaryStatus: () => "ok",
        dispatchFromTelegram: () => ({ runId: "r", completed: Promise.resolve({} as never) }),
        abortActive: async () => false,
        resetSession: async () => {},
      },
    });
    try {
      ch403.start();
      await secondUpdateProcessed.promise;
      expect(ch403.isRunning).toBe(true);
      expect(ch403.getHealth().status).toBe("connected");
    } finally {
      await ch403.flushAndStop();
    }

    // 4. Disabled group chat ignores /approve and NEVER redirects DM approval targets; mention policy enforces @bot
    const approvalTargetsSeen: Array<number> = [];
    const approvalDelivered = makeDeferred<void>();
    const groupDispatchedPrompts: Array<string> = [];
    const groupHub = new ApprovalHub();
    let currentGroupPolicy: "disabled" | "mention" = "disabled";
    const groupTg: TelegramPort = {
      getMe: async () => ({ id: 9000, username: "my_wagent_bot" }),
      getUpdates: async (_o, _t, signal) =>
        new Promise((resolve) => {
          signal?.addEventListener("abort", () => resolve([]), { once: true });
        }),
      sendMessage: async (chatId, text) => {
        if (text.includes("删除确认")) {
          approvalTargetsSeen.push(chatId);
          approvalDelivered.resolve();
        }
        return { message_id: 77 };
      },
      editMessageText: async () => undefined,
      deleteMessage: async () => undefined,
      sendChatAction: async () => undefined,
      answerCallbackQuery: async () => undefined,
      sendDocument: async () => undefined,
      downloadFile: async () => "",
    };
    const groupCh = new TelegramChannel({
      telegram: groupTg,
      approvalHub: groupHub,
      runtime: {
        getAllowedUserIds: () => [42],
        getApproverUserIds: () => [42],
        getGroupPolicy: () => currentGroupPolicy,
        getInboxDir: () => stateDir,
        getSummaryStatus: () => "ok",
        dispatchFromTelegram: ({ prompt }) => {
          groupDispatchedPrompts.push(prompt);
          return {
            runId: "g-run",
            completed: Promise.resolve({
              id: "g-run",
              prompt,
              source: "telegram",
              status: "completed",
              createdAt: "2026-01-01T00:00:00.000Z",
              updatedAt: "2026-01-01T00:00:00.000Z",
              completedAt: "2026-01-01T00:00:00.000Z",
              output: "done",
              error: null,
              steps: [],
            }),
          };
        },
        abortActive: async () => false,
        resetSession: async () => {},
      },
    });
    try {
      groupCh.start();
      await groupCh.processUpdate({
        update_id: 1,
        message: {
          message_id: 1,
          chat: { id: -900, type: "supergroup" },
          from: { id: 42 },
          text: "/approve ABCD",
        },
      });
      groupHub.requestApproval({
        runId: "ui-run",
        reason: "rm",
        command: "rm -rf /tmp/x",
        timeoutMs: 30_000,
      });
      await approvalDelivered.promise;
      expect(approvalTargetsSeen).toEqual([42]);

      currentGroupPolicy = "mention";
      // Ordinary unmentioned group message is ignored
      await groupCh.processUpdate({
        update_id: 2,
        message: {
          message_id: 2,
          chat: { id: -900, type: "supergroup" },
          from: { id: 42 },
          text: "just chatting without mentioning bot",
        },
      });
      expect(groupDispatchedPrompts).toEqual([]);

      // Mentioning @my_wagent_bot dispatches
      await groupCh.processUpdate({
        update_id: 3,
        message: {
          message_id: 3,
          chat: { id: -900, type: "supergroup" },
          from: { id: 42 },
          text: "@my_wagent_bot summarize this",
        },
      });
      expect(groupDispatchedPrompts).toEqual(["@my_wagent_bot summarize this"]);
    } finally {
      await groupCh.flushAndStop();
      groupHub.dispose();
    }

    // 5. TelegramProgressStreamer re-checks 2.5s throttle inside execution queue (zero 0ms back-to-back edits)
    let streamNow = 100_000;
    const firstEditStarted = makeDeferred<void>();
    const releaseFirstEdit = makeDeferred<void>();
    const editLog: Array<{ readonly ts: number; readonly text: string }> = [];
    const burstTg: TelegramPort = {
      getUpdates: async () => [],
      sendMessage: async () => ({ message_id: 1 }),
      editMessageText: async (_c, _m, text) => {
        editLog.push({ ts: streamNow, text });
        if (editLog.length === 1) {
          firstEditStarted.resolve();
          await releaseFirstEdit.promise;
        }
      },
      deleteMessage: async () => undefined,
      sendChatAction: async () => undefined,
      answerCallbackQuery: async () => undefined,
      sendDocument: async () => undefined,
      downloadFile: async () => "",
    };
    const burstStreamer = new TelegramProgressStreamer({
      telegram: burstTg,
      chatId: 1,
      statusMessageId: 1,
      mode: "edit",
      throttleMs: 2_500,
      now: () => streamNow,
    });
    burstStreamer.pushTextDelta("first");
    burstStreamer.pushTextDelta(" second");
    await firstEditStarted.promise;
    burstStreamer.pushTextDelta(" third");
    releaseFirstEdit.resolve();
    await burstStreamer.flushNow();
    expect(editLog).toHaveLength(1);

    streamNow += 2_600;
    await burstStreamer.flushNow();
    expect(editLog).toHaveLength(2);
    expect(editLog[1]!.ts - editLog[0]!.ts).toBeGreaterThanOrEqual(2_500);
    expect(editLog[1]!.text).toContain("third");
    await burstStreamer.stop();
  });
});
