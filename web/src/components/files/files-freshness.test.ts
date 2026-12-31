import { afterEach, describe, expect, it, vi } from "vitest"

import { filesMayHaveChanged, forgetFilesActivity, markFilesChanged, setFilesActivity } from "./files-freshness"

afterEach(() => {
  forgetFilesActivity("s")
  vi.useRealTimers()
})

describe("whether a session's files may have changed since they were read", () => {
  it("is yes while the page hasn't said what goes on", () => {
    expect(filesMayHaveChanged("s", Date.now())).toBe(true)
  })

  it("is no for what was read since the page opened, with no turn and no terminal", () => {
    vi.useFakeTimers({ now: 1000 })
    setFilesActivity("s", { busy: false, terminals: false })
    // Read before the page opened: it doesn't know what went on then.
    expect(filesMayHaveChanged("s", 900)).toBe(true)
    expect(filesMayHaveChanged("s", 1000)).toBe(false)
    expect(filesMayHaveChanged("s", 5000)).toBe(false)
  })

  it("is yes while a turn runs, and for what was read before it ended", () => {
    vi.useFakeTimers({ now: 1000 })
    setFilesActivity("s", { busy: false, terminals: false })
    vi.setSystemTime(2000)
    setFilesActivity("s", { busy: true, terminals: false })
    expect(filesMayHaveChanged("s", 2500)).toBe(true)
    vi.setSystemTime(3000)
    setFilesActivity("s", { busy: false, terminals: false })
    expect(filesMayHaveChanged("s", 2500)).toBe(true)
    // Read at the turn's end (the tabs shown read again then) or after.
    expect(filesMayHaveChanged("s", 3000)).toBe(false)
    expect(filesMayHaveChanged("s", 3500)).toBe(false)
  })

  it("is yes while the session has a terminal: the user's own commands change files", () => {
    vi.useFakeTimers({ now: 1000 })
    setFilesActivity("s", { busy: false, terminals: true })
    expect(filesMayHaveChanged("s", 5000)).toBe(true)
    setFilesActivity("s", { busy: false, terminals: false })
    expect(filesMayHaveChanged("s", 5000)).toBe(false)
  })

  it("is yes for everything read before Refresh was chosen on a tab not shown", () => {
    vi.useFakeTimers({ now: 1000 })
    setFilesActivity("s", { busy: false, terminals: false })
    vi.setSystemTime(2000)
    markFilesChanged("s")
    expect(filesMayHaveChanged("s", 1500)).toBe(true)
    expect(filesMayHaveChanged("s", 2000)).toBe(false)
  })
})
