// How the app looks for its user: the theme, the language, the code font and
// its size, and the sizes of the interface and of a conversation's content.
// This module is what an appearance is and how it takes effect on the page;
// where it is kept, and the hook the app reads and changes it through, are in
// appearance-store.ts.

import { isPreference, type LanguagePreference } from "@/i18n/language"

import {
  applyCodeFont,
  clampCodeFontSize,
  DEFAULT_CODE_FONT_SIZE,
  normalizeFamily,
  type StyleTarget,
} from "./code-font"

export type Theme = "light" | "dark" | "system"

export const THEMES: readonly Theme[] = ["light", "dark", "system"]

export const isTheme = (value: unknown): value is Theme => THEMES.includes(value as Theme)

/** A text size the user picks for the interface or for content, smallest first. */
export const TEXT_SIZES = ["small", "medium", "large"] as const
export type TextSize = (typeof TEXT_SIZES)[number]

export const isTextSize = (value: unknown): value is TextSize => TEXT_SIZES.includes(value as TextSize)

/**
 * How much each size scales everything (text, spacing, icons) against
 * today's look, which is Medium. Small and Large are a 14px and an 18px root
 * at the browser's usual 16px: a step one notices at once that keeps
 * `text-xs` (12px at Medium) readable at 10.5px.
 */
export const TEXT_SCALE: Record<TextSize, number> = { small: 0.875, medium: 1, large: 1.125 }

export interface Appearance {
  theme: Theme
  language: LanguagePreference
  /** A font family name for code; null is the default stack. */
  codeFontFamily: string | null
  /** Pixels at Medium, a whole number within MIN_CODE_FONT_SIZE..MAX_CODE_FONT_SIZE. */
  codeFontSize: number
  /** A font family name for terminals; null follows the code font. */
  terminalFontFamily: string | null
  /** Terminal font size in pixels at Medium: 0 follows the code font size, else MIN_CODE_FONT_SIZE..MAX_CODE_FONT_SIZE. */
  terminalFontSize: number
  /** The app's chrome: sidebar, rail, lists, buttons, menus, pages. */
  interfaceSize: TextSize
  /** A conversation's content: messages, replies, tool cards and their code. */
  contentSize: TextSize
}

export const DEFAULT_APPEARANCE: Appearance = {
  theme: "system",
  language: "system",
  codeFontFamily: null,
  codeFontSize: DEFAULT_CODE_FONT_SIZE,
  terminalFontFamily: null,
  terminalFontSize: 0,
  interfaceSize: "medium",
  contentSize: "medium",
}

/**
 * An appearance from what was kept, field by field: a field missing or not
 * understood is its default, a family name is cleaned and a size clamped.
 */
export function normalizeAppearance(value: unknown): Appearance {
  const v = typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {}
  const d = DEFAULT_APPEARANCE
  return {
    theme: isTheme(v.theme) ? v.theme : d.theme,
    language: isPreference(v.language) ? v.language : d.language,
    codeFontFamily: normalizeFamily(v.codeFontFamily),
    codeFontSize:
      typeof v.codeFontSize === "number" && Number.isFinite(v.codeFontSize)
        ? clampCodeFontSize(v.codeFontSize)
        : d.codeFontSize,
    terminalFontFamily: normalizeFamily(v.terminalFontFamily),
    terminalFontSize:
      typeof v.terminalFontSize === "number" && Number.isFinite(v.terminalFontSize) && v.terminalFontSize !== 0
        ? clampCodeFontSize(v.terminalFontSize)
        : d.terminalFontSize,
    interfaceSize: isTextSize(v.interfaceSize) ? v.interfaceSize : d.interfaceSize,
    contentSize: isTextSize(v.contentSize) ? v.contentSize : d.contentSize,
  }
}

/** Whether two appearances look the same. */
export const sameAppearance = (a: Appearance, b: Appearance) =>
  (Object.keys(a) as (keyof Appearance)[]).every((k) => a[k] === b[k])

/** What applying an appearance changes; the page by default (see appearance-store.ts). */
export interface AppearanceTarget {
  /** The root element's inline style. */
  style: StyleTarget
  /** The root element's classes (`dark`). */
  classList: Pick<DOMTokenList, "toggle">
  /** The system's dark preference, followed while the theme is "system". */
  systemDark: Pick<MediaQueryList, "matches" | "addEventListener" | "removeEventListener">
  /** Switches the UI's language (i18n/preference.ts). */
  setLanguage: (preference: LanguagePreference) => void
}

/**
 * Sets the size variables index.css scales by: `--interface-scale` sizes the
 * root font (every rem), `--content-scale` the conversation's content. Medium
 * leaves them to the stylesheet.
 */
function applySizes(a: Appearance, style: StyleTarget) {
  for (const [name, size] of [
    ["--interface-scale", a.interfaceSize],
    ["--content-scale", a.contentSize],
  ] as const) {
    if (size === "medium") style.removeProperty(name)
    else style.setProperty(name, String(TEXT_SCALE[size]))
  }
}

/**
 * Applies appearances to `target` as they come. The theme "system" follows
 * the system's preference until another theme is applied or `stop` is
 * called.
 */
export function appearanceApplier(target: AppearanceTarget) {
  let theme: Theme | null = null
  let language: LanguagePreference | null = null
  const showTheme = () => {
    const dark = theme === "dark" || (theme === "system" && target.systemDark.matches)
    target.classList.toggle("dark", dark)
    target.style.setProperty("color-scheme", dark ? "dark" : "light")
  }
  const follow = (on: boolean) => {
    if (on) target.systemDark.addEventListener("change", showTheme)
    else target.systemDark.removeEventListener("change", showTheme)
  }
  return {
    apply(a: Appearance) {
      if (a.theme !== theme) {
        if (theme === "system") follow(false)
        theme = a.theme
        showTheme()
        if (theme === "system") follow(true)
      }
      if (a.language !== language) {
        // The first appearance's language is the one i18n started in.
        if (language !== null) target.setLanguage(a.language)
        language = a.language
      }
      applyCodeFont({ family: a.codeFontFamily, size: a.codeFontSize }, target.style)
      applySizes(a, target.style)
    },
    stop() {
      if (theme === "system") follow(false)
      theme = null
    },
  }
}
