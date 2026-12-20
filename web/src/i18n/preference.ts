import { i18n, initI18n } from "./i18n"
import { browserLanguages, resolveLanguage, type LanguagePreference } from "./language"

/** What the language follows and shows on; the browser by default. */
export interface I18nEnvironment {
  /** The browser's preferred languages, most preferred first. */
  languages: () => readonly string[]
  /** Receives `languagechange` events. */
  events: EventTarget
  document: { documentElement: { lang: string }; title: string }
}

const browserEnvironment = (): I18nEnvironment => ({
  languages: browserLanguages,
  events: window,
  document,
})

let env: I18nEnvironment | null = null
let preference: LanguagePreference = "system"

/**
 * Initializes i18n in `initial`, the user's language preference (see
 * settings/appearance-store.ts, which keeps it). Runs before the first
 * render, so the page never shows the other language first. Afterwards it
 * follows the browser's languages while on "system". Returns a function
 * that stops following.
 */
export function startI18n(
  initial: LanguagePreference,
  environment: I18nEnvironment = browserEnvironment(),
): () => void {
  env = environment
  const { document, events } = environment
  preference = initial
  initI18n(resolveLanguage(preference, environment.languages()))

  const syncDocument = () => {
    document.documentElement.lang = i18n.language
    document.title = i18n.t("app.name")
  }
  syncDocument()
  i18n.on("languageChanged", syncDocument)

  const onLanguageChange = () => {
    if (preference === "system") setLanguagePreference("system")
  }
  events.addEventListener("languagechange", onLanguageChange)

  return () => {
    i18n.off("languageChanged", syncDocument)
    events.removeEventListener("languagechange", onLanguageChange)
    if (env === environment) env = null
  }
}

/** Switches the UI to a preference; keeping it is the caller's business. */
export function setLanguagePreference(next: LanguagePreference): void {
  preference = next
  if (env) void i18n.changeLanguage(resolveLanguage(next, env.languages()))
}
