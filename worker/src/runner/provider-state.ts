
// What a CLI learns about its provider, as a ProviderReport carries it:
// the subscription's usage windows from a rate_limit_event, and what the
// provider's model values resolve to from supportedModels(). Entries past
// the protocol's limits are left out here, so one odd entry does not get
// the whole report refused.

/** ProviderUsage.windows and ProviderReport.models hold at most this many. */
export const MAX_ENTRIES = 16;
const WINDOW_NAME = /^[a-z0-9_]{1,64}$/;
const MAX_MODEL_BYTES = 256;
const MAX_NAME_BYTES = 128;

/**
 * ProviderUsage.Window.Status by the CLI's status (UNSPECIFIED, 0, for any
 * other). @circus/proto does not export provider_pb, so the values are
 * written here.
 */
const STATUSES: Record<string, number> = { allowed: 1, allowed_warning: 2, rejected: 3 };

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** One window of a ProviderUsage, as its init shape. */
export interface UsageWindow {
  name: string;
  utilization: number;
  resetsAtUnixMs: bigint;
  status: number;
}

/** One ResolvedModel, as its init shape. */
export interface Resolved {
  value: string;
  modelId: string;
  displayName: string;
}

/**
 * The usage windows in a rate_limit_event's rate_limit_info, or undefined
 * when it carries no usable unified window. Its unifiedWindows
 * (not in the SDK's types) maps each window's name to its utilization (a
 * fraction), resetsAt (Unix seconds) and status. Windows with a name the
 * protocol does not take, a utilization that is not a finite number of at
 * least 0, or a resetsAt whose milliseconds are not a safe integer, are
 * left out; names are kept as given, in the CLI's order. Never throws.
 */
export function usageOf(info: unknown): UsageWindow[] | undefined {
  const windows = isRecord(info) ? info.unifiedWindows : undefined;
  if (!isRecord(windows)) return undefined;
  const out: UsageWindow[] = [];
  for (const [name, w] of Object.entries(windows)) {
    if (out.length === MAX_ENTRIES) break;
    if (!WINDOW_NAME.test(name) || !isRecord(w)) continue;
    const { utilization, resetsAt, status } = w;
    if (typeof utilization !== "number" || !(utilization >= 0) || !Number.isFinite(utilization)) continue;
    let resets = 0;
    if (typeof resetsAt === "number" && resetsAt > 0) {
      resets = Math.round(resetsAt * 1000);
      // Past what a Unix ms time can be (an overflow included): a bad window.
      if (!Number.isSafeInteger(resets)) continue;
    }
    out.push({ name, utilization, resetsAtUnixMs: BigInt(resets), status: typeof status === "string" ? STATUSES[status] ?? 0 : 0 });
  }
  return out.length ? out : undefined;
}

const bytes = (s: string) => Buffer.byteLength(s, "utf8");

/** A model id as the control plane takes one: 1 to 256 bytes, no whitespace or control characters. */
export const validModel = (m: unknown): m is string =>
  typeof m === "string" && m !== "" && bytes(m) <= MAX_MODEL_BYTES && !/[\s\p{Cc}]/u.test(m);

/** A control, invisible or direction character a display name may not hold (store.IsForbiddenDisplayRune). */
function forbidden(cp: number): boolean {
  return cp < 0x20 || (cp >= 0x7f && cp <= 0x9f) || (cp >= 0x200b && cp <= 0x200f) || cp === 0x061c || cp === 0xfeff ||
    (cp >= 0x202a && cp <= 0x202e) || (cp >= 0x2066 && cp <= 0x2069) || cp === 0x2028 || cp === 0x2029;
}
const hasForbidden = (s: string) => [...s].some((ch) => forbidden(ch.codePointAt(0)!));

/** s cut to at most max UTF-8 bytes, on a code point boundary. */
function clip(s: string, max: number): string {
  let out = "";
  for (const ch of s) {
    if (bytes(out + ch) > max) break;
    out += ch;
  }
  return out;
}

/** The aliases, with the variable an API endpoint maps each to a model id with. */
const ALIASES = [
  ["fable", "ANTHROPIC_DEFAULT_FABLE_MODEL"], ["opus", "ANTHROPIC_DEFAULT_OPUS_MODEL"],
  ["sonnet", "ANTHROPIC_DEFAULT_SONNET_MODEL"], ["haiku", "ANTHROPIC_DEFAULT_HAIKU_MODEL"],
] as const;

/**
 * The model values the lease's provider offers (Provider.models), from its
 * launch environment: for each alias its ANTHROPIC_DEFAULT_*_MODEL, else
 * the alias itself (an OAuth token provider sets none: the four aliases).
 */
export function offeredModels(env: ReadonlyArray<{ name: string; value: string }>): string[] {
  const vars = new Map(env.map((v) => [v.name, v.value]));
  return [...new Set(ALIASES.map(([alias, name]) => vars.get(name) || alias))];
}

/**
 * The resolved models in supportedModels()'s answer, or undefined when
 * nothing in it is usable: each row whose value is one of offered (the provider's
 * models), with its resolvedModel as the model id, and as the display name
 * its description up to " · ", trimmed ("Opus 5.5 · Best for ..." is
 * "Opus 5.5"), else the model id. Rows without a valid value or resolved
 * model are left out, and so are repeated values; at most MAX_ENTRIES,
 * counted after that filter. Never throws, whatever the SDK answered.
 */
export function modelsOf(models: unknown, offered: readonly string[]): Resolved[] | undefined {
  if (!Array.isArray(models)) return undefined;
  const out: Resolved[] = [];
  const seen = new Set<string>();
  for (const m of models as unknown[]) {
    if (out.length === MAX_ENTRIES) break;
    if (!isRecord(m) || !validModel(m.value) || !offered.includes(m.value) || !validModel(m.resolvedModel) || seen.has(m.value)) continue;
    seen.add(m.value);
    const description = typeof m.description === "string" ? m.description : "";
    const at = description.indexOf(" · ");
    let name = at >= 0 ? description.slice(0, at).trim() : "";
    if (!name || bytes(name) > MAX_NAME_BYTES || hasForbidden(name)) name = clip(m.resolvedModel, MAX_NAME_BYTES);
    out.push({ value: m.value, modelId: m.resolvedModel, displayName: name });
  }
  return out.length ? out : undefined;
}
