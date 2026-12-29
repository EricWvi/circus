import { ArchiveIcon, CloudOffIcon, FolderClockIcon, HourglassIcon, TimerOffIcon, WifiOffIcon } from "lucide-react"

import { unavailableText, type FilesLine } from "./files-text"

const ICONS = { archived: ArchiveIcon, folder: FolderClockIcon, offline: WifiOffIcon, unreachable: CloudOffIcon, timeout: TimerOffIcon, busy: HourglassIcon }

/**
 * The one line in a Files or file tab's top row that says why what it
 * shows can't be read again now, or that its last re-read failed for a
 * passing reason (what was read before stays shown). It takes the room between the title and
 * the buttons at the row's end, which don't move; cut short, its whole
 * sentence is in the tooltip.
 */
export function UnavailableLine({ cause }: { cause: FilesLine }) {
  const Icon = ICONS[cause]
  const text = unavailableText(cause)
  return (
    <p
      role="status"
      className="flex min-w-0 max-w-[55%] shrink items-center gap-1.5 text-xs text-muted-foreground"
      title={text}
      data-files-unavailable={cause}
    >
      <Icon className="size-3.5 shrink-0" aria-hidden />
      <span className="min-w-0 truncate">{text}</span>
    </p>
  )
}
