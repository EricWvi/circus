import { Trans, useTranslation } from "react-i18next"
import { Link } from "react-router"

import { sessionPath } from "@/lib/tree"
import { cn } from "@/lib/utils"

/**
 * The session a memory change came from, as the server names it: its
 * name, linked to its page (it may be archived); a short id when it was
 * deleted (no name); "not from a session" for changes a worker made.
 */
export function MemorySession({
  projectId,
  sessionId,
  sessionName,
  linkClassName,
}: {
  projectId: string
  sessionId: string
  sessionName: string
  /** For the link only (a plain name stays under a row's link). */
  linkClassName?: string
}) {
  const { t } = useTranslation()
  if (sessionId === "") return <span className="italic">{t("memory.notFromSession")}</span>
  const label =
    sessionName === "" ? (
      <span className="font-mono" title={t("memory.deletedSession")} data-memory-session={sessionId}>
        {sessionId.slice(0, 8)}
      </span>
    ) : (
      <Link
        to={sessionPath({ projectId, sessionId })}
        className={cn(
          "rounded-sm font-mono text-foreground underline decoration-muted-foreground/50 underline-offset-4 outline-none hover:decoration-foreground focus-visible:ring-2 focus-visible:ring-ring/50",
          linkClassName,
        )}
        data-memory-session={sessionId}
        data-session-link={sessionId}
      >
        {sessionName}
      </Link>
    )
  // Trans fills the label with the value: the text it shows.
  return <Trans i18nKey="memory.by" values={{ session: sessionName || sessionId.slice(0, 8) }} components={{ session: label }} />
}
