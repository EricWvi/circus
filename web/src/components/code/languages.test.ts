import { describe, expect, it } from "vitest"

import { codeLanguage, codeLanguages, fileLanguage, loadedLanguage, loadLanguage } from "./languages"

describe("codeLanguage", () => {
  it("knows a language by its name and aliases, whatever the case", () => {
    for (const name of ["shell", "sh", "bash", "zsh", "shellscript", "Bash"]) expect(codeLanguage(name)).toBe("shell")
    for (const name of ["console", "shell-session", "sh-session", "shellsession", "terminal", "Console"]) expect(codeLanguage(name)).toBe("shell")
    for (const name of ["text", "txt", "plaintext", "plain"]) expect(codeLanguage(name)).toBe("text")
    const aliases: Record<string, string> = {
      ts: "typescript",
      TypeScript: "typescript",
      tsx: "tsx",
      js: "javascript",
      jsx: "jsx",
      py: "python",
      rs: "rust",
      md: "markdown",
      golang: "go",
      kt: "kotlin",
      proto: "protobuf",
      yml: "yaml",
      jsonc: "json",
      "c++": "cpp",
      c: "cpp",
      cs: "csharp",
      "c#": "csharp",
      docker: "dockerfile",
      Dockerfile: "dockerfile",
      diff: "diff",
      patch: "diff",
      rb: "ruby",
      ini: "ini",
      properties: "ini",
      toml: "toml",
      sql: "sql",
      postgres: "postgresql",
      html: "html",
      xml: "xml",
      svg: "xml",
      php: "php",
      scss: "scss",
      tex: "latex",
    }
    for (const [name, id] of Object.entries(aliases)) expect({ name, id: codeLanguage(name) }).toEqual({ name, id })
  })

  it("doesn't guess at other names", () => {
    // Plain text, not LaTeX (whose alias `tex` is in it), as CodeMirror's fuzzy matching has it.
    for (const name of ["", "bash script", "shells", "plaintexts", "cobol", "constructor", "__proto__", "toString"]) {
      expect({ name, id: codeLanguage(name) }).toEqual({ name, id: "text" })
    }
    // No grammar of our own for these yet, and none guessed.
    for (const name of ["graphql", "hcl", "terraform", "nix", "zig", "makefile", "csv", "log", "mermaid"]) {
      expect({ name, id: codeLanguage(name) }).toEqual({ name, id: "text" })
    }
  })

  it("gives each name to one language", () => {
    const seen = new Map<string, string>()
    for (const { id, aliases } of codeLanguages()) {
      for (const name of [id, ...aliases]) {
        expect({ name, also: seen.get(name) }).toEqual({ name, also: undefined })
        expect(name).toBe(name.toLowerCase())
        seen.set(name, id)
      }
    }
  })
})

describe("fileLanguage", () => {
  it("follows the extension, or a name the file is known by", () => {
    const files: Record<string, string> = {
      "a.py": "python",
      "src/b.tsx": "tsx",
      "web/src/app.ts": "typescript",
      "lib/x.MJS": "javascript",
      "icon.svg": "xml",
      Dockerfile: "dockerfile",
      "deploy/Dockerfile": "dockerfile",
      "go.mod": "go",
      "cmd/main.go": "go",
      "CMakeLists.txt": "cmake",
      "/etc/nginx/nginx.conf": "nginx",
      "app.conf": "ini",
      ".env": "ini",
      Gemfile: "ruby",
      "build.gradle": "groovy",
      "notes.txt": "text",
      "notes.md": "markdown",
      "config.yml": "yaml",
      "Cargo.toml": "toml",
      "schema.proto": "protobuf",
      "fix.patch": "diff",
      "run.sh": "shell",
      ".bashrc": "shell",
    }
    for (const [name, id] of Object.entries(files)) expect({ name, id: fileLanguage(name) }).toEqual({ name, id })
  })

  it("leaves other files plain", () => {
    for (const name of ["data.unknownext", "build.log", "Makefile", "schema.graphql", "main.tf", "README", ".gitignore", "x.", "dir.d/file"]) {
      expect({ name, id: fileLanguage(name) }).toEqual({ name, id: "text" })
    }
  })

  it("is never a property every object has", () => {
    for (const name of ["x.constructor", "x.__proto__", "x.toString", "x.hasOwnProperty", "constructor", "__proto__", "valueOf"]) {
      expect({ name, id: fileLanguage(name) }).toEqual({ name, id: "text" })
    }
  })
})

describe("loadLanguage", () => {
  it("loads a language once, and none for plain text", async () => {
    const shell = await loadLanguage("shell")
    expect(shell?.name).toBe("shell")
    expect(await loadLanguage("shell")).toBe(shell)
    expect(loadedLanguage("shell")).toBe(shell)
    expect(await loadLanguage("text")).toBeNull()
    expect(loadedLanguage("text")).toBeNull()
  })

  it("loads every language", async () => {
    for (const { id } of codeLanguages()) {
      if (id === "text") continue
      const language = await loadLanguage(id)
      expect({ id, parser: typeof language?.parser.parse }).toEqual({ id, parser: "function" })
    }
  })
})
