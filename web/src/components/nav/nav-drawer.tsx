import { useState, type ReactNode } from "react"
import { useTranslation } from "react-i18next"

import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet"
import { useSidebar } from "@/components/ui/sidebar"

import { NavRail } from "./nav-rail"
import type { Section } from "./sections"

/**
 * The phone's navigation, opened by the page header's menu button: the rail
 * on the left and a section's sidebar on the right. It opens on the open
 * page's section's sidebar, or the project tree when that section has none.
 * An icon whose section has a sidebar here switches to it without leaving
 * the page; the other icons go to their section, and the open section's own
 * icon does nothing.
 */
export function NavDrawer({
  current,
  sessionsTo,
  panels,
}: {
  current: Section | undefined
  sessionsTo: string
  /** The sidebars the drawer can show; Sessions always has one. */
  panels: Partial<Record<Section, ReactNode>> & { sessions: ReactNode }
}) {
  const { t } = useTranslation()
  const { openMobile, setOpenMobile } = useSidebar()
  const first = current !== undefined && panels[current] !== undefined ? current : "sessions"
  const [shown, setShown] = useState<Section>(first)
  // Each opening starts from the open page's section.
  const [wasOpen, setWasOpen] = useState(openMobile)
  if (wasOpen !== openMobile) {
    setWasOpen(openMobile)
    if (openMobile) setShown(first)
  }
  const showing = panels[shown] !== undefined ? shown : "sessions"
  const available = (Object.keys(panels) as Section[]).filter((s) => panels[s] !== undefined)

  return (
    <Sheet open={openMobile} onOpenChange={setOpenMobile}>
      <SheetContent
        side="left"
        data-nav-drawer
        showCloseButton={false}
        // Focus goes to the drawer itself, not its first icon, whose tooltip would cover the sidebar.
        onOpenAutoFocus={(event) => {
          event.preventDefault()
          const content = event.currentTarget as HTMLElement
          content.focus()
        }}
        className="w-auto max-w-[calc(100vw-3rem)] flex-row gap-0 bg-sidebar p-0 text-sidebar-foreground sm:max-w-none"
      >
        <SheetHeader className="sr-only">
          <SheetTitle>{t("sidebar.title")}</SheetTitle>
          <SheetDescription>{t("sidebar.description")}</SheetDescription>
        </SheetHeader>
        <NavRail
          current={current}
          sessionsTo={sessionsTo}
          drawer={{ panels: available, shown: showing, show: setShown, close: () => setOpenMobile(false) }}
        />
        <section
          aria-label={t(`sidebar.${showing}`)}
          data-drawer-panel={showing}
          className="flex h-full w-72 min-w-0 flex-col"
        >
          {panels[showing]}
        </section>
      </SheetContent>
    </Sheet>
  )
}
