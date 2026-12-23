import { WifiOffIcon } from "lucide-react"
import { useTranslation } from "react-i18next"

import { Spinner } from "@/components/ui/spinner"
import { cn } from "@/lib/utils"
import type { Connection } from "@/state/connection"

/** A small box under the page's title row, over the conversation: it takes no room, so nothing moves when it comes and goes. */
const PILL = "absolute inset-x-4 top-13 z-10 mx-auto flex w-fit max-w-[calc(100%-2rem)] items-center rounded-md border bg-background text-sm shadow-sm"

/**
 * Says the conversation isn't live once the loss has been noticed (the
 * provider decides when, from when the connection was lost, so switching
 * pages doesn't hide it): reconnecting (it retries by itself, every ten seconds at most) or offline. Disappears as soon as the connection is
 * back. The live region before it stays mounted, so announcements are made.
 */
export function ConnectionBanner({
  connection,
  noticed,
}: {
  connection: Connection
  /** The loss has lasted long enough to show. */
  noticed: boolean
}) {
  const { t } = useTranslation()
  const visible = noticed && connection.kind !== "connected"

  let announcement = ""
  if (visible) {
    announcement =
      connection.kind === "offline" ? t("session.connection.offline") : t("session.connection.reconnectingNow")
  }

  let banner = null
  if (visible && connection.kind === "offline") {
    banner = (
      <div className={cn(PILL, "gap-2 px-3.5 py-1.5")} data-connection={connection.kind}>
        <WifiOffIcon className="size-4 shrink-0 text-muted-foreground" aria-hidden />
        <span aria-hidden className="select-text">
          {t("session.connection.offline")}
        </span>
      </div>
    )
  } else if (visible && connection.kind === "reconnecting") {
    banner = (
      <div className={cn(PILL, "gap-2 px-3.5 py-1.5")} data-connection={connection.kind}>
        <Spinner className="text-muted-foreground" aria-hidden />
        <span className="min-w-0 truncate select-text" aria-hidden>
          {t("session.connection.reconnectingNow")}
        </span>
      </div>
    )
  }

  return (
    <>
      <span role="status" className="sr-only">
        {announcement}
      </span>
      {banner}
    </>
  )
}
