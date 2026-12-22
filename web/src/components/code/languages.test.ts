import { describe, expect, it } from "vitest"

import { codeLanguage, loadLanguage } from "./languages"

describe("codeLanguage", () => {
  it("knows a language by its name and aliases, whatever the case", () => {
    for (const name of ["shell", "sh", "bash", "zsh", "shellscript", "Bash"]) expect(codeLanguage(name)).toBe("shell")
    for (const name of ["text", "txt", "plaintext"]) expect(codeLanguage(name)).toBe("text")
  })

  it("doesn't guess at other names", () => {
    for (const name of ["", "bash script", "shells", "latex", "constructor"]) expect(codeLanguage(name)).toBe("text")
  })
})

describe("loadLanguage", () => {
  it("loads a language once, and none for plain text", async () => {
    const shell = await loadLanguage("shell")
    expect(shell?.name).toBe("shell")
    expect(await loadLanguage("shell")).toBe(shell)
    expect(await loadLanguage("text")).toBeNull()
  })
})
