import type { ReactNode } from "react"

import { SectionToggle } from "@/components/nav/section-toggle"
import { useHasSectionSidebar } from "@/components/nav/sections"
import { Separator } from "@/components/ui/separator"
import { cn } from "@/lib/utils"

/** The bar at the top of every main-area page. */
export function PageHeader({ children, actions }: { children: ReactNode; actions?: ReactNode }) {
  const hasSidebar = useHasSectionSidebar()
  return (
    <header className="@container flex h-12 shrink-0 items-center gap-2 border-b px-3">
      <SectionToggle />
      <Separator
        orientation="vertical"
        className={cn("mr-1 data-vertical:h-4 data-vertical:self-center", !hasSidebar && "md:hidden")}
      />
      <div className="flex min-w-0 flex-1 items-center gap-2 text-sm">{children}</div>
      {actions}
    </header>
  )
}
