import { describe, expect, it } from "vitest"

import {
  cardShown,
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

describe("showing a card from elsewhere", () => {
  it("opens its closed group and the card in it", () => {
    const s = cardShown(emptyToolCards, "b", { group: "tools:a", single: false })
    expect(groupOpen(s, group(card("a"), card("b")))).toBe(true)
    expect(itemOpen(s, card("b"), false)).toBe(true)
    expect(itemOpen(s, card("a"), false)).toBe(false)
  })

  it("opens only the group of a group's only card, which is always open", () => {
    const s = cardShown(emptyToolCards, "a", { group: "tools:a", single: true })
    expect(s.groups.get("tools:a")).toBe(true)
    expect(s.ended.size).toBe(0)
  })

  it("opens a card of its own, of a running turn or one that ended", () => {
    const closed = setItemOpen(emptyToolCards, "a", false, true)
    expect(itemOpen(cardShown(closed, "a", { group: null, live: true }), card("a"), true)).toBe(true)
    expect(itemOpen(cardShown(emptyToolCards, "a", { group: null, live: false }), card("a"), false)).toBe(true)
  })
})
