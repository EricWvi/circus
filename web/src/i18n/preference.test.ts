import { afterEach, describe, expect, it } from "vitest"

import { i18n } from "./i18n"
import type { LanguagePreference } from "./language"
import { setLanguagePreference, startI18n, type I18nEnvironment } from "./preference"

function environment(languages = ["en-US"]) {
  const env = {
    languages: () => languages,
    events: new EventTarget(),
    document: { documentElement: { lang: "" }, title: "" },
  } satisfies I18nEnvironment
  return { env, setLanguages: (next: string[]) => (languages = next) }
}

let stop = () => {}
const start = (initial: LanguagePreference, env: I18nEnvironment) => {
  stop = startI18n(initial, env)
}

afterEach(async () => {
  stop()
  await i18n.changeLanguage("en")
})

describe("startI18n", () => {
  it("maps the browser's languages on system", () => {
    const { env } = environment(["zh-Hans-CN", "en"])
    start("system", env)
    expect(i18n.language).toBe("zh-CN")
    expect(env.document.documentElement.lang).toBe("zh-CN")
    expect(env.document.title).toBe("Circus")
  })

  it("lets the user's preference win over the browser", () => {
    const { env } = environment(["zh-CN"])
    start("en", env)
    expect(i18n.language).toBe("en")
  })

  it("follows the browser's languages only while on system", () => {
    const { env, setLanguages } = environment(["en"])
    start("system", env)
    setLanguages(["zh"])
    env.events.dispatchEvent(new Event("languagechange"))
    expect(i18n.language).toBe("zh-CN")

    setLanguagePreference("en")
    setLanguages(["zh-CN"])
    env.events.dispatchEvent(new Event("languagechange"))
    expect(i18n.language).toBe("en")
  })
})

describe("setLanguagePreference", () => {
  it("switches the language, and the document's with it", () => {
    const { env } = environment(["en"])
    start("system", env)
    setLanguagePreference("zh-CN")
    expect(i18n.language).toBe("zh-CN")
    expect(env.document.documentElement.lang).toBe("zh-CN")
    setLanguagePreference("system")
    expect(i18n.language).toBe("en")
  })
})
