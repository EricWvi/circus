// What the tabs of the project's pages (its Ledger, issues and memory) and
// the cards that open them have in common: each kind's icon and title.

import { CircleDotIcon, LightbulbIcon, ScrollTextIcon, type LucideIcon } from "lucide-react"

import type { ProjectTabKind, StoredTab } from "@/lib/tab-panel"

export type ProjectTab = Extract<StoredTab, { kind: ProjectTabKind }>

/** Each kind's icon: the one its page had in the project's menu. */
export const PROJECT_TAB_ICONS: Record<ProjectTabKind, LucideIcon> = {
  ledger: ScrollTextIcon,
  issues: CircleDotIcon,
  memory: LightbulbIcon,
}

/** Each kind's title, the same whatever the tab shows: its page's. */
export const PROJECT_TAB_TITLES = {
  ledger: "ledger.title",
  issues: "issues.title",
  memory: "memory.title",
} as const satisfies Record<ProjectTabKind, string>

