import type { ThreadTokenUsage } from "./protocol/v2/ThreadTokenUsage.js";
import type { TokenUsageBreakdown } from "./protocol/v2/TokenUsageBreakdown.js";

type Totals = Omit<TokenUsageBreakdown, "totalTokens" | "cacheWriteInputTokens"> & { cacheWriteInputTokens?: number };

function difference(previous: Totals | undefined, current: Totals, last: Totals): Totals {
  // The first notification after attaching, or after a counter reset, can
  // only tell us the usage of the newest model response.
  if (!previous || current.inputTokens < previous.inputTokens || current.cachedInputTokens < previous.cachedInputTokens ||
      current.outputTokens < previous.outputTokens || current.reasoningOutputTokens < previous.reasoningOutputTokens) return last;
  const before = previous.cacheWriteInputTokens;
  const after = current.cacheWriteInputTokens;
  return {
    inputTokens: current.inputTokens - previous.inputTokens,
    cachedInputTokens: current.cachedInputTokens - previous.cachedInputTokens,
    outputTokens: current.outputTokens - previous.outputTokens,
    reasoningOutputTokens: current.reasoningOutputTokens - previous.reasoningOutputTokens,
    cacheWriteInputTokens: before !== undefined && after !== undefined && after >= before ? after - before : undefined,
  };
}

export class CodexUsage {
  #baseline?: Totals;

  reset(): void { this.#baseline = undefined; }

  observe({ total, last }: ThreadTokenUsage, turn?: CodexTurnUsage): void {
    const delta = difference(this.#baseline, total, last);
    this.#baseline = total;
    turn?.add(delta);
  }
}

export class CodexTurnUsage {
  #input = 0;
  #reads = 0;
  #writes: number | undefined = 0;
  #output = 0;
  #observed = false;

  add(delta: Totals): void {
    const { inputTokens, cachedInputTokens, cacheWriteInputTokens, outputTokens, reasoningOutputTokens } = delta;
    if (![inputTokens, cachedInputTokens, outputTokens, reasoningOutputTokens].every((n) => Number.isSafeInteger(n) && n >= 0)) return;
    if (inputTokens || cachedInputTokens || outputTokens || reasoningOutputTokens || cacheWriteInputTokens) this.#observed = true;
    this.#input += inputTokens;
    this.#reads += cachedInputTokens;
    this.#output += outputTokens;
    if (this.#writes !== undefined) {
      this.#writes = cacheWriteInputTokens !== undefined && Number.isSafeInteger(cacheWriteInputTokens) && cacheWriteInputTokens >= 0
        ? this.#writes + cacheWriteInputTokens : undefined;
    }
  }

  result() {
    if (!this.#observed) return {};
    const reads = Math.min(this.#reads, this.#input);
    const writes = this.#writes === undefined ? undefined : Math.min(this.#writes, this.#input - reads);
    return {
      input_tokens: this.#input - reads - (writes ?? 0), output_tokens: this.#output,
      cache_read_input_tokens: reads, cache_creation_input_tokens: writes,
    };
  }
}
