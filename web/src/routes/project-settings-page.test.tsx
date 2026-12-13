// @vitest-environment happy-dom
import { act, cleanup, fireEvent, screen, within } from "@testing-library/react"
import { createMemoryRouter, RouterProvider } from "react-router"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { ApiError } from "@/api/errors"
import { seedState, type MockState } from "@/api/mock/state"
import { queryKeys } from "@/api/query-client"
import type { CircusClient, ProjectService } from "@/api/types"
import { SidebarProvider } from "@/components/ui/sidebar"
import { i18n } from "@/i18n/i18n"
import { PROJECTS_WAITING_INTERVAL_MS } from "@/api/hooks"
import { NOTICE_FOLD_MS, NOTICE_VISIBLE_MS } from "@/components/notices"
import { advance, renderWithBackend } from "@/test/render"
import { withDefaultProject } from "@/test/workspace-state"

import { ProjectSettingsPage } from "./project-settings-page"

async function renderSettings(
  projectId: string,
  state: MockState = seedState(),
  wrapClient?: (client: CircusClient) => CircusClient,
) {
  const router = createMemoryRouter(
    [
      {
        path: "/p/:projectId/settings",
        element: (
          <SidebarProvider>
            <ProjectSettingsPage />
          </SidebarProvider>
        ),
      },
      { path: "*", element: null },
    ],
    { initialEntries: [`/p/${projectId}/settings`] },
  )
  const result = await renderWithBackend(<RouterProvider router={router} />, { state, wrapClient })
  await advance(50)
  return { ...result, router }
}

/** Runs a mock call to completion: its latency is a (fake) timer. */
async function settle<T>(promise: Promise<T>): Promise<T> {
  await advance(0)
  return promise
}

const nameInput = () => screen.getByRole<HTMLInputElement>("textbox", { name: "Name" })
const save = () => screen.getByRole("button", { name: "Save" })

/** A stored location bound to the seed device of that name (or to none). */
const at = (device: string, path: string) => ({ device, path, deviceId: `device-${device}` })

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(Date.parse("2026-11-17T12:00:00Z"))
})
afterEach(async () => {
  cleanup()
  vi.useRealTimers()
  vi.restoreAllMocks()
  await i18n.changeLanguage("en")
})

describe("saving a project changed elsewhere", () => {
  it("says so, and reloads after confirming that edits are discarded", async () => {
    const { backend } = await renderSettings("circus")
    expect(nameInput().value).toBe("circus")

    // Another tab renames the project; this page still has the old version.
    vi.setSystemTime(Date.parse("2026-11-17T12:01:00Z"))
    await settle(backend.client.projects.updateProject({ projectId: "circus", name: "circus-ng" }))

    fireEvent.change(nameInput(), { target: { value: "circus-web" } })
    fireEvent.click(save())
    await advance(50)
    const alert = screen.getByRole("alert")
    expect(alert.textContent).toContain("This project was changed elsewhere.")
    // Nothing was overwritten.
    expect((await settle(backend.client.projects.getProject({ projectId: "circus" }))).name).toBe("circus-ng")

    fireEvent.click(within(alert).getByRole("button", { name: "Reload" }))
    await advance(0)
    const dialog = screen.getByRole("dialog", { name: "Discard your changes?" })
    // Cancel keeps the edit.
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }))
    await advance(300)
    expect(nameInput().value).toBe("circus-web")

    fireEvent.click(within(screen.getByRole("alert")).getByRole("button", { name: "Reload" }))
    await advance(0)
    fireEvent.click(screen.getByRole("button", { name: "Discard and reload" }))
    await advance(50)
    expect(nameInput().value).toBe("circus-ng")
    expect(screen.queryByText("This project was changed elsewhere.")).toBeNull()

    // A save from the reloaded form goes through.
    fireEvent.change(nameInput(), { target: { value: "circus-web" } })
    fireEvent.click(save())
    await advance(50)
    expect((await settle(backend.client.projects.getProject({ projectId: "circus" }))).name).toBe("circus-web")
    expect(screen.queryByRole("alert")).toBeNull()
  })

  it("reloads without asking when nothing is left to lose", async () => {
    const { backend } = await renderSettings("circus")
    await settle(backend.client.projects.updateProject({ projectId: "circus", repoUrl: "git@github.com:o/c.git" }))
    fireEvent.change(nameInput(), { target: { value: "circus-web" } })
    fireEvent.click(save())
    await advance(50)
    // Undoing the edit leaves the form as it was loaded.
    fireEvent.change(nameInput(), { target: { value: "circus" } })
    fireEvent.click(within(screen.getByRole("alert")).getByRole("button", { name: "Reload" }))
    await advance(50)
    expect(screen.queryByRole("dialog")).toBeNull()
    expect(screen.getByRole<HTMLInputElement>("textbox", { name: /Repository URL/ }).value).toBe(
      "git@github.com:o/c.git",
    )
  })

  it("follows changes made elsewhere while the form is untouched", async () => {
    const { backend, queryClient } = await renderSettings("circus")
    await settle(backend.client.projects.updateProject({ projectId: "circus", name: "renamed" }))
    void queryClient.invalidateQueries()
    await advance(50)
    expect(nameInput().value).toBe("renamed")
  })
})

describe("locations", () => {
  it("shows the default directory and a removed device", async () => {
    const state = seedState()
    const circus = state.projects.find((p) => p.projectId === "circus")!
    circus.locations = [
      at("devbox", ""),
      at("gone-box", "/srv/circus"),
    ]
    await renderSettings("circus", state)
    const path = screen.getByRole<HTMLInputElement>("textbox", { name: "Path for location 1" })
    expect(path.value).toBe("")
    expect(path.placeholder).toBe("~/circus/projects/circus")
    expect(screen.getByText("default")).toBeTruthy()
    expect(screen.getByRole("combobox", { name: "Device for location 2" }).textContent).toContain("removed")

    // Renaming doesn't need the removed device fixed: unchanged locations aren't sent.
    fireEvent.change(nameInput(), { target: { value: "circus2" } })
    fireEvent.click(save())
    await advance(50)
    expect(circus.name).toBe("circus2")
    expect(circus.locations).toHaveLength(2)

    // Changing the locations does. The added row goes to a device without
    // a default location yet.
    fireEvent.click(screen.getByRole("button", { name: "Add location" }))
    expect(screen.getByRole("combobox", { name: "Device for location 3" }).textContent).toContain("eric-mbp")
    fireEvent.click(save())
    await advance(50)
    expect(screen.getByText("This device was removed. Choose another device or remove the location.")).toBeTruthy()
    fireEvent.click(screen.getByRole("button", { name: "Remove location 2" }))
    fireEvent.click(save())
    await advance(50)
    expect(circus.locations).toEqual([at("devbox", ""), at("eric-mbp", "")])
  })
})

describe("a location another project uses", () => {
  const noteOf = (n: number) => {
    const path = screen.getByRole("textbox", { name: new RegExp(`^(Path for location ${n}|位置 ${n} 的路径)$`) })
    const id = path.getAttribute("aria-describedby")
    return id ? document.getElementById(id)?.textContent : undefined
  }

  /** The seed, with palace and toolbox also in circus's folder on devbox. */
  function sharedState() {
    const state = seedState()
    for (const id of ["palace", "toolbox"]) {
      state.projects.find((p) => p.projectId === id)!.locations.push(at("devbox", "/home/eric/src/circus"))
    }
    return state
  }

  it("names the other projects under the row, not the one being edited", async () => {
    await renderSettings("circus", sharedState())
    // eric-mbp:/Users/eric/src/circus is circus's own.
    expect(noteOf(1)).toBeUndefined()
    expect(noteOf(2)).toBe("Also used by projects palace and toolbox")
    await i18n.changeLanguage("zh-CN")
    await advance(0)
    expect(noteOf(2)).toBe("项目 palace 和 toolbox 也使用这个位置")
  })

  it("follows the path as it is edited", async () => {
    await renderSettings("palace", sharedState())
    expect(noteOf(3)).toBe("Also used by projects circus and toolbox")
    const path = screen.getByRole("textbox", { name: "Path for location 2" })
    fireEvent.change(path, { target: { value: "/Users/eric/src/circus/" } })
    expect(noteOf(2)).toBe("Also used by project circus")
    fireEvent.change(path, { target: { value: "/Users/eric/src/Circus" } })
    expect(noteOf(2)).toBeUndefined()
    fireEvent.change(path, { target: { value: "" } })
    expect(noteOf(2)).toBeUndefined()
  })
})

describe("a removed device whose name is enrolled again", () => {
  it("is marked as replaced, and saving binds the new device", async () => {
    const state = seedState()
    const circus = state.projects.find((p) => p.projectId === "circus")!
    circus.locations = [at("devbox", "/srv/circus")]
    // devbox was revoked and a new device joined under the same name.
    state.devices.find((d) => d.name === "devbox")!.deviceId = "device-devbox-2"
    const { backend } = await renderSettings("circus", state)
    expect((await settle(backend.client.projects.getProject({ projectId: "circus" }))).locations[0].deviceRevoked).toBe(true)

    const device = screen.getByRole("combobox", { name: "Device for location 1" })
    expect(device.textContent).toContain("devbox")
    expect(device.textContent).toContain("replaced")
    expect(screen.getByText("A new device took this name. Save to use the new device.")).toBeTruthy()
    // Nothing was edited, but there is something to save.
    expect(save().getAttribute("aria-disabled")).toBeNull()
    fireEvent.click(save())
    await advance(50)
    expect(circus.locations).toEqual([{ device: "devbox", path: "/srv/circus", deviceId: "device-devbox-2" }])
    expect((await settle(backend.client.projects.getProject({ projectId: "circus" }))).locations[0].deviceRevoked).toBe(false)
    expect(screen.queryByText("replaced")).toBeNull()
  })
})

describe("a project deleted elsewhere", () => {
  it("leaves the settings when a save finds it gone", async () => {
    const state = seedState()
    const { backend, router } = await renderSettings("toolbox", state)
    await settle(backend.client.projects.deleteProject({ projectId: "toolbox" }))
    fireEvent.change(nameInput(), { target: { value: "toolbox2" } })
    fireEvent.click(save())
    await advance(100)
    expect(router.state.location.pathname).toBe("/")
  })
})

describe("focus", () => {
  it("stays on Save after saving, moves off a refused Save, and lands on the name after a reload", async () => {
    const { backend } = await renderSettings("circus")
    fireEvent.change(nameInput(), { target: { value: "circus-web" } })
    const button = save()
    button.focus()
    fireEvent.click(button)
    // Saving: read-only, not disabled, so nothing loses focus.
    expect(nameInput().readOnly).toBe(true)
    expect(document.activeElement).toBe(button)
    await advance(50)
    expect(nameInput().readOnly).toBe(false)
    expect(document.activeElement).toBe(save())
    expect(save().getAttribute("aria-disabled")).toBe("true")

    await settle(backend.client.projects.updateProject({ projectId: "circus", repoUrl: "git@h:x" }))
    fireEvent.change(nameInput(), { target: { value: "circus-app" } })
    save().focus()
    fireEvent.click(save())
    await advance(50)
    expect(screen.getByRole("alert").textContent).toContain("This project was changed elsewhere.")
    // Save is disabled now; its wrapper, which explains why, has focus.
    expect(document.activeElement).not.toBe(document.body)

    const reload = within(screen.getByRole("alert")).getByRole("button", { name: "Reload" })
    reload.focus()
    fireEvent.click(reload)
    await advance(0)
    fireEvent.click(screen.getByRole("button", { name: "Discard and reload" }))
    await advance(300)
    expect(screen.queryAllByText("This project was changed elsewhere.")).toEqual([])
    expect(document.activeElement).toBe(nameInput())
  })
})

describe("a form that already holds the new values", () => {
  it("takes the new version without a conflict", async () => {
    const { backend, queryClient } = await renderSettings("circus")
    fireEvent.change(nameInput(), { target: { value: "circus-ng" } })
    // Another tab saves the same name.
    await settle(backend.client.projects.updateProject({ projectId: "circus", name: "circus-ng" }))
    void queryClient.invalidateQueries()
    await advance(50)
    expect(nameInput().value).toBe("circus-ng")
    // Saving more on top goes through: the form is on the new version.
    fireEvent.change(screen.getByRole<HTMLInputElement>("textbox", { name: /Repository URL/ }), {
      target: { value: "git@github.com:o/c.git" },
    })
    fireEvent.click(save())
    await advance(50)
    expect(screen.queryByText("This project was changed elsewhere.")).toBeNull()
    const saved = await settle(backend.client.projects.getProject({ projectId: "circus" }))
    expect(saved).toMatchObject({ name: "circus-ng", repoUrl: "git@github.com:o/c.git" })
  })
})

describe("adding a location", () => {
  it("asks for a path, with focus, once every device has a default location", async () => {
    const state = seedState()
    state.projects.find((p) => p.projectId === "circus")!.locations = state.devices.map((d) => at(d.name, ""))
    await renderSettings("circus", state)
    fireEvent.click(screen.getByRole("button", { name: "Add location" }))
    await advance(0)
    const path = screen.getByRole<HTMLInputElement>("textbox", { name: "Path for location 5" })
    expect(document.activeElement).toBe(path)
    expect(path.placeholder).toBe("/home/…")
    expect(screen.getByRole("combobox", { name: "Device for location 5" }).textContent).toContain("devbox")
  })
})

describe("a device removed while the form is open", () => {
  it("refreshes the devices when the server refuses it", async () => {
    const { state } = await renderSettings("circus")
    expect(screen.getByRole("combobox", { name: "Device for location 2" }).textContent).toContain("devbox")
    // devbox is revoked after the devices were loaded.
    state.devices = state.devices.filter((d) => d.name !== "devbox")
    fireEvent.change(screen.getByRole("textbox", { name: "Path for location 2" }), { target: { value: "/srv/c" } })
    fireEvent.click(save())
    await advance(100)
    const device = screen.getByRole("combobox", { name: "Device for location 2" })
    expect(device.textContent).toContain("removed")
    expect(screen.getAllByText("This device was removed. Choose another device or remove the location.").length).toBeGreaterThan(0)
  })
})

describe("discarding and reloading from the keyboard", () => {
  it("puts focus on the name when the dialog closes after the Reload button is gone", async () => {
    // In a browser the dialog closes with an animation, and the reload can
    // finish before it ends; happy-dom has no animations, so the dialog
    // gets one here: Radix then waits for "animationend" to unmount it.
    const real = window.getComputedStyle.bind(window)
    vi.spyOn(window, "getComputedStyle").mockImplementation((element, pseudo) => {
      const style = real(element, pseudo)
      if (element.getAttribute("data-slot") !== "dialog-content") return style
      // Live, like a real computed style: "exit" once the dialog is closing.
      const animationName = () => (element.getAttribute("data-state") === "closed" ? "exit" : "enter")
      return new Proxy(style, {
        get: (target, key) => (key === "animationName" ? animationName() : Reflect.get(target, key)),
      })
    })
    const { backend } = await renderSettings("circus")
    await settle(backend.client.projects.updateProject({ projectId: "circus", repoUrl: "git@h:x" }))
    fireEvent.change(nameInput(), { target: { value: "circus-app" } })
    fireEvent.click(save())
    await advance(50)
    const reload = within(screen.getByRole("alert")).getByRole("button", { name: "Reload" })
    reload.focus()
    fireEvent.keyDown(reload, { key: "Enter" })
    fireEvent.click(reload)
    await advance(0)
    const dialog = screen.getByRole("dialog", { name: "Discard your changes?" })
    const discard = within(dialog).getByRole("button", { name: "Discard and reload" })
    discard.focus()
    fireEvent.keyDown(discard, { key: "Enter" })
    fireEvent.click(discard)
    // The reload finishes while the dialog is still closing.
    await advance(300)
    expect(screen.queryAllByText("This project was changed elsewhere.")).toEqual([])
    expect(dialog.isConnected).toBe(true)
    fireEvent.animationEnd(dialog, { animationName: "exit" })
    await advance(0)
    expect(dialog.isConnected).toBe(false)
    expect(document.activeElement).toBe(nameInput())
  })
})

describe("the repository URL of a location's folder", () => {
  const CIRCUS = "https://github.com/eric/circus.git"
  const PALACE = "https://git.example.com/infra/palace.git"
  const withUrl = (url: string) => {
    const state = seedState()
    state.projects.find((p) => p.projectId === "circus")!.repoUrl = url
    return state
  }
  const repoUrl = () => document.getElementById("project-repo-url") as HTMLInputElement
  // The page's "Saved" note is a status too.
  const note = () => document.getElementById("project-repo-url-remote")!
  const spoken = () => note().querySelector(".sr-only")?.textContent ?? ""
  const path = (n: number) => screen.getByRole<HTMLInputElement>("textbox", { name: `Path for location ${n}` })
  /** Leaves a path field (after typing `value`, if given) for `next`, as focus really moves. */
  async function leavePath(n: number, value?: string, next: () => HTMLElement = nameInput) {
    act(() => path(n).focus())
    if (value !== undefined) fireEvent.change(path(n), { target: { value } })
    act(() => next().focus())
    await advance(50)
  }

  it("is read only when a path is left, and hinted at without overwriting the saved URL", async () => {
    const { backend } = await renderSettings("circus", withUrl("https://example.com/mine.git"))
    const read = vi.spyOn(backend.client.machines, "getGitRemote")
    await advance(1_000)
    expect(read).not.toHaveBeenCalled()
    expect(note().textContent).toBe("")

    await leavePath(2)
    expect(read).toHaveBeenCalledWith({ device: "devbox", path: "/home/eric/src/circus" })
    expect(repoUrl().value).toBe("https://example.com/mine.git")
    expect(note().getAttribute("role")).toBe("status")
    expect(spoken()).toBe(`devbox:/home/eric/src/circus uses ${CIRCUS}`)
    expect(save().getAttribute("aria-disabled")).toBe("true")

    await i18n.changeLanguage("zh-CN")
    expect(spoken()).toBe(`devbox:/home/eric/src/circus 使用 ${CIRCUS}`)
    const use = screen.getByRole("button", { name: "改用此地址" })
    fireEvent.pointerDown(use)
    fireEvent.click(use)
    expect(repoUrl().value).toBe(CIRCUS)
    expect(spoken()).toBe("读取自 devbox:/home/eric/src/circus")
    // Focus stays in the form rather than falling back to the page.
    expect(document.activeElement).toBe(repoUrl())
    expect(screen.getByRole("button", { name: "保存" }).getAttribute("aria-disabled")).toBeNull()
  })

  it("says nothing when the saved URL is the folder's", async () => {
    const { backend } = await renderSettings("circus", withUrl(CIRCUS))
    const read = vi.spyOn(backend.client.machines, "getGitRemote")
    await leavePath(2)
    expect(read).toHaveBeenCalledWith({ device: "devbox", path: "/home/eric/src/circus" })
    expect(note().textContent).toBe("")
  })

  it("forgets the note once saved", async () => {
    await renderSettings("circus", withUrl("https://example.com/mine.git"))
    await leavePath(2)
    fireEvent.click(screen.getByRole("button", { name: "Use this URL" }))
    expect(spoken()).toBe("Read from devbox:/home/eric/src/circus")
    fireEvent.click(save())
    await advance(50)
    expect(repoUrl().value).toBe(CIRCUS)
    expect(note().textContent).toBe("")
  })

  it("forgets the hint when the form is discarded and reloaded", async () => {
    const { backend } = await renderSettings("circus", withUrl("https://example.com/mine.git"))
    vi.setSystemTime(Date.parse("2026-11-17T12:01:00Z"))
    await settle(backend.client.projects.updateProject({ projectId: "circus", name: "circus-ng" }))
    await leavePath(2, "/srv/palace")
    expect(spoken()).toBe(`devbox:/srv/palace uses ${PALACE}`)
    fireEvent.click(save())
    await advance(50)
    fireEvent.click(within(screen.getByRole("alert")).getByRole("button", { name: "Reload" }))
    await advance(0)
    fireEvent.click(screen.getByRole("button", { name: "Discard and reload" }))
    await advance(50)
    expect(path(2).value).toBe("/home/eric/src/circus")
    expect(note().textContent).toBe("")
    expect(screen.queryByRole("button", { name: "Use this URL" })).toBeNull()
  })

  it("never saves a URL read by pressing Save right after changing a path", async () => {
    const { state } = await renderSettings("circus")
    // A press on Save takes focus from the path field before the click.
    await leavePath(2, "/srv/palace", save)
    fireEvent.click(save())
    await advance(500)
    const saved = state.projects.find((p) => p.projectId === "circus")!
    expect(saved.locations[1].path).toBe("/srv/palace")
    expect(saved.repoUrl).toBe("")
    expect(repoUrl().value).toBe("")
  })

  it("never saves a URL read by pressing Save where a click doesn't move focus", async () => {
    const { state } = await renderSettings("circus")
    act(() => path(2).focus())
    fireEvent.change(path(2), { target: { value: "/srv/palace" } })
    // Safari: the press blurs the field without focusing the button.
    fireEvent.pointerDown(save())
    act(() => path(2).blur())
    await advance(20)
    fireEvent.pointerUp(save())
    fireEvent.click(save())
    await advance(500)
    const saved = state.projects.find((p) => p.projectId === "circus")!
    expect(saved.locations[1].path).toBe("/srv/palace")
    expect(saved.repoUrl).toBe("")
  })
})

describe("layout", () => {
  it("keeps name, repository URL and locations in that order, without default-directory notes or a derived name", async () => {
    await renderSettings("circus")
    const repo = document.getElementById("project-repo-url") as HTMLInputElement
    const firstPath = screen.getByRole("textbox", { name: "Path for location 1" })
    expect(nameInput().compareDocumentPosition(repo) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(repo.compareDocumentPosition(firstPath) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    fireEvent.click(screen.getByRole("button", { name: "Add location" }))
    await advance(10)
    // The new row uses its device's default directory.
    const added = screen.getByRole("textbox", { name: "Path for location 3" })
    expect((added as HTMLInputElement).value).toBe("")
    expect(added.hasAttribute("aria-describedby")).toBe(false)
    expect(screen.queryByText("An empty folder is created here")).toBeNull()
    fireEvent.change(nameInput(), { target: { value: "" } })
    expect(nameInput().placeholder).toBe("")
  })
})


describe("default folders", () => {
  /**
   * The settings of "fresh", whose locations are default folders on these
   * devices, after starting a session in each and then running `edit` on
   * the mock's state.
   */
  async function renderFresh(repoUrl: string, devices: string[], edit: (state: MockState) => void = () => {}) {
    const state = withDefaultProject(repoUrl, devices)
    const result = await renderSettings("fresh", state)
    for (const [locationIndex] of devices.entries()) {
      const created = result.backend.client.sessions.createSession({
        projectId: "fresh",
        locationIndex,
        clientRequestId: crypto.randomUUID(),
        model: "claude-opus-5-5",
      })
      await advance(10)
      await created
    }
    edit(state)
    act(() => void result.queryClient.invalidateQueries({ queryKey: queryKeys.projects }))
    await advance(10)
    return result
  }

  /** The line under the default location on `device`. */
  const statusOf = (device: string) => {
    const select = screen
      .getAllByRole("combobox", { name: /^Device for location/ })
      .find((c) => c.textContent?.startsWith(device))!
    return select.closest("li")!.querySelector<HTMLElement>("[data-workspace]")
  }

  it("shows each folder's state, and its absolute path once ready", async () => {
    const { state } = await renderFresh("https://example.com/fresh.git", ["devbox", "eric-mbp", "eric-win"])
    // Sessions just started: pending everywhere.
    expect(statusOf("devbox")?.textContent).toBe("Preparing starts shortly")
    // While folders only wait, the projects are read again once a minute.
    await advance(PROJECTS_WAITING_INTERVAL_MS)
    expect(statusOf("eric-win")?.textContent).toBe("Waiting for eric-win to come online")
    const devbox = statusOf("devbox")!
    expect(devbox.textContent).toBe("Ready at /home/eric/circus/projects/fresh")
    expect(statusOf("eric-mbp")?.textContent).toBe("Ready at /Users/eric/circus/projects/fresh")
    // The path field describes it.
    const path = screen.getByRole("textbox", { name: "Path for location 1" })
    expect(document.getElementById(path.getAttribute("aria-describedby")!)?.textContent).toBe(devbox.textContent)
    expect(state.sessions.length).toBeGreaterThan(0)
  })

  it("says what a folder is waiting for or why it failed", async () => {
    const { queryClient } = await renderFresh("https://example.com/slow.git", ["devbox", "eric-mbp", "palace-builder"], (state) => {
      const ws = (device: string) => state.sessions.find((s) => s.projectId === "fresh" && s.device === device)!.workspace!
      Object.assign(ws("eric-mbp"), { state: "failed", error: "git_unavailable" })
      Object.assign(ws("palace-builder"), { waiting: "daemon_outdated" })
    })
    expect(statusOf("eric-mbp")?.textContent).toBe("Couldn't prepare the folder: git is not installed on eric-mbp")
    expect(statusOf("palace-builder")?.textContent).toBe("Update circus on palace-builder to prepare the folder")
    await advance(1_000)
    act(() => void queryClient.invalidateQueries({ queryKey: queryKeys.projects }))
    await advance(10)
    expect(statusOf("devbox")?.textContent).toBe("Cloning the repository")
  })

  it("leaves a location without a folder as it was", async () => {
    await renderSettings("circus")
    expect(document.querySelector("[data-workspace]")).toBeNull()
  })
})

describe("deleting a project with default folders", () => {
  /**
   * "fresh" with ready folders on devbox and eric-mbp, a pending one on the
   * offline eric-win, none on palace-builder, and
   * then `edit` run on the mock's state.
   */
  async function renderDeletable(
    repoUrl: string,
    wrapClient?: (client: CircusClient) => CircusClient,
    devices = ["devbox", "eric-mbp", "eric-win", "palace-builder"],
    edit: (state: MockState) => void = () => {},
  ) {
    const state = withDefaultProject(repoUrl, devices)
    const router = createMemoryRouter(
      [
        {
          path: "/p/:projectId/settings",
          element: (
            <SidebarProvider>
              <ProjectSettingsPage />
            </SidebarProvider>
          ),
        },
        { path: "*", element: <h1>Home</h1> },
      ],
      { initialEntries: ["/p/fresh/settings"] },
    )
    const result = await renderWithBackend(<RouterProvider router={router} />, { state, wrapClient })
    const { client } = result.backend
    for (const [locationIndex, device] of devices.entries()) {
      if (device === "palace-builder") continue
      const created = client.sessions.createSession({ projectId: "fresh", locationIndex, clientRequestId: crypto.randomUUID(), model: "claude-opus-5-5" })
      await advance(10)
      await created
    }
    await advance(4_000)
    edit(state)
    act(() => void result.queryClient.invalidateQueries())
    await advance(10)
    return { ...result, router }
  }

  const openDialog = async (name = "Delete project") => {
    fireEvent.click(screen.getByRole("button", { name }))
    await advance(10)
    return screen.getByRole("dialog")
  }

  it("offers to delete ready folders on online devices, unticked, and says the others stay", async () => {
    const requests: { projectId: string; removeWorkspacesOn?: string[] }[] = []
    const { router } = await renderDeletable(
      "",
      (client) => ({
        ...client,
        projects: {
          ...client.projects,
          deleteProject: (req) => {
            requests.push(req)
            return client.projects.deleteProject(req)
          },
        },
      }),
    )
    const dialog = within(await openDialog())
    const devbox = dialog.getByRole("checkbox", { name: "Also delete /home/eric/circus/projects/fresh on devbox" })
    const mbp = dialog.getByRole("checkbox", { name: "Also delete /Users/eric/circus/projects/fresh on eric-mbp" })
    expect(dialog.getAllByRole("checkbox")).toHaveLength(2)
    expect(devbox.getAttribute("aria-checked")).toBe("false")
    expect(mbp.getAttribute("aria-checked")).toBe("false")
    // eric-win's folder was never prepared (it is offline): it can't stay.
    // No folder on palace-builder either: nothing about them.
    expect(dialog.queryByText(/eric-win|palace-builder/)).toBeNull()

    // A label click ticks too.
    fireEvent.click(dialog.getByText("Also delete /Users/eric/circus/projects/fresh on eric-mbp"))
    await advance(0)
    expect(mbp.getAttribute("aria-checked")).toBe("true")
    fireEvent.click(dialog.getByRole("button", { name: "Delete" }))
    await advance(50)
    expect(requests).toEqual([{ projectId: "fresh", removeWorkspacesOn: ["eric-mbp"] }])
    expect(router.state.location.pathname).toBe("/")
    // Everything was removed: nothing to report.
    expect(screen.queryByRole("region", { name: "fresh was deleted" })).toBeNull()
  })

  it("says a ready folder on a device that is offline now stays there", async () => {
    await renderDeletable("", undefined, undefined, (state) => {
      state.devices.find((d) => d.name === "eric-mbp")!.online = false
    })
    const dialog = within(await openDialog())
    expect(dialog.getAllByRole("checkbox")).toHaveLength(1)
    expect(dialog.getByText("eric-mbp is offline, so /Users/eric/circus/projects/fresh stays on it.")).toBeTruthy()
  })

  it("drops the tick of a device that goes offline while the dialog is open, and keeps focus in it", async () => {
    const requests: { removeWorkspacesOn?: string[] }[] = []
    const { state } = await renderDeletable("", (client) => ({
      ...client,
      projects: { ...client.projects, deleteProject: (req) => (requests.push(req), client.projects.deleteProject(req)) },
    }))
    const dialog = within(await openDialog())
    const mbp = dialog.getByRole("checkbox", { name: "Also delete /Users/eric/circus/projects/fresh on eric-mbp" })
    fireEvent.click(mbp)
    mbp.focus()
    await advance(0)
    expect(mbp.getAttribute("aria-checked")).toBe("true")

    // The dialog reads the devices live.
    state.devices.find((d) => d.name === "eric-mbp")!.online = false
    await advance(10_000)
    expect(dialog.queryByRole("checkbox", { name: /eric-mbp/ })).toBeNull()
    expect(dialog.getByText("eric-mbp is offline, so /Users/eric/circus/projects/fresh stays on it.")).toBeTruthy()
    expect(document.activeElement).toBe(dialog.getByRole("checkbox", { name: /devbox/ }))

    // Back online: unticked.
    state.devices.find((d) => d.name === "eric-mbp")!.online = true
    await advance(10_000)
    expect(dialog.getByRole("checkbox", { name: /eric-mbp/ }).getAttribute("aria-checked")).toBe("false")
    fireEvent.click(dialog.getByRole("button", { name: "Delete" }))
    await advance(50)
    expect(requests).toEqual([{ projectId: "fresh", removeWorkspacesOn: [] }])
  })

  it("says it is checking the devices until it knows which are online", async () => {
    let release = () => {}
    let hold = false
    const { queryClient } = await renderDeletable("", (client) => ({
      ...client,
      machines: {
        ...client.machines,
        listDevices: async () => {
          if (hold) await new Promise<void>((resolve) => (release = resolve))
          return client.machines.listDevices()
        },
      },
    }))
    hold = true
    act(() => queryClient.removeQueries({ queryKey: queryKeys.devices }))
    const dialog = within(await openDialog())
    expect(dialog.getByRole("status").textContent).toBe("Checking which devices are online")
    expect(dialog.queryAllByRole("checkbox")).toEqual([])
    act(() => release())
    await advance(50)
    expect(dialog.queryByRole("status")).toBeNull()
    expect(dialog.getAllByRole("checkbox")).toHaveLength(2)
  })

  it("offers nothing for a folder that isn't ready", async () => {
    await renderDeletable("https://example.com/slow.git", undefined, ["devbox", "eric-mbp"])
    const dialog = await openDialog()
    expect(within(dialog).queryAllByRole("checkbox")).toEqual([])
    expect(within(dialog).queryByText(/eric-mbp|devbox/)).toBeNull()
  })

  it("sends no device when nothing is ticked", async () => {
    const requests: { removeWorkspacesOn?: string[] }[] = []
    await renderDeletable("", (client) => ({
      ...client,
      projects: { ...client.projects, deleteProject: (req) => (requests.push(req), client.projects.deleteProject(req)) },
    }))
    const dialog = within(await openDialog())
    fireEvent.click(dialog.getByRole("button", { name: "Delete" }))
    await advance(50)
    expect(requests).toEqual([{ projectId: "fresh", removeWorkspacesOn: [] }])
  })

  it("reports folders that couldn't be deleted or were kept", async () => {
    await renderDeletable("https://example.com/remove-fails.git", (client) => ({
      ...client,
      projects: {
        ...client.projects,
        deleteProject: async (req) => {
          const res = await client.projects.deleteProject(req)
          // eric-mbp went offline meanwhile.
          return {
            workspaceRemovals: res.workspaceRemovals.map((r) =>
              r.device === "eric-mbp" ? { ...r, outcome: "kept" as const, error: "unspecified" as const } : r,
            ),
          }
        },
      },
    }))
    const dialog = within(await openDialog())
    for (const box of dialog.getAllByRole("checkbox")) fireEvent.click(box)
    await advance(0)
    fireEvent.click(dialog.getByRole("button", { name: "Delete" }))
    await advance(50)
    expect(screen.getByRole("heading", { name: "Home" })).toBeTruthy()
    const notice = within(screen.getByRole("region", { name: "fresh was deleted" }))
    expect(
      notice.getByText("Couldn't delete /home/eric/circus/projects/fresh on devbox: permission denied"),
    ).toBeTruthy()
    expect(
      notice.getByText(
        "Kept /Users/eric/circus/projects/fresh on eric-mbp: the device was offline, out of date, had no ready folder or didn't answer in time.",
      ),
    ).toBeTruthy()
    // The device's own words, in the code font.
    expect(notice.getByText(/Permission denied$/).className).toContain("font-mono")
    fireEvent.click(notice.getByRole("button", { name: "Close" }))
    await advance(NOTICE_FOLD_MS)
    expect(screen.queryByRole("region", { name: "fresh was deleted" })).toBeNull()
  })

  it("keeps a failure until the user has done something, then lets it go by itself", async () => {
    await renderDeletable("https://example.com/remove-fails.git")
    const dialog = within(await openDialog())
    fireEvent.click(dialog.getAllByRole("checkbox")[0])
    await advance(0)
    fireEvent.click(dialog.getByRole("button", { name: "Delete" }))
    await advance(50)
    const region = () => screen.queryByRole("region", { name: "fresh was deleted" })
    // The click on Delete came before it: not seen yet.
    await advance(60_000)
    expect(region()).not.toBeNull()
    fireEvent.pointerDown(document.body)
    await advance(NOTICE_VISIBLE_MS - 100)
    expect(region()).not.toBeNull()
    await advance(100)
    // It folds away.
    await advance(NOTICE_FOLD_MS)
    expect(region()).toBeNull()
  })

  it("doesn't go by itself while the pointer is on it or focus in it", async () => {
    await renderDeletable("https://example.com/remove-fails.git")
    fireEvent.click(within(await openDialog()).getAllByRole("checkbox")[0])
    await advance(0)
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Delete" }))
    await advance(50)
    const region = () => screen.queryByRole("region", { name: "fresh was deleted" })
    const box = region()!.parentElement!
    fireEvent.pointerDown(document.body)
    fireEvent.pointerEnter(box)
    await advance(NOTICE_VISIBLE_MS * 3)
    expect(region()).not.toBeNull()
    fireEvent.pointerLeave(box)
    const close = within(region()!).getByRole("button", { name: "Close" })
    act(() => close.focus())
    await advance(NOTICE_VISIBLE_MS * 3)
    expect(region()).not.toBeNull()
    // Counted again once it lets go.
    act(() => close.blur())
    await advance(NOTICE_VISIBLE_MS)
    await advance(NOTICE_FOLD_MS)
    expect(region()).toBeNull()
  })

  it("puts the notice above the page, not over it", async () => {
    await renderDeletable("https://example.com/remove-fails.git")
    fireEvent.click(within(await openDialog()).getAllByRole("checkbox")[0])
    await advance(0)
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Delete" }))
    await advance(50)
    const notice = screen.getByRole("region", { name: "fresh was deleted" })
    // In the flow of the page, before it; nothing positions it on top.
    expect(notice.compareDocumentPosition(screen.getByRole("heading", { name: "Home" })) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    for (let el: HTMLElement | null = notice; el; el = el.parentElement) {
      expect(el.className).not.toMatch(/\b(fixed|absolute)\b/)
    }
  })

  it("speaks Chinese", async () => {
    await i18n.changeLanguage("zh-CN")
    await renderDeletable("", undefined, undefined, (state) => {
      state.devices.find((d) => d.name === "eric-mbp")!.online = false
    })
    const dialog = within(await openDialog("删除项目"))
    expect(dialog.getByRole("checkbox", { name: "同时删除 devbox 上的工作目录 /home/eric/circus/projects/fresh" })).toBeTruthy()
    expect(dialog.getByText("eric-mbp 离线，工作目录 /Users/eric/circus/projects/fresh 会保留在该设备上。")).toBeTruthy()
  })
})

/** The demo data, with the Ledger off for `off`. */
function deletable(off: string[] = []): MockState {
  const state = seedState()
  for (const p of state.projects) if (off.includes(p.projectId)) p.ledgerAndIssues = false
  return state
}

/** A client that records the project-level Ledger calls in `calls`. */
function recordLedgerReads() {
  const calls: string[] = []
  const wrapClient = (client: CircusClient): CircusClient => ({
    ...client,
    ledger: {
      ...client.ledger,
      getLedger: (req) => (calls.push(`getLedger ${req.projectId}`), client.ledger.getLedger(req)),
      getDecision: (req) => (calls.push(`getDecision ${req.projectId}`), client.ledger.getDecision(req)),
      listDecisionHistory: (req) => (
        calls.push(`listDecisionHistory ${req.projectId}`), client.ledger.listDecisionHistory(req)
      ),
    },
  })
  return { calls, wrapClient }
}

describe("deleting a project", () => {
  it("takes a project already gone (deleted elsewhere) as deleted", async () => {
    const { queryClient, router, backend } = await renderSettings("circus")
    // Another tab deleted it; this page's copy still has it.
    await settle(backend.client.projects.deleteProject({ projectId: "circus" }))
    fireEvent.click(screen.getByRole("button", { name: "Delete project" }))
    await advance(10)
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Delete" }))
    await advance(50)
    expect(screen.queryByRole("alert")).toBeNull()
    expect(router.state.location.pathname).toBe("/")
    const projects = queryClient.getQueryData<{ projectId: string }[]>(queryKeys.projects) ?? []
    expect(projects.length).toBeGreaterThan(0)
    expect(projects.some((p) => p.projectId === "circus")).toBe(false)
  })

  it("can be asked while its sessions run, and the project and its sessions are gone from the lists at once", async () => {
    const state = seedState()
    const { queryClient, router, backend } = await renderSettings("circus", state)
    await settle(backend.client.sessions.sendMessage({ sessionId: "web-vite", clientMsgId: "c", text: "hello" }))
    await advance(150)
    expect(state.sessions.find((s) => s.sessionId === "web-vite")?.state).toBe("running")
    queryClient.setQueryData(queryKeys.sessions(), await settle(backend.client.sessions.listSessions({})))
    queryClient.setQueryData(queryKeys.session("web-vite"), await settle(backend.client.sessions.getSession({ sessionId: "web-vite" })))
    const button = screen.getByRole("button", { name: "Delete project" })
    expect(button.hasAttribute("disabled")).toBe(false)
    fireEvent.click(button)
    await advance(10)
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Delete" }))
    await advance(50)
    expect(router.state.location.pathname).toBe("/")
    const projects = queryClient.getQueryData<{ projectId: string }[]>(queryKeys.projects) ?? []
    expect(projects.some((p) => p.projectId === "circus")).toBe(false)
    const sessions = queryClient.getQueryData<{ projectId: string }[]>(queryKeys.sessions()) ?? []
    expect(sessions.length).toBeGreaterThan(0)
    expect(sessions.some((s) => s.projectId === "circus")).toBe(false)
    expect(queryClient.getQueryData(queryKeys.session("web-vite"))).toBeUndefined()
  })

  it("says all of its data goes, the same with the Ledger on or off, without reading the Ledger", async () => {
    for (const [projectId, off] of [["circus", []], ["toolbox", ["toolbox"]]] as const) {
      const { calls, wrapClient } = recordLedgerReads()
      await renderSettings(projectId, deletable([...off]), wrapClient)
      fireEvent.click(screen.getByRole("button", { name: "Delete project" }))
      await advance(10)
      expect(within(screen.getByRole("dialog")).getByText("All of the project's data is deleted too.")).toBeTruthy()
      expect(calls).toEqual([])
      cleanup()
    }
  })

  it("says so in Chinese", async () => {
    await i18n.changeLanguage("zh-CN")
    await renderSettings("circus", deletable())
    fireEvent.click(screen.getByRole("button", { name: "删除项目" }))
    await advance(10)
    expect(within(screen.getByRole("dialog")).getByText("这个项目的全部数据也会被删除。")).toBeTruthy()
  })

  it("forgets what was held of its Ledger", async () => {
    const { queryClient } = await renderSettings("circus", deletable())
    queryClient.setQueryData(queryKeys.decision("circus", 4, ""), { number: 4 })
    fireEvent.click(screen.getByRole("button", { name: "Delete project" }))
    await advance(10)
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Delete" }))
    await advance(50)
    expect(queryClient.getQueryCache().findAll({ queryKey: queryKeys.ledgerAll("circus") })).toEqual([])
  })
})

type UpdateRequest = Parameters<ProjectService["updateProject"]>[0]

/** How long the server takes to answer an updateProject that `recordUpdates` records. */
const UPDATE_MS = 100

/**
 * Records each updateProject request, answered after UPDATE_MS; `fail`
 * answers the first ones with its errors instead.
 */
function recordUpdates(fail: ApiError[] = []) {
  const requests: UpdateRequest[] = []
  const wrapClient = (client: CircusClient): CircusClient => ({
    ...client,
    projects: {
      ...client.projects,
      updateProject: (req) => {
        requests.push(structuredClone(req))
        const error = fail.shift()
        return new Promise<void>((resolve) => setTimeout(resolve, UPDATE_MS)).then(() =>
          error ? Promise.reject(error) : client.projects.updateProject(req),
        )
      },
    },
  })
  return { requests, wrapClient }
}

const ledgerSwitch = () => screen.getByRole("switch", { name: "Ledger and issues" })

describe("the Ledger and issues switch", () => {
  it("shows whether the project keeps a Ledger, and turns it off and on at once, on its own", async () => {
    const { requests, wrapClient } = recordUpdates()
    const { state } = await renderSettings("circus", seedState(), wrapClient)
    expect(ledgerSwitch().getAttribute("aria-checked")).toBe("true")
    expect(ledgerSwitch().getAttribute("aria-describedby")).toBe("project-ledger-and-issues-description")
    expect(screen.getByText(
        "The decision Ledger and issues, which sessions read and add to. A change applies to sessions created afterwards; turning them off keeps their data.",
      )).toBeTruthy()
    const version = state.projects.find((p) => p.projectId === "circus")!.updatedAtUnixMs
    // An edit in progress is neither sent nor lost.
    fireEvent.change(nameInput(), { target: { value: "circus-web" } })

    fireEvent.click(ledgerSwitch())
    // The requested state while it is saved, busy, with further presses ignored.
    await advance(10)
    expect(ledgerSwitch().getAttribute("aria-checked")).toBe("false")
    expect(ledgerSwitch().getAttribute("aria-busy")).toBe("true")
    expect(screen.getByLabelText("Saving")).toBeTruthy()
    fireEvent.click(ledgerSwitch())
    await advance(10)
    expect(ledgerSwitch().getAttribute("aria-checked")).toBe("false")
    await advance(UPDATE_MS)
    expect(requests).toEqual([{ projectId: "circus", ledgerAndIssues: false }])
    expect(ledgerSwitch().getAttribute("aria-checked")).toBe("false")
    expect(ledgerSwitch().getAttribute("aria-busy")).toBeNull()
    const stored = state.projects.find((p) => p.projectId === "circus")!
    expect(stored.ledgerAndIssues).toBe(false)
    expect(stored.updatedAtUnixMs).toBe(version)
    expect(nameInput().value).toBe("circus-web")

    fireEvent.click(ledgerSwitch())
    await advance(UPDATE_MS + 50)
    expect(requests.at(-1)).toEqual({ projectId: "circus", ledgerAndIssues: true })
    expect(ledgerSwitch().getAttribute("aria-checked")).toBe("true")
    expect(stored.ledgerAndIssues).toBe(true)
  })

  it("is never guarded by the version the form was loaded from", async () => {
    const { requests, wrapClient } = recordUpdates()
    const { backend } = await renderSettings("circus", seedState(), wrapClient)
    // Another tab renames the project; this page still has the old version.
    vi.setSystemTime(Date.parse("2026-11-17T12:01:00Z"))
    await settle(backend.client.projects.updateProject({ projectId: "circus", name: "circus-ng" }))
    fireEvent.click(ledgerSwitch())
    await advance(UPDATE_MS + 50)
    expect(requests.at(-1)).toEqual({ projectId: "circus", ledgerAndIssues: false })
    expect(screen.queryByRole("alert")).toBeNull()
    expect(ledgerSwitch().getAttribute("aria-checked")).toBe("false")
  })

  it("sends no project-level Ledger read: not on the page, nor when the Ledger is turned off or on", async () => {
    const { calls, wrapClient: reads } = recordLedgerReads()
    const { wrapClient: updates } = recordUpdates()
    await renderSettings("circus", seedState(), (client) => updates(reads(client)))
    fireEvent.click(ledgerSwitch())
    await advance(UPDATE_MS + 50)
    expect(ledgerSwitch().getAttribute("aria-checked")).toBe("false")
    fireEvent.click(ledgerSwitch())
    await advance(UPDATE_MS + 50)
    expect(ledgerSwitch().getAttribute("aria-checked")).toBe("true")
    expect(calls).toEqual([])
  })

  it("says why a change failed, shows the project as it is, and lets the message go with the next try", async () => {
    const { wrapClient } = recordUpdates([new ApiError("unavailable", "down")])
    await renderSettings("circus", seedState(), wrapClient)
    fireEvent.click(ledgerSwitch())
    await advance(UPDATE_MS + 50)
    expect(screen.getByRole("alert").textContent).toBe("Couldn't turn the Ledger and issues off: Can't reach the server. Try again.")
    expect(ledgerSwitch().getAttribute("aria-checked")).toBe("true")
    fireEvent.click(ledgerSwitch())
    await advance(UPDATE_MS + 50)
    expect(screen.queryByRole("alert")).toBeNull()
    expect(ledgerSwitch().getAttribute("aria-checked")).toBe("false")
  })

  it("names what failed when turning it on, in Chinese", async () => {
    await i18n.changeLanguage("zh-CN")
    const state = seedState()
    state.projects.find((p) => p.projectId === "toolbox")!.ledgerAndIssues = false
    const { wrapClient } = recordUpdates([new ApiError("unavailable", "down")])
    await renderSettings("toolbox", state, wrapClient)
    expect(screen.getByText("决策 Ledger 与 issue，供会话读取和补充。更改只对之后新建的会话生效；关闭后数据仍会保留。")).toBeTruthy()
    fireEvent.click(screen.getByRole("switch", { name: "Ledger 与 issue" }))
    await advance(UPDATE_MS + 50)
    expect(screen.getByRole("alert").textContent).toBe("无法开启 Ledger 与 issue：无法连接服务器，请重试。")
  })
})

const autoMemorySwitch = () => screen.getByRole("switch", { name: "Auto memory" })

describe("the auto memory switch", () => {
  it("is on by default, says when a change applies, and turns it off and on at once, on its own", async () => {
    const { requests, wrapClient } = recordUpdates()
    const { state } = await renderSettings("circus", seedState(), wrapClient)
    const stored = state.projects.find((p) => p.projectId === "circus")!
    // Never set: on, as on the server.
    expect(stored.autoMemory).toBeUndefined()
    expect(autoMemorySwitch().getAttribute("aria-checked")).toBe("true")
    expect(autoMemorySwitch().getAttribute("aria-describedby")).toBe("project-auto-memory-description")
    expect(
      screen.getByText(
        "Sessions keep what they learn about the project as its memory and load it when they start. A change takes effect from the next session start.",
      ),
    ).toBeTruthy()
    const version = stored.updatedAtUnixMs
    fireEvent.change(nameInput(), { target: { value: "circus-web" } })

    fireEvent.click(autoMemorySwitch())
    await advance(10)
    expect(autoMemorySwitch().getAttribute("aria-checked")).toBe("false")
    expect(autoMemorySwitch().getAttribute("aria-busy")).toBe("true")
    // The Ledger's switch is its own.
    expect(ledgerSwitch().getAttribute("aria-checked")).toBe("true")
    expect(ledgerSwitch().getAttribute("aria-busy")).toBeNull()
    fireEvent.click(autoMemorySwitch())
    await advance(UPDATE_MS)
    expect(requests).toEqual([{ projectId: "circus", autoMemory: false }])
    expect(autoMemorySwitch().getAttribute("aria-checked")).toBe("false")
    expect(stored.autoMemory).toBe(false)
    expect(stored.updatedAtUnixMs).toBe(version)
    expect(nameInput().value).toBe("circus-web")

    fireEvent.click(autoMemorySwitch())
    await advance(UPDATE_MS + 50)
    expect(requests.at(-1)).toEqual({ projectId: "circus", autoMemory: true })
    expect(autoMemorySwitch().getAttribute("aria-checked")).toBe("true")
    expect(stored.autoMemory).toBe(true)
  })

  it("shows a project whose auto memory is off", async () => {
    await renderSettings("palace")
    expect(autoMemorySwitch().getAttribute("aria-checked")).toBe("false")
  })

  it("says why a change failed, in Chinese too", async () => {
    const { wrapClient } = recordUpdates([new ApiError("unavailable", "down"), new ApiError("unavailable", "down")])
    await renderSettings("circus", seedState(), wrapClient)
    fireEvent.click(autoMemorySwitch())
    await advance(UPDATE_MS + 50)
    expect(screen.getByRole("alert").textContent).toBe("Couldn't turn auto memory off: Can't reach the server. Try again.")
    expect(autoMemorySwitch().getAttribute("aria-checked")).toBe("true")

    await act(() => i18n.changeLanguage("zh-CN"))
    cleanup()
    await renderSettings("palace", seedState(), wrapClient)
    expect(screen.getByText("会话会把了解到的项目信息保存为项目的记忆，并在启动时加载。更改从下一次会话启动时生效。")).toBeTruthy()
    fireEvent.click(screen.getByRole("switch", { name: "自动记忆" }))
    await advance(UPDATE_MS + 50)
    expect(screen.getByRole("alert").textContent).toBe("无法开启自动记忆：无法连接服务器，请重试。")
  })
})

describe("providers", () => {
  it("are not the project's to choose: new sessions choose a model", async () => {
    await renderSettings("circus")
    expect(screen.queryByText(/provider/i)).toBeNull()
  })
})

describe("the agent setup script", () => {
  const script = () => document.querySelector<HTMLTextAreaElement>("#project-setup-script")!

  it("is saved with the form, guarded by the version the form was read at", async () => {
    let sent: Parameters<ProjectService["updateProject"]>[0] | undefined
    const { state } = await renderSettings("palace", seedState(), (client) => ({
      ...client,
      projects: {
        ...client.projects,
        updateProject: (req) => {
          sent = req
          return client.projects.updateProject(req)
        },
      },
    }))
    const version = String(state.projects.find((p) => p.projectId === "palace")!.updatedAtUnixMs)
    expect(script().value).toBe("")
    fireEvent.change(script(), { target: { value: "make deps\n" } })
    fireEvent.click(save())
    await advance(50)
    expect(sent).toMatchObject({ projectId: "palace", setupScript: "make deps\n", expectedUpdatedAt: version })
    expect(sent?.locations).toBeUndefined()
    expect(state.projects.find((p) => p.projectId === "palace")!.setupScript).toBe("make deps\n")
    expect(script().value).toBe("make deps\n")
  })

  it("refuses a script that is under 16 KiB in characters but over it in bytes", async () => {
    await renderSettings("palace")
    fireEvent.change(script(), { target: { value: "é".repeat(9_000) } })
    expect(document.querySelector("#project-setup-script-size")?.textContent).toBe("18000 of 16384 bytes: 1616 over the limit")
    fireEvent.click(save())
    await advance(50)
    expect(screen.getByText("The script is too long (at most 16 KiB).")).toBeTruthy()
  })

  it("shows the server's refusal of the script under it", async () => {
    await renderSettings("palace", seedState(), (client) => ({
      ...client,
      projects: {
        ...client.projects,
        updateProject: async () => {
          throw new ApiError("invalid_argument", "setup_script is not valid UTF-8", "setup_script")
        },
      },
    }))
    fireEvent.change(script(), { target: { value: "make" } })
    fireEvent.click(save())
    await advance(50)
    expect(screen.getByText("setup_script is not valid UTF-8")).toBeTruthy()
    // An edit clears it.
    fireEvent.change(script(), { target: { value: "make deps" } })
    expect(screen.queryByText("setup_script is not valid UTF-8")).toBeNull()
  })

  it("keeps an edited script when the project changes elsewhere, and reloading takes the new one", async () => {
    const { backend, queryClient } = await renderSettings("palace")
    fireEvent.change(script(), { target: { value: "mine" } })
    vi.setSystemTime(Date.parse("2026-11-17T12:01:00Z"))
    await settle(backend.client.projects.updateProject({ projectId: "palace", setupScript: "theirs" }))
    void queryClient.invalidateQueries()
    await advance(50)
    // Edits in progress stay on the version they started from.
    expect(script().value).toBe("mine")
    fireEvent.click(save())
    await advance(50)
    expect(screen.getByRole("alert").textContent).toContain("This project was changed elsewhere.")
    fireEvent.click(within(screen.getByRole("alert")).getByRole("button", { name: "Reload" }))
    await advance(0)
    fireEvent.click(screen.getByRole("button", { name: "Discard and reload" }))
    await advance(50)
    expect(script().value).toBe("theirs")
  })

  it("follows a script changed elsewhere while the form is untouched", async () => {
    const { backend, queryClient } = await renderSettings("palace")
    await settle(backend.client.projects.updateProject({ projectId: "palace", setupScript: "theirs" }))
    void queryClient.invalidateQueries()
    await advance(50)
    expect(script().value).toBe("theirs")
  })

  it("refuses a script past 16 KiB before saving", async () => {
    const saves = vi.fn()
    await renderSettings("palace", seedState(), (client) => ({
      ...client,
      projects: { ...client.projects, updateProject: (req) => (saves(), client.projects.updateProject(req)) },
    }))
    fireEvent.change(script(), { target: { value: "x".repeat(16 * 1024 + 1) } })
    expect(document.querySelector("#project-setup-script-size")?.textContent).toBe("16385 of 16384 bytes: 1 over the limit")
    fireEvent.click(save())
    await advance(50)
    expect(saves).not.toHaveBeenCalled()
    expect(screen.getByText("The script is too long (at most 16 KiB).")).toBeTruthy()
  })
})
