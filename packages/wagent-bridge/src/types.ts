export type WagentThinkingLevel = "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";

export type WagentDispatchSource = "ui" | "mcp" | "telegram" | "feishu" | "subrun";

export type WagentApprovalDecisionSource = "ui" | "telegram" | "feishu" | "timeout" | "cancelled";

export type WagentApprovalStatus = "pending" | "approved" | "denied" | "timed_out" | "cancelled";

export type WagentRunStatus =
  | "queued"
  | "running"
  | "awaiting_approval"
  | "completed"
  | "cancelled"
  | "failed";

export interface WagentModelConfig {
  readonly provider: string;
  readonly id: string;
  readonly thinking: WagentThinkingLevel;
}

export interface WagentExplicitPaths {
  readonly agentDir?: boolean | undefined;
  readonly kbDir?: boolean | undefined;
  readonly kbUrl?: boolean | undefined;
}

export interface WagentStoredConfig {
  readonly workspace: string;
  readonly model: WagentModelConfig;
  readonly kbUrl: string;
  readonly kbDir: string;
  readonly confirmTimeoutSec: number;
  readonly telegramEnabled: boolean;
  readonly allowedUserIds: ReadonlyArray<number>;
  readonly proxy: string;
  readonly agentDir: string;
  readonly explicitPaths?: WagentExplicitPaths | undefined;
}

export interface WagentSecrets {
  readonly telegramBotToken?: string | undefined;
  readonly deepseekApiKey?: string | undefined;
  readonly wkbToken?: string | undefined;
  readonly proxyUrl?: string | undefined;
}

export interface WagentPendingApproval {
  readonly id: string;
  readonly runId: string;
  readonly reason: string;
  readonly command: string;
  readonly createdAt: string;
  readonly expiresAt: string;
  readonly status: WagentApprovalStatus;
  readonly decidedBy?: WagentApprovalDecisionSource | undefined;
  readonly decidedAt?: string | undefined;
}

export interface WagentRunStep {
  readonly timestamp: string;
  readonly kind: "tool" | "text" | "error" | "approval";
  readonly text: string;
}

export interface WagentRunRecord {
  readonly id: string;
  readonly prompt: string;
  readonly source: WagentDispatchSource;
  readonly status: WagentRunStatus;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly completedAt: string | null;
  readonly output: string;
  readonly error: string | null;
  readonly steps: ReadonlyArray<WagentRunStep>;
}

export interface WagentExportFile {
  readonly name: string;
  readonly relativePath: string;
  readonly bytes: number;
  readonly updatedAt: string;
  readonly kind: "pdf" | "markdown" | "text" | "other";
}

export type WagentBridgeEvent =
  | { readonly type: "run_started"; readonly run: WagentRunRecord }
  | { readonly type: "run_step"; readonly runId: string; readonly step: WagentRunStep }
  | { readonly type: "run_finished"; readonly run: WagentRunRecord }
  | { readonly type: "approval_requested"; readonly approval: WagentPendingApproval }
  | { readonly type: "approval_resolved"; readonly approval: WagentPendingApproval }
  | { readonly type: "session_reset"; readonly sessionId: string }
  | { readonly type: "status_changed" };

export interface WagentExecutorCallbacks {
  readonly onText: (text: string) => void;
  readonly onTool: (label: string) => void;
  readonly onError: (message: string) => void;
  readonly requestApproval: (input: {
    readonly reason: string;
    readonly command: string;
  }) => Promise<boolean>;
  readonly onSendFile?:
    | ((
        filePath: string,
        caption?: string,
        signal?: AbortSignal,
      ) => Promise<{ readonly fileName: string; readonly bytes: number } | void>)
    | undefined;
}

export interface WagentT3SessionState {
  readonly t3ThreadId: string | null;
  readonly turnCount: number;
  readonly lastContextInjectedTurn: number;
  readonly needsContextReinject: boolean;
}

export interface WagentT3SessionStatePatch extends Partial<WagentT3SessionState> {
  /** Pre-registered candidate thread ID persisted before launch so partial launch failures stay recoverable. */
  readonly registerPendingT3ThreadId?: string | undefined;
  /** Candidate thread ID confirmed uncreated or already archived that may be removed from pending cleanup. */
  readonly clearPendingT3ThreadId?: string | undefined;
  /** True when this run actually injected the Bot's identity/memory/skills context into the T3 thread. */
  readonly contextInjected?: boolean | undefined;
}

export interface WagentExecutorRunInput {
  readonly runId: string;
  readonly sessionId: string;
  readonly prompt: string;
  readonly source: WagentDispatchSource;
  readonly config: WagentStoredConfig;
  readonly secrets: WagentSecrets;
  readonly stateDir: string;
  readonly uvBinary?: string | undefined;
  readonly signal: AbortSignal;
  readonly callbacks: WagentExecutorCallbacks;
  readonly botId?: string | undefined;
  readonly sessionKey?: string | undefined;
  readonly trust?: "owner" | "paired" | "group" | "subrun" | undefined;
  readonly sessionsDir?: string | undefined;
  readonly systemPromptOverride?: string | undefined;
  readonly soulBlock?: string | null | undefined;
  readonly memorySystemBlock?: string | null | undefined;
  readonly skillsBlock?: string | null | undefined;
  readonly nonSystemContextPrefix?: string | undefined;
  readonly botToolPreset?: "research" | "full" | undefined;
  readonly botTimezone?: string | undefined;
  readonly boundProjectId?: string | undefined;
  readonly botBrain?:
    | {
        readonly kind: "direct_api";
        readonly connectionId: string;
        readonly modelId: string;
        readonly thinking?: WagentThinkingLevel | undefined;
      }
    | {
        readonly kind: "t3_provider";
        readonly modelSelection: Readonly<Record<string, unknown>>;
        readonly runtimeMode: "approval-required" | "auto-accept-edits" | "full-access";
      }
    | undefined;
  readonly t3SessionState?: WagentT3SessionState | undefined;
  readonly onUpdateT3SessionState?:
    | ((patch: WagentT3SessionStatePatch) => Promise<void> | void)
    | undefined;
  readonly channelTarget?:
    | {
        readonly channelId: string;
        readonly kind: "telegram" | "feishu";
        readonly chatId: string;
        readonly threadId?: string | undefined;
        readonly expectedUserId: string;
      }
    | undefined;
  readonly onTaint?: (() => void) | undefined;
  /** Optional per-run cumulative token cap (only narrows executor's default cap). */
  readonly maxTotalTokensPerRun?: number | undefined;
  /** Optional live token usage callback reported after each LLM turn (including budget overflow). */
  readonly onUsage?: ((usage: { readonly totalTokens: number }) => void) | undefined;
  /** Optional explicit tool allowlist intersection for isolated subruns / handoffs / GroupRooms. */
  readonly allowedToolNames?: ReadonlySet<string> | undefined;
  /** When true, control-plane tools (append_daily_note, ask_user, propose_skill, send_file) are strictly stripped. */
  readonly stripControlPlane?: boolean | undefined;
  /** When true (ephemeral isolated subruns), skip reading/writing L1 JSONL session history. */
  readonly skipHistoryPersist?: boolean | undefined;
}

export interface WagentExecutor {
  readonly run: (input: WagentExecutorRunInput) => Promise<void>;
  readonly resetSession?:
    | ((
        sessionId: string,
        options?: {
          readonly sessionsDir?: string | undefined;
          readonly botId?: string | undefined;
          readonly sessionKey?: string | undefined;
          readonly t3ThreadId?: string | null | undefined;
        },
      ) => Promise<void>)
    | undefined;
  readonly dispose?: (() => Promise<void>) | undefined;
}
