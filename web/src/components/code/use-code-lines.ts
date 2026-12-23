import { useEffect, useMemo, useRef, useState } from "react"

import { loadedLanguage, loadLanguage, type CodeLanguage } from "./languages"
import type * as StaticHighlight from "./static-highlight"
import type { Highlighted } from "./static-highlight"

/** A piece of a line of code, with the classes that color it (highlight.ts); none when plain. */
export interface CodePiece {
  text: string
  cls: string
}
export type CodeLine = readonly CodePiece[]
/** Code as lines of pieces: what a code block renders. */
export type CodeLines = readonly CodeLine[]

/** Past this much text code isn't colored: parsing it would take too long. */
export const HIGHLIGHT_MAX_CHARS = 256 * 1024

/** Up to this much text, code is colored during the render once all it needs has loaded. */
const AT_ONCE_MAX_CHARS = 4 * 1024

/** Code without color: one plain piece a line. */
export const plainLines = (code: string): CodeLines => code.split("\n").map((line) => (line === "" ? [] : [{ text: line, cls: "" }]))

/**
 * Colored code's lines, least recently used first, bounded by entry count
 * and by the code's total length, so a long session's blocks can't grow it
 * without limit. Code longer than the whole budget isn't kept at all.
 */
export class LinesCache {
  private readonly entries = new Map<string, { lines: CodeLines; size: number }>()
  private total = 0

  constructor(
    readonly maxEntries: number,
    readonly maxChars: number,
  ) {}

  get(key: string): CodeLines | undefined {
    const entry = this.entries.get(key)
    if (!entry) return undefined
    // Used again: it is the most recent now.
    this.entries.delete(key)
    this.entries.set(key, entry)
    return entry.lines
  }

  /** Keeps `lines` for code of `size` characters, dropping the least recently used to make room. */
  set(key: string, lines: CodeLines, size: number) {
    const old = this.entries.get(key)
    if (old) {
      this.entries.delete(key)
      this.total -= old.size
    }
    if (size > this.maxChars) return
    this.entries.set(key, { lines, size })
    this.total += size
    for (const [oldest, entry] of this.entries) {
      if (this.entries.size <= this.maxEntries && this.total <= this.maxChars) break
      this.entries.delete(oldest)
      this.total -= entry.size
    }
  }

  get size() {
    return this.entries.size
  }

  get chars() {
    return this.total
  }
}

/** The lines of code colored already: a few hundred blocks, 8 Mi characters of code in all. */
export const linesCache = new LinesCache(300, 8 * 1024 * 1024)

const cacheKey = (language: CodeLanguage, code: string) => `${language}\n${code}`

type Highlighter = typeof StaticHighlight
let highlighter: Highlighter | null = null
let loadingHighlighter: Promise<Highlighter | null> | null = null

/** Loads the module that colors code, once; null if it can't be loaded, which the next use tries again. */
export function loadHighlighter(): Promise<Highlighter | null> {
  loadingHighlighter ??= import("./static-highlight").then(
    (module) => (highlighter = module),
    (error: unknown) => {
      console.error("Failed to load the code highlighter:", error)
      loadingHighlighter = null
      return null
    },
  )
  return loadingHighlighter
}

/**
 * Colors one block's code as it changes, one parse at a time: code that
 * changes meanwhile (a fence streaming in) waits for the parse under way,
 * then the latest is colored, from what that parse found.
 */
class Colorer {
  private wanted: { code: string; language: CodeLanguage; key: string | null } | null = null
  private running = false
  private last: Highlighted | null = null
  private readonly stop = new AbortController()

  constructor(private readonly colored: (result: Highlighted) => void) {}

  want(code: string, language: CodeLanguage, key: string | null) {
    this.wanted = { code, language, key }
    if (!this.running) void this.run()
  }

  dispose() {
    this.stop.abort()
  }

  private async run() {
    this.running = true
    const { signal } = this.stop
    try {
      while (this.wanted && !signal.aborted) {
        const { code, language: id, key } = this.wanted
        this.wanted = null
        const [module, language] = await Promise.all([loadHighlighter(), loadLanguage(id)])
        if (!module || !language || signal.aborted) continue
        let result: Highlighted | null
        try {
          result = await module.highlight(code, language, this.last, signal)
        } catch (error) {
          console.error(`Failed to color ${id} code:`, error)
          continue
        }
        if (!result || signal.aborted) continue
        this.last = result
        if (key !== null) linesCache.set(key, result.lines, code.length)
        this.colored(result)
      }
    } finally {
      this.running = false
    }
  }
}

/**
 * What of `result` (colored code) fits `code`: all of it when it is the same
 * code; its lines but the last when `code` goes on from it (grew since), and
 * the rest plain; else nothing, all plain.
 */
function fit(code: string, language: CodeLanguage, result: Highlighted | null): CodeLines {
  if (result === null || result.language !== loadedLanguage(language)) return plainLines(code)
  if (result.code === code) return result.lines
  if (!code.startsWith(result.code)) return plainLines(code)
  const lastLine = result.code.lastIndexOf("\n") + 1
  return [...result.lines.slice(0, -1), ...plainLines(code.slice(lastLine))]
}

export interface CodeLinesOptions {
  /** Never colored: code that changes too often to be colored each time (output still coming in). */
  plain?: boolean
  /**
   * Kept in, and taken from, the shared cache (the default). Off for code
   * that won't be shown again as it is: a file's preview, a fence still
   * streaming.
   */
  cache?: boolean
}

/**
 * A block's code as lines of pieces: plain at once, colored as soon as the
 * highlighter and the language have loaded (at once when cached, or short
 * and everything is loaded). Coloring changes only colors, so nothing moves
 * when it comes. Code longer than `HIGHLIGHT_MAX_CHARS` stays plain.
 */
export function useCodeLines(code: string, language: CodeLanguage, { plain = false, cache = true }: CodeLinesOptions = {}): CodeLines {
  const colored = !plain && language !== "text" && code.length <= HIGHLIGHT_MAX_CHARS
  const key = colored && cache ? cacheKey(language, code) : null
  const atOnce = useMemo(() => {
    if (!colored) return null
    const cached = key === null ? undefined : linesCache.get(key)
    if (cached) return cached
    const loaded = loadedLanguage(language)
    if (!(highlighter && loaded && code.length <= AT_ONCE_MAX_CHARS)) return null
    try {
      const lines = highlighter.highlightNow(code, loaded)
      if (key !== null) linesCache.set(key, lines, code.length)
      return lines
    } catch (error) {
      console.error(`Failed to color ${language} code:`, error)
      return null
    }
  }, [code, language, colored, key])

  const [result, setResult] = useState<Highlighted | null>(null)
  const colorer = useRef<Colorer | null>(null)
  useEffect(
    () => () => {
      colorer.current?.dispose()
      colorer.current = null
    },
    [],
  )
  useEffect(() => {
    if (!colored || atOnce) return
    colorer.current ??= new Colorer(setResult)
    colorer.current.want(code, language, key)
  }, [code, language, colored, atOnce, key])

  return useMemo(() => {
    if (!colored) return plainLines(code)
    return atOnce ?? fit(code, language, result)
  }, [code, language, colored, atOnce, result])
}
