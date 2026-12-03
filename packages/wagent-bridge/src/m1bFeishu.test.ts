// @effect-diagnostics nodeBuiltinImport:off -- Pure Node test suite verifying Feishu Spike items 1-8, CardKit streaming, approvals, dedup, resource download, and async /save receipts.
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodeModule from "node:module";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { AxiosError, AxiosHeaders } from "axios";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { ApprovalHub } from "./approvalHub.ts";
import { ChannelManager } from "./channelManager.ts";
import { ChannelsStore } from "./channelsStore.ts";
import {
  FEISHU_CARDKIT_REPROBE_INTERVAL_MS,
  FEISHU_STREAMING_RENEW_INTERVAL_MS,
  FeishuCardKitCapabilityState,
  FeishuCardStreamer,
} from "./feishuCardStreamer.ts";
import { FEISHU_EVENT_DEDUP_TTL_MS, FeishuChannel } from "./feishuChannel.ts";
import {
  FeishuApiError,
  FeishuClient,
  createFeishuHttpInstance,
  redactFeishuSecrets,
  validateFeishuAppId,
  type FeishuBotInfo,
  type FeishuPort,
  type FeishuWsHandlers,
  type FeishuWsSubscription,
} from "./feishuClient.ts";
import { MessageBus, type InboundMessage } from "./messageBus.ts";
import { PairingStore } from "./pairingStore.ts";
import type { WagentRunRecord } from "./types.ts";

const tempDirs: Array<string> = [];

function makeTempDir(prefix: string): string {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeDeferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeRunRecord(overrides?: Partial<WagentRunRecord>): WagentRunRecord {
  const iso = "2026-12-03T00:00:00.000Z";
  return {
    id: "run-feishu-1",
    prompt: "hello",
    source: "feishu",
    status: "completed",
    createdAt: iso,
    updatedAt: iso,
    completedAt: iso,
    output: "final answer",
    error: null,
    steps: [],
    ...overrides,
  };
}

class MockFeishuPort implements FeishuPort {
  botInfo: FeishuBotInfo = { openId: "ou_bot_self", appName: "WagentTestBot" };
  cardCreateCount = 0;
  cardCounter = 0;
  msgCounter = 0;
  createdCards: Array<{ readonly cardId: string; readonly cardJson: Record<string, unknown> }> = [];
  contentCalls: Array<{
    readonly cardId: string;
    readonly elementId: string;
    readonly content: string;
    readonly sequence: number;
    readonly uuid: string;
  }> = [];
  settingsCalls: Array<{
    readonly cardId: string;
    readonly settings: Record<string, unknown>;
    readonly sequence: number;
    readonly uuid: string;
  }> = [];
  sentMessages: Array<{
    readonly messageId: string;
    readonly chatId: string;
    readonly receiveIdType: "chat_id" | "open_id";
    readonly receiveId: string;
    readonly msgType: string;
    readonly content: string;
  }> = [];
  repliedMessages: Array<{
    readonly messageId: string;
    readonly replyTo: string;
    readonly msgType: string;
    readonly content: string;
  }> = [];
  patchedMessages: Array<{ readonly messageId: string; readonly content: string }> = [];
  uploadedFiles: Array<{ readonly fileName: string; readonly bytes: Uint8Array }> = [];
  wsHandlers: FeishuWsHandlers | null = null;
  wsClosedCount = 0;

  onCreateCard?: (
    cardJson: Record<string, unknown>,
  ) => Promise<{ readonly cardId: string }> | { readonly cardId: string };
  onStreamContent?: (input: {
    readonly cardId: string;
    readonly elementId: string;
    readonly content: string;
    readonly sequence: number;
    readonly uuid: string;
  }) => Promise<void> | void;
  onUpdateSettings?: (input: {
    readonly cardId: string;
    readonly settings: Record<string, unknown>;
    readonly sequence: number;
    readonly uuid: string;
  }) => Promise<void> | void;
  onSendMessage?:
    | ((input: {
        readonly receiveIdType: "chat_id" | "open_id";
        readonly receiveId: string;
        readonly msgType: "text" | "interactive" | "image" | "file";
        readonly content: string;
      }) => Promise<{ readonly messageId: string; readonly chatId?: string }>)
    | undefined;
  onDownloadResource?: (input: {
    readonly messageId: string;
    readonly fileKey: string;
    readonly type: "file" | "image";
    readonly maxBytes?: number;
  }) => Promise<{ readonly bytes: Uint8Array; readonly fileName?: string }>;

  async testConnection(): Promise<FeishuBotInfo> {
    return this.botInfo;
  }

  async createCard(cardJson: Record<string, unknown>): Promise<{ readonly cardId: string }> {
    this.cardCreateCount += 1;
    if (this.onCreateCard) {
      const res = await this.onCreateCard(cardJson);
      this.createdCards.push({ cardId: res.cardId, cardJson });
      return res;
    }
    this.cardCounter += 1;
    const cardId = `card_${this.cardCounter}`;
    this.createdCards.push({ cardId, cardJson });
    return { cardId };
  }

  async streamCardElementContent(input: {
    readonly cardId: string;
    readonly elementId: string;
    readonly content: string;
    readonly sequence: number;
    readonly uuid: string;
  }): Promise<void> {
    this.contentCalls.push(input);
    if (this.onStreamContent) {
      await this.onStreamContent(input);
    }
  }

  async updateCardSettings(input: {
    readonly cardId: string;
    readonly settings: Record<string, unknown>;
    readonly sequence: number;
    readonly uuid: string;
  }): Promise<void> {
    this.settingsCalls.push(input);
    if (this.onUpdateSettings) {
      await this.onUpdateSettings(input);
    }
  }

  async sendMessage(input: {
    readonly receiveIdType: "chat_id" | "open_id";
    readonly receiveId: string;
    readonly msgType: "text" | "interactive" | "image" | "file";
    readonly content: string;
  }): Promise<{ readonly messageId: string; readonly chatId?: string }> {
    if (this.onSendMessage) {
      const res = await this.onSendMessage(input);
      this.sentMessages.push({
        messageId: res.messageId,
        chatId: res.chatId ?? (input.receiveIdType === "chat_id" ? input.receiveId : ""),
        ...input,
      });
      return res;
    }
    this.msgCounter += 1;
    const messageId = `om_sent_${this.msgCounter}`;
    const chatId = input.receiveIdType === "chat_id" ? input.receiveId : `oc_dm_${input.receiveId}`;
    this.sentMessages.push({ messageId, chatId, ...input });
    return { messageId, chatId };
  }

  async replyMessage(input: {
    readonly messageId: string;
    readonly msgType: "text" | "interactive";
    readonly content: string;
  }): Promise<{ readonly messageId: string; readonly chatId?: string }> {
    this.msgCounter += 1;
    const messageId = `om_reply_${this.msgCounter}`;
    this.repliedMessages.push({
      messageId,
      replyTo: input.messageId,
      msgType: input.msgType,
      content: input.content,
    });
    return { messageId };
  }

  async patchMessage(input: {
    readonly messageId: string;
    readonly content: string;
  }): Promise<void> {
    this.patchedMessages.push(input);
  }

  async uploadImage(bytes: Uint8Array, fileName: string): Promise<{ readonly imageKey: string }> {
    this.uploadedFiles.push({ fileName, bytes });
    return { imageKey: `img_${this.uploadedFiles.length}` };
  }

  async uploadFile(bytes: Uint8Array, fileName: string): Promise<{ readonly fileKey: string }> {
    this.uploadedFiles.push({ fileName, bytes });
    return { fileKey: `file_${this.uploadedFiles.length}` };
  }

  async downloadMessageResource(input: {
    readonly messageId: string;
    readonly fileKey: string;
    readonly type: "file" | "image";
    readonly maxBytes?: number;
  }): Promise<{ readonly bytes: Uint8Array; readonly fileName?: string }> {
    if (this.onDownloadResource) {
      return this.onDownloadResource(input);
    }
    return {
      bytes: new TextEncoder().encode("downloaded-body"),
      fileName: input.type === "image" ? "shot.png" : "report.pdf",
    };
  }

  async startWebSocket(handlers: FeishuWsHandlers): Promise<FeishuWsSubscription> {
    this.wsHandlers = handlers;
    handlers.onReady?.();
    return {
      close: () => {
        this.wsClosedCount += 1;
      },
    };
  }
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    NodeFS.rmSync(dir, { recursive: true, force: true });
  }
});

describe("M1b Feishu Spike & Channel", () => {
  it("Spike #1 & #2: WSClient.close() stops reconnects across hot-reload (active=1) and proxy:false ignores poisoned HTTPS_PROXY", async () => {
    const prevHttpProxy = process.env.HTTP_PROXY;
    const prevHttpsProxy = process.env.HTTPS_PROXY;
    const prevAllProxy = process.env.ALL_PROXY;
    process.env.HTTP_PROXY = "http://127.0.0.1:1";
    process.env.HTTPS_PROXY = "http://127.0.0.1:1";
    process.env.ALL_PROXY = "http://127.0.0.1:1";

    const req = NodeModule.createRequire(import.meta.url);
    const sdkPkgPath = req.resolve("@larksuiteoapi/node-sdk/package.json");
    const sdkReq = NodeModule.createRequire(sdkPkgPath);
    const { WebSocketServer } = sdkReq("ws") as {
      readonly WebSocketServer: new (opts: {
        readonly server: NodeHttp.Server;
        readonly path: string;
      }) => {
        on(event: "connection", cb: (ws: { on(ev: "close", cb: () => void): void }) => void): void;
        close(): void;
      };
    };

    let activeWs = 0;
    let totalWs = 0;
    let onZeroActive: (() => void) | null = null;
    const server = NodeHttp.createServer((reqHttp, res) => {
      const addr = server.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      if (reqHttp.url === "/callback/ws/endpoint") {
        reqHttp.resume();
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            code: 0,
            msg: "ok",
            data: {
              URL: `ws://127.0.0.1:${port}/ws?device_id=dev_1&service_id=1`,
              ClientConfig: {
                ReconnectCount: 5,
                ReconnectInterval: 1,
                ReconnectNonce: 0,
                PingInterval: 30,
              },
            },
          }),
        );
        return;
      }
      if (reqHttp.url === "/probe") {
        res.writeHead(200, { "content-type": "application/json", "x-feishu-test": "yes" });
        res.end(JSON.stringify({ code: 0, msg: "ok", data: { direct: true } }));
        return;
      }
      res.writeHead(404);
      res.end();
    });

    const wss = new WebSocketServer({ server, path: "/ws" });
    wss.on("connection", (ws) => {
      activeWs += 1;
      totalWs += 1;
      ws.on("close", () => {
        activeWs -= 1;
        if (activeWs === 0) {
          onZeroActive?.();
          onZeroActive = null;
        }
      });
    });

    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", resolve);
    });
    const addr = server.address();
    const port = typeof addr === "object" && addr ? addr.port : 0;

    try {
      // Spike #2: proxy:false bypasses poisoned env proxy AND preserves $return_headers interceptor.
      const httpInstance = createFeishuHttpInstance({ timeoutMs: 5_000 });
      const unwrapped = (await httpInstance.request({
        method: "GET",
        url: `http://127.0.0.1:${port}/probe`,
      })) as { readonly code: number; readonly data: { readonly direct: boolean } };
      expect(unwrapped.code).toBe(0);
      expect(unwrapped.data.direct).toBe(true);

      const withHeaders = (await httpInstance.request({
        method: "GET",
        url: `http://127.0.0.1:${port}/probe`,
        ...({ $return_headers: true } as Record<string, unknown>),
      })) as { readonly data: { readonly code: number }; readonly headers: Record<string, string> };
      expect(withHeaders.data.code).toBe(0);
      expect(withHeaders.headers["x-feishu-test"]).toBe("yes");

      // Spike #1: WSClient.close({ force: true }) cleanly closes and hot-reload keeps active connections = 1.
      const client = new FeishuClient({
        appId: "cli_0123456789abcdef",
        appSecret: "super-secret-value-123456",
        domainOverride: `http://127.0.0.1:${port}`,
      });
      const ready1 = makeDeferred<void>();
      const sub1 = await client.startWebSocket({
        onMessage: () => undefined,
        onCardAction: () => undefined,
        onReady: () => ready1.resolve(),
      });
      await ready1.promise;
      expect(activeWs).toBe(1);

      const closed1 = makeDeferred<void>();
      onZeroActive = () => closed1.resolve();
      sub1.close();
      await closed1.promise;
      expect(activeWs).toBe(0);

      const ready2 = makeDeferred<void>();
      const sub2 = await client.startWebSocket({
        onMessage: () => undefined,
        onCardAction: () => undefined,
        onReady: () => ready2.resolve(),
      });
      await ready2.promise;
      expect(activeWs).toBe(1);
      expect(totalWs).toBe(2);

      const closed2 = makeDeferred<void>();
      onZeroActive = () => closed2.resolve();
      sub2.close();
      await closed2.promise;
      expect(activeWs).toBe(0);

      expect(() => validateFeishuAppId("invalid_app_id")).toThrow(/Invalid Feishu App ID/i);
      expect(
        redactFeishuSecrets("err app_secret=mysecret123 Bearer t-abcdefghijklmnop1234", [
          "mysecret123",
        ]),
      ).not.toContain("mysecret123");
    } finally {
      wss.close();
      server.close();
      if (prevHttpProxy === undefined) delete process.env.HTTP_PROXY;
      else process.env.HTTP_PROXY = prevHttpProxy;
      if (prevHttpsProxy === undefined) delete process.env.HTTPS_PROXY;
      else process.env.HTTPS_PROXY = prevHttpsProxy;
      if (prevAllProxy === undefined) delete process.env.ALL_PROXY;
      else process.env.ALL_PROXY = prevAllProxy;
    }
  });

  it("Spike #5 & #6: enforces per-card serial sequence queue across content/settings, idempotent uuid retry, 10m renewal, and expired-stream continuation card", async () => {
    const feishu = new MockFeishuPort();
    const capability = new FeishuCardKitCapabilityState();
    let nowMs = 1_000_000;
    let inFlight = 0;
    let maxInFlight = 0;
    let firstContentAttempt = 0;
    const firstContentGate = makeDeferred<void>();

    feishu.onStreamContent = async (input) => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      try {
        if (input.cardId === "card_1" && input.sequence === 1) {
          firstContentAttempt += 1;
          if (firstContentAttempt === 1) {
            await firstContentGate.promise;
            throw new FeishuApiError("rate_limited", "rate limited", { apiCode: 99991400 });
          }
        }
        if (input.cardId === "card_1" && input.content.includes("trigger-expired")) {
          throw new FeishuApiError("cardkit_expired", "streaming closed", { apiCode: 300317001 });
        }
      } finally {
        inFlight -= 1;
      }
    };
    feishu.onUpdateSettings = async () => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      inFlight -= 1;
    };

    const streamer = new FeishuCardStreamer({
      feishu,
      chatId: "oc_chat_1",
      streamMode: "edit",
      capabilityState: capability,
      cardKitThrottleMs: 0,
      retryBackoffMs: 0,
      maxStepRetries: 2,
      renewIntervalMs: FEISHU_STREAMING_RENEW_INTERVAL_MS,
      now: () => nowMs,
    });

    // Step 0: initial card creation with update_multi: true + config.summary + streaming_mode: true
    streamer.onText("initial chunk");
    await streamer.flush();
    expect(feishu.createdCards).toHaveLength(1);
    const createdConfig = feishu.createdCards[0]!.cardJson["config"] as Record<string, unknown>;
    expect(createdConfig["update_multi"]).toBe(true);
    expect(createdConfig["streaming_mode"]).toBe(true);
    expect((createdConfig["summary"] as Record<string, unknown>)["content"]).toBeTruthy();

    // Step 1: content update hits rate_limited on attempt 1 -> retries with IDENTICAL (sequence=1, uuid)
    streamer.onText("chunk 2");
    firstContentGate.resolve();
    await streamer.flush();

    // Advance clock past 9m renewal window -> triggers card.settings(streaming_mode: true) at sequence=2
    nowMs += FEISHU_STREAMING_RENEW_INTERVAL_MS + 1_000;
    streamer.onText("chunk 3 after 9m");
    await streamer.flush();

    // Finalize closes streaming_mode: false on the exact same serial sequence queue
    await streamer.finalize("final output", { status: "completed" });

    expect(maxInFlight).toBe(1);
    const seq1Attempts = feishu.contentCalls.filter(
      (call) => call.cardId === "card_1" && call.sequence === 1,
    );
    expect(seq1Attempts).toHaveLength(2);
    expect(seq1Attempts[0]!.uuid).toBe(seq1Attempts[1]!.uuid);

    // Verify shared monotonically increasing sequences across content + settings (renew + final close)
    const allCard1Seqs = [
      ...feishu.contentCalls
        .filter((c) => c.cardId === "card_1")
        .map((c) => ({ seq: c.sequence, kind: "content" })),
      ...feishu.settingsCalls
        .filter((s) => s.cardId === "card_1")
        .map((s) => ({ seq: s.sequence, kind: "settings" })),
    ];
    const uniqueSeqs = [...new Set(allCard1Seqs.map((x) => x.seq))].toSorted((a, b) => a - b);
    expect(uniqueSeqs[0]).toBe(1);
    for (let i = 1; i < uniqueSeqs.length; i += 1) {
      expect(uniqueSeqs[i]).toBe(uniqueSeqs[i - 1]! + 1);
    }
    // Renewal step set streaming_mode: true; final step set streaming_mode: false
    const settingsConfigs = feishu.settingsCalls.map(
      (s) => (s.settings["config"] as Record<string, unknown>)["streaming_mode"],
    );
    expect(settingsConfigs[0]).toBe(true);
    expect(settingsConfigs[settingsConfigs.length - 1]).toBe(false);

    // Expired streaming session rotates cleanly to continuation card_2
    const streamer2 = new FeishuCardStreamer({
      feishu,
      chatId: "oc_chat_1",
      streamMode: "edit",
      capabilityState: capability,
      cardKitThrottleMs: 0,
      retryBackoffMs: 0,
      now: () => nowMs,
    });
    streamer2.onText("hello");
    await streamer2.flush();
    // Simulate cardkit_expired on card_2
    feishu.onStreamContent = async (input) => {
      if (input.cardId === "card_2") {
        throw new FeishuApiError("cardkit_expired", "streaming expired", { apiCode: 300317001 });
      }
    };
    streamer2.onText("after expiry");
    await streamer2.flush();
    const fin2 = await streamer2.finalize("continued answer", { status: "completed" });
    expect(fin2.delivered).toBe(true);
    expect(feishu.createdCards.length).toBeGreaterThanOrEqual(3);
  });

  it("Spike #8: degrades to im.v1.message.patch on missing CardKit permission (with update_multi + summary) and auto re-probes on config save and after 6h", async () => {
    const feishu = new MockFeishuPort();
    const capability = new FeishuCardKitCapabilityState({
      reProbeIntervalMs: FEISHU_CARDKIT_REPROBE_INTERVAL_MS,
    });
    let nowMs = 5_000_000;
    let denyCardKit = true;

    feishu.onCreateCard = async () => {
      if (denyCardKit) {
        throw new FeishuApiError("permission_denied", "missing scope cardkit:card:write", {
          apiCode: 99991672,
        });
      }
      feishu.cardCounter += 1;
      return { cardId: `card_ok_${feishu.cardCounter}` };
    };

    // Run 1: permission error triggers fallback to im.v1.message.create + patch with update_multi + config.summary
    const s1 = new FeishuCardStreamer({
      feishu,
      chatId: "oc_1",
      streamMode: "edit",
      capabilityState: capability,
      cardKitThrottleMs: 0,
      fallbackThrottleMs: 0,
      now: () => nowMs,
    });
    s1.onText("working...");
    await s1.flush();
    const res1 = await s1.finalize("done via fallback", { status: "completed" });
    expect(res1.delivered).toBe(true);
    expect(s1.currentMode).toBe("fallback");
    expect(feishu.cardCreateCount).toBe(1);
    expect(feishu.sentMessages.length).toBe(1);
    const fallbackCard = JSON.parse(feishu.sentMessages[0]!.content) as Record<string, unknown>;
    expect((fallbackCard["config"] as Record<string, unknown>)["update_multi"]).toBe(true);
    expect(
      ((fallbackCard["config"] as Record<string, unknown>)["summary"] as Record<string, unknown>)[
        "content"
      ],
    ).toBeTruthy();
    expect(feishu.patchedMessages.length).toBeGreaterThanOrEqual(1);

    // Run 2 within 6 hours: skips createCard probe completely
    nowMs += 60_000;
    const s2 = new FeishuCardStreamer({
      feishu,
      chatId: "oc_1",
      streamMode: "edit",
      capabilityState: capability,
      cardKitThrottleMs: 0,
      fallbackThrottleMs: 0,
      now: () => nowMs,
    });
    s2.onText("still fallback working");
    await s2.flush();
    await s2.finalize("still fallback", { status: "completed" });
    expect(feishu.cardCreateCount).toBe(1);

    // Saving settings resets capability probe -> immediately re-probes CardKit and recovers!
    denyCardKit = false;
    capability.resetForConfigSave();
    const s3 = new FeishuCardStreamer({
      feishu,
      chatId: "oc_1",
      streamMode: "edit",
      capabilityState: capability,
      cardKitThrottleMs: 0,
      now: () => nowMs,
    });
    s3.onText("back on cardkit");
    await s3.flush();
    await s3.finalize("cardkit restored", { status: "completed" });
    expect(feishu.cardCreateCount).toBe(2);
    expect(s3.currentMode).toBe("cardkit");

    // Degrade again, then advance clock by 6 hours -> automatic re-probe restores CardKit!
    denyCardKit = true;
    const s4 = new FeishuCardStreamer({
      feishu,
      chatId: "oc_1",
      streamMode: "edit",
      capabilityState: capability,
      cardKitThrottleMs: 0,
      fallbackThrottleMs: 0,
      now: () => nowMs,
    });
    s4.onText("degrade again");
    await s4.flush();
    await s4.finalize("fallback again", { status: "completed" });
    expect(feishu.cardCreateCount).toBe(3);

    denyCardKit = false;
    nowMs += FEISHU_CARDKIT_REPROBE_INTERVAL_MS;
    const s5 = new FeishuCardStreamer({
      feishu,
      chatId: "oc_1",
      streamMode: "edit",
      capabilityState: capability,
      cardKitThrottleMs: 0,
      now: () => nowMs,
    });
    s5.onText("6h auto reprobe");
    await s5.flush();
    await s5.finalize("cardkit auto-restored", { status: "completed" });
    expect(feishu.cardCreateCount).toBe(4);
    expect(s5.currentMode).toBe("cardkit");
  });

  it("Spike #3 & #7: sends approval card separately from streaming card, handles card.action.trigger synchronously with binding checks, supports /deny <code4>, and cleans up late-sent resolved cards", async () => {
    const dir = makeTempDir("wagent-m1b-approval-");
    const feishu = new MockFeishuPort();
    const approvalHub = new ApprovalHub();
    let nowMs = 2_000_000;
    const runCompleted = makeDeferred<WagentRunRecord>();

    const channel = new FeishuChannel({
      channelId: "feishu-1",
      feishu,
      approvalHub,
      cardKitThrottleMs: 0,
      now: () => nowMs,
      runtime: {
        getAllowedUserIds: () => ["ou_owner", "ou_paired"],
        getApproverUserIds: () => ["ou_owner"],
        getDmPolicy: () => "pairing",
        getGroupPolicy: () => "disabled",
        getStreamMode: () => "edit",
        getInboxDir: () => NodePath.join(dir, "inbox"),
        getSummaryStatus: () => "status ok",
        dispatchFromFeishu: ({ onProgress }) => {
          onProgress?.onText?.("streaming progress...");
          return { runId: "run-apr-1", completed: runCompleted.promise };
        },
        abortActive: async () => true,
        resetSession: async () => undefined,
      },
    });
    await channel.start();

    // Owner triggers a run -> streaming progress card is created via replyMessage
    await channel.processMessageEvent({
      event_id: "evt_run_1",
      sender: { sender_type: "user", sender_id: { open_id: "ou_owner" } },
      message: {
        message_id: "om_user_1",
        chat_id: "oc_owner_dm",
        chat_type: "p2p",
        message_type: "text",
        content: JSON.stringify({ text: "clean tmp" }),
      },
    });

    // Request deletion approval while run is streaming
    const { approval, decision } = approvalHub.requestApproval({
      runId: "run-apr-1",
      reason: "rm -rf detected",
      command: "rm -rf /tmp/demo",
      timeoutMs: 60_000,
    });
    await Promise.resolve();
    await Promise.resolve();

    // Approval card MUST be sent as a separate interactive message, NOT the streaming card!
    const approvalSent = feishu.sentMessages.find((m) => m.msgType === "interactive");
    expect(approvalSent).toBeDefined();
    expect(approvalSent!.messageId).not.toBe(feishu.repliedMessages[0]?.messageId);
    const approvalCardPayload = JSON.parse(approvalSent!.content) as Record<string, unknown>;
    expect(approvalCardPayload["schema"]).toBe("2.0");
    expect((approvalCardPayload["config"] as Record<string, unknown>)["update_multi"]).toBe(true);

    // Non-approver click is rejected
    const nonApproverResp = channel.handleCardAction({
      event_id: "evt_act_unauth",
      operator: { open_id: "ou_paired" },
      action: {
        value: {
          kind: "wagent_approval",
          approvalId: approval.id,
          channelId: "feishu-1",
          decision: "approve",
        },
      },
      context: { open_message_id: approvalSent!.messageId, open_chat_id: "oc_owner_dm" },
    });
    expect(nonApproverResp.toast?.type).toBe("error");
    expect(approvalHub.getPending(approval.id)).not.toBeNull();

    // Wrong message binding is rejected
    const wrongMsgResp = channel.handleCardAction({
      event_id: "evt_act_wrong_msg",
      operator: { open_id: "ou_owner" },
      action: {
        value: {
          kind: "wagent_approval",
          approvalId: approval.id,
          channelId: "feishu-1",
          decision: "approve",
        },
      },
      context: { open_message_id: "om_spoofed", open_chat_id: "oc_owner_dm" },
    });
    expect(wrongMsgResp.toast?.type).toBe("warning");
    expect(approvalHub.getPending(approval.id)).not.toBeNull();

    // Valid approver + exact binding resolves synchronously with { toast, card: { type: "raw", data } }
    const okResp = channel.handleCardAction({
      event_id: "evt_act_ok",
      operator: { open_id: "ou_owner" },
      action: {
        value: {
          kind: "wagent_approval",
          approvalId: approval.id,
          channelId: "feishu-1",
          decision: "approve",
        },
      },
      context: { open_message_id: approvalSent!.messageId, open_chat_id: "oc_owner_dm" },
    });
    expect(okResp.toast?.type).toBe("success");
    expect(okResp.card?.type).toBe("raw");
    expect(okResp.card?.data["schema"]).toBe("2.0");
    expect(await decision).toBe(true);
    // Inline-resolved message should NOT be redundantly patched
    expect(feishu.patchedMessages.some((p) => p.messageId === approvalSent!.messageId)).toBe(false);

    // Duplicate card.action.trigger with same event_id returns cached response idempotently
    const dupResp = channel.handleCardAction({
      event_id: "evt_act_ok",
      operator: { open_id: "ou_owner" },
      action: {
        value: {
          kind: "wagent_approval",
          approvalId: approval.id,
          channelId: "feishu-1",
          decision: "approve",
        },
      },
      context: { open_message_id: approvalSent!.messageId, open_chat_id: "oc_owner_dm" },
    });
    expect(dupResp.toast?.type).toBe("success");

    // Second approval resolved via `/deny <code4>` text fallback
    const apr2 = approvalHub.requestApproval({
      runId: "run-apr-1",
      reason: "delete file",
      command: "rm notes.txt",
      timeoutMs: 60_000,
    });
    await Promise.resolve();
    await Promise.resolve();
    const apr2Sent = feishu.sentMessages[feishu.sentMessages.length - 1]!;
    const shortCodeMatch = /`([A-Z2-9]{4})`/.exec(apr2Sent.content);
    expect(shortCodeMatch?.[1]).toBeTruthy();

    await channel.processMessageEvent({
      event_id: "evt_deny_cmd",
      sender: { sender_type: "user", sender_id: { open_id: "ou_owner" } },
      message: {
        message_id: "om_deny_1",
        chat_id: "oc_owner_dm",
        chat_type: "p2p",
        message_type: "text",
        content: JSON.stringify({ text: `/deny ${shortCodeMatch![1]}` }),
      },
    });
    expect(await apr2.decision).toBe(false);
    expect(feishu.patchedMessages.some((p) => p.messageId === apr2Sent.messageId)).toBe(true);

    // Race check: approval resolved while sendMessage is still in flight -> late-sent card is immediately patched
    const lateSendGate = makeDeferred<{ readonly messageId: string; readonly chatId: string }>();
    feishu.onSendMessage = () => lateSendGate.promise;
    const apr3 = approvalHub.requestApproval({
      runId: "run-apr-1",
      reason: "late race",
      command: "rm race.tmp",
      timeoutMs: 60_000,
    });
    approvalHub.tryDecide(apr3.approval.id, false, "ui");
    lateSendGate.resolve({ messageId: "om_late_card", chatId: "oc_owner_dm" });
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(feishu.patchedMessages.some((p) => p.messageId === "om_late_card")).toBe(true);

    feishu.onSendMessage = undefined;
    runCompleted.resolve(makeRunRecord({ id: "run-apr-1", output: "all done" }));
    await channel.flushAndStop({ graceMs: 1_000 });
    approvalHub.dispose();
  });

  it("enforces 10m event_id dedup, DM pairing, groupPolicy mention, im.messageResource.get downloads, and async /save receipt", async () => {
    const dir = makeTempDir("wagent-m1b-features-");
    const feishu = new MockFeishuPort();
    const approvalHub = new ApprovalHub();
    const pairingStore = new PairingStore({ stateDir: dir, ttlMs: 3_600_000 });
    const messageBus = new MessageBus();
    const inboundEvents: Array<InboundMessage> = [];
    messageBus.subscribeInbound(async (msg) => {
      inboundEvents.push(msg);
    });

    let nowMs = 10_000_000;
    const dispatchedPrompts: Array<string> = [];
    const saveGate = makeDeferred<{
      readonly title: string;
      readonly savedRelativePaths: ReadonlyArray<string>;
      readonly warnings: ReadonlyArray<string>;
    }>();
    let saveInvokedUrl = "";

    const channel = new FeishuChannel({
      channelId: "feishu-2",
      feishu,
      approvalHub,
      pairingStore,
      messageBus,
      botOpenId: "ou_bot_self",
      eventDedupTtlMs: FEISHU_EVENT_DEDUP_TTL_MS,
      cardKitThrottleMs: 0,
      now: () => nowMs,
      runtime: {
        getAllowedUserIds: () => ["ou_owner"],
        getApproverUserIds: () => ["ou_owner"],
        getDmPolicy: () => "pairing",
        getGroupPolicy: () => "mention",
        getStreamMode: () => "off",
        getInboxDir: () => NodePath.join(dir, "inbox"),
        getSummaryStatus: () => "model: deepseek",
        dispatchFromFeishu: ({ prompt }) => {
          dispatchedPrompts.push(prompt);
          return {
            runId: `run-${dispatchedPrompts.length}`,
            completed: Promise.resolve(makeRunRecord({ output: `echo: ${prompt}` })),
          };
        },
        saveUrl: async ({ url }) => {
          saveInvokedUrl = url;
          return saveGate.promise;
        },
        abortActive: async () => false,
        resetSession: async () => undefined,
      },
    });
    await channel.start();

    // 1. 10-minute event_id dedup
    const dupEvent = {
      header: { event_id: "evt_dedup_1" },
      sender: { sender_type: "user", sender_id: { open_id: "ou_owner" } },
      message: {
        message_id: "om_d1",
        chat_id: "oc_dm",
        chat_type: "p2p",
        message_type: "text",
        content: JSON.stringify({ text: "hello once" }),
      },
    };
    await channel.processMessageEvent(dupEvent);
    await channel.processMessageEvent(dupEvent);
    expect(dispatchedPrompts).toEqual(["hello once"]);

    // After 10-minute TTL expires, event_id is no longer suppressed
    nowMs += FEISHU_EVENT_DEDUP_TTL_MS + 1;
    await channel.processMessageEvent(dupEvent);
    expect(dispatchedPrompts).toEqual(["hello once", "hello once"]);

    // 2. OpenClaw DM pairing (stranger in DM gets 8-char code once; group stranger never gets pairing)
    await channel.processMessageEvent({
      event_id: "evt_stranger_group",
      sender: { sender_type: "user", sender_id: { open_id: "ou_stranger_grp" } },
      message: {
        message_id: "om_sg1",
        chat_id: "oc_group_1",
        chat_type: "group",
        message_type: "text",
        content: JSON.stringify({ text: "@_user_1 hi" }),
        mentions: [{ key: "@_user_1", id: { open_id: "ou_bot_self" } }],
      },
    });
    expect(pairingStore.listPending("feishu-2")).toHaveLength(0);

    const repliesBeforePairing = feishu.repliedMessages.length;
    await channel.processMessageEvent({
      event_id: "evt_stranger_dm_1",
      sender: { sender_type: "user", sender_id: { open_id: "ou_stranger_1" } },
      message: {
        message_id: "om_sdm1",
        chat_id: "oc_stranger_dm",
        chat_type: "p2p",
        message_type: "text",
        content: JSON.stringify({ text: "hello" }),
      },
    });
    expect(pairingStore.listPending("feishu-2")).toHaveLength(1);
    expect(feishu.repliedMessages.length).toBe(repliesBeforePairing + 1);

    // Second DM from same stranger within TTL is silently ignored
    await channel.processMessageEvent({
      event_id: "evt_stranger_dm_2",
      sender: { sender_type: "user", sender_id: { open_id: "ou_stranger_1" } },
      message: {
        message_id: "om_sdm2",
        chat_id: "oc_stranger_dm",
        chat_type: "p2p",
        message_type: "text",
        content: JSON.stringify({ text: "hello again" }),
      },
    });
    expect(feishu.repliedMessages.length).toBe(repliesBeforePairing + 1);

    // 3. groupPolicy: "mention" ignores unmentioned group messages and strips mention placeholder when mentioned
    await channel.processMessageEvent({
      event_id: "evt_grp_unmentioned",
      sender: { sender_type: "user", sender_id: { open_id: "ou_owner" } },
      message: {
        message_id: "om_g1",
        chat_id: "oc_group_1",
        chat_type: "group",
        message_type: "text",
        content: JSON.stringify({ text: "ignore me" }),
      },
    });
    expect(dispatchedPrompts).toHaveLength(2);

    await channel.processMessageEvent({
      event_id: "evt_grp_mentioned",
      sender: { sender_type: "user", sender_id: { open_id: "ou_owner" } },
      message: {
        message_id: "om_g2",
        chat_id: "oc_group_1",
        chat_type: "group",
        message_type: "text",
        content: JSON.stringify({ text: "@_user_1 summarize this" }),
        mentions: [{ key: "@_user_1", id: { open_id: "ou_bot_self" } }],
      },
    });
    expect(dispatchedPrompts[2]).toBe("summarize this");

    // 4. Inbound file download via im.messageResource.get into inboxDir
    await channel.processMessageEvent({
      event_id: "evt_file_1",
      sender: { sender_type: "user", sender_id: { open_id: "ou_owner" } },
      message: {
        message_id: "om_f1",
        chat_id: "oc_dm",
        chat_type: "p2p",
        message_type: "file",
        content: JSON.stringify({ file_key: "file_v2_abc", file_name: "../../evil.pdf" }),
      },
    });
    const filePrompt = dispatchedPrompts[3]!;
    expect(filePrompt).toContain("[用户发送的文件:");
    const pathMatch = /\[用户发送的文件: ([^\]]+)\]/.exec(filePrompt);
    expect(pathMatch?.[1]).toBeTruthy();
    const savedPath = pathMatch![1]!;
    expect(savedPath.startsWith(NodePath.resolve(dir, "inbox"))).toBe(true);
    expect(NodeFS.readFileSync(savedPath, "utf8")).toBe("downloaded-body");
    await Promise.resolve();
    expect(inboundEvents.some((ev) => (ev.attachments?.length ?? 0) === 1)).toBe(true);

    // 5. /save <url> returns immediately with receipt ack while conversion runs asynchronously
    await channel.processMessageEvent({
      event_id: "evt_save_1",
      sender: { sender_type: "user", sender_id: { open_id: "ou_owner" } },
      message: {
        message_id: "om_save_1",
        chat_id: "oc_dm",
        chat_type: "p2p",
        message_type: "text",
        content: JSON.stringify({ text: "/save --pdf https://example.com/paper" }),
      },
    });
    // Receipt ack was already sent before saveGate resolved!
    const saveAck = feishu.repliedMessages.find((m) => m.replyTo === "om_save_1");
    expect(saveAck).toBeDefined();
    expect(saveAck!.content).toContain("已收到保存请求");
    expect(saveInvokedUrl).toBe("https://example.com/paper");

    // Resolve background conversion and verify completion receipt arrives before flushAndStop completes
    saveGate.resolve({
      title: "Sample Paper",
      savedRelativePaths: ["sample-paper.md", "sample-paper.pdf"],
      warnings: [],
    });
    await channel.flushAndStop({ graceMs: 1_000 });
    expect(
      feishu.sentMessages.some(
        (m) => m.content.includes("Sample Paper") && m.content.includes("sample-paper.pdf"),
      ),
    ).toBe(true);
    approvalHub.dispose();
  });

  it("ChannelManager triggers Feishu onConfigSaved() via monotonic configVersion even in the same millisecond, and recovers from terminal onError on config save", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_700_000_000_000);

    const dir = makeTempDir("wagent-m1b-chmgr-");
    const store = new ChannelsStore({ stateDir: dir, hostEnvironmentId: "host-a" });
    const pairingStore = new PairingStore({ stateDir: dir });
    const messageBus = new MessageBus();
    const approvalHub = new ApprovalHub();
    const feishuPorts: Array<MockFeishuPort> = [];
    const createdChannels: Array<FeishuChannel> = [];

    const firstSaved = await store.upsertChannel({
      expectedRevision: 0,
      channel: {
        id: "feishu-main",
        kind: "feishu",
        enabled: true,
        appId: "cli_0123456789abcdef",
        feishuDomain: "feishu",
        allowedUserIds: ["ou_owner"],
      },
    });
    expect(firstSaved.channel.configVersion).toBe(1);

    const mgr = new ChannelManager({
      stateDir: dir,
      channelsStore: store,
      pairingStore,
      messageBus,
      resolveChannelRuntime: async (cfg) => ({
        kind: "ready",
        fingerprint: `fp-${cfg.appId}`,
        createAdapter: (onHealthChange) => {
          const port = new MockFeishuPort();
          feishuPorts.push(port);
          const ch = new FeishuChannel({
            channelId: cfg.id,
            feishu: port,
            approvalHub,
            onHealthChange,
            runtime: {
              getAllowedUserIds: () => cfg.allowedUserIds,
              getInboxDir: () => NodePath.join(dir, "inbox"),
              getSummaryStatus: () => "ok",
              dispatchFromFeishu: () => ({
                runId: "r1",
                completed: Promise.resolve(makeRunRecord()),
              }),
              abortActive: async () => false,
              resetSession: async () => undefined,
            },
          });
          createdChannels.push(ch);
          return ch;
        },
      }),
    });

    await mgr.syncChannels();
    expect(createdChannels).toHaveLength(1);
    const ch1 = createdChannels[0]!;
    const port1 = feishuPorts[0]!;
    ch1.capabilityState.markDegraded("missing cardkit scope", 1_700_000_000_000);
    expect(ch1.capabilityState.shouldUseCardKit(1_700_000_000_000)).toBe(false);

    // Save channel config in the EXACT SAME millisecond with identical credentials (same fingerprint!)
    const secondSaved = await store.upsertChannel({
      expectedRevision: 1,
      channel: {
        id: "feishu-main",
        kind: "feishu",
        enabled: true,
        appId: "cli_0123456789abcdef",
        groupPolicy: "mention",
      },
    });
    expect(secondSaved.channel.updatedAt).toBe(firstSaved.channel.updatedAt);
    expect(secondSaved.channel.configVersion).toBe(2);

    // ChannelManager detects configVersion change and invokes onConfigSaved() without dropping WS!
    await mgr.syncChannels();
    expect(ch1.capabilityState.shouldUseCardKit(1_700_000_000_000)).toBe(true);
    expect(port1.wsClosedCount).toBe(0);
    expect(createdChannels).toHaveLength(1);

    // Finding #3: Terminal WS onError flips isRunning=false, closes dead WS, releases lease, and recovers on config save
    port1.wsHandlers!.onError?.(new Error("pullConnectConfig failed: code=10014"));
    expect(ch1.isRunning).toBe(false);
    expect(ch1.getHealth().status).toBe("error");
    expect(port1.wsClosedCount).toBe(1);

    // Sync without config save keeps errored adapter paused
    await mgr.syncChannels();
    expect(createdChannels).toHaveLength(1);

    // Saving config (even same credentials) advances configVersion -> restarts adapter and recovers!
    await store.upsertChannel({
      expectedRevision: 2,
      channel: {
        id: "feishu-main",
        kind: "feishu",
        enabled: true,
        appId: "cli_0123456789abcdef",
      },
    });
    await mgr.syncChannels();
    expect(createdChannels).toHaveLength(2);
    expect(createdChannels[1]!.isRunning).toBe(true);
    expect(mgr.getHealth("feishu-main").status).toBe("connected");

    await mgr.flushAndStopAll({ graceMs: 0 });
    expect(feishuPorts[1]!.wsClosedCount).toBe(1);
    approvalHub.dispose();
  });

  it("Astra regressions #1, #4, #7, #8: safe logger never leaks app_secret/Authorization, token cache is isolated per client, AbortSignal propagates to HTTP/token calls, and probeCardKit detects scope", async () => {
    const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const consoleWarnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const consoleLogSpy = vi.spyOn(console, "log").mockImplementation(() => undefined);

    const leakedLogs: Array<string> = [];
    const secretGood = "super-secret-good-987654";
    const secretBad = "super-secret-bad-123456";
    let tokenRequests = 0;

    // Finding #1 & #7: Real FeishuClient + isolated DefaultCache + sanitized logger on raw AxiosError
    const makeTestHttp = (
      mode:
        | "auth-check"
        | "cardkit-denied"
        | "cardkit-ok"
        | "cardkit-net"
        | "cardkit-503"
        | "cardkit-econnrefused"
        | "cardkit-code-500",
    ) => {
      const inst = createFeishuHttpInstance({ timeoutMs: 5_000 });
      inst.defaults.adapter = async (config) => {
        const url = String(config.url ?? "");
        if (url.includes("tenant_access_token/internal")) {
          tokenRequests += 1;
          const body =
            typeof config.data === "string"
              ? (JSON.parse(config.data) as { readonly app_secret?: string })
              : (config.data as { readonly app_secret?: string });
          if (body.app_secret !== secretGood) {
            throw new AxiosError(
              `Request failed with status 401 for app_secret=${body.app_secret}`,
              "ERR_BAD_REQUEST",
              config,
              {},
              {
                status: 401,
                statusText: "Unauthorized",
                headers: new AxiosHeaders(),
                config,
                data: { code: 10014, msg: `invalid app_secret ${body.app_secret}` },
              },
            );
          }
          return {
            status: 200,
            statusText: "OK",
            headers: new AxiosHeaders(),
            config,
            data: {
              code: 0,
              msg: "ok",
              tenant_access_token: "t-token-valid-1234567890abcdef",
              expire: 7200,
            },
          };
        }
        if (url.includes("/open-apis/bot/v3/info")) {
          return {
            status: 200,
            statusText: "OK",
            headers: new AxiosHeaders(),
            config,
            data: { code: 0, msg: "ok", bot: { open_id: "ou_bot_real", app_name: "RealBot" } },
          };
        }
        if (url.includes("/cardkit/v1/cards")) {
          if (mode === "cardkit-denied") {
            return {
              status: 200,
              statusText: "OK",
              headers: new AxiosHeaders(),
              config,
              data: { code: 99991672, msg: "Access denied. Missing scope: cardkit:card:write" },
            };
          }
          if (mode === "cardkit-ok") {
            return {
              status: 200,
              statusText: "OK",
              headers: new AxiosHeaders(),
              config,
              data: { code: 300309001, msg: "invalid card json" },
            };
          }
          if (mode === "cardkit-503") {
            throw new AxiosError(
              "Service Unavailable",
              "ERR_BAD_RESPONSE",
              config,
              {},
              {
                status: 503,
                statusText: "Service Unavailable",
                headers: new AxiosHeaders(),
                config,
                data: { code: 300309001, msg: "upstream overloaded" },
              },
            );
          }
          if (mode === "cardkit-econnrefused") {
            throw new AxiosError("connect ECONNREFUSED 127.0.0.1:443", "ECONNREFUSED", config);
          }
          if (mode === "cardkit-code-500") {
            return {
              status: 200,
              statusText: "OK",
              headers: new AxiosHeaders(),
              config,
              data: { code: 500, msg: "internal service error" },
            };
          }
          throw new AxiosError("ECONNRESET", "ECONNRESET", config);
        }
        return {
          status: 200,
          statusText: "OK",
          headers: new AxiosHeaders(),
          config,
          data: { code: 0, msg: "ok", data: {} },
        };
      };
      return inst;
    };

    const clientGood = new FeishuClient({
      appId: "cli_0123456789abcdef",
      appSecret: secretGood,
      httpInstance: makeTestHttp("cardkit-denied"),
      onLog: (_level, msg) => leakedLogs.push(msg),
    });
    const botInfo = await clientGood.testConnection();
    expect(botInfo.appName).toBe("RealBot");
    expect(tokenRequests).toBe(1);

    // Finding #8: probeCardKit returns false on 99991672, true only on CardKit schema error, undefined on 503/ECONNREFUSED/code=500/network
    expect(await clientGood.probeCardKit()).toBe(false);
    const clientCardKitOk = new FeishuClient({
      appId: "cli_0123456789abcdef",
      appSecret: secretGood,
      httpInstance: makeTestHttp("cardkit-ok"),
    });
    expect(await clientCardKitOk.probeCardKit()).toBe(true);
    for (const unknownMode of [
      "cardkit-net",
      "cardkit-503",
      "cardkit-econnrefused",
      "cardkit-code-500",
    ] as const) {
      const clientUnknown = new FeishuClient({
        appId: "cli_0123456789abcdef",
        appSecret: secretGood,
        httpInstance: makeTestHttp(unknownMode),
      });
      expect(await clientUnknown.probeCardKit()).toBeUndefined();
    }

    // Finding #7: Second FeishuClient with SAME appId and WRONG appSecret MUST NOT reuse cached token!
    const clientBad = new FeishuClient({
      appId: "cli_0123456789abcdef",
      appSecret: secretBad,
      httpInstance: makeTestHttp("auth-check"),
      onLog: (_level, msg) => leakedLogs.push(msg),
    });
    let badErr: unknown = null;
    try {
      await clientBad.testConnection();
    } catch (err) {
      badErr = err;
    }
    expect(badErr).toBeInstanceOf(FeishuApiError);
    expect((badErr as FeishuApiError).code).toBe("unauthorized");
    expect(tokenRequests).toBeGreaterThanOrEqual(4); // isolated cache for every client instance

    // Finding #1: Verify ZERO secret leakage across console.*, safe log sink, and thrown error!
    const allConsoleText = [
      ...consoleErrorSpy.mock.calls.flat(),
      ...consoleWarnSpy.mock.calls.flat(),
      ...consoleLogSpy.mock.calls.flat(),
    ]
      .map((x) => String(x))
      .join(" ");
    expect(allConsoleText).not.toContain(secretBad);
    expect(allConsoleText).not.toContain(secretGood);
    expect(leakedLogs.join(" ")).not.toContain(secretBad);
    expect(leakedLogs.join(" ")).not.toContain(secretGood);
    expect((badErr as Error).message).not.toContain(secretBad);

    // Finding #4: AbortSignal propagates into SDK HTTP adapter (createCard) mid-flight
    let receivedSignal: AbortSignal | undefined;
    const abortHttp = createFeishuHttpInstance({ timeoutMs: 5_000 });
    const adapterReached = makeDeferred<void>();
    abortHttp.defaults.adapter = (config) => {
      const url = String(config.url ?? "");
      if (url.includes("tenant_access_token/internal")) {
        return Promise.resolve({
          status: 200,
          statusText: "OK",
          headers: new AxiosHeaders(),
          config,
          data: {
            code: 0,
            msg: "ok",
            tenant_access_token: "t-token-abort-1234567890",
            expire: 7200,
          },
        });
      }
      receivedSignal = config.signal as AbortSignal | undefined;
      adapterReached.resolve();
      return new Promise((_resolve, reject) => {
        receivedSignal?.addEventListener(
          "abort",
          () => reject(new AxiosError("canceled", "ERR_CANCELED", config)),
          { once: true },
        );
      });
    };
    const clientAbort = new FeishuClient({
      appId: "cli_0123456789abcdef",
      appSecret: secretGood,
      httpInstance: abortHttp,
    });
    const ac = new AbortController();
    const createPromise = clientAbort.createCard({ schema: "2.0" }, ac.signal);
    await adapterReached.promise;
    expect(receivedSignal).toBeDefined();
    ac.abort();
    await expect(createPromise).rejects.toThrow(/aborted/i);
    expect(receivedSignal?.aborted).toBe(true);
  });

  it("Astra regression #2: closing WSClient while pullConnectConfig() is in flight cancels endpoint pull and prevents opening any socket after close", async () => {
    const endpointStarted = makeDeferred<void>();
    let endpointSignal: AbortSignal | undefined;
    let endpointReleased = false;
    const endpointGate = makeDeferred<void>();

    const client = new FeishuClient({
      appId: "cli_0123456789abcdef",
      appSecret: "sec-ws-close-race-123456",
      domainOverride: "http://127.0.0.1:1",
      wsHttpInstanceFactory: () => {
        const inst = createFeishuHttpInstance({ timeoutMs: 5_000 });
        inst.defaults.adapter = (config) => {
          endpointSignal = config.signal as AbortSignal | undefined;
          endpointStarted.resolve();
          return new Promise((resolve, reject) => {
            endpointSignal?.addEventListener(
              "abort",
              () => reject(new AxiosError("canceled", "ERR_CANCELED", config)),
              { once: true },
            );
            void endpointGate.promise.then(() => {
              endpointReleased = true;
              resolve({
                status: 200,
                statusText: "OK",
                headers: new AxiosHeaders(),
                config,
                data: {
                  code: 0,
                  msg: "ok",
                  data: {
                    URL: "ws://127.0.0.1:1/should-never-connect?device_id=d1&service_id=1",
                    ClientConfig: {
                      ReconnectCount: 3,
                      ReconnectInterval: 1,
                      ReconnectNonce: 0,
                      PingInterval: 30,
                    },
                  },
                },
              });
            });
          });
        };
        return inst;
      },
    });

    let errorFiredAfterClose = false;
    const sub = await client.startWebSocket({
      onMessage: () => undefined,
      onCardAction: () => undefined,
      onError: () => {
        errorFiredAfterClose = true;
      },
    });

    await endpointStarted.promise;
    expect(endpointSignal).toBeDefined();
    // Close while pullConnectConfig() is blocked -> aborts HTTP signal and awaits settlement!
    await sub.close();
    expect(endpointSignal?.aborted).toBe(true);
    expect(endpointReleased).toBe(false);
    expect(errorFiredAfterClose).toBe(false);

    // Releasing the gate afterwards must never emit errors or open sockets
    endpointGate.resolve();
    await Promise.resolve();
    expect(errorFiredAfterClose).toBe(false);
  });

  it("Astra Round 2 regression: closing during a stalled WebSocket handshake immediately terminates the socket and aborts outbound tasks without waiting for the 15s watchdog", async () => {
    const dir = makeTempDir("wagent-m1b-ws-handshake-close-");
    const handshakeConnected = makeDeferred<void>();
    const handshakeSocketClosed = makeDeferred<void>();
    const openSockets = new Set<NodeNet.Socket>();

    // Raw TCP server that accepts the WS upgrade request and NEVER replies (simulates hung handshake!)
    const stalledWsServer = NodeNet.createServer((socket) => {
      openSockets.add(socket);
      socket.once("data", () => {
        handshakeConnected.resolve();
      });
      socket.once("close", () => {
        openSockets.delete(socket);
        handshakeSocketClosed.resolve();
      });
    });
    await new Promise<void>((resolve) => stalledWsServer.listen(0, "127.0.0.1", resolve));
    const stalledAddr = stalledWsServer.address();
    const stalledPort = typeof stalledAddr === "object" && stalledAddr ? stalledAddr.port : 0;

    try {
      const client = new FeishuClient({
        appId: "cli_0123456789abcdef",
        appSecret: "sec-handshake-abort-123456",
        domainOverride: "http://127.0.0.1:1",
        wsHttpInstanceFactory: () => {
          const inst = createFeishuHttpInstance({ timeoutMs: 5_000 });
          inst.defaults.adapter = async (config) => ({
            status: 200,
            statusText: "OK",
            headers: new AxiosHeaders(),
            config,
            data: {
              code: 0,
              msg: "ok",
              data: {
                URL: `ws://127.0.0.1:${stalledPort}/ws?device_id=dev_hs&service_id=1`,
                ClientConfig: {
                  ReconnectCount: 3,
                  ReconnectInterval: 1,
                  ReconnectNonce: 0,
                  PingInterval: 30,
                },
              },
            },
          });
          return inst;
        },
        httpInstance: (() => {
          const inst = createFeishuHttpInstance({ timeoutMs: 5_000 });
          inst.defaults.adapter = async (config) => {
            const url = String(config.url ?? "");
            if (url.includes("tenant_access_token/internal")) {
              return {
                status: 200,
                statusText: "OK",
                headers: new AxiosHeaders(),
                config,
                data: {
                  code: 0,
                  msg: "ok",
                  tenant_access_token: "t-token-hs-1234567890abcdef",
                  expire: 7200,
                },
              };
            }
            return {
              status: 200,
              statusText: "OK",
              headers: new AxiosHeaders(),
              config,
              data: { code: 0, msg: "ok", data: { message_id: "om_ack_hs" } },
            };
          };
          return inst;
        })(),
      });

      const approvalHub = new ApprovalHub();
      let saveAborted = false;
      const ch = new FeishuChannel({
        channelId: "feishu-hs",
        feishu: client,
        approvalHub,
        runtime: {
          getAllowedUserIds: () => ["ou_owner"],
          getInboxDir: () => NodePath.join(dir, "inbox"),
          getSummaryStatus: () => "ok",
          dispatchFromFeishu: () => ({
            runId: "r-hs",
            completed: Promise.resolve(makeRunRecord()),
          }),
          saveUrl: ({ signal }) =>
            new Promise((_resolve, reject) => {
              signal?.addEventListener(
                "abort",
                () => {
                  saveAborted = true;
                  reject(new Error("aborted"));
                },
                { once: true },
              );
            }),
          abortActive: async () => false,
          resetSession: async () => undefined,
        },
      });

      await ch.start();
      await handshakeConnected.promise;

      // Start an active /save background task while WS is stalled mid-handshake
      await ch.processMessageEvent({
        event_id: "evt_hs_save",
        sender: { sender_type: "user", sender_id: { open_id: "ou_owner" } },
        message: {
          message_id: "om_hs_user",
          chat_id: "oc_dm",
          chat_type: "p2p",
          message_type: "text",
          content: JSON.stringify({ text: "/save https://example.com/stalled" }),
        },
      });

      // flushAndStop({ graceMs: 0 }) MUST immediately destroy the stalled TCP handshake socket AND abort /save!
      await ch.flushAndStop({ graceMs: 0 });
      await handshakeSocketClosed.promise;
      expect(saveAborted).toBe(true);
      expect(openSockets.size).toBe(0);
      approvalHub.dispose();
    } finally {
      for (const s of openSockets) {
        s.destroy();
      }
      stalledWsServer.close();
    }
  });

  it("Astra regressions #5, #4 (shutdown ordering), & #9: silent-phase renewal retries and rotates on exhaustion, flushAndStop aborts outbound before bounded wait, and dispatch failure cleans up streamer with user reply", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000_000);

    // 1. Finding #5: silent-phase renewal transient failure re-arms retry timer, then rotates after maxRenewRetries
    const feishu = new MockFeishuPort();
    const capability = new FeishuCardKitCapabilityState();
    let renewAttempts = 0;
    feishu.onUpdateSettings = async (input) => {
      if ((input.settings["config"] as Record<string, unknown>)["streaming_mode"] === true) {
        renewAttempts += 1;
        throw new FeishuApiError("network", "transient network error");
      }
    };

    const streamer = new FeishuCardStreamer({
      feishu,
      chatId: "oc_silent",
      streamMode: "edit",
      capabilityState: capability,
      cardKitThrottleMs: 0,
      retryBackoffMs: 0,
      maxStepRetries: 0,
      renewIntervalMs: 1_000,
      streamingTtlMs: 2_000,
      renewRetryDelayMs: 100,
      maxRenewRetries: 2,
    });

    streamer.onText("working silently...");
    await streamer.flush();
    expect(feishu.createdCards).toHaveLength(1);
    expect(streamer.hasPendingRenewTimer).toBe(true);

    // Advance to first renewal timer (no new text!) -> fails transiently -> MUST re-arm retry timer!
    await vi.advanceTimersByTimeAsync(1_000);
    await streamer.flush();
    expect(renewAttempts).toBe(1);
    expect(streamer.hasPendingRenewTimer).toBe(true);
    expect(streamer.currentMode).toBe("cardkit");

    // Advance retry delay -> fails attempt 2 (maxRenewRetries=2) -> rotates to continuation card_2!
    await vi.advanceTimersByTimeAsync(100);
    await streamer.flush();
    expect(renewAttempts).toBe(2);
    expect(feishu.createdCards).toHaveLength(2);
    expect(streamer.activeCardId).toBe("card_2");

    // finalize cancels any pending renewal timer
    await streamer.finalize("done", { status: "completed" });
    expect(streamer.hasPendingRenewTimer).toBe(false);

    vi.useRealTimers();

    // 2. Finding #9: dispatchFromFeishu failure cleans up #activeStreamers and sends error reply
    const dir = makeTempDir("wagent-m1b-enqueue-fail-");
    const feishu2 = new MockFeishuPort();
    const approvalHub = new ApprovalHub();
    const ch = new FeishuChannel({
      channelId: "feishu-err",
      feishu: feishu2,
      approvalHub,
      cardKitThrottleMs: 0,
      runtime: {
        getAllowedUserIds: () => ["ou_owner"],
        getInboxDir: () => NodePath.join(dir, "inbox"),
        getSummaryStatus: () => "ok",
        dispatchFromFeishu: () => {
          throw new Error("Prompt exceeds maximum length (32000 chars).");
        },
        abortActive: async () => false,
        resetSession: async () => undefined,
      },
    });
    await ch.start();

    await ch.processMessageEvent({
      event_id: "evt_enq_fail_1",
      sender: { sender_type: "user", sender_id: { open_id: "ou_owner" } },
      message: {
        message_id: "om_ef1",
        chat_id: "oc_dm",
        chat_type: "p2p",
        message_type: "text",
        content: JSON.stringify({ text: "too long 1" }),
      },
    });
    await ch.processMessageEvent({
      event_id: "evt_enq_fail_2",
      sender: { sender_type: "user", sender_id: { open_id: "ou_owner" } },
      message: {
        message_id: "om_ef2",
        chat_id: "oc_dm",
        chat_type: "p2p",
        message_type: "text",
        content: JSON.stringify({ text: "too long 2" }),
      },
    });
    expect(ch.activeStreamerCount).toBe(0);
    const errorReplies = feishu2.repliedMessages.filter((m) => m.content.includes("任务入队失败"));
    expect(errorReplies).toHaveLength(2);

    // 3. Finding #4 (shutdown ordering): flushAndStop aborts outbound signal BEFORE stopping stuck streamer
    let saveSignalAborted = false;
    const ch3 = new FeishuChannel({
      channelId: "feishu-stop",
      feishu: feishu2,
      approvalHub,
      cardKitThrottleMs: 0,
      runtime: {
        getAllowedUserIds: () => ["ou_owner"],
        getInboxDir: () => NodePath.join(dir, "inbox"),
        getSummaryStatus: () => "ok",
        dispatchFromFeishu: () => ({
          runId: "r-hung",
          completed: new Promise<WagentRunRecord>(() => undefined),
        }),
        saveUrl: ({ signal }) =>
          new Promise((_resolve, reject) => {
            signal?.addEventListener(
              "abort",
              () => {
                saveSignalAborted = true;
                reject(new Error("aborted"));
              },
              { once: true },
            );
          }),
        abortActive: async () => false,
        resetSession: async () => undefined,
      },
    });
    await ch3.start();
    await ch3.processMessageEvent({
      event_id: "evt_hung_save",
      sender: { sender_type: "user", sender_id: { open_id: "ou_owner" } },
      message: {
        message_id: "om_hs1",
        chat_id: "oc_dm",
        chat_type: "p2p",
        message_type: "text",
        content: JSON.stringify({ text: "/save https://example.com/slow" }),
      },
    });
    await ch3.flushAndStop({ graceMs: 0 });
    expect(saveSignalAborted).toBe(true);
    expect(ch3.activeStreamerCount).toBe(0);
    await ch.flushAndStop({ graceMs: 0 });
    approvalHub.dispose();
  });
});
