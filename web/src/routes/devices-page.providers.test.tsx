// @vitest-environment happy-dom
// The model providers, a section of the devices page.
import { cleanup, fireEvent, screen, within } from "@testing-library/react"
import { createMemoryRouter, RouterProvider } from "react-router"
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest"

import { ApiError } from "@/api/errors"
import { addModelWindows, seedState, type MockState } from "@/api/mock/state"
import type { CircusClient, ModelProviderService, ProjectService } from "@/api/types"
import { SidebarProvider } from "@/components/ui/sidebar"
import { i18n } from "@/i18n/i18n"
import { formatClock, formatDateTime, formatTimeAgo } from "@/lib/time"
import { addMenuTrigger, chooseAdd } from "@/test/add-menu"
import { advance, renderWithBackend } from "@/test/render"

import { DevicesPage } from "./devices-page"

const NOW = Date.parse("2026-11-22T12:00:00Z")

async function renderProviders(
  state: MockState = seedState(NOW),
  wrap?: (real: ModelProviderService) => Partial<ModelProviderService>,
  entry = "/devices",
  wrapProjects?: (real: ProjectService) => Partial<ProjectService>,
) {
  const router = createMemoryRouter(
    [
      {
        path: "/devices",
        element: (
          <SidebarProvider>
            <DevicesPage />
          </SidebarProvider>
        ),
      },
    ],
    { initialEntries: [entry] },
  )
  const wrapClient = (client: CircusClient): CircusClient => ({
    ...client,
    modelProviders: { ...client.modelProviders, ...wrap?.(client.modelProviders) },
    projects: { ...client.projects, ...wrapProjects?.(client.projects) },
  })
  const result = await renderWithBackend(<RouterProvider router={router} />, { state, wrapClient })
  await advance(50)
  return result
}

/** The providers section (the devices and workers above have rows too). */
const section = () => {
  const element = document.getElementById("providers")
  if (!element) throw new Error("no providers section")
  return within(element)
}

/** The list item of the provider with that name. */
const row = (name: string) => {
  const item = section().getByText(name, { selector: "span.font-medium" }).closest("li")
  if (!item) throw new Error(`no row for ${name}`)
  return within(item)
}
const dialog = () => within(screen.getByRole("dialog"))
const input = (label: string | RegExp) => dialog().getByLabelText<HTMLInputElement>(label)
const type = (label: string | RegExp, value: string) => fireEvent.change(input(label), { target: { value } })
const stored = (state: MockState, name: string) => state.providers.find((p) => p.name === name)!

async function save(name: "Save" | "Create" = "Save") {
  fireEvent.click(dialog().getByRole("button", { name }))
  await advance(50)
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

describe("the providers section", () => {
  it("sits below the machines, adding providers only through the header's menu", async () => {
    await renderProviders()
    expect(screen.getAllByRole("heading", { level: 2 }).map((h) => h.textContent)).toEqual(["Machines", "Providers"])
    expect(section().getByRole("heading", { level: 2, name: "Providers" })).toBeTruthy()
    expect(screen.queryByRole("button", { name: "Add provider" })).toBeNull()
    expect(screen.queryByRole("heading", { level: 1, name: "Providers" })).toBeNull()
  })

  it("shows placeholders while the list loads", async () => {
    await renderProviders(seedState(NOW), () => ({ listProviders: () => new Promise(() => {}) }))
    expect(section().getByRole("list", { name: "Loading providers" }).getAttribute("aria-busy")).toBe("true")
    expect(section().queryByRole("button", { name: "Add provider" })).toBeNull()
  })

  it("offers a retry when the list can't load", async () => {
    let failing = true
    await renderProviders(seedState(NOW), (real) => ({
      listProviders: () => (failing ? Promise.reject(new Error("boom")) : real.listProviders()),
    }))
    expect(section().getByText("Couldn't load providers.")).toBeTruthy()
    expect(section().queryByRole("button", { name: "Add provider" })).toBeNull()
    failing = false
    fireEvent.click(section().getByRole("button", { name: "Try again" }))
    await advance(50)
    expect(row("Anthropic").getByText("Default endpoint")).toBeTruthy()
  })

  it("is scrolled to and focused from /devices#providers once the lists have loaded", async () => {
    const scrolled = vi.spyOn(Element.prototype, "scrollIntoView").mockImplementation(() => {})
    onTestFinished(() => scrolled.mockRestore())
    let release = () => {}
    await renderProviders(
      seedState(NOW),
      (real) => ({
        // The list arrives late: until then the section isn't where it ends up.
        listProviders: () => new Promise((resolve) => (release = () => resolve(real.listProviders()))),
      }),
      "/devices#providers",
    )
    expect(scrolled).not.toHaveBeenCalled()
    release()
    await advance(50)
    const target = document.getElementById("providers")
    expect(scrolled).toHaveBeenCalledTimes(1)
    expect(scrolled.mock.contexts[0]).toBe(target)
    expect(scrolled.mock.calls[0]).toEqual([{ block: "start" }])
    expect(document.activeElement).toBe(target)
    // Later polls leave the user's scrolling alone.
    await advance(60_000)
    expect(scrolled).toHaveBeenCalledTimes(1)
  })

  it("waits for the projects too, which add a line to each device", async () => {
    const scrolled = vi.spyOn(Element.prototype, "scrollIntoView").mockImplementation(() => {})
    onTestFinished(() => scrolled.mockRestore())
    let release = () => {}
    await renderProviders(seedState(NOW), undefined, "/devices#providers", (real) => ({
      listProjects: () => new Promise((resolve) => (release = () => resolve(real.listProjects()))),
    }))
    expect(scrolled).not.toHaveBeenCalled()
    release()
    await advance(50)
    expect(scrolled.mock.contexts).toEqual([document.getElementById("providers")])
  })

  it("leaves focus where the user put it while the lists loaded", async () => {
    const scrolled = vi.spyOn(Element.prototype, "scrollIntoView").mockImplementation(() => {})
    onTestFinished(() => scrolled.mockRestore())
    let release = () => {}
    await renderProviders(
      seedState(NOW),
      (real) => ({ listProviders: () => new Promise((resolve) => (release = () => resolve(real.listProviders()))) }),
      "/devices#providers",
    )
    const menu = screen.getByRole("button", { name: "Actions for device devbox" })
    menu.focus()
    release()
    await advance(50)
    expect(scrolled).toHaveBeenCalledTimes(1)
    expect(document.activeElement).toBe(menu)
  })

  it("ignores a hash that isn't a valid escape", async () => {
    const scrolled = vi.spyOn(Element.prototype, "scrollIntoView").mockImplementation(() => {})
    onTestFinished(() => scrolled.mockRestore())
    await renderProviders(seedState(NOW), undefined, "/devices#%E0")
    expect(screen.getByRole("heading", { level: 1, name: "Devices" })).toBeTruthy()
    expect(row("Anthropic").getByText("Default endpoint")).toBeTruthy()
    expect(scrolled).not.toHaveBeenCalled()
  })

  it("returns focus to the button that opened a provider dialog, or to Add provider once it is gone", async () => {
    await renderProviders()
    const edit = row("Team proxy").getByRole("button", { name: "Edit Team proxy" })
    fireEvent.click(edit)
    await advance(50)
    fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" })
    await advance(300)
    expect(screen.queryByRole("dialog")).toBeNull()
    expect(document.activeElement).toBe(edit)

    const remove = row("Anthropic").getByRole("button", { name: "Delete Anthropic" })
    fireEvent.click(remove)
    await advance(0)
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Cancel" }))
    await advance(300)
    expect(document.activeElement).toBe(remove)

    // No worker uses the legacy provider: it can go.
    fireEvent.click(row("Legacy key").getByRole("button", { name: "Delete Legacy key" }))
    await advance(0)
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Delete" }))
    await advance(300)
    expect(screen.queryByRole("dialog")).toBeNull()
    expect(section().queryByText("Legacy key")).toBeNull()
    // The deleted row's button is gone, and the list isn't empty: the header's menu.
    expect(document.activeElement).toBe(addMenuTrigger())
  })

  it("has no workers or default to choose in its form", async () => {
    await renderProviders()
    await chooseAdd("Add model provider")
    await advance(50)
    expect(dialog().queryAllByRole("checkbox")).toEqual([])
    expect(dialog().queryByText("Workers")).toBeNull()
    expect(dialog().queryByText(/default/i, { selector: "span" })).toBeNull()
  })

  it("is not scrolled to without the hash", async () => {
    const scrolled = vi.spyOn(Element.prototype, "scrollIntoView").mockImplementation(() => {})
    onTestFinished(() => scrolled.mockRestore())
    await renderProviders()
    expect(scrolled).not.toHaveBeenCalled()
    expect(document.activeElement).toBe(document.body)
  })
})

describe("the provider list", () => {
  it("shows an empty state when there are none", async () => {
    const state = seedState(NOW)
    state.providers = []
    await renderProviders(state)
    expect(screen.getByText("No providers yet")).toBeTruthy()
    expect(screen.queryByText(/Without one, sessions use the worker machine's own Claude login/)).toBeNull()
    // The empty state keeps its own button.
    const add = section().getByRole("button", { name: "Add provider" })
    fireEvent.click(add)
    await advance(50)
    expect(screen.getByRole("dialog", { name: "Add provider" })).toBeTruthy()
    fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" })
    await advance(300)
    expect(document.activeElement).toBe(add)
  })

  it("returns focus to the empty state's Add provider once the last one is deleted", async () => {
    const state = seedState(NOW)
    state.providers = state.providers.filter((p) => p.name === "Legacy key")
    await renderProviders(state)
    fireEvent.click(row("Legacy key").getByRole("button", { name: "Delete Legacy key" }))
    await advance(0)
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Delete" }))
    await advance(300)
    expect(document.activeElement).toBe(section().getByRole("button", { name: "Add provider" }))
  })

  it("says per worker why it offers nothing: offline, its agent's state, or not reported yet", async () => {
    const state = seedState(NOW)
    const worker = (name: string) => state.workers.find((w) => w.name === name)!
    // eric-mbp's Claude Code is behind its build's version; eric-win (offline) and devbox use Anthropic too.
    Object.assign(worker("eric-mbp").agents[0], { state: "outdated", installedVersion: "2.1.1" })
    worker("eric-win").agents[0].providerId = "provider-anthropic"
    worker("devbox").agents[0].providerId = "provider-anthropic"
    worker("devbox").modelsUnreported = ["claude_code"]
    await renderProviders(state)
    const line = (name: string) => row("Anthropic").getAllByRole("listitem").find((li) => li.dataset.workerModels === name)!
    expect(line("eric-mbp").textContent).toBe("eric-mbpClaude Code: outdated")
    expect(line("eric-win").textContent).toBe("eric-winOffline; its models show once it connects.")
    expect(line("devbox").textContent).toBe("devboxHasn't reported its models yet.")
    // A worker that reported shows its version as its agent chip does.
    expect(row("Claude Max").getAllByRole("listitem").at(-1)!.querySelector("[data-agent-version]")?.textContent).toBe("2.1.3")
  })

  it("shows each provider's endpoint, masked key, the workers that use it and its sessions", async () => {
    // e2e-speedup holds a lease on devbox, whose worker uses the team proxy.
    const state = seedState(NOW)
    await renderProviders(state)
    const names = section().getAllByText(/./, { selector: "li > div > span.font-medium" }).map((e) => e.textContent)
    expect(names).toEqual(["Anthropic", "ChatGPT Pro", "Claude Max", "Legacy key", "OpenAI API", "Team proxy"])

    const anthropic = row("Anthropic")
    expect(anthropic.queryByText("default")).toBeNull()
    expect(anthropic.getByText("Default endpoint")).toBeTruthy()
    expect(anthropic.getByText("x-api-key")).toBeTruthy()
    expect(anthropic.getByText("Key ••••7Qa2")).toBeTruthy()
    expect(anthropic.getByText("Sessions 0 / unlimited")).toBeTruthy()
    expect(anthropic.getAllByRole("listitem").map((li) => li.dataset.workerModels)).toEqual(["eric-mbp"])
    // No usage reported: nothing in its place.
    expect(anthropic.queryByRole("list", { name: "Usage" })).toBeNull()
    expect(row("Legacy key").getByText("No worker uses it")).toBeTruthy()

    const proxy = row("Team proxy")
    expect(proxy.getAllByRole("listitem").map((li) => li.dataset.workerModels)).toEqual(["devbox"])
    expect(proxy.getByText("https://llm-proxy.example.com/anthropic")).toBeTruthy()
    expect(proxy.getByText("Bearer")).toBeTruthy()
    expect(proxy.getByText("Key ••••k9Qz")).toBeTruthy()
    expect(proxy.getByText("2 variables")).toBeTruthy()
    expect(proxy.getByText("Sessions 1 / 2")).toBeTruthy()
    // Secrets never reach the page.
    expect(document.body.textContent).not.toContain("mock-proxy-token")
    expect(document.body.textContent).not.toContain("platform-web")
  })

  it("warns about secrets that can't be read, and opens the form to enter them", async () => {
    await renderProviders()
    const legacy = row("Legacy key")
    expect(legacy.getByRole("alert").textContent).toContain("can't be read")
    expect(row("Anthropic").queryByRole("alert")).toBeNull()
    fireEvent.click(legacy.getByRole("button", { name: "Enter again" }))
    expect(input("Key").placeholder).toBe("")
    expect(dialog().getByText("The stored key can't be read. Enter it again.")).toBeTruthy()
    expect(input("Value of variable 1").placeholder).toBe("Enter the value again")
  })

  it("names only the key of a Codex API key provider whose secrets can't be read: it has no variables", async () => {
    const state = seedState(NOW)
    const legacy = state.providers.find((p) => p.name === "Legacy key")!
    state.providers.push({
      ...legacy,
      providerId: "provider-codex-lost",
      name: "Codex lost",
      credential: "codex_api_key",
      key: "sk-proj-mock-lost-0000-Hq4c",
      opusModel: "",
      env: [],
    })
    await renderProviders(state)
    expect(row("Codex lost").getByRole("alert").textContent).toContain(
      "The stored key can't be read: the server's key file changed.",
    )
    expect(row("Codex lost").getByRole("alert").textContent).not.toContain("variable")
    expect(row("Legacy key").getByRole("alert").textContent).toContain("key and variable values")
  })

  it("needs the key and every value again before saving unreadable secrets", async () => {
    const { state } = await renderProviders()
    fireEvent.click(row("Legacy key").getByRole("button", { name: "Enter again" }))
    type("Key", "sk-legacy-new-1234")
    await save()
    expect(dialog().getByText("The stored value can't be read. Enter it again, or mark it Empty.")).toBeTruthy()
    expect(stored(state, "Legacy key").secretsUnreadable).toBe(true)
    type("Value of variable 1", "eu-central")
    await save()
    expect(screen.queryByRole("dialog")).toBeNull()
    expect(stored(state, "Legacy key")).toMatchObject({
      key: "sk-legacy-new-1234",
      env: [{ name: "LEGACY_REGION", value: "eu-central" }],
      secretsUnreadable: false,
    })
  })

  it("reads in Chinese", async () => {
    await i18n.changeLanguage("zh-CN")
    await renderProviders()
    expect(section().getByRole("heading", { level: 2, name: "模型提供方" })).toBeTruthy()
    expect(row("Anthropic").getByText("会话 0 / 不限")).toBeTruthy()
    expect(row("Team proxy").getByText("2 个变量")).toBeTruthy()
    expect(row("Anthropic").getByText("密钥 ••••7Qa2")).toBeTruthy()
    expect(row("Legacy key").getByText("没有工作节点使用它")).toBeTruthy()
  })
})

describe("adding a provider", () => {
  it("checks the form before sending, then adds it", async () => {
    const { state } = await renderProviders()
    await chooseAdd("Add model provider")
    await save("Create")
    expect(dialog().getByText("Enter a provider name.")).toBeTruthy()
    expect(dialog().getByText("Enter the key.")).toBeTruthy()

    type("Name", "anthropic")
    expect(dialog().getByText('A provider named "anthropic" already exists.')).toBeTruthy()
    type("Name", "Staging")
    type("Base URL", "https://staging.example.com/anthropic")
    type("Key", "sk-staging-0000-abcd")
    type("Sonnet", "staging sonnet")
    fireEvent.click(dialog().getByRole("button", { name: "Add variable" }))
    type("Name of variable 1", "lower_case")
    type("Value of variable 1", "1")
    fireEvent.change(input("Session limit"), { target: { value: "x" } })
    await save("Create")
    expect(dialog().getByText("Model IDs can't contain spaces or control characters.")).toBeTruthy()
    expect(dialog().getByText("Use upper-case letters, digits and _, not starting with a digit.")).toBeTruthy()
    expect(dialog().getByText("Enter a whole number from 0 to 1024.")).toBeTruthy()

    type("Sonnet", "staging-sonnet")
    type("Name of variable 1", "STAGE")
    type("Session limit", "3")
    await save("Create")
    expect(screen.queryByRole("dialog")).toBeNull()

    const added = stored(state, "Staging")
    expect(added).toMatchObject({
      baseUrl: "https://staging.example.com/anthropic",
      key: "sk-staging-0000-abcd",
      sonnetModel: "staging-sonnet",
      env: [{ name: "STAGE", value: "1" }],
      maxSessions: 3,
    })
    // No worker uses a new provider until one is chosen for it.
    expect(row("Staging").getByText("No worker uses it")).toBeTruthy()
    expect(row("Staging").getByText("Key ••••abcd")).toBeTruthy()
  })

})

describe("the agent of a provider", () => {
  const agents = () => dialog().getByRole("radiogroup", { name: "Agent" })
  const agent = (name: string) => within(agents()).getByRole("radio", { name })
  const checked = () => within(agents()).getByRole("radio", { checked: true })
  /** The form's fields show: a textbox finds no hidden element. */
  const fieldsShown = () => dialog().queryByRole("textbox", { name: "Name" }) !== null
  const createButton = () => dialog().getByRole("button", { name: "Create" }) as HTMLButtonElement
  /** What an element's aria-describedby points at, as text. */
  const description = (element: HTMLElement) =>
    (element.getAttribute("aria-describedby") ?? "")
      .split(" ")
      .map((id) => document.getElementById(id)?.textContent ?? "")
      .join(" ")

  it("starts at Claude Code; opencode says it isn't available yet", async () => {
    const { state } = await renderProviders()
    const before = state.providers.length
    await chooseAdd("Add model provider")
    expect(within(agents()).getAllByRole("radio").map((r) => r.textContent)).toEqual(["Claude Code", "Codex", "opencode"])
    expect(checked().textContent).toBe("Claude Code")
    // The marks are decorative: each option is named by its text alone.
    for (const radio of within(agents()).getAllByRole("radio")) {
      expect(radio.querySelector("[data-agent-mark]")?.getAttribute("aria-hidden")).toBe("true")
    }
    expect(fieldsShown()).toBe(true)
    expect(agent("Claude Code").getAttribute("aria-describedby")).toBeNull()
    // A complete Claude Code provider, which could be created as it is.
    type("Name", "Staging")
    type("Key", "sk-staging-0000")

    // Codex has fields of its own: the name carries over.
    fireEvent.click(agent("Codex"))
    expect(checked().textContent).toBe("Codex")
    expect(fieldsShown()).toBe(true)
    expect(input("Name").value).toBe("Staging")
    expect(createButton().disabled).toBe(false)

    for (const name of ["opencode"]) {
      fireEvent.click(agent(name))
      expect(checked().textContent).toBe(name)
      expect(fieldsShown()).toBe(false)
      expect(dialog().queryByRole("checkbox")).toBeNull()
      // The body says why, and the chosen option and the button point at it.
      const message = `Providers for ${name} aren't available yet.`
      expect(dialog().getByText(message)).toBeTruthy()
      expect(description(agent(name))).toBe(message)
      expect(description(createButton())).toBe(message)
      expect(createButton().disabled).toBe(true)
      // Neither the button nor a submit (as Enter in the form makes) creates it.
      fireEvent.click(createButton())
      fireEvent.submit(createButton().closest("form")!)
      await advance(50)
      expect(state.providers.length).toBe(before)
      expect(screen.getByRole("dialog")).toBeTruthy()
    }

    // Back at Claude Code, the fields are as they were left.
    fireEvent.click(agent("Claude Code"))
    expect(fieldsShown()).toBe(true)
    expect(input("Name").value).toBe("Staging")
    expect(dialog().queryByText(/aren't available yet/)).toBeNull()
    expect(createButton().disabled).toBe(false)
    await save("Create")
    expect(screen.queryByRole("dialog")).toBeNull()
    expect(stored(state, "Staging")).toBeTruthy()
  })

  it("is one radio group for the keyboard", async () => {
    /** A key pressed and released, with the focus moves it makes in between. */
    const press = async (target: HTMLElement, key: string) => {
      fireEvent.keyDown(target, { key })
      await advance(0)
      fireEvent.keyUp(target, { key })
    }
    await renderProviders()
    await chooseAdd("Add model provider")
    // The form starts at the name, below the choice.
    expect(document.activeElement).toBe(input("Name"))
    // Leaving the empty name for the choice isn't an error yet. Tabbing
    // into the group lands on the chosen option.
    fireEvent.blur(input("Name"))
    agents().focus()
    await advance(0)
    expect(document.activeElement).toBe(agent("Claude Code"))
    expect(dialog().queryByText("Enter a provider name.")).toBeNull()
    await press(agent("Claude Code"), "ArrowRight")
    expect(document.activeElement).toBe(agent("Codex"))
    expect(checked().textContent).toBe("Codex")
    expect(fieldsShown()).toBe(true)

    await press(agent("Codex"), "ArrowRight")
    expect(checked().textContent).toBe("opencode")
    expect(fieldsShown()).toBe(false)
    // It wraps around.
    await press(agent("opencode"), "ArrowRight")
    expect(checked().textContent).toBe("Claude Code")
    await press(agent("Claude Code"), "ArrowLeft")
    expect(document.activeElement).toBe(agent("opencode"))
    expect(checked().textContent).toBe("opencode")
    // Up and down move too.
    await press(agent("opencode"), "ArrowUp")
    expect(checked().textContent).toBe("Codex")
    await press(agent("Codex"), "ArrowDown")
    expect(checked().textContent).toBe("opencode")
    // Only the chosen option is in the tab order.
    expect(within(agents()).getAllByRole("radio").map((r) => r.tabIndex)).toEqual([-1, -1, 0])

    // Enter selects the focused option, and doesn't submit the form.
    agent("Claude Code").focus()
    await press(agent("Claude Code"), "Enter")
    await advance(50)
    expect(checked().textContent).toBe("Claude Code")
    expect(fieldsShown()).toBe(true)
    expect(dialog().queryByText("Enter a provider name.")).toBeNull()
    // Space is each option's own activation as a button, which happy-dom
    // doesn't emulate.
  })

  it("can't change while the provider is being created", async () => {
    let release = () => {}
    const { state } = await renderProviders(seedState(NOW), (real) => ({
      createProvider: (req) => new Promise((resolve) => (release = () => resolve(real.createProvider(req)))),
    }))
    await chooseAdd("Add model provider")
    type("Name", "Staging")
    type("Key", "sk-staging-0000")
    await save("Create")
    for (const radio of within(agents()).getAllByRole("radio")) expect((radio as HTMLButtonElement).disabled).toBe(true)
    fireEvent.click(agent("Codex"))
    fireEvent.keyDown(agent("Codex"), { key: "Enter" })
    expect(checked().textContent).toBe("Claude Code")
    expect(fieldsShown()).toBe(true)
    release()
    await advance(50)
    expect(screen.queryByRole("dialog")).toBeNull()
    expect(stored(state, "Staging")).toBeTruthy()
  })

  it("keeps a saved provider on Claude Code", async () => {
    await renderProviders()
    fireEvent.click(row("Team proxy").getByRole("button", { name: "Edit Team proxy" }))
    expect(dialog().queryByRole("radiogroup", { name: "Agent" })).toBeNull()
    expect(dialog().queryByRole("radio", { name: "Claude Code" })).toBeNull()
    const shown = dialog().getByRole("group", { name: "Agent" })
    expect(shown.textContent).toBe("AgentClaude Code")
    expect(fieldsShown()).toBe(true)
    expect((dialog().getByRole("button", { name: "Save" }) as HTMLButtonElement).disabled).toBe(false)
  })

  it("reads in Chinese", async () => {
    await i18n.changeLanguage("zh-CN")
    await renderProviders()
    await chooseAdd("添加模型提供方", "添加")
    expect(checked().textContent).toBe("Claude Code")
    fireEvent.click(agent("Codex"))
    expect(dialog().getByRole("textbox", { name: "名称" })).toBeTruthy()
    expect(within(dialog().getByRole("radiogroup", { name: "凭据" })).getAllByRole("radio").map((r) => r.textContent)).toEqual([
      "OpenAI API 密钥",
      "ChatGPT 登录",
    ])
    fireEvent.click(agent("opencode"))
    expect(dialog().queryByRole("textbox", { name: "名称" })).toBeNull()
    expect((dialog().getByRole("button", { name: "创建" }) as HTMLButtonElement).disabled).toBe(true)
    expect(dialog().getByText("暂不支持为 opencode 添加提供方。")).toBeTruthy()
    expect(description(agent("opencode"))).toBe("暂不支持为 opencode 添加提供方。")
    await i18n.changeLanguage("en")
  })
})

describe("editing a provider", () => {
  it("starts with empty secrets that keep the stored ones", async () => {
    const { state } = await renderProviders()
    fireEvent.click(row("Team proxy").getByRole("button", { name: "Edit Team proxy" }))
    expect(input("Name").value).toBe("Team proxy")
    expect(input("Key").value).toBe("")
    expect(input("Key").placeholder).toBe("Stored: ••••k9Qz")
    expect(dialog().getByText("Leave empty to keep the stored key.")).toBeTruthy()
    expect(input("Name of variable 1").value).toBe("DISABLE_TELEMETRY")
    expect(input("Value of variable 1").value).toBe("")
    expect(input("Value of variable 1").placeholder).toBe("Stored: ••••1")
    expect(input("Value of variable 2").placeholder).toBe("Stored: ••••-web")
    expect(dialog().getByText("Leave a stored value empty to keep it.")).toBeTruthy()
    expect(input("Session limit").value).toBe("2")

    type("Name", "Team proxy 2")
    type("Value of variable 2", "platform-api")
    // A renamed variable is a new one: it needs its value, not an empty one.
    type("Name of variable 1", "NO_TELEMETRY")
    expect(input("Value of variable 1").placeholder).toBe("Value")
    await save()
    expect(dialog().getByText("Enter a value, or mark it Empty.")).toBeTruthy()
    expect(stored(state, "Team proxy").env[0]).toEqual({ name: "DISABLE_TELEMETRY", value: "1" })
    type("Value of variable 1", "1")
    await save()
    expect(screen.queryByRole("dialog")).toBeNull()
    expect(stored(state, "Team proxy 2")).toMatchObject({
      key: "mock-proxy-token-k9Qz",
      env: [
        { name: "NO_TELEMETRY", value: "1" },
        { name: "PROXY_TEAM", value: "platform-api" },
      ],
    })
  })

  it("saves an empty value only when chosen on purpose", async () => {
    const { state } = await renderProviders()
    await chooseAdd("Add model provider")
    type("Name", "Staging")
    type("Key", "sk-staging-0000")
    fireEvent.click(dialog().getByRole("button", { name: "Add variable" }))
    type("Name of variable 1", "FOO")
    await save("Create")
    expect(dialog().getByText("Enter a value, or mark it Empty.")).toBeTruthy()
    const empty = dialog().getByRole("button", { name: "Empty value for variable 1" })
    expect(empty.getAttribute("aria-pressed")).toBe("false")
    fireEvent.click(empty)
    expect(empty.getAttribute("aria-pressed")).toBe("true")
    expect(input("Value of variable 1").placeholder).toBe("Empty value")
    expect(dialog().queryByText("Enter a value, or mark it Empty.")).toBeNull()
    await save("Create")
    expect(screen.queryByRole("dialog")).toBeNull()
    expect(stored(state, "Staging").env).toEqual([{ name: "FOO", value: "" }])
  })

  it("masks secrets without making them a login password, and shows them on request", async () => {
    await renderProviders()
    fireEvent.click(row("Team proxy").getByRole("button", { name: "Edit Team proxy" }))
    const secrets = [input("Key"), input("Value of variable 1"), input("Value of variable 2")]
    for (const field of secrets) {
      expect(field.type).toBe("text")
      expect(field.getAttribute("autocomplete")).toBe("off")
      expect(field.hasAttribute("data-1p-ignore")).toBe(true)
      expect(field.getAttribute("data-lpignore")).toBe("true")
      expect(field.hasAttribute("data-secret-masked")).toBe(true)
    }
    expect(screen.getByRole("dialog").querySelector("input[type=password]")).toBeNull()
    const keyGroup = input("Key").closest("[data-slot=input-group]")!
    const toggle = within(keyGroup as HTMLElement).getByRole("button", { name: "Show secret" })
    fireEvent.click(toggle)
    expect(input("Key").hasAttribute("data-secret-masked")).toBe(false)
    expect(toggle.getAttribute("aria-pressed")).toBe("true")
    // One announcement of the state: the name stays.
    expect(toggle.getAttribute("aria-label")).toBe("Show secret")
    fireEvent.click(toggle)
    expect(toggle.getAttribute("aria-pressed")).toBe("false")
    expect(input("Key").hasAttribute("data-secret-masked")).toBe(true)
    for (const field of secrets) {
      expect([field.getAttribute("autocapitalize"), field.getAttribute("autocorrect"), field.getAttribute("spellcheck")]).toEqual([
        "off",
        "off",
        "false",
      ])
    }
    // Only that field.
    expect(input("Value of variable 1").hasAttribute("data-secret-masked")).toBe(true)
  })

  it("keeps no secret in the mutation cache once saved", async () => {
    const { queryClient } = await renderProviders()
    await chooseAdd("Add model provider")
    type("Name", "Staging")
    type("Key", "sk-staging-secret-0000")
    await save("Create")
    expect(screen.queryByRole("dialog")).toBeNull()
    await advance(50)
    expect(JSON.stringify(queryClient.getMutationCache().getAll().map((m) => m.state.variables))).not.toContain(
      "sk-staging-secret",
    )
  })

  it("asks for a scheme it doesn't know instead of changing it", async () => {
    const { state } = await renderProviders(seedState(NOW), (real) => ({
      listProviders: async () =>
        (await real.listProviders()).map((p) => (p.name === "Team proxy" ? { ...p, scheme: "unspecified" as const } : p)),
    }))
    expect(row("Team proxy").getByText("Unknown scheme")).toBeTruthy()
    fireEvent.click(row("Team proxy").getByRole("button", { name: "Edit Team proxy" }))
    expect(dialog().getByRole("combobox", { name: "Authentication" }).textContent).toBe("Choose")
    type("Name", "Proxy")
    await save()
    expect(dialog().getByText("Choose how the key is sent.")).toBeTruthy()
    expect(stored(state, "Team proxy")).toBeTruthy()
  })

  it("puts the server's field violations on the fields", async () => {
    await renderProviders(seedState(NOW), () => ({
      updateProvider: () => Promise.reject(new ApiError("invalid_argument", "server text", "env[1].name")),
    }))
    fireEvent.click(row("Team proxy").getByRole("button", { name: "Edit Team proxy" }))
    type("Name", "Proxy")
    await save()
    const name2 = input("Name of variable 2")
    expect(name2.getAttribute("aria-invalid")).toBe("true")
    expect(dialog().getByText("This name can't be used.")).toBeTruthy()
    expect(document.body.textContent).not.toContain("server text")
    // Editing that row takes its error away.
    type("Name of variable 2", "PROXY_GROUP")
    expect(dialog().queryByText("This name can't be used.")).toBeNull()
  })

  it("says so when the provider changed elsewhere, and reloads it", async () => {
    const { backend } = await renderProviders()
    fireEvent.click(row("Team proxy").getByRole("button", { name: "Edit Team proxy" }))
    type("Session limit", "5")

    // Another tab renames it meanwhile.
    vi.setSystemTime(NOW + 60_000)
    const elsewhere = backend.client.modelProviders.getProvider({ providerId: "provider-proxy" }).then((p) =>
      backend.client.modelProviders.updateProvider({
        ...p,
        scheme: "bearer",
        key: "",
        token: "",
        env: p.env.map((v) => ({ name: v.name })),
        name: "Shared proxy",
      }),
    )
    await advance(50)
    await elsewhere

    await save()
    expect(dialog().getByRole("alert").textContent).toContain("This provider was changed elsewhere.")
    expect(dialog().getByRole("button", { name: "Save" }).hasAttribute("disabled")).toBe(true)
    fireEvent.click(dialog().getByRole("button", { name: "Discard edits and reload" }))
    await advance(50)
    expect(input("Name").value).toBe("Shared proxy")
    expect(input("Session limit").value).toBe("2")
    type("Session limit", "5")
    await save()
    expect(screen.queryByRole("dialog")).toBeNull()
    expect(row("Shared proxy").getByText("Sessions 1 / 5")).toBeTruthy()
  })
})

describe("deleting a provider", () => {
  it("asks first, and names the workers that use it, which need another provider first", async () => {
    const state = seedState(NOW)
    state.workers.find((w) => w.name === "eric-win")!.agents[0].providerId = "provider-anthropic"
    await renderProviders(state)
    fireEvent.click(row("Anthropic").getByRole("button", { name: "Delete Anthropic" }))
    const confirm = within(screen.getByRole("dialog", { name: "Delete Anthropic?" }))
    expect(confirm.getByText("Its key and variable values are deleted. A provider that workers use can't be deleted.")).toBeTruthy()
    fireEvent.click(confirm.getByRole("button", { name: "Delete" }))
    await advance(50)
    expect(confirm.getByRole("alert").textContent).toBe(
      "eric-mbp, eric-win use this provider. Choose another provider for them on their Claude Code chips first.",
    )
    expect(state.providers.some((p) => p.providerId === "provider-anthropic")).toBe(true)
  })

  it("names the workers that use it as the lists say after the refusal, not when the dialog opened", async () => {
    const state = seedState(NOW)
    // The list takes a while to answer.
    await renderProviders(state, (real) => ({
      listProviders: async () => {
        await new Promise((resolve) => setTimeout(resolve, 20))
        return real.listProviders()
      },
    }))
    fireEvent.click(row("Legacy key").getByRole("button", { name: "Delete Legacy key" }))
    const confirm = within(screen.getByRole("dialog", { name: "Delete Legacy key?" }))
    // Meanwhile, elsewhere: eric-win's worker takes the provider no worker used.
    state.workers.find((w) => w.name === "eric-win")!.agents[0].providerId = "provider-legacy"
    fireEvent.click(confirm.getByRole("button", { name: "Delete" }))
    // From the first moment it shows.
    for (let ms = 0; ms < 100 && !confirm.queryByRole("alert"); ms++) await advance(1)
    expect(confirm.getByRole("alert").textContent).toBe(
      "eric-win uses this provider. Choose another provider for it on its Claude Code chip first.",
    )
  })

  it("says why it can't while sessions still run with it, and deletes it after", async () => {
    const state = seedState(NOW)
    state.workers.find((w) => w.workerId === "worker-devbox")!.agents[0].providerId = "provider-anthropic"
    const session = state.sessions.find((s) => s.state !== "read_only")!
    Object.assign(session, { leased: true, leaseProviderId: "provider-proxy" })
    await renderProviders(state)
    fireEvent.click(row("Team proxy").getByRole("button", { name: "Delete Team proxy" }))
    const confirm = within(screen.getByRole("dialog", { name: "Delete Team proxy?" }))
    fireEvent.click(confirm.getByRole("button", { name: "Delete" }))
    await advance(50)
    expect(confirm.getByRole("alert").textContent).toBe(
      "Sessions are still running with this provider. Try again once they have stopped.",
    )
    expect(state.providers.some((p) => p.providerId === "provider-proxy")).toBe(true)

    session.leased = false
    fireEvent.click(confirm.getByRole("button", { name: "Delete" }))
    await advance(50)
    expect(screen.queryByRole("dialog")).toBeNull()
    expect(section().queryByText("Team proxy")).toBeNull()
  })

  it("names the one worker in Chinese", async () => {
    await i18n.changeLanguage("zh-CN")
    await renderProviders()
    fireEvent.click(row("Team proxy").getByRole("button", { name: "删除 Team proxy" }))
    const confirm = within(screen.getByRole("dialog"))
    fireEvent.click(confirm.getByRole("button", { name: "删除" }))
    await advance(50)
    expect(confirm.getByRole("alert").textContent).toBe(
      "devbox 正在使用此提供方。请先在其 Claude Code 小卡片上另选提供方。",
    )
  })
})

describe("an OAuth token provider", () => {
  const credentials = () => dialog().getByRole("radiogroup", { name: "Credential" })
  const credential = (name: "API endpoint" | "OAuth token") => within(credentials()).getByRole("radio", { name })
  const MINUTE = 60_000
  const HOUR = 60 * MINUTE
  const DAY = 24 * HOUR
  /** The usage windows of a row, as their text and tone. */
  const windows = (name: string, label = "Usage") =>
    within(row(name).getByRole("list", { name: label }))
      .getAllByRole("listitem")
      .map((li) => [li.textContent, li.dataset.tone])

  it("shows its token's last four in place of an endpoint and key, and its usage as bars", async () => {
    await renderProviders()
    const max = row("Claude Max")
    expect(max.getByText("OAuth token ••••c3Xe")).toBeTruthy()
    expect(max.queryByText("Default endpoint")).toBeNull()
    expect(max.queryByText(/^Key /)).toBeNull()
    expect(max.queryByText("x-api-key")).toBeNull()
    expect(max.getAllByRole("listitem").at(-1)!.dataset.workerModels).toBe("cloud-runner")
    // Known windows in the CLI's order; the weekly Opus one is past its reset, the unknown name is left out.
    expect(windows("Claude Max")).toEqual([
      ["5-hour41%Resets in 2 hours", "neutral"],
      [`Weekly80% Near its limitResets ${formatClock(NOW + 3 * DAY + 5 * HOUR, NOW)}`, "warning"],
      ["Weekly · OpusReset", "neutral"],
    ])
    const opus = row("Claude Max").getByText("Reset").closest("li")!
    // Past its reset: an empty bar.
    expect((opus.querySelector("[aria-hidden] > span") as HTMLElement).style.width).toBe("0%")
    // Each window's hover text ends with when the usage was reported.
    const reported = `Usage as reported ${formatTimeAgo(NOW - 12 * MINUTE, NOW)}`
    expect(opus.title).toBe(
      `Reset since it was last reported; the new usage is known once a session runs with this provider.\n${reported}`,
    )
    const five = row("Claude Max").getByText("5-hour").closest("li")!
    expect(five.title).toBe(`Resets ${formatDateTime(NOW + 2 * HOUR + 14 * MINUTE)}\n${reported}`)
    expect(document.body.textContent).not.toContain("not-a-real-token")
  })

  it("turns a window reset once its reset time passes, leaving the others", async () => {
    // A 5-hour window that resets in minutes: hours of the page's polls
    // would take far longer to run, and the reset is the same.
    const state = seedState(NOW)
    stored(state, "Claude Max").usage!.windows[0]!.resetsAtUnixMs = NOW + 2 * MINUTE
    await renderProviders(state)
    expect(windows("Claude Max")[0]![0]).toBe("5-hour41%Resets in 2 minutes")
    await advance(2 * MINUTE + 30_000)
    expect(windows("Claude Max").map(([text]) => text)).toEqual([
      "5-hourReset",
      `Weekly80% Near its limitResets ${formatClock(NOW + 3 * DAY + 5 * HOUR, NOW + 3 * MINUTE)}`,
      "Weekly · OpusReset",
    ])
  })

  it("labels a per-model window with the model its provider offers, else another provider's name for it, else its match, or as one model's", async () => {
    const state = seedState(NOW)
    addModelWindows(state, NOW)
    await renderProviders(state)
    const week = formatClock(NOW + 3 * DAY + 5 * HOUR, NOW)
    // cloud-runner offers claude-fable-5-2 (Fable 5.2) with Claude Max; the other window has no model match.
    expect(windows("Claude Max").slice(3)).toEqual([
      [`Weekly · Fable 5.235%Resets ${week}`, "neutral"],
      [`Weekly · one model12%Resets ${week}`, "neutral"],
    ])
    cleanup()
    // Claude Max offers no matching model, another provider does: its name there; past its reset, reset.
    const elsewhere = seedState(NOW)
    addModelWindows(elsewhere, NOW, { name: "model_gpt_6_2_sol", modelMatch: "gpt-6.2-sol", resetsAtUnixMs: NOW - HOUR })
    await renderProviders(elsewhere)
    expect(windows("Claude Max")[3]).toEqual(["Weekly · GPT-6.2 SolReset", "neutral"])
    cleanup()
    // No provider knows the model: the match as it is.
    const unknown = seedState(NOW)
    addModelWindows(unknown, NOW, { name: "model_claude_mythos_1", modelMatch: "claude-mythos-1" })
    await renderProviders(unknown)
    expect(windows("Claude Max")[3]).toEqual([`Weekly · claude-mythos-135%Resets ${week}`, "neutral"])
  })

  it("paints a warning amber and a refusal red, in the bar and the percentage", async () => {
    const state = seedState(NOW)
    const max = stored(state, "Claude Max")
    max.usage!.windows[0] = { ...max.usage!.windows[0], utilization: 1, status: "rejected" }
    await renderProviders(state)
    const parts = (name: string) => {
      const li = row("Claude Max").getByText(name).closest("li")!
      return { bar: li.querySelector("[aria-hidden] > span")!.className, percent: li.querySelector(".tabular-nums")!.className }
    }
    expect(parts("Weekly").bar).toContain("bg-amber-500")
    expect(parts("Weekly").percent).toContain("text-amber-700")
    expect(parts("5-hour").bar).toContain("bg-destructive")
    expect(parts("5-hour").percent).toContain("text-destructive")
    max.usage!.windows[0].status = "allowed"
    max.usage!.windows[0].utilization = 0.41
    await advance(60_000)
    expect(parts("5-hour").bar).toContain("bg-foreground/50")
    expect(parts("5-hour").percent).not.toMatch(/amber|destructive/)
  })

  it("shows a reset's time once the relative phrase would say a day, to the minute", async () => {
    const state = seedState(NOW)
    const [five, week] = stored(state, "Claude Max").usage!.windows
    // 23 h 58 min 30 s away: still "in 23 hours". 23 h 59 min 30 s: a day by
    // the phrase's rounding, so the time.
    five.resetsAtUnixMs = NOW + 23 * HOUR + 58 * MINUTE + 30_000
    week.resetsAtUnixMs = NOW + 23 * HOUR + 59 * MINUTE + 30_000
    await renderProviders(state)
    expect(windows("Claude Max").map(([text]) => text)).toEqual([
      "5-hour41%Resets in 23 hours",
      `Weekly80% Near its limitResets ${formatClock(week.resetsAtUnixMs, NOW)}`,
      "Weekly · OpusReset",
    ])
  })

  it("colours a refused window red and shows nothing for usage without known windows", async () => {
    const state = seedState(NOW)
    const max = stored(state, "Claude Max")
    max.usage!.windows[0] = { ...max.usage!.windows[0], utilization: 1, status: "rejected" }
    stored(state, "Anthropic").usage = {
      observedAtUnixMs: NOW,
      windows: [{ name: "seven_day_oauth_apps", utilization: 0.5, resetsAtUnixMs: NOW + DAY, status: "allowed" }],
    }
    await renderProviders(state)
    expect(windows("Claude Max")[0]).toEqual(["5-hour100% Limit reachedResets in 2 hours", "danger"])
    expect(row("Anthropic").queryByRole("list", { name: "Usage" })).toBeNull()
  })

  it("reads in Chinese", async () => {
    await i18n.changeLanguage("zh-CN")
    await renderProviders()
    expect(row("Claude Max").getByText("OAuth 令牌 ••••c3Xe")).toBeTruthy()
    expect(windows("Claude Max", "用量").map(([text]) => text)).toEqual([
      "5 小时41%2 小时后重置",
      `每周80% 接近上限${formatClock(NOW + 3 * DAY + 5 * HOUR, NOW, "zh-CN")} 重置`,
      "每周 · Opus已重置",
    ])
  })

  it("is added with a token from claude setup-token, without an endpoint or models", async () => {
    const { state } = await renderProviders()
    await chooseAdd("Add model provider")
    expect(within(credentials()).getByRole("radio", { checked: true }).textContent).toBe("API endpoint")
    type("Base URL", "https://left.example.com")
    fireEvent.click(credential("OAuth token"))
    expect(dialog().queryByLabelText("Base URL")).toBeNull()
    expect(dialog().queryByLabelText("Sonnet")).toBeNull()
    expect(dialog().queryByRole("combobox", { name: "Authentication" })).toBeNull()
    const token = input("Token")
    expect(token.hasAttribute("data-secret-masked")).toBe(true)
    expect(dialog().getByText("claude setup-token", { selector: "code" })).toBeTruthy()
    expect(token.getAttribute("aria-describedby")).toBe("provider-token-help")
    expect(document.getElementById("provider-token-help")!.textContent).toBe(
      "Paste the token that claude setup-token prints for your Claude subscription.",
    )
    expect(input("Session limit")).toBeTruthy()
    expect(dialog().getByRole("button", { name: "Add variable" })).toBeTruthy()

    type("Name", "Subscription")
    await save("Create")
    expect(dialog().getByText("Enter the token.")).toBeTruthy()
    expect(token.getAttribute("aria-invalid")).toBe("true")
    type("Token", "sk-ant-oat01-new-abcd")
    await save("Create")
    expect(screen.queryByRole("dialog")).toBeNull()
    expect(stored(state, "Subscription")).toMatchObject({ credential: "oauth", token: "sk-ant-oat01-new-abcd", baseUrl: "", key: "" })
    expect(row("Subscription").getByText("OAuth token ••••abcd")).toBeTruthy()
  })

  it("is chosen with Enter too, which doesn't submit the form", async () => {
    const { state } = await renderProviders()
    const before = state.providers.length
    await chooseAdd("Add model provider")
    type("Name", "Subscription")
    credential("OAuth token").focus()
    fireEvent.keyDown(credential("OAuth token"), { key: "Enter" })
    await advance(50)
    expect(credential("OAuth token").getAttribute("aria-checked")).toBe("true")
    expect(input("Token")).toBeTruthy()
    expect(screen.getByRole("dialog")).toBeTruthy()
    expect(dialog().queryByText("Enter the token.")).toBeNull()
    expect(state.providers.length).toBe(before)
  })

  it("says its token goes when it is deleted", async () => {
    await renderProviders()
    fireEvent.click(row("Claude Max").getByRole("button", { name: "Delete Claude Max" }))
    const confirm = within(screen.getByRole("dialog", { name: "Delete Claude Max?" }))
    expect(confirm.getByText("Its token and variable values are deleted. A provider that workers use can't be deleted.")).toBeTruthy()
  })

  it("keeps its stored token when editing leaves it empty", async () => {
    const { state } = await renderProviders()
    fireEvent.click(row("Claude Max").getByRole("button", { name: "Edit Claude Max" }))
    expect(credential("OAuth token").getAttribute("aria-checked")).toBe("true")
    expect(input("Token").value).toBe("")
    expect(input("Token").placeholder).toBe("Stored: ••••c3Xe")
    expect(dialog().getByText("Leave empty to keep the stored token.")).toBeTruthy()
    type("Name", "Claude Max 2")
    await save()
    expect(screen.queryByRole("dialog")).toBeNull()
    expect(stored(state, "Claude Max 2")).toMatchObject({ credential: "oauth", token: "sk-ant-oat01-mock-not-a-real-token-c3Xe" })
  })

  it("switches kind only with the other kind's secret, both ways", async () => {
    const { state } = await renderProviders()
    fireEvent.click(row("Claude Max").getByRole("button", { name: "Edit Claude Max" }))
    fireEvent.click(credential("API endpoint"))
    // The server returns an OAuth provider without an endpoint: the endpoint
    // starts as a new provider's, with a scheme chosen.
    expect(input("Base URL").value).toBe("")
    expect(dialog().getByRole("combobox", { name: "Authentication" }).textContent).toBe("API key (x-api-key)")
    expect(input("Key").placeholder).toBe("")
    expect(dialog().getByText("Switching to an API endpoint needs its key.")).toBeTruthy()
    await save()
    expect(dialog().getByText("Enter the key.")).toBeTruthy()
    expect(stored(state, "Claude Max").credential).toBe("oauth")
    type("Key", "sk-ant-api-0000-wxyz")
    await save()
    expect(screen.queryByRole("dialog")).toBeNull()
    expect(stored(state, "Claude Max")).toMatchObject({ credential: "api", key: "sk-ant-api-0000-wxyz", token: "" })
    expect(row("Claude Max").getByText("Key ••••wxyz")).toBeTruthy()

    fireEvent.click(row("Anthropic").getByRole("button", { name: "Edit Anthropic" }))
    fireEvent.click(credential("OAuth token"))
    expect(dialog().getByText("Switching to an OAuth token needs the token.")).toBeTruthy()
    await save()
    expect(dialog().getByText("Enter the token.")).toBeTruthy()
    type("Token", "sk-ant-oat01-0000-efgh")
    await save()
    expect(screen.queryByRole("dialog")).toBeNull()
    expect(stored(state, "Anthropic")).toMatchObject({ credential: "oauth", token: "sk-ant-oat01-0000-efgh", key: "" })
  })

  it("puts the server's token and credential violations on their fields", async () => {
    let field = "oauth.token"
    await renderProviders(seedState(NOW), () => ({
      updateProvider: () => Promise.reject(new ApiError("invalid_argument", "server text", field)),
    }))
    fireEvent.click(row("Claude Max").getByRole("button", { name: "Edit Claude Max" }))
    type("Token", "sk-ant-oat01-0000")
    await save()
    expect(dialog().getByText("This token can't be used.")).toBeTruthy()
    expect(input("Token").getAttribute("aria-invalid")).toBe("true")
    expect(document.body.textContent).not.toContain("server text")
    // Editing the token takes its error away.
    type("Token", "sk-ant-oat01-0001")
    expect(dialog().queryByText("This token can't be used.")).toBeNull()

    field = "credential"
    await save()
    expect(credentials().getAttribute("aria-invalid")).toBe("true")
    expect(dialog().getByText("Choose an API endpoint or an OAuth token.")).toBeTruthy()
    // The group and each option are described by the error.
    for (const element of [credentials(), credential("API endpoint"), credential("OAuth token")]) {
      expect(document.getElementById(element.getAttribute("aria-describedby") ?? "")?.textContent).toBe(
        "Choose an API endpoint or an OAuth token.",
      )
    }
    fireEvent.click(credential("API endpoint"))
    expect(dialog().queryByText("Choose an API endpoint or an OAuth token.")).toBeNull()
  })
})
