// @vitest-environment happy-dom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react"
import type { ReactNode } from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { TooltipProvider } from "@/components/ui/tooltip"
import { i18n } from "@/i18n/i18n"

import {
  AlwaysShowMessageActions,
  CONVERSATION_COLUMN,
  MESSAGE_ACTIONS_VISIBILITY,
  MessageActionsBar,
  MessageTime,
} from "./message-actions"

// Local times, so the expectations hold in every time zone.
const NOW = new Date(2026, 11, 2, 18, 0)
const SENT = new Date(2026, 11, 2, 14, 32, 5)

beforeEach(() => {
  vi.useFakeTimers({ now: NOW })
})

afterEach(async () => {
  cleanup()
  vi.useRealTimers()
  await i18n.changeLanguage("en")
})

const wrap = (ui: ReactNode) => <TooltipProvider>{ui}</TooltipProvider>
const tooltipText = () => screen.queryAllByRole("tooltip").map((t) => t.textContent)

describe("MessageTime", () => {
  const view = (at = SENT.toISOString()) => render(wrap(<MessageTime at={at} />))

  it("shows today's messages by the clock, earlier ones with the date, the year when it isn't this one", () => {
    view()
    expect(screen.getByText("14:32").getAttribute("datetime")).toBe(SENT.toISOString())
    cleanup()
    view(new Date(2026, 11, 1, 14, 32).toISOString())
    screen.getByText("Dec 1, 14:32")
    cleanup()
    view(new Date(2025, 11, 1, 14, 32).toISOString())
    screen.getByText("Dec 1, 2025, 14:32")
  })

  it("formats in Chinese", async () => {
    await i18n.changeLanguage("zh-CN")
    view(new Date(2025, 11, 1, 14, 32).toISOString())
    screen.getByText("2025年12月1日 14:32")
  })

  it("rereads the clock when it renders again, so it doesn't stay on today past midnight", () => {
    const { rerender } = view()
    screen.getByText("14:32")
    vi.setSystemTime(new Date(2026, 11, 3, 0, 1))
    rerender(wrap(<MessageTime at={SENT.toISOString()} />))
    screen.getByText("Dec 2, 14:32")
  })

  it("shows the full time to the second on its tooltip, and takes focus for it", async () => {
    view()
    const time = screen.getByText("14:32")
    expect(time.tabIndex).toBe(0)
    await act(async () => {
      fireEvent.click(time, { detail: 0 })
    })
    expect(tooltipText()).toContain("Dec 2, 2026, 14:32:05")
  })

  it("shows nothing for a time that doesn't parse", () => {
    const { container } = view("")
    expect(container.textContent).toBe("")
  })
})

describe("MessageActionsBar", () => {
  const bar = () => screen.getByRole("group", { name: "Message actions" })

  it("is a named group", async () => {
    render(wrap(<MessageActionsBar>x</MessageActionsBar>))
    bar()
    cleanup()
    await i18n.changeLanguage("zh-CN")
    render(wrap(<MessageActionsBar>x</MessageActionsBar>))
    screen.getByRole("group", { name: "消息操作" })
  })

  it("hides only where hover can show it again: on the row's hover, keyboard focus, a copy's feedback", async () => {
    render(wrap(<MessageActionsBar>x</MessageActionsBar>))
    const classes = bar().className.split(/\s+/)
    for (const token of MESSAGE_ACTIONS_VISIBILITY.split(" ")) expect(classes).toContain(token)
    const rules = MESSAGE_ACTIONS_VISIBILITY.split(" ")
    // Every rule is scoped to a pointer that hovers, at any width; on a touch screen it always shows.
    expect(rules.filter((r) => r.includes("opacity-")).every((r) => r.startsWith("can-hover:"))).toBe(true)
    expect(rules).toContain("can-hover:opacity-0")
    expect(rules).toContain("can-hover:group-hover/message-row:opacity-100")
    // Keyboard focus only: a click focuses a button too, and mustn't keep it shown.
    expect(rules).toContain("can-hover:has-focus-visible:opacity-100")
    expect(rules.some((r) => r.includes("focus-within"))).toBe(false)
    expect(rules).toContain("can-hover:has-[[data-copy-busy]]:opacity-100")
    expect(rules).toContain("can-hover:data-always:opacity-100")
    const fsModule = "node:fs"
    const fs = (await import(/* @vite-ignore */ fsModule)) as {
      readFileSync: (path: string, encoding: "utf8") => string
    }
    const css = fs.readFileSync("src/index.css", "utf8")
    const variant = /@custom-variant can-hover \{(?:[^{}]|\{[^{}]*\})*\}/.exec(css)?.[0].replace(/\s+/g, " ")
    // The device's pointer alone: a narrow column on a desktop still hides them.
    expect(variant).toBe("@custom-variant can-hover { @media (hover: hover) { @slot; } }")
  })

  it("counts as wide by the conversation column's width from sm, and only with a pointer that hovers", async () => {
    // Vitest blanks CSS imports, even with ?raw, so read the file. The
    // specifier is a variable because the app's types leave out Node's.
    const fsModule = "node:fs"
    const fs = (await import(/* @vite-ignore */ fsModule)) as {
      readFileSync: (path: string, encoding: "utf8") => string
    }
    // Tests run in web/; happy-dom's import.meta.url is no file URL.
    const css = fs.readFileSync("src/index.css", "utf8")
    const variant = /@custom-variant wide-hover \{(?:[^{}]|\{(?:[^{}]|\{[^{}]*\})*\})*\}/.exec(css)?.[0].replace(/\s+/g, " ")
    // The column's width, not the viewport's: the sidebar takes part of a
    // wide window. Hover is the device's, so a media query.
    expect(variant).toBe(
      "@custom-variant wide-hover { @media (hover: hover) { @container conversation (width >= 40rem) { @slot; } } }",
    )
    // The container the query names is the one the column declares.
    expect(CONVERSATION_COLUMN).toBe("@container/conversation")
  })

  it("shows always under the switch, the same for every bar", () => {
    render(
      wrap(
        <>
          <MessageActionsBar>a</MessageActionsBar>
          <AlwaysShowMessageActions value>
            <MessageActionsBar>b</MessageActionsBar>
            <MessageActionsBar>c</MessageActionsBar>
          </AlwaysShowMessageActions>
        </>,
      ),
    )
    const always = screen.getAllByRole("group").map((g) => g.hasAttribute("data-always"))
    expect(always).toEqual([false, true, true])
  })
})
