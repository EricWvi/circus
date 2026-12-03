import { useTranslation } from "react-i18next"
import { Link } from "react-router"

import { LIBRARY_SESSIONS_PATH } from "@/lib/library"
import { failureKind, failureText, spaceAfter } from "@/lib/library-text"
import { cn } from "@/lib/utils"

const linkClass =
  "rounded-sm text-foreground underline underline-offset-4 outline-none hover:text-primary focus-visible:ring-2 focus-visible:ring-ring/50"

/**
 * Why a Library action failed: over the quota (with a link to the
 * sessions, which free space), too many uploads at once, an expired
 * upload, or the server's own message.
 */
export function Failure({ error, className }: { error: unknown; className?: string }) {
  const { t } = useTranslation()
  const kind = failureKind(error)
  if (kind === "storage_full") {
    const text = t("library.errors.storageFull")
    return (
      <span className={className} data-failure={kind}>
        {text}
        {spaceAfter(text)}
        <Link to={LIBRARY_SESSIONS_PATH} className={linkClass}>
          {t("library.errors.freeSpace")}
        </Link>
      </span>
    )
  }
  const text = kind === "expired" ? t("library.errors.expired") : failureText(error)
  return (
    <span className={cn("line-clamp-2 break-words", className)} title={text} data-failure={kind}>
      {text}
    </span>
  )
}
