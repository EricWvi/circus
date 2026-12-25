import { describe, expect, it } from "vitest"

import { MAX_INPUT_BYTES } from "@/api/terminals"

import { isMacPlatform, splitInput, terminalKeyAction, type KeyLike } from "./terminal-keys"

const key = (k: string, mods: Partial<KeyLike> = {}): KeyLike => ({
  key: k,
  code: /^[a-z]$/i.test(k) ? `Key${k.toUpperCase()}` : k === "`" ? "Backquote" : k,
  ctrlKey: false,
  shiftKey: false,
  altKey: false,
  metaKey: false,
  ...mods,
})

const linux = { mac: false, hasSelection: false }
const linuxSelected = { mac: false, hasSelection: true }
const mac = { mac: true, hasSelection: false }
const macSelected = { mac: true, hasSelection: true }

describe("terminalKeyAction on Windows and Linux", () => {
  it("copies and clears a selection on Ctrl+C, so the program gets nothing", () => {
    expect(terminalKeyAction(key("c", { ctrlKey: true }), linuxSelected)).toBe("copy-clear")
  })
  it("sends Ctrl+C without a selection (interrupt)", () => {
    expect(terminalKeyAction(key("c", { ctrlKey: true }), linux)).toBe("send")
  })
  it("copies on Ctrl+Shift+C", () => {
    expect(terminalKeyAction(key("C", { ctrlKey: true, shiftKey: true }), linuxSelected)).toBe("copy")
    expect(terminalKeyAction(key("C", { ctrlKey: true, shiftKey: true }), linux)).toBe("copy")
  })
  it("pastes on Ctrl+V and Ctrl+Shift+V (the browser's own paste)", () => {
    expect(terminalKeyAction(key("v", { ctrlKey: true }), linux)).toBe("native")
    expect(terminalKeyAction(key("V", { ctrlKey: true, shiftKey: true }), linux)).toBe("native")
  })
  it("searches on Ctrl+F", () => {
    expect(terminalKeyAction(key("f", { ctrlKey: true }), linux)).toBe("search")
  })
  it("sends everything else, Escape, Tab and other Ctrl keys included", () => {
    for (const k of [key("Escape"), key("Tab"), key("d", { ctrlKey: true }), key("w", { ctrlKey: true }), key("a"), key("c", { altKey: true })]) {
      expect(terminalKeyAction(k, linuxSelected)).toBe("send")
    }
  })
  it("leaves AltGr (Ctrl and Alt together, on Windows) to type its characters", () => {
    for (const letter of ["c", "v", "f", "q"]) {
      expect(terminalKeyAction(key(letter, { ctrlKey: true, altKey: true }), linuxSelected)).toBe("send")
    }
    expect(terminalKeyAction(key("`", { ctrlKey: true, altKey: true }), linux)).toBe("send")
  })
  it("finds the letter by its place where the layout types another script", () => {
    expect(terminalKeyAction({ ...key("c", { ctrlKey: true }), key: "с" }, linuxSelected)).toBe("copy-clear")
  })
  it("leaves Ctrl+` to the panel and leaves the terminal on Ctrl+Shift+`", () => {
    expect(terminalKeyAction(key("`", { ctrlKey: true }), linux)).toBe("native")
    expect(terminalKeyAction(key("~", { ctrlKey: true, shiftKey: true, code: "Backquote" }), linux)).toBe("leave")
  })
})

describe("terminalKeyAction on macOS", () => {
  it("copies on ⌘C and pastes on ⌘V (the browser's own)", () => {
    expect(terminalKeyAction(key("c", { metaKey: true }), macSelected)).toBe("native")
    expect(terminalKeyAction(key("v", { metaKey: true }), mac)).toBe("native")
  })
  it("always sends Ctrl+C, with a selection too", () => {
    expect(terminalKeyAction(key("c", { ctrlKey: true }), macSelected)).toBe("send")
    expect(terminalKeyAction(key("c", { ctrlKey: true }), mac)).toBe("send")
  })
  it("searches on ⌘F, not Ctrl+F", () => {
    expect(terminalKeyAction(key("f", { metaKey: true }), mac)).toBe("search")
    expect(terminalKeyAction(key("f", { ctrlKey: true }), mac)).toBe("send")
  })
  it("sends Ctrl+V", () => {
    expect(terminalKeyAction(key("v", { ctrlKey: true }), mac)).toBe("send")
  })
  it("keeps the panel's shortcut and the way out", () => {
    expect(terminalKeyAction(key("`", { ctrlKey: true }), mac)).toBe("native")
    expect(terminalKeyAction(key("~", { ctrlKey: true, shiftKey: true, code: "Backquote" }), mac)).toBe("leave")
  })
})

describe("isMacPlatform", () => {
  it("reads the platform", () => {
    expect(isMacPlatform({ platform: "MacIntel" })).toBe(true)
    expect(isMacPlatform({ userAgentData: { platform: "macOS" } })).toBe(true)
    expect(isMacPlatform({ platform: "Linux x86_64" })).toBe(false)
    expect(isMacPlatform({ platform: "Win32" })).toBe(false)
  })
})

describe("splitInput", () => {
  it("sends short input as one message", () => {
    expect(splitInput("ls\r").map((b) => b.length)).toEqual([3])
    expect(splitInput("")).toEqual([])
  })
  it("splits a long paste into messages of at most 64 KiB, in order", () => {
    const text = "a".repeat(MAX_INPUT_BYTES * 2 + 10)
    const parts = splitInput(text)
    expect(parts.map((b) => b.length)).toEqual([MAX_INPUT_BYTES, MAX_INPUT_BYTES, 10])
    const joined = new TextDecoder().decode(new Uint8Array(parts.flatMap((p) => [...p])))
    expect(joined).toBe(text)
  })
  it("counts bytes, not characters", () => {
    const parts = splitInput("終".repeat(30_000))
    expect(parts.map((b) => b.length)).toEqual([MAX_INPUT_BYTES, 90_000 - MAX_INPUT_BYTES])
  })
})
