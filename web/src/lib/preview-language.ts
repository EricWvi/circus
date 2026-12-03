import { bundledLanguages, type BundledLanguage } from "shiki"

import { baseName, extensionOf } from "./library-refs"

/** Extensions Shiki doesn't know by that name, and names without one. */
const ALIASES: Partial<Record<string, string>> = {
  svg: "xml",
  htm: "html",
  mjs: "javascript",
  cjs: "javascript",
  mts: "typescript",
  cts: "typescript",
  txt: "text",
  text: "text",
  conf: "ini",
  cfg: "ini",
  env: "dotenv",
  gitignore: "text",
}
const NAMES: Partial<Record<string, string>> = {
  dockerfile: "dockerfile",
  makefile: "makefile",
  "go.mod": "go",
  "cmakelists.txt": "cmake",
}

/**
 * The language a text file is highlighted as, by its name: its extension
 * when Shiki knows it, else plain text.
 */
export function previewLanguage(name: string): BundledLanguage {
  const base = baseName(name).toLowerCase()
  // Own properties only: "constructor" is no language.
  const byName = Object.hasOwn(NAMES, base) ? NAMES[base] : undefined
  if (byName) return byName as BundledLanguage
  const ext = extensionOf(name)
  const alias = Object.hasOwn(ALIASES, ext) ? ALIASES[ext] : undefined
  if (alias) return alias as BundledLanguage
  return (Object.hasOwn(bundledLanguages, ext) ? ext : "text") as BundledLanguage
}

/** Past this much text the preview isn't highlighted: Shiki would hold up the page. */
export const HIGHLIGHT_MAX_CHARS = 256 * 1024
