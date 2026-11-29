// @vitest-environment happy-dom
import { act, cleanup, renderHook } from "@testing-library/react"
import { afterEach, describe, expect, it } from "vitest"

import { emptyToolCards, setGroupOpen } from "@/lib/session-events/tool-cards"

import {
  codeScrollMemory,
  forgetToolCards,
  KEPT_CODE_SCROLLS,
  KEPT_TOOL_CARD_SESSIONS,
  resetToolCards,
  toolCardsOf,
  updateToolCards,
  useToolCards,
} from "./tool-cards"

afterEach(() => {
  cleanup()
  resetToolCards()
})

const open = (id: string) => updateToolCards(id, (s) => setGroupOpen(s, "tools:a", true))

describe("tool card states", () => {
  it("keep the bound, past sessions a page shows, the least recently changed going first", () => {
    renderHook(() => useToolCards("s0"))
    for (let i = 0; i <= KEPT_TOOL_CARD_SESSIONS + 1; i++) open(`s${i}`)
    // s0, the least recently changed, is shown: it stays, and s1 and s2 go.
    expect(toolCardsOf("s0")).not.toBe(emptyToolCards)
    expect(toolCardsOf("s1")).toBe(emptyToolCards)
    expect(toolCardsOf("s2")).toBe(emptyToolCards)
    expect(toolCardsOf("s3")).not.toBe(emptyToolCards)
  })

  it("tell a page when they are forgotten", () => {
    const { result } = renderHook(() => useToolCards("s1"))
    act(() => open("s1"))
    expect(result.current[0].groups.get("tools:a")).toBe(true)
    act(() => forgetToolCards("s1"))
    expect(result.current[0]).toBe(emptyToolCards)
  })
})

describe("code scroll memory", () => {
  it("is kept per session and forgotten with the session's state", () => {
    const one = codeScrollMemory("s1")
    one.set("tool:1:output", { top: 120, left: 0 })
    open("s1")
    expect(codeScrollMemory("s1").get("tool:1:output")).toEqual({ top: 120, left: 0 })
    expect(codeScrollMemory("s2").get("tool:1:output")).toBeUndefined()
    forgetToolCards("s1")
    expect(one.get("tool:1:output")).toBeUndefined()
    one.set("tool:1:output", { top: 40, left: 0 })
    resetToolCards()
    expect(one.get("tool:1:output")).toBeUndefined()
  })

  it("keeps the most recently scrolled blocks of a session", () => {
    const memory = codeScrollMemory("s1")
    for (let i = 0; i <= KEPT_CODE_SCROLLS; i++) memory.set(`b${i}`, { top: i, left: 0 })
    expect(memory.get("b0")).toBeUndefined()
    expect(memory.get(`b${KEPT_CODE_SCROLLS}`)).toEqual({ top: KEPT_CODE_SCROLLS, left: 0 })
  })
})
