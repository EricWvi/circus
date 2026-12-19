// Helpers shared by entries of several categories.

import type { Play } from "../play"

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")

/** Tool and item card headers that end with one of these states' labels. */
export function endsWithState(p: Play, ...states: string[]): RegExp {
  return new RegExp(`(${states.map((s) => escape(p.t(`session.tool.states.${s}`))).join("|")})$`)
}

/** Opens every closed card whose header matches (a click on an open one would close it). */
export async function openAll(p: Play, name: RegExp) {
  await p.find("button", name)
  for (const el of p.all("button", name)) {
    if (el.getAttribute("aria-expanded") === "false") await p.clickOn(el, `open "${el.textContent}"`)
  }
}

const OPEN_ROW = 'a[data-sidebar="menu-sub-button"][aria-current="page"]'

/** The open session's row in the sidebar. */
export async function sidebarRow(p: Play): Promise<Element> {
  await p.until("the open session's sidebar row", () => document.querySelector(OPEN_ROW) !== null)
  return document.querySelector(OPEN_ROW)!
}

/** Waits until the open session's row in the sidebar shows `state` (a `status.*` key's suffix). */
export async function sidebarState(p: Play, state: string) {
  await p.find("img", p.t(`status.${state}`), { within: await sidebarRow(p), timeout: 20_000 })
}
