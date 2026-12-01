import { once } from "node:events";
import type { SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";

/**
 * PushQueue is the streaming prompt of one query: messages are handed to the
 * SDK in push order. The SDK pulls as fast as it can, so the queue holds at
 * most the messages pushed since its last read.
 */
export class PushQueue implements AsyncIterable<SDKUserMessage> {
  #items: SDKUserMessage[] = [];
  #delivery?: EventTarget;
  #wake?: () => void;
  #ended = false;
  #iterating = false;

  get size(): number {
    return this.#items.length;
  }

  push(message: SDKUserMessage): void {
    if (this.#ended) throw new Error("push queue has ended");
    this.#delivery ??= new EventTarget();
    this.#items.push(message);
    this.#wake?.();
  }

  /** Resolves after the SDK has handled queued yields and asks for the next one. */
  async delivered(timeoutMs: number): Promise<void> {
    if (this.#delivery) await once(this.#delivery, "delivered", { signal: AbortSignal.timeout(timeoutMs) });
  }

  end(): void {
    this.#delivery?.dispatchEvent(new Event("delivered"));
    this.#delivery = undefined;
    this.#ended = true;
    this.#wake?.();
  }

  async *[Symbol.asyncIterator](): AsyncIterator<SDKUserMessage> {
    if (this.#iterating) throw new Error("push queue already has a reader");
    this.#iterating = true;
    for (;;) {
      while (this.#items.length) yield this.#items.shift()!;
      this.#delivery?.dispatchEvent(new Event("delivered"));
      this.#delivery = undefined;
      if (this.#ended) return;
      const { promise, resolve } = Promise.withResolvers<void>();
      this.#wake = resolve;
      await promise;
      this.#wake = undefined;
    }
  }
}
