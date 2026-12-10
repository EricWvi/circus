// A provider's usage windows as the providers section shows them: only the
// windows this client has names for and the per-model ones, in the order
// the CLI (or Codex) gave them, each reset once its reset time has passed
// (the stored value is from before the reset, and nothing has reported
// since). Codex reports windows per rate-limit bucket; those of a bucket
// other than its unnamed one ("codex") are labelled with the bucket. A
// per-model window is labelled with the model it applies to.

import type { ModelProvider, OfferedModel, ProviderUsage, UsageWindow, UsageWindowStatus, WorkerModels } from "@/api/types"
import { modelName } from "@/lib/models"

/** The windows the UI names, by the CLI's (or Codex's) names. */
export const USAGE_WINDOWS = ["five_hour", "seven_day", "seven_day_opus", "seven_day_sonnet", "primary", "secondary"] as const

export type UsageWindowName = (typeof USAGE_WINDOWS)[number]

const isKnownWindow = (name: string): name is UsageWindowName => (USAGE_WINDOWS as readonly string[]).includes(name)

/** Whether the UI shows the window: one it names, or a per-model one. */
export const isShownWindow = (w: Pick<UsageWindow, "name" | "modelScoped">) => w.modelScoped === true || isKnownWindow(w.name)

/**
 * Whether the window applies to `model`, as the scheduler judges it: every
 * account window does; a per-model one when its match isn't empty and the
 * lowercased model id contains it.
 */
export const appliesToModel = (w: Pick<UsageWindow, "modelScoped" | "modelMatch">, model: string) =>
  w.modelScoped !== true || (!!w.modelMatch && model.toLowerCase().includes(w.modelMatch))

/** How a window is coloured: amber near the limit, red past it, otherwise neutral. */
export type UsageTone = "neutral" | "warning" | "danger"

export interface UsageWindowView {
  /** Unique among the views: the name, after the bucket when there is one. */
  key: string
  /**
   * The window's name the UI has a label for; `model` for a per-model
   * window, labelled with `model`.
   */
  name: UsageWindowName | "model"
  /**
   * A per-model window's model: the display name of a model the provider
   * offers or any provider knows, else the window's match as it is; empty
   * when the window names none. Empty for other windows.
   */
  model: string
  /** Codex's bucket, when it isn't the unnamed one; empty otherwise. */
  limit: string
  /** Whole percent used, 0 to 100; 0 once its reset time has passed. */
  percent: number
  /** Its reset time has passed since it was reported: the usage is new, and unknown until reported again. */
  reset: boolean
  /** 0 when the CLI gave none. */
  resetsAtUnixMs: number
  tone: UsageTone
}

const tones: Record<Exclude<UsageWindowStatus, "unspecified">, UsageTone> = {
  allowed: "neutral",
  allowed_warning: "warning",
  rejected: "danger",
}

/** From this much used, a window without a status (always so for Codex) is near its limit. */
export const WARNING_UTILIZATION = 0.8

/**
 * A window's tone: its status says, when it has one; without one (Codex
 * reports none, nor does a CLI at times) its utilization does: amber from
 * 80 % on, red once it is all used.
 */
function toneOf(status: UsageWindowStatus, utilization: number): UsageTone {
  if (status !== "unspecified") return tones[status]
  if (utilization >= 1) return "danger"
  return utilization >= WARNING_UTILIZATION ? "warning" : "neutral"
}

/**
 * The model a per-model window with `match` (a model id lowercased, without
 * a context suffix) applies to, by name: the display name (the id when it
 * has none) of a model the provider offers whose lowercased id is the
 * match, else of the first whose lowercased id contains it (a model with a
 * context suffix); else the match's display name as any provider's workers
 * name it, else the match as it is; empty for an empty match.
 */
export function modelWindowLabel(
  match: string,
  offered: readonly Pick<OfferedModel, "modelId" | "displayName">[],
  providers: readonly Pick<ModelProvider, "workerModels">[] = [],
): string {
  if (match === "") return ""
  const model =
    offered.find((m) => m.modelId.toLowerCase() === match) ?? offered.find((m) => m.modelId.toLowerCase().includes(match))
  if (model) return model.displayName || model.modelId
  return modelName(match, providers).name
}

/** Every model the provider's workers offer with it, in report order. */
export const offeredModels = (workerModels: readonly WorkerModels[] | undefined): OfferedModel[] =>
  (workerModels ?? []).flatMap((w) => w.models)

/** What names per-model windows, and which of them to show. */
export interface UsageWindowsOptions {
  /** The models the window's provider offers, which name the per-model windows first. */
  offered?: readonly Pick<OfferedModel, "modelId" | "displayName">[]
  /** Every provider, whose workers' models name a per-model window's model when its provider offers none. */
  providers?: readonly Pick<ModelProvider, "workerModels">[]
  /** Only the windows that apply to this model (a session's); every window when unset. */
  model?: string
}

/**
 * The windows to show at `now`, each on its own: one past its reset time
 * is reset (and neutral, as its status is just as old), whatever the
 * others say. None without usage.
 */
export function usageWindows(usage: ProviderUsage | undefined, now: number, options: UsageWindowsOptions = {}): UsageWindowView[] {
  if (!usage) return []
  const { offered = [], providers = [], model } = options
  return usage.windows.flatMap((w) => {
    if (!isShownWindow(w) || (model !== undefined && !appliesToModel(w, model))) return []
    const passed = w.resetsAtUnixMs !== 0 && w.resetsAtUnixMs <= now
    const limit = w.codexLimitId && w.codexLimitId !== "codex" ? w.codexLimitId : ""
    const scoped = w.modelScoped === true
    return [
      {
        key: limit ? `${limit}/${w.name}` : w.name,
        name: scoped ? "model" : (w.name as UsageWindowName),
        model: scoped ? modelWindowLabel(w.modelMatch ?? "", offered, providers) : "",
        limit,
        percent: passed ? 0 : Math.round(Math.min(1, Math.max(0, w.utilization)) * 100),
        reset: passed,
        resetsAtUnixMs: w.resetsAtUnixMs,
        tone: passed ? "neutral" : toneOf(w.status, w.utilization),
      },
    ]
  })
}
