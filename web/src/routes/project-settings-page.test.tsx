// @vitest-environment happy-dom
import { act, cleanup, fireEvent, screen, within } from "@testing-library/react"
import { createMemoryRouter, RouterProvider } from "react-router"
import { afterEach, beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest"

import { ApiError } from "@/api/errors"
import { seedState, type MockState } from "@/api/mock/state"
import { queryKeys } from "@/api/query-client"
import type { CircusClient, ProjectService } from "@/api/types"
import { SidebarProvider } from "@/components/ui/sidebar"
import { i18n } from "@/i18n/i18n"
import { PROJECTS_WAITING_INTERVAL_MS } from "@/api/hooks"
import { NOTICE_FOLD_MS, NOTICE_VISIBLE_MS } from "@/components/notices"
import { COPY_DONE_MS } from "@/hooks/use-copy"
import { editEditor, editorReadOnly, editorText, preloadCodeEditor } from "@/test/code-editor"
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

/** A section of the page, by its heading. */
const section = (name: string) => within(screen.getByRole("region", { name }))
/** What a row is set to, as it says before its pencil, labeled `edit`. */
const valueOf = (edit: string) =>
  screen.getByRole("button", { name: edit }).parentElement!.querySelector<HTMLElement>("[data-setting-value]")!

/** The open dialog. */
const openedDialog = () => within(screen.getByRole("dialog"))
const isOpen = () => screen.queryByRole("dialog") !== null
/** Its Save, named "Saving Save" while its spinner shows. */
const saveButton = () => openedDialog().getByRole<HTMLButtonElement>("button", { name: /Save$/ })
/** Presses the open dialog's Save. */
const save = (ms?: number) => press(saveButton(), ms)
/** Opens the dialog of the pencil labeled `edit`, which has the same title; returns the pencil. */
async function openDialog(edit: string) {
  const pencil = screen.getByRole("button", { name: edit })
  // A press in a browser focuses it.
  pencil.focus()
  await press(pencil)
  screen.getByRole("dialog", { name: edit })
  return pencil
}
/** A whole press on what is behind the open dialog: Radix closes on the click, not on the pointer going down. */
function pressOutside() {
  const overlay = document.querySelector('[data-slot="dialog-overlay"]')!
  fireEvent.pointerDown(overlay)
  fireEvent.pointerUp(overlay)
  fireEvent.click(overlay)
}
const openLocations = () => openDialog("Edit locations")
const openScript = () => openDialog("Edit the setup script")

const pathField = (n: number) => openedDialog().getByRole<HTMLInputElement>("textbox", { name: `Path for location ${n}` })
const deviceField = (n: number) => openedDialog().getByRole("combobox", { name: `Device for location ${n}` })
const script = () => openedDialog().getByRole("textbox", { name: "Worktree setup script" })
const STALE = "This project was changed elsewhere."
const DEVICE_REMOVED = "This device was removed. Choose another device or remove the location."

/** Presses `button` and gives the page a moment. */
async function press(button: HTMLElement, ms = 50) {
  fireEvent.click(button)
  await advance(ms)
}

/** A stored location bound to the seed device of that name (or to none). */
const at = (device: string, path: string) => ({ device, path, deviceId: `device-${device}` })

const projectIn = (state: MockState, projectId = "circus") => state.projects.find((p) => p.projectId === projectId)!
const versionOf = (state: MockState, projectId = "circus") => String(projectIn(state, projectId).updatedAtUnixMs)

beforeAll(preloadCodeEditor)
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

describe("the page", () => {
  it("is headed by its title and the project's name, without a header bar, its sections in order", async () => {
    await renderSettings("circus")
    expect(screen.getByRole("heading", { level: 1 }).textContent).toBe("Project settings")
    expect(screen.getByRole("heading", { level: 1 }).nextElementSibling?.textContent).toBe("circus")
    expect(screen.queryByRole("banner")).toBeNull()
    expect(screen.getAllByRole("heading", { level: 2 }).map((h) => h.textContent)).toEqual([
      "General",
      "Sessions",
      "Archive and delete",
    ])
    // Whatever takes a Save is in a dialog.
    expect(screen.queryByRole("button", { name: "Save" })).toBeNull()
    expect(isOpen()).toBe(false)
    await i18n.changeLanguage("zh-CN")
    await advance(0)
    expect(screen.getByRole("heading", { level: 1 }).textContent).toBe("项目设置")
    expect(screen.getAllByRole("heading", { level: 2 }).map((h) => h.textContent)).toEqual([
      "常规",
      "会话",
      "归档与删除",
    ])
  })

  it("follows a name and a repository URL changed elsewhere", async () => {
    const { backend, queryClient } = await renderSettings("circus")
    await settle(
      backend.client.projects.updateProject({ projectId: "circus", name: "renamed", repoUrl: "git@github.com:o/c.git" }),
    )
    void queryClient.invalidateQueries()
    await advance(50)
    expect(section("General").getByText("renamed")).toBeTruthy()
    expect(section("General").getByText("git@github.com:o/c.git")).toBeTruthy()
  })

  it("sums up the locations: one, several or none", async () => {
    const state = seedState()
    projectIn(state).locations = [at("devbox", "/srv/circus")]
    const { backend, queryClient } = await renderSettings("circus", state)
    const value = () => valueOf("Edit locations")
    const change = async (locations: { device: string; path: string }[]) => {
      await settle(backend.client.projects.updateProject({ projectId: "circus", locations }))
      void queryClient.invalidateQueries()
      await advance(50)
    }
    expect(value().textContent).toBe("devbox:/srv/circus")
    // A default folder says where it is.
    await change([{ device: "devbox", path: "" }, { device: "eric-mbp", path: "/src/c" }])
    expect(value().textContent).toBe("devbox:~/circus/projects/circus and 1 more")
    // Hovering names them all.
    expect(value().title).toBe("devbox:~/circus/projects/circus\neric-mbp:/src/c")
    await change([{ device: "eric-mbp", path: "/src/c" }, { device: "devbox", path: "/a" }, { device: "devbox", path: "/b" }])
    expect(value().textContent).toBe("eric-mbp:/src/c and 2 more")
    await change([])
    expect(value().textContent).toBe("Not set")
    expect(value().title).toBe("")
  })

  it("sums up the setup script by its lines", async () => {
    const state = seedState()
    projectIn(state).setupScript = "make deps"
    const { backend, queryClient } = await renderSettings("circus", state)
    const value = () => valueOf("Edit the setup script").textContent
    const change = async (setupScript: string) => {
      await settle(backend.client.projects.updateProject({ projectId: "circus", setupScript }))
      void queryClient.invalidateQueries()
      await advance(50)
    }
    expect(value()).toBe("1 line")
    // The line break that ends the last line doesn't start another.
    await change("make deps\n")
    expect(value()).toBe("1 line")
    await change("set -e\n\nmake deps\n")
    expect(value()).toBe("3 lines")
    await change("")
    expect(value()).toBe("Not set")
  })

  it("says the values in Chinese", async () => {
    await i18n.changeLanguage("zh-CN")
    await renderSettings("circus")
    expect(valueOf("编辑位置").textContent).toBe("eric-mbp:/Users/eric/src/circus，另 1 个")
    expect(valueOf("编辑初始化脚本").textContent).toBe("5 行")
    cleanup()
    await renderSettings("palace")
    expect(valueOf("编辑初始化脚本").textContent).toBe("未设置")
  })

  it("shows a value saved in its dialog at once", async () => {
    await renderSettings("circus")
    await openLocations()
    fireEvent.change(pathField(1), { target: { value: "/Users/eric/c" } })
    await save()
    expect(valueOf("Edit locations").textContent).toBe("eric-mbp:/Users/eric/c and 1 more")
    await openScript()
    editEditor(script(), "make")
    await save()
    expect(valueOf("Edit the setup script").textContent).toBe("1 line")
  })
})

describe("the name", () => {
  const open = async () => {
    await press(screen.getByRole("button", { name: "Rename project" }))
    const dialog = within(screen.getByRole("dialog", { name: "Rename project" }))
    return { dialog, input: dialog.getByRole<HTMLInputElement>("textbox", { name: "Name" }) }
  }

  it("is changed in a dialog that sends nothing else, whatever the version", async () => {
    const { requests, wrapClient } = recordUpdates()
    const { state, backend } = await renderSettings("circus", seedState(), wrapClient)
    // Another tab renames the project; this page still has the old version.
    await settle(backend.client.projects.updateProject({ projectId: "circus", name: "circus-ng" }))
    const { dialog, input } = await open()
    expect(input.value).toBe("circus")
    fireEvent.change(input, { target: { value: " circus-web " } })
    await press(dialog.getByRole("button", { name: "Save" }), UPDATE_MS + 50)
    expect(requests).toEqual([{ projectId: "circus", name: "circus-web" }])
    expect(projectIn(state).name).toBe("circus-web")
    expect(screen.queryByRole("dialog")).toBeNull()
    expect(section("General").getByText("circus-web")).toBeTruthy()
    expect(screen.queryByText(STALE)).toBeNull()
  })

  it("stays as it was on Cancel, and each opening starts from it", async () => {
    const { requests, wrapClient } = recordUpdates()
    await renderSettings("circus", seedState(), wrapClient)
    const first = await open()
    fireEvent.change(first.input, { target: { value: "other" } })
    await press(first.dialog.getByRole("button", { name: "Cancel" }))
    expect(screen.queryByRole("dialog")).toBeNull()
    const second = await open()
    expect(second.input.value).toBe("circus")
    // Unchanged: closes without a request.
    await press(second.dialog.getByRole("button", { name: "Save" }))
    expect(screen.queryByRole("dialog")).toBeNull()
    expect(requests).toEqual([])
  })

  it("isn't written back when it was changed elsewhere while the dialog was open, unedited", async () => {
    const { requests, wrapClient } = recordUpdates()
    const { state, backend, queryClient } = await renderSettings("circus", seedState(), wrapClient)
    const { dialog, input } = await open()
    await settle(backend.client.projects.updateProject({ projectId: "circus", name: "circus-ng" }))
    void queryClient.invalidateQueries()
    await advance(50)
    // The page behind the dialog has the new name; the dialog keeps the one it opened with.
    expect(screen.getAllByText("circus-ng").length).toBeGreaterThan(0)
    expect(input.value).toBe("circus")
    await press(dialog.getByRole("button", { name: "Save" }), UPDATE_MS + 50)
    expect(screen.queryByRole("dialog")).toBeNull()
    expect(requests).toEqual([])
    expect(projectIn(state).name).toBe("circus-ng")
  })

  it("is checked against the user's other projects before it is sent", async () => {
    const { requests, wrapClient } = recordUpdates()
    await renderSettings("circus", seedState(), wrapClient)
    const { dialog, input } = await open()
    fireEvent.change(input, { target: { value: "Palace" } })
    await press(dialog.getByRole("button", { name: "Save" }))
    expect(dialog.getByRole("alert").textContent).toBe('A project named "Palace" already exists.')
    fireEvent.change(input, { target: { value: "" } })
    expect(dialog.queryByRole("alert")).toBeNull()
    await press(dialog.getByRole("button", { name: "Save" }))
    expect(dialog.getByRole("alert").textContent).toBe("Enter a project name.")
    expect(requests).toEqual([])
  })

  it("says in the dialog why the server refused it or didn't answer", async () => {
    const { wrapClient } = recordUpdates([
      new ApiError("already_exists", "taken", "name"),
      new ApiError("unavailable", "down"),
    ])
    const { state } = await renderSettings("circus", seedState(), wrapClient)
    const { dialog, input } = await open()
    fireEvent.change(input, { target: { value: "photos" } })
    await press(dialog.getByRole("button", { name: "Save" }), UPDATE_MS + 50)
    expect(dialog.getByRole("alert").textContent).toBe('A project named "photos" already exists.')
    await press(dialog.getByRole("button", { name: "Save" }), UPDATE_MS + 50)
    expect(dialog.getByRole("alert").textContent).toMatch(/reach the server/)
    expect(projectIn(state).name).toBe("circus")
    await press(dialog.getByRole("button", { name: "Save" }), UPDATE_MS + 50)
    expect(screen.queryByRole("dialog")).toBeNull()
    expect(projectIn(state).name).toBe("photos")
  })
})

describe("the repository URL", () => {
  const CIRCUS = "https://github.com/eric/circus.git"
  const PALACE = "https://git.example.com/infra/palace.git"
  const withUrl = (url: string, locations?: ReturnType<typeof at>[]) => {
    const state = seedState()
    projectIn(state).repoUrl = url
    if (locations) projectIn(state).locations = locations
    return state
  }
  const open = async (ms = 50) => {
    await press(screen.getByRole("button", { name: "Edit repository URL" }), ms)
    const dialog = within(screen.getByRole("dialog", { name: "Edit repository URL" }))
    return { dialog, input: dialog.getByRole<HTMLInputElement>("textbox", { name: /Repository URL/ }) }
  }
  const spoken = () => document.querySelector("#project-repo-url-remote .sr-only")?.textContent ?? ""

  it("says when there is none, in both languages", async () => {
    await renderSettings("circus")
    expect(section("General").getByText("Not set")).toBeTruthy()
    await i18n.changeLanguage("zh-CN")
    await advance(0)
    expect(section("常规").getByText("未设置")).toBeTruthy()
  })

  it("is changed in a dialog that sends nothing else, whatever the version", async () => {
    const { requests, wrapClient } = recordUpdates()
    const { state, backend } = await renderSettings("circus", withUrl(PALACE), wrapClient)
    await settle(backend.client.projects.updateProject({ projectId: "circus", name: "circus-ng" }))
    const { dialog, input } = await open()
    expect(input.value).toBe(PALACE)
    expect(document.activeElement).toBe(input)
    fireEvent.change(input, { target: { value: " git@github.com:o/c.git " } })
    await press(dialog.getByRole("button", { name: "Save" }), 10)
    // Saving: it can't be closed or edited.
    expect(input.readOnly).toBe(true)
    fireEvent.keyDown(input, { key: "Escape" })
    await advance(10)
    expect(screen.queryByRole("dialog")).not.toBeNull()
    await advance(UPDATE_MS)
    expect(requests).toEqual([{ projectId: "circus", repoUrl: "git@github.com:o/c.git" }])
    expect(projectIn(state)).toMatchObject({ name: "circus-ng", repoUrl: "git@github.com:o/c.git" })
    expect(screen.queryByRole("dialog")).toBeNull()
    expect(section("General").getByText("git@github.com:o/c.git")).toBeTruthy()
  })

  it("can be removed", async () => {
    const { state } = await renderSettings("circus", withUrl(PALACE))
    const { dialog, input } = await open()
    fireEvent.change(input, { target: { value: "" } })
    await press(dialog.getByRole("button", { name: "Save" }))
    expect(projectIn(state).repoUrl).toBe("")
    expect(section("General").getByText("Not set")).toBeTruthy()
  })

  it("stays as it was on Cancel, and each opening starts from it", async () => {
    const { requests, wrapClient } = recordUpdates()
    await renderSettings("circus", withUrl(PALACE), wrapClient)
    const first = await open()
    fireEvent.change(first.input, { target: { value: "nope" } })
    await press(first.dialog.getByRole("button", { name: "Save" }))
    expect(first.dialog.getByRole("alert").textContent).toMatch(/accepted forms/)
    await press(first.dialog.getByRole("button", { name: "Cancel" }))
    const second = await open()
    expect(second.input.value).toBe(PALACE)
    expect(second.dialog.queryByRole("alert")).toBeNull()
    await press(second.dialog.getByRole("button", { name: "Save" }))
    expect(screen.queryByRole("dialog")).toBeNull()
    expect(requests).toEqual([])
  })

  it("says in the dialog why the server refused it or didn't answer", async () => {
    const { wrapClient } = recordUpdates([
      new ApiError("invalid_argument", "bad", "repo_url"),
      new ApiError("unavailable", "down"),
    ])
    const { state } = await renderSettings("circus", seedState(), wrapClient)
    const { dialog, input } = await open()
    fireEvent.change(input, { target: { value: CIRCUS } })
    await press(dialog.getByRole("button", { name: "Save" }), UPDATE_MS + 50)
    expect(dialog.getByRole("alert").textContent).toBe("This repository URL can't be used.")
    // An edit clears it.
    fireEvent.change(input, { target: { value: `${CIRCUS}/` } })
    expect(dialog.queryByRole("alert")).toBeNull()
    fireEvent.change(input, { target: { value: CIRCUS } })
    await press(dialog.getByRole("button", { name: "Save" }), UPDATE_MS + 50)
    expect(dialog.getByRole("alert").textContent).toMatch(/reach the server/)
    expect(input.value).toBe(CIRCUS)
    expect(projectIn(state).repoUrl).toBe("")
  })

  it("isn't written back when it was changed elsewhere while the dialog was open, unedited", async () => {
    const { requests, wrapClient } = recordUpdates()
    const { state, backend, queryClient } = await renderSettings("circus", withUrl(PALACE), wrapClient)
    const first = await open()
    await settle(backend.client.projects.updateProject({ projectId: "circus", repoUrl: CIRCUS }))
    void queryClient.invalidateQueries()
    await advance(50)
    // The page behind the dialog has the new URL; the dialog keeps the one it opened with.
    expect(screen.getAllByText(CIRCUS).length).toBeGreaterThan(0)
    expect(first.input.value).toBe(PALACE)
    await press(first.dialog.getByRole("button", { name: "Save" }), UPDATE_MS + 50)
    expect(screen.queryByRole("dialog")).toBeNull()
    expect(requests).toEqual([])
    expect(projectIn(state).repoUrl).toBe(CIRCUS)
    // The next opening starts from the new one.
    expect((await open()).input.value).toBe(CIRCUS)
  })

  it("can be put back after a save whose answer was lost", async () => {
    let lose = true
    const { state, queryClient } = await renderSettings("circus", withUrl(PALACE), (client) => ({
      ...client,
      projects: {
        ...client.projects,
        updateProject: async (req) => {
          const saved = await client.projects.updateProject(req)
          if (lose) throw new ApiError("unavailable", "down")
          return saved
        },
      },
    }))
    const { dialog, input } = await open()
    fireEvent.change(input, { target: { value: CIRCUS } })
    await press(dialog.getByRole("button", { name: "Save" }))
    expect(dialog.getByRole("alert").textContent).toMatch(/reach the server/)
    void queryClient.invalidateQueries()
    await advance(50)
    lose = false
    fireEvent.change(input, { target: { value: PALACE } })
    await press(dialog.getByRole("button", { name: "Save" }))
    expect(screen.queryByRole("dialog")).toBeNull()
    expect(projectIn(state).repoUrl).toBe(PALACE)
  })

  it("keeps the room of the offer's line before the offer is there, so the dialog doesn't move", async () => {
    const line = () => document.getElementById("project-repo-url-remote")!.parentElement!.className
    const { backend } = await renderSettings("circus")
    // The folder is still being read.
    vi.spyOn(backend.client.machines, "getGitRemote").mockImplementation(() => new Promise(() => {}))
    await open()
    expect(spoken()).toBe("")
    const before = line()
    expect(before).toMatch(/\bmin-h-/)
    cleanup()

    const { dialog } = await renderSettings("circus").then(() => open())
    expect(spoken()).not.toBe("")
    expect(line()).toBe(before)
    await press(dialog.getByRole("button", { name: "Use this URL" }))
    expect(line()).toBe(before)
    cleanup()

    // Without a folder to read there is nothing to keep room for.
    await renderSettings("circus", withUrl("", [at("devbox", "")]))
    await open()
    expect(line()).not.toMatch(/\bmin-h-/)
  })

  it("offers the URL of the first saved folder that has one, and never fills it in by itself", async () => {
    const { state, backend } = await renderSettings(
      "circus",
      withUrl("", [at("devbox", "/home/eric"), at("devbox", "/srv/palace"), at("devbox", "/home/eric/src/circus")]),
    )
    const read = vi.spyOn(backend.client.machines, "getGitRemote").mockImplementation(({ path }) =>
      // The last folder answers first: the offer waits for the ones before it.
      new Promise((resolve) => {
        const answer = { "/home/eric": { url: "", error: "no_origin" as const }, "/srv/palace": { url: PALACE } }[path]
        setTimeout(() => resolve(answer ?? { url: CIRCUS }), path === "/srv/palace" ? 200 : 20)
      }),
    )
    expect(read).not.toHaveBeenCalled()
    const { dialog, input } = await open(100)
    expect(spoken()).toBe("")
    await advance(200)
    expect(spoken()).toBe(`devbox:/srv/palace uses ${PALACE}`)
    expect(input.value).toBe("")

    await press(dialog.getByRole("button", { name: "Use this URL" }))
    expect(input.value).toBe(PALACE)
    expect(spoken()).toBe("Read from devbox:/srv/palace")
    expect(document.activeElement).toBe(input)
    // Edited again, it is offered again.
    fireEvent.change(input, { target: { value: "x" } })
    expect(spoken()).toBe(`devbox:/srv/palace uses ${PALACE}`)
    await press(dialog.getByRole("button", { name: "Use this URL" }))
    await press(dialog.getByRole("button", { name: "Save" }))
    expect(projectIn(state).repoUrl).toBe(PALACE)
  })

  it("offers nothing when the URL is the folder's already, or can't be read", async () => {
    const { backend } = await renderSettings("circus", withUrl(CIRCUS))
    const read = vi.spyOn(backend.client.machines, "getGitRemote")
    const { dialog } = await open()
    expect(read).toHaveBeenCalled()
    expect(spoken()).toBe("")
    await press(dialog.getByRole("button", { name: "Cancel" }))
    read.mockClear()
    read.mockRejectedValue(new ApiError("unavailable", "down"))
    const again = await open()
    // Read again by each opening.
    expect(read).toHaveBeenCalled()
    fireEvent.change(again.input, { target: { value: "" } })
    expect(spoken()).toBe("")
    expect(again.dialog.queryByRole("alert")).toBeNull()
  })

  it("asks only for saved folders on devices that are online, not for unsaved edits", async () => {
    const state = withUrl("", [at("eric-win", "C:\\src\\circus"), at("eric-mbp", ""), at("devbox", "/home/eric/src/circus")])
    const { backend } = await renderSettings("circus", state)
    const read = vi.spyOn(backend.client.machines, "getGitRemote")
    await openLocations()
    fireEvent.change(pathField(3), { target: { value: "/srv/palace" } })
    fireEvent.blur(pathField(3))
    await advance(50)
    await press(openedDialog().getByRole("button", { name: "Cancel" }))
    expect(read).not.toHaveBeenCalled()
    await open()
    expect(read.mock.calls).toEqual([[{ device: "devbox", path: "/home/eric/src/circus" }]])
    expect(spoken()).toBe(`devbox:/home/eric/src/circus uses ${CIRCUS}`)
  })
})

/** The two parts edited in a dialog that saves with the project's version: how to edit each, and what it sends. */
const DIALOGS = [
  {
    name: "Locations" as const,
    open: openLocations,
    field: () => pathField(2),
    value: () => pathField(2).value,
    readOnly: () => pathField(2).readOnly,
    edit: (value: string) => fireEvent.change(pathField(2), { target: { value } }),
    was: "/home/eric/src/circus",
    // What only this dialog sends, for circus with the second location at `value`.
    fields: (value: string) => ({
      locations: [
        { device: "eric-mbp", path: "/Users/eric/src/circus" },
        { device: "devbox", path: value },
      ],
    }),
    stored: (state: MockState) => projectIn(state).locations[1].path,
    mine: "/srv/mine",
    theirs: "/srv/theirs",
  },
  {
    name: "Worktree setup script" as const,
    open: openScript,
    field: script,
    value: () => editorText(script()),
    readOnly: () => editorReadOnly(script()),
    edit: (value: string) => editEditor(script(), value),
    was: seedState().projects.find((p) => p.projectId === "circus")!.setupScript!,
    fields: (value: string) => ({ setupScript: value }),
    stored: (state: MockState) => projectIn(state).setupScript,
    mine: "make mine\n",
    theirs: "make theirs\n",
  },
]

describe.each(DIALOGS)("the dialog of $name", ({ name, open, field, value, readOnly, edit, was, fields, stored, mine, theirs }) => {
  const alert = () => openedDialog().queryByRole("alert")
  const cancel = () => openedDialog().getByRole<HTMLButtonElement>("button", { name: "Cancel" })
  /** The button after "changed elsewhere", whichever it is. */
  const reload = () => openedDialog().getByRole("button", { name: /^(Reload|Discard and reload)$/ })
  /** Another tab saves these fields; this page doesn't know yet. */
  const saveElsewhere = (backend: { client: CircusClient }, theirValue: string) =>
    settle(backend.client.projects.updateProject({ projectId: "circus", ...fields(theirValue) }))

  it("saves only its own fields, with the version it opened on, and closes", async () => {
    const { requests, wrapClient } = recordUpdates()
    const { state } = await renderSettings("circus", seedState(), wrapClient)
    const version = versionOf(state)
    await open()
    expect(value()).toBe(was)
    edit(mine)
    saveButton().focus()
    await save(10)
    // Saving: read-only, not disabled, so nothing loses focus.
    expect(readOnly()).toBe(true)
    expect(openedDialog().getByLabelText("Saving")).toBeTruthy()
    expect(document.activeElement).toBe(saveButton())
    await advance(UPDATE_MS)
    expect(requests).toEqual([{ projectId: "circus", ...fields(mine), expectedUpdatedAt: version }])
    expect(stored(state)).toBe(mine)
    expect(isOpen()).toBe(false)
    // The next opening starts from what was saved, on its version.
    await open()
    expect(value()).toBe(mine)
    edit(theirs)
    await save(UPDATE_MS + 50)
    expect(isOpen()).toBe(false)
    expect(stored(state)).toBe(theirs)
  })

  it("only closes on Save when nothing is changed, or the change was undone", async () => {
    const { requests, wrapClient } = recordUpdates()
    await renderSettings("circus", seedState(), wrapClient)
    await open()
    await save()
    expect(isOpen()).toBe(false)
    await open()
    edit(mine)
    edit(was)
    await save()
    expect(isOpen()).toBe(false)
    expect(requests).toEqual([])
  })

  it("drops the edits on Cancel, Escape and a click outside, and gives focus back to its pencil", async () => {
    const { requests, wrapClient } = recordUpdates()
    await renderSettings("circus", seedState(), wrapClient)
    for (const close of [
      () => fireEvent.click(cancel()),
      () => {
        fireEvent.keyDown(field(), { key: "Escape" })
        // In the script's editor the first one is for leaving it with Tab.
        if (name === "Worktree setup script") {
          expect(isOpen()).toBe(true)
          fireEvent.keyDown(field(), { key: "Escape" })
        }
      },
      pressOutside,
    ]) {
      const pencil = await open()
      expect(value()).toBe(was)
      edit(mine)
      close()
      await advance(50)
      expect(isOpen()).toBe(false)
      expect(document.activeElement).toBe(pencil)
    }
    expect(requests).toEqual([])
  })

  it("can't be closed, or saved again, while it saves", async () => {
    const { requests, wrapClient } = recordUpdates()
    await renderSettings("circus", seedState(), wrapClient)
    await open()
    edit(mine)
    await save(10)
    expect(cancel().disabled).toBe(true)
    fireEvent.keyDown(field(), { key: "Escape" })
    pressOutside()
    fireEvent.submit(field().closest("form")!)
    await advance(10)
    expect(isOpen()).toBe(true)
    expect(value()).toBe(mine)
    await advance(UPDATE_MS)
    expect(isOpen()).toBe(false)
    expect(requests).toHaveLength(1)
  })

  it("is refused once the project was changed elsewhere, and discards the edits and reloads on one press", async () => {
    const { state, backend } = await renderSettings("circus")
    await saveElsewhere(backend, theirs)
    await open()
    edit(mine)
    await save()
    expect(alert()?.textContent).toContain(STALE)
    expect(saveButton().disabled).toBe(true)
    // Enter in a field doesn't get past the disabled Save.
    fireEvent.submit(field().closest("form")!)
    await advance(50)
    // Nothing was overwritten, and nothing typed is lost yet.
    expect(stored(state)).toBe(theirs)
    expect(value()).toBe(mine)

    expect(reload().textContent).toBe("Discard and reload")
    reload().focus()
    await press(reload())
    // No question in between; the dialog stays, on the project as it is now.
    expect(value()).toBe(theirs)
    expect(alert()).toBeNull()
    // The button that had focus is gone.
    expect(document.activeElement).toBe(saveButton())

    // A save after that goes through.
    edit(mine)
    await save()
    expect(isOpen()).toBe(false)
    expect(stored(state)).toBe(mine)
  })

  it("is refused for any other change to the project made elsewhere, too", async () => {
    const { state, backend, queryClient } = await renderSettings("circus")
    await open()
    edit(mine)
    await settle(backend.client.projects.updateProject({ projectId: "circus", name: "circus-ng" }))
    // Known here or not, the edits stay on the version they began on.
    void queryClient.invalidateQueries()
    await advance(50)
    expect(value()).toBe(mine)
    await save()
    expect(alert()?.textContent).toContain(STALE)
    expect(stored(state)).toBe(was)
  })

  it("learns the newer version on a refusal: undoing the edits takes it, and so does the next opening", async () => {
    const { backend } = await renderSettings("circus")
    await saveElsewhere(backend, theirs)
    await open()
    edit(mine)
    await save()
    await advance(50)
    edit(was)
    await advance(50)
    expect(value()).toBe(theirs)
    expect(alert()).toBeNull()

    // Cancelled after a refusal, it opens again on the project as it is now.
    await saveElsewhere(backend, was)
    edit(mine)
    await save()
    fireEvent.click(cancel())
    await advance(50)
    await open()
    expect(value()).toBe(was)
    expect(alert()).toBeNull()
  })

  it("says when the reload fails, and lets it be tried again", async () => {
    let down = false
    const { backend } = await renderSettings("circus", seedState(), (client) => ({
      ...client,
      projects: {
        ...client.projects,
        listProjects: () => (down ? Promise.reject(new ApiError("internal", "x")) : client.projects.listProjects()),
      },
    }))
    await saveElsewhere(backend, theirs)
    await open()
    edit(mine)
    await save()
    down = true
    reload().focus()
    await press(reload())
    expect(openedDialog().getByText(/went wrong/)).toBeTruthy()
    expect(openedDialog().getByText(STALE)).toBeTruthy()
    // The edits are only discarded by a reload that worked.
    expect(value()).toBe(mine)
    expect(document.activeElement).toBe(reload())
    down = false
    await press(reload())
    expect(value()).toBe(theirs)
    expect(alert()).toBeNull()
  })

  it("follows changes made elsewhere while it has no edits, keeping focus", async () => {
    const { state, backend, queryClient } = await renderSettings("circus")
    await open()
    field().focus()
    await saveElsewhere(backend, theirs)
    void queryClient.invalidateQueries()
    await advance(50)
    expect(value()).toBe(theirs)
    expect(document.activeElement).toBe(field())
    // It is on the new version: a save goes through.
    edit(mine)
    await save()
    expect(isOpen()).toBe(false)
    expect(stored(state)).toBe(mine)
  })

  it("takes the new version without a conflict when it already holds the new values", async () => {
    const { state, backend, queryClient } = await renderSettings("circus")
    await open()
    edit(mine)
    await saveElsewhere(backend, mine)
    void queryClient.invalidateQueries()
    await advance(50)
    expect(value()).toBe(mine)
    edit(theirs)
    await save()
    expect(isOpen()).toBe(false)
    expect(stored(state)).toBe(theirs)
  })

  it("drops the error of a save that went through after all, keeping what was typed", async () => {
    let lose = true
    // Kept as typed: the server stores the path without the spaces.
    const typed = mine.startsWith("/") ? `${mine} ` : mine
    const { state, queryClient } = await renderSettings("circus", seedState(), (client) => ({
      ...client,
      projects: {
        ...client.projects,
        updateProject: async (req) => {
          const saved = await client.projects.updateProject(req)
          if (lose) throw new ApiError("unavailable", "down")
          return saved
        },
      },
    }))
    await open()
    edit(typed)
    await save()
    expect(alert()?.textContent).toMatch(/reach the server/)
    void queryClient.invalidateQueries()
    await advance(50)
    expect(alert()).toBeNull()
    expect(value()).toBe(typed)
    // It is on the new version: the next save goes through.
    lose = false
    edit(theirs)
    await save()
    expect(isOpen()).toBe(false)
    expect(stored(state)).toBe(theirs)
  })

  it.each(["undone", "the same as the other tab's"])(
    "drops the notice once its edits are %s and the project is fetched again",
    async (how) => {
      const { state, backend, queryClient } = await renderSettings("circus")
      await saveElsewhere(backend, theirs)
      await open()
      edit(mine)
      await save()
      expect(alert()?.textContent).toContain(STALE)
      edit(how === "undone" ? was : theirs)
      void queryClient.invalidateQueries()
      await advance(50)
      expect(alert()).toBeNull()
      expect(value()).toBe(theirs)
      expect(saveButton().disabled).toBe(false)
      edit(mine)
      await save()
      expect(isOpen()).toBe(false)
      expect(stored(state)).toBe(mine)
    },
  )

  it("can't be edited or saved while it reloads, but can be closed", async () => {
    let release = () => {}
    let hold = false
    const { requests, wrapClient } = recordUpdates()
    const { backend } = await renderSettings("circus", seedState(), (client) => ({
      ...wrapClient(client),
      projects: {
        ...wrapClient(client).projects,
        listProjects: async () => {
          if (hold) await new Promise<void>((resolve) => (release = resolve))
          return client.projects.listProjects()
        },
      },
    }))
    await saveElsewhere(backend, theirs)
    await open()
    edit(mine)
    await save(UPDATE_MS + 50)
    hold = true
    await press(reload())
    expect(readOnly()).toBe(true)
    fireEvent.submit(field().closest("form")!)
    await advance(UPDATE_MS + 50)
    expect(requests).toHaveLength(1)
    await press(cancel())
    expect(isOpen()).toBe(false)
    hold = false
    act(() => release())
    await advance(50)
    await open()
    expect(readOnly()).toBe(false)
    expect(value()).toBe(theirs)
    expect(alert()).toBeNull()
  })

  it("doesn't show an earlier failed reload with the next notice", async () => {
    let down = false
    const { backend, queryClient } = await renderSettings("circus", seedState(), (client) => ({
      ...client,
      projects: {
        ...client.projects,
        listProjects: () => (down ? Promise.reject(new ApiError("internal", "x")) : client.projects.listProjects()),
      },
    }))
    await saveElsewhere(backend, theirs)
    await open()
    edit(mine)
    // The page can't learn the newer version, so the notice stays.
    down = true
    await save()
    await press(reload())
    expect(openedDialog().getByText(/went wrong/)).toBeTruthy()
    edit(was)
    down = false
    void queryClient.invalidateQueries()
    await advance(50)
    expect(alert()).toBeNull()
    await saveElsewhere(backend, was)
    edit(mine)
    await save()
    expect(alert()?.textContent).toContain(STALE)
    expect(openedDialog().queryByText(/went wrong/)).toBeNull()
  })

  it("doesn't take what the page's other dialogs saved for a change elsewhere", async () => {
    const { requests, wrapClient } = recordUpdates()
    const { state } = await renderSettings("circus", seedState(), wrapClient)
    await openDialog("Edit repository URL")
    fireEvent.change(openedDialog().getByRole("textbox"), { target: { value: "git@github.com:o/c.git" } })
    await save(UPDATE_MS + 50)
    await openDialog("Rename project")
    fireEvent.change(openedDialog().getByRole("textbox"), { target: { value: "circus-ng" } })
    await save(UPDATE_MS + 50)
    const version = versionOf(state)
    await open()
    edit(mine)
    await save(UPDATE_MS + 50)
    expect(isOpen()).toBe(false)
    expect(requests.at(-1)).toEqual({ projectId: "circus", ...fields(mine), expectedUpdatedAt: version })
    expect(projectIn(state)).toMatchObject({ name: "circus-ng", repoUrl: "git@github.com:o/c.git" })
  })

  it("stays open with the reason when the server can't be reached, until the next save", async () => {
    const { wrapClient } = recordUpdates([new ApiError("unavailable", "down")])
    const { state } = await renderSettings("circus", seedState(), wrapClient)
    await open()
    edit(mine)
    await save(UPDATE_MS + 50)
    expect(alert()?.textContent).toMatch(/reach the server/)
    expect(value()).toBe(mine)
    expect(readOnly()).toBe(false)
    expect(cancel().disabled).toBe(false)
    expect(stored(state)).toBe(was)
    await save(UPDATE_MS + 50)
    expect(isOpen()).toBe(false)
    expect(stored(state)).toBe(mine)
  })

  it("opens again without what an earlier opening said", async () => {
    const { wrapClient } = recordUpdates([new ApiError("unavailable", "down"), new ApiError("aborted", "changed")])
    await renderSettings("circus", seedState(), wrapClient)
    for (const said of [/reach the server/, /changed elsewhere/]) {
      await open()
      expect(alert()).toBeNull()
      expect(value()).toBe(was)
      edit(mine)
      await save(UPDATE_MS + 50)
      expect(alert()?.textContent).toMatch(said)
      await press(cancel())
    }
    await open()
    expect(alert()).toBeNull()
    expect(value()).toBe(was)
    expect(saveButton().disabled).toBe(false)
  })

  it("leaves the page when a save finds the project gone", async () => {
    const { backend, router } = await renderSettings("circus")
    await settle(backend.client.projects.deleteProject({ projectId: "circus" }))
    await open()
    edit(mine)
    await save(100)
    expect(router.state.location.pathname).toBe("/")
  })
})

describe("the locations", () => {
  it("shows the default directory and a removed device", async () => {
    const state = seedState()
    const circus = projectIn(state)
    circus.locations = [at("devbox", ""), at("gone-box", "/srv/circus")]
    await renderSettings("circus", state)
    await openLocations()
    expect(pathField(1).value).toBe("")
    expect(pathField(1).placeholder).toBe("~/circus/projects/circus")
    expect(openedDialog().getByText("default")).toBeTruthy()
    expect(deviceField(2).textContent).toContain("removed")

    // Nothing was edited: the removed device isn't an error yet, and there is nothing to save.
    await save()
    expect(isOpen()).toBe(false)

    // Changing the locations needs it fixed. The added row goes to a device
    // without a default location yet.
    await openLocations()
    fireEvent.click(openedDialog().getByRole("button", { name: "Add location" }))
    expect(deviceField(3).textContent).toContain("eric-mbp")
    await save()
    expect(openedDialog().getByText(DEVICE_REMOVED)).toBeTruthy()
    fireEvent.click(openedDialog().getByRole("button", { name: "Remove location 2" }))
    await save()
    expect(isOpen()).toBe(false)
    expect(circus.locations).toEqual([at("devbox", ""), at("eric-mbp", "")])
  })

  it("marks a device that is offline, whose folders can't be browsed", async () => {
    await renderSettings("toolbox")
    await openLocations()
    const browse = (device: string) =>
      openedDialog().getByRole<HTMLButtonElement>("button", { name: `Browse folders on ${device}` })
    expect(deviceField(1).textContent).toBe("eric-winoffline")
    expect(browse("eric-win").disabled).toBe(true)
    expect(deviceField(2).textContent).toBe("devbox")
    expect(browse("devbox").disabled).toBe(false)
  })

  it("can all be removed", async () => {
    const { state } = await renderSettings("circus")
    await openLocations()
    fireEvent.click(openedDialog().getByRole("button", { name: "Remove location 2" }))
    fireEvent.click(openedDialog().getByRole("button", { name: "Remove location 1" }))
    expect(openedDialog().getByText("No locations. Add one to start sessions on a device.")).toBeTruthy()
    await save()
    expect(isOpen()).toBe(false)
    expect(projectIn(state).locations).toEqual([])
    expect(valueOf("Edit locations").textContent).toBe("Not set")
  })

  it("doesn't note the default directory of an added row", async () => {
    await renderSettings("circus")
    await openLocations()
    fireEvent.click(openedDialog().getByRole("button", { name: "Add location" }))
    await advance(10)
    expect(pathField(3).value).toBe("")
    expect(pathField(3).hasAttribute("aria-describedby")).toBe(false)
  })

  it("shows the server's refusal of a path under it", async () => {
    const { wrapClient } = recordUpdates([new ApiError("invalid_argument", "x", "locations[1].path")])
    await renderSettings("circus", seedState(), wrapClient)
    await openLocations()
    fireEvent.change(pathField(2), { target: { value: "/srv/c" } })
    await save(UPDATE_MS + 50)
    expect(pathField(2).getAttribute("aria-invalid")).toBe("true")
    const alert = openedDialog().getByRole("alert")
    expect(alert.textContent).toBe("This path can't be used on its device.")
    expect(pathField(2).closest("li")!.contains(alert)).toBe(true)
    fireEvent.change(pathField(2), { target: { value: "/srv/d" } })
    expect(openedDialog().queryByRole("alert")).toBeNull()
  })

  it("can't be saved before the devices are known, and says so", async () => {
    const { requests, wrapClient } = recordUpdates()
    await renderSettings("circus", seedState(), (client) => ({
      ...wrapClient(client),
      machines: { ...client.machines, listDevices: () => new Promise(() => {}) },
    }))
    await openLocations()
    fireEvent.change(pathField(2), { target: { value: "/srv/c" } })
    await save()
    expect(openedDialog().getByRole("alert").textContent).toBe("Devices aren't available yet. Try again in a moment.")
    expect(requests).toEqual([])
  })

  it("keeps its dialog when Escape closes the folder picker over it", async () => {
    await renderSettings("circus")
    await openLocations()
    fireEvent.change(pathField(2), { target: { value: "/srv" } })
    await press(openedDialog().getByRole("button", { name: "Browse folders on devbox" }))
    const picker = screen.getByRole("dialog", { name: "Folders on devbox" })
    fireEvent.keyDown(within(picker).getByRole("combobox"), { key: "Escape" })
    await advance(50)
    expect(picker.isConnected).toBe(false)
    expect(screen.getByRole("dialog", { name: "Edit locations" })).toBeTruthy()
    expect(pathField(2).value).toBe("/srv")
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
    await openLocations()
    // eric-mbp:/Users/eric/src/circus is circus's own.
    expect(noteOf(1)).toBeUndefined()
    expect(noteOf(2)).toBe("Also used by projects palace and toolbox")
    await i18n.changeLanguage("zh-CN")
    await advance(0)
    expect(noteOf(2)).toBe("项目 palace 和 toolbox 也使用这个位置")
  })

  it("follows the path as it is edited", async () => {
    await renderSettings("palace", sharedState())
    await openLocations()
    expect(noteOf(3)).toBe("Also used by projects circus and toolbox")
    fireEvent.change(pathField(2), { target: { value: "/Users/eric/src/circus/" } })
    expect(noteOf(2)).toBe("Also used by project circus")
    fireEvent.change(pathField(2), { target: { value: "/Users/eric/src/Circus" } })
    expect(noteOf(2)).toBeUndefined()
    fireEvent.change(pathField(2), { target: { value: "" } })
    expect(noteOf(2)).toBeUndefined()
  })
})

describe("a removed device whose name is enrolled again", () => {
  it("is marked as replaced, and saving binds the new device", async () => {
    const state = seedState()
    const circus = projectIn(state)
    circus.locations = [at("devbox", "/srv/circus")]
    // devbox was revoked and a new device joined under the same name.
    state.devices.find((d) => d.name === "devbox")!.deviceId = "device-devbox-2"
    const { backend } = await renderSettings("circus", state)
    expect((await settle(backend.client.projects.getProject({ projectId: "circus" }))).locations[0].deviceRevoked).toBe(true)

    await openLocations()
    expect(deviceField(1).textContent).toContain("devbox")
    expect(deviceField(1).textContent).toContain("replaced")
    expect(openedDialog().getByText("A new device took this name. Save to use the new device.")).toBeTruthy()
    // Nothing was edited, but there is something to save.
    await save()
    expect(isOpen()).toBe(false)
    expect(circus.locations).toEqual([{ device: "devbox", path: "/srv/circus", deviceId: "device-devbox-2" }])
    expect((await settle(backend.client.projects.getProject({ projectId: "circus" }))).locations[0].deviceRevoked).toBe(false)
    await openLocations()
    expect(deviceField(1).textContent).toBe("devbox")
  })
})

describe("adding a location", () => {
  it("asks for a path, with focus, once every device has a default location", async () => {
    const state = seedState()
    projectIn(state).locations = state.devices.map((d) => at(d.name, ""))
    await renderSettings("circus", state)
    await openLocations()
    fireEvent.click(openedDialog().getByRole("button", { name: "Add location" }))
    await advance(0)
    expect(document.activeElement).toBe(pathField(5))
    expect(pathField(5).placeholder).toBe("/home/…")
    expect(deviceField(5).textContent).toContain("devbox")
  })
})

describe("a device removed while the dialog is open", () => {
  it("refreshes the devices when the server refuses it", async () => {
    const { state } = await renderSettings("circus")
    await openLocations()
    expect(deviceField(2).textContent).toContain("devbox")
    // devbox is revoked after the devices were loaded.
    state.devices = state.devices.filter((d) => d.name !== "devbox")
    fireEvent.change(pathField(2), { target: { value: "/srv/c" } })
    await save(100)
    expect(isOpen()).toBe(true)
    expect(deviceField(2).textContent).toContain("removed")
    expect(within(pathField(2).closest("li")!).getByText(DEVICE_REMOVED)).toBeTruthy()
  })
})

describe("default folders", () => {
  /**
   * The locations dialog of "fresh", whose locations are default folders on
   * these devices, after starting a session in each and then running `edit`
   * on the mock's state.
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
    await openLocations()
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
    // While folders only wait, the projects are read again once a minute; the open dialog follows.
    await advance(PROJECTS_WAITING_INTERVAL_MS)
    expect(statusOf("eric-win")?.textContent).toBe("Waiting for eric-win to come online")
    const devbox = statusOf("devbox")!
    expect(devbox.textContent).toBe("Ready at /home/eric/circus/projects/fresh")
    expect(statusOf("eric-mbp")?.textContent).toBe("Ready at /Users/eric/circus/projects/fresh")
    // The path field describes it.
    expect(document.getElementById(pathField(1).getAttribute("aria-describedby")!)?.textContent).toBe(devbox.textContent)
    expect(state.sessions.length).toBeGreaterThan(0)
    // The page's row says where the first one is now, too.
    await press(openedDialog().getByRole("button", { name: "Cancel" }))
    expect(valueOf("Edit locations").textContent).toBe("devbox:/home/eric/circus/projects/fresh and 2 more")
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
    await openLocations()
    expect(pathField(1).value).toBe("/Users/eric/src/circus")
    expect(document.querySelector("[data-workspace]")).toBeNull()
  })
})

/** The page's Delete, which opens the dialog. */
const deleteButton = (name = "Delete") => screen.getByRole("button", { name })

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

  const openDelete = async (name?: string) => {
    await press(deleteButton(name), 10)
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
    const dialog = within(await openDelete())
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
    const dialog = within(await openDelete())
    expect(dialog.getAllByRole("checkbox")).toHaveLength(1)
    expect(dialog.getByText("eric-mbp is offline, so /Users/eric/circus/projects/fresh stays on it.")).toBeTruthy()
  })

  it("drops the tick of a device that goes offline while the dialog is open, and keeps focus in it", async () => {
    const requests: { removeWorkspacesOn?: string[] }[] = []
    const { state } = await renderDeletable("", (client) => ({
      ...client,
      projects: { ...client.projects, deleteProject: (req) => (requests.push(req), client.projects.deleteProject(req)) },
    }))
    const dialog = within(await openDelete())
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
    const dialog = within(await openDelete())
    expect(dialog.getByRole("status").textContent).toBe("Checking which devices are online")
    expect(dialog.queryAllByRole("checkbox")).toEqual([])
    act(() => release())
    await advance(50)
    expect(dialog.queryByRole("status")).toBeNull()
    expect(dialog.getAllByRole("checkbox")).toHaveLength(2)
  })

  it("offers nothing for a folder that isn't ready", async () => {
    await renderDeletable("https://example.com/slow.git", undefined, ["devbox", "eric-mbp"])
    const dialog = await openDelete()
    expect(within(dialog).queryAllByRole("checkbox")).toEqual([])
    expect(within(dialog).queryByText(/eric-mbp|devbox/)).toBeNull()
  })

  it("sends no device when nothing is ticked", async () => {
    const requests: { removeWorkspacesOn?: string[] }[] = []
    await renderDeletable("", (client) => ({
      ...client,
      projects: { ...client.projects, deleteProject: (req) => (requests.push(req), client.projects.deleteProject(req)) },
    }))
    const dialog = within(await openDelete())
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
    const dialog = within(await openDelete())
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
    const dialog = within(await openDelete())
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
    fireEvent.click(within(await openDelete()).getAllByRole("checkbox")[0])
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
    fireEvent.click(within(await openDelete()).getAllByRole("checkbox")[0])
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
    const dialog = within(await openDelete("删除"))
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

describe("archiving a project", () => {
  it("isn't there yet: its button does nothing", async () => {
    const { requests, wrapClient } = recordUpdates()
    const { state, router } = await renderSettings("circus", seedState(), wrapClient)
    const button = section("Archive and delete").getByRole("button", { name: "Archive" })
    expect(document.getElementById(button.getAttribute("aria-describedby")!)?.textContent).toBe(
      "An archived project leaves the sidebar; its sessions and data are kept.",
    )
    const before = structuredClone({ projects: state.projects, sessions: state.sessions })
    await press(button, UPDATE_MS + 50)
    expect(isOpen()).toBe(false)
    expect(screen.queryByRole("alert")).toBeNull()
    expect(router.state.location.pathname).toBe("/p/circus/settings")
    expect(requests).toEqual([])
    expect({ projects: state.projects, sessions: state.sessions }).toEqual(before)
  })
})

describe("deleting a project", () => {
  it("is the last row, with what it does beside the button", async () => {
    await renderSettings("circus")
    const button = deleteButton()
    // Nothing on the page comes after it.
    expect(screen.getAllByRole("button").at(-1)).toBe(button)
    expect(section("Archive and delete").getByText("Delete project")).toBeTruthy()
    expect(document.getElementById(button.getAttribute("aria-describedby")!)?.textContent).toBe(
      "Deletes the project and all of its data. This can't be undone.",
    )
  })

  it("takes a project already gone (deleted elsewhere) as deleted", async () => {
    const { queryClient, router, backend } = await renderSettings("circus")
    // Another tab deleted it; this page's copy still has it.
    await settle(backend.client.projects.deleteProject({ projectId: "circus" }))
    fireEvent.click(deleteButton())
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
    const button = deleteButton()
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
      fireEvent.click(deleteButton())
      await advance(10)
      expect(within(screen.getByRole("dialog")).getByText("All of the project's data is deleted too.")).toBeTruthy()
      expect(calls).toEqual([])
      cleanup()
    }
  })

  it("says so in Chinese", async () => {
    await i18n.changeLanguage("zh-CN")
    await renderSettings("circus", deletable())
    fireEvent.click(deleteButton("删除"))
    await advance(10)
    expect(within(screen.getByRole("dialog")).getByText("这个项目的全部数据也会被删除。")).toBeTruthy()
  })

  it("forgets what was held of its Ledger", async () => {
    const { queryClient } = await renderSettings("circus", deletable())
    queryClient.setQueryData(queryKeys.decision("circus", 4, ""), { number: 4 })
    fireEvent.click(deleteButton())
    await advance(10)
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Delete" }))
    await advance(50)
    expect(queryClient.getQueryCache().findAll({ queryKey: queryKeys.ledgerAll("circus") })).toEqual([])
  })
})

const ledgerSwitch = () => screen.getByRole("switch", { name: "Ledger and Issues" })

describe("the Ledger and issues switch", () => {
  it("shows whether the project keeps a Ledger, and turns it off and on at once, on its own", async () => {
    const { requests, wrapClient } = recordUpdates()
    const { state } = await renderSettings("circus", seedState(), wrapClient)
    expect(ledgerSwitch().getAttribute("aria-checked")).toBe("true")
    expect(ledgerSwitch().getAttribute("aria-describedby")).toBe("project-ledger-and-issues-description")
    expect(screen.getByText(
        "The decision Ledger and Issues, which sessions read and add to. A change applies to sessions created afterwards. Turning them off keeps their data.",
      )).toBeTruthy()
    const version = state.projects.find((p) => p.projectId === "circus")!.updatedAtUnixMs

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

    fireEvent.click(ledgerSwitch())
    await advance(UPDATE_MS + 50)
    expect(requests.at(-1)).toEqual({ projectId: "circus", ledgerAndIssues: true })
    expect(ledgerSwitch().getAttribute("aria-checked")).toBe("true")
    expect(stored.ledgerAndIssues).toBe(true)
  })

  it("is never guarded by the version the page has", async () => {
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
    expect(screen.getByRole("alert").textContent).toBe("Couldn't turn the Ledger and Issues off: Can't reach the server. Try again.")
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
    expect(screen.getByText("决策 Ledger 与 Issue，供会话读取和补充。更改只对之后新建的会话生效，关闭后数据仍会保留。")).toBeTruthy()
    fireEvent.click(screen.getByRole("switch", { name: "Ledger 与 Issue" }))
    await advance(UPDATE_MS + 50)
    expect(screen.getByRole("alert").textContent).toBe("无法开启 Ledger 与 Issue：无法连接服务器，请重试。")
  })
})

describe("providers", () => {
  it("are not the project's to choose: new sessions choose a model", async () => {
    await renderSettings("circus")
    expect(screen.queryByText(/provider/i)).toBeNull()
  })
})

describe("the worktree setup script", () => {
  it("says what it is for, which variables it gets and how large it is", async () => {
    await renderSettings("circus")
    await openScript()
    expect(openedDialog().getByText(/^When a main session starts, Circus writes this script/)).toBeTruthy()
    const variables = openedDialog().getByRole("table", { name: "The script receives these environment variables" })
    expect(within(variables).getAllByRole("row").map((row) => row.textContent)).toEqual([
      "CIRCUS_WORKTREEThe new worktree's directory. The script runs there.",
      "CIRCUS_PROJECT_DIRThe repository root (the main checkout). Copy files such as .env from there.",
    ])
    editEditor(script(), "x".repeat(1536))
    // The size, then how to leave the editor.
    const described = script().getAttribute("aria-describedby")!.split(" ")
    expect(described.map((id) => document.getElementById(id)?.textContent)).toEqual([
      "1.5 of 16 KiB",
      "Tab indents. To leave the editor, press Escape, then Tab.",
    ])
  })

  it("copies a variable's name, saying so for a moment", async () => {
    const writeText = vi.fn(async () => {})
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true })
    onTestFinished(() => void Reflect.deleteProperty(navigator, "clipboard"))
    await renderSettings("circus")
    await openScript()
    const copied = () => openedDialog().getAllByRole("button", { name: /^Copy / }).map((b) => b.getAttribute("data-copy"))
    await press(openedDialog().getByRole("button", { name: "Copy CIRCUS_PROJECT_DIR" }))
    expect(writeText.mock.calls).toEqual([["CIRCUS_PROJECT_DIR"]])
    expect(copied()).toEqual(["idle", "copied"])
    await advance(COPY_DONE_MS)
    expect(copied()).toEqual(["idle", "idle"])
    // Copying is no edit, and doesn't submit the dialog's form.
    expect(isOpen()).toBe(true)
  })

  it("opens with focus in the editor, where Enter starts a new line", async () => {
    await renderSettings("palace")
    await openScript()
    expect(document.activeElement).toBe(script())
    editEditor(script(), "make")
    fireEvent.keyDown(script(), { key: "Enter", keyCode: 13 })
    await advance(50)
    expect(isOpen()).toBe(true)
    expect(editorText(script()).split("\n")).toHaveLength(2)
  })

  it("isn't closed by two Escapes with typing in between", async () => {
    await renderSettings("palace")
    await openScript()
    fireEvent.keyDown(script(), { key: "Escape", keyCode: 27 })
    fireEvent.keyDown(script(), { key: "l", keyCode: 76 })
    editEditor(script(), "l")
    fireEvent.keyDown(script(), { key: "Escape", keyCode: 27 })
    await advance(50)
    expect(isOpen()).toBe(true)
    expect(editorText(script())).toBe("l")
    // The second in a row does close it.
    fireEvent.keyDown(script(), { key: "Escape", keyCode: 27 })
    await advance(50)
    expect(isOpen()).toBe(false)
  })

  it("keeps the dialog's height when a save is refused, until the next edit", async () => {
    // No layout here: the body is 300px high, 336px with a notice in it.
    const real = globalThis.getComputedStyle
    const body = () => document.querySelector<HTMLElement>('[data-slot="dialog-body"]')!
    vi.spyOn(globalThis, "getComputedStyle").mockImplementation((element, pseudo) => {
      const style = real(element, pseudo)
      if (element !== body()) return style
      const notice = body().querySelector('[role="alert"]')?.parentElement
      const height = notice && notice.style.display !== "none" ? "336px" : "300px"
      return new Proxy(style, {
        get(target, key) {
          if (key === "height") return height
          const value: unknown = Reflect.get(target, key, target)
          return typeof value === "function" ? value.bind(target) : value
        },
      })
    })
    await renderSettings("palace")
    await openScript()
    editEditor(script(), "x".repeat(16 * 1024 + 1))
    expect(body().style.height).toBe("")
    await save()
    const notice = openedDialog().getByRole("alert")
    expect(body().style.height).toBe("300px")
    expect(notice.parentElement!.style.display).toBe("")
    editEditor(script(), "make")
    expect(openedDialog().queryByRole("alert")).toBeNull()
    expect(body().style.height).toBe("")
  })

  it("refuses a script that is under 16 KiB in characters but over it in bytes", async () => {
    await renderSettings("palace")
    await openScript()
    editEditor(script(), "é".repeat(9_000))
    expect(document.querySelector("#project-setup-script-size")?.textContent).toBe("18000 of 16384 bytes: 1616 over the limit")
    await save()
    expect(screen.getByText("The script is too long (at most 16 KiB).")).toBeTruthy()
  })

  it("shows the server's refusal of the script in the dialog", async () => {
    await renderSettings("palace", seedState(), (client) => ({
      ...client,
      projects: {
        ...client.projects,
        updateProject: async () => {
          throw new ApiError("invalid_argument", "setup_script is not valid UTF-8", "setup_script")
        },
      },
    }))
    await openScript()
    editEditor(script(), "make")
    await save()
    expect(screen.getByText("setup_script is not valid UTF-8")).toBeTruthy()
    // An edit clears it.
    editEditor(script(), "make deps")
    expect(screen.queryByText("setup_script is not valid UTF-8")).toBeNull()
  })

  it("refuses a script past 16 KiB before saving", async () => {
    const saves = vi.fn()
    await renderSettings("palace", seedState(), (client) => ({
      ...client,
      projects: { ...client.projects, updateProject: (req) => (saves(), client.projects.updateProject(req)) },
    }))
    await openScript()
    editEditor(script(), "x".repeat(16 * 1024 + 1))
    expect(document.querySelector("#project-setup-script-size")?.textContent).toBe("16385 of 16384 bytes: 1 over the limit")
    await save()
    expect(saves).not.toHaveBeenCalled()
    expect(screen.getByText("The script is too long (at most 16 KiB).")).toBeTruthy()
  })
})
