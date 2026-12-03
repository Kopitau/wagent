// @effect-diagnostics globalTimers:off -- Pure non-Effect BotToolCore enforces tool policy, timeouts, and UTF-8 untrusted output framing.
import { WagentBridgeError } from "./errors.ts";
import { validateSafeEntityId } from "./secretKeys.ts";
import { SKILL_CONTENT_MAX_BYTES } from "./skillStore.ts";

export type BotToolPreset = "research" | "full";

export type BotTrustLevel = "owner" | "paired" | "group" | "subrun";

export type BotToolName =
  | "library_search"
  | "library_read"
  | "intel_get_brief"
  | "convert_to_doc"
  | "send_file"
  | "append_daily_note"
  | "ask_user"
  | "propose_skill"
  | "bot_handoff";

/** Control-plane tools strictly stripped from isolated handoffs and GroupRoom turns. */
export const CONTROL_PLANE_BOT_TOOLS: ReadonlySet<BotToolName> = new Set<BotToolName>([
  "send_file",
  "append_daily_note",
  "ask_user",
  "propose_skill",
]);

/** Non-control-plane tools permitted inside isolated bot_handoff subruns (subject to caller ∩ target intersection). */
export const HANDOFF_SAFE_DATA_TOOLS: ReadonlySet<BotToolName> = new Set<BotToolName>([
  "library_search",
  "library_read",
  "intel_get_brief",
  "convert_to_doc",
  "bot_handoff",
]);

/** Read-only safe data tools permitted inside GroupRoom turns (never control-plane or nested handoff). */
export const GROUP_ROOM_SAFE_TOOLS: ReadonlySet<BotToolName> = new Set<BotToolName>([
  "library_search",
  "library_read",
  "intel_get_brief",
]);

export const BOT_HANDOFF_MIN_TIMEOUT_SECONDS = 5;
export const BOT_HANDOFF_DEFAULT_TIMEOUT_SECONDS = 60;
export const BOT_HANDOFF_MAX_TIMEOUT_SECONDS = 300;

export function intersectBotToolSets(
  ...sets: ReadonlyArray<ReadonlySet<BotToolName>>
): Set<BotToolName> {
  if (sets.length === 0) return new Set<BotToolName>();
  const [first, ...rest] = sets;
  const out = new Set<BotToolName>();
  for (const item of first!) {
    if (rest.every((s) => s.has(item))) {
      out.add(item);
    }
  }
  return out;
}

export interface BotToolExecutionContext {
  readonly botId: string;
  readonly sessionKey: string;
  readonly runId: string;
  readonly trust: BotTrustLevel;
  readonly signal: AbortSignal;
}

export interface OpenAiFunctionToolSpec {
  readonly type: "function";
  readonly function: {
    readonly name: BotToolName;
    readonly description: string;
    readonly parameters: Readonly<Record<string, unknown>>;
  };
}

export interface BotToolHostPorts {
  readonly librarySearch?:
    | ((input: {
        readonly query: string;
        readonly limit: number;
        readonly signal: AbortSignal;
      }) => Promise<
        ReadonlyArray<{
          readonly id: string;
          readonly title: string;
          readonly kind: string;
          readonly snippet?: string | undefined;
          readonly url?: string | null | undefined;
        }>
      >)
    | undefined;
  readonly libraryRead?:
    | ((input: {
        readonly id: string;
        readonly maxChars: number;
        readonly signal: AbortSignal;
      }) => Promise<{
        readonly id: string;
        readonly title: string;
        readonly content: string;
        readonly url?: string | null | undefined;
      }>)
    | undefined;
  readonly intelGetBrief?:
    | ((input: {
        readonly category?: string | undefined;
        readonly maxItems: number;
        readonly signal: AbortSignal;
      }) => Promise<{
        readonly briefId: string | null;
        readonly headline: string | null;
        readonly createdAt: string | null;
        readonly itemCount: number;
        readonly digestText: string;
      }>)
    | undefined;
  readonly convertToDoc?:
    | ((input: {
        readonly source: string;
        readonly pdf: boolean;
        readonly signal: AbortSignal;
      }) => Promise<{
        readonly title: string;
        readonly savedRelativePaths: ReadonlyArray<string>;
        readonly warnings: ReadonlyArray<string>;
      }>)
    | undefined;
  readonly sendFile?:
    | ((input: {
        readonly filePath: string;
        readonly caption?: string | undefined;
        readonly ctx: BotToolExecutionContext;
      }) => Promise<{ readonly fileName: string; readonly bytes: number }>)
    | undefined;
  readonly appendDailyNote?:
    | ((input: {
        readonly note: string;
        readonly ctx: BotToolExecutionContext;
      }) => Promise<{ readonly date: string; readonly bytes: number }>)
    | undefined;
  readonly askUser?:
    | ((input: {
        readonly question: string;
        readonly options?: ReadonlyArray<string> | undefined;
        readonly ctx: BotToolExecutionContext;
      }) => Promise<{
        readonly status: string;
        readonly answer: string | null;
        readonly optionId?: string | undefined;
        readonly answeredBy: string;
      }>)
    | undefined;
  readonly proposeSkill?:
    | ((input: {
        readonly skillId: string;
        readonly name: string;
        readonly description: string;
        readonly triggerHint?: string | undefined;
        readonly content: string;
        readonly rationale?: string | undefined;
        readonly ctx: BotToolExecutionContext;
      }) => Promise<{
        readonly proposalId: string;
        readonly skillId: string;
        readonly contentHash: string;
        readonly status: "pending";
      }>)
    | undefined;
  readonly botHandoff?:
    | ((input: {
        readonly targetBotId: string;
        readonly task: string;
        readonly context?: string | undefined;
        readonly runTimeoutSeconds?: number | undefined;
        readonly ctx: BotToolExecutionContext;
      }) => Promise<{
        readonly handoffId: string;
        readonly targetBotId: string;
        readonly status: "completed" | "failed" | "timed_out" | "aborted";
        readonly output: string;
        readonly depth: number;
        readonly effectiveTools: ReadonlyArray<BotToolName>;
        readonly tokensUsed: number;
      }>)
    | undefined;
}

export interface BotToolCore {
  readonly listToolSpecs: () => ReadonlyArray<OpenAiFunctionToolSpec>;
  readonly isToolAllowed: (name: string) => name is BotToolName;
  readonly execute: (
    toolName: string,
    rawArgs: unknown,
    ctx: BotToolExecutionContext,
  ) => Promise<string>;
}

const READ_TOOL_TIMEOUT_MS = 15_000;
const HEAVY_TOOL_TIMEOUT_MS = 60_000;
const INTERACTION_TOOL_TIMEOUT_MS = 5 * 60 * 1000;
export const MAX_TOOL_OUTPUT_BYTES = 16 * 1024;
const MAX_DAILY_NOTE_CHARS = 1_024;
const DEFAULT_MAX_DAILY_NOTES_PER_RUN = 5;
const DEFAULT_MAX_SKILL_PROPOSALS_PER_RUN = 3;

const PRESET_ALLOWED_TOOLS: Readonly<Record<BotToolPreset, ReadonlySet<BotToolName>>> = {
  research: new Set<BotToolName>([
    "library_search",
    "library_read",
    "intel_get_brief",
    "convert_to_doc",
    "send_file",
    "append_daily_note",
    "ask_user",
    "propose_skill",
    "bot_handoff",
  ]),
  full: new Set<BotToolName>([
    "library_search",
    "library_read",
    "intel_get_brief",
    "convert_to_doc",
    "send_file",
    "append_daily_note",
    "ask_user",
    "propose_skill",
    "bot_handoff",
  ]),
};

/**
 * Wraps raw IM/user prompt text in an escaped `<im_message>` envelope so provider slash-command
 * parsers (`LEADING_COMMAND`) never misinterpret IM text as `/goal`, `/compact`, or `/clear`.
 */
export function wrapImMessageEnvelope(rawText: string, trust: BotTrustLevel): string {
  const escaped = rawText.replace(/<\/\s*im_message\s*>/giu, "&lt;/im_message&gt;");
  return `<im_message sender_trust="${trust}">\n${escaped}\n</im_message>`;
}

/**
 * Slices a string to at most `maxBytes` UTF-8 bytes without splitting multibyte UTF-8 characters
 * or UTF-16 surrogate pairs.
 */
function truncateUtf8ByCodePoints(text: string, maxBytes: number): string {
  if (maxBytes <= 0 || text.length === 0) return "";
  if (Buffer.byteLength(text, "utf8") <= maxBytes) return text;

  let usedBytes = 0;
  let endCodeUnitIndex = 0;
  for (const codePoint of text) {
    const cpBytes = Buffer.byteLength(codePoint, "utf8");
    if (usedBytes + cpBytes > maxBytes) {
      break;
    }
    usedBytes += cpBytes;
    endCodeUnitIndex += codePoint.length;
  }
  return text.slice(0, endCodeUnitIndex);
}

/**
 * Wraps untrusted external content in explicit XML tags, escaping closing tags and enforcing a
 * strict UTF-8 byte ceiling (including wrapper tags and truncation marker).
 */
export function wrapUntrustedContent(
  tag: string,
  raw: string,
  maxBytes = MAX_TOOL_OUTPUT_BYTES,
): string {
  const safeTag = tag.replaceAll(/[^a-z0-9_-]/giu, "") || "untrusted_content";
  const prefix = `<${safeTag}>\n`;
  const suffix = `\n</${safeTag}>`;
  const truncMarker = "\n...[truncated]";

  const wrapperBytes = Buffer.byteLength(prefix, "utf8") + Buffer.byteLength(suffix, "utf8");
  const effectiveMaxBytes = Math.max(wrapperBytes, Math.floor(maxBytes));
  const bodyBudget = Math.max(0, effectiveMaxBytes - wrapperBytes);

  const closingRe = new RegExp(`</\\s*${safeTag}\\s*>`, "giu");
  const escaped = raw.replace(closingRe, `&lt;/${safeTag}&gt;`);

  if (Buffer.byteLength(escaped, "utf8") <= bodyBudget) {
    return `${prefix}${escaped}${suffix}`;
  }

  const markerBytes = Buffer.byteLength(truncMarker, "utf8");
  if (bodyBudget <= markerBytes) {
    return `${prefix}${truncateUtf8ByCodePoints(escaped, bodyBudget)}${suffix}`;
  }

  const sliced = truncateUtf8ByCodePoints(escaped, bodyBudget - markerBytes);
  return `${prefix}${sliced}${truncMarker}${suffix}`;
}

function asPlainObject(raw: unknown, toolName: string): Record<string, unknown> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new WagentBridgeError(
      "validation",
      `Arguments for tool '${toolName}' must be a JSON object.`,
    );
  }
  const obj = raw as Record<string, unknown>;
  // Host-owned identity fields are never accepted from model tool arguments.
  if ("botId" in obj || "sessionKey" in obj || "trust" in obj) {
    throw new WagentBridgeError(
      "validation",
      `Tool '${toolName}' does not accept caller-supplied identity fields.`,
    );
  }
  return obj;
}

function requireStringArg(
  obj: Record<string, unknown>,
  key: string,
  maxLength: number,
  toolName: string,
): string {
  const val = obj[key];
  if (typeof val !== "string" || val.trim().length === 0) {
    throw new WagentBridgeError(
      "validation",
      `Tool '${toolName}' requires non-empty string '${key}'.`,
    );
  }
  const trimmed = val.trim();
  if (trimmed.length > maxLength) {
    throw new WagentBridgeError(
      "validation",
      `Tool '${toolName}' parameter '${key}' exceeds ${maxLength} characters.`,
    );
  }
  return trimmed;
}

function optionalStringArg(
  obj: Record<string, unknown>,
  key: string,
  maxLength: number,
  toolName: string,
): string | undefined {
  const val = obj[key];
  if (val === undefined || val === null) return undefined;
  if (typeof val !== "string") {
    throw new WagentBridgeError(
      "validation",
      `Tool '${toolName}' parameter '${key}' must be a string.`,
    );
  }
  const trimmed = val.trim();
  if (!trimmed) return undefined;
  if (trimmed.length > maxLength) {
    throw new WagentBridgeError(
      "validation",
      `Tool '${toolName}' parameter '${key}' exceeds ${maxLength} characters.`,
    );
  }
  return trimmed;
}

function optionalIntArg(
  obj: Record<string, unknown>,
  key: string,
  min: number,
  max: number,
  fallback: number,
  toolName: string,
): number {
  const val = obj[key];
  if (val === undefined || val === null) return fallback;
  if (typeof val !== "number" || !Number.isInteger(val) || val < min || val > max) {
    throw new WagentBridgeError(
      "validation",
      `Tool '${toolName}' parameter '${key}' must be an integer between ${min} and ${max}.`,
    );
  }
  return val;
}

function optionalBooleanArg(
  obj: Record<string, unknown>,
  key: string,
  fallback: boolean,
  toolName: string,
): boolean {
  const val = obj[key];
  if (val === undefined || val === null) return fallback;
  if (typeof val !== "boolean") {
    throw new WagentBridgeError(
      "validation",
      `Tool '${toolName}' parameter '${key}' must be a boolean.`,
    );
  }
  return val;
}

function withScopedTimeout(
  parent: AbortSignal,
  timeoutMs: number,
): {
  readonly signal: AbortSignal;
  readonly isTimedOut: () => boolean;
  readonly cleanup: () => void;
} {
  const controller = new AbortController();
  let timedOut = false;
  const onParentAbort = () => controller.abort(parent.reason ?? new Error("Run aborted"));
  if (parent.aborted) {
    onParentAbort();
    return {
      signal: controller.signal,
      isTimedOut: () => false,
      cleanup: () => undefined,
    };
  }
  parent.addEventListener("abort", onParentAbort, { once: true });
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort(new Error(`Tool execution timed out after ${timeoutMs}ms.`));
  }, timeoutMs);
  timer.unref?.();
  return {
    signal: controller.signal,
    isTimedOut: () => timedOut,
    cleanup: () => {
      clearTimeout(timer);
      parent.removeEventListener("abort", onParentAbort);
    },
  };
}

async function raceWithAbortSignal<T>(
  work: Promise<T>,
  scopedSignal: AbortSignal,
  isParentAborted: () => boolean,
  isTimedOut: () => boolean,
  toolName: string,
): Promise<T> {
  if (scopedSignal.aborted) {
    throw isTimedOut()
      ? new WagentBridgeError("runtime_failed", `Tool '${toolName}' timed out.`)
      : new WagentBridgeError("aborted", `Tool '${toolName}' aborted.`);
  }
  let onAbort: (() => void) | null = null;
  const abortPromise = new Promise<never>((_resolve, reject) => {
    onAbort = () => {
      reject(
        isParentAborted() || !isTimedOut()
          ? new WagentBridgeError("aborted", `Tool '${toolName}' aborted.`)
          : new WagentBridgeError("runtime_failed", `Tool '${toolName}' timed out.`),
      );
    };
    scopedSignal.addEventListener("abort", onAbort, { once: true });
  });
  // Suppress unhandled rejection if work rejects after abort wins the race.
  void work.catch(() => undefined);
  try {
    return await Promise.race([work, abortPromise]);
  } finally {
    if (onAbort) {
      scopedSignal.removeEventListener("abort", onAbort);
    }
  }
}

const ALL_TOOL_SPECS: Readonly<Record<BotToolName, OpenAiFunctionToolSpec>> = {
  library_search: {
    type: "function",
    function: {
      name: "library_search",
      description: "Search the local Research Library for saved papers, web articles, and notes.",
      parameters: {
        type: "object",
        additionalProperties: false,
        required: ["query"],
        properties: {
          query: { type: "string", description: "Search keywords (English or Chinese)." },
          limit: {
            type: "integer",
            minimum: 1,
            maximum: 20,
            description: "Max items (default 8).",
          },
        },
      },
    },
  },
  library_read: {
    type: "function",
    function: {
      name: "library_read",
      description:
        "Read bounded text content (<= 16 KiB UTF-8) from a Research Library entry by ID.",
      parameters: {
        type: "object",
        additionalProperties: false,
        required: ["id"],
        properties: {
          id: { type: "string", description: "Library entry ID." },
          maxChars: {
            type: "integer",
            minimum: 256,
            maximum: 16000,
            description:
              "Maximum characters requested (final output strictly capped at 16 KiB UTF-8).",
          },
        },
      },
    },
  },
  intel_get_brief: {
    type: "function",
    function: {
      name: "intel_get_brief",
      description:
        "Read the latest stored Timely Intel brief digest (pure read-only, bounded output).",
      parameters: {
        type: "object",
        additionalProperties: false,
        properties: {
          category: {
            type: "string",
            enum: ["x", "paper", "hf", "blog", "custom"],
            description: "Optional intel category filter.",
          },
          maxItems: {
            type: "integer",
            minimum: 1,
            maximum: 20,
            description: "Maximum digest items to include (default 8).",
          },
        },
      },
    },
  },
  convert_to_doc: {
    type: "function",
    function: {
      name: "convert_to_doc",
      description:
        "Convert a public webpage/article URL or allowed local file into Markdown (and optional PDF) inside Wagent exports.",
      parameters: {
        type: "object",
        additionalProperties: false,
        required: ["source"],
        properties: {
          source: {
            type: "string",
            description: "Public HTTP/HTTPS URL or allowed local file path.",
          },
          pdf: { type: "boolean", description: "Also generate a PDF export (default false)." },
        },
      },
    },
  },
  send_file: {
    type: "function",
    function: {
      name: "send_file",
      description: "Send a file located inside Wagent exports or inbox back to the requester.",
      parameters: {
        type: "object",
        additionalProperties: false,
        required: ["path"],
        properties: {
          path: {
            type: "string",
            description: "Absolute file path inside allowed Wagent directories.",
          },
          caption: { type: "string", description: "Optional short caption." },
        },
      },
    },
  },
  append_daily_note: {
    type: "function",
    function: {
      name: "append_daily_note",
      description:
        "Append a concise observation or working note to today's bot daily log (never modifies long-term MEMORY.md).",
      parameters: {
        type: "object",
        additionalProperties: false,
        required: ["note"],
        properties: {
          note: { type: "string", description: "Concise note text (<= 1024 characters)." },
        },
      },
    },
  },
  ask_user: {
    type: "function",
    function: {
      name: "ask_user",
      description:
        "Ask the user a clarifying question (with optional short button choices) and wait for their reply.",
      parameters: {
        type: "object",
        additionalProperties: false,
        required: ["question"],
        properties: {
          question: {
            type: "string",
            description: "Concise question for the user (<= 1000 characters).",
          },
          options: {
            type: "array",
            maxItems: 6,
            items: { type: "string", maxLength: 64 },
            description: "Optional 1..6 short choice labels rendered as buttons.",
          },
        },
      },
    },
  },
  propose_skill: {
    type: "function",
    function: {
      name: "propose_skill",
      description:
        "Submit a draft reusable skill proposal for Owner review. Drafts NEVER activate automatically until the Owner explicitly approves them in the desktop UI.",
      parameters: {
        type: "object",
        additionalProperties: false,
        required: ["skillId", "name", "description", "content"],
        properties: {
          skillId: {
            type: "string",
            description:
              "Stable lowercase slug matching ^[a-z0-9][a-z0-9-]{0,47}$ (e.g. 'paper-triage').",
          },
          name: {
            type: "string",
            description: "Human-readable skill title (<= 80 characters).",
          },
          description: {
            type: "string",
            description: "Short summary of what the skill does (<= 240 characters).",
          },
          triggerHint: {
            type: "string",
            description: "Optional hint describing when to apply this skill (<= 240 characters).",
          },
          content: {
            type: "string",
            description: "Markdown instructions for the skill (<= 16 KiB UTF-8).",
          },
          rationale: {
            type: "string",
            description: "Optional explanation of why this skill is helpful (<= 500 characters).",
          },
        },
      },
    },
  },
  bot_handoff: {
    type: "function",
    function: {
      name: "bot_handoff",
      description:
        "Delegate a bounded sub-task to another authorized peer Bot running in an isolated subrun (stripped control plane, intersected capabilities, bounded depth/children/concurrency/timeout).",
      parameters: {
        type: "object",
        additionalProperties: false,
        required: ["targetBotId", "task"],
        properties: {
          targetBotId: {
            type: "string",
            description:
              "Authorized peer Bot ID (lowercase slug matching ^[a-z0-9][a-z0-9-]{0,47}$).",
          },
          task: {
            type: "string",
            description: "Clear, self-contained task prompt for the peer Bot (<= 8000 characters).",
          },
          context: {
            type: "string",
            description: "Optional concise context excerpt (<= 8000 characters).",
          },
          runTimeoutSeconds: {
            type: "integer",
            minimum: BOT_HANDOFF_MIN_TIMEOUT_SECONDS,
            maximum: BOT_HANDOFF_MAX_TIMEOUT_SECONDS,
            description: "Optional timeout cap in seconds (clamped by server max).",
          },
        },
      },
    },
  },
};

function optionalStringArrayArg(
  obj: Record<string, unknown>,
  key: string,
  maxItems: number,
  maxItemLength: number,
  toolName: string,
): ReadonlyArray<string> | undefined {
  const val = obj[key];
  if (val === undefined || val === null) return undefined;
  if (!Array.isArray(val)) {
    throw new WagentBridgeError(
      "validation",
      `Tool '${toolName}' parameter '${key}' must be an array of strings.`,
    );
  }
  if (val.length > maxItems) {
    throw new WagentBridgeError(
      "validation",
      `Tool '${toolName}' parameter '${key}' allows at most ${maxItems} items.`,
    );
  }
  const out: Array<string> = [];
  for (let i = 0; i < val.length; i += 1) {
    const item = val[i];
    if (typeof item !== "string" || item.trim().length === 0) {
      throw new WagentBridgeError(
        "validation",
        `Tool '${toolName}' parameter '${key}[${i}]' must be a non-empty string.`,
      );
    }
    const trimmed = item.trim();
    if (trimmed.length > maxItemLength) {
      throw new WagentBridgeError(
        "validation",
        `Tool '${toolName}' parameter '${key}[${i}]' exceeds ${maxItemLength} characters.`,
      );
    }
    out.push(trimmed);
  }
  return out;
}

export interface BotToolRunQuotaState {
  readonly dailyNotesByRun: Map<string, number>;
  readonly skillProposalsByRun: Map<string, number>;
}

export function createBotToolRunQuotaState(): BotToolRunQuotaState {
  return {
    dailyNotesByRun: new Map<string, number>(),
    skillProposalsByRun: new Map<string, number>(),
  };
}

export function createBotToolCore(options: {
  readonly preset: BotToolPreset;
  readonly ports: BotToolHostPorts;
  readonly trust?: BotTrustLevel | undefined;
  readonly allowedTools?: ReadonlySet<BotToolName> | undefined;
  readonly stripControlPlane?: boolean | undefined;
  readonly onTaint?: ((ctx: BotToolExecutionContext) => void) | undefined;
  readonly runQuotaState?: BotToolRunQuotaState | undefined;
  readonly maxDailyNotesPerRun?: number | undefined;
  readonly maxSkillProposalsPerRun?: number | undefined;
  readonly readTimeoutMs?: number | undefined;
  readonly heavyTimeoutMs?: number | undefined;
  readonly interactionTimeoutMs?: number | undefined;
  readonly defaultHandoffTimeoutSeconds?: number | undefined;
  readonly maxHandoffTimeoutSeconds?: number | undefined;
}): BotToolCore {
  const presetSet = PRESET_ALLOWED_TOOLS[options.preset];
  const allowedToolsFilter = options.allowedTools;
  const stripControlPlane = options.stripControlPlane === true;
  const maxDailyNotesPerRun = options.maxDailyNotesPerRun ?? DEFAULT_MAX_DAILY_NOTES_PER_RUN;
  const maxSkillProposalsPerRun =
    options.maxSkillProposalsPerRun ?? DEFAULT_MAX_SKILL_PROPOSALS_PER_RUN;
  const readTimeoutMs = Math.max(10, options.readTimeoutMs ?? READ_TOOL_TIMEOUT_MS);
  const heavyTimeoutMs = Math.max(10, options.heavyTimeoutMs ?? HEAVY_TOOL_TIMEOUT_MS);
  const interactionTimeoutMs = Math.max(
    50,
    options.interactionTimeoutMs ?? INTERACTION_TOOL_TIMEOUT_MS,
  );
  const maxHandoffTimeoutSeconds = Math.max(
    BOT_HANDOFF_MIN_TIMEOUT_SECONDS,
    Math.min(BOT_HANDOFF_MAX_TIMEOUT_SECONDS, Math.floor(options.maxHandoffTimeoutSeconds ?? 120)),
  );
  const defaultHandoffTimeoutSeconds = Math.max(
    BOT_HANDOFF_MIN_TIMEOUT_SECONDS,
    Math.min(
      maxHandoffTimeoutSeconds,
      Math.floor(options.defaultHandoffTimeoutSeconds ?? BOT_HANDOFF_DEFAULT_TIMEOUT_SECONDS),
    ),
  );
  const dailyNotesByRun = options.runQuotaState?.dailyNotesByRun ?? new Map<string, number>();
  const skillProposalsByRun =
    options.runQuotaState?.skillProposalsByRun ?? new Map<string, number>();

  const isPortWired = (name: BotToolName): boolean => {
    switch (name) {
      case "library_search":
        return typeof options.ports.librarySearch === "function";
      case "library_read":
        return typeof options.ports.libraryRead === "function";
      case "intel_get_brief":
        return typeof options.ports.intelGetBrief === "function";
      case "convert_to_doc":
        return typeof options.ports.convertToDoc === "function";
      case "send_file":
        return typeof options.ports.sendFile === "function";
      case "append_daily_note":
        return typeof options.ports.appendDailyNote === "function";
      case "ask_user":
        return typeof options.ports.askUser === "function";
      case "propose_skill":
        return typeof options.ports.proposeSkill === "function";
      case "bot_handoff":
        return typeof options.ports.botHandoff === "function";
    }
  };

  const isToolAllowedForTrust = (name: BotToolName, trust?: BotTrustLevel): boolean => {
    if (stripControlPlane && CONTROL_PLANE_BOT_TOOLS.has(name)) {
      return false;
    }
    if (
      name === "append_daily_note" &&
      trust !== undefined &&
      trust !== "owner" &&
      trust !== "subrun"
    ) {
      return false;
    }
    if (name === "ask_user" && trust === "subrun") {
      return false;
    }
    if (name === "propose_skill" && trust !== undefined && trust !== "owner") {
      return false;
    }
    return true;
  };

  const isToolAllowed = (name: string): name is BotToolName =>
    presetSet.has(name as BotToolName) &&
    (allowedToolsFilter === undefined || allowedToolsFilter.has(name as BotToolName)) &&
    isPortWired(name as BotToolName) &&
    isToolAllowedForTrust(name as BotToolName, options.trust);

  const listToolSpecs = (): ReadonlyArray<OpenAiFunctionToolSpec> => {
    const specs: Array<OpenAiFunctionToolSpec> = [];
    for (const name of presetSet) {
      if (isToolAllowed(name)) {
        specs.push(ALL_TOOL_SPECS[name]);
      }
    }
    return specs;
  };

  const execute = async (
    toolName: string,
    rawArgs: unknown,
    ctx: BotToolExecutionContext,
  ): Promise<string> => {
    if (ctx.signal.aborted) {
      throw new WagentBridgeError("aborted", `Tool '${toolName}' aborted before start.`);
    }
    if (!isToolAllowed(toolName)) {
      throw new WagentBridgeError(
        "validation",
        `Tool '${toolName}' is not permitted for bot preset '${options.preset}'.`,
      );
    }

    const args = asPlainObject(rawArgs, toolName);
    let timeoutMs: number;
    if (toolName === "bot_handoff") {
      const requestedTimeoutSec = optionalIntArg(
        args,
        "runTimeoutSeconds",
        BOT_HANDOFF_MIN_TIMEOUT_SECONDS,
        BOT_HANDOFF_MAX_TIMEOUT_SECONDS,
        defaultHandoffTimeoutSeconds,
        toolName,
      );
      const effectiveTimeoutSec = Math.min(requestedTimeoutSec, maxHandoffTimeoutSeconds);
      // Allow a brief grace buffer beyond the subrun's internal timeout so structured timeout errors propagate cleanly.
      timeoutMs = effectiveTimeoutSec * 1_000 + 2_000;
    } else if (toolName === "ask_user") {
      timeoutMs = interactionTimeoutMs;
    } else if (toolName === "convert_to_doc" || toolName === "send_file") {
      timeoutMs = heavyTimeoutMs;
    } else {
      timeoutMs = readTimeoutMs;
    }
    const scoped = withScopedTimeout(ctx.signal, timeoutMs);

    const runCancellable = <T>(work: Promise<T>): Promise<T> =>
      raceWithAbortSignal(
        work,
        scoped.signal,
        () => ctx.signal.aborted,
        scoped.isTimedOut,
        toolName,
      );

    try {
      switch (toolName) {
        case "library_search": {
          const query = requireStringArg(args, "query", 400, toolName);
          const limit = optionalIntArg(args, "limit", 1, 20, 8, toolName);
          const rows = await runCancellable(
            options.ports.librarySearch!({
              query,
              limit,
              signal: scoped.signal,
            }),
          );
          options.onTaint?.(ctx);
          return wrapUntrustedContent(
            "untrusted_content",
            JSON.stringify(rows, null, 2),
            MAX_TOOL_OUTPUT_BYTES,
          );
        }
        case "library_read": {
          const id = requireStringArg(args, "id", 128, toolName);
          const maxChars = optionalIntArg(args, "maxChars", 256, 16_000, 8_000, toolName);
          const item = await runCancellable(
            options.ports.libraryRead!({
              id,
              maxChars,
              signal: scoped.signal,
            }),
          );
          options.onTaint?.(ctx);
          const payload = JSON.stringify(
            {
              id: item.id,
              title: item.title,
              url: item.url ?? null,
              content: item.content,
            },
            null,
            2,
          );
          return wrapUntrustedContent("untrusted_content", payload, MAX_TOOL_OUTPUT_BYTES);
        }
        case "intel_get_brief": {
          const categoryRaw = optionalStringArg(args, "category", 32, toolName);
          const allowedCategories = new Set(["x", "paper", "hf", "blog", "custom"]);
          if (categoryRaw !== undefined && !allowedCategories.has(categoryRaw)) {
            throw new WagentBridgeError(
              "validation",
              `Tool '${toolName}' parameter 'category' must be one of x, paper, hf, blog, custom.`,
            );
          }
          const maxItems = optionalIntArg(args, "maxItems", 1, 20, 8, toolName);
          const brief = await runCancellable(
            options.ports.intelGetBrief!({
              ...(categoryRaw ? { category: categoryRaw } : {}),
              maxItems,
              signal: scoped.signal,
            }),
          );
          options.onTaint?.(ctx);
          const payload = JSON.stringify(brief, null, 2);
          return wrapUntrustedContent("untrusted_content", payload, MAX_TOOL_OUTPUT_BYTES);
        }
        case "convert_to_doc": {
          const source = requireStringArg(args, "source", 2_048, toolName);
          const pdf = optionalBooleanArg(args, "pdf", false, toolName);
          const converted = await runCancellable(
            options.ports.convertToDoc!({
              source,
              pdf,
              signal: scoped.signal,
            }),
          );
          options.onTaint?.(ctx);
          return JSON.stringify(converted);
        }
        case "send_file": {
          const filePath = requireStringArg(args, "path", 1_024, toolName);
          const caption = optionalStringArg(args, "caption", 500, toolName);
          const sent = await runCancellable(
            options.ports.sendFile!({
              filePath,
              caption,
              ctx: { ...ctx, signal: scoped.signal },
            }),
          );
          return JSON.stringify({ sent: true, fileName: sent.fileName, bytes: sent.bytes });
        }
        case "append_daily_note": {
          if (ctx.trust !== "owner" && ctx.trust !== "subrun") {
            throw new WagentBridgeError(
              "validation",
              "append_daily_note is only permitted in owner or subrun sessions.",
            );
          }
          const note = requireStringArg(args, "note", MAX_DAILY_NOTE_CHARS, toolName);
          const count = dailyNotesByRun.get(ctx.runId) ?? 0;
          if (count >= maxDailyNotesPerRun) {
            throw new WagentBridgeError(
              "validation",
              `append_daily_note limit (${maxDailyNotesPerRun} per run) reached.`,
            );
          }
          dailyNotesByRun.set(ctx.runId, count + 1);
          const result = await runCancellable(
            options.ports.appendDailyNote!({
              note,
              ctx: { ...ctx, signal: scoped.signal },
            }),
          );
          return JSON.stringify({ saved: true, date: result.date, bytes: result.bytes });
        }
        case "ask_user": {
          if (ctx.trust === "subrun") {
            throw new WagentBridgeError(
              "validation",
              "ask_user is not permitted in unattended subrun sessions.",
            );
          }
          const question = requireStringArg(args, "question", 1_000, toolName);
          const optList = optionalStringArrayArg(args, "options", 6, 64, toolName);
          const outcome = await runCancellable(
            options.ports.askUser!({
              question,
              ...(optList ? { options: optList } : {}),
              ctx: { ...ctx, signal: scoped.signal },
            }),
          );
          const serialized = JSON.stringify({
            status: outcome.status,
            answer: outcome.answer,
            ...(outcome.optionId ? { optionId: outcome.optionId } : {}),
            answeredBy: outcome.answeredBy,
          });
          if (ctx.trust !== "owner") {
            options.onTaint?.(ctx);
            return wrapUntrustedContent("untrusted_content", serialized, MAX_TOOL_OUTPUT_BYTES);
          }
          return serialized;
        }
        case "propose_skill": {
          if (ctx.trust !== "owner" || ctx.sessionKey !== `bot:${ctx.botId}:main`) {
            throw new WagentBridgeError(
              "validation",
              "propose_skill is only permitted in verified Owner main sessions.",
            );
          }
          const rawSkillId = requireStringArg(args, "skillId", 48, toolName);
          const skillId = validateSafeEntityId(rawSkillId, "Skill ID");
          const name = requireStringArg(args, "name", 80, toolName);
          const description = requireStringArg(args, "description", 240, toolName);
          const triggerHint = optionalStringArg(args, "triggerHint", 240, toolName);
          const rationale = optionalStringArg(args, "rationale", 500, toolName);
          const content = requireStringArg(args, "content", SKILL_CONTENT_MAX_BYTES, toolName);
          if (Buffer.byteLength(content, "utf8") > SKILL_CONTENT_MAX_BYTES) {
            throw new WagentBridgeError(
              "validation",
              `Tool '${toolName}' parameter 'content' exceeds ${SKILL_CONTENT_MAX_BYTES} UTF-8 bytes.`,
            );
          }
          const proposalCount = skillProposalsByRun.get(ctx.runId) ?? 0;
          if (proposalCount >= maxSkillProposalsPerRun) {
            throw new WagentBridgeError(
              "validation",
              `propose_skill limit (${maxSkillProposalsPerRun} per run) reached.`,
            );
          }
          skillProposalsByRun.set(ctx.runId, proposalCount + 1);
          const proposed = await runCancellable(
            options.ports.proposeSkill!({
              skillId,
              name,
              description,
              ...(triggerHint ? { triggerHint } : {}),
              content,
              ...(rationale ? { rationale } : {}),
              ctx: { ...ctx, signal: scoped.signal },
            }),
          );
          return JSON.stringify({
            status: "pending_owner_confirmation",
            proposalId: proposed.proposalId,
            skillId: proposed.skillId,
            contentHash: proposed.contentHash,
            message:
              "Draft skill proposal saved. It will NOT take effect until the Owner explicitly approves it in the desktop UI.",
          });
        }
        case "bot_handoff": {
          const rawTargetBotId = requireStringArg(args, "targetBotId", 48, toolName);
          const targetBotId = validateSafeEntityId(rawTargetBotId, "Target Bot ID");
          if (targetBotId === ctx.botId) {
            throw new WagentBridgeError(
              "validation",
              `Bot '${ctx.botId}' cannot hand off a task to itself.`,
            );
          }
          const task = requireStringArg(args, "task", 8_000, toolName);
          const context = optionalStringArg(args, "context", 8_000, toolName);
          const requestedTimeoutSec = optionalIntArg(
            args,
            "runTimeoutSeconds",
            BOT_HANDOFF_MIN_TIMEOUT_SECONDS,
            BOT_HANDOFF_MAX_TIMEOUT_SECONDS,
            defaultHandoffTimeoutSeconds,
            toolName,
          );
          const clampedTimeoutSec = Math.min(requestedTimeoutSec, maxHandoffTimeoutSeconds);
          const handoffResult = await runCancellable(
            options.ports.botHandoff!({
              targetBotId,
              task,
              ...(context !== undefined ? { context } : {}),
              runTimeoutSeconds: clampedTimeoutSec,
              ctx: { ...ctx, signal: scoped.signal },
            }),
          );
          options.onTaint?.(ctx);
          return wrapUntrustedContent(
            "untrusted_handoff_result",
            JSON.stringify(handoffResult, null, 2),
            MAX_TOOL_OUTPUT_BYTES,
          );
        }
      }
    } finally {
      scoped.cleanup();
      if (dailyNotesByRun.size > 200) {
        const oldest = dailyNotesByRun.keys().next().value;
        if (oldest !== undefined && oldest !== ctx.runId) {
          dailyNotesByRun.delete(oldest);
        }
      }
      if (skillProposalsByRun.size > 200) {
        const oldest = skillProposalsByRun.keys().next().value;
        if (oldest !== undefined && oldest !== ctx.runId) {
          skillProposalsByRun.delete(oldest);
        }
      }
    }
  };

  return {
    listToolSpecs,
    isToolAllowed,
    execute,
  };
}
