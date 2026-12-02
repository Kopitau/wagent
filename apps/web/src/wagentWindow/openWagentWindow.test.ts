import type { DesktopWagentStatusPayload, WagentStatusResult } from "@t3tools/contracts";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import {
  isStandaloneWagentWindow,
  isWagentWindowPathname,
  normalizeWagentWindowPath,
  openWagentWindow,
  WAGENT_DEFAULT_SUBPATH,
} from "./openWagentWindow";
import { deriveEffectiveWagentStatus, deriveWagentStatusFromServer } from "./WagentStatusDot";

describe("openWagentWindow helpers", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("identifies standalone wagent-window routes without matching /wagent legacy routes", () => {
    expect(isWagentWindowPathname("/wagent-window")).toBe(true);
    expect(isWagentWindowPathname("/wagent-window/intel")).toBe(true);
    expect(isWagentWindowPathname("/wagent-window/read/entry-1")).toBe(true);
    expect(isWagentWindowPathname("/wagent")).toBe(false);
    expect(isWagentWindowPathname("/library")).toBe(false);
  });

  it("detects standalone Wagent windows via desktopBridge role, pathname, or hash route", () => {
    vi.stubGlobal("window", {
      desktopBridge: { getWindowRole: () => "wagent" },
      location: { pathname: "/", hash: "" },
    });
    expect(isStandaloneWagentWindow()).toBe(true);

    vi.stubGlobal("window", {
      desktopBridge: { getWindowRole: () => "main" },
      location: { pathname: "/", hash: "#/wagent-window/intel" },
    });
    expect(isStandaloneWagentWindow()).toBe(true);

    vi.stubGlobal("window", {
      desktopBridge: { getWindowRole: () => "main" },
      location: { pathname: "/", hash: "#/" },
    });
    expect(isStandaloneWagentWindow()).toBe(false);
  });

  it("normalizes empty, relative, query-only, and full paths into /wagent-window/* routes", () => {
    expect(normalizeWagentWindowPath()).toBe(WAGENT_DEFAULT_SUBPATH);
    expect(normalizeWagentWindowPath("")).toBe(WAGENT_DEFAULT_SUBPATH);
    expect(normalizeWagentWindowPath("/wagent-window")).toBe(WAGENT_DEFAULT_SUBPATH);
    expect(normalizeWagentWindowPath("?drawer=wagent")).toBe("/wagent-window/intel?drawer=wagent");
    expect(normalizeWagentWindowPath("study")).toBe("/wagent-window/study");
    expect(normalizeWagentWindowPath("/read/abc")).toBe("/wagent-window/read/abc");
    expect(normalizeWagentWindowPath("/wagent-window/study?subject=ai")).toBe(
      "/wagent-window/study?subject=ai",
    );
  });

  it("delegates to desktopBridge.openWagentWindow when running inside Electron", async () => {
    const openSpy = vi.fn().mockResolvedValue({ opened: true });
    vi.stubGlobal("window", {
      desktopBridge: { openWagentWindow: openSpy },
      location: { pathname: "/" },
      open: vi.fn(),
    });

    const res = await openWagentWindow({ path: "study" });
    expect(res).toEqual({ opened: true });
    expect(openSpy).toHaveBeenCalledWith({ path: "/wagent-window/study" });
  });

  it("opens a named 'wagent' browser window on web when invoked from the main T3 Code window", async () => {
    const focusSpy = vi.fn();
    const windowOpenSpy = vi.fn().mockReturnValue({ focus: focusSpy });
    vi.stubGlobal("window", {
      location: { pathname: "/thread/123" },
      open: windowOpenSpy,
    });

    const res = await openWagentWindow({ path: "?drawer=wagent" });
    expect(res).toEqual({ opened: true });
    expect(windowOpenSpy).toHaveBeenCalledWith(
      "/wagent-window/intel?drawer=wagent",
      "wagent",
      expect.stringContaining("popup=yes"),
    );
    expect(focusSpy).toHaveBeenCalledOnce();
  });

  it("navigates in-place when already inside the standalone wagent window on web", async () => {
    const assignSpy = vi.fn();
    const windowOpenSpy = vi.fn();
    vi.stubGlobal("window", {
      location: { pathname: "/wagent-window/intel", assign: assignSpy },
      open: windowOpenSpy,
    });

    const res = await openWagentWindow({ path: "/wagent-window/study" });
    expect(res).toEqual({ opened: true });
    expect(assignSpy).toHaveBeenCalledWith("/wagent-window/study");
    expect(windowOpenSpy).not.toHaveBeenCalled();
  });
});

describe("WagentStatusDot status derivation", () => {
  const baseStatus: WagentStatusResult = {
    running: false,
    sessionId: "sess-1",
    activeRun: null,
    queuedRuns: [],
    recentRuns: [],
    pendingApprovals: [],
    exports: [],
    config: {
      workspace: "/tmp/workspace",
      model: { provider: "deepseek", id: "deepseek-chat", thinking: "medium" },
      kbUrl: "https://vps.example/wkb",
      kbDir: "/tmp/kb",
      confirmTimeoutSec: 300,
      telegramEnabled: false,
      allowedUserIds: [],
      proxy: "",
      agentDir: "/tmp/agent",
      hasTelegramBotToken: false,
      hasDeepseekApiKey: true,
      hasWkbToken: true,
    },
    telegramConnected: false,
    agentDirReady: true,
    kbDirReady: true,
  };

  it("prioritizes pending delete approvals as warn, active runs as sync, and failures as err", () => {
    expect(deriveWagentStatusFromServer(baseStatus)).toEqual({
      state: "ok",
      pendingApprovals: 0,
      activeTasks: 0,
    });

    expect(
      deriveWagentStatusFromServer({
        ...baseStatus,
        running: true,
      }).state,
    ).toBe("sync");

    expect(
      deriveWagentStatusFromServer({
        ...baseStatus,
        pendingApprovals: [
          {
            id: "a1",
            runId: "run-1",
            command: "rm old.md",
            reason: "Delete check",
            createdAt: "2026-11-30T00:00:00Z",
            expiresAt: "2026-11-30T00:05:00Z",
            status: "pending",
          },
        ],
      }),
    ).toEqual({
      state: "warn",
      pendingApprovals: 1,
      activeTasks: 0,
    });
  });

  it("falls back to cross-window broadcast state when live server query has not loaded", () => {
    const crossWindow: DesktopWagentStatusPayload = {
      state: "warn",
      pendingApprovals: 2,
      activeTasks: 1,
      updatedAt: "2026-11-30T00:00:00Z",
    };
    expect(deriveEffectiveWagentStatus(crossWindow, null)).toEqual({
      state: "warn",
      pendingApprovals: 2,
      activeTasks: 1,
    });
  });
});
