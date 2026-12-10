// The server build (what `task build:webui` embeds in circus) must not ship
// the mock, its demo data or the states panel: it builds the UI with
// VITE_CIRCUS_BACKEND=server into a temporary directory and checks the
// module graph (no chunk holds a module of the mock, the demo data, the
// panel or Testing Library), then the emitted text (no sentinel of the
// mock's entry or the panel, no demo name). A mock build must have both,
// or the checks would pass for nothing.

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

const dirs: string[] = []
afterAll(() => {
  for (const dir of dirs) fs.rmSync(dir, { recursive: true, force: true })
})

interface Emitted {
  /** Every emitted file's text, by its path. */
  files: Map<string, string>
  /** The mock-only modules each chunk holds, by the chunk's name. */
  mockModules: Map<string, string[]>
}

/** Builds the UI for `backend` (any VITE_CIRCUS_BACKEND value). */
async function emitted(backend: string): Promise<Emitted> {
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), `circus-web-${backend}-`))
  dirs.push(outDir)
  const mockModules = new Map<string, string[]>()
  const graph: Plugin = {
    name: "mock-module-graph",
    generateBundle(_, bundle) {
      for (const chunk of Object.values(bundle)) {
        if (chunk.type !== "chunk") continue
        const ids = chunk.moduleIds.map((id) => id.split(path.sep).join("/")).filter((id) => MOCK_ONLY.some((dir) => id.includes(dir)))
        if (ids.length > 0) mockModules.set(chunk.fileName, ids)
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
  return { files, mockModules }
}

const containing = (files: Map<string, string>, needle: string) =>
  [...files].filter(([, text]) => text.includes(needle)).map(([name]) => name)

describe("the production build", () => {
  it("ships no mock, demo data or states panel", { timeout: 120_000 }, async () => {
    const { files, mockModules } = await emitted("server")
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
