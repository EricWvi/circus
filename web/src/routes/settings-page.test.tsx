// @vitest-environment happy-dom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { QueryClientProvider } from "@tanstack/react-query"

import { ClientContext } from "@/api/context"
import { ApiError } from "@/api/errors"
import { createQueryClient } from "@/api/query-client"
import type { CircusClient, SettingsChange, User } from "@/api/types"
import { SidebarProvider } from "@/components/ui/sidebar"
import { i18n } from "@/i18n/i18n"
import { DEFAULT_APPEARANCE, type Appearance } from "@/settings/appearance"
import { AppearanceEffect, startAppearance } from "@/settings/appearance-store"

import { SettingsPage } from "./settings-page"

// The preview's highlighter can't load in happy-dom; plain text is enough.
vi.mock("@/components/ai-elements/code-block", () => ({
  CodeBlock: ({ code }: { code: string }) => <pre>{code}</pre>,
}))

/**
 * happy-dom has no canvas, so measuring text goes through a fake one:
 * monospace fonts give every glyph the same width, proportional ones don't,
 * and a family that isn't installed falls back to the generic after it.
 */
const INSTALLED: Record<string, "mono" | "proportional"> = {
  Hack: "mono",
  "Fira Code": "mono",
  Inter: "proportional",
}
const GENERIC: Record<string, "mono" | "proportional"> = {
  monospace: "mono",
  serif: "proportional",
  "sans-serif": "proportional",
}
function measure(text: string, font: string) {
  const names = font.replace(/^\d+px /, "").split(",").map((n) => n.trim().replace(/^"|"$/g, ""))
  const name = names.find((n) => n in INSTALLED || n in GENERIC) ?? "serif"
  const kind = INSTALLED[name] ?? GENERIC[name]
  const scale = name in INSTALLED ? 1.1 : name === "serif" ? 0.9 : 1
  return [...text].reduce((sum, c) => sum + (kind === "mono" ? 10 : "il.1".includes(c) ? 4 : 12) * scale, 0)
}

type Query = () => Promise<{ family: string }[]>
const setQuery = (query: Query | undefined) => {
  const w = window as unknown as { queryLocalFonts?: Query }
  if (query) w.queryLocalFonts = query
  else delete w.queryLocalFonts
}
const fontsResolve = () => Promise.resolve(Object.keys(INSTALLED).map((family) => ({ family })))

let stop = () => {}
beforeEach(() => {
  auth = fakeAuth()
  localStorage.clear()
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(function () {
    const context = {
      font: "",
      measureText: (text: string) => ({ width: measure(text, context.font) }),
    }
    return context as unknown as CanvasRenderingContext2D
  } as unknown as typeof HTMLCanvasElement.prototype.getContext)
  stop = startAppearance()
})

afterEach(async () => {
  cleanup()
  // A popover's focus scope gives focus back a tick after it unmounts: let
  // that happen here, not in the next test.
  await new Promise((resolve) => setTimeout(resolve, 0))
  stop()
  localStorage.clear()
  setQuery(undefined)
  vi.restoreAllMocks()
  await i18n.changeLanguage("en")
})

/**
 * The server's side of the signed-in user: WhoAmI, and UpdateSettings,
 * which `updateSettings` answers (by default: the user, changed); `saved`
 * is the user as the server has it now.
 */
function fakeAuth(developerMode = false, autoArchiveDays = 14, appearance: Partial<Appearance> = {}) {
  let user: User = {
    userId: "u1",
    email: "eric@example.com",
    role: "super",
    developerMode,
    autoArchiveDays,
    displayName: "Eric",
    ...DEFAULT_APPEARANCE,
    ...appearance,
  }
  const auth = {
    whoAmI: vi.fn(async () => ({ kind: "signed_in" as const, user })),
    updateSettings: vi.fn(async (change: SettingsChange): Promise<User> => {
      user = { ...user, ...change }
      return user
    }),
    saved: () => user,
  }
  return auth
}

let auth = fakeAuth()

const renderPage = () => {
  const client = { auth } as unknown as CircusClient
  return render(
    <ClientContext.Provider value={client}>
      <QueryClientProvider client={createQueryClient()}>
        <AppearanceEffect />
        <SidebarProvider>
          <SettingsPage />
        </SidebarProvider>
      </QueryClientProvider>
    </ClientContext.Provider>,
  )
}

const developerMode = () => screen.getByRole("switch", { name: "Developer mode" })
const isOn = (el: HTMLElement) => el.getAttribute("aria-checked") === "true"

const filter = () => screen.getByRole("combobox", { name: "Code font" })
/** Opens the code font's list, under the button that shows the chosen font. */
const openFonts = () => {
  const trigger = document.querySelector<HTMLButtonElement>("[data-code-font-trigger]")!
  fireEvent.click(trigger)
  return trigger
}
/** The page, once the signed-in user (and so their appearance) is in. */
async function renderSignedIn() {
  const view = renderPage()
  await waitFor(() => expect(document.querySelector("[data-display-name]")?.textContent).toBe("Eric"))
  return view
}
/** The user as the server has it now. */
const saved = () => auth.saved()
/** The code font the server has now. */
const stored = () => ({ family: saved().codeFontFamily, size: saved().codeFontSize })
const select = (name: string) => screen.getByRole("combobox", { name })
/** Picks `option` from the select named `name`. */
async function choose(name: string, option: string) {
  fireEvent.pointerDown(select(name), { button: 0, pointerType: "mouse" })
  fireEvent.click(await screen.findByRole("option", { name: option }))
}
const option = (name: string | RegExp) => screen.getByRole("option", { name })
const checked = (el: HTMLElement) => el.getAttribute("data-checked") === "true"
const highlighted = () =>
  screen.getAllByRole("option").find((o) => o.getAttribute("data-selected") === "true")
const typeFilter = (text: string) => fireEvent.change(filter(), { target: { value: text } })
const enter = () => fireEvent.keyDown(filter(), { key: "Enter" })

/**
 * Presses the button that asks for the fonts, from the keyboard (Enter on
 * the focused button) or with a pointer; input-modality.ts tells them apart.
 */
async function showFonts(how: "keyboard" | "pointer" = "keyboard") {
  const button = screen.getByRole("button", { name: /Show installed fonts|Try again/ })
  button.focus()
  if (how === "keyboard") fireEvent.keyDown(button, { key: "Enter" })
  else fireEvent.pointerDown(button)
  await act(async () => {
    fireEvent.click(button)
  })
  return button
}

describe("SettingsPage", () => {
  it("shows the appearance settings with the defaults", async () => {
    await renderSignedIn()
    expect(screen.getByRole("heading", { level: 1, name: "Settings" })).toBeTruthy()
    expect(screen.getByRole("heading", { level: 2, name: "Appearance" })).toBeTruthy()
    // The chosen font is on the button that opens the list.
    const trigger = openFonts()
    expect(trigger.textContent).toContain("Default")
    expect(checked(option("Default"))).toBe(true)
    const size = screen.getByLabelText("Code font size") as HTMLInputElement
    expect(size.value).toBe("14")
    const hint = document.getElementById(size.getAttribute("aria-describedby")!)
    expect(hint?.textContent).toBe("For code in sessions, from 10 to 24 px.")
  })

  it("says what a setting does, not where it is kept", async () => {
    await renderSignedIn()
    const description = (name: string) =>
      document.getElementById(screen.getByRole("combobox", { name }).getAttribute("aria-describedby")!)?.textContent
    expect(description("Theme")).toBe("Light, dark, or as your system is.")
    expect(description("Language")).toBe("The language of menus and controls.")
    expect(screen.queryByText(/Saved/)).toBeNull()
  })

  it("shows the user's appearance from the server, and nothing kept in the browser", async () => {
    localStorage.setItem("circus-appearance", JSON.stringify({ theme: "light", codeFontSize: 20 }))
    auth = fakeAuth(false, 14, { theme: "dark", interfaceSize: "large", codeFontSize: 18 })
    await renderSignedIn()
    await waitFor(() => expect(select("Theme").textContent).toContain("Dark"))
    expect(select("Interface size").textContent).toBe("Large")
    expect((screen.getByLabelText("Code font size") as HTMLInputElement).value).toBe("18")
    expect(document.documentElement.classList.contains("dark")).toBe(true)
    expect(document.documentElement.style.getPropertyValue("--interface-scale")).toBe("1.125")
  })

  it("saves a choice on the server, showing it meanwhile", async () => {
    let answer!: (user: User) => void
    auth.updateSettings.mockImplementationOnce(() => new Promise<User>((resolve) => (answer = resolve)))
    await renderSignedIn()
    await choose("Theme", "Dark")
    await waitFor(() => expect(auth.updateSettings).toHaveBeenCalledWith({ theme: "dark" }))
    expect(select("Theme").textContent).toContain("Dark")
    expect(select("Theme").getAttribute("aria-busy")).toBe("true")
    expect(document.documentElement.classList.contains("dark")).toBe(true)
    await act(async () => answer({ ...saved(), theme: "dark" }))
    await waitFor(() => expect(select("Theme").getAttribute("aria-busy")).toBeNull())
    expect(select("Theme").textContent).toContain("Dark")
  })

  it("says so in the row when saving fails, goes back to the saved setting, and clears it on the next try", async () => {
    auth.updateSettings.mockRejectedValueOnce(new ApiError("unavailable", "down"))
    await renderSignedIn()
    await choose("Language", "中文")
    const alert = await screen.findByRole("alert")
    expect(alert.textContent).toBe("Couldn't save this setting. Try again.")
    expect(alert.closest(".py-4")?.contains(select("Language"))).toBe(true)
    expect(select("Language").textContent).toBe("System")
    expect(i18n.language).toBe("en")

    await choose("Content size", "Large")
    await waitFor(() => expect(saved().contentSize).toBe("large"))
    // Another row's failure stays until that row is tried again.
    expect(screen.getByRole("alert")).toBe(alert)
    await choose("Language", "English")
    await waitFor(() => expect(screen.queryByRole("alert")).toBeNull())
    expect(saved().language).toBe("en")
  })

  it("shows the preview only while the code font is being chosen, with the reset beside it", async () => {
    auth = fakeAuth(false, 14, { codeFontFamily: "Hack", codeFontSize: 18 })
    await renderSignedIn()
    expect(document.querySelector("[data-code-preview]")).toBeNull()
    openFonts()
    expect(screen.getByRole("dialog").querySelector("[data-code-preview]")?.textContent).toContain("func fetchToken")
    const reset = () => screen.getByRole<HTMLButtonElement>("button", { name: "Reset code font" })
    expect(reset().disabled).toBe(false)
    // Family and size back to the defaults, in one request.
    fireEvent.click(reset())
    await waitFor(() => expect(stored()).toEqual({ family: null, size: 14 }))
    expect(auth.updateSettings).toHaveBeenCalledExactlyOnceWith({ codeFontFamily: null, codeFontSize: 14 })
    await waitFor(() => expect(reset().disabled).toBe(true))
  })

  it("floats the preview by the size box while it has focus, and keeps focus in the box", async () => {
    await renderSignedIn()
    const size = screen.getByLabelText<HTMLInputElement>("Code font size")
    const preview = () => screen.queryByRole("group", { name: "Preview" })
    expect(preview()).toBeNull()
    act(() => size.focus())
    await waitFor(() => expect(preview()?.textContent).toContain("func fetchToken"))
    expect(document.activeElement).toBe(size)

    fireEvent.change(size, { target: { value: "16" } })
    // At once on the page, saved once typing pauses.
    expect(document.documentElement.style.getPropertyValue("--code-font-base")).toBe("1rem")
    await waitFor(() => expect(stored()?.size).toBe(16))
    expect(preview()).toBeTruthy()
    // Pressing the box again isn't pressing outside the preview.
    fireEvent.pointerDown(size)
    expect(preview()).toBeTruthy()

    // Esc hides it until the next change.
    fireEvent.keyDown(size, { key: "Escape" })
    await waitFor(() => expect(preview()).toBeNull())
    expect(document.activeElement).toBe(size)
    fireEvent.change(size, { target: { value: "17" } })
    await waitFor(() => expect(preview()).toBeTruthy())

    act(() => size.blur())
    await waitFor(() => expect(preview()).toBeNull())
  })

  it("sets the interface and content sizes, Medium at first", async () => {
    await renderSignedIn()
    const root = document.documentElement.style
    expect(select("Interface size").textContent).toBe("Medium")
    expect(select("Content size").textContent).toBe("Medium")
    fireEvent.pointerDown(select("Interface size"), { button: 0, pointerType: "mouse" })
    expect((await screen.findAllByRole("option")).map((o) => o.textContent)).toEqual(["Small", "Medium", "Large"])
    fireEvent.click(screen.getByRole("option", { name: "Large" }))
    await waitFor(() => expect(saved().interfaceSize).toBe("large"))
    expect(root.getPropertyValue("--interface-scale")).toBe("1.125")

    await choose("Content size", "Small")
    await waitFor(() => expect(saved().contentSize).toBe("small"))
    expect(root.getPropertyValue("--content-scale")).toBe("0.875")
    expect(select("Content size").textContent).toBe("Small")

    await choose("Interface size", "Medium")
    await waitFor(() => expect(root.getPropertyValue("--interface-scale")).toBe(""))
  })

  it("saves a typed size once typing pauses, or on leaving the box, within the range", async () => {
    await renderSignedIn()
    const size = screen.getByLabelText("Code font size") as HTMLInputElement
    act(() => size.focus())
    for (const value of ["1", "15", "16", "17"]) fireEvent.change(size, { target: { value } })
    expect(auth.updateSettings).not.toHaveBeenCalled()
    await waitFor(() => expect(stored()).toEqual({ family: null, size: 17 }))
    // One edit, one request.
    expect(auth.updateSettings).toHaveBeenCalledExactlyOnceWith({ codeFontSize: 17 })

    fireEvent.change(size, { target: { value: "30" } })
    expect(size.getAttribute("aria-invalid")).toBe("true")
    fireEvent.blur(size)
    expect(size.value).toBe("17")
    expect(size.hasAttribute("aria-invalid")).toBe(false)

    // Leaving the box saves at once.
    act(() => size.focus())
    fireEvent.change(size, { target: { value: "10" } })
    fireEvent.blur(size)
    await waitFor(() => expect(auth.updateSettings).toHaveBeenCalledTimes(2))
    expect(stored()?.size).toBe(10)
  })

  it("goes back to the saved size when saving it fails", async () => {
    auth.updateSettings.mockRejectedValueOnce(new ApiError("unavailable", "down"))
    await renderSignedIn()
    const size = screen.getByLabelText("Code font size") as HTMLInputElement
    act(() => size.focus())
    fireEvent.change(size, { target: { value: "20" } })
    fireEvent.blur(size)
    expect((await screen.findByRole("alert")).textContent).toBe("Couldn't save this setting. Try again.")
    expect(size.value).toBe("14")
    expect(document.documentElement.style.getPropertyValue("--code-font-base")).toBe("")
  })

  it("names the chosen font, and says when it isn't installed here", async () => {
    auth = fakeAuth(false, 14, { codeFontFamily: "Nope Mono" })
    await renderSignedIn()
    const trigger = document.querySelector<HTMLButtonElement>("[data-code-font-trigger]")!
    await waitFor(() => expect(trigger.textContent).toContain("Nope Mono"))
    expect(screen.getByText("Not installed here, using the default.")).toBeTruthy()

    openFonts()
    typeFilter("Hack")
    enter()
    await waitFor(() => expect(trigger.textContent).toContain("Hack"))
    expect(screen.queryByText("Not installed here, using the default.")).toBeNull()
  })

  it("takes a typed name without the font API, with a hint", async () => {
    setQuery(undefined)
    await renderSignedIn()
    openFonts()
    expect(screen.getByText(/can't list installed fonts/)).toBeTruthy()
    expect(screen.queryByRole("button", { name: "Show installed fonts" })).toBeNull()

    typeFilter("No Such Font")
    expect(option(/Use “No Such Font”/).textContent).toContain("not found on this device")
    typeFilter("monospace")
    const generic = option(/Use “monospace”/)
    expect(generic.textContent).toContain("not a font name")
    expect(generic.getAttribute("aria-disabled")).toBe("true")

    typeFilter("Hack")
    expect(option(/Use “Hack”/).textContent).toContain("installed")
    enter()
    await waitFor(() => expect(stored()).toEqual({ family: "Hack", size: 14 }))
    expect(checked(option(/Use “Hack”/))).toBe(true)
    expect(highlighted()?.textContent).toContain("Use “Hack”")

    // Without a filter, the choice is its own row.
    typeFilter("")
    expect(checked(option(/Hack/))).toBe(true)
  })

  it("lists installed fonts, monospace first, and filters them", async () => {
    setQuery(vi.fn(fontsResolve))
    await renderSignedIn()
    openFonts()
    await showFonts()
    await waitFor(() => expect(screen.getByRole("group", { name: "Monospace" })).toBeTruthy())
    expect(document.activeElement).toBe(filter())
    const mono = within(screen.getByRole("group", { name: "Monospace" })).getAllByRole("option")
    expect(mono.map((o) => o.textContent)).toEqual(["Fira Code", "Hack"])
    expect(within(screen.getByRole("group", { name: "Other fonts" })).getByRole("option").textContent).toBe(
      "Inter",
    )

    // A prefix of a listed family offers that family, not the typed name.
    typeFilter("fi")
    expect(screen.queryByRole("option", { name: /Use “/ })).toBeNull()
    expect(highlighted()?.textContent).toBe("Fira Code")
    enter()
    await waitFor(() => expect(stored()).toEqual({ family: "Fira Code", size: 14 }))
    expect(checked(option("Fira Code"))).toBe(true)
  })

  it("moves the highlight to the default on reset", async () => {
    setQuery(vi.fn(fontsResolve))
    await renderSignedIn()
    openFonts()
    await showFonts()
    await waitFor(() => expect(option("Hack")).toBeTruthy())
    fireEvent.click(option("Hack"))
    await waitFor(() => expect(stored()?.family).toBe("Hack"))
    fireEvent.click(screen.getByRole("button", { name: "Reset code font" }))
    await waitFor(() => expect(stored()?.family).toBeNull())
    await waitFor(() => expect(checked(option("Default"))).toBe(true))
    expect(highlighted()?.textContent).toBe("Default")
  })

  it("leaves focus on the button after a click, so no ring appears in the filter", async () => {
    const query = vi.fn<Query>(() => Promise.resolve([]))
    setQuery(query)
    await renderSignedIn()
    openFonts()
    const button = await showFonts("pointer")
    await waitFor(() => expect(screen.getByText(/was not allowed/)).toBeTruthy())
    // Still the same, mounted button, now offering to try again.
    expect(screen.getByRole("button", { name: "Try again" })).toBe(button)
    expect(document.activeElement).toBe(button)

    query.mockImplementation(fontsResolve)
    await showFonts("pointer")
    await waitFor(() => expect(option("Hack")).toBeTruthy())
    expect(document.activeElement).not.toBe(filter())
  })

  it("doesn't let Enter on a generic family name fall through to Default", async () => {
    auth = fakeAuth(false, 14, { codeFontFamily: "Hack" })
    await renderSignedIn()
    openFonts()
    typeFilter("monospace")
    expect(option(/Use “monospace”/).getAttribute("aria-disabled")).toBe("true")
    enter()
    await act(async () => {})
    expect(auth.updateSettings).not.toHaveBeenCalled()
  })

  it("offers to try again when access is denied, with focus in the filter", async () => {
    const query = vi.fn<Query>(() => Promise.reject(new DOMException("no", "NotAllowedError")))
    setQuery(query)
    await renderSignedIn()
    openFonts()
    await showFonts()
    await waitFor(() => expect(screen.getByText(/was not allowed/)).toBeTruthy())
    expect(document.activeElement).toBe(filter())

    // A dismissed prompt: no fonts at all.
    query.mockImplementation(() => Promise.resolve([]))
    await showFonts()
    await waitFor(() => expect(query).toHaveBeenCalledTimes(2))
    expect(screen.getByRole("button", { name: "Try again" })).toBeTruthy()

    query.mockImplementation(fontsResolve)
    await showFonts()
    await waitFor(() => expect(option("Hack")).toBeTruthy())
    expect(screen.queryByText(/was not allowed/)).toBeNull()
    expect(document.activeElement).toBe(filter())
  })

  it("shows a saved font that isn't listed as the current one", async () => {
    auth = fakeAuth(false, 14, { codeFontFamily: `Bob's "Mono"`, codeFontSize: 18 })
    await renderSignedIn()
    openFonts()
    const row = option(/Bob's "Mono"/)
    expect(checked(row)).toBe(true)
    expect(row.textContent).toContain("Current")
    expect((screen.getByLabelText("Code font size") as HTMLInputElement).value).toBe("18")
  })

  it("is translated", async () => {
    await i18n.changeLanguage("zh-CN")
    renderPage()
    await waitFor(() => expect(screen.getByRole("switch", { name: "开发者模式" })).toBeDefined())
    for (const label of ["账户", "外观", "代码字体", "代码字号", "界面字号", "内容字号", "默认", "会话"]) {
      expect(screen.getAllByText(label).length).toBeGreaterThan(0)
    }
    await waitFor(() => expect(screen.getByRole("combobox", { name: "自动归档" }).textContent).toBe("14 天"))
  })
})

describe("terminal font", () => {
  const openTerminalFonts = () => {
    const trigger = document.querySelector<HTMLButtonElement>("[data-terminal-font-trigger]")!
    fireEvent.click(trigger)
    return trigger
  }
  const terminalSize = () => screen.getByLabelText("Terminal font size") as HTMLInputElement

  it("comes after the code font's two rows, following the code font while unset", async () => {
    auth = fakeAuth(false, 14, { codeFontSize: 16 })
    await renderSignedIn()
    const rows = [...document.querySelectorAll("[data-code-font-trigger], #settings-code-font-size, [data-terminal-font-trigger], #settings-terminal-font-size")]
    expect(rows.map((el) => el.id || (el.hasAttribute("data-code-font-trigger") ? "code" : "terminal"))).toEqual([
      "code",
      "settings-code-font-size",
      "terminal",
      "settings-terminal-font-size",
    ])
    const trigger = openTerminalFonts()
    expect(trigger.textContent).toContain("Same as the code font")
    expect(checked(option("Same as the code font"))).toBe(true)
    expect(terminalSize().value).toBe("")
    expect(terminalSize().placeholder).toBe("16")
    const hint = document.getElementById(terminalSize().getAttribute("aria-describedby")!)
    expect(hint?.textContent).toBe("From 10 to 24 px. Empty uses the code font size.")
  })

  it("saves a chosen family, and following the code font again", async () => {
    await renderSignedIn()
    openTerminalFonts()
    const list = screen.getByRole("combobox", { name: "Terminal font" })
    fireEvent.change(list, { target: { value: "Iosevka" } })
    fireEvent.click(option(/^Use “Iosevka”/))
    await waitFor(() => expect(saved().terminalFontFamily).toBe("Iosevka"))
    expect(saved().codeFontFamily).toBeNull()
    fireEvent.change(list, { target: { value: "" } })
    fireEvent.click(option("Same as the code font"))
    await waitFor(() => expect(saved().terminalFontFamily).toBeNull())
    expect(auth.updateSettings.mock.calls.map(([change]) => change)).toEqual([{ terminalFontFamily: "Iosevka" }, { terminalFontFamily: null }])
  })

  it("saves a typed size, and an empty box as following the code font size", async () => {
    await renderSignedIn()
    const size = terminalSize()
    act(() => size.focus())
    fireEvent.change(size, { target: { value: "12" } })
    fireEvent.blur(size)
    await waitFor(() => expect(saved().terminalFontSize).toBe(12))
    expect(saved().codeFontSize).toBe(14)
    act(() => size.focus())
    fireEvent.change(size, { target: { value: "40" } })
    expect(size.getAttribute("aria-invalid")).toBe("true")
    fireEvent.change(size, { target: { value: "" } })
    expect(size.hasAttribute("aria-invalid")).toBe(false)
    fireEvent.blur(size)
    await waitFor(() => expect(saved().terminalFontSize).toBe(0))
    expect(size.value).toBe("")
  })
})

describe("developer mode", () => {
  it("shows the user's setting and turns it on, following the user the server returns", async () => {
    let answer!: (user: User) => void
    auth.updateSettings.mockImplementationOnce(() => new Promise<User>((resolve) => (answer = resolve)))
    renderPage()
    await waitFor(() => expect(auth.whoAmI).toHaveResolved())
    expect(isOn(developerMode())).toBe(false)
    expect(developerMode().getAttribute("aria-describedby")).toBe("settings-developer-mode-description")
    expect(screen.getByText(/Shows each API request's model and cache use/).id).toBe("settings-developer-mode-description")

    fireEvent.click(developerMode())
    await waitFor(() => expect(auth.updateSettings).toHaveBeenCalledWith({ developerMode: true }))
    // While the server answers: the requested state, busy; further presses wait.
    await waitFor(() => expect(developerMode().getAttribute("aria-busy")).toBe("true"))
    expect(isOn(developerMode())).toBe(true)
    fireEvent.click(developerMode())
    await act(async () => {})
    expect(auth.updateSettings).toHaveBeenCalledTimes(1)
    expect(isOn(developerMode())).toBe(true)

    // The server's answer decides, whatever was asked.
    await act(async () =>
      answer({ userId: "u1", email: "eric@example.com", role: "super", developerMode: false, autoArchiveDays: 14, displayName: "Eric", ...DEFAULT_APPEARANCE }),
    )
    await waitFor(() => expect(developerMode().getAttribute("aria-busy")).toBeNull())
    expect(isOn(developerMode())).toBe(false)

    fireEvent.click(developerMode())
    await waitFor(() => expect(isOn(developerMode())).toBe(true))
    await waitFor(() => expect(developerMode().getAttribute("aria-busy")).toBeNull())
    expect(auth.updateSettings).toHaveBeenLastCalledWith({ developerMode: true })
    expect(screen.queryByRole("alert")).toBeNull()
  })

  it("turns it off for a user who has it on", async () => {
    auth = fakeAuth(true)
    renderPage()
    await waitFor(() => expect(isOn(developerMode())).toBe(true))
    fireEvent.click(developerMode())
    await waitFor(() => expect(auth.updateSettings).toHaveBeenCalledWith({ developerMode: false }))
    await waitFor(() => expect(developerMode().getAttribute("aria-busy")).toBeNull())
    expect(isOn(developerMode())).toBe(false)
  })

  it("says so when the change fails, shows the setting as it was, and clears the error on the next try", async () => {
    auth.updateSettings.mockRejectedValueOnce(new ApiError("unavailable", "down"))
    renderPage()
    await waitFor(() => expect(auth.whoAmI).toHaveResolved())
    fireEvent.click(developerMode())
    const alert = await screen.findByRole("alert")
    expect(alert.textContent).toBe("Couldn't change developer mode. Try again.")
    expect(isOn(developerMode())).toBe(false)
    expect(developerMode().getAttribute("aria-busy")).toBeNull()

    fireEvent.click(developerMode())
    await waitFor(() => expect(isOn(developerMode())).toBe(true))
    await waitFor(() => expect(screen.queryByRole("alert")).toBeNull())
  })
})

describe("auto-archive", () => {
  const archiveSelect = () => screen.getByRole("combobox", { name: "Auto-archive" })
  const chooseDays = async (name: string) => {
    fireEvent.pointerDown(archiveSelect(), { button: 0, pointerType: "mouse" })
    fireEvent.click(await screen.findByRole("option", { name }))
  }

  it("comes after the appearance settings, with the user's setting and what it does", async () => {
    renderPage()
    await waitFor(() => expect(archiveSelect().textContent).toBe("14 days"))
    const headings = screen.getAllByRole("heading", { level: 2 }).map((h) => h.textContent)
    expect(headings).toEqual(["Account", "Appearance", "Sessions"])
    const described = document.getElementById(archiveSelect().getAttribute("aria-describedby")!)
    expect(described?.textContent).toBe(
      "Sessions with no activity for this long move to Archived. Sessions that are running, need you, are unread or are open stay.",
    )
    fireEvent.pointerDown(archiveSelect(), { button: 0, pointerType: "mouse" })
    const options = await screen.findAllByRole("option")
    expect(options.map((o) => o.textContent)).toEqual(["Off", "7 days", "14 days", "30 days", "90 days"])
  })

  it("saves a choice at once, showing it meanwhile, then the user the server returns", async () => {
    let answer!: (user: User) => void
    auth.updateSettings.mockImplementationOnce(() => new Promise<User>((resolve) => (answer = resolve)))
    renderPage()
    await waitFor(() => expect(archiveSelect().textContent).toBe("14 days"))
    await chooseDays("Off")
    await waitFor(() => expect(auth.updateSettings).toHaveBeenCalledWith({ autoArchiveDays: 0 }))
    expect(archiveSelect().textContent).toBe("Off")
    expect(archiveSelect().getAttribute("aria-busy")).toBe("true")
    await act(async () =>
      answer({ userId: "u1", email: "eric@example.com", role: "super", developerMode: false, autoArchiveDays: 0, displayName: "Eric", ...DEFAULT_APPEARANCE }),
    )
    await waitFor(() => expect(archiveSelect().getAttribute("aria-busy")).toBeNull())
    expect(archiveSelect().textContent).toBe("Off")

    await chooseDays("90 days")
    await waitFor(() => expect(auth.updateSettings).toHaveBeenLastCalledWith({ autoArchiveDays: 90 }))
    await waitFor(() => expect(archiveSelect().getAttribute("aria-busy")).toBeNull())
    expect(archiveSelect().textContent).toBe("90 days")
    // Developer mode is left alone.
    expect(isOn(developerMode())).toBe(false)
    expect(screen.queryByRole("alert")).toBeNull()
  })

  it("says so when saving fails, goes back to the setting as it was, and clears the error on the next try", async () => {
    auth = fakeAuth(false, 30)
    auth.updateSettings.mockRejectedValueOnce(new ApiError("unavailable", "down"))
    renderPage()
    await waitFor(() => expect(archiveSelect().textContent).toBe("30 days"))
    await chooseDays("7 days")
    const alert = await screen.findByRole("alert")
    expect(alert.textContent).toBe("Couldn't change auto-archive. Try again.")
    expect(archiveSelect().textContent).toBe("30 days")

    await chooseDays("7 days")
    await waitFor(() => expect(archiveSelect().textContent).toBe("7 days"))
    await waitFor(() => expect(screen.queryByRole("alert")).toBeNull())
  })
})

describe("the display name", () => {
  const field = () => screen.getByRole<HTMLInputElement>("textbox", { name: "Name" })
  const shown = () => document.querySelector("[data-display-name]")?.textContent
  const edit = () => fireEvent.click(screen.getByRole("button", { name: "Edit name" }))
  const saveName = () => screen.getByRole("button", { name: "Save" })

  it("shows the name with a pencil that opens a dialog to change it", async () => {
    renderPage()
    await waitFor(() => expect(shown()).toBe("Eric"))
    expect(screen.queryByRole("textbox", { name: "Name" })).toBeNull()
    edit()
    expect(screen.getByRole("dialog", { name: "Edit name" }).contains(field())).toBe(true)
    expect(field().value).toBe("Eric")
    expect(document.activeElement).toBe(field())
  })

  it("saves the trimmed name with Save, then shows what the server returned", async () => {
    renderPage()
    await waitFor(() => expect(shown()).toBe("Eric"))
    edit()
    fireEvent.change(field(), { target: { value: "  Eric Wang " } })
    fireEvent.click(saveName())
    await waitFor(() => expect(auth.updateSettings).toHaveBeenCalledWith({ displayName: "Eric Wang" }))
    await waitFor(() => expect(shown()).toBe("Eric Wang"))
    expect(screen.queryByRole("textbox", { name: "Name" })).toBeNull()
  })

  it("leaves the name as it was with Esc or Cancel", async () => {
    renderPage()
    await waitFor(() => expect(shown()).toBe("Eric"))
    edit()
    fireEvent.change(field(), { target: { value: "Someone" } })
    fireEvent.keyDown(field(), { key: "Escape" })
    expect(shown()).toBe("Eric")
    edit()
    fireEvent.change(field(), { target: { value: "Someone" } })
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }))
    expect(shown()).toBe("Eric")
    expect(auth.updateSettings).not.toHaveBeenCalled()
  })

  it("refuses an empty name before asking the server", async () => {
    renderPage()
    await waitFor(() => expect(shown()).toBe("Eric"))
    edit()
    fireEvent.change(field(), { target: { value: "   " } })
    fireEvent.click(saveName())
    expect(screen.getByRole("alert").textContent).toBe("Enter your name.")
    expect(auth.updateSettings).not.toHaveBeenCalled()
  })
})
