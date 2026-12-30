// The user's choice of a shown or hidden sidebar, kept in a cookie for the
// next load. The sidebar keeps it itself when nothing controls it; the
// shell, which controls it (the sidebar also gives way to a session's tab
// panel), keeps only what the user chose.

const COOKIE_NAME = "sidebar_state"
// As long as browsers keep a cookie (400 days): the setting is the user's until they change it.
const COOKIE_MAX_AGE = 60 * 60 * 24 * 400

/** Keeps the user's choice. */
export function keepSidebarState(open: boolean) {
  document.cookie = `${COOKIE_NAME}=${open}; path=/; max-age=${COOKIE_MAX_AGE}`
}

/** The user's choice as kept; shown when there is none. */
export function keptSidebarState(): boolean {
  return !/(?:^|;\s*)sidebar_state=false(?:;|$)/.test(document.cookie)
}
