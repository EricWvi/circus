import { SidebarTrigger } from "@/components/ui/sidebar"

import { useHasSectionSidebar } from "./sections"

/**
 * The page header's sidebar toggle. On a wide screen it hides and shows
 * the sidebar beside the rail, so it is there only on pages that have one;
 * on a phone it opens the drawer, so it is always there.
 */
export function SectionToggle() {
  const hasSidebar = useHasSectionSidebar()
  return <SidebarTrigger className={hasSidebar ? undefined : "md:hidden"} />
}
