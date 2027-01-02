import type { ReactNode } from "react"

import { cn } from "@/lib/utils"

/**
 * The word on one of the session header's entries (background tasks,
 * agents, Ledger), after its icon. A narrow header drops the word and keeps
 * the number; a very narrow one shows the icon alone. So the button carries
 * its own accessible name.
 */
export function HeaderEntryLabel({ children }: { children: ReactNode }) {
  return (
    <span className="hidden @xl:inline" aria-hidden>
      {children}
    </span>
  )
}

/**
 * The number after the word, on a round patch: the same on every entry.
 * Absent at zero, and in a very narrow header (it outlasts the word).
 * `more`: there are more than it counted ("50+").
 */
export function HeaderEntryCount({ count, more = false, className }: { count: number; more?: boolean; className?: string }) {
  if (count <= 0) return null
  return (
    <span
      className={cn(
        "hidden min-w-4 rounded-full bg-muted px-1 text-center text-xs leading-4 text-foreground tabular-nums @md:inline",
        className,
      )}
      aria-hidden
      data-header-entry-count
    >
      {count}
      {more && "+"}
    </span>
  )
}
