
// Provider usage from rate_limit_event and models from supportedModels().
// Filter individual entries to keep reports within the protocol limits.
import type { MessageInitShape } from "@bufbuild/protobuf";
import type { ModelsReportSchema } from "@circus/proto/circus/v1/worker_link_pb";
import { clipUtf8 } from "./approvals.js";

/** ProviderUsage.windows holds at most this many. */
export const MAX_ENTRIES = 16;
const WINDOW_NAME = /^[a-z0-9_]{1,64}$/;
const MAX_MODEL_BYTES = 256;
const MAX_NAME_BYTES = 128;
const OVERAGE_WINDOW = "seven_day_overage_included";

/**
 * ProviderUsage.Window.Status by the CLI's status (UNSPECIFIED, 0, for any
 * other). @circus/proto does not export provider_pb, so the values are
 * written here.
 */
const STATUSES = new Map([["allowed", 1], ["allowed_warning", 2], ["rejected", 3]]);

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** One window of a ProviderUsage, as its init shape. */
export interface UsageWindow {
  name: string;
  utilization: number;
  resetsAtUnixMs: bigint;
  status: number;
  modelScoped?: boolean;
  modelMatch?: string;
  durationMinutes?: number;
}

export type OfferedModel = NonNullable<MessageInitShape<typeof ModelsReportSchema>["models"]>[number];

/**
 * The usage windows in a rate_limit_event, or undefined when it carries
 * no usable account window. Its unifiedWindows
 * (not in the SDK's types) maps each window's name to its utilization (a
 * fraction), resetsAt (Unix seconds) and status. Windows with a name the
 * protocol does not take, a utilization that is not a finite number of at
 * least 0, or a resetsAt whose milliseconds are not a safe integer, are
 * left out. Account windows keep the CLI's names and order. If there is
 * room, append the event's overage window scoped to the confirmed model.
 */
export function usageOf(info: unknown, modelId?: string): UsageWindow[] | undefined {
  const windows = isRecord(info) ? info.unifiedWindows : undefined;
  if (!isRecord(windows)) return undefined;
  const account: UsageWindow[] = [];
  for (const [name, w] of Object.entries(windows)) {
    if (account.length === MAX_ENTRIES) break;
    if (name === OVERAGE_WINDOW || !WINDOW_NAME.test(name)) continue;
    const window = usageWindow(name, w);
    if (window) account.push(window);
  }
  if (!account.length) return undefined;
  if (account.length === MAX_ENTRIES || windows[OVERAGE_WINDOW] === undefined || !modelId) return account;
  const modelMatch = clipUtf8(modelId.replace(/\[[^[\]]*\]$/, "").toLowerCase().toWellFormed(), 64);
  if (!modelMatch) return account;
  const name = `model_${modelMatch.replace(/[^a-z0-9]+/g, "_")}`.slice(0, 64);
  const overage = usageWindow(name, windows[OVERAGE_WINDOW]);
  if (overage && !account.some((window) => window.name === name)) {
    account.push({ ...overage, modelScoped: true, modelMatch, durationMinutes: 10080 });
  }
  return account;
}

function usageWindow(name: string, value: unknown): UsageWindow | undefined {
  if (!isRecord(value)) return undefined;
  const { utilization, resetsAt, status } = value;
  const resets = typeof resetsAt === "number" && resetsAt > 0 ? Math.round(resetsAt * 1000) : 0;
  if (typeof utilization !== "number" || !Number.isFinite(utilization) || utilization < 0 || !Number.isSafeInteger(resets)) return undefined;
  return { name, utilization, resetsAtUnixMs: BigInt(resets), status: typeof status === "string" ? STATUSES.get(status) ?? 0 : 0 };
}

const bytes = (s: string) => Buffer.byteLength(s, "utf8");

/** A model id as the control plane takes one: 1 to 256 bytes, no whitespace or control characters. */
export const validModel = (m: unknown): m is string =>
  typeof m === "string" && m !== "" && m.isWellFormed() && bytes(m) <= MAX_MODEL_BYTES && !/[\s\p{Cc}]/u.test(m);

/** A control, invisible or direction character a display name may not hold (store.IsForbiddenDisplayRune). */
function forbidden(cp: number): boolean {
  return cp < 0x20 || (cp >= 0x7f && cp <= 0x9f) || (cp >= 0x200b && cp <= 0x200f) || cp === 0x061c || cp === 0xfeff ||
    (cp >= 0x202a && cp <= 0x202e) || (cp >= 0x2066 && cp <= 0x2069) || cp === 0x2028 || cp === 0x2029;
}
export const validModelName = (name: unknown): name is string =>
  typeof name === "string" && name.isWellFormed() && bytes(name) <= MAX_NAME_BYTES &&
    ![...name].some((ch) => forbidden(ch.codePointAt(0)!));

const ALIASES = ["fable", "opus", "sonnet", "haiku"];

/**
 * The CLI uses aliases as row values even with provider overrides. Keep the
 * first occurrence of each resolved model ID, including any context suffix.
 */
export function modelsOf(models: unknown): OfferedModel[] | undefined {
  if (!Array.isArray(models)) return undefined;
  const rows = (models as unknown[]).filter(isRecord);
  const out: OfferedModel[] = [];
  const seen = new Set<string>();
  for (const alias of ALIASES) {
    const row = rows.find((row) => row.value === alias);
    const modelId = row?.resolvedModel;
    if (!row || !validModel(modelId) || seen.has(modelId)) continue;
    seen.add(modelId);
    const description = typeof row.description === "string" ? row.description : "";
    const separator = description.indexOf(" · ");
    const name = separator < 0 ? "" : description.slice(0, separator).trim();
    const displayName = [name, row.displayName, modelId].find(
      (name): name is string => validModelName(name) && name.trim() !== "",
    ) ?? "";
    const levels = ["low", "medium", "high", "xhigh", "max"];
    const offered = row.supportedEffortLevels;
    const supportedEfforts = row.supportsEffort === false ? [] : Array.isArray(offered)
      ? [...new Set(offered.filter((value): value is string => levels.includes(value)))] : levels;
    out.push({ modelId, displayName, supportedEfforts, supportedSpeeds: row.supportsFastMode === true ? ["fast"] : [] });
  }
  return out;
}
