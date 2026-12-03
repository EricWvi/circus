import { LibraryIcon, MessagesSquareIcon, MonitorSmartphoneIcon, type LucideIcon } from "lucide-react"
import type { MouseEvent } from "react"
import { useTranslation } from "react-i18next"
import { Link } from "react-router"

import { useCurrentUser } from "@/api/hooks"
import { BrandMark } from "@/components/brand"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import { UserMenu } from "@/components/user-menu"
import { LIBRARY_PATH } from "@/lib/library"
import { cn } from "@/lib/utils"

import { SECTIONS, type Section } from "./sections"

const ICONS: Record<Section, LucideIcon> = {
  sessions: MessagesSquareIcon,
  library: LibraryIcon,
  devices: MonitorSmartphoneIcon,
}

/** In the phone's drawer, the rail switches the sidebar beside it rather than the page. */
export interface DrawerRail {
  /** The sections whose sidebar the drawer can show: a tap shows it, without leaving the page. */
  panels: readonly Section[]
  /** The section whose sidebar the drawer shows: pressed, and shaded when it isn't the page's (which has the bar). */
  shown: Section
  show: (section: Section) => void
  /** Closes the drawer, as a tap that leaves the page does. */
  close: () => void
}

const item =
  "relative flex h-10 w-full items-center justify-center text-muted-foreground outline-hidden ring-sidebar-ring ring-inset hover:text-sidebar-foreground focus-visible:ring-2 aria-[current=page]:text-sidebar-foreground [&_svg]:size-5"

/**
 * The narrow column of icons at the far left: the brand (home), then one
 * icon per section, the open one marked by a bar on its left edge, and the
 * user's avatar at the bottom. Each icon names its section in a tooltip.
 */
export function NavRail({
  current,
  sessionsTo,
  drawer,
  className,
}: {
  /** The section of the open page. */
  current: Section | undefined
  /** Where the Sessions icon goes: the last Sessions page open, so the user comes back to it. */
  sessionsTo: string
  drawer?: DrawerRail
  className?: string
}) {
  const { t } = useTranslation()
  const { user } = useCurrentUser()
  const to: Record<Section, string> = { sessions: sessionsTo, library: LIBRARY_PATH, devices: "/devices" }
  // In the drawer a link to another page closes it; the open section's own icon does nothing.
  const follow = (section: Section | undefined) => (event: MouseEvent) => {
    if (!drawer) return
    if (section !== undefined && section === current) event.preventDefault()
    else drawer.close()
  }
  return (
    <div
      data-nav-rail
      className={cn("flex h-full w-11 shrink-0 flex-col border-r bg-rail text-sidebar-foreground", className)}
    >
      <Link
        to="/"
        aria-label={t("app.name")}
        className="flex h-12 shrink-0 items-center justify-center outline-hidden ring-sidebar-ring ring-inset focus-visible:ring-2"
        onClick={follow(undefined)}
      >
        <BrandMark className="size-3.5" />
      </Link>
      <nav aria-label={t("sidebar.sections")}>
        <ul className="flex flex-col">
          {SECTIONS.map((section) => {
            const Icon = ICONS[section]
            const label = t(`sidebar.${section}`)
            const isCurrent = section === current
            const content = (
              <>
                {isCurrent && (
                  <span aria-hidden data-rail-marker className="absolute inset-y-2 left-0 w-0.5 bg-sidebar-foreground" />
                )}
                <Icon aria-hidden />
              </>
            )
            const props = {
              "aria-label": label,
              "data-section": section,
              className: item,
            }
            return (
              <li key={section}>
                <Tooltip>
                  <TooltipTrigger asChild>
                    {drawer?.panels.includes(section) ? (
                      <button
                        type="button"
                        {...props}
                        className={cn(
                          item,
                          drawer.shown === section && !isCurrent && "bg-sidebar-foreground/10 text-sidebar-foreground",
                        )}
                        aria-pressed={drawer.shown === section}
                        aria-current={isCurrent ? "page" : undefined}
                        onClick={() => drawer.show(section)}
                      >
                        {content}
                      </button>
                    ) : (
                      <Link
                        to={to[section]}
                        {...props}
                        aria-current={isCurrent ? "page" : undefined}
                        onClick={follow(section)}
                      >
                        {content}
                      </Link>
                    )}
                  </TooltipTrigger>
                  <TooltipContent side="right">{label}</TooltipContent>
                </Tooltip>
              </li>
            )
          })}
        </ul>
      </nav>
      <div className="mt-auto pb-1">{user && <UserMenu user={user} />}</div>
    </div>
  )
}
