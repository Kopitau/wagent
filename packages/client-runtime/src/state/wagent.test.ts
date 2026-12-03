import { expect, it } from "@effect/vitest";
import {
  WagentRuntimeError,
  type WagentBotEvent,
  type WagentBotsSnapshot,
  type WagentEvent,
  type WagentStatusResult,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import { describe } from "vite-plus/test";

import {
  applyWagentBotEvent,
  applyWagentEvent,
  detectWagentSeqGap,
  foldWagentBotEventStream,
  foldWagentEventStream,
} from "./wagent.ts";

const BASE_TS = "2026-01-01T00:00:00.000Z";

function sampleStatus(overrides?: Partial<WagentStatusResult>): WagentStatusResult {
  return {
    running: false,
    sessionId: "sess-1",
    activeRun: null,
    queuedRuns: [],
    recentRuns: [],
    pendingApprovals: [],
    exports: [],
    config: {
      workspace: "/tmp/Wagent",
      model: { provider: "deepseek", id: "deepseek-reasoner", thinking: "high" },
      kbUrl: "https://kb.example.invalid/kb/mcp",
      kbDir: "/tmp/kb",
      confirmTimeoutSec: 600,
      telegramEnabled: false,
      allowedUserIds: [],
      proxy: "",
      agentDir: "/tmp/agent",
      hasTelegramBotToken: false,
      hasDeepseekApiKey: false,
      hasWkbToken: false,
    },
    telegramConnected: false,
    agentDirReady: true,
    kbDirReady: true,
    ...overrides,
  };
}

describe("applyWagentEvent & foldWagentEventStream", () => {
  it("folds snapshot, run lifecycle, deletion approvals, and session resets deterministically", () => {
    let state = applyWagentEvent(null, { type: "snapshot", status: sampleStatus() });
    expect(state?.sessionId).toBe("sess-1");

    state = applyWagentEvent(state, {
      type: "run_started",
      run: {
        id: "run-1",
        prompt: "Clean temp",
        source: "ui",
        status: "running",
        createdAt: BASE_TS,
        updatedAt: BASE_TS,
        completedAt: null,
        output: "",
        error: null,
        steps: [],
      },
    });
    expect(state?.running).toBe(true);
    expect(state?.activeRun?.id).toBe("run-1");

    state = applyWagentEvent(state, {
      type: "run_step",
      runId: "run-1",
      step: { timestamp: BASE_TS, kind: "tool", text: "bash rm -rf tmp" },
    });
    expect(state?.activeRun?.steps).toHaveLength(1);

    state = applyWagentEvent(state, {
      type: "approval_requested",
      approval: {
        id: "appr-1",
        runId: "run-1",
        reason: "删除文件或目录",
        command: "rm -rf tmp",
        createdAt: BASE_TS,
        expiresAt: BASE_TS,
        status: "pending",
      },
    });
    expect(state?.pendingApprovals).toHaveLength(1);
    expect(state?.activeRun?.status).toBe("awaiting_approval");

    state = applyWagentEvent(state, {
      type: "approval_resolved",
      approval: {
        id: "appr-1",
        runId: "run-1",
        reason: "删除文件或目录",
        command: "rm -rf tmp",
        createdAt: BASE_TS,
        expiresAt: BASE_TS,
        status: "approved",
        decidedBy: "ui",
        decidedAt: BASE_TS,
      },
    });
    expect(state?.pendingApprovals).toHaveLength(0);
    expect(state?.activeRun?.status).toBe("running");

    state = applyWagentEvent(state, {
      type: "run_finished",
      run: {
        id: "run-1",
        prompt: "Clean temp",
        source: "ui",
        status: "completed",
        createdAt: BASE_TS,
        updatedAt: BASE_TS,
        completedAt: BASE_TS,
        output: "done",
        error: null,
        steps: [],
      },
    });
    expect(state?.running).toBe(false);
    expect(state?.activeRun).toBeNull();
    expect(state?.recentRuns[0]?.output).toBe("done");

    state = applyWagentEvent(state, { type: "session_reset", sessionId: "sess-2" });
    expect(state?.sessionId).toBe("sess-2");
  });

  it("drops stale snapshots behind newer seq, allows authoritative same-seq replacement, and detects seq gaps", () => {
    const initial = applyWagentEvent(null, {
      type: "snapshot",
      seq: 3,
      status: sampleStatus({ seq: 3 }),
    });
    expect(initial?.seq).toBe(3);

    const started = applyWagentEvent(initial, {
      type: "run_started",
      seq: 4,
      run: {
        id: "run-seq",
        prompt: "Work",
        source: "ui",
        status: "running",
        createdAt: BASE_TS,
        updatedAt: BASE_TS,
        completedAt: null,
        output: "",
        error: null,
        steps: [],
      },
    });
    expect(started?.running).toBe(true);
    expect(started?.seq).toBe(4);

    const finished = applyWagentEvent(started, {
      type: "run_finished",
      seq: 5,
      run: {
        id: "run-seq",
        prompt: "Work",
        source: "ui",
        status: "completed",
        createdAt: BASE_TS,
        updatedAt: BASE_TS,
        completedAt: BASE_TS,
        output: "all done",
        error: null,
        steps: [],
      },
    });
    expect(finished?.running).toBe(false);
    expect(finished?.seq).toBe(5);

    // Late async status_changed captured at seq 4 while run was still active MUST be ignored
    const afterStaleSnapshot = applyWagentEvent(finished, {
      type: "status_changed",
      seq: 4,
      status: sampleStatus({
        seq: 4,
        running: true,
        activeRun: {
          id: "run-seq",
          prompt: "Work",
          source: "ui",
          status: "running",
          createdAt: BASE_TS,
          updatedAt: BASE_TS,
          completedAt: null,
          output: "",
          error: null,
          steps: [],
        },
      }),
    });
    expect(afterStaleSnapshot?.running).toBe(false);
    expect(afterStaleSnapshot?.activeRun).toBeNull();
    expect(afterStaleSnapshot?.seq).toBe(5);

    // Authoritative recovery snapshot at the SAME seq=5 replaces an incomplete projection
    const replacedSameSeq = applyWagentEvent(
      finished,
      {
        type: "snapshot",
        seq: 5,
        status: sampleStatus({ seq: 5, sessionId: "sess-recovered" }),
      },
      { authoritative: true },
    );
    expect(replacedSameSeq?.sessionId).toBe("sess-recovered");
    expect(replacedSameSeq?.seq).toBe(5);

    // Authoritative snapshot strictly older than current seq is still rejected
    const olderAuthoritative = applyWagentEvent(
      replacedSameSeq,
      {
        type: "snapshot",
        seq: 4,
        status: sampleStatus({ seq: 4, sessionId: "sess-stale" }),
      },
      { authoritative: true },
    );
    expect(olderAuthoritative?.sessionId).toBe("sess-recovered");

    expect(detectWagentSeqGap(5, 6)).toBe(false);
    expect(detectWagentSeqGap(5, 8)).toBe(true);
  });

  it.effect(
    "recovers automatically via authoritative status fetch when delta events have a seq gap (sliding overflow)",
    () =>
      Effect.gen(function* () {
        let fetchCalls = 0;
        const events: ReadonlyArray<WagentEvent> = [
          { type: "snapshot", seq: 1, status: sampleStatus({ seq: 1, sessionId: "sess-1" }) },
          // Duplicate seq=1 event must be dropped without emitting
          { type: "session_reset", seq: 1, sessionId: "sess-dup" },
          // Simulate PubSub.sliding overflow dropping seq=2,3,4; delta arrives at seq=5
          {
            type: "run_step",
            seq: 5,
            runId: "run-missed",
            step: { timestamp: BASE_TS, kind: "tool", text: "library_read" },
          },
          // Full status_changed after another gap (seq=8) heals directly without extra RPC fetch
          {
            type: "status_changed",
            seq: 8,
            status: sampleStatus({ seq: 8, sessionId: "sess-healed-by-status" }),
          },
        ];

        const recoveredRun = {
          id: "run-missed",
          prompt: "Recovered prompt",
          source: "ui" as const,
          status: "running" as const,
          createdAt: BASE_TS,
          updatedAt: BASE_TS,
          completedAt: null,
          output: "",
          error: null,
          steps: [{ timestamp: BASE_TS, kind: "tool" as const, text: "library_search" }],
        };

        const collected = yield* foldWagentEventStream(Stream.fromIterable(events), () =>
          Effect.sync(() => {
            fetchCalls += 1;
            // Return authoritative snapshot captured at seq=4 so incoming seq=5 delta also folds cleanly!
            return sampleStatus({
              seq: 4,
              running: true,
              activeRun: recoveredRun,
            });
          }),
        ).pipe(Stream.runCollect);

        const states = [...collected];
        expect(fetchCalls).toBe(1);
        expect(states).toHaveLength(3);
        expect(states[0]?.seq).toBe(1);
        expect(states[1]?.seq).toBe(5);
        expect(states[1]?.activeRun?.id).toBe("run-missed");
        expect(states[1]?.activeRun?.steps.map((s) => s.text)).toEqual([
          "library_search",
          "library_read",
        ]);
        expect(states[2]?.seq).toBe(8);
        expect(states[2]?.sessionId).toBe("sess-healed-by-status");
      }),
  );

  it.effect(
    "retains dirty resync state when gap recovery fails and retries automatically on the next delta event",
    () =>
      Effect.gen(function* () {
        let attempts = 0;
        const events: ReadonlyArray<WagentEvent> = [
          { type: "snapshot", seq: 1, status: sampleStatus({ seq: 1, sessionId: "sess-1" }) },
          // Gap 1 -> 3: recovery RPC fails on first attempt!
          { type: "session_reset", seq: 3, sessionId: "sess-partial-3" },
          // Next delta 3 -> 4: MUST retry recovery because needsResync stayed dirty!
          { type: "session_reset", seq: 4, sessionId: "sess-partial-4" },
        ];

        const collected = yield* foldWagentEventStream(Stream.fromIterable(events), () =>
          Effect.suspend(() => {
            attempts += 1;
            if (attempts === 1) {
              return Effect.fail(new WagentRuntimeError({ reason: "transient network error" }));
            }
            return Effect.succeed(
              sampleStatus({
                seq: 4,
                sessionId: "sess-healed-with-seq2",
                running: true,
              }),
            );
          }),
        ).pipe(Stream.runCollect);

        const states = [...collected];
        expect(attempts).toBe(2);
        const latest = states[states.length - 1];
        expect(latest?.seq).toBe(4);
        expect(latest?.sessionId).toBe("sess-healed-with-seq2");
        expect(latest?.running).toBe(true);
      }),
  );

  it.effect(
    "folds WagentBotEvent stream with interaction lifecycle and authoritative gap recovery",
    () =>
      Effect.gen(function* () {
        const makeBotSnap = (seq: number): WagentBotsSnapshot => ({
          seq,
          botRevision: 1,
          bots: [
            {
              id: "default",
              name: "Wagent",
              description: "",
              timezone: "UTC",
              toolPreset: "research",
              brain: {
                kind: "direct_api",
                connectionId: "deepseek",
                modelId: "deepseek-chat",
              },
              enabled: true,
              createdAt: BASE_TS,
              updatedAt: BASE_TS,
            },
          ],
          sessions: [
            {
              botId: "default",
              sessionKey: "bot:default:main",
              sessionId: "sess-bot-1",
              trust: "owner",
              running: false,
              activeRun: null,
              queuedRuns: [],
              recentRuns: [],
              pendingInteractions: [],
              updatedAt: BASE_TS,
            },
          ],
          pendingInteractions: [],
          pendingApprovals: [],
        });

        let fetches = 0;
        const events: ReadonlyArray<WagentBotEvent> = [
          { type: "snapshot", seq: 1, snapshot: makeBotSnap(1) },
          {
            type: "interaction_requested",
            seq: 2,
            botId: "default",
            sessionKey: "bot:default:main",
            interaction: {
              id: "int-1",
              shortCode: "AB12",
              botId: "default",
              sessionKey: "bot:default:main",
              runId: "r-1",
              question: "Proceed?",
              options: [{ id: "opt_0", label: "Yes" }],
              createdAt: BASE_TS,
              expiresAt: BASE_TS,
              status: "pending",
            },
          },
          // Gap 2 -> 4 triggers authoritative snapshot recovery
          {
            type: "interaction_resolved",
            seq: 4,
            botId: "default",
            sessionKey: "bot:default:main",
            interaction: {
              id: "int-1",
              shortCode: "AB12",
              botId: "default",
              sessionKey: "bot:default:main",
              runId: "r-1",
              question: "Proceed?",
              options: [{ id: "opt_0", label: "Yes" }],
              createdAt: BASE_TS,
              expiresAt: BASE_TS,
              status: "answered",
              answer: "Yes",
              answeredBy: "ui",
              answeredAt: BASE_TS,
            },
          },
        ];

        const directFold = applyWagentBotEvent(makeBotSnap(1), events[1]!);
        expect(directFold?.pendingInteractions).toHaveLength(1);

        const collected = yield* foldWagentBotEventStream(Stream.fromIterable(events), () =>
          Effect.sync(() => {
            fetches += 1;
            return makeBotSnap(3);
          }),
        ).pipe(Stream.runCollect);

        const states = [...collected];
        expect(fetches).toBe(1);
        const finalState = states[states.length - 1];
        expect(finalState?.seq).toBe(4);
        expect(finalState?.pendingInteractions).toHaveLength(0);
      }),
  );
});
