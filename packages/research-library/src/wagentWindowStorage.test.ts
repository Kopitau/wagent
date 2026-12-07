// @effect-diagnostics nodeBuiltinImport:off globalDate:off -- Non-Effect storage package unit tests use node fs/path and deterministic Date.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

import { describe, expect, it } from "vite-plus/test";

import {
  blobExistsOnDisk,
  buildMinimalEpubBuffer,
  extractEpubFromBuffer,
  openLibraryDatabase,
  publishStagedEpubBlob,
  stageEpubBlobFromStream,
} from "./server/libraryServer.ts";

describe("wagent window storage & EPUB extraction", () => {
  it("safely migrates a v4 database to v5 and preserves reading_positions", async () => {
    const tmpDir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "wagent-v4-mig-"));
    const dbPath = NodePath.join(tmpDir, "library.sqlite");
    try {
      const legacy = new NodeSqlite.DatabaseSync(dbPath);
      legacy.exec(`
        CREATE TABLE entries (
          rowid INTEGER PRIMARY KEY,
          id TEXT UNIQUE NOT NULL,
          kind TEXT NOT NULL,
          title TEXT NOT NULL,
          url TEXT UNIQUE,
          body TEXT NOT NULL,
          note TEXT NOT NULL,
          tags_json TEXT NOT NULL DEFAULT '[]',
          blob_sha256 TEXT,
          blob_bytes INTEGER,
          page_count INTEGER NOT NULL DEFAULT 0,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          revision INTEGER NOT NULL DEFAULT 1
        ) STRICT;
        CREATE TABLE reading_positions (
          entry_id TEXT PRIMARY KEY REFERENCES entries(id) ON DELETE CASCADE,
          physical_page INTEGER NOT NULL CHECK (physical_page >= 1),
          updated_at TEXT NOT NULL
        ) STRICT;
        INSERT INTO entries (id, kind, title, url, body, note, page_count, created_at, updated_at, revision)
        VALUES ('e1', 'note', 'Legacy Entry', NULL, 'Hello world', '', 5, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z', 1);
        INSERT INTO reading_positions (entry_id, physical_page, updated_at)
        VALUES ('e1', 3, '2026-01-01T00:00:00Z');
        PRAGMA user_version = 4;
      `);
      legacy.close();

      const db = openLibraryDatabase({ dbPath });
      try {
        const state1 = db.getReadingState("e1");
        expect(state1.physicalPage).toBe(3);
        expect(state1.locationJson).toBeNull();

        db.setReadingPosition("e1", 4, JSON.stringify({ offset: 420 }));
        const state2 = db.getReadingState("e1");
        expect(state2.physicalPage).toBe(4);
        expect(state2.locationJson).toBe(JSON.stringify({ offset: 420 }));
      } finally {
        db.close();
      }
    } finally {
      await NodeFSP.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("safely migrates a v5 database without intel_items.opened_at to v6", async () => {
    const tmpDir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "wagent-v5-mig-"));
    const dbPath = NodePath.join(tmpDir, "library.sqlite");
    try {
      const legacy = new NodeSqlite.DatabaseSync(dbPath);
      legacy.exec(`
        CREATE TABLE intel_items (
          id TEXT PRIMARY KEY,
          dedupe_key TEXT UNIQUE NOT NULL,
          portal_id TEXT NOT NULL,
          portal_name TEXT NOT NULL,
          category TEXT NOT NULL,
          title TEXT NOT NULL,
          url TEXT,
          author TEXT,
          published_at TEXT,
          fetched_at TEXT NOT NULL,
          raw_excerpt TEXT NOT NULL DEFAULT '',
          digest_bullets_json TEXT NOT NULL DEFAULT '[]',
          why_it_matters TEXT NOT NULL DEFAULT '',
          relevance_score REAL NOT NULL DEFAULT 0.5,
          matched_focus_json TEXT NOT NULL DEFAULT '[]',
          filtered_out INTEGER NOT NULL DEFAULT 0,
          filter_reason TEXT,
          saved_entry_id TEXT,
          saved_to_module_id TEXT,
          sent_to_t3_at TEXT,
          dismissed INTEGER NOT NULL DEFAULT 0
        ) STRICT;
        INSERT INTO intel_items (id, dedupe_key, portal_id, portal_name, category, title, fetched_at)
        VALUES ('item_legacy', 'legacy:1', 'p1', 'Portal 1', 'paper', 'Legacy Intel Item', '2026-12-01T00:00:00Z');
        PRAGMA user_version = 5;
      `);
      legacy.close();

      const db = openLibraryDatabase({ dbPath });
      try {
        const items = db.listIntelItems({ limit: 10 });
        expect(items).toHaveLength(1);
        expect(items[0]?.id).toBe("item_legacy");
        expect(items[0]?.openedAt).toBeNull();

        const opened = db.updateIntelItemState({ id: "item_legacy", markOpened: true });
        expect(opened.openedAt).toBeTruthy();
      } finally {
        db.close();
      }
    } finally {
      await NodeFSP.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("extracts EPUB chapters, stages/publishes .epub blobs, and returns chapters in reading state", async () => {
    const tmpDir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "wagent-epub-"));
    const blobsDir = NodePath.join(tmpDir, "blobs");
    try {
      const epubBuffer = buildMinimalEpubBuffer({
        title: "Designing Agent Harnesses",
        chapters: [
          {
            title: "Chapter 1: Tool Loops",
            html: "<p>Agents iterate over structured observations and tool calls.</p>",
          },
          {
            title: "Chapter 2: Memory & Retrieval",
            html: "<p>Unified DeepRead keeps highlights and notes anchored across formats.</p>",
          },
        ],
      });

      const extracted = extractEpubFromBuffer(epubBuffer);
      expect(extracted.title).toBe("Designing Agent Harnesses");
      expect(extracted.pageCount).toBe(2);
      expect(extracted.chapters).toHaveLength(2);
      expect(extracted.chapters[0]?.cfi).toBe("epubcfi(/6/2!)");
      expect(extracted.chapters[1]?.title).toBe("Chapter 2: Memory & Retrieval");

      async function* chunks() {
        yield epubBuffer;
      }
      const staged = await stageEpubBlobFromStream({ blobsDir, chunks: chunks() });
      const published = await publishStagedEpubBlob({ blobsDir, staged });
      expect(blobExistsOnDisk(blobsDir, published.sha256)).toBe(true);

      const db = openLibraryDatabase({ dbPath: ":memory:" });
      try {
        const entry = db.saveEntry({
          kind: "epub",
          title: extracted.title ?? "Book",
          body: extracted.body,
          pages: extracted.pages,
          chapters: extracted.chapters,
          pageCount: extracted.pageCount,
          blobSha256: published.sha256,
          blobBytes: published.bytes,
        });
        const state = db.getReadingState(entry.id);
        expect(state.chapters).toHaveLength(2);
        expect(state.pages).toHaveLength(2);
        db.setReadingPosition(
          entry.id,
          2,
          JSON.stringify({ cfi: "epubcfi(/6/4!)", chapterIndex: 2 }),
        );
        expect(db.getReadingState(entry.id).locationJson).toContain("epubcfi(/6/4!)");
      } finally {
        db.close();
      }
    } finally {
      await NodeFSP.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("manages Study hierarchy with unfiled entries and Intel profile revisioning", () => {
    const db = openLibraryDatabase({ dbPath: ":memory:" });
    try {
      const e1 = db.saveEntry({ kind: "note", title: "Paper A", body: "Alpha" });
      const e2 = db.saveEntry({ kind: "note", title: "Unfiled Article", body: "Beta" });

      const subject = db.upsertStudySubject({
        name: "Agent Systems",
        icon: "🤖",
        goal: "Master multi-window harnesses",
      });
      const plan = db.upsertStudyPlan({
        subjectId: subject.id,
        name: "2026 Q4 Plan",
        mode: "plan",
      });
      const mod = db.upsertStudyModule({
        planId: plan.id,
        name: "Eval & Benchmarks",
        goal: "Understand SWE-bench failure modes",
      });
      const item = db.upsertStudyItemRecord({
        moduleId: mod.id,
        entryId: e1.id,
        addedFrom: "intel",
      });

      const tree = db.listStudyTree();
      expect(tree.subjects).toHaveLength(1);
      expect(tree.plans[0]?.mode).toBe("plan");
      expect(tree.items).toHaveLength(1);
      expect(tree.items[0]?.id).toBe(item.id);
      expect(tree.unfiledEntries.map((e) => e.id)).toEqual([e2.id]);

      const updated = db.updateStudyItemRecord({ id: item.id, status: "done" });
      expect(updated.progressPct).toBe(100);

      // Intel profile & director patch lifecycle
      const initialProfile = db.getIntelProfile();
      expect(initialProfile.revision).toBe(1);
      expect(db.listIntelPortals().length).toBeGreaterThanOrEqual(4);

      const proposalMsg = db.appendIntelDirectorMessage({
        role: "assistant",
        content: "已为您生成采编调整草案。",
        proposedPatch: {
          summary: "聚焦 Browser-Use 评测并切换为五点速览",
          addFocus: [
            { id: "focus-browser", label: "Browser-Use Eval", weight: 1, expiresAt: null },
          ],
          digestFormatPatch: { style: "5_bullets" },
        },
      });
      expect(proposalMsg.patchStatus).toBe("pending");

      const applied = db.applyIntelProfilePatch({
        baseRevision: 1,
        patch: proposalMsg.proposedPatch!,
        messageId: proposalMsg.id,
      });
      expect(applied.profile.revision).toBe(2);
      expect(applied.profile.digestFormat.style).toBe("5_bullets");
      expect(applied.updatedMessage?.patchStatus).toBe("applied");
      expect(applied.updatedMessage?.resultingRevision).toBe(2);

      const rolledBack = db.rollbackIntelProfile(1);
      expect(rolledBack.profile.revision).toBe(3);
      expect(rolledBack.profile.digestFormat.style).toBe("3_sentence_summary");
    } finally {
      db.close();
    }
  });
});
