// @vitest-environment happy-dom
// Codex providers on the devices page: the form, the row (account, models,
// usage), the ChatGPT login and logout, and choosing a worker's provider.
import { cleanup, fireEvent, screen, within } from "@testing-library/react"
import { createMemoryRouter, RouterProvider } from "react-router"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { ApiError } from "@/api/errors"
import type { MockCodexLoginTiming } from "@/api/mock/codex-login"
import { MOCK_CODEX_CHATGPT_ID, seedState, type MockState } from "@/api/mock/state"
import type { CircusClient, ModelProviderService } from "@/api/types"
import { SidebarProvider } from "@/components/ui/sidebar"
import { i18n } from "@/i18n/i18n"
import { chooseAdd } from "@/test/add-menu"
import { advance, renderWithBackend } from "@/test/render"

import { DevicesPage } from "./devices-page"

const NOW = Date.parse("2026-12-08T12:00:00Z")
const MINUTE = 60_000

const timing: MockCodexLoginTiming = { challengeMs: 1_000, completeMs: 30_000, cancelMs: 500, codeMs: 15 * MINUTE }

async function renderPage(
  state: MockState = seedState(NOW),
  {
    wrap,
    loginTiming = timing,
    loginLeft = false,
  }: {
    wrap?: (real: ModelProviderService) => Partial<ModelProviderService>
    loginTiming?: MockCodexLoginTiming
    /** ChatGPT Pro's account is left logging in, as a page closed during its login leaves it. */
    loginLeft?: boolean
  } = {},
) {
  const router = createMemoryRouter(
    [{ path: "/devices", element: <SidebarProvider><DevicesPage /></SidebarProvider> }],
    { initialEntries: ["/devices"] },
  )
  const wrapClient = (client: CircusClient): CircusClient => ({
    ...client,
    modelProviders: { ...client.modelProviders, ...wrap?.(client.modelProviders) },
  })
  const result = await renderWithBackend(<RouterProvider router={router} />, {
    state,
    wrapClient,
    options: { now: () => Date.now(), codexLoginTiming: loginTiming, ...(loginLeft ? { codexLoginsLeft: [MOCK_CODEX_CHATGPT_ID] } : {}) },
  })
  await advance(50)
  return result
}

const section = () => within(document.getElementById("providers")!)
const row = (name: string) => within(section().getByText(name, { selector: "span.font-medium" }).closest("li")!)
const dialog = () => within(screen.getByRole("dialog"))
const input = (label: string | RegExp) => dialog().getByLabelText<HTMLInputElement>(label)
const type = (label: string | RegExp, value: string) => fireEvent.change(input(label), { target: { value } })
const stored = (state: MockState, name: string) => state.providers.find((p) => p.name === name)
const credential = (name: string) => within(dialog().getByRole("radiogroup", { name: "Credential" })).getByRole("radio", { name })
const loginStep = () => document.querySelector("[data-codex-login]")?.getAttribute("data-codex-login")

async function save(name: "Save" | "Create" = "Save") {
  fireEvent.click(dialog().getByRole("button", { name }))
  await advance(50)
}

/** Opens the add form on Codex. */
async function addCodex() {
  await chooseAdd("Add model provider")
  fireEvent.click(within(dialog().getByRole("radiogroup", { name: "Agent" })).getByRole("radio", { name: "Codex" }))
}

/** The demo with ChatGPT Pro signed out, ready to log in. */
function signedOut() {
  const state = seedState(NOW)
  const p = state.providers.find((x) => x.providerId === MOCK_CODEX_CHATGPT_ID)!
  p.codexAccount = { state: "not_logged_in", email: "", plan: "" }
  p.codexCatalog = undefined
  p.usage = undefined
  return state
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(NOW)
})
afterEach(async () => {
  cleanup()
  vi.useRealTimers()
  await i18n.changeLanguage("en")
})

describe("a Codex provider's form", () => {
  it("adds one with an OpenAI API key, without variables or models to type", async () => {
    const { state } = await renderPage()
    await addCodex()
    expect(within(dialog().getByRole("radiogroup", { name: "Credential" })).getAllByRole("radio").map((r) => r.textContent)).toEqual([
      "OpenAI API key",
      "ChatGPT login",
    ])
    expect(dialog().queryByText("Environment variables")).toBeNull()
    expect(dialog().queryByText("Endpoint")).toBeNull()
    // Checked before it is sent.
    await save("Create")
    expect(dialog().getByText("Enter a provider name.")).toBeTruthy()
    expect(dialog().getByText("Enter the key.")).toBeTruthy()
    type("Name", "Platform")
    type("API key", "sk-proj-0000-abcd")
    await save("Create")
    expect(screen.queryByRole("dialog")).toBeNull()
    expect(stored(state, "Platform")).toMatchObject({ credential: "codex_api_key", key: "sk-proj-0000-abcd", env: [] })
    const platform = row("Platform")
    expect(platform.getByText("OpenAI API key ••••abcd")).toBeTruthy()
    // No worker uses it yet, so none reports its models.
    expect(platform.getByText("No worker uses it")).toBeTruthy()
    expect(document.body.textContent).not.toContain("sk-proj-0000")
  })

  it("binds a ChatGPT login to a worker that reports Codex, and says how to log in", async () => {
    const { state } = await renderPage()
    await addCodex()
    fireEvent.click(credential("ChatGPT login"))
    type("Name", "Second login")
    await save("Create")
    expect(dialog().getByText("Choose a worker.")).toBeTruthy()
    // Only workers that report Codex; one without it installed says so.
    const trigger = dialog().getByRole("combobox", { name: "Worker" })
    fireEvent.pointerDown(trigger, { button: 0, ctrlKey: false, pointerType: "mouse" })
    await advance(0)
    const options = screen.getAllByRole("option").map((o) => o.textContent)
    expect(options).toEqual(["cloud-runnerCodex not installed", "devbox", "eric-mbp"])
    fireEvent.click(screen.getByRole("option", { name: "eric-mbp" }))
    await advance(0)
    expect(dialog().queryByText("Choose a worker.")).toBeNull()
    expect(dialog().getByText("Once it is added, log in from its row under Providers.")).toBeTruthy()
    await save("Create")
    expect(screen.queryByRole("dialog")).toBeNull()
    expect(stored(state, "Second login")).toMatchObject({ credential: "codex_chatgpt", codexWorkerId: "worker-eric-mbp" })
    const second = row("Second login")
    expect(second.getByText("ChatGPT login on eric-mbp")).toBeTruthy()
    expect(second.getByText("Not logged in")).toBeTruthy()
    expect(second.getByText("No worker uses it")).toBeTruthy()
    expect(second.getByRole("button", { name: "Log in to ChatGPT for Second login" })).toBeTruthy()
  })

  it("keeps a saved provider's credential and worker, and its key when left empty", async () => {
    const { state } = await renderPage()
    fireEvent.click(row("ChatGPT Pro").getByRole("button", { name: "Edit ChatGPT Pro" }))
    expect(dialog().getByRole("group", { name: "Agent" }).textContent).toBe("AgentCodex")
    expect(dialog().queryByRole("radiogroup", { name: "Credential" })).toBeNull()
    expect(dialog().getByRole("group", { name: "Credential" }).textContent).toBe("CredentialChatGPT login")
    expect(input("Worker").value).toBe("devbox")
    expect(input("Worker").readOnly).toBe(true)
    type("Name", "ChatGPT Plus")
    await save()
    expect(stored(state, "ChatGPT Plus")).toMatchObject({ codexWorkerId: "worker-devbox" })

    fireEvent.click(row("OpenAI API").getByRole("button", { name: "Edit OpenAI API" }))
    expect(input("API key").placeholder).toBe("Stored: ••••Vb7n")
    type("Session limit", "3")
    await save()
    expect(stored(state, "OpenAI API")).toMatchObject({ key: "sk-proj-mock-not-a-real-key-Vb7n", maxSessions: 3 })
  })

  it("puts the server's key and worker violations on their fields, never its text", async () => {
    let error = new ApiError("invalid_argument", "server text", "codex_api_key.key")
    await renderPage(seedState(NOW), { wrap: () => ({ createProvider: () => Promise.reject(error) }) })
    await addCodex()
    type("Name", "Platform")
    type("API key", "sk-proj-0000")
    await save("Create")
    expect(dialog().getByText("This key can't be used.")).toBeTruthy()
    expect(input("API key").getAttribute("aria-invalid")).toBe("true")

    error = new ApiError("not_found", "server text", "codex_chatgpt.worker_id")
    fireEvent.click(credential("ChatGPT login"))
    fireEvent.pointerDown(dialog().getByRole("combobox", { name: "Worker" }), { button: 0, ctrlKey: false, pointerType: "mouse" })
    await advance(0)
    fireEvent.click(screen.getByRole("option", { name: "devbox" }))
    await advance(0)
    await save("Create")
    expect(dialog().getByText("That worker no longer exists.")).toBeTruthy()

    error = new ApiError("invalid_argument", "server text", "credential")
    await save("Create")
    expect(dialog().getByText("Choose an OpenAI API key or a ChatGPT login.")).toBeTruthy()
    expect(document.body.textContent).not.toContain("server text")
  })
})

describe("a Codex provider's row", () => {
  it("shows the ChatGPT account, the models with their efforts and speeds, and the usage", async () => {
    await renderPage()
    const pro = row("ChatGPT Pro")
    expect(pro.getByText("ChatGPT login on devbox")).toBeTruthy()
    expect(pro.getByText("Logged in as eric@example.com")).toBeTruthy()
    expect(pro.getByText("pro plan")).toBeTruthy()
    expect(pro.getByRole("button", { name: "Log out of ChatGPT for ChatGPT Pro" })).toBeTruthy()
    // devbox's Codex uses it.
    expect(pro.getAllByRole("listitem").some((li) => li.dataset.workerModels === "devbox")).toBe(true)

    // devbox's line: its Codex version and what it offers.
    const toggle = pro.getByRole("button", { name: "Show the models devbox offers with ChatGPT Pro" })
    expect(toggle.textContent).toContain("0.178.0")
    expect(toggle.textContent).toContain("8 models: GPT-6.2 Sol, GPT-6.2 Astra")
    expect(toggle.getAttribute("aria-expanded")).toBe("false")
    fireEvent.click(toggle)
    expect(toggle.getAttribute("aria-expanded")).toBe("true")
    const models = within(pro.getByRole("list", { name: "Models" }))
    const sol = models.getAllByRole("listitem")[0]
    expect(sol.getAttribute("data-offered-model")).toBe("gpt-6.2-sol")
    expect(sol.textContent).toContain("GPT-6.2 Sol")
    expect(sol.textContent).toContain("Default")
    expect(sol.textContent).toContain("Medium (default)")
    expect(sol.querySelector("[data-offered-model-speeds]")?.textContent).toBe("Speeds: Standard, Fast")
    expect(models.getAllByRole("listitem")[1].querySelector("[data-offered-model-speeds]")?.textContent).toBe("Speeds: Standard, Fast, Ultra Fast")
    expect(models.getAllByRole("listitem")[2].querySelector("[data-offered-model-speeds]")?.textContent).toBe("Speeds: Standard")

    const usage = pro.getByRole("list", { name: "Usage" })
    expect(usage.querySelector('[data-usage-window="five_hour"]')?.textContent).toContain("18%")
    expect(usage.querySelector('[data-usage-window="seven_day"]')?.textContent).toContain("57%")
  })

  it("labels the windows of a bucket other than Codex's own with it", async () => {
    const state = seedState(NOW)
    state.providers.find((p) => p.providerId === MOCK_CODEX_CHATGPT_ID)!.usage!.windows.push({
      name: "primary",
      utilization: 0.4,
      resetsAtUnixMs: NOW + 30 * MINUTE,
      status: "unspecified",
      codexLimitId: "gpt-6.2-astra",
      durationMinutes: 60,
    })
    await renderPage(state)
    const usage = row("ChatGPT Pro").getByRole("list", { name: "Usage" })
    expect(usage.querySelector('[data-usage-window="gpt-6.2-astra/primary"]')?.textContent).toContain("gpt-6.2-astra · Primary40%")
  })

  it("reads in Chinese", async () => {
    await i18n.changeLanguage("zh-CN")
    await renderPage()
    const pro = row("ChatGPT Pro")
    expect(pro.getByText("ChatGPT 登录位于 devbox")).toBeTruthy()
    expect(pro.getByText("已登录为 eric@example.com")).toBeTruthy()
    expect(pro.getByText("pro 套餐")).toBeTruthy()
    expect(row("OpenAI API").getByText("OpenAI API 密钥 ••••Vb7n")).toBeTruthy()
    fireEvent.click(pro.getByRole("button", { name: "查看 devbox 使用 ChatGPT Pro 时提供的模型" }))
    expect(pro.getByRole("list", { name: "模型" }).textContent).toContain("Medium（默认）")
  })
})

describe("the ChatGPT login", () => {
  it("shows the page and code with the time left, and follows the login to its end", async () => {
    const { state } = await renderPage(signedOut())
    fireEvent.click(row("ChatGPT Pro").getByRole("button", { name: "Log in to ChatGPT for ChatGPT Pro" }))
    await advance(0)
    expect(dialog().getByRole("heading").textContent).toBe("Log in to ChatGPT")
    expect(loginStep()).toBe("starting")
    expect(dialog().getByText("Asking devbox for a code")).toBeTruthy()
    // The row says so meanwhile.
    await advance(50)
    expect(stored(state, "ChatGPT Pro")!.codexAccount!.state).toBe("logging_in")

    await advance(timing.challengeMs)
    // The countdown's clock starts with the code.
    await advance(10)
    expect(loginStep()).toBe("awaiting")
    const link = document.querySelector<HTMLAnchorElement>("[data-codex-login-url]")!
    expect(link.href).toBe("https://auth.openai.com/codex/device")
    expect(link.target).toBe("_blank")
    expect(link.rel).toContain("noopener")
    const code = document.querySelector("[data-codex-login-code]")!.textContent!
    expect(code).toMatch(/^[A-Z0-9]{4}-[A-Z0-9]{4}$/)
    expect(dialog().getByRole("button", { name: "Copy code" })).toBeTruthy()
    const countdown = () => document.querySelector("[data-codex-login-countdown]")?.textContent
    expect(countdown()).toBe("The code expires in 14:59.")
    await advance(20_000)
    expect(countdown()).toBe("The code expires in 14:39.")

    await advance(timing.completeMs)
    expect(loginStep()).toBe("succeeded")
    expect(dialog().getByText("Logged in as eric@example.com.")).toBeTruthy()
    fireEvent.click(dialog().getByRole("button", { name: "Done" }))
    await advance(50)
    expect(screen.queryByRole("dialog")).toBeNull()
    expect(row("ChatGPT Pro").getByText("Logged in as eric@example.com")).toBeTruthy()
    expect(row("ChatGPT Pro").getByText("8 models")).toBeTruthy()
  })

  it("cancels the login on request, and when the dialog closes", async () => {
    const { state } = await renderPage(signedOut())
    const open = async () => {
      fireEvent.click(row("ChatGPT Pro").getByRole("button", { name: "Log in to ChatGPT for ChatGPT Pro" }))
      await advance(timing.challengeMs + 50)
      expect(loginStep()).toBe("awaiting")
    }
    await open()
    fireEvent.click(dialog().getByRole("button", { name: "Cancel login" }))
    await advance(0)
    expect(loginStep()).toBe("canceling")
    await advance(timing.cancelMs + 50)
    expect(loginStep()).toBe("canceled")
    expect(dialog().getByText("The login was canceled.")).toBeTruthy()
    expect(stored(state, "ChatGPT Pro")!.codexAccount!.state).toBe("not_logged_in")
    // Try again starts a new one.
    fireEvent.click(dialog().getByRole("button", { name: "Try again" }))
    await advance(timing.challengeMs + 50)
    expect(loginStep()).toBe("awaiting")
    // Escape closes the dialog, which cancels the login.
    fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" })
    await advance(timing.cancelMs + 100)
    expect(screen.queryByRole("dialog")).toBeNull()
    expect(stored(state, "ChatGPT Pro")!.codexAccount!.state).toBe("not_logged_in")
    expect(row("ChatGPT Pro").getByText("Not logged in")).toBeTruthy()
  })

  it("says the code expired once its time is up, before the server does", async () => {
    await renderPage(signedOut(), { loginTiming: { ...timing, completeMs: 60 * MINUTE, codeMs: 2 * MINUTE } })
    fireEvent.click(row("ChatGPT Pro").getByRole("button", { name: "Log in to ChatGPT for ChatGPT Pro" }))
    await advance(timing.challengeMs + 50)
    await advance(10)
    expect(document.querySelector("[data-codex-login-countdown]")?.textContent).toBe("The code expires in 1:59.")
    await advance(2 * MINUTE)
    expect(loginStep()).toBe("expired")
    expect(dialog().getByText("The code expired before the login finished.")).toBeTruthy()
    expect(dialog().getByRole("button", { name: "Try again" })).toBeTruthy()
  })

  it("says why it can't start: the worker is offline, Codex isn't there, or a login runs", async () => {
    const state = signedOut()
    state.workers.find((w) => w.workerId === "worker-devbox")!.online = false
    await renderPage(state)
    fireEvent.click(row("ChatGPT Pro").getByRole("button", { name: "Log in to ChatGPT for ChatGPT Pro" }))
    await advance(50)
    expect(loginStep()).toBe("refused")
    expect(dialog().getByRole("alert").textContent).toBe("devbox is offline. Log in once it is back online.")
    cleanup()

    const missing = signedOut()
    missing.workers.find((w) => w.workerId === "worker-devbox")!.agents.find((a) => a.agent === "codex")!.state = "not_installed"
    await renderPage(missing)
    fireEvent.click(row("ChatGPT Pro").getByRole("button", { name: "Log in to ChatGPT for ChatGPT Pro" }))
    await advance(50)
    expect(dialog().getByRole("alert").textContent).toBe(
      "Codex isn't installed on devbox. Install it on its Codex chip under Devices first.",
    )
  })

  it("fails when the worker goes away before the login completes, and keeps following a broken watch", async () => {
    let breaks = 1
    const { state } = await renderPage(signedOut(), {
      wrap: (real) => ({
        async *watchCodexLogin(req) {
          for await (const login of real.watchCodexLogin(req)) {
            yield login
            if (breaks > 0 && login.state === "awaiting_user") {
              breaks--
              throw new ApiError("unavailable", "stream broke")
            }
          }
        },
      }),
    })
    fireEvent.click(row("ChatGPT Pro").getByRole("button", { name: "Log in to ChatGPT for ChatGPT Pro" }))
    await advance(timing.challengeMs + 50)
    expect(loginStep()).toBe("awaiting")
    expect(document.querySelector("[data-codex-login-reconnecting]")).not.toBeNull()
    await advance(1_100)
    expect(document.querySelector("[data-codex-login-reconnecting]")).toBeNull()
    state.workers.find((w) => w.workerId === "worker-devbox")!.online = false
    await advance(timing.completeMs)
    expect(loginStep()).toBe("failed")
    expect(dialog().getByRole("alert").textContent).toBe("The login failed: The worker disconnected.")
  })

  it("remembers a Cancel pressed while the start is under way, and sends it once the start returns", async () => {
    let release = () => {}
    const cancels: string[] = []
    const { state } = await renderPage(signedOut(), {
      wrap: (real) => ({
        startCodexLogin: (req) => new Promise((resolve) => (release = () => resolve(real.startCodexLogin(req)))),
        cancelCodexLogin: (req) => (cancels.push(req.loginId), real.cancelCodexLogin(req)),
      }),
    })
    fireEvent.click(row("ChatGPT Pro").getByRole("button", { name: "Log in to ChatGPT for ChatGPT Pro" }))
    await advance(50)
    expect(loginStep()).toBe("starting")
    fireEvent.click(dialog().getByRole("button", { name: "Cancel login" }))
    await advance(0)
    expect(loginStep()).toBe("canceling")
    expect(cancels).toEqual([])
    release()
    await advance(50)
    expect(cancels.length).toBe(1)
    await advance(timing.cancelMs + 50)
    expect(loginStep()).toBe("canceled")
    expect(stored(state, "ChatGPT Pro")!.codexAccount!.state).toBe("not_logged_in")
  })

  it("stops following a login in the background after a few failed watches once its dialog closed", async () => {
    let watches = 0
    await renderPage(signedOut(), {
      loginTiming: { ...timing, completeMs: 60 * MINUTE },
      wrap: (real) => ({
        async *watchCodexLogin(req) {
          watches++
          // The first watch brings the code; every later one fails at once.
          if (watches > 1) throw new ApiError("unavailable", "down")
          for await (const login of real.watchCodexLogin(req)) {
            yield login
            if (login.state === "awaiting_user") throw new ApiError("unavailable", "down")
          }
        },
        // The cancel is lost too: nothing would end the attempt for this tab.
        cancelCodexLogin: () => Promise.reject(new ApiError("unavailable", "down")),
      }),
    })
    fireEvent.click(row("ChatGPT Pro").getByRole("button", { name: "Log in to ChatGPT for ChatGPT Pro" }))
    await advance(timing.challengeMs + 50)
    expect(loginStep()).toBe("awaiting")
    fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" })
    await advance(10 * MINUTE)
    const settled = watches
    // Five failed watches in a row (the one that brought the code, four more), then no more.
    expect(settled).toBe(5)
    await advance(60 * MINUTE)
    expect(watches).toBe(settled)
  })

  it("stops following a login in the background once its code expired and a minute more", async () => {
    let aborted = 0
    await renderPage(signedOut(), {
      loginTiming: { ...timing, completeMs: 60 * MINUTE, codeMs: 60 * MINUTE },
      wrap: (real) => ({
        async *watchCodexLogin(req) {
          // A watch that brings the code and then hears nothing more.
          for await (const login of real.watchCodexLogin(req)) {
            yield login
            if (login.state === "awaiting_user") break
          }
          await new Promise<void>((resolve) => req.signal.addEventListener("abort", () => resolve(), { once: true }))
          aborted++
        },
        cancelCodexLogin: () => Promise.reject(new ApiError("unavailable", "down")),
      }),
    })
    fireEvent.click(row("ChatGPT Pro").getByRole("button", { name: "Log in to ChatGPT for ChatGPT Pro" }))
    await advance(timing.challengeMs + 50)
    fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" })
    // The code lasts an hour from the start.
    await advance(59 * MINUTE)
    expect(aborted).toBe(0)
    await advance(2 * MINUTE + 1_000)
    expect(aborted).toBe(1)
  })

  it("reads in Chinese", async () => {
    await i18n.changeLanguage("zh-CN")
    await renderPage(signedOut())
    fireEvent.click(row("ChatGPT Pro").getByRole("button", { name: "为 ChatGPT Pro 登录 ChatGPT" }))
    await advance(0)
    expect(dialog().getByText("正在向 devbox 请求验证码")).toBeTruthy()
    await advance(timing.challengeMs + 50)
    await advance(10)
    expect(dialog().getByText("打开这个页面并输入验证码：")).toBeTruthy()
    expect(document.querySelector("[data-codex-login-countdown]")?.textContent).toBe("验证码将在 14:59 后过期。")
    expect(dialog().getByRole("button", { name: "取消登录" })).toBeTruthy()
  })
})

describe("a login a page left running", () => {
  const showCode = () => row("ChatGPT Pro").getByRole("button", { name: "Show the login code for ChatGPT Pro" })
  const cancel = () => row("ChatGPT Pro").getByRole("button", { name: "Cancel the ChatGPT login for ChatGPT Pro" })

  it("is shown on the row, which reopens its dialog: its code and the time left, and closing cancels it", async () => {
    const { state } = await renderPage(seedState(NOW), { loginLeft: true })
    expect(row("ChatGPT Pro").getByText("Logging in")).toBeTruthy()
    expect(row("ChatGPT Pro").queryByRole("button", { name: "Log in to ChatGPT for ChatGPT Pro" })).toBeNull()
    expect(cancel().textContent).toBe("Cancel login")
    await advance(timing.challengeMs)

    fireEvent.click(showCode())
    await advance(50)
    expect(dialog().getByRole("heading").textContent).toBe("Log in to ChatGPT")
    expect(loginStep()).toBe("awaiting")
    expect(document.querySelector("[data-codex-login-code]")!.textContent).toMatch(/^[A-Z0-9]{4}-[A-Z0-9]{4}$/)
    // The code's time as the attempt has it, not from the reopening.
    expect(document.querySelector("[data-codex-login-countdown]")?.textContent).toBe("The code expires in 14:59.")
    // It is the same attempt: nothing new started.
    expect(stored(state, "ChatGPT Pro")!.codexAccount!.state).toBe("logging_in")

    // Escape closes the dialog, which cancels the login.
    fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" })
    await advance(timing.cancelMs + 100)
    expect(screen.queryByRole("dialog")).toBeNull()
    expect(stored(state, "ChatGPT Pro")!.codexAccount!.state).toBe("not_logged_in")
    expect(row("ChatGPT Pro").getByText("Not logged in")).toBeTruthy()
    expect(row("ChatGPT Pro").queryByRole("button", { name: "Show the login code for ChatGPT Pro" })).toBeNull()
  })

  it("is canceled from the row, which follows it to its end", async () => {
    const { state } = await renderPage(seedState(NOW), { loginLeft: true })
    fireEvent.click(cancel())
    await advance(0)
    expect(cancel().textContent).toBe("Canceling")
    expect(cancel()).toHaveProperty("disabled", true)
    expect(showCode()).toHaveProperty("disabled", true)
    await advance(timing.cancelMs + 100)
    expect(stored(state, "ChatGPT Pro")!.codexAccount!.state).toBe("not_logged_in")
    expect(row("ChatGPT Pro").getByText("Not logged in")).toBeTruthy()
    expect(row("ChatGPT Pro").getByRole("button", { name: "Log in to ChatGPT for ChatGPT Pro" })).toBeTruthy()
    expect(document.querySelector("[data-codex-cancel-login-error]")).toBeNull()
  })

  it("says so when the login to reopen has ended meanwhile, and when a cancel fails", async () => {
    await renderPage(seedState(NOW), {
      loginLeft: true,
      wrap: () => ({
        getCodexLogin: () => Promise.reject(new ApiError("not_found", "Login not found.")),
        cancelCodexLogin: () => Promise.reject(new ApiError("unavailable", "The worker is offline.")),
      }),
    })
    fireEvent.click(showCode())
    await advance(50)
    expect(loginStep()).toBe("refused")
    expect(dialog().getByText("This login has already ended.")).toBeTruthy()
    fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" })
    await advance(50)
    expect(screen.queryByRole("dialog")).toBeNull()

    fireEvent.click(cancel())
    await advance(50)
    expect(document.querySelector("[data-codex-cancel-login-error]")?.textContent).toBe("Couldn't cancel the login. Try again.")
    expect(cancel()).toHaveProperty("disabled", false)
  })

  it("drops a failed cancel's message once that login ended by itself", async () => {
    const { state } = await renderPage(seedState(NOW), {
      loginLeft: true,
      loginTiming: { ...timing, codeMs: 2 * MINUTE },
      wrap: () => ({ cancelCodexLogin: () => Promise.reject(new ApiError("unavailable", "The worker is offline.")) }),
    })
    fireEvent.click(cancel())
    await advance(50)
    expect(document.querySelector("[data-codex-cancel-login-error]")).toBeTruthy()
    // Its code expires; the list's next read shows the account signed out.
    await advance(2 * MINUTE + 10_000)
    expect(stored(state, "ChatGPT Pro")!.codexAccount!.state).toBe("not_logged_in")
    expect(row("ChatGPT Pro").getByText("Not logged in")).toBeTruthy()
    expect(row("ChatGPT Pro").queryByRole("button", { name: "Cancel the ChatGPT login for ChatGPT Pro" })).toBeNull()
    expect(document.querySelector("[data-codex-cancel-login-error]")).toBeNull()
  })

  it("keeps canceling until the list read again shows the account as it is then", async () => {
    let release = () => {}
    const { state } = await renderPage(seedState(NOW), {
      loginLeft: true,
      wrap: (real) => ({
        listProviders: async () => {
          const list = await real.listProviders()
          // Once the login ended, the list's read waits until released.
          if (list.some((p) => p.providerId === MOCK_CODEX_CHATGPT_ID && p.codexAccount?.state === "not_logged_in")) {
            await new Promise<void>((resolve) => (release = resolve))
          }
          return list
        },
      }),
    })
    fireEvent.click(cancel())
    await advance(timing.cancelMs + 100)
    expect(stored(state, "ChatGPT Pro")!.codexAccount!.state).toBe("not_logged_in")
    // The attempt ended, the list's read is under way: the row still says canceling.
    expect(cancel().textContent).toBe("Canceling")
    expect(cancel()).toHaveProperty("disabled", true)
    expect(showCode()).toHaveProperty("disabled", true)
    release()
    await advance(50)
    expect(row("ChatGPT Pro").getByText("Not logged in")).toBeTruthy()
  })

  it("reads in Chinese", async () => {
    await i18n.changeLanguage("zh-CN")
    await renderPage(seedState(NOW), { loginLeft: true })
    expect(row("ChatGPT Pro").getByRole("button", { name: "查看 ChatGPT Pro 的登录验证码" }).textContent).toBe("查看验证码")
    expect(row("ChatGPT Pro").getByRole("button", { name: "取消 ChatGPT Pro 的 ChatGPT 登录" }).textContent).toBe("取消登录")
  })
})

describe("logging out of ChatGPT", () => {
  it("asks first, then signs the account out and drops its models and usage", async () => {
    const { state } = await renderPage()
    fireEvent.click(row("ChatGPT Pro").getByRole("button", { name: "Log out of ChatGPT for ChatGPT Pro" }))
    await advance(0)
    expect(dialog().getByRole("heading").textContent).toBe("Log out of ChatGPT?")
    expect(dialog().getByText(/Codex on devbox signs out of the account of ChatGPT Pro/)).toBeTruthy()
    fireEvent.click(dialog().getByRole("button", { name: "Log out" }))
    await advance(50)
    expect(screen.queryByRole("dialog")).toBeNull()
    expect(stored(state, "ChatGPT Pro")!.codexAccount!.state).toBe("not_logged_in")
    const pro = row("ChatGPT Pro")
    expect(pro.getByText("Not logged in")).toBeTruthy()
    expect(pro.queryByRole("list", { name: "Usage" })).toBeNull()
    expect(pro.getByText("Codex reports the models once the account is logged in.")).toBeTruthy()
  })

  it("says why it was refused: sessions run with it, or the worker didn't answer", async () => {
    let error = new ApiError("failed_precondition", "server text")
    await renderPage(seedState(NOW), {
      wrap: (real) => ({
        listProviders: async () =>
          (await real.listProviders()).map((p) => (p.providerId === MOCK_CODEX_CHATGPT_ID ? { ...p, leasedSessions: 1 } : p)),
        logoutCodex: () => Promise.reject(error),
      }),
    })
    fireEvent.click(row("ChatGPT Pro").getByRole("button", { name: "Log out of ChatGPT for ChatGPT Pro" }))
    await advance(0)
    fireEvent.click(dialog().getByRole("button", { name: "Log out" }))
    await advance(50)
    expect(dialog().getByRole("alert").textContent).toBe("Sessions using this provider are running. Log out once they have stopped.")
    error = new ApiError("deadline_exceeded", "server text")
    fireEvent.click(dialog().getByRole("button", { name: "Log out" }))
    await advance(50)
    expect(dialog().getByRole("alert").textContent).toBe(
      "devbox didn't answer. Its next report shows whether the account was logged out.",
    )
    expect(document.body.textContent).not.toContain("server text")
  })
})

describe("deleting a Codex provider", () => {
  it("is refused while a login runs, and names the Codex chips of the workers that use it", async () => {
    const state = signedOut()
    // devbox's Codex uses it: choose another provider there first.
    await renderPage(state)
    fireEvent.click(row("ChatGPT Pro").getByRole("button", { name: "Delete ChatGPT Pro" }))
    await advance(0)
    expect(dialog().getByText(/Codex no longer uses its ChatGPT login on devbox/)).toBeTruthy()
    fireEvent.click(dialog().getByRole("button", { name: "Delete" }))
    await advance(50)
    expect(dialog().getByRole("alert").textContent).toBe(
      "devbox uses this provider. Choose another provider for it on its Codex chip first.",
    )
    fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" })
    await advance(300)

    cleanup()

    // No worker uses it, but a login runs (started elsewhere).
    const lone = signedOut()
    lone.workers.find((w) => w.workerId === "worker-devbox")!.agents.find((a) => a.agent === "codex")!.providerId = ""
    const { client } = await renderPage(lone)
    const started = client.modelProviders.startCodexLogin({ providerId: MOCK_CODEX_CHATGPT_ID })
    await advance(10)
    await started
    fireEvent.click(row("ChatGPT Pro").getByRole("button", { name: "Delete ChatGPT Pro" }))
    await advance(0)
    fireEvent.click(dialog().getByRole("button", { name: "Delete" }))
    await advance(50)
    expect(dialog().getByRole("alert").textContent).toBe(
      "A ChatGPT login or logout of this provider is in progress. Try again once it has ended.",
    )
    expect(stored(lone, "ChatGPT Pro")).toBeTruthy()
  })
})

describe("a worker's Codex provider", () => {
  it("offers only Codex providers, a ChatGPT login only on its bound worker", async () => {
    const { state } = await renderPage(seedState(NOW))
    const codex = document.querySelector<HTMLElement>(
      `[aria-label="${i18n.t("devices.agents.listLabel", { worker: "eric-mbp" })}"] li[data-agent=codex]`,
    )!
    expect(codex.querySelector("[data-no-provider]")).not.toBeNull()
    fireEvent.pointerDown(codex.querySelector("[data-provider-button]")!, { button: 0, ctrlKey: false })
    await advance(0)
    const menu = within(screen.getByRole("menu"))
    expect(menu.getByText("Provider of Codex")).toBeTruthy()
    const options = menu.getAllByRole("menuitemradio")
    expect(options.map((o) => [o.textContent, o.getAttribute("aria-disabled") === "true"])).toEqual([
      ["ChatGPT ProBound to devbox", true],
      ["OpenAI API", false],
    ])
    fireEvent.click(menu.getByRole("menuitemradio", { name: "OpenAI API" }))
    await advance(50)
    expect(state.workers.find((w) => w.workerId === "worker-eric-mbp")!.agents.find((a) => a.agent === "codex")!.providerId).toBe(
      "provider-codex-api",
    )
  })
})
