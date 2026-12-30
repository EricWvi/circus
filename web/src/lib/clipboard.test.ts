// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest"

import { copyText } from "./clipboard"

const command = (copies: boolean) => {
  const seen: string[] = []
  Object.defineProperty(document, "execCommand", {
    configurable: true,
    value: (name: string) => {
      const field = document.activeElement as HTMLTextAreaElement
      seen.push(`${name}:${field.value.slice(field.selectionStart, field.selectionEnd)}`)
      return copies
    },
  })
  return seen
}
const clipboard = (value: unknown) => Object.defineProperty(navigator, "clipboard", { configurable: true, value })

afterEach(() => {
  Reflect.deleteProperty(document, "execCommand")
  vi.restoreAllMocks()
})

describe("copying text", () => {
  it("copies with the browser's copy command on a hidden field, focus back where it was, without the Clipboard API", async () => {
    clipboard(undefined)
    const seen = command(true)
    const button = document.body.appendChild(document.createElement("button"))
    button.focus()
    expect(await copyText("src/a.ts")).toBe(true)
    expect(seen).toEqual(["copy:src/a.ts"])
    expect(document.activeElement).toBe(button)
    expect(document.querySelector("textarea")).toBeNull()
    button.remove()
  })

  it("falls back to the Clipboard API where the command copies nothing", async () => {
    command(false)
    const written: string[] = []
    clipboard({ writeText: (text: string) => (written.push(text), Promise.resolve()) })
    expect(await copyText("src/b.ts")).toBe(true)
    expect(written).toEqual(["src/b.ts"])
  })

  it("says it didn't copy when neither does", async () => {
    command(false)
    clipboard(undefined)
    expect(await copyText("x")).toBe(false)
    clipboard({ writeText: () => Promise.reject(new Error("denied")) })
    expect(await copyText("x")).toBe(false)
  })
})
