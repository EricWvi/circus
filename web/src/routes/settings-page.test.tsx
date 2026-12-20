// @vitest-environment happy-dom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { QueryClientProvider } from "@tanstack/react-query"

import { ClientContext } from "@/api/context"
import { ApiError } from "@/api/errors"
import { createQueryClient } from "@/api/query-client"
import type { CircusClient, SettingsChange, User } from "@/api/types"
import { ThemeProvider } from "@/components/theme/theme-provider"
import { SidebarProvider } from "@/components/ui/sidebar"
import { i18n } from "@/i18n/i18n"
import { CODE_FONT_STORAGE_KEY, resetCodeFont, setCodeFont, startCodeFont } from "@/settings/code-font"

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
  stop = startCodeFont()
})

afterEach(async () => {
  cleanup()
  // A popover's focus scope gives focus back a tick after it unmounts: let
  // that happen here, not in the next test.
  await new Promise((resolve) => setTimeout(resolve, 0))
  resetCodeFont()
  stop()
  setQuery(undefined)
  vi.restoreAllMocks()
  await i18n.changeLanguage("en")
})

/**
 * The server's side of the signed-in user: WhoAmI, and UpdateSettings,
 * which `updateSettings` answers (by default: the user, changed).
 */
function fakeAuth(developerMode = false, autoArchiveDays = 14) {
  let user: User = { userId: "u1", email: "eric@example.com", role: "super", developerMode, autoArchiveDays, displayName: "Eric" }
  const auth = {
    whoAmI: vi.fn(async () => ({ kind: "signed_in" as const, user })),
    updateSettings: vi.fn(async (change: SettingsChange): Promise<User> => {
      user = { ...user, ...change }
      return user
    }),
  }
  return auth
}

let auth = fakeAuth()

const renderPage = () => {
  const client = { auth } as unknown as CircusClient
  return render(
    <ClientContext.Provider value={client}>
      <QueryClientProvider client={createQueryClient()}>
        <ThemeProvider>
          <SidebarProvider>
            <SettingsPage />
          </SidebarProvider>
        </ThemeProvider>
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
const stored = () => JSON.parse(localStorage.getItem(CODE_FONT_STORAGE_KEY) ?? "null")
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
  it("shows the appearance settings with the defaults", () => {
    renderPage()
    expect(screen.getByRole("heading", { level: 1, name: "Settings" })).toBeTruthy()
    expect(screen.getByRole("heading", { level: 2, name: "Appearance" })).toBeTruthy()
    // The chosen font is on the button that opens the list.
    const trigger = openFonts()
    expect(trigger.textContent).toContain("Default (platform)")
    expect(checked(option("Default (platform)"))).toBe(true)
    const size = screen.getByLabelText("Code font size") as HTMLInputElement
    expect(size.value).toBe("14")
    const hint = document.getElementById(size.getAttribute("aria-describedby")!)
    expect(hint?.textContent).toBe("For code in sessions, from 10 to 24 px. Saved in this browser only.")
  })

  it("keeps a typed size within the range", () => {
    renderPage()
    const size = screen.getByLabelText("Code font size") as HTMLInputElement
    fireEvent.change(size, { target: { value: "15" } })
    expect(stored()).toEqual({ family: null, size: 15 })

    fireEvent.change(size, { target: { value: "30" } })
    expect(size.getAttribute("aria-invalid")).toBe("true")
    expect(stored().size).toBe(15)
    fireEvent.blur(size)
    expect(size.value).toBe("15")
    expect(size.hasAttribute("aria-invalid")).toBe(false)

    fireEvent.change(size, { target: { value: "10" } })
    expect(stored().size).toBe(10)
  })

  it("takes a typed name without the font API, with a hint", () => {
    setQuery(undefined)
    renderPage()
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
    expect(stored()).toEqual({ family: "Hack", size: 14 })
    expect(checked(option(/Use “Hack”/))).toBe(true)
    expect(highlighted()?.textContent).toContain("Use “Hack”")

    // Without a filter, the choice is its own row.
    typeFilter("")
    expect(checked(option(/Hack/))).toBe(true)
  })

  it("lists installed fonts, monospace first, and filters them", async () => {
    setQuery(vi.fn(fontsResolve))
    renderPage()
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
    expect(stored()).toEqual({ family: "Fira Code", size: 14 })
    expect(checked(option("Fira Code"))).toBe(true)
  })

  it("moves the highlight to the default on reset", async () => {
    setQuery(vi.fn(fontsResolve))
    renderPage()
    openFonts()
    await showFonts()
    await waitFor(() => expect(option("Hack")).toBeTruthy())
    fireEvent.click(option("Hack"))
    expect(stored()?.family).toBe("Hack")
    fireEvent.click(screen.getByRole("button", { name: "Reset code font" }))
    expect(stored()).toBeNull()
    expect(checked(option("Default (platform)"))).toBe(true)
    expect(highlighted()?.textContent).toBe("Default (platform)")
  })

  it("leaves focus on the button after a click, so no ring appears in the filter", async () => {
    const query = vi.fn<Query>(() => Promise.resolve([]))
    setQuery(query)
    renderPage()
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

  it("doesn't let Enter on a generic family name fall through to Default", () => {
    setCodeFont({ family: "Hack", size: 14 })
    renderPage()
    openFonts()
    typeFilter("monospace")
    expect(option(/Use “monospace”/).getAttribute("aria-disabled")).toBe("true")
    enter()
    expect(stored()).toEqual({ family: "Hack", size: 14 })
  })

  it("offers to try again when access is denied, with focus in the filter", async () => {
    const query = vi.fn<Query>(() => Promise.reject(new DOMException("no", "NotAllowedError")))
    setQuery(query)
    renderPage()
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

  it("shows a stored font that isn't listed as the current one", () => {
    setCodeFont({ family: `Bob's "Mono"`, size: 18 })
    renderPage()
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
    for (const label of ["账户", "外观", "代码字体", "代码字号", "默认（随平台）", "会话"]) {
      expect(screen.getAllByText(label).length).toBeGreaterThan(0)
    }
    await waitFor(() => expect(screen.getByRole("combobox", { name: "自动归档" }).textContent).toBe("14 天"))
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
      answer({ userId: "u1", email: "eric@example.com", role: "super", developerMode: false, autoArchiveDays: 14, displayName: "Eric" }),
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
  const select = () => screen.getByRole("combobox", { name: "Auto-archive" })
  const choose = async (name: string) => {
    fireEvent.pointerDown(select(), { button: 0, pointerType: "mouse" })
    fireEvent.click(await screen.findByRole("option", { name }))
  }

  it("comes after the appearance settings, with the user's setting and what it does", async () => {
    renderPage()
    await waitFor(() => expect(select().textContent).toBe("14 days"))
    const headings = screen.getAllByRole("heading", { level: 2 }).map((h) => h.textContent)
    expect(headings).toEqual(["Account", "Appearance", "Sessions"])
    const described = document.getElementById(select().getAttribute("aria-describedby")!)
    expect(described?.textContent).toBe(
      "Sessions with no activity for this long move to Archived. Sessions that are running, need you, are unread or are open stay.",
    )
    fireEvent.pointerDown(select(), { button: 0, pointerType: "mouse" })
    const options = await screen.findAllByRole("option")
    expect(options.map((o) => o.textContent)).toEqual(["Off", "7 days", "14 days", "30 days", "90 days"])
  })

  it("saves a choice at once, showing it meanwhile, then the user the server returns", async () => {
    let answer!: (user: User) => void
    auth.updateSettings.mockImplementationOnce(() => new Promise<User>((resolve) => (answer = resolve)))
    renderPage()
    await waitFor(() => expect(select().textContent).toBe("14 days"))
    await choose("Off")
    await waitFor(() => expect(auth.updateSettings).toHaveBeenCalledWith({ autoArchiveDays: 0 }))
    expect(select().textContent).toBe("Off")
    expect(select().getAttribute("aria-busy")).toBe("true")
    await act(async () =>
      answer({ userId: "u1", email: "eric@example.com", role: "super", developerMode: false, autoArchiveDays: 0, displayName: "Eric" }),
    )
    await waitFor(() => expect(select().getAttribute("aria-busy")).toBeNull())
    expect(select().textContent).toBe("Off")

    await choose("90 days")
    await waitFor(() => expect(auth.updateSettings).toHaveBeenLastCalledWith({ autoArchiveDays: 90 }))
    await waitFor(() => expect(select().getAttribute("aria-busy")).toBeNull())
    expect(select().textContent).toBe("90 days")
    // Developer mode is left alone.
    expect(isOn(developerMode())).toBe(false)
    expect(screen.queryByRole("alert")).toBeNull()
  })

  it("says so when saving fails, goes back to the setting as it was, and clears the error on the next try", async () => {
    auth = fakeAuth(false, 30)
    auth.updateSettings.mockRejectedValueOnce(new ApiError("unavailable", "down"))
    renderPage()
    await waitFor(() => expect(select().textContent).toBe("30 days"))
    await choose("7 days")
    const alert = await screen.findByRole("alert")
    expect(alert.textContent).toBe("Couldn't change auto-archive. Try again.")
    expect(select().textContent).toBe("30 days")

    await choose("7 days")
    await waitFor(() => expect(select().textContent).toBe("7 days"))
    await waitFor(() => expect(screen.queryByRole("alert")).toBeNull())
  })
})

describe("the display name", () => {
  const field = () => screen.getByRole<HTMLInputElement>("textbox", { name: "Name" })
  const shown = () => document.querySelector("[data-display-name]")?.textContent
  const edit = () => fireEvent.click(screen.getByRole("button", { name: "Edit name" }))
  const saveName = () => screen.getByRole("button", { name: "Save" })

  it("shows the name with a pencil that turns it into a field", async () => {
    renderPage()
    await waitFor(() => expect(shown()).toBe("Eric"))
    expect(screen.queryByRole("textbox", { name: "Name" })).toBeNull()
    edit()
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
