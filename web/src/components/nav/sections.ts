// Where the user is, as the icon rail and the sidebar beside it see it.

import { createContext, useContext } from "react"
import { matchPath } from "react-router"

/** The sections the icon rail switches between, top to bottom. */
export const SECTIONS = ["sessions", "library", "devices"] as const

export type Section = (typeof SECTIONS)[number]

/**
 * What the sidebar beside the rail shows for a page: the project tree, or
 * a Library folder's directories. Pages with nothing to navigate in their
 * section (the Library's tabs, Devices, Settings) have none.
 */
export type SectionSidebar = { kind: "sessions" } | { kind: "folder"; itemId: string }

/** The section a page belongs to: projects, sessions and Ledgers are Sessions; Settings is none. */
export function sectionOf(pathname: string): Section | undefined {
  if (pathname === "/" || pathname.startsWith("/p/")) return "sessions"
  if (pathname === "/library" || pathname.startsWith("/library/")) return "library"
  if (pathname === "/devices") return "devices"
  return undefined
}

/** The sidebar the page at `pathname` has beside the rail, if any. */
export function sidebarOf(pathname: string): SectionSidebar | undefined {
  if (sectionOf(pathname) === "sessions") return { kind: "sessions" }
  const itemId = matchPath("/library/items/:itemId", pathname)?.params.itemId
  return itemId ? { kind: "folder", itemId } : undefined
}

/** Whether the open page has a sidebar beside the rail (so the sidebar toggle has something to hide). */
export const SectionSidebarContext = createContext(false)

export const useHasSectionSidebar = () => useContext(SectionSidebarContext)
