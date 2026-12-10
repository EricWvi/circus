import { describe, expect, it } from "vitest"

import { isMockPreset } from "@/api/mock/presets"
import { en } from "@/i18n/locales/en"

import { COVERAGE_ALLOWLIST } from "./coverage-allowlist"
import { ENTRIES } from "./entries"
import { CATEGORIES, MAX_PER_CATEGORY, type Text } from "./registry"

type Tree = { readonly [key: string]: string | Tree }

function keysOf(tree: Tree, prefix = ""): string[] {
  return Object.entries(tree).flatMap(([key, value]) => {
    const path = prefix ? `${prefix}.${key}` : key
    return typeof value === "string" ? [path] : keysOf(value, path)
  })
}

/** Chinese text: spaced from Latin letters and digits, full-width punctuation, no ellipsis or dashes. */
function chineseProblems(text: string): string[] {
  const problems: string[] = []
  if (/[一-鿿][A-Za-z0-9]|[A-Za-z0-9][一-鿿]/.test(text)) problems.push("no space between Chinese and Latin")
  if (/[一-鿿][,.;:!?()]|[,.;:!?(]\s*[一-鿿]/.test(text)) problems.push("half-width punctuation")
  if (/…|\.\.\.|——|—|–/.test(text)) problems.push("ellipsis or dash")
  if (/ [，。；：！？（）、]|[，。；：！？（）、] /.test(text)) problems.push("space next to Chinese punctuation")
  return problems
}

describe("states panel entries", () => {
  const texts: [string, Text][] = [
    ...CATEGORIES.map((c): [string, Text] => [`category ${c.id}`, c.title]),
    ...ENTRIES.flatMap((e): [string, Text][] => [
      [`${e.id} title`, e.title],
      [`${e.id} description`, e.description],
      ...(e.subStates ?? []).map((s): [string, Text] => [`${e.id}/${s.id}`, s.title]),
    ]),
  ]

  it("have unique ids, each starting with its category", () => {
    const ids = ENTRIES.map((e) => e.id)
    expect(new Set(ids).size).toBe(ids.length)
    for (const e of ENTRIES) expect(e.id.startsWith(`${e.category}.`), e.id).toBe(true)
    for (const e of ENTRIES) {
      const subIds = (e.subStates ?? []).map((s) => s.id)
      expect(new Set(subIds).size, e.id).toBe(subIds.length)
      for (const id of subIds) expect(id, e.id).toMatch(/^[A-Za-z0-9-]+$/)
    }
  })

  it(`have at most ${MAX_PER_CATEGORY} entries per category`, () => {
    for (const c of CATEGORIES) {
      expect(ENTRIES.filter((e) => e.category === c.id).length, c.id).toBeLessThanOrEqual(MAX_PER_CATEGORY)
    }
  })

  it("name keys of the English catalog", () => {
    const known = new Set(keysOf(en))
    const missing = ENTRIES.flatMap((e) => e.keys.filter((k) => !known.has(k)).map((k) => `${e.id}: ${k}`))
    expect(missing).toEqual([])
  })

  it("name presets the mock has", () => {
    const presets = ENTRIES.flatMap((e) => [...(e.presets ?? []), ...(e.subStates ?? []).flatMap((s) => s.presets ?? [])])
    expect(presets.filter((p) => !isMockPreset(p))).toEqual([])
  })

  it("land on app routes", () => {
    for (const e of ENTRIES) {
      for (const route of [e.route, ...(e.subStates ?? []).flatMap((s) => (s.route ? [s.route] : []))]) {
        expect(route, e.id).toMatch(/^\//)
      }
    }
  })

  it("have text in both languages, the Chinese written as the app's", () => {
    for (const [where, text] of texts) {
      expect(text.en.trim(), where).not.toBe("")
      expect(text.zh.trim(), where).not.toBe("")
      expect({ where, problems: chineseProblems(text.zh) }).toEqual({ where, problems: [] })
    }
  })
})

describe("the coverage allowlist", () => {
  // Plural forms count as one key there.
  const catalog = new Set(keysOf(en as Tree).map((k) => k.replace(/_(zero|one|two|few|many|other)$/, "")))

  it("names catalog keys, each once, with a reason", () => {
    const keys = COVERAGE_ALLOWLIST.flatMap((g) => g.keys)
    expect(keys.filter((k) => !catalog.has(k))).toEqual([])
    expect(keys.filter((k, i) => keys.indexOf(k) !== i)).toEqual([])
    for (const g of COVERAGE_ALLOWLIST) expect(g.reason.trim(), g.keys[0]).not.toBe("")
  })
})
