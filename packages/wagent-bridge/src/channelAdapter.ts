import type { ChannelKind } from "./messageBus.ts";
import type { WagentRunRecord } from "./types.ts";

export interface RecoveredChannelRunAttachment {
  readonly onProgress?: {
    readonly onTool?: (label: string) => void;
    readonly onText?: (chunk: string) => void;
  };
  readonly onFile?: (
    filePath: string,
    caption?: string,
    preloadedBytes?: Uint8Array,
    signal?: AbortSignal,
  ) => Promise<void>;
  readonly attachCompletion: (runId: string, completed: Promise<WagentRunRecord>) => void;
}

export type ChannelRuntimeStatus =
  | "disabled"
  | "stopped"
  | "starting"
  | "connected"
  | "error"
  | "standby_other_host";

export interface ChannelHealthState {
  readonly status: ChannelRuntimeStatus;
  readonly lastError: string | null;
}

export interface ChannelSendTarget {
  readonly chatId: string;
  readonly threadId?: string | undefined;
  readonly replyToMessageId?: string | undefined;
}

export interface BotChannelAdapter {
  readonly channelId: string;
  readonly kind: ChannelKind;
  readonly isRunning: boolean;
  start(): void | Promise<void>;
  stopIngress(): Promise<void>;
  flushAndStop(options?: { readonly graceMs?: number | undefined }): Promise<void>;
  sendText(
    target: ChannelSendTarget,
    text: string,
    signal?: AbortSignal,
  ): Promise<{ readonly messageId: string }>;
  sendFile?(
    target: ChannelSendTarget,
    filePath: string,
    caption?: string,
    signal?: AbortSignal,
    preloadedBytes?: Uint8Array,
  ): Promise<void>;
  attachRecoveredRun?(input: {
    readonly target: ChannelSendTarget;
    readonly userId: string;
    readonly isDirectMessage: boolean;
    readonly isStillAuthorized: () => boolean;
    readonly onRunRevoked?: ((runId: string, listener: () => void) => () => void) | undefined;
  }): RecoveredChannelRunAttachment;
  onConfigSaved?(): void;
  getHealth(): ChannelHealthState;
}

/**
 * Masks IM user/chat identifiers for read-only or linked clients that lack settings write privileges.
 */
export function redactImIdentifier(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length <= 2) return "***";
  if (trimmed.length <= 5) return `${trimmed.slice(0, 1)}***${trimmed.slice(-1)}`;
  return `${trimmed.slice(0, 2)}***${trimmed.slice(-2)}`;
}
