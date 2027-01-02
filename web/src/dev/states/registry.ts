// The states panel's scenarios ("entries"): each lands the mock on one
// showcase, a view that shows as many states of one kind of thing at once
// as it can. Mutually exclusive variants of one place are its sub-states.
// Loading and failure states have no entries: the global switches layer
// them over any entry.

import type { MockPresetName } from "@/api/mock/presets"

import type { PlayFn } from "./play"

/** Who is signed in: a demo account, nobody on the seeded server, or nobody on an uninitialized one. */
export type Account = "eric" | "dev" | "signedOut" | "none"

/** Text of the panel in both languages; registered in the `devStates` namespace. */
export interface Text {
  en: string
  zh: string
}

/** How a scenario is set up; a sub-state's fields override its entry's. */
export interface Setup {
  /** The mock presets it needs, added to its entry's. */
  presets?: MockPresetName[]
  /** "eric" when no entry or sub-state says otherwise. */
  account?: Account
  /** The path (and query) it lands on. */
  route?: string
  /** Runs once the app renders: opens dialogs and menus, fills forms, sends messages. */
  play?: PlayFn
  /**
   * What shows once a scenario without a play has loaded, instead of one of
   * its entry's keys: an i18n key whose text shows in the page's main area
   * or a dialog, menu or popover over it, or a check of its own (for what
   * shows elsewhere, such as the sidebar). A sub-state's replaces its
   * entry's.
   */
  landmark?: string | PlayFn
}

export interface SubState extends Setup {
  /** Unique in its entry; the URL's `mockVariant`. */
  id: string
  title: Text
}

export interface Entry extends Setup {
  /** Unique; the URL's `mockState`. Dotted, starting with its category's prefix. */
  id: string
  category: CategoryId
  title: Text
  /** Has a narrow-window layout: `task web:states -- --shots` also shoots it 390 px wide. */
  narrow?: true
  /** The i18n keys it shows (the main ones), for search and coverage. */
  keys: string[]
  subStates?: SubState[]
  route: string
}

/** The categories, in the panel's order. */
export const CATEGORIES = [
  { id: "auth", title: { en: "Sign-in and setup", zh: "登录与初始化" } },
  { id: "shell", title: { en: "Shell and navigation", zh: "外框与导航" } },
  { id: "projects", title: { en: "Projects", zh: "项目" } },
  { id: "session", title: { en: "Session: status and chrome", zh: "会话：状态与外框" } },
  { id: "chat", title: { en: "Session: conversation", zh: "会话：对话内容" } },
  { id: "tabs", title: { en: "Session: tab panel", zh: "会话：标签页面板" } },
  { id: "git", title: { en: "Session: Git", zh: "会话：Git" } },
  { id: "team", title: { en: "Team: main sessions and agents", zh: "团队：主会话与 agent" } },
  { id: "devices", title: { en: "Devices and workers", zh: "设备与工作节点" } },
  { id: "providers", title: { en: "Providers and login", zh: "提供方与登录" } },
  { id: "ledger", title: { en: "Ledger", zh: "Ledger" } },
  { id: "memory", title: { en: "Memory", zh: "记忆" } },
  { id: "issues", title: { en: "Issues", zh: "Issue" } },
  { id: "library", title: { en: "Library", zh: "资料空间" } },
] as const satisfies readonly { id: string; title: Text }[]

export type CategoryId = (typeof CATEGORIES)[number]["id"]

/** The most entries a category may have. */
export const MAX_PER_CATEGORY = 8

/** A scenario as the mock sets it up: an entry, or one of its sub-states. */
export interface Scenario {
  entry: Entry
  subState: SubState | null
  presets: MockPresetName[]
  account: Account
  route: string
  play: PlayFn | undefined
  landmark: string | PlayFn | undefined
}

/** The scenario of `entry` and its sub-state `subStateId` (the entry alone for null or an unknown id). */
export function scenarioOf(entry: Entry, subStateId: string | null): Scenario {
  const subState = entry.subStates?.find((s) => s.id === subStateId) ?? null
  return {
    entry,
    subState,
    presets: [...new Set([...(entry.presets ?? []), ...(subState?.presets ?? [])])],
    account: subState?.account ?? entry.account ?? "eric",
    route: subState?.route ?? entry.route,
    play: subState ? (subState.play ?? entry.play) : entry.play,
    landmark: subState?.landmark ?? entry.landmark,
  }
}
