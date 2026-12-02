import { assert, describe, it } from "@effect/vitest";

import { normalizeWagentWindowRoute, resolveInitialWagentWindowBounds } from "./WagentWindow.ts";

describe("WagentWindow", () => {
  describe("normalizeWagentWindowRoute", () => {
    it("normalizes default, legacy library, and wagent drawer routes", () => {
      assert.equal(normalizeWagentWindowRoute(), "/wagent-window");
      assert.equal(normalizeWagentWindowRoute(""), "/wagent-window");
      assert.equal(normalizeWagentWindowRoute("/"), "/wagent-window");
      assert.equal(normalizeWagentWindowRoute("/wagent-window/intel"), "/wagent-window/intel");
      assert.equal(normalizeWagentWindowRoute("#/wagent-window/study"), "/wagent-window/study");
      assert.equal(normalizeWagentWindowRoute("/library"), "/wagent-window/study");
      assert.equal(
        normalizeWagentWindowRoute("/library/entry-123"),
        "/wagent-window/read/entry-123",
      );
      assert.equal(normalizeWagentWindowRoute("/wagent"), "/wagent-window?drawer=wagent");
      assert.equal(normalizeWagentWindowRoute("?drawer=wagent"), "/wagent-window?drawer=wagent");
    });
  });

  describe("resolveInitialWagentWindowBounds", () => {
    it("restores valid persisted bounds when they fit on a connected display", () => {
      const persisted = { x: 120, y: 80, width: 980, height: 760 };
      const resolved = resolveInitialWagentWindowBounds(
        persisted,
        { x: 0, y: 0, width: 1200, height: 800 },
        [{ x: 0, y: 0, width: 1920, height: 1080 }],
      );
      assert.deepEqual(resolved, persisted);
    });

    it("centers on a secondary display when available", () => {
      const resolved = resolveInitialWagentWindowBounds(
        null,
        { x: 40, y: 40, width: 1320, height: 860 },
        [
          { x: 0, y: 0, width: 1512, height: 982 },
          { x: 1512, y: 0, width: 2560, height: 1440 },
        ],
      );
      assert.deepEqual(resolved, {
        x: 2172,
        y: 300,
        width: 1240,
        height: 840,
      });
    });

    it("docks beside the main window when enough horizontal room remains on the same display", () => {
      const resolved = resolveInitialWagentWindowBounds(
        null,
        { x: 20, y: 40, width: 1100, height: 860 },
        [{ x: 0, y: 0, width: 2560, height: 1440 }],
      );
      assert.deepEqual(resolved, {
        x: 1132,
        y: 40,
        width: 1240,
        height: 860,
      });
    });

    it("cascades on a single narrow laptop display when main occupies most of the width", () => {
      const resolved = resolveInitialWagentWindowBounds(
        null,
        { x: 60, y: 40, width: 1320, height: 860 },
        [{ x: 0, y: 0, width: 1440, height: 900 }],
      );
      assert.deepEqual(resolved, {
        x: 136,
        y: 58,
        width: 1240,
        height: 840,
      });
    });
  });
});
