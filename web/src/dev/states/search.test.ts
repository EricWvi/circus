import { describe, expect, it } from "vitest"

import { ENTRIES } from "./entries"
import { foundIn, searchEntries } from "./search"

const subStatesOf = (match: Parameters<typeof foundIn>[0]) => {
  const found = foundIn(match)
  return found && [...found.subStates]
}

const find = (query: string) => searchEntries(ENTRIES, query)

describe("the states panel's search", () => {
  it("finds nothing for an empty query", () => {
    expect(find("  ").size).toBe(0)
  })

  it("shows an entry found by its own id whole", () => {
    expect(find("tabs.files").get("tabs.files")).toBe("title")
    expect(subStatesOf(find("tabs.files").get("tabs.files"))).toBeUndefined()
  })

  it("shows only the sub-states found, in each entry that has one", () => {
    const found = find("pathClick")
    expect([...found.keys()].sort()).toEqual(["tabs.files", "tabs.terminal"])
    expect(subStatesOf(found.get("tabs.files"))).toEqual(["pathClick"])
    expect(subStatesOf(found.get("tabs.terminal"))).toEqual(["pathClick"])
  })

  it("takes words in any order and case, all of which must be found", () => {
    expect([...find("click PATH").keys()].sort()).toEqual(["tabs.files", "tabs.terminal"])
    expect(find("pathClick nosuchword").size).toBe(0)
  })

  it("finds a sub-state by its full id", () => {
    const found = find("tabs.files/pathClick")
    expect([...found.keys()]).toEqual(["tabs.files"])
    expect(subStatesOf(found.get("tabs.files"))).toEqual(["pathClick"])
  })

  it("shows only the i18n keys found, and no sub-state, in an entry found by a key", () => {
    expect(foundIn(find("files.find.noResults").get("tabs.files"))).toEqual({ subStates: new Set(), keys: ["files.find.noResults"] })
    expect(foundIn(find("shortcut").get("tabs.panel"))).toEqual({ subStates: new Set(), keys: ["tabPanel.withShortcut"] })
  })
})
