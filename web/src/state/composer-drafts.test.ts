// @vitest-environment happy-dom
import { act, renderHook } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import {
  DRAFT_SAVE_DELAY_MS,
  DRAFTS_STORAGE_KEY,
  loadDraft,
  MAX_DRAFTS,
  saveDraft,
  useComposerDraft,
  type DraftStorage,
} from "./composer-drafts"

/** An in-memory storage. */
function memoryStorage(): DraftStorage & { items: Map<string, string> } {
  const items = new Map<string, string>()
  return {
    items,
    getItem: (k) => items.get(k) ?? null,
    setItem: (k, v) => void items.set(k, v),
    removeItem: (k) => void items.delete(k),
  }
}

const throwing: DraftStorage = {
  getItem: () => {
    throw new Error("blocked")
  },
  setItem: () => {
    throw new DOMException("full", "QuotaExceededError")
  },
  removeItem: () => {
    throw new Error("blocked")
  },
}

describe("stored drafts", () => {
  it("keeps a draft per key and gives it back", () => {
    const s = memoryStorage()
    saveDraft("session:a", "Fix the test", s)
    saveDraft("project:p", "Start here", s)
    expect(loadDraft("session:a", s)).toBe("Fix the test")
    expect(loadDraft("project:p", s)).toBe("Start here")
    expect(loadDraft("session:b", s)).toBe("")
  })

  it("removes an emptied draft, and the storage key with the last one", () => {
    const s = memoryStorage()
    saveDraft("session:a", "one", s)
    saveDraft("session:b", "two", s)
    saveDraft("session:a", "", s)
    expect(loadDraft("session:a", s)).toBe("")
    expect(loadDraft("session:b", s)).toBe("two")
    saveDraft("session:b", "", s)
    expect(s.items.has(DRAFTS_STORAGE_KEY)).toBe(false)
  })

  it("keeps at most the 100 most recently changed drafts", () => {
    const s = memoryStorage()
    for (let i = 0; i < MAX_DRAFTS; i++) saveDraft(`session:${i}`, `text ${i}`, s)
    // Changing the oldest makes it the most recent: the next oldest goes.
    saveDraft("session:0", "changed", s)
    saveDraft("session:new", "new", s)
    expect(loadDraft("session:0", s)).toBe("changed")
    expect(loadDraft("session:1", s)).toBe("")
    expect(loadDraft("session:2", s)).toBe("text 2")
    expect(loadDraft("session:new", s)).toBe("new")
    expect(JSON.parse(s.items.get(DRAFTS_STORAGE_KEY)!)).toHaveLength(MAX_DRAFTS)
  })

  it("reads unreadable stored data as no drafts", () => {
    const s = memoryStorage()
    s.items.set(DRAFTS_STORAGE_KEY, "{not json")
    expect(loadDraft("session:a", s)).toBe("")
    saveDraft("session:a", "text", s)
    expect(loadDraft("session:a", s)).toBe("text")
  })

  it("keeps nothing, without failing, where storage throws or is missing", () => {
    expect(() => saveDraft("session:a", "text", throwing)).not.toThrow()
    expect(loadDraft("session:a", throwing)).toBe("")
    expect(() => saveDraft("session:a", "text", null)).not.toThrow()
    expect(loadDraft("session:a", null)).toBe("")
  })
})

describe("useComposerDraft", () => {
  beforeEach(() => vi.useFakeTimers())
  afterEach(() => {
    vi.restoreAllMocks()
    localStorage.clear()
    vi.useRealTimers()
  })

  it("starts from the stored draft", () => {
    saveDraft("session:a", "Kept")
    const { result } = renderHook(() => useComposerDraft("session:a"))
    expect(result.current.initial).toBe("Kept")
  })

  it("writes once typing pauses, not on each keystroke", () => {
    const setItem = vi.spyOn(localStorage, "setItem")
    const { result } = renderHook(() => useComposerDraft("session:a"))
    act(() => {
      result.current.change("H")
      result.current.change("He")
      result.current.change("Hey")
    })
    expect(setItem).not.toHaveBeenCalled()
    act(() => vi.advanceTimersByTime(DRAFT_SAVE_DELAY_MS))
    expect(setItem).toHaveBeenCalledTimes(1)
    expect(loadDraft("session:a")).toBe("Hey")
  })

  it("writes what was just typed when it unmounts", () => {
    const { result, unmount } = renderHook(() => useComposerDraft("session:a"))
    act(() => result.current.change("Typed just now"))
    unmount()
    expect(loadDraft("session:a")).toBe("Typed just now")
  })

  it("writes what was just typed when the page is hidden or unloaded", () => {
    const { result } = renderHook(() => useComposerDraft("session:a"))
    act(() => result.current.change("Before reload"))
    window.dispatchEvent(new Event("pagehide"))
    expect(loadDraft("session:a")).toBe("Before reload")
  })

  it("writes the old key's text when the key changes", () => {
    const { result, rerender } = renderHook(({ key }) => useComposerDraft(key), {
      initialProps: { key: "session:a" },
    })
    act(() => result.current.change("For a"))
    rerender({ key: "session:b" })
    expect(loadDraft("session:a")).toBe("For a")
    expect(loadDraft("session:b")).toBe("")
  })

  it("removes an emptied draft at once", () => {
    saveDraft("session:a", "Old")
    const { result } = renderHook(() => useComposerDraft("session:a"))
    act(() => result.current.change(""))
    expect(loadDraft("session:a")).toBe("")
  })

  it("drops the draft and a pending write on clear, even after unmounting", () => {
    const { result, unmount } = renderHook(() => useComposerDraft("session:a"))
    act(() => result.current.change("Sent text"))
    act(() => result.current.clear())
    act(() => vi.advanceTimersByTime(DRAFT_SAVE_DELAY_MS))
    expect(loadDraft("session:a")).toBe("")

    act(() => result.current.change("Sent while leaving"))
    unmount()
    expect(loadDraft("session:a")).toBe("Sent while leaving")
    result.current.clear()
    expect(loadDraft("session:a")).toBe("")
  })

  it("keeps nothing without a key", () => {
    const { result, unmount } = renderHook(() => useComposerDraft(null))
    act(() => result.current.change("Nowhere"))
    unmount()
    expect(localStorage.getItem(DRAFTS_STORAGE_KEY)).toBeNull()
  })

  it("works, keeping nothing, where storage throws", () => {
    vi.spyOn(localStorage, "getItem").mockImplementation(() => {
      throw new Error("blocked")
    })
    vi.spyOn(localStorage, "setItem").mockImplementation(() => {
      throw new DOMException("full", "QuotaExceededError")
    })
    const { result, unmount } = renderHook(() => useComposerDraft("session:a"))
    expect(result.current.initial).toBe("")
    act(() => result.current.change("Text"))
    act(() => vi.advanceTimersByTime(DRAFT_SAVE_DELAY_MS))
    expect(() => unmount()).not.toThrow()
    expect(() => result.current.clear()).not.toThrow()
  })

  it("works, keeping nothing, where storage can't even be reached", () => {
    vi.spyOn(window, "localStorage", "get").mockImplementation(() => {
      throw new DOMException("denied", "SecurityError")
    })
    const { result, unmount } = renderHook(() => useComposerDraft("session:a"))
    expect(result.current.initial).toBe("")
    act(() => result.current.change("Text"))
    expect(() => unmount()).not.toThrow()
  })
})
