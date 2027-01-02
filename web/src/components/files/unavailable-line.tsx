import { ArchiveIcon, CloudOffIcon, FolderClockIcon, FolderXIcon, HourglassIcon, ShieldAlertIcon, SquareTerminalIcon, TimerOffIcon, WifiOffIcon } from "lucide-react"

import { unavailableText, type FilesLine } from "./files-text"

const ICONS = {
  archived: ArchiveIcon,
  folder: FolderClockIcon,
  offline: WifiOffIcon,
  unreachable: CloudOffIcon,
  timeout: TimerOffIcon,
  busy: HourglassIcon,
  // The Changes tab's own: the folder in no repository, no git on the device, the repository refused.
  notRepository: FolderXIcon,
  noGit: SquareTerminalIcon,
  unsafe: ShieldAlertIcon,
}

/**
 * The one line in a Files, file, Changes or diff tab's top row that says
 * why what it shows can't be read again now, or that its last re-read
 * failed for a passing reason (what was read before stays shown). It takes all the room
 * between the title and the buttons at the row's end, which don't move,
 * its text starting at the title's side. The title beside it is as wide as its own
 * text, at most 45% of the row (`max-w-[45%]` where the rows are laid out), so no room stands
 * empty beside a short title while this is cut short. Cut short, its whole
 * sentence is in the tooltip. `text`: the Changes tab's words for its own
 * causes (the Files tab's otherwise).
 */
export function UnavailableLine({ cause, text }: { cause: FilesLine | "notRepository" | "noGit" | "unsafe"; text?: string }) {
  const Icon = ICONS[cause]
  const sentence = text ?? unavailableText(cause as FilesLine)
  return (
    <p
      role="status"
      className="flex min-w-0 flex-1 items-center gap-1.5 text-xs text-muted-foreground"
      title={sentence}
      data-files-unavailable={cause}
    >
      <Icon className="size-3.5 shrink-0" aria-hidden />
      <span className="min-w-0 truncate">{sentence}</span>
    </p>
  )
}
