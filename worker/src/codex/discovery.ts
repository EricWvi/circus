import type { MessageInitShape } from "@bufbuild/protobuf";
import type { CodexProviderReportSchema } from "@circus/proto/circus/v1/worker_link_pb";
import { clipError } from "../agents/manager.js";
import { validModel, validModelName, type OfferedModel } from "../runner/provider-state.js";
import { AppServerRpcError, REQUEST_MS, type AppServerClient } from "./client.js";
import { whileConnected } from "./processes.js";
import type { GetAccountRateLimitsResponse } from "./protocol/v2/GetAccountRateLimitsResponse.js";
import type { ModelListResponse } from "./protocol/v2/ModelListResponse.js";
import type { RateLimitSnapshot } from "./protocol/v2/RateLimitSnapshot.js";
import type { RateLimitWindow } from "./protocol/v2/RateLimitWindow.js";

type Report = MessageInitShape<typeof CodexProviderReportSchema>;
export type Account = NonNullable<Report["account"]>;
type Catalog = { models: OfferedModel[] };
type Usage = NonNullable<Report["usage"]>;
const catalogs = new WeakMap<AppServerClient, Catalog>();

// The provider messages are nested in worker-link reports. The provider
// package itself is not exported by the worker's proto dependency.
export const NOT_LOGGED_IN = 1;
export const LOGGED_IN = 3;
export const NEEDS_LOGIN = 4;
const EFFORTS = new Set<string>(["none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"]);
const MAX_MODELS = 32;
const MAX_MODEL_PAGES = 32;
const MAX_WINDOWS = 16;

export const permanentAuthFailure = /access token could not be refreshed.*sign in again|refresh token (?:has expired|was already used|was revoked)|government workspace is required/i;

export async function readAccount(client: AppServerClient): Promise<Account> {
  try {
    const { account } = await client.request("account/read", { refreshToken: false });
    return account?.type === "chatgpt" ? {
      state: LOGGED_IN, email: clipError(account.email ?? "", 320), plan: clipError(account.planType ?? "", 64),
    } : { state: NOT_LOGGED_IN };
  } catch (error) {
    if (error instanceof AppServerRpcError && error.matches(permanentAuthFailure)) return { state: NEEDS_LOGIN };
    throw error;
  }
}

/** Consume every cursor before making the picker snapshot visible. */
export async function readCatalog(client: AppServerClient, signal: AbortSignal): Promise<Catalog> {
  const deadline = performance.now() + REQUEST_MS;
  const budget = AbortSignal.any([signal, AbortSignal.timeout(REQUEST_MS)]);
  budget.throwIfAborted();
  const requirements = await whileConnected(client.request("configRequirements/read"), budget);
  const features = requirements.requirements?.featureRequirements;
  const fast = features?.fast_mode !== false;
  // Older app-servers enforce both speeds through the shared Fast gate.
  const ultra = features?.ultrafast_mode !== false && (requirements.supportsIndependentSpeedModes === true || fast);
  const models: OfferedModel[] = [];
  const ids = new Set<string>();
  const cursors = new Set<string>();
  let defaultSeen = false;
  let cursor: string | null = null;
  let pages = 0;
  do {
    budget.throwIfAborted();
    if (++pages > MAX_MODEL_PAGES) throw new Error("Codex model/list exceeded the page budget");
    const page: ModelListResponse = await whileConnected(client.request("model/list", { includeHidden: false, cursor }), budget);
    budget.throwIfAborted();
    if (performance.now() >= deadline) throw new Error("Codex model/list exceeded the time budget");
    for (const model of page.data) {
      if (models.length === MAX_MODELS) break;
      if (model.hidden || !validModel(model.model) || ids.has(model.model)) continue;
      // Codex does not offer Claude-style context variants.
      if (model.model.endsWith("]") && model.model.includes("[")) continue;
      ids.add(model.model);
      const isDefault: boolean = model.isDefault === true && !defaultSeen;
      defaultSeen ||= isDefault;
      const supportedEfforts = new Set(model.supportedReasoningEfforts?.map(({ reasoningEffort }) => reasoningEffort)
        .filter((effort) => EFFORTS.has(effort)));
      const tiers = new Set(model.serviceTiers?.map(({ id }) => id));
      const supportedSpeeds: string[] = [];
      if (fast && tiers.has("priority")) supportedSpeeds.push("fast");
      if (ultra && tiers.has("ultrafast")) supportedSpeeds.push("ultrafast");
      const displayName = clipError(model.displayName ?? "", 128);
      models.push({
        modelId: model.model,
        displayName: validModelName(displayName) ? displayName : "",
        isDefault,
        supportedEfforts: [...supportedEfforts],
        defaultEffort: supportedEfforts.has(model.defaultReasoningEffort) ? model.defaultReasoningEffort : "",
        supportedSpeeds,
      });
    }
    cursor = page.nextCursor;
    if (cursor) {
      if (cursors.has(cursor)) throw new Error("Codex model/list repeated a cursor");
      cursors.add(cursor);
    }
  } while (cursor);
  const catalog = { models };
  catalogs.set(client, catalog);
  return catalog;
}

export async function catalogFor(client: AppServerClient, signal: AbortSignal): Promise<Catalog> {
  signal.throwIfAborted();
  return catalogs.get(client) ?? readCatalog(client, signal);
}

type ObservedWindow = RateLimitWindow & { resetKnownForUsage?: false };
type Bucket = { primary?: ObservedWindow | null; secondary?: ObservedWindow | null };

function windowName(duration: number): string | undefined {
  if (duration === 300) return "five_hour";
  if (duration === 10_080) return "seven_day";
}

export class RateLimits {
  #buckets = new Map<string, Bucket>();

  replace(response: GetAccountRateLimitsResponse): void {
    this.#buckets.clear();
    if (response.rateLimitsByLimitId != null) {
      for (const [id, snapshot] of Object.entries(response.rateLimitsByLimitId)) {
        if (snapshot) this.#store(id, snapshot);
      }
    } else {
      this.#store(response.rateLimits.limitId || "codex", response.rateLimits);
    }
  }

  update(snapshot: Pick<RateLimitSnapshot, "limitId" | "primary" | "secondary">): void {
    this.#merge(snapshot.limitId || "codex", snapshot);
  }

  merge(updates: RateLimits): void {
    for (const [id, bucket] of updates.#buckets) this.#merge(id, bucket);
  }

  usage(): Usage {
    const windows: NonNullable<Usage["windows"]>[number][] = [];
    for (const id of this.#orderedIds()) {
      const bucket = this.#buckets.get(id)!;
      const names = new Set<string>();
      for (const position of ["primary", "secondary"] as const) {
        const window = bucket[position];
        if (!window) continue;
        const duration = window.windowDurationMins ?? 0;
        const durationMinutes = Number.isInteger(duration) && duration > 0 && duration <= 0xffff_ffff ? duration : 0;
        const preferred = windowName(durationMinutes);
        const name = preferred && !names.has(preferred) ? preferred : position;
        names.add(name);
        const resets = (window.resetsAt ?? 0) * 1000;
        windows.push({
          name, durationMinutes, codexLimitId: id,
          utilization: Math.min(1, Math.max(0, window.usedPercent / 100)),
          resetsAtUnixMs: Number.isSafeInteger(resets) && resets > 0 ? BigInt(resets) : 0n,
        });
      }
    }
    return { windows };
  }

  #store(id: string, { primary, secondary }: Bucket): void {
    if (!id || Buffer.byteLength(id) > 128) return;
    if (!Number.isFinite(primary?.usedPercent)) primary = undefined;
    if (!Number.isFinite(secondary?.usedPercent)) secondary = undefined;
    if (!primary && !secondary) return;
    this.#buckets.set(id, { primary, secondary });
    let remaining = MAX_WINDOWS;
    for (const key of this.#orderedIds()) {
      const bucket = this.#buckets.get(key)!;
      if (remaining === 0) {
        this.#buckets.delete(key);
        continue;
      }
      if (bucket.primary) remaining--;
      if (bucket.secondary) {
        if (remaining > 0) remaining--;
        else bucket.secondary = undefined;
      }
    }
  }

  #orderedIds(): string[] {
    const ids = [...this.#buckets.keys()].filter((id) => id !== "codex");
    if (this.#buckets.has("codex")) ids.unshift("codex");
    return ids;
  }

  #merge(id: string, update: Bucket): void {
    if (!update.primary && !update.secondary) return;
    const current = this.#buckets.get(id);
    this.#store(id, {
      primary: mergeWindow(current?.primary, update.primary),
      secondary: mergeWindow(current?.secondary, update.secondary),
    });
  }
}

function mergeWindow(previous: ObservedWindow | null | undefined, update: ObservedWindow | null | undefined): ObservedWindow | null | undefined {
  if (update && !Number.isFinite(update.usedPercent)) return previous;
  if (!previous || !update) return update ?? previous;
  const oldReset = previous.resetKnownForUsage === false ? null : previous.resetsAt;
  const newReset = update.resetKnownForUsage === false ? null : update.resetsAt;
  const bothKnown = oldReset != null && newReset != null;
  if (bothKnown && newReset < oldReset) return previous;
  return {
    usedPercent: bothKnown && newReset === oldReset ? Math.max(previous.usedPercent, update.usedPercent) : update.usedPercent,
    windowDurationMins: update.windowDurationMins ?? previous.windowDurationMins,
    resetsAt: update.resetsAt ?? previous.resetsAt,
    resetKnownForUsage: newReset == null ? false : undefined,
  };
}
