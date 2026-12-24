// Helpers shared by entries of several categories.

import type { AgentKind } from "@/api/types"

import type { Play } from "../play"

/** The `{{agent}}` of a sentence about a session's agent, for a session of `agent`. */
export const agentNamed = (p: Play, agent: AgentKind) => ({ agent: p.t(`agentNames.${agent}`) })

/** The `{{product}}` of a sentence about a session's agent as a program, for a session of `agent`. */
export const productNamed = (p: Play, agent: AgentKind) => ({ product: p.t(`devices.agents.names.${agent}`) })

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

/**
 * Waits for the floating notice whose sentence matches and clicks its
 * Details, which opens the notification center with its row expanded;
 * returns the center.
 */
export async function noticeDetails(p: Play, sentence: RegExp, timeout = 15_000): Promise<HTMLElement> {
  const notice = await p.find("region", sentence, { timeout })
  await p.click("button", p.t("notifications.details"), { within: notice })
  return p.find("dialog", p.t("notifications.title"))
}
