import { PanelLeftIcon, SearchIcon } from "lucide-react"
import { useTranslation } from "react-i18next"
import { Link } from "react-router"

import { Brand } from "@/components/brand"
import { Button } from "@/components/ui/button"
import { SidebarHeader, useSidebar } from "@/components/ui/sidebar"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import { isMacPlatform } from "@/lib/terminal-keys"

/**
 * The row at the top of every section's sidebar: the brand (home), then
 * search and the button that hides the sidebar. While the hidden sidebar
 * is shown over the page, the same button keeps it open instead.
 */
/** A shortcut as the platform writes it: ⌘B on macOS, Ctrl+B elsewhere (docs/design.md, "Keyboard shortcuts"). */
const shortcut = (key: string) => (isMacPlatform() ? `⌘${key}` : `Ctrl+${key}`)

export function SidebarTop() {
  const { t } = useTranslation()
  const { isMobile, open, setOpenMobile, toggleSidebar } = useSidebar()
  const toggleLabel = isMobile || open ? t("sidebar.collapse") : t("sidebar.expand")
  return (
    <SidebarHeader data-sidebar-top className="h-12 flex-row items-center gap-1 py-0 pr-2 pl-3">
      <Link
        to="/"
        className="mr-auto rounded-md outline-hidden ring-sidebar-ring focus-visible:ring-2"
        onClick={() => isMobile && setOpenMobile(false)}
      >
        <Brand className="h-7 px-1" />
      </Link>
      <Tooltip>
        <TooltipTrigger asChild>
          <Button variant="ghost" size="icon-sm" className="text-muted-foreground" aria-label={t("sidebar.search")}>
            <SearchIcon />
          </Button>
        </TooltipTrigger>
        <TooltipContent side="bottom">
          {t("sidebar.search")} {shortcut("K")}
        </TooltipContent>
      </Tooltip>
      <Tooltip>
        <TooltipTrigger asChild>
          <Button
            variant="ghost"
            size="icon-sm"
            className="text-muted-foreground"
            data-sidebar-collapse
            aria-label={toggleLabel}
            onClick={toggleSidebar}
          >
            <PanelLeftIcon />
          </Button>
        </TooltipTrigger>
        <TooltipContent side="bottom">
          {toggleLabel} {shortcut("B")}
        </TooltipContent>
      </Tooltip>
    </SidebarHeader>
  )
}
