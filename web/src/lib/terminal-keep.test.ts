import { describe, expect, it } from "vitest"

import { KEPT_TERMINAL_BUDGET, keptTerminals } from "./terminal-keep"

const session = (sessionId: string, count: number) => ({
  sessionId,
  terminalIds: Array.from({ length: count }, (_, i) => `${sessionId}-${i}`),
})

const ids = (set: Set<string>) => [...set].sort()

describe("keptTerminals", () => {
  it("keeps nothing before a session was shown", () => {
    expect(keptTerminals([], false).size).toBe(0)
  })

  it("keeps every terminal of the session on screen, whatever the count", () => {
    expect(keptTerminals([session("a", 20)], true).size).toBe(20)
    // and nothing of the others once it is over the budget
    expect(ids(keptTerminals([session("a", 17), session("b", 1)], true))).toEqual(ids(new Set(session("a", 17).terminalIds)))
  })

  it("keeps the sessions shown before by recency while the instances are within the budget", () => {
    const kept = keptTerminals([session("a", 4), session("b", 6), session("c", 6), session("d", 1)], true)
    expect(kept.size).toBe(16)
    expect(kept.has("c-5")).toBe(true)
    expect(kept.has("d-0")).toBe(false)
  })

  it("drops whole sessions: one that doesn't fit and every session shown less recently", () => {
    const kept = keptTerminals([session("a", 10), session("b", 7), session("c", 1)], true)
    expect(ids(kept)).toEqual(ids(new Set(session("a", 10).terminalIds)))
  })

  it("lets a session without instances take no room", () => {
    const kept = keptTerminals([session("a", 8), session("b", 0), session("c", 8)], true)
    expect(kept.size).toBe(16)
  })

  it("counts the first session like any other while none is on screen", () => {
    expect(keptTerminals([session("a", 17)], false).size).toBe(0)
    expect(keptTerminals([session("a", KEPT_TERMINAL_BUDGET)], false).size).toBe(KEPT_TERMINAL_BUDGET)
  })

  it("takes a budget", () => {
    expect(keptTerminals([session("a", 1), session("b", 2), session("c", 1)], true, 3).size).toBe(3)
  })
})
