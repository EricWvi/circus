import { describe, expect, it } from "vitest"

import {
  deselect,
  emptySelection,
  selectAll,
  selectedIn,
  startSelecting,
  toggleSelection,
  type Selection,
} from "./selection"

type List = "active" | "archived"
const order = ["a", "b", "c", "d", "e"]
const ids = (s: Selection<List>) => [...s.ids].sort()

describe("a list selection", () => {
  it("toggles rows one at a time", () => {
    let s = toggleSelection(emptySelection<List>(), "active", "b", order, false)
    s = toggleSelection(s, "active", "d", order, false)
    expect(ids(s)).toEqual(["b", "d"])
    s = toggleSelection(s, "active", "b", order, false)
    expect(ids(s)).toEqual(["d"])
    // Nothing picked, but still in selection mode.
    s = toggleSelection(s, "active", "d", order, false)
    expect(s.list).toBe("active")
    expect(ids(s)).toEqual([])
  })

  it("starts with nothing picked, and only leaves selection mode when emptied", () => {
    const s = startSelecting<List>("archived")
    expect(s.list).toBe("archived")
    expect(ids(s)).toEqual([])
    expect(selectedIn(s, "archived", order)).toEqual([])
    expect(emptySelection<List>().list).toBeNull()
  })

  it("selects a range from the row toggled last with shift, either way", () => {
    let s = toggleSelection(emptySelection<List>(), "active", "b", order, false)
    s = toggleSelection(s, "active", "d", order, true)
    expect(ids(s)).toEqual(["b", "c", "d"])
    s = toggleSelection(s, "active", "a", order, true)
    expect(ids(s)).toEqual(["a", "b", "c", "d"])
    // Without an anchor, shift toggles the one row.
    expect(ids(toggleSelection(emptySelection<List>(), "active", "c", order, true))).toEqual(["c"])
  })

  it("starts over in the other list", () => {
    const s = toggleSelection(selectAll<List>("active", order), "archived", "x", ["x", "y"], true)
    expect(s.list).toBe("archived")
    expect(ids(s)).toEqual(["x"])
    expect(selectedIn(s, "active", order)).toEqual([])
    expect(selectedIn(s, "archived", ["y", "x"])).toEqual(["x"])
  })

  it("drops rows no longer shown, and those removed", () => {
    let s = selectAll<List>("active", order)
    s = toggleSelection(s, "active", "a", ["a", "b"], false)
    expect(ids(s)).toEqual(["b"])
    const none = deselect(selectAll<List>("active", order), ["a", "b", "c", "d", "e"])
    expect(none.list).toBe("active")
    expect(ids(none)).toEqual([])
    expect(ids(deselect(selectAll<List>("active", order), ["a"]))).toEqual(["b", "c", "d", "e"])
  })
})
