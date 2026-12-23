import type { ReactNode } from "react"

import { Separator } from "@/components/ui/separator"
import { SidebarTrigger } from "@/components/ui/sidebar"
import { cn } from "@/lib/utils"

/**
 * The bar at the top of every main-area page. On a phone it starts with the
 * button that opens the navigation drawer; on a wide screen the sidebar has
 * its own button.
 */
export function PageHeader({
  children,
  actions,
  floating = false,
}: {
  children: ReactNode
  actions?: ReactNode
  /**
   * No bar: the row lies over the top of what scrolls under it (a
   * conversation), which fades out behind it. The parent is `relative`, and
   * what scrolls leaves the row's height free at its start.
   */
  floating?: boolean
}) {
  return (
    <header
      className={cn(
        "@container flex h-12 shrink-0 items-center gap-2 px-3",
        floating
          // The fade reaches below the row: solid behind its text, then clear over 2.25rem.
          ? "absolute inset-x-0 top-0 isolate z-10 before:pointer-events-none before:absolute before:inset-x-0 before:top-0 before:-z-10 before:h-18 before:bg-linear-to-b before:from-background before:from-50% before:to-transparent"
          : "border-b",
      )}
    >
      <SidebarTrigger className="md:hidden" />
      {!floating && <Separator orientation="vertical" className="mr-1 data-vertical:h-4 data-vertical:self-center md:hidden" />}
      <div className="flex min-w-0 flex-1 items-center gap-2 text-sm">{children}</div>
      {actions}
    </header>
  )
}
