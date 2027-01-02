// The links of a project's page, which go where its place says (see
// `place.ts`): the router's on the page, the panel's in a tab.

import { useContext, useEffect, type ComponentProps, type MouseEvent } from "react"
import { Link, Navigate } from "react-router"

import { PlaceContext } from "./place"

const modified = (event: MouseEvent) => event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey

/**
 * A link of a project's page: the router's `Link` on the page, and for
 * addresses the panel shows, in a tab, a link that goes there in the panel
 * (its `href` still the page's address: opened in a new window, it is the
 * page). Other addresses (a session, the project's settings) navigate the
 * page, as a link elsewhere in the panel does.
 */
export function PlaceLink({ to, state, replace, onClick, ...props }: Omit<ComponentProps<typeof Link>, "to"> & { to: string }) {
  const navigator = useContext(PlaceContext)
  if (!navigator || !navigator.handles(to)) return <Link to={to} state={state} replace={replace} onClick={onClick} {...props} />
  const { reloadDocument: _reload, preventScrollReset: _scroll, relative: _relative, viewTransition: _transition, discover: _discover, prefetch: _prefetch, ...anchor } =
    props
  return (
    <a
      href={to}
      onClick={(event) => {
        onClick?.(event)
        if (event.defaultPrevented || modified(event)) return
        event.preventDefault()
        navigator.go(to, { state, replace })
      }}
      {...anchor}
    />
  )
}

/** Moves to the canonical address (`replace`): the router's `Navigate`, or the tab's place. */
export function PlaceRedirect({ to }: { to: string }) {
  const navigator = useContext(PlaceContext)
  useEffect(() => {
    if (navigator) navigator.go(to, { replace: true })
  }, [navigator, to])
  return navigator ? null : <Navigate to={to} replace />
}
