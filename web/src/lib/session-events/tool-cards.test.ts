import { describe, expect, it } from "vitest"

import {
  emptyToolCards,
  groupOpen,
  itemOpen,
  previewOpened,
  setGroupOpen,
  setItemOpen,
  type ToolCardsState,
} from "./tool-cards"

const card = (id: string) => ({ id, kind: "tool_call" as const })
const thinking = (id: string) => ({ id, kind: "reasoning" as const })
const group = (...items: { id: string; kind: "tool_call" | "reasoning" }[]) => ({ id: `tools:${items[0].id}`, items })

describe("tool card open states", () => {
  it("opens a running turn's cards and keeps its thinking closed", () => {
    expect(itemOpen(emptyToolCards, card("a"), true)).toBe(true)
    expect(itemOpen(emptyToolCards, thinking("r"), true)).toBe(false)
  })

  it("closes the groups of turns that ended, and what is in them", () => {
    expect(groupOpen(emptyToolCards, group(card("a"), card("b")))).toBe(false)
    expect(itemOpen(emptyToolCards, card("a"), false)).toBe(false)
    expect(itemOpen(emptyToolCards, thinking("r"), false)).toBe(false)
  })

  it("follows the reader while the turn runs, and closes everything when it ends", () => {
    let s = setItemOpen(emptyToolCards, "a", false, true)
    s = setItemOpen(s, "r", true, true)
    expect(itemOpen(s, card("a"), true)).toBe(false)
    expect(itemOpen(s, thinking("r"), true)).toBe(true)
    // The turn ended.
    expect(groupOpen(s, group(thinking("r"), card("a")))).toBe(false)
    expect(itemOpen(s, card("b"), false)).toBe(false)
    expect(itemOpen(s, thinking("r"), false)).toBe(false)
  })

  it("keeps the group of the card previewed last open, that card as it was and the rest closed", () => {
    const openTurn = new Set(["a", "b", "r", "c"])
    let s: ToolCardsState = previewOpened(emptyToolCards, "c", openTurn)
    s = setItemOpen(s, "r", true, true)
    s = previewOpened(s, "b", openTurn)
    // The turn ended: a, r and b are one group, c another.
    const kept = group(card("a"), thinking("r"), card("b"))
    expect(groupOpen(s, kept)).toBe(true)
    expect(groupOpen(s, group(card("c")))).toBe(false)
    expect(itemOpen(s, card("b"), false)).toBe(true)
    expect(itemOpen(s, card("a"), false)).toBe(false)
    expect(itemOpen(s, thinking("r"), false)).toBe(false)
  })

  it("keeps a previewed card closed if the reader closed it while the turn ran", () => {
    const openTurn = new Set(["a", "b"])
    let s = previewOpened(emptyToolCards, "a", openTurn)
    s = setItemOpen(s, "a", false, true)
    expect(groupOpen(s, group(card("a"), card("b")))).toBe(true)
    expect(itemOpen(s, card("a"), false)).toBe(false)
  })

  it("keeps one card per turn", () => {
    let s = previewOpened(emptyToolCards, "a", new Set(["a"]))
    // The next turn.
    s = previewOpened(s, "b", new Set(["b", "c"]))
    s = previewOpened(s, "c", new Set(["b", "c"]))
    expect([...s.kept].sort()).toEqual(["a", "c"])
  })

  it("keeps nothing for a preview opened after the turn ended", () => {
    expect(previewOpened(emptyToolCards, "a", null)).toBe(emptyToolCards)
    expect(previewOpened(emptyToolCards, "a", new Set(["b"]))).toBe(emptyToolCards)
  })

  it("closes nothing on its own once the reader opened it after the turn ended", () => {
    const openTurn = new Set(["a", "b"])
    let s = previewOpened(emptyToolCards, "b", openTurn)
    s = setGroupOpen(s, "tools:a", false)
    s = setItemOpen(s, "a", true, false)
    s = setItemOpen(s, "b", false, false)
    expect(groupOpen(s, group(card("a"), card("b")))).toBe(false)
    expect(itemOpen(s, card("a"), false)).toBe(true)
    expect(itemOpen(s, card("b"), false)).toBe(false)
    s = setGroupOpen(s, "tools:x", true)
    expect(groupOpen(s, group(card("x")))).toBe(true)
  })
})
