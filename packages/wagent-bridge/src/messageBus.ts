// @effect-diagnostics nodeBuiltinImport:off globalDate:off -- Pure non-Effect async MessageBus decoupling IM channel adapters from bot execution.
import * as NodeCrypto from "node:crypto";

export type ChannelKind = "telegram" | "feishu";

export interface InboundAttachment {
  readonly kind: "file" | "image";
  readonly path: string;
  readonly fileName: string;
}

export interface InboundMessage {
  readonly id: string;
  readonly channelId: string;
  readonly kind: ChannelKind;
  readonly chatId: string;
  readonly threadId?: string | undefined;
  readonly messageId?: string | undefined;
  readonly userId: string;
  readonly username?: string | undefined;
  readonly text: string;
  readonly isDirectMessage: boolean;
  readonly replyToMessageId?: string | undefined;
  readonly attachments?: ReadonlyArray<InboundAttachment> | undefined;
  readonly receivedAt: string;
}

export interface OutboundMessage {
  readonly id: string;
  readonly channelId: string;
  readonly chatId: string;
  readonly threadId?: string | undefined;
  readonly replyToMessageId?: string | undefined;
  readonly text?: string | undefined;
  readonly file?:
    | {
        readonly path: string;
        readonly caption?: string | undefined;
        readonly preloadedBytes?: Uint8Array | undefined;
      }
    | undefined;
}

export type InboundMessageHandler = (message: InboundMessage) => Promise<void>;
export type OutboundMessageHandler = (message: OutboundMessage) => Promise<void>;

const DEFAULT_MAX_PENDING = 256;

export class MessageBus {
  readonly #inboundHandlers = new Set<InboundMessageHandler>();
  readonly #outboundHandlers = new Map<string, OutboundMessageHandler>();
  readonly #inflight = new Set<Promise<void>>();
  readonly #maxPending: number;
  #disposing = false;

  constructor(options?: { readonly maxPending?: number | undefined }) {
    this.#maxPending = Math.max(8, Math.floor(options?.maxPending ?? DEFAULT_MAX_PENDING));
  }

  subscribeInbound(handler: InboundMessageHandler): () => void {
    this.#inboundHandlers.add(handler);
    return () => {
      this.#inboundHandlers.delete(handler);
    };
  }

  registerOutbound(channelId: string, handler: OutboundMessageHandler): () => void {
    this.#outboundHandlers.set(channelId, handler);
    return () => {
      if (this.#outboundHandlers.get(channelId) === handler) {
        this.#outboundHandlers.delete(channelId);
      }
    };
  }

  publishInbound(
    input: Omit<InboundMessage, "id" | "receivedAt"> & {
      readonly id?: string | undefined;
      readonly receivedAt?: string | undefined;
    },
  ): boolean {
    if (this.#disposing || this.#inflight.size >= this.#maxPending) {
      return false;
    }
    const message: InboundMessage = {
      ...input,
      id: input.id ?? NodeCrypto.randomUUID(),
      receivedAt: input.receivedAt ?? new Date().toISOString(),
    };
    for (const handler of this.#inboundHandlers) {
      const task = Promise.resolve()
        .then(() => handler(message))
        .catch(() => undefined)
        .finally(() => {
          this.#inflight.delete(task);
        });
      this.#inflight.add(task);
    }
    return true;
  }

  async publishOutbound(
    input: Omit<OutboundMessage, "id"> & { readonly id?: string | undefined },
  ): Promise<boolean> {
    if (this.#disposing) return false;
    const handler = this.#outboundHandlers.get(input.channelId);
    if (!handler) return false;
    const message: OutboundMessage = {
      ...input,
      id: input.id ?? NodeCrypto.randomUUID(),
    };
    const task = Promise.resolve()
      .then(() => handler(message))
      .finally(() => {
        this.#inflight.delete(task);
      });
    this.#inflight.add(task);
    await task;
    return true;
  }

  async drain(): Promise<void> {
    while (this.#inflight.size > 0) {
      await Promise.allSettled(this.#inflight);
    }
  }

  async dispose(): Promise<void> {
    this.#disposing = true;
    await this.drain();
    this.#inboundHandlers.clear();
    this.#outboundHandlers.clear();
  }
}
