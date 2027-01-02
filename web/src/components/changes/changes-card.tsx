// The new tab's "Changes" card, after "Files": what changed in the
// session's repository. While it is on screen it reads the repository's
// counts (a summary: no file listed); the number of changed files stands
// at its top right as the issues card's count does (it takes no room of
// the card's, so nothing moves when it comes), and a folder in no
// repository, or a device without git, disables it (the line under the
// cards says so). The Files card's reasons disable it too, in the same
// words. On the new session page before its draft there is no session to
// read: the card is there, for the draft it makes, with no count.

import { GitCompareArrowsIcon } from "lucide-react"
import { useTranslation } from "react-i18next"

import { useSessionFilesInfo } from "@/components/files/files-info"
import { BLOCKED_LINE_ID } from "@/components/library/tab-panel-context"
import { HeaderEntryCount } from "@/components/session/header-entry"
import { useNewSessionGate } from "@/components/session/new-session-gate"
import { cn } from "@/lib/utils"

import type { ChangesCardState } from "./changes-card-state"

/** The card; none where the page has no files (an agent's dialog). */
export function ChangesCard({ className, state, onChoose }: { className: string; state: ChangesCardState; onChoose: () => void }) {
  const { t } = useTranslation()
  const info = useSessionFilesInfo()
  const gate = useNewSessionGate()
  if (!info && !gate) return null
  const filesEnabled = gate ? !gate.blocker && !(info === null && gate.offline) && (info?.blocker ?? null) === null : info!.blocker === null
  const enabled = filesEnabled && state.blocker === null
  const count = state.count
  return (
    <button
      type="button"
      disabled={!enabled}
      aria-describedby={enabled ? undefined : BLOCKED_LINE_ID}
      className={cn(className, enabled ? "cursor-pointer hover:bg-muted" : "cursor-not-allowed text-muted-foreground opacity-60")}
      onClick={onChoose}
      data-changes-card
    >
      <span className="flex w-full items-center justify-between gap-2">
        <GitCompareArrowsIcon className={cn("size-4", enabled && "text-muted-foreground")} aria-hidden />
        {enabled && count !== null && <HeaderEntryCount count={count} className="inline" />}
      </span>
      <span className="truncate">
        {t("changes.title")}
        {enabled && count !== null && <span className="sr-only">{` ${t("changes.cardCount", { count })}`}</span>}
      </span>
    </button>
  )
}
