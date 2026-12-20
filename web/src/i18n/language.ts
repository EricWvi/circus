// Which language the UI uses: the user's preference, or the browser's
// languages when the preference is "system".

export const languages = ["en", "zh-CN"] as const
export type Language = (typeof languages)[number]
export type LanguagePreference = "system" | Language

/** Each language's name in that language, as the switch shows it; never translated. */
export const languageNames: Record<Language, string> = {
  en: "English",
  "zh-CN": "中文",
}

/** The choices a language switch offers, in order. */
export const languagePreferences: LanguagePreference[] = ["system", ...languages]

export const isPreference = (value: unknown): value is LanguagePreference =>
  value === "system" || languages.includes(value as Language)

/**
 * The language for the browser's preferred languages, most preferred first:
 * the first entry that is English or Chinese decides (any `zh` variant reads
 * as Simplified Chinese); without one, English.
 */
export function systemLanguage(preferred: readonly string[]): Language {
  for (const tag of preferred) {
    const lower = tag.toLowerCase()
    if (lower === "zh" || lower.startsWith("zh-")) return "zh-CN"
    if (lower === "en" || lower.startsWith("en-")) return "en"
  }
  return "en"
}

/** The browser's preferred languages, or none outside a browser. */
export function browserLanguages(): readonly string[] {
  if (typeof navigator === "undefined") return []
  if (navigator.languages?.length) return navigator.languages
  return navigator.language ? [navigator.language] : []
}

export function resolveLanguage(
  preference: LanguagePreference,
  preferred: readonly string[],
): Language {
  return preference === "system" ? systemLanguage(preferred) : preference
}
