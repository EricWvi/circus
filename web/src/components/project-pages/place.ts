// Where a project's page (its Ledger, its issues, its memory) is, and how
// it goes elsewhere: the router's address on the page itself, or the tab's
// own place in a tab of the panel. The pages' content reads and changes its
// place only through these, so the same content serves both: the page stays
// the router's, and a tab supplies the same "where am I, go there" from what
// it keeps (see docs/design/tab-panel.md, "Kinds of tab").

import { createContext, useCallback, useContext, useState } from "react"
import { matchPath, useLocation, useNavigate } from "react-router"

/** Where a project's page is: as a router's location has it. */
export interface PagePlace {
  /** The address's path (encoded, as the address has it). */
  pathname: string
  /** Its query, with its "?" (or empty). */
  search: string
  /** What the history entry keeps. */
  state: unknown
}

export interface GoOptions {
  state?: unknown
  replace?: boolean
}

/** A tab's way of being a project's page: its place, and where its links go. */
export interface PlaceNavigator {
  place: PagePlace
  /** Whether `to` (an address of the app) shows in the panel rather than on the page: its own kind's, or another of the project's pages. */
  handles: (to: string) => boolean
  /** Goes to `to`: inside the tab for its own kind, to another tab for the project's other pages, else the page navigates. */
  go: (to: string, options?: GoOptions) => void
  /** What the Ledger's tree is filtered by, kept with the tab, and how it changes. */
  filter: [string, (filter: string) => void]
}

/** A tab's navigator; none on the page itself. */
export const PlaceContext = createContext<PlaceNavigator | null>(null)

/** Whether the content shows in a tab of the panel (its layout follows the tab's width, not the window's). */
export const useInTab = () => useContext(PlaceContext) !== null

/** Where the page is: the router's location, or the tab's place. */
export function usePlace(): PagePlace {
  const location = useLocation()
  const navigator = useContext(PlaceContext)
  return navigator ? navigator.place : location
}

/** What the Ledger's tree is filtered by: the page's own while it shows, a tab's kept with it. */
export function usePlaceFilter(): [string, (filter: string) => void] {
  const own = useState("")
  const navigator = useContext(PlaceContext)
  return navigator ? navigator.filter : own
}

/** The place's query. */
export function usePlaceSearch(): URLSearchParams {
  const { search } = usePlace()
  return new URLSearchParams(search)
}

/** Goes to an address: the router's navigation, or the tab's. */
export function usePlaceNavigate(): (to: string, options?: GoOptions) => void {
  const navigate = useNavigate()
  const navigator = useContext(PlaceContext)
  return useCallback(
    (to: string, options?: GoOptions) => {
      if (navigator) navigator.go(to, options)
      else void navigate(to, options)
    },
    [navigator, navigate],
  )
}

/**
 * The place's path parameters for `pattern` (as a route's, decoded as
 * `useParams` gives them), or null when the place isn't one of its.
 */
export function usePlaceParams(pattern: string): Record<string, string | undefined> | null {
  const { pathname } = usePlace()
  return matchPlace(pattern, pathname)
}

/** `matchPath`'s parameters, decoded as the router decodes a route's. */
export function matchPlace(pattern: string, pathname: string): Record<string, string | undefined> | null {
  const match = matchPath(pattern, pathname)
  if (!match) return null
  const params: Record<string, string | undefined> = {}
  for (const [key, value] of Object.entries(match.params)) params[key] = value === undefined ? undefined : decode(value)
  return params
}

function decode(value: string) {
  try {
    return decodeURIComponent(value)
  } catch {
    return value
  }
}

