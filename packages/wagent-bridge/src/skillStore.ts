// @effect-diagnostics nodeBuiltinImport:off globalDate:off -- Pure non-Effect per-Bot SkillStore with O_NOFOLLOW pinned containment, SHA-256 expectedHash CAS, draft proposal isolation, and bounded prompt injection.
import * as NodeCrypto from "node:crypto";
import * as NodePath from "node:path";

import { FileWriteQueue } from "./atomicFs.ts";
import { WagentBridgeError } from "./errors.ts";
import {
  DEFAULT_MEMORY_STORE_FS_OPS,
  deleteRegularFileInPinnedDir,
  openPinnedDirChain,
  readRegularFileInPinnedDir,
  sha256HexUtf8,
  writeRegularFileInPinnedDir,
  type MemoryStoreFsOps,
} from "./memoryStore.ts";
import { validateSafeEntityId } from "./secretKeys.ts";

export const SKILL_CONTENT_MAX_BYTES = 16 * 1024;
export const SKILLS_INJECTION_MAX_BYTES = 24 * 1024;
export const MAX_ACTIVE_SKILLS_PER_BOT = 32;
export const MAX_PENDING_SKILL_PROPOSALS_PER_BOT = 20;
const MAX_HISTORY_PROPOSALS_PER_BOT = 50;
const SKILL_INDEX_MAX_BYTES = 512 * 1024;
const SKILL_PROPOSALS_MAX_BYTES = 2 * 1024 * 1024;

export type SkillProposalStatus = "pending" | "approved" | "rejected";

export interface BotSkillRecord {
  readonly id: string;
  readonly botId: string;
  readonly name: string;
  readonly description: string;
  readonly triggerHint?: string | undefined;
  readonly enabled: boolean;
  readonly content: string;
  readonly contentHash: string;
  readonly bytes: number;
  readonly sourceProposalId?: string | undefined;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface BotSkillProposalRecord {
  readonly id: string;
  readonly botId: string;
  readonly skillId: string;
  readonly name: string;
  readonly description: string;
  readonly triggerHint?: string | undefined;
  readonly content: string;
  readonly contentHash: string;
  readonly bytes: number;
  readonly rationale?: string | undefined;
  readonly proposedByRunId: string;
  readonly proposedFromTaintedRun: boolean;
  readonly status: SkillProposalStatus;
  readonly rejectionReason?: string | undefined;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly reviewedAt?: string | undefined;
}

interface StoredSkillMeta {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly triggerHint?: string | undefined;
  readonly enabled: boolean;
  readonly contentHash: string;
  readonly bytes: number;
  readonly sourceProposalId?: string | undefined;
  readonly createdAt: string;
  readonly updatedAt: string;
}

interface StoredSkillsIndexFile {
  readonly version: 1;
  readonly botId: string;
  readonly revision: number;
  readonly skills: ReadonlyArray<StoredSkillMeta>;
  readonly updatedAt: string;
}

interface StoredSkillProposalsFile {
  readonly version: 1;
  readonly botId: string;
  readonly proposals: ReadonlyArray<BotSkillProposalRecord>;
  readonly updatedAt: string;
}

export interface BotSkillsSnapshot {
  readonly botId: string;
  readonly revision: number;
  readonly skills: ReadonlyArray<BotSkillRecord>;
  readonly proposals: ReadonlyArray<BotSkillProposalRecord>;
}

export interface SkillStoreOptions {
  readonly stateDir: string;
  readonly writeQueue?: FileWriteQueue | undefined;
  readonly fsOps?: MemoryStoreFsOps | undefined;
  readonly now?: (() => Date) | undefined;
}

function normalizeSkillField(raw: string, label: string, maxLength: number, required: true): string;
function normalizeSkillField(
  raw: string | undefined,
  label: string,
  maxLength: number,
  required: false,
): string | undefined;
function normalizeSkillField(
  raw: string | undefined,
  label: string,
  maxLength: number,
  required: boolean,
): string | undefined {
  if (raw === undefined) {
    if (required) {
      throw new WagentBridgeError("validation", `${label} is required.`);
    }
    return undefined;
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    if (required) {
      throw new WagentBridgeError("validation", `${label} must not be empty.`);
    }
    return undefined;
  }
  if (trimmed.length > maxLength) {
    throw new WagentBridgeError("validation", `${label} must be at most ${maxLength} characters.`);
  }
  return trimmed;
}

function normalizeSkillContent(raw: string): { readonly content: string; readonly bytes: number } {
  const normalized = raw.replaceAll("\r\n", "\n").trim();
  if (normalized.length === 0) {
    throw new WagentBridgeError("validation", "Skill content must not be empty.");
  }
  const bytes = Buffer.byteLength(normalized, "utf8");
  if (bytes > SKILL_CONTENT_MAX_BYTES) {
    throw new WagentBridgeError(
      "validation",
      `Skill content exceeds maximum allowed size of ${SKILL_CONTENT_MAX_BYTES} bytes (got ${bytes}).`,
    );
  }
  return { content: normalized, bytes };
}

function escapeSkillAttr(text: string): string {
  return text
    .replaceAll(/[\r\n\t]+/gu, " ")
    .replaceAll("&", "&amp;")
    .replaceAll('"', "&quot;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

function escapeSkillFrameClosingTags(text: string): string {
  return text
    .replace(/<\/\s*wagent_bot_skills\s*>/giu, "&lt;/wagent_bot_skills&gt;")
    .replace(/<\/\s*skill\s*>/giu, "&lt;/skill&gt;");
}

function sliceUtf8ByCodePoints(text: string, maxBytes: number): string {
  if (maxBytes <= 0 || text.length === 0) return "";
  if (Buffer.byteLength(text, "utf8") <= maxBytes) return text;
  let used = 0;
  let endIndex = 0;
  for (const cp of text) {
    const cpBytes = Buffer.byteLength(cp, "utf8");
    if (used + cpBytes > maxBytes) break;
    used += cpBytes;
    endIndex += cp.length;
  }
  return text.slice(0, endIndex);
}

export class SkillStore {
  readonly #botsRootDir: string;
  readonly #writeQueue: FileWriteQueue;
  readonly #fsOps: MemoryStoreFsOps;
  readonly #now: () => Date;

  constructor(options: SkillStoreOptions) {
    this.#botsRootDir = NodePath.join(NodePath.resolve(options.stateDir), "bots");
    this.#writeQueue = options.writeQueue ?? new FileWriteQueue();
    this.#fsOps = options.fsOps ?? DEFAULT_MEMORY_STORE_FS_OPS;
    this.#now = options.now ?? (() => new Date());
  }

  #botLockKey(botId: string): string {
    return NodePath.join(this.#botsRootDir, botId, "skills", "index.json");
  }

  async #readIndexLocked(botId: string): Promise<StoredSkillsIndexFile> {
    const chain = await openPinnedDirChain(this.#fsOps, this.#botsRootDir, [botId, "skills"], {
      createMissingDirs: false,
    });
    if (!chain) {
      return {
        version: 1,
        botId,
        revision: 0,
        skills: [],
        updatedAt: this.#now().toISOString(),
      };
    }
    try {
      const doc = await readRegularFileInPinnedDir(
        this.#fsOps,
        chain,
        "index.json",
        SKILL_INDEX_MAX_BYTES,
      );
      if (!doc.exists) {
        return {
          version: 1,
          botId,
          revision: 0,
          skills: [],
          updatedAt: this.#now().toISOString(),
        };
      }
      const parsed = JSON.parse(doc.content) as Partial<StoredSkillsIndexFile>;
      const revision =
        typeof parsed.revision === "number" && Number.isInteger(parsed.revision)
          ? Math.max(0, parsed.revision)
          : 0;
      const skills = Array.isArray(parsed.skills)
        ? parsed.skills.filter(
            (item): item is StoredSkillMeta =>
              Boolean(item) &&
              typeof item === "object" &&
              typeof item.id === "string" &&
              typeof item.name === "string" &&
              typeof item.description === "string" &&
              typeof item.enabled === "boolean" &&
              typeof item.contentHash === "string",
          )
        : [];
      return {
        version: 1,
        botId,
        revision,
        skills,
        updatedAt:
          typeof parsed.updatedAt === "string" ? parsed.updatedAt : this.#now().toISOString(),
      };
    } catch (error) {
      if (error instanceof WagentBridgeError) throw error;
      throw new WagentBridgeError(
        "runtime_failed",
        `Failed to read skills index for Bot '${botId}': ${error instanceof Error ? error.message : String(error)}`,
      );
    } finally {
      await chain.close();
    }
  }

  async #writeIndexLocked(botId: string, index: StoredSkillsIndexFile): Promise<void> {
    const chain = await openPinnedDirChain(this.#fsOps, this.#botsRootDir, [botId, "skills"], {
      createMissingDirs: true,
    });
    if (!chain) {
      throw new WagentBridgeError(
        "runtime_failed",
        `Failed to open skills directory for '${botId}'.`,
      );
    }
    try {
      await writeRegularFileInPinnedDir({
        fsOps: this.#fsOps,
        chain,
        fileName: "index.json",
        content: `${JSON.stringify(index, null, 2)}\n`,
        maxBytes: SKILL_INDEX_MAX_BYTES,
      });
    } finally {
      await chain.close();
    }
  }

  async #readProposalsLocked(botId: string): Promise<StoredSkillProposalsFile> {
    const chain = await openPinnedDirChain(this.#fsOps, this.#botsRootDir, [botId, "skills"], {
      createMissingDirs: false,
    });
    if (!chain) {
      return {
        version: 1,
        botId,
        proposals: [],
        updatedAt: this.#now().toISOString(),
      };
    }
    try {
      const doc = await readRegularFileInPinnedDir(
        this.#fsOps,
        chain,
        "proposals.json",
        SKILL_PROPOSALS_MAX_BYTES,
      );
      if (!doc.exists) {
        return {
          version: 1,
          botId,
          proposals: [],
          updatedAt: this.#now().toISOString(),
        };
      }
      const parsed = JSON.parse(doc.content) as Partial<StoredSkillProposalsFile>;
      const proposals = Array.isArray(parsed.proposals)
        ? parsed.proposals.filter(
            (item): item is BotSkillProposalRecord =>
              Boolean(item) &&
              typeof item === "object" &&
              typeof item.id === "string" &&
              typeof item.skillId === "string" &&
              typeof item.content === "string" &&
              typeof item.contentHash === "string" &&
              (item.status === "pending" ||
                item.status === "approved" ||
                item.status === "rejected"),
          )
        : [];
      return {
        version: 1,
        botId,
        proposals,
        updatedAt:
          typeof parsed.updatedAt === "string" ? parsed.updatedAt : this.#now().toISOString(),
      };
    } catch (error) {
      if (error instanceof WagentBridgeError) throw error;
      throw new WagentBridgeError(
        "runtime_failed",
        `Failed to read skill proposals for Bot '${botId}': ${error instanceof Error ? error.message : String(error)}`,
      );
    } finally {
      await chain.close();
    }
  }

  async #writeProposalsLocked(botId: string, file: StoredSkillProposalsFile): Promise<void> {
    const chain = await openPinnedDirChain(this.#fsOps, this.#botsRootDir, [botId, "skills"], {
      createMissingDirs: true,
    });
    if (!chain) {
      throw new WagentBridgeError(
        "runtime_failed",
        `Failed to open skills directory for '${botId}'.`,
      );
    }
    try {
      await writeRegularFileInPinnedDir({
        fsOps: this.#fsOps,
        chain,
        fileName: "proposals.json",
        content: `${JSON.stringify(file, null, 2)}\n`,
        maxBytes: SKILL_PROPOSALS_MAX_BYTES,
      });
    } finally {
      await chain.close();
    }
  }

  async #readActiveSkillContentLocked(
    botId: string,
    skillId: string,
  ): Promise<{ readonly content: string; readonly hash: string; readonly bytes: number } | null> {
    const validSkillId = validateSafeEntityId(skillId, "Skill ID");
    const chain = await openPinnedDirChain(
      this.#fsOps,
      this.#botsRootDir,
      [botId, "skills", "active"],
      { createMissingDirs: false },
    );
    if (!chain) return null;
    try {
      const doc = await readRegularFileInPinnedDir(
        this.#fsOps,
        chain,
        `${validSkillId}.md`,
        SKILL_CONTENT_MAX_BYTES,
      );
      if (!doc.exists) return null;
      return { content: doc.content, hash: doc.hash, bytes: doc.bytes };
    } finally {
      await chain.close();
    }
  }

  async #writeActiveSkillContentLocked(
    botId: string,
    skillId: string,
    content: string,
  ): Promise<{ readonly hash: string; readonly bytes: number }> {
    const validSkillId = validateSafeEntityId(skillId, "Skill ID");
    const chain = await openPinnedDirChain(
      this.#fsOps,
      this.#botsRootDir,
      [botId, "skills", "active"],
      { createMissingDirs: true },
    );
    if (!chain) {
      throw new WagentBridgeError(
        "runtime_failed",
        `Failed to initialize active skills directory for '${botId}'.`,
      );
    }
    try {
      const written = await writeRegularFileInPinnedDir({
        fsOps: this.#fsOps,
        chain,
        fileName: `${validSkillId}.md`,
        content,
        maxBytes: SKILL_CONTENT_MAX_BYTES,
      });
      return { hash: written.hash, bytes: written.bytes };
    } finally {
      await chain.close();
    }
  }

  async #deleteActiveSkillContentLocked(botId: string, skillId: string): Promise<void> {
    const validSkillId = validateSafeEntityId(skillId, "Skill ID");
    const chain = await openPinnedDirChain(
      this.#fsOps,
      this.#botsRootDir,
      [botId, "skills", "active"],
      { createMissingDirs: false },
    );
    if (!chain) return;
    try {
      await deleteRegularFileInPinnedDir({
        fsOps: this.#fsOps,
        chain,
        fileName: `${validSkillId}.md`,
      });
    } finally {
      await chain.close();
    }
  }

  async listBotSkills(botId: string): Promise<BotSkillsSnapshot> {
    const validBotId = validateSafeEntityId(botId, "Bot ID");
    return await this.#writeQueue.enqueue(this.#botLockKey(validBotId), async () => {
      const index = await this.#readIndexLocked(validBotId);
      const proposalsFile = await this.#readProposalsLocked(validBotId);
      const skills: Array<BotSkillRecord> = [];
      for (const meta of index.skills) {
        const doc = await this.#readActiveSkillContentLocked(validBotId, meta.id);
        if (!doc) continue;
        skills.push({
          id: meta.id,
          botId: validBotId,
          name: meta.name,
          description: meta.description,
          ...(meta.triggerHint ? { triggerHint: meta.triggerHint } : {}),
          enabled: meta.enabled,
          content: doc.content,
          contentHash: doc.hash,
          bytes: doc.bytes,
          ...(meta.sourceProposalId ? { sourceProposalId: meta.sourceProposalId } : {}),
          createdAt: meta.createdAt,
          updatedAt: meta.updatedAt,
        });
      }
      skills.sort((a, b) => a.id.localeCompare(b.id));
      const proposals = [...proposalsFile.proposals].toSorted((a, b) => {
        if (a.status === "pending" && b.status !== "pending") return -1;
        if (b.status === "pending" && a.status !== "pending") return 1;
        return b.createdAt.localeCompare(a.createdAt);
      });
      return {
        botId: validBotId,
        revision: index.revision,
        skills,
        proposals,
      };
    });
  }

  /**
   * Creates a strictly inert draft skill proposal. Never writes to active skills or alters prompts
   * until the Owner explicitly approves it via `reviewProposal()` with matching `expectedHash`.
   */
  async proposeSkill(input: {
    readonly botId: string;
    readonly skillId: string;
    readonly name: string;
    readonly description: string;
    readonly triggerHint?: string | undefined;
    readonly content: string;
    readonly rationale?: string | undefined;
    readonly proposedByRunId: string;
    readonly proposedFromTaintedRun: boolean;
  }): Promise<BotSkillProposalRecord> {
    const validBotId = validateSafeEntityId(input.botId, "Bot ID");
    const validSkillId = validateSafeEntityId(input.skillId, "Skill ID");
    const name = normalizeSkillField(input.name, "Skill name", 80, true);
    const description = normalizeSkillField(input.description, "Skill description", 240, true);
    const triggerHint = normalizeSkillField(input.triggerHint, "Skill triggerHint", 240, false);
    const rationale = normalizeSkillField(input.rationale, "Skill rationale", 500, false);
    const { content, bytes } = normalizeSkillContent(input.content);
    const contentHash = sha256HexUtf8(content);
    const proposedByRunId = normalizeSkillField(
      input.proposedByRunId,
      "proposedByRunId",
      128,
      true,
    );

    return await this.#writeQueue.enqueue(this.#botLockKey(validBotId), async () => {
      const proposalsFile = await this.#readProposalsLocked(validBotId);
      const pendingCount = proposalsFile.proposals.filter((p) => p.status === "pending").length;
      if (pendingCount >= MAX_PENDING_SKILL_PROPOSALS_PER_BOT) {
        throw new WagentBridgeError(
          "validation",
          `Bot '${validBotId}' already has ${MAX_PENDING_SKILL_PROPOSALS_PER_BOT} pending skill proposals. Review existing drafts first.`,
        );
      }

      const nowIso = this.#now().toISOString();
      const proposal: BotSkillProposalRecord = {
        id: `sp_${NodeCrypto.randomUUID().replaceAll("-", "").slice(0, 16)}`,
        botId: validBotId,
        skillId: validSkillId,
        name,
        description,
        ...(triggerHint ? { triggerHint } : {}),
        content,
        contentHash,
        bytes,
        ...(rationale ? { rationale } : {}),
        proposedByRunId,
        proposedFromTaintedRun: input.proposedFromTaintedRun === true,
        status: "pending",
        createdAt: nowIso,
        updatedAt: nowIso,
      };

      const pending = proposalsFile.proposals.filter((p) => p.status === "pending");
      const history = proposalsFile.proposals
        .filter((p) => p.status !== "pending")
        .toSorted((a, b) => b.updatedAt.localeCompare(a.updatedAt))
        .slice(0, MAX_HISTORY_PROPOSALS_PER_BOT);

      await this.#writeProposalsLocked(validBotId, {
        version: 1,
        botId: validBotId,
        proposals: [proposal, ...pending, ...history],
        updatedAt: nowIso,
      });

      return proposal;
    });
  }

  /**
   * Owner-only review decision on a pending skill draft. Requires `expectedHash` CAS matching the
   * proposal's exact `contentHash` to prevent TOCTOU approval of unreviewed content.
   */
  async reviewProposal(input: {
    readonly botId: string;
    readonly proposalId: string;
    readonly decision: "approve" | "reject";
    readonly expectedHash: string;
    readonly editedName?: string | undefined;
    readonly editedDescription?: string | undefined;
    readonly editedTriggerHint?: string | undefined;
    readonly editedContent?: string | undefined;
    readonly rejectionReason?: string | undefined;
  }): Promise<{
    readonly revision: number;
    readonly proposal: BotSkillProposalRecord;
    readonly skill?: BotSkillRecord | undefined;
  }> {
    const validBotId = validateSafeEntityId(input.botId, "Bot ID");
    const proposalId = normalizeSkillField(input.proposalId, "proposalId", 128, true);
    const expectedHash = input.expectedHash.trim().toLowerCase();
    if (!expectedHash) {
      throw new WagentBridgeError(
        "validation",
        "expectedHash is required to review a skill proposal.",
      );
    }

    return await this.#writeQueue.enqueue(this.#botLockKey(validBotId), async () => {
      const proposalsFile = await this.#readProposalsLocked(validBotId);
      const idx = proposalsFile.proposals.findIndex((p) => p.id === proposalId);
      if (idx === -1) {
        throw new WagentBridgeError(
          "validation",
          `Skill proposal '${proposalId}' not found for Bot '${validBotId}'.`,
        );
      }
      const existing = proposalsFile.proposals[idx]!;
      if (existing.status !== "pending") {
        throw new WagentBridgeError(
          "validation",
          `Skill proposal '${proposalId}' was already ${existing.status}.`,
        );
      }
      if (existing.contentHash.toLowerCase() !== expectedHash) {
        throw new WagentBridgeError(
          "validation",
          `Conflict reviewing skill proposal '${proposalId}': contentHash mismatch. Reload and retry.`,
        );
      }

      const nowIso = this.#now().toISOString();
      const index = await this.#readIndexLocked(validBotId);

      if (input.decision === "reject") {
        const rejectionReason = normalizeSkillField(
          input.rejectionReason,
          "rejectionReason",
          500,
          false,
        );
        const updatedProposal: BotSkillProposalRecord = {
          ...existing,
          status: "rejected",
          ...(rejectionReason ? { rejectionReason } : {}),
          updatedAt: nowIso,
          reviewedAt: nowIso,
        };
        const nextProposals = [...proposalsFile.proposals];
        nextProposals[idx] = updatedProposal;
        await this.#writeProposalsLocked(validBotId, {
          version: 1,
          botId: validBotId,
          proposals: nextProposals,
          updatedAt: nowIso,
        });
        return {
          revision: index.revision,
          proposal: updatedProposal,
        };
      }

      const finalName =
        input.editedName !== undefined
          ? normalizeSkillField(input.editedName, "Skill name", 80, true)
          : existing.name;
      const finalDescription =
        input.editedDescription !== undefined
          ? normalizeSkillField(input.editedDescription, "Skill description", 240, true)
          : existing.description;
      const finalTriggerHint =
        input.editedTriggerHint !== undefined
          ? normalizeSkillField(input.editedTriggerHint, "Skill triggerHint", 240, false)
          : existing.triggerHint;
      const { content: finalContent } =
        input.editedContent !== undefined
          ? normalizeSkillContent(input.editedContent)
          : normalizeSkillContent(existing.content);

      const existingSkillIdx = index.skills.findIndex((s) => s.id === existing.skillId);
      if (existingSkillIdx === -1 && index.skills.length >= MAX_ACTIVE_SKILLS_PER_BOT) {
        throw new WagentBridgeError(
          "validation",
          `Bot '${validBotId}' already has the maximum of ${MAX_ACTIVE_SKILLS_PER_BOT} active skills.`,
        );
      }

      const written = await this.#writeActiveSkillContentLocked(
        validBotId,
        existing.skillId,
        finalContent,
      );
      const createdAt = existingSkillIdx >= 0 ? index.skills[existingSkillIdx]!.createdAt : nowIso;
      const nextMeta: StoredSkillMeta = {
        id: existing.skillId,
        name: finalName,
        description: finalDescription,
        ...(finalTriggerHint ? { triggerHint: finalTriggerHint } : {}),
        enabled: true,
        contentHash: written.hash,
        bytes: written.bytes,
        sourceProposalId: existing.id,
        createdAt,
        updatedAt: nowIso,
      };
      const nextSkills = [...index.skills];
      if (existingSkillIdx >= 0) {
        nextSkills[existingSkillIdx] = nextMeta;
      } else {
        nextSkills.push(nextMeta);
      }
      const nextRevision = index.revision + 1;
      await this.#writeIndexLocked(validBotId, {
        version: 1,
        botId: validBotId,
        revision: nextRevision,
        skills: nextSkills,
        updatedAt: nowIso,
      });

      const updatedProposal: BotSkillProposalRecord = {
        ...existing,
        name: finalName,
        description: finalDescription,
        ...(finalTriggerHint ? { triggerHint: finalTriggerHint } : {}),
        content: finalContent,
        contentHash: written.hash,
        bytes: written.bytes,
        status: "approved",
        updatedAt: nowIso,
        reviewedAt: nowIso,
      };
      const nextProposals = [...proposalsFile.proposals];
      nextProposals[idx] = updatedProposal;
      await this.#writeProposalsLocked(validBotId, {
        version: 1,
        botId: validBotId,
        proposals: nextProposals,
        updatedAt: nowIso,
      });

      return {
        revision: nextRevision,
        proposal: updatedProposal,
        skill: {
          ...nextMeta,
          botId: validBotId,
          content: finalContent,
        },
      };
    });
  }

  /**
   * Owner-only direct create/edit/toggle of an active skill.
   */
  async upsertSkill(input: {
    readonly botId: string;
    readonly skillId: string;
    readonly expectedRevision?: number | undefined;
    readonly expectedHash?: string | undefined;
    readonly name: string;
    readonly description: string;
    readonly triggerHint?: string | undefined;
    readonly content: string;
    readonly enabled?: boolean | undefined;
  }): Promise<{ readonly revision: number; readonly skill: BotSkillRecord }> {
    const validBotId = validateSafeEntityId(input.botId, "Bot ID");
    const validSkillId = validateSafeEntityId(input.skillId, "Skill ID");
    const name = normalizeSkillField(input.name, "Skill name", 80, true);
    const description = normalizeSkillField(input.description, "Skill description", 240, true);
    const triggerHint = normalizeSkillField(input.triggerHint, "Skill triggerHint", 240, false);
    const { content } = normalizeSkillContent(input.content);

    return await this.#writeQueue.enqueue(this.#botLockKey(validBotId), async () => {
      const index = await this.#readIndexLocked(validBotId);
      if (input.expectedRevision !== undefined && input.expectedRevision !== index.revision) {
        throw new WagentBridgeError(
          "validation",
          `Skills revision mismatch for Bot '${validBotId}' (expected ${input.expectedRevision}, current ${index.revision}).`,
        );
      }

      const existingIdx = index.skills.findIndex((s) => s.id === validSkillId);
      if (existingIdx === -1 && index.skills.length >= MAX_ACTIVE_SKILLS_PER_BOT) {
        throw new WagentBridgeError(
          "validation",
          `Bot '${validBotId}' already has the maximum of ${MAX_ACTIVE_SKILLS_PER_BOT} active skills.`,
        );
      }
      if (input.expectedHash !== undefined) {
        const currentDoc = await this.#readActiveSkillContentLocked(validBotId, validSkillId);
        const currentHash = currentDoc ? currentDoc.hash : sha256HexUtf8("");
        if (input.expectedHash.trim().toLowerCase() !== currentHash) {
          throw new WagentBridgeError(
            "validation",
            `Conflict updating skill '${validSkillId}': content changed concurrently (expectedHash mismatch).`,
          );
        }
      }

      const nowIso = this.#now().toISOString();
      const written = await this.#writeActiveSkillContentLocked(validBotId, validSkillId, content);
      const existing = existingIdx >= 0 ? index.skills[existingIdx] : undefined;
      const nextMeta: StoredSkillMeta = {
        id: validSkillId,
        name,
        description,
        ...(triggerHint ? { triggerHint } : {}),
        enabled: input.enabled ?? existing?.enabled ?? true,
        contentHash: written.hash,
        bytes: written.bytes,
        ...(existing?.sourceProposalId ? { sourceProposalId: existing.sourceProposalId } : {}),
        createdAt: existing?.createdAt ?? nowIso,
        updatedAt: nowIso,
      };
      const nextSkills = [...index.skills];
      if (existingIdx >= 0) {
        nextSkills[existingIdx] = nextMeta;
      } else {
        nextSkills.push(nextMeta);
      }
      const nextRevision = index.revision + 1;
      await this.#writeIndexLocked(validBotId, {
        version: 1,
        botId: validBotId,
        revision: nextRevision,
        skills: nextSkills,
        updatedAt: nowIso,
      });
      return {
        revision: nextRevision,
        skill: {
          ...nextMeta,
          botId: validBotId,
          content,
        },
      };
    });
  }

  async deleteSkill(input: {
    readonly botId: string;
    readonly skillId: string;
    readonly expectedRevision?: number | undefined;
  }): Promise<{ readonly revision: number; readonly deleted: boolean }> {
    const validBotId = validateSafeEntityId(input.botId, "Bot ID");
    const validSkillId = validateSafeEntityId(input.skillId, "Skill ID");

    return await this.#writeQueue.enqueue(this.#botLockKey(validBotId), async () => {
      const index = await this.#readIndexLocked(validBotId);
      if (input.expectedRevision !== undefined && input.expectedRevision !== index.revision) {
        throw new WagentBridgeError(
          "validation",
          `Skills revision mismatch for Bot '${validBotId}' (expected ${input.expectedRevision}, current ${index.revision}).`,
        );
      }
      const existingIdx = index.skills.findIndex((s) => s.id === validSkillId);
      await this.#deleteActiveSkillContentLocked(validBotId, validSkillId);
      if (existingIdx === -1) {
        return { revision: index.revision, deleted: false };
      }
      const nextSkills = index.skills.filter((s) => s.id !== validSkillId);
      const nextRevision = index.revision + 1;
      await this.#writeIndexLocked(validBotId, {
        version: 1,
        botId: validBotId,
        revision: nextRevision,
        skills: nextSkills,
        updatedAt: this.#now().toISOString(),
      });
      return { revision: nextRevision, deleted: true };
    });
  }

  /**
   * Builds the bounded `<wagent_bot_skills>` prompt block strictly from Owner-confirmed,
   * enabled active skills. Pending or rejected proposals are NEVER read or injected here.
   */
  async buildSkillsInjectionBlock(botId: string): Promise<string | null> {
    const validBotId = validateSafeEntityId(botId, "Bot ID");
    return await this.#writeQueue.enqueue(this.#botLockKey(validBotId), async () => {
      const index = await this.#readIndexLocked(validBotId);
      const enabledMetas = index.skills
        .filter((s) => s.enabled)
        .toSorted((a, b) => a.id.localeCompare(b.id));
      if (enabledMetas.length === 0) return null;

      const header =
        "[Wagent Bot: Owner-confirmed skills below. Follow them when their trigger/description matches the task.]\n<wagent_bot_skills>\n";
      const footer = "\n</wagent_bot_skills>";
      const overheadBytes = Buffer.byteLength(header, "utf8") + Buffer.byteLength(footer, "utf8");
      let remainingBytes = Math.max(0, SKILLS_INJECTION_MAX_BYTES - overheadBytes);

      const sections: Array<string> = [];
      for (const meta of enabledMetas) {
        if (remainingBytes < 64) break;
        const doc = await this.#readActiveSkillContentLocked(validBotId, meta.id);
        if (!doc || !doc.content.trim()) continue;
        const escapedContent = escapeSkillFrameClosingTags(doc.content.trim());
        const escapedDescription = escapeSkillFrameClosingTags(meta.description);
        const triggerAttr = meta.triggerHint
          ? ` trigger="${escapeSkillAttr(meta.triggerHint)}"`
          : "";
        const openTag = `<skill id="${escapeSkillAttr(meta.id)}" name="${escapeSkillAttr(meta.name)}"${triggerAttr}>\nDescription: ${escapedDescription}\n`;
        const closeTag = "\n</skill>";
        const tagBytes = Buffer.byteLength(openTag, "utf8") + Buffer.byteLength(closeTag, "utf8");
        const separatorBytes = sections.length > 0 ? 1 : 0;
        if (tagBytes + separatorBytes >= remainingBytes) break;

        const bodyBudget = remainingBytes - tagBytes - separatorBytes;
        const bodyText =
          Buffer.byteLength(escapedContent, "utf8") <= bodyBudget
            ? escapedContent
            : `${sliceUtf8ByCodePoints(escapedContent, Math.max(0, bodyBudget - 15))}\n...[truncated]`;
        const section = `${openTag}${bodyText}${closeTag}`;
        sections.push(section);
        remainingBytes -= Buffer.byteLength(section, "utf8") + separatorBytes;
      }

      if (sections.length === 0) return null;
      return `${header}${sections.join("\n")}${footer}`;
    });
  }
}
