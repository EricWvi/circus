// @vitest-environment happy-dom
import { QueryClientProvider } from "@tanstack/react-query"
import { act, cleanup, render, waitFor } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { ClientContext } from "@/api/context"
import { ApiError } from "@/api/errors"
import { createQueryClient } from "@/api/query-client"
import type { AuthState, CircusClient, SettingsChange, User } from "@/api/types"
import { fakeTarget } from "@/test/appearance"

import { DEFAULT_APPEARANCE, type Appearance } from "./appearance"
import {
  APPEARANCE_CACHE_KEY,
  AppearanceEffect,
  setAppearanceOverride,
  startAppearance,
  useAppearance,
  type AppearanceControl,
} from "./appearance-store"

const signedIn = (appearance: Partial<Appearance> = {}): User => ({
  userId: "u1",
  email: "eric@example.com",
  role: "super",
  developerMode: false,
  autoArchiveDays: 14,
  displayName: "Eric",
  ...DEFAULT_APPEARANCE,
  ...appearance,
})

/** The server's side: WhoAmI, and UpdateSettings (by default: the user, changed). */
function fakeAuth(state: AuthState) {
  return {
    whoAmI: vi.fn(async () => state),
    updateSettings: vi.fn(async (change: SettingsChange): Promise<User> => {
      if (state.kind !== "signed_in") throw new ApiError("unauthenticated", "signed out")
      state = { kind: "signed_in", user: { ...state.user, ...change } }
      return state.user
    }),
  }
}

let page = fakeTarget()
let startLanguage = vi.fn((_initial: string) => () => {})
let stop = () => {}
beforeEach(() => {
  page = fakeTarget()
  startLanguage = vi.fn((_initial: string) => () => {})
  stop = startAppearance({ target: page.target, startLanguage })
})
afterEach(() => {
  cleanup()
  setAppearanceOverride({})
  stop()
  localStorage.clear()
})

/** Renders the effect and a control, as the app does; returns the control as last rendered. */
function renderStore(auth: ReturnType<typeof fakeAuth>) {
  const client = { auth } as unknown as CircusClient
  const control: { current: AppearanceControl | null } = { current: null }
  function Probe() {
    control.current = useAppearance()
    return null
  }
  const view = render(
    <ClientContext.Provider value={client}>
      <QueryClientProvider client={createQueryClient()}>
        <AppearanceEffect />
        <Probe />
      </QueryClientProvider>
    </ClientContext.Provider>,
  )
  return { control: () => control.current!, view }
}

describe("before the user is known", () => {
  it("starts in the system's language and theme, Medium sizes and the default code font", () => {
    expect(startLanguage).toHaveBeenCalledExactlyOnceWith("system")
    expect(page.isDark()).toBe(false)
    page.setSystemDark(true)
    expect(page.isDark()).toBe(true)
    for (const name of ["--interface-scale", "--content-scale", "--code-font-base"]) expect(page.props.has(name)).toBe(false)
  })

  it("stays on the defaults while signed out", async () => {
    const auth = fakeAuth({ kind: "signed_out", methods: { password: true } })
    const { control } = renderStore(auth)
    await waitFor(() => expect(auth.whoAmI).toHaveResolved())
    expect(control().appearance).toEqual(DEFAULT_APPEARANCE)
    expect(page.target.setLanguage).not.toHaveBeenCalled()
  })
})

describe("the signed-in user's appearance", () => {
  it("applies it once it arrives, the server's over the browser's copy", async () => {
    localStorage.setItem(APPEARANCE_CACHE_KEY, JSON.stringify({ ...DEFAULT_APPEARANCE, theme: "light", contentSize: "small" }))
    const auth = fakeAuth({ kind: "signed_in", user: signedIn({ theme: "dark", language: "zh-CN", interfaceSize: "large", codeFontSize: 16 }) })
    renderStore(auth)
    await waitFor(() => expect(page.isDark()).toBe(true))
    expect(page.target.setLanguage).toHaveBeenCalledWith("zh-CN")
    expect(page.props.get("--interface-scale")).toBe("1.125")
    expect(page.props.has("--content-scale")).toBe(false)
    expect(page.props.get("--code-font-base")).toBe("1rem")
  })

  it("shows a change while it is saved, then what the server returned", async () => {
    const auth = fakeAuth({ kind: "signed_in", user: signedIn() })
    let answer!: (user: User) => void
    auth.updateSettings.mockImplementationOnce(() => new Promise<User>((resolve) => (answer = resolve)))
    const { control } = renderStore(auth)
    await waitFor(() => expect(auth.whoAmI).toHaveResolved())

    act(() => control().update({ contentSize: "large" }))
    await waitFor(() => expect(control().saving).toBe(true))
    expect(auth.updateSettings).toHaveBeenCalledExactlyOnceWith({ contentSize: "large" })
    expect(control().appearance.contentSize).toBe("large")
    expect(page.props.get("--content-scale")).toBe("1.125")

    // The server decides.
    await act(async () => answer(signedIn({ contentSize: "small" })))
    await waitFor(() => expect(control().saving).toBe(false))
    expect(control().appearance.contentSize).toBe("small")
    expect(page.props.get("--content-scale")).toBe("0.875")
  })

  it("goes back to the saved appearance when a change fails", async () => {
    const auth = fakeAuth({ kind: "signed_in", user: signedIn({ theme: "light" }) })
    auth.updateSettings.mockRejectedValueOnce(new ApiError("unavailable", "down"))
    const { control } = renderStore(auth)
    await waitFor(() => expect(control().appearance.theme).toBe("light"))
    act(() => control().update({ theme: "dark" }))
    await waitFor(() => expect(control().failed).toBe(true))
    expect(control().appearance.theme).toBe("light")
    expect(page.isDark()).toBe(false)

    act(() => control().update({ theme: "dark" }))
    await waitFor(() => expect(control().appearance.theme).toBe("dark"))
    await waitFor(() => expect(control().failed).toBe(false))
  })

  it("sends a debounced change once, showing it meanwhile", async () => {
    const auth = fakeAuth({ kind: "signed_in", user: signedIn() })
    const { control } = renderStore(auth)
    await waitFor(() => expect(auth.whoAmI).toHaveResolved())
    // Real timers: react-query batches its notifications on them.
    const started = Date.now()
    for (const size of [15, 16, 18]) act(() => control().update({ codeFontSize: size }, { debounceMs: 200 }))
    expect(control().appearance.codeFontSize).toBe(18)
    expect(page.props.get("--code-font-base")).toBe("1.125rem")
    await waitFor(() => expect(auth.updateSettings).toHaveBeenCalled())
    expect(Date.now() - started).toBeGreaterThanOrEqual(200)
    expect(auth.updateSettings).toHaveBeenCalledExactlyOnceWith({ codeFontSize: 18 })
    await waitFor(() => expect(control().saving).toBe(false))
    expect(control().appearance.codeFontSize).toBe(18)

    // Sent at once on flush.
    act(() => control().update({ codeFontSize: 20 }, { debounceMs: 400 }))
    act(() => control().flush())
    await waitFor(() => expect(auth.updateSettings).toHaveBeenLastCalledWith({ codeFontSize: 20 }))
    expect(auth.updateSettings).toHaveBeenCalledTimes(2)
  })

  it("sends a debounced change right away when its control goes away", async () => {
    const auth = fakeAuth({ kind: "signed_in", user: signedIn() })
    const { control, view } = renderStore(auth)
    await waitFor(() => expect(auth.whoAmI).toHaveResolved())
    // The debounce's timer never fires from here on: only the unmount sends.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
    try {
      act(() => control().update({ codeFontSize: 12 }, { debounceMs: 400 }))
      view.unmount()
      for (let i = 0; i < 10; i++) await Promise.resolve()
      expect(auth.updateSettings).toHaveBeenCalledExactlyOnceWith({ codeFontSize: 12 })
    } finally {
      vi.useRealTimers()
    }
  })

  it("sends quick changes one after another, so the last one made is the one kept", async () => {
    const auth = fakeAuth({ kind: "signed_in", user: signedIn() })
    let answer!: (user: User) => void
    auth.updateSettings.mockImplementationOnce(() => new Promise<User>((resolve) => (answer = resolve)))
    const { control } = renderStore(auth)
    await waitFor(() => expect(auth.whoAmI).toHaveResolved())
    act(() => control().update({ theme: "dark" }))
    act(() => control().update({ theme: "light" }))
    await waitFor(() => expect(auth.updateSettings).toHaveBeenCalledTimes(1))
    // The second waits for the first's answer; meanwhile the last choice shows.
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(auth.updateSettings).toHaveBeenCalledTimes(1)
    expect(control().appearance.theme).toBe("light")
    await act(async () => answer(signedIn({ theme: "dark" })))
    await waitFor(() => expect(auth.updateSettings).toHaveBeenCalledTimes(2))
    expect(auth.updateSettings.mock.calls.map(([change]) => change)).toEqual([{ theme: "dark" }, { theme: "light" }])
    await waitFor(() => expect(control().saving).toBe(false))
    expect(control().appearance.theme).toBe("light")
    expect(page.isDark()).toBe(false)
  })

  it("lets this tab's override win over the user's", async () => {
    const auth = fakeAuth({ kind: "signed_in", user: signedIn({ theme: "light", language: "en" }) })
    const { control } = renderStore(auth)
    await waitFor(() => expect(control().appearance.language).toBe("en"))
    act(() => setAppearanceOverride({ theme: "dark", language: "zh-CN" }))
    expect(control().appearance).toMatchObject({ theme: "dark", language: "zh-CN" })
    expect(page.isDark()).toBe(true)
    act(() => setAppearanceOverride({}))
    expect(control().appearance).toMatchObject({ theme: "light", language: "en" })
    expect(auth.updateSettings).not.toHaveBeenCalled()
  })
})

describe("the browser's copy of the last user's appearance", () => {
  const copy = () => JSON.parse(localStorage.getItem(APPEARANCE_CACHE_KEY) ?? "null")

  /** Starts the page again, as a reload does, with what the browser holds now. */
  function reload() {
    stop()
    page = fakeTarget()
    startLanguage = vi.fn((_initial: string) => () => {})
    stop = startAppearance({ target: page.target, startLanguage })
  }

  it("paints a reload in it before the user is read", () => {
    localStorage.setItem(APPEARANCE_CACHE_KEY, JSON.stringify({ ...DEFAULT_APPEARANCE, theme: "dark", language: "zh-CN", interfaceSize: "large" }))
    reload()
    expect(startLanguage).toHaveBeenCalledExactlyOnceWith("zh-CN")
    expect(page.isDark()).toBe(true)
    expect(page.props.get("--interface-scale")).toBe("1.125")
  })

  it("keeps showing it while WhoAmI is on its way", async () => {
    localStorage.setItem(APPEARANCE_CACHE_KEY, JSON.stringify({ ...DEFAULT_APPEARANCE, theme: "dark" }))
    reload()
    let answer: (state: AuthState) => void = () => {}
    const auth = fakeAuth({ kind: "signed_out", methods: { password: true } })
    auth.whoAmI.mockImplementation(() => new Promise<AuthState>((resolve) => (answer = resolve)))
    const { control } = renderStore(auth)
    expect(control().appearance.theme).toBe("dark")
    expect(page.isDark()).toBe(true)
    await act(async () => answer({ kind: "signed_in", user: signedIn({ theme: "light" }) }))
    await waitFor(() => expect(page.isDark()).toBe(false))
  })

  it("follows the user's saved appearance", async () => {
    const auth = fakeAuth({ kind: "signed_in", user: signedIn({ theme: "dark", contentSize: "small" }) })
    const { control } = renderStore(auth)
    await waitFor(() => expect(copy()).toEqual({ ...DEFAULT_APPEARANCE, theme: "dark", contentSize: "small" }))
    await act(async () => control().update({ theme: "light" }))
    await waitFor(() => expect(copy()?.theme).toBe("light"))
  })

  it("is dropped once signed out, and an unreadable one is ignored", async () => {
    localStorage.setItem(APPEARANCE_CACHE_KEY, "{not json")
    reload()
    expect(page.isDark()).toBe(false)
    expect(startLanguage).toHaveBeenCalledExactlyOnceWith("system")

    localStorage.setItem(APPEARANCE_CACHE_KEY, JSON.stringify({ ...DEFAULT_APPEARANCE, theme: "dark" }))
    const auth = fakeAuth({ kind: "signed_out", methods: { password: true } })
    renderStore(auth)
    await waitFor(() => expect(localStorage.getItem(APPEARANCE_CACHE_KEY)).toBeNull())
  })
})
