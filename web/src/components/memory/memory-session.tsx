import { Trans, useTranslation } from "react-i18next"
import { Link } from "react-router"

import { sessionPath } from "@/lib/tree"
import { cn } from "@/lib/utils"

/**
 * The session a change came from, as the server names it: its name,
 * linked to its page (it may be archived); for a deleted session (no
 * name) the commit's author, which kept its name, else a short id. Without
 * a session, the commit's `author` when given (the importing user, the
 * worker that opened the changeset), else "not from a session".
 */
export function SessionRef({
  projectId,
  sessionId,
  sessionName,
  author = "",
  linkClassName,
}: {
  projectId: string
  sessionId: string
  sessionName: string
  author?: string
  /** For the link only (a plain name stays under a row's link). */
  linkClassName?: string
}) {
  const { t } = useTranslation()
  if (sessionId === "") {
    if (author === "") return <span className="italic">{t("memory.notFromSession")}</span>
    return (
      <span className="font-mono" data-commit-author>
        {author}
      </span>
    )
  }
  if (sessionName === "") {
    return (
      <span className="font-mono" title={t("memory.deletedSession")} data-memory-session={sessionId}>
        {author || sessionId.slice(0, 8)}
      </span>
    )
  }
  return (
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
}

/** "by <session>", or "not from a session" without a session or an author (see `SessionRef`). */
export function MemorySession(props: Parameters<typeof SessionRef>[0]) {
  const { sessionId, sessionName, author = "" } = props
  if (sessionId === "" && author === "") return <SessionRef {...props} />
  const text = sessionName || author || sessionId.slice(0, 8)
  // Trans fills the label with the value: the text it shows.
  return <Trans i18nKey="memory.by" values={{ session: text }} components={{ session: <SessionRef {...props} /> }} />
}
