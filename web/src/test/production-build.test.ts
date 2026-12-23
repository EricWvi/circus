// The server build (what `task build:webui` embeds in circus) must not ship
// the mock, its demo data or the states panel: it builds the UI with
// VITE_CIRCUS_BACKEND=server into a temporary directory and checks the
// module graph (no chunk holds a module of the mock, the demo data, the
// panel or Testing Library), then the emitted text (no sentinel of the
// mock's entry or the panel, no demo name). A mock build must have both,
// or the checks would pass for nothing. It also checks that CodeMirror waits
// for the first code editor or code block, and that shiki is gone: code is
// colored by CodeMirror's parsers.

import fs from "node:fs"
import os from "node:os"
import path from "node:path"

import { build, type Plugin } from "vite"
import { afterAll, describe, expect, it } from "vitest"

const root = path.resolve(import.meta.dirname, "../..")
const SENTINELS = ["__circus_mock__", "__circus_states__"]
const DEMO_NAMES = ["brave-otter", "eric@example.com", "dev-setup-token"]
/** Modules only the mock may bundle. */
const MOCK_ONLY = ["/src/api/mock/", "/src/mock/", "/src/dev/", "/node_modules/@testing-library/"]

/** The code editor's packages, which load with the first editor or code block. */
const EDITOR = ["/node_modules/@codemirror/", "/node_modules/@lezer/"]

/** shiki, its grammars and themes, and Streamdown's plugin that used it. */
const SHIKI = ["/node_modules/shiki/", "/node_modules/@shikijs/", "/node_modules/@streamdown/code/"]

const dirs: string[] = []
afterAll(() => {
  for (const dir of dirs) fs.rmSync(dir, { recursive: true, force: true })
})

interface Emitted {
  /** Every emitted file's text, by its path. */
  files: Map<string, string>
  /** The mock-only modules each chunk holds, by the chunk's name. */
  mockModules: Map<string, string[]>
  /** The code editor's modules in any chunk, and in those the page loads at once. */
  editorModules: { all: string[]; atOnce: string[] }
  /** shiki's modules in any chunk. */
  shikiModules: string[]
}

/** Builds the UI for `backend` (any VITE_CIRCUS_BACKEND value). */
async function emitted(backend: string): Promise<Emitted> {
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), `circus-web-${backend}-`))
  dirs.push(outDir)
  const mockModules = new Map<string, string[]>()
  const editorModules: Emitted["editorModules"] = { all: [], atOnce: [] }
  const shikiModules: string[] = []
  const graph: Plugin = {
    name: "mock-module-graph",
    generateBundle(_, bundle) {
      for (const chunk of Object.values(bundle)) {
        if (chunk.type !== "chunk") continue
        const ids = chunk.moduleIds.map((id) => id.split(path.sep).join("/")).filter((id) => MOCK_ONLY.some((dir) => id.includes(dir)))
        if (ids.length > 0) mockModules.set(chunk.fileName, ids)
      }
      const chunks = Object.values(bundle).filter((file) => file.type === "chunk")
      // The entry, and whatever is imported from it other than by `import()`.
      const atOnce = new Set(chunks.filter((chunk) => chunk.isEntry).map((chunk) => chunk.fileName))
      for (const name of atOnce) {
        for (const imported of chunks.find((chunk) => chunk.fileName === name)?.imports ?? []) atOnce.add(imported)
      }
      for (const chunk of chunks) {
        const ids = chunk.moduleIds.map((id) => id.split(path.sep).join("/")).filter((id) => EDITOR.some((dir) => id.includes(dir)))
        editorModules.all.push(...ids)
        if (atOnce.has(chunk.fileName)) editorModules.atOnce.push(...ids)
        shikiModules.push(...chunk.moduleIds.map((id) => id.split(path.sep).join("/")).filter((id) => SHIKI.some((dir) => id.includes(dir))))
      }
    },
  }
  const before = process.env.VITE_CIRCUS_BACKEND
  process.env.VITE_CIRCUS_BACKEND = backend
  try {
    await build({
      root,
      configFile: path.join(root, "vite.config.ts"),
      mode: "production",
      logLevel: "silent",
      plugins: [graph],
      build: { outDir, emptyOutDir: true, reportCompressedSize: false },
    })
  } finally {
    if (before === undefined) delete process.env.VITE_CIRCUS_BACKEND
    else process.env.VITE_CIRCUS_BACKEND = before
  }
  const files = new Map<string, string>()
  for (const entry of fs.readdirSync(outDir, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue
    const file = path.join(entry.parentPath, entry.name)
    files.set(path.relative(outDir, file), fs.readFileSync(file, "latin1"))
  }
  return { files, mockModules, editorModules, shikiModules }
}

const containing = (files: Map<string, string>, needle: string) =>
  [...files].filter(([, text]) => text.includes(needle)).map(([name]) => name)

describe("the production build", () => {
  it("ships no mock, demo data or states panel, no code editor in what loads at once, and no shiki", { timeout: 120_000 }, async () => {
    const { files, mockModules, editorModules, shikiModules } = await emitted("server")
    expect(editorModules.all.length).toBeGreaterThan(0)
    expect(editorModules.atOnce).toEqual([])
    // The highlighter and the grammars come with CodeMirror.
    expect(editorModules.all.some((id) => id.includes("/node_modules/@codemirror/lang-javascript/"))).toBe(true)
    expect(shikiModules).toEqual([])
    expect([...files.keys()].filter((name) => name.endsWith(".wasm"))).toEqual([])
    expect(files.size).toBeGreaterThan(0)
    expect(Object.fromEntries(mockModules)).toEqual({})
    for (const needle of [...SENTINELS, ...DEMO_NAMES]) expect({ needle, files: containing(files, needle) }).toEqual({ needle, files: [] })
  })

  it("is checked by modules and sentinels a mock build has", { timeout: 120_000 }, async () => {
    const { files, mockModules } = await emitted("mock")
    const modules = [...mockModules.values()].flat()
    for (const dir of MOCK_ONLY) expect(modules.some((id) => id.includes(dir)), dir).toBe(true)
    for (const needle of SENTINELS) expect(containing(files, needle), needle).not.toEqual([])
  })

  it("refuses an unknown backend", { timeout: 120_000 }, async () => {
    await expect(emitted("Server")).rejects.toThrow(/VITE_CIRCUS_BACKEND must be "mock" or "server", not "Server"/)
  })
})
