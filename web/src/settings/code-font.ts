// The font and size of code: Markdown code blocks and inline code, tool
// inputs and outputs, the approval card's command — everything styled with
// `font-mono`, `pre` or `code`. Part of the user's appearance
// (appearance.ts); a family not installed on a device falls back to the
// default stack after it.

import { cssFamily } from "./local-fonts"

/** The code size today's look uses (Tailwind `text-sm` at a 16px root). */
export const DEFAULT_CODE_FONT_SIZE = 14
export const MIN_CODE_FONT_SIZE = 10
export const MAX_CODE_FONT_SIZE = 24

/** Longest family name the server keeps, in code points. */
export const MAX_FAMILY_LENGTH = 128

/**
 * Chinese UI fonts per platform, for text the Latin font has no glyphs for:
 * macOS (PingFang SC, Hiragino Sans GB on older versions), Windows
 * (Microsoft YaHei), Linux (Noto Sans CJK SC, or its Adobe twin Source Han
 * Sans SC). Naming the SC faces keeps Han characters in Simplified Chinese
 * forms even on English pages, where `lang` would make the browser pick a
 * Japanese face.
 */
export const CJK_FALLBACK_STACK =
  '"PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", "Noto Sans CJK SC", "Source Han Sans SC"'

/**
 * Each platform's own code font. Names that only exist on one platform
 * come first, so no platform picks up another's font by accident:
 * `ui-monospace` (Safari: SF Mono), SF Mono by name (macOS with it
 * installed), Menlo (every macOS), Cascadia Mono (Windows 11), Consolas
 * (every Windows), then the Linux families, of which a desktop usually
 * has at least one. Chinese falls through to the CJK UI fonts, and
 * `monospace` is the last resort.
 */
export const DEFAULT_CODE_FONT_STACK = [
  "ui-monospace",
  '"SF Mono"',
  "SFMono-Regular",
  "Menlo",
  '"Cascadia Mono"',
  "Consolas",
  '"DejaVu Sans Mono"',
  '"Liberation Mono"',
  '"Noto Sans Mono"',
  CJK_FALLBACK_STACK,
  "monospace",
].join(", ")

export interface CodeFontSettings {
  /** A font family name; null is the default stack. */
  family: string | null
  /** Pixels, a whole number within MIN_CODE_FONT_SIZE..MAX_CODE_FONT_SIZE. */
  size: number
}

/**
 * A family name as the server keeps it: trimmed, without control
 * characters (C0, DEL, C1), at most MAX_FAMILY_LENGTH code points; null
 * when nothing usable is left, and for a longer name, which the server
 * would refuse. Quotes and backslashes stay (some fonts have them);
 * `cssFamily` escapes them for CSS.
 */
export function normalizeFamily(value: unknown): string | null {
  if (typeof value !== "string") return null
  // oxlint-disable-next-line no-control-regex -- stripping them is the point
  const clean = value.replace(/[\u0000-\u001f\u007f-\u009f]/g, "").trim()
  if (clean === "" || [...clean].length > MAX_FAMILY_LENGTH) return null
  return clean
}

export const clampCodeFontSize = (size: number) =>
  Math.min(MAX_CODE_FONT_SIZE, Math.max(MIN_CODE_FONT_SIZE, Math.round(size)))

/** The CSS font-family list for a chosen family (or the default). */
export function codeFontStack(family: string | null): string {
  return family === null ? DEFAULT_CODE_FONT_STACK : `${cssFamily(family)}, ${DEFAULT_CODE_FONT_STACK}`
}

/** Where the settings take effect: the root element's inline style. */
export interface StyleTarget {
  setProperty(name: string, value: string): void
  removeProperty(name: string): string
}

/**
 * Sets the CSS variables that index.css hands to every code area. The size
 * goes in rem, as pixels at a 16px root, so it scales with the interface and
 * content sizes as the rest of the text does; an untouched size leaves
 * `--code-font-base` to the stylesheet (0.875rem).
 */
export function applyCodeFont(s: CodeFontSettings, style: StyleTarget): void {
  style.setProperty("--code-font-family", codeFontStack(s.family))
  if (s.size === DEFAULT_CODE_FONT_SIZE) style.removeProperty("--code-font-base")
  else style.setProperty("--code-font-base", `${s.size / 16}rem`)
}
