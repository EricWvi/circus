import { describe, expect, it, vi } from "vitest"

import { ApiError, type ErrorCode } from "@/api/errors"
import type { CircusClient, Effort, SettingsChange } from "@/api/types"
import type { LanguagePreference } from "@/i18n/language"
import { DEFAULT_APPEARANCE, type TextSize, type Theme } from "@/settings/appearance"

import { createMockBackend, LOGIN_FAILURE_WINDOW_MS, MAX_LOGIN_FAILURES } from "./backend"
import { TEAM_MAIN_ID } from "./agent-team"
import { addProvidersDemo } from "./devices-demo"
import { parsePersisted, serialize, VERSION } from "./persist"
import {
  DEV_SETUP_TOKEN,
  freshState,
  mockAgent,
  addModelWindows,
  addTeamDemo,
  MOCK_CODEX_CHATGPT_ID,
  MOCK_LOGIN_METHODS,
  OIDC_SETUP_EMAIL,
  SEED_OWNER_ID,
  seedMachine,
  seedState,
  type MockState,
} from "./state"

/** The state, signed in as the demo data's owner. */
function asOwner(state: MockState): MockState {
  state.cookie = SEED_OWNER_ID
  return state
}

function backend(state: MockState = seedState(), now?: () => number) {
  return createMockBackend({ state, latency: () => 0, now })
}

const eric = { email: "eric@example.com", password: "circus" }
const dev = { email: "dev@example.com", password: "circus" }
const methods = MOCK_LOGIN_METHODS

async function signedIn(): Promise<CircusClient> {
  const { client } = backend()
  await client.auth.login(eric)
  return client
}

async function expectCode(promise: Promise<unknown>, code: ErrorCode) {
  const error = await promise.then(
    () => undefined,
    (e: unknown) => e,
  )
  expect(error).toBeInstanceOf(ApiError)
  expect((error as ApiError).code).toBe(code)
}

/** The field a rejected call's error names. */
async function fieldOf(promise: Promise<unknown>) {
  const error = await promise.then(
    () => undefined,
    (e: unknown) => e,
  )
  expect(error).toBeInstanceOf(ApiError)
  return (error as ApiError).field
}

const mbp = (path: string) => ({ device: "eric-mbp", path })

describe("auth", () => {
  const setupReq = { token: DEV_SETUP_TOKEN, email: "Admin@Example.com ", password: "password1", displayName: "Ada" }

  it("reports needs_setup until a super user exists", async () => {
    const { client } = backend(freshState())
    expect(await client.auth.whoAmI()).toEqual({ kind: "needs_setup", methods })
  })

  it("checks the setup token before anything else", async () => {
    const { client } = backend(freshState())
    await expectCode(
      client.auth.setup({ token: "nope", email: "not an email", password: "x", displayName: "x" }),
      "permission_denied",
    )
    expect(await fieldOf(client.auth.setup({ ...setupReq, token: "" }))).toBe("token")
    expect(await client.auth.whoAmI()).toEqual({ kind: "needs_setup", methods })
  })

  it("creates the super user with a normalized email and signs them in", async () => {
    const { client } = backend(freshState())
    const user = await client.auth.setup(setupReq)
    expect(user).toMatchObject({ email: "admin@example.com", role: "super" })
    expect(await client.auth.whoAmI()).toEqual({ kind: "signed_in", user })
  })

  it("allows a single super user", async () => {
    const { client } = backend(freshState())
    await client.auth.setup(setupReq)
    await expectCode(client.auth.setup({ ...setupReq, email: "other@example.com" }), "already_exists")
    // A wrong token still learns nothing.
    await expectCode(client.auth.setup({ ...setupReq, token: "nope" }), "permission_denied")
    // The server names the field, as it does for a missing token.
    expect(await fieldOf(client.auth.setup({ ...setupReq, token: "nope" }))).toBe("token")
  })

  it("names the invalid field", async () => {
    const { client } = backend(freshState())
    await expectCode(client.auth.setup({ ...setupReq, email: "" }), "invalid_argument")
    for (const email of ["", "no-at", "a@@b", "@b", "a@", "a b@c", `${"a".repeat(250)}@b.cd`]) {
      expect(await fieldOf(client.auth.setup({ ...setupReq, email }))).toBe("email")
    }
    for (const password of ["short", "x".repeat(73)]) {
      expect(await fieldOf(client.auth.setup({ ...setupReq, password }))).toBe("password")
    }
  })

  it("signs in by email with the user's role", async () => {
    const { client } = backend()
    expect(await client.auth.whoAmI()).toEqual({ kind: "signed_out", methods })
    expect(await client.auth.login({ ...dev, email: " DEV@example.com" })).toMatchObject({
      email: "dev@example.com",
      role: "user",
    })
    await client.auth.logout()
    expect(await client.auth.login(eric)).toMatchObject({ role: "super" })
  })

  it("rejects wrong credentials", async () => {
    const { client } = backend()
    await expectCode(client.auth.login({ ...eric, password: "wrong" }), "unauthenticated")
    await expectCode(client.auth.login({ ...eric, email: "nobody@example.com" }), "unauthenticated")
    expect(await client.auth.whoAmI()).toEqual({ kind: "signed_out", methods })
  })

  it("limits failed sign-ins per email", async () => {
    let at = 0
    const { client } = backend(seedState(), () => at)
    for (let i = 0; i < MAX_LOGIN_FAILURES; i++) {
      await expectCode(client.auth.login({ ...eric, password: "wrong" }), "unauthenticated")
    }
    await expectCode(client.auth.login(eric), "resource_exhausted")
    expect(await client.auth.login(dev)).toMatchObject({ email: dev.email })
    at += LOGIN_FAILURE_WINDOW_MS
    expect(await client.auth.login(eric)).toMatchObject({ email: eric.email })
  })

  it("keeps each user's data to themselves", async () => {
    const { client } = backend()
    await client.auth.login(dev)
    expect(await client.projects.listProjects()).toEqual([])
    await expectCode(client.projects.getProject({ projectId: "circus" }), "not_found")
  })

  it("signs in through the mock OIDC provider", async () => {
    const notes: string[] = []
    const { client } = createMockBackend({ state: seedState(), latency: () => 0, note: (n) => notes.push(n) })
    await client.oidc.startLogin("/p/circus")
    expect(await client.auth.whoAmI()).toMatchObject({ user: { email: eric.email, role: "super" } })
    expect(notes).toHaveLength(1)
  })

  it("can run without an OIDC provider", async () => {
    const { client } = createMockBackend({ state: seedState(), latency: () => 0, oidc: false })
    expect(await client.auth.whoAmI()).toEqual({ kind: "signed_out", methods: { password: true } })
    await expectCode(client.oidc.startLogin(), "failed_precondition")
  })

  it("sets up through the mock OIDC provider with the same token rules", async () => {
    const { client } = backend(freshState())
    await expectCode(client.oidc.startSetup("nope"), "permission_denied")
    await client.oidc.startSetup(DEV_SETUP_TOKEN)
    expect(await client.auth.whoAmI()).toMatchObject({
      user: { email: OIDC_SETUP_EMAIL, role: "super" },
    })
    await expectCode(client.oidc.startSetup(DEV_SETUP_TOKEN), "already_exists")
  })

  it("rejects every non-auth call when signed out", async () => {
    const { client } = backend()
    await expectCode(client.projects.listProjects(), "unauthenticated")
    await expectCode(client.projects.getProject({ projectId: "circus" }), "unauthenticated")
    await expectCode(client.projects.createProject({ repoUrl: "", name: "x", locations: [mbp("/x")] }), "unauthenticated")
    await expectCode(client.machines.listDevices(), "unauthenticated")
    await expectCode(client.sessions.listSessions({}), "unauthenticated")
  })

  it("signs out", async () => {
    const client = await signedIn()
    await client.auth.logout()
    expect(await client.auth.whoAmI()).toEqual({ kind: "signed_out", methods })
    await expectCode(client.projects.listProjects(), "unauthenticated")
  })

  it("keeps each user's settings, developer mode off and auto-archive at 14 days by default, across sign-ins", async () => {
    const state = seedState()
    const { client } = backend(state)
    await expectCode(client.auth.updateSettings({ developerMode: true }), "unauthenticated")
    expect(await client.auth.login(eric)).toMatchObject({ developerMode: false, autoArchiveDays: 14 })
    expect(await client.auth.updateSettings({ developerMode: true })).toMatchObject({
      email: eric.email,
      developerMode: true,
      autoArchiveDays: 14,
    })
    expect(await client.auth.updateSettings({ autoArchiveDays: 0 })).toMatchObject({ developerMode: true, autoArchiveDays: 0 })
    expect(await client.auth.whoAmI()).toMatchObject({ user: { developerMode: true, autoArchiveDays: 0 } })
    // Another user's are their own.
    expect(await client.auth.login(dev)).toMatchObject({ developerMode: false, autoArchiveDays: 14 })
    await client.auth.logout()
    expect(await client.auth.login(eric)).toMatchObject({ developerMode: true, autoArchiveDays: 0 })
    expect(await client.auth.updateSettings({ developerMode: false, autoArchiveDays: 90 })).toMatchObject({
      developerMode: false,
      autoArchiveDays: 90,
    })
    expect(await client.auth.whoAmI()).toMatchObject({ user: { developerMode: false, autoArchiveDays: 90 } })
  })

  it("refuses settings without any change, or an auto-archive value it doesn't offer", async () => {
    const client = await signedIn()
    await expectCode(client.auth.updateSettings({}), "invalid_argument")
    for (const days of [1, 13, 15, 60, 365, -7]) {
      await expectCode(client.auth.updateSettings({ autoArchiveDays: days }), "invalid_argument")
    }
    // Nothing changed.
    expect(await client.auth.whoAmI()).toMatchObject({ user: { developerMode: false, autoArchiveDays: 14 } })
    for (const days of [0, 7, 14, 30, 90]) {
      expect(await client.auth.updateSettings({ autoArchiveDays: days })).toMatchObject({ autoArchiveDays: days })
    }
  })
})

describe("appearance settings", () => {
  it("are the server's defaults for the seeded users, and each user keeps their own", async () => {
    const { client } = backend(seedState())
    expect(await client.auth.login(eric)).toMatchObject(DEFAULT_APPEARANCE)
    const change = {
      theme: "dark",
      language: "zh-CN",
      codeFontFamily: "JetBrains Mono",
      codeFontSize: 18,
      interfaceSize: "large",
      contentSize: "small",
    } as const
    expect(await client.auth.updateSettings(change)).toMatchObject({ ...change, developerMode: false })
    // Only what is set changes; null restores the default family.
    expect(await client.auth.updateSettings({ codeFontFamily: null })).toMatchObject({ ...change, codeFontFamily: null })
    expect(await client.auth.login(dev)).toMatchObject(DEFAULT_APPEARANCE)
    await client.auth.logout()
    expect(await client.auth.login(eric)).toMatchObject({ ...change, codeFontFamily: null })
  })

  it("refuses what the server refuses, naming the field", async () => {
    const client = await signedIn()
    const bad: [SettingsChange, string][] = [
      [{ codeFontSize: 9 }, "code_font_size"],
      [{ codeFontSize: 25 }, "code_font_size"],
      [{ codeFontSize: 14.5 }, "code_font_size"],
      [{ codeFontFamily: " untrimmed " }, "code_font_family"],
      [{ codeFontFamily: "a\nb" }, "code_font_family"],
      [{ codeFontFamily: "a\u0080b" }, "code_font_family"],
      [{ codeFontFamily: "界".repeat(129) }, "code_font_family"],
      [{ theme: "blue" as Theme }, "theme"],
      [{ language: "fr" as LanguagePreference }, "language"],
      [{ interfaceSize: "huge" as TextSize }, "ui_size"],
      [{ contentSize: "tiny" as TextSize }, "content_size"],
    ]
    for (const [change, field] of bad) expect(await fieldOf(client.auth.updateSettings(change))).toBe(field)
    expect(await client.auth.whoAmI()).toMatchObject({ user: DEFAULT_APPEARANCE })
    expect(await client.auth.updateSettings({ codeFontFamily: "界".repeat(128), codeFontSize: 10 })).toMatchObject({
      codeFontFamily: "界".repeat(128),
      codeFontSize: 10,
    })
  })
})

describe("projects", () => {
  it("lists projects by name", async () => {
    const client = await signedIn()
    await client.projects.createProject({ repoUrl: "", name: "aardvark", locations: [mbp("/src/a")] })
    const names = (await client.projects.listProjects()).map((p) => p.name)
    expect(names).toEqual(["aardvark", "circus", "palace", "toolbox"])
  })

  it("trims names and keeps them unique regardless of case", async () => {
    const client = await signedIn()
    const created = await client.projects.createProject({ repoUrl: "", name: "  web  ", locations: [mbp("/src/web")] })
    expect(created.name).toBe("web")
    expect(created.lastUsedLocation).toBe(0)
    await expectCode(
      client.projects.createProject({ repoUrl: "", name: "Circus", locations: [mbp("/src/c")] }),
      "already_exists",
    )
    await expectCode(
      client.projects.updateProject({ projectId: created.projectId, name: "palace" }),
      "already_exists",
    )
    // Renaming to its own name is not a conflict.
    await client.projects.updateProject({ projectId: created.projectId, name: "WEB" })
  })

  it("validates names", async () => {
    const client = await signedIn()
    for (const name of ["", "   ", "x".repeat(65), "a\tb"]) {
      await expectCode(client.projects.createProject({ name, repoUrl: "", locations: [mbp("/src")] }), "invalid_argument")
    }
    await client.projects.createProject({ repoUrl: "", name: "x".repeat(64), locations: [mbp("/src")] })
  })

  it("validates locations", async () => {
    const client = await signedIn()
    const create = (locations: { device: string; path: string }[]) =>
      client.projects.createProject({ repoUrl: "", name: "new", locations })
    await expectCode(create(Array.from({ length: 17 }, (_, i) => mbp(`/src/${i}`))), "invalid_argument")
    await expectCode(create([{ device: "ghost", path: "/src" }]), "invalid_argument")
    await expectCode(create([mbp("src/relative")]), "invalid_argument")
    await expectCode(create([{ device: "eric-win", path: "/not/windows" }]), "invalid_argument")
    await expectCode(create([mbp("/src/a"), mbp("/src/a/")]), "invalid_argument")
    const ok = await create([mbp("/src/a/"), { device: "eric-win", path: "D:\\work" }])
    expect(ok.locations).toMatchObject([mbp("/src/a"), { device: "eric-win", path: "D:\\work" }])
  })

  it("normalizes Windows paths before checking for duplicates", async () => {
    const client = await signedIn()
    const win = (path: string) => ({ device: "eric-win", path })
    await expectCode(
      client.projects.createProject({ repoUrl: "", name: "w", locations: [win("D:\\work"), win("d:/work/")] }),
      "invalid_argument",
    )
    const p = await client.projects.createProject({ repoUrl: "", name: "w", locations: [win("c:/src/app")] })
    expect(p.locations).toMatchObject([win("C:\\src\\app")])
  })

  it("names the field each validation error is about", async () => {
    const client = await signedIn()
    expect(await fieldOf(client.projects.createProject({ repoUrl: "", name: "", locations: [mbp("/a")] }))).toBe("name")
    expect(await fieldOf(client.projects.createProject({ repoUrl: "", name: "circus", locations: [mbp("/a")] }))).toBe("name")
    const many = Array.from({ length: 17 }, (_, i) => mbp(`/${i}`))
    expect(await fieldOf(client.projects.createProject({ repoUrl: "", name: "n", locations: many }))).toBe("locations")
    expect(await fieldOf(client.projects.createProject({ repoUrl: "x", name: "n", locations: [] }))).toBe("repo_url")
    expect(
      await fieldOf(client.projects.createProject({ repoUrl: "", name: "n", locations: [mbp("/a"), { device: "x", path: "/a" }] })),
    ).toBe("locations[1].device")
    expect(await fieldOf(client.projects.createProject({ repoUrl: "", name: "n", locations: [mbp("rel")] }))).toBe(
      "locations[0].path",
    )
    expect(await fieldOf(client.projects.createProject({ repoUrl: "", name: "n", locations: [mbp("/a"), mbp("/a")] }))).toBe(
      "locations[1].path",
    )
  })

  it("clamps lastUsedLocation when locations shrink", async () => {
    const client = await signedIn()
    const p = await client.projects.createProject({
      repoUrl: "",
      name: "multi",
      locations: [mbp("/a"), mbp("/b"), mbp("/c")],
    })
    await client.sessions.createSession({ model: "claude-opus-5-5", projectId: p.projectId, locationIndex: 2, clientRequestId: crypto.randomUUID() })
    const shrunk = await client.projects.updateProject({
      projectId: p.projectId,
      locations: [mbp("/x"), mbp("/y")],
    })
    expect(shrunk.lastUsedLocation).toBe(1)
    // A surviving location keeps being the default even if it moved.
    const moved = await client.projects.updateProject({
      projectId: p.projectId,
      locations: [mbp("/y"), mbp("/z"), mbp("/w")],
    })
    expect(moved.lastUsedLocation).toBe(0)
  })

  it("returns not_found for unknown projects", async () => {
    const client = await signedIn()
    await expectCode(client.projects.getProject({ projectId: "missing" }), "not_found")
    await expectCode(client.sessions.listSessions({ projectId: "missing" }), "not_found")
  })

  it("deletes a project with its sessions, whatever they do", async () => {
    const state = seedState()
    const { client } = backend(state)
    await client.auth.login(eric)
    await client.projects.deleteProject({ projectId: "toolbox" })
    await expectCode(client.projects.getProject({ projectId: "toolbox" }), "not_found")
    const sessions = await client.sessions.listSessions({})
    expect(sessions.some((s) => s.projectId === "toolbox")).toBe(false)
  })
})

describe("the project model", () => {
  const create = (client: CircusClient, locations: { device: string; path: string }[], repoUrl = "") =>
    client.projects.createProject({ name: "model", repoUrl, locations })

  it("takes an optional repository URL, trimmed, and projects without locations", async () => {
    const client = await signedIn()
    const p = await create(client, [], " git@github.com:owner/repo.git ")
    expect(p).toMatchObject({ repoUrl: "git@github.com:owner/repo.git", locations: [], lastUsedLocation: 0 })
    const cleared = await client.projects.updateProject({ projectId: p.projectId, repoUrl: "" })
    expect(cleared.repoUrl).toBe("")
    await expectCode(
      client.projects.updateProject({ projectId: p.projectId, repoUrl: "github.com/owner/repo" }),
      "invalid_argument",
    )
  })

  it("resolves a location without a path to the default directory, one per device", async () => {
    const client = await signedIn()
    const p = await create(client, [mbp(""), mbp("/src"), { device: "devbox", path: "  " }])
    expect(p.locations).toEqual([
      { device: "eric-mbp", path: "", locationId: expect.stringMatching(/^loc-/), effectivePath: `~/circus/projects/${p.projectId}`, deviceRevoked: false },
      { device: "eric-mbp", path: "/src", locationId: expect.stringMatching(/^loc-/), effectivePath: "", deviceRevoked: false },
      { device: "devbox", path: "", locationId: expect.stringMatching(/^loc-/), effectivePath: `~/circus/projects/${p.projectId}`, deviceRevoked: false },
    ])
    // Each location its own id.
    expect(new Set(p.locations.map((l) => l.locationId)).size).toBe(3)
    const twice = client.projects.createProject({ name: "twice", repoUrl: "", locations: [mbp(""), mbp(" ")] })
    expect(await fieldOf(twice)).toBe("locations[1].path")
  })

  it("marks locations whose device is gone", async () => {
    const state = seedState()
    const { client } = createMockBackend({ state: asOwner(state), latency: () => 0 })
    const p = await create(client, [mbp("/a"), { device: "devbox", path: "/b" }])
    state.devices = state.devices.filter((d) => d.name !== "devbox")
    const again = await client.projects.getProject({ projectId: p.projectId })
    expect(again.locations.map((l) => l.deviceRevoked)).toEqual([false, true])
    // Starting a session there is refused; saving it again needs another device.
    await expectCode(client.sessions.createSession({ model: "claude-opus-5-5", projectId: p.projectId, locationIndex: 1, clientRequestId: crypto.randomUUID() }), "invalid_argument")
    expect(
      await fieldOf(client.projects.updateProject({ projectId: p.projectId, locations: again.locations })),
    ).toBe("locations[1].device")
  })

  it("refuses a change made on an older version, but not a new last used location", async () => {
    let clock = 1_000
    const { client } = createMockBackend({
      state: asOwner(seedState()),
      latency: () => 0,
      now: () => clock,
    })
    const p = await create(client, [mbp("/a"), mbp("/b")])
    expect(p.updatedAtUnixMs).toBe("1000")
    // Two changes in the same millisecond still get two versions.
    const renamed = await client.projects.updateProject({
      projectId: p.projectId,
      name: "renamed",
      expectedUpdatedAt: p.updatedAtUnixMs,
    })
    expect(renamed.updatedAtUnixMs).toBe("1001")
    await expectCode(
      client.projects.updateProject({ projectId: p.projectId, name: "again", expectedUpdatedAt: p.updatedAtUnixMs }),
      "aborted",
    )
    expect((await client.projects.getProject({ projectId: p.projectId })).name).toBe("renamed")
    // Setting only the last used location is never refused, and is no new version.
    clock = 5_000
    const used = await client.projects.updateProject({
      projectId: p.projectId,
      lastUsedLocation: 1,
      expectedUpdatedAt: p.updatedAtUnixMs,
    })
    expect(used).toMatchObject({ lastUsedLocation: 1, updatedAtUnixMs: "1001" })
    // Saving the same values is no change either.
    const same = await client.projects.updateProject({
      projectId: p.projectId,
      name: "renamed",
      repoUrl: "",
      expectedUpdatedAt: "1001",
    })
    expect(same.updatedAtUnixMs).toBe("1001")
    expect(
      await fieldOf(client.projects.updateProject({ projectId: p.projectId, lastUsedLocation: 2 })),
    ).toBe("last_used_location")
  })
})

describe("a device enrolled again under a removed device's name", () => {
  it("leaves the location revoked until it is saved again, which binds the new device", async () => {
    const state = seedState()
    const { client } = createMockBackend({ state: asOwner(state), latency: () => 0 })
    const p = await client.projects.createProject({ name: "rebind", repoUrl: "", locations: [{ device: "devbox", path: "/b" }] })
    // devbox is revoked, and a new device joins with the same name.
    state.devices.find((d) => d.name === "devbox")!.deviceId = "device-devbox-2"
    const revoked = await client.projects.getProject({ projectId: p.projectId })
    expect(revoked.locations[0].deviceRevoked).toBe(true)
    await expectCode(client.sessions.createSession({ model: "claude-opus-5-5", projectId: p.projectId, locationIndex: 0, clientRequestId: crypto.randomUUID() }), "invalid_argument")
    const rebound = await client.projects.updateProject({
      projectId: p.projectId,
      locations: revoked.locations,
      expectedUpdatedAt: revoked.updatedAtUnixMs,
    })
    expect(rebound.locations[0].deviceRevoked).toBe(false)
    expect(await client.sessions.createSession({ model: "claude-opus-5-5", projectId: p.projectId, locationIndex: 0, clientRequestId: crypto.randomUUID() })).toMatchObject({
      device: "devbox",
      cwd: "/b",
    })
  })
})

describe("sessions", () => {
  it("lists newest activity first, including read-only sessions", async () => {
    const client = await signedIn()
    const sessions = await client.sessions.listSessions({ projectId: "circus" })
    const times = sessions.map((s) => s.lastActivityAtUnixMs)
    expect(times).toEqual([...times].sort((a, b) => b - a))
    expect(sessions.some((s) => s.state === "read_only")).toBe(true)
  })

  it("creates a session at a location and makes it the project's default", async () => {
    const client = await signedIn()
    const before = await client.projects.getProject({ projectId: "circus" })
    expect(before.lastUsedLocation).toBe(0)
    const session = await client.sessions.createSession({ model: "claude-opus-5-5", projectId: "circus", locationIndex: 1, clientRequestId: crypto.randomUUID() })
    expect(session).toMatchObject({
      projectId: "circus",
      state: "idle",
      device: before.locations[1].device,
      cwd: before.locations[1].path,
    })
    const after = await client.projects.getProject({ projectId: "circus" })
    expect(after.lastUsedLocation).toBe(1)
    expect((await client.sessions.listSessions({}))[0].sessionId).toBe(session.sessionId)
  })

  it("rejects a location index out of range", async () => {
    const client = await signedIn()
    await expectCode(client.sessions.createSession({ model: "claude-opus-5-5", projectId: "circus", locationIndex: 5, clientRequestId: crypto.randomUUID() }), "invalid_argument")
    await expectCode(client.sessions.createSession({ model: "claude-opus-5-5", projectId: "circus", locationIndex: -1, clientRequestId: crypto.randomUUID() }), "invalid_argument")
  })

  it("returns the first session to a retry with the same key, and refuses the key for another request", async () => {
    const client = await signedIn()
    const req = { projectId: "circus", locationIndex: 1, clientRequestId: crypto.randomUUID(), model: "claude-opus-5-5" }
    const [first, concurrent] = await Promise.all([client.sessions.createSession(req), client.sessions.createSession(req)])
    expect(concurrent.sessionId).toBe(first.sessionId)
    expect((await client.sessions.createSession(req)).sessionId).toBe(first.sessionId)
    const sessions = await client.sessions.listSessions({ projectId: "circus" })
    expect(sessions.filter((s) => s.sessionId === first.sessionId)).toHaveLength(1)

    await expectCode(client.sessions.createSession({ ...req, locationIndex: 0 }), "already_exists")
    // The key belongs to its project; another one starts a session of its own.
    const other = await client.sessions.createSession({ ...req, clientRequestId: crypto.randomUUID() })
    expect(other.sessionId).not.toBe(first.sessionId)
    await expectCode(client.sessions.createSession({ ...req, clientRequestId: "" }), "invalid_argument")
  })

  it("keeps the permission mode a session was created with, and refuses a retry with another", async () => {
    const client = await signedIn()
    const req = { projectId: "circus", locationIndex: 1, clientRequestId: crypto.randomUUID(), model: "claude-opus-5-5" }
    const plain = await client.sessions.createSession(req)
    expect(plain.permissionMode).toBe("auto")
    // Empty and auto are the same request.
    expect((await client.sessions.createSession({ ...req, permissionMode: "auto" })).sessionId).toBe(plain.sessionId)
    await expectCode(client.sessions.createSession({ ...req, permissionMode: "acceptEdits" }), "already_exists")

    const edits = await client.sessions.createSession({ ...req, clientRequestId: crypto.randomUUID(), permissionMode: "acceptEdits" })
    expect(edits.permissionMode).toBe("acceptEdits")
    expect((await client.sessions.getSession({ sessionId: edits.sessionId })).permissionMode).toBe("acceptEdits")
    await expectCode(
      client.sessions.createSession({ ...req, clientRequestId: crypto.randomUUID(), permissionMode: "x".repeat(129) }),
      "invalid_argument",
    )
  })

})

it("does not share objects with the store", async () => {
  const client = await signedIn()
  const [project] = await client.projects.listProjects()
  project.name = "mutated"
  project.locations.push({ ...mbp("/elsewhere"), locationId: "x", effectivePath: "", deviceRevoked: false })
  const again = await client.projects.getProject({ projectId: project.projectId })
  expect(again.name).not.toBe("mutated")
  expect(again.locations).toHaveLength(2)
})

describe("persistence", () => {
  it("round-trips the state without sessions, providers and workers, which start again from the demo seed", () => {
    const state = seedState()
    const persisted = JSON.parse(serialize(state)).state
    expect([persisted.sessions, persisted.providers, persisted.workers]).toEqual([undefined, undefined, undefined])
    const loaded = parsePersisted(serialize(state))!
    const { sessions: loadedSessions, providers: loadedProviders, workers: loadedWorkers, ...rest } = loaded
    const { sessions, providers, workers, ...expected } = state
    expect(rest).toEqual(JSON.parse(JSON.stringify(expected)))
    expect(loadedSessions.map((s) => s.sessionId)).toEqual(sessions.map((s) => s.sessionId))
    expect(loadedProviders.map((p) => p.providerId)).toEqual(providers.map((p) => p.providerId))
    expect(loadedWorkers.map((w) => w.workerId)).toEqual(workers.map((w) => w.workerId))
  })

  it("starts no demo sessions for demo projects that are gone", () => {
    const state = seedState()
    state.projects = state.projects.filter((p) => p.projectId !== "toolbox")
    const loaded = parsePersisted(serialize(state))!
    expect(loaded.sessions.some((s) => s.projectId === "toolbox")).toBe(false)
    expect(loaded.sessions.length).toBeGreaterThan(0)
  })

  it("drops a blob from the previous version instead of crashing", () => {
    const v1 = structuredClone(seedState()) as Partial<MockState>
    delete v1.devices
    expect(parsePersisted(JSON.stringify({ version: 1, state: v1 }))).toBeNull()
    // Same shape problem even if a blob claims the current version.
    expect(parsePersisted(JSON.stringify({ version: VERSION, state: v1 }))).toBeNull()
  })

  it("drops malformed blobs", () => {
    for (const raw of [null, "", "{", "null", "42", "[]", '{"version":2}', '{"version":2,"state":{"users":"x"}}']) {
      expect(parsePersisted(raw)).toBeNull()
    }
  })
})

describe("model providers", () => {
  const base = {
    name: "Staging",
    credential: "api" as const,
    baseUrl: "",
    scheme: "x_api_key" as const,
    key: "sk-staging-1234",
    token: "",
    fableModel: "",
    opusModel: "",
    sonnetModel: "",
    haikuModel: "",
    env: [{ name: "REGION", value: "eu" }],
    maxSessions: 0,
  }

  it("never return secrets, only their last four characters", async () => {
    const { client } = backend(asOwner(seedState()))
    const created = await client.modelProviders.createProvider(base)
    expect(created.keyLast4).toBe("1234")
    expect(created.env).toEqual([{ name: "REGION", valueLast4: "eu" }])
    expect(JSON.stringify(await client.modelProviders.listProviders())).not.toContain("sk-staging")
  })

  it("keep the stored key and values a write leaves out, and check the version", async () => {
    const state = asOwner(seedState())
    const { client } = backend(state)
    const p = await client.modelProviders.createProvider(base)
    const update = { ...base, providerId: p.providerId, key: "", env: [{ name: "REGION" }] }
    await client.modelProviders.updateProvider({ ...update, name: "Staging 2", expectedUpdatedAt: p.updatedAtUnixMs })
    const stored = state.providers.find((x) => x.providerId === p.providerId)!
    expect([stored.key, stored.env]).toEqual(["sk-staging-1234", [{ name: "REGION", value: "eu" }]])
    await expectCode(client.modelProviders.updateProvider({ ...update, expectedUpdatedAt: p.updatedAtUnixMs }), "aborted")
    expect(await fieldOf(client.modelProviders.updateProvider({ ...update, env: [{ name: "OTHER" }] }))).toBe(
      "env[0].value",
    )
  })

  it("can't keep secrets that can't be read", async () => {
    const { client } = backend(asOwner(seedState()))
    const legacy = await client.modelProviders.getProvider({ providerId: "provider-legacy" })
    const update = { ...base, providerId: legacy.providerId, name: legacy.name, env: [{ name: "LEGACY_REGION" }] }
    expect(await fieldOf(client.modelProviders.updateProvider({ ...update, key: "" }))).toBe("api.key")
    expect(await fieldOf(client.modelProviders.updateProvider(update))).toBe("env[0].value")
    const fixed = await client.modelProviders.updateProvider({ ...update, env: [{ name: "LEGACY_REGION", value: "eu" }] })
    expect(fixed.secretsUnreadable).toBe(false)
  })

  it("list per worker using them what it offers: per alias the model id they map it to, else what its CLI resolves", async () => {
    const T = Date.now()
    const { client } = backend(asOwner(seedState(T)))
    const list = await client.modelProviders.listProviders()
    const of = (id: string) => list.find((p) => p.providerId === id)!
    const offers = (id: string) => of(id).workerModels.map((w) => [w.workerId, w.agentVersion, w.models.map((m) => m.modelId)])
    const defaults = ["claude-fable-5-2", "claude-opus-5-5", "claude-sonnet-5-5", "claude-haiku-5-5"]
    expect(offers("provider-anthropic")).toEqual([["worker-eric-mbp", "2.1.3", defaults]])
    expect(offers("provider-proxy")).toEqual([
      ["worker-devbox", "2.1.3", ["proxy-fable-max", "claude-opus-5-5", "proxy-sonnet-medium", "proxy-haiku-small"]],
    ])
    expect(offers("provider-claude-max")).toEqual([["worker-cloud-runner", "2.1.3", defaults]])
    expect(of("provider-claude-max").workerModels[0].models[0]).toMatchObject({ modelId: "claude-fable-5-2", displayName: "Fable 5.2" })
    // A configured model id has no name.
    expect(of("provider-proxy").workerModels[0].models[0].displayName).toBe("")
    // Codex lists its catalog with the efforts.
    expect(of(MOCK_CODEX_CHATGPT_ID).workerModels[0].models[0]).toMatchObject({ modelId: "gpt-6.2-sol", supportedEfforts: ["low", "medium", "high", "xhigh"] })
    expect(of("provider-anthropic").workerIds).toEqual(["worker-eric-mbp"])
    expect(of("provider-claude-max").workerIds).toEqual(["worker-cloud-runner"])
    // No worker uses it: no entry. eric-win's worker is offline: none either.
    expect(of("provider-legacy").workerIds).toEqual([])
    expect(of("provider-legacy").workerModels).toEqual([])
    const created = await client.modelProviders.createProvider({ ...base, opusModel: "same", sonnetModel: "same" })
    expect(created.workerModels).toEqual([])
    expect(created.workerIds).toEqual([])
  })

  it("list what each worker's CLI version offers with the same provider", async () => {
    const T = Date.now()
    const state = asOwner(seedState(T))
    addProvidersDemo(state, T)
    const { client } = backend(state)
    const max = await client.modelProviders.getProvider({ providerId: "provider-claude-max" })
    expect(max.workerModels.map((w) => [w.workerId, w.agentVersion, w.models[0].modelId])).toEqual([
      ["worker-cloud-runner", "2.1.3", "claude-fable-5-2"],
      ["worker-old-runner", "2.1.1", "claude-fable-5-1"],
    ])
    // late-runner hasn't reported what it offers with Anthropic yet.
    const anthropic = await client.modelProviders.getProvider({ providerId: "provider-anthropic" })
    expect(anthropic.workerIds).toContain("worker-late-runner")
    expect(anthropic.workerModels.map((w) => w.workerId)).toEqual(["worker-eric-mbp"])
  })

  it("take an OAuth token instead of an endpoint, check it, and keep it when an update leaves it empty", async () => {
    const state = asOwner(seedState())
    const { client } = backend(state)
    const oauth = { ...base, credential: "oauth" as const, key: "", token: "" }
    expect(await fieldOf(client.modelProviders.createProvider(oauth))).toBe("oauth.token")
    expect(await fieldOf(client.modelProviders.createProvider({ ...oauth, token: "a b" }))).toBe("oauth.token")
    expect(await fieldOf(client.modelProviders.createProvider({ ...oauth, credential: "x" as "api" }))).toBe("credential")
    // The endpoint's fields aren't looked at, nor kept.
    const created = await client.modelProviders.createProvider({
      ...oauth,
      baseUrl: "bad url",
      sonnetModel: "proxy-sonnet",
      token: "sk-ant-oat01-0000-wxyz",
    })
    expect(created).toMatchObject({ credential: "oauth", tokenLast4: "wxyz", keyLast4: "", baseUrl: "", sonnetModel: "" })
    expect(created.workerModels).toEqual([])
    expect(JSON.stringify(await client.modelProviders.listProviders())).not.toContain("sk-ant-oat01")
    const update = { ...oauth, providerId: created.providerId, name: "Renamed", env: [{ name: "REGION" }] }
    await client.modelProviders.updateProvider(update)
    expect(state.providers.find((p) => p.providerId === created.providerId)!.token).toBe("sk-ant-oat01-0000-wxyz")
  })

  it("need the other kind's secret to switch, and drop the old one", async () => {
    const state = asOwner(seedState())
    const { client } = backend(state)
    const max = await client.modelProviders.getProvider({ providerId: "provider-claude-max" })
    const update = { ...base, providerId: max.providerId, name: max.name, key: "", env: [] }
    expect(await fieldOf(client.modelProviders.updateProvider(update))).toBe("api.key")
    const switched = await client.modelProviders.updateProvider({ ...update, key: "sk-api-0000-abcd" })
    expect(switched).toMatchObject({ credential: "api", keyLast4: "abcd", tokenLast4: "" })
    const anthropic = await client.modelProviders.getProvider({ providerId: "provider-anthropic" })
    const toOAuth = { ...base, credential: "oauth" as const, providerId: anthropic.providerId, name: anthropic.name, key: "", token: "", env: [] }
    expect(await fieldOf(client.modelProviders.updateProvider(toOAuth))).toBe("oauth.token")
    await client.modelProviders.updateProvider({ ...toOAuth, token: "sk-ant-oat01-efgh" })
    expect(state.providers.find((p) => p.providerId === "provider-anthropic")).toMatchObject({
      credential: "oauth",
      key: "",
      token: "sk-ant-oat01-efgh",
    })
  })

  it("return the subscription's usage, and what its workers offer as its configuration changes", async () => {
    const state = asOwner(seedState())
    const { client } = backend(state)
    const max = await client.modelProviders.getProvider({ providerId: "provider-claude-max" })
    expect(max.usage?.windows.map((w) => [w.name, w.status])).toEqual([
      ["five_hour", "allowed"],
      ["seven_day", "allowed_warning"],
      ["seven_day_opus", "allowed"],
      ["seven_day_oauth_apps", "allowed"],
    ])
    // With the fable preset, the per-model windows too: Fable 5.2's, and one without a model match.
    addModelWindows(state)
    const scoped = await client.modelProviders.getProvider({ providerId: "provider-claude-max" })
    expect(scoped.usage?.windows.slice(-2).map((w) => [w.name, w.modelScoped, w.modelMatch, w.durationMinutes])).toEqual([
      ["model_claude_fable_5_2", true, "claude-fable-5-2", 10080],
      ["model_", true, "", 10080],
    ])
    expect(scoped.usage?.windows).toHaveLength(6)
    expect(max.workerModels[0].models.map((m) => m.displayName)).toEqual(["Fable 5.2", "Opus 5.5", "Sonnet 5.5", "Haiku 5.5"])
    // Switched to an endpoint that maps opus to an id of its own: the worker offers that id.
    state.providers.find((p) => p.providerId === "provider-claude-max")!.credential = "api"
    state.providers.find((p) => p.providerId === "provider-claude-max")!.opusModel = "own-opus"
    const after = await client.modelProviders.getProvider({ providerId: "provider-claude-max" })
    expect(after.workerModels[0].models.map((m) => m.modelId)).toEqual(["claude-fable-5-2", "own-opus", "claude-sonnet-5-5", "claude-haiku-5-5"])
    expect(after.usage).toBeDefined()
  })

  it("nudge the lease's provider's usage up when a reply ends, starting a window past its reset over", async () => {
    const T = Date.now()
    const state = asOwner(seedState(T))
    const { client } = createMockBackend({ state, latency: () => 0, now: () => T + 60_000, sessionTiming: { stepMs: 1, chunkMs: 1 } })
    // palace-builder has no worker of its own: the session goes to cloud-runner, which uses the subscription.
    const session = await client.sessions.createSession({ projectId: "palace", locationIndex: 0, clientRequestId: "k", model: "claude-opus-5-5" })
    await client.sessions.sendMessage({ sessionId: session.sessionId, clientMsgId: "m1", text: "hi" })
    await vi.waitFor(async () => expect((await client.sessions.getSession({ sessionId: session.sessionId })).turnCount).toBe(1))
    expect((await client.sessions.getSession({ sessionId: session.sessionId })).leaseProviderId).toBe("provider-claude-max")
    await vi.waitFor(() =>
      expect(state.providers.find((p) => p.providerId === "provider-claude-max")!.usage!.observedAtUnixMs).toBe(T + 60_000),
    )
    const usage = state.providers.find((p) => p.providerId === "provider-claude-max")!.usage!
    expect(usage.windows.map((w) => [w.name, Number(w.utilization.toFixed(3)), w.status])).toEqual([
      ["five_hour", 0.43, "allowed"],
      ["seven_day", 0.805, "allowed_warning"],
      ["seven_day_opus", 0.005, "allowed"],
      ["seven_day_oauth_apps", 0.105, "allowed"],
    ])
    expect(usage.windows[2].resetsAtUnixMs).toBe(T + 60_000 + 7 * 24 * 3_600_000)
    expect(usage.windows[0].resetsAtUnixMs).toBe(T + 2 * 3_600_000 + 14 * 60_000)
    // An API provider without usage stays without.
    expect(state.providers.find((p) => p.providerId === "provider-anthropic")!.usage).toBeUndefined()
  })

  it("tell a leased session's provider, its worker's when the lease recorded none", async () => {
    const { client } = backend(asOwner(seedState()))
    // e2e-speedup was seeded holding a lease on devbox, whose worker uses the team proxy.
    const listed = await client.sessions.listSessions({})
    expect(listed.find((s) => s.sessionId === "e2e-speedup")!.leaseProviderId).toBe("provider-proxy")
    expect(listed.find((s) => s.sessionId === "golangci-v2")!.leaseProviderId).toBe("")
    expect((await client.sessions.getSession({ sessionId: "e2e-speedup" })).leaseProviderId).toBe("provider-proxy")
  })

  it("choose a worker's provider, which the provider's workers then list", async () => {
    const { client } = backend(asOwner(seedState()))
    const choose = (providerId: string, workerId = "worker-eric-win") =>
      client.machines.setWorkerAgentProvider({ workerId, agent: "claude_code", providerId })
    const worker = await choose("provider-proxy")
    expect(worker.agents[0].providerId).toBe("provider-proxy")
    const proxy = await client.modelProviders.getProvider({ providerId: "provider-proxy" })
    expect(proxy.workerIds).toEqual(["worker-devbox", "worker-eric-win"])
    expect(await fieldOf(choose("provider-gone"))).toBe("provider_id")
    await expectCode(choose("provider-proxy", "worker-gone"), "not_found")
  })

  it("refuse deleting a provider while a worker uses it or a session holds a lease with it", async () => {
    const state = asOwner(seedState())
    const { client } = backend(state)
    await expectCode(client.modelProviders.deleteProvider({ providerId: "provider-proxy" }), "failed_precondition")
    await client.machines.setWorkerAgentProvider({ workerId: "worker-devbox", agent: "claude_code", providerId: "provider-anthropic" })
    const session = state.sessions.find((s) => s.sessionId === "web-vite")!
    Object.assign(session, { leased: true, leaseProviderId: "provider-proxy" })
    await expectCode(client.modelProviders.deleteProvider({ providerId: "provider-proxy" }), "failed_precondition")
    session.leased = false
    await client.modelProviders.deleteProvider({ providerId: "provider-proxy" })
    expect(state.providers.some((p) => p.providerId === "provider-proxy")).toBe(false)
  })

  it("start a session with a model and effort, a model no worker offers too (it waits for one)", async () => {
    const { client } = backend(asOwner(seedState()))
    const create = (model: string, effort?: Effort) =>
      client.sessions.createSession({ projectId: "circus", locationIndex: 0, clientRequestId: crypto.randomUUID(), model, effort })
    const session = await create("proxy-sonnet-medium", "high")
    expect([session.agent, session.model, session.effort]).toEqual(["claude_code", "proxy-sonnet-medium", "high"])
    expect(await fieldOf(create(""))).toBe("config.model")
    expect(await fieldOf(create("a b"))).toBe("config.model")
    expect((await create("gpt-5")).model).toBe("gpt-5")
    expect(await fieldOf(create("claude-opus-5-5", "huge" as Effort))).toBe("config.effort")
  })

  it("start a session without an effort at the model's start effort, as the server fills it in", async () => {
    const { client } = backend(asOwner(seedState()))
    const create = (model: string) => client.sessions.createSession({ projectId: "circus", locationIndex: 0, clientRequestId: crypto.randomUUID(), model })
    // Claude Code: medium.
    expect((await create("claude-opus-5-5")).effort).toBe("medium")
    // Codex: the model's catalog default (Astra's is high, mini's low).
    expect(await create("gpt-6.2-astra")).toMatchObject({ agent: "codex", effort: "high" })
    expect((await create("gpt-6.2-mini")).effort).toBe("low")
  })

  it("change a session's model and effort with a message, in place, refusing a model its lease's provider lacks", async () => {
    const state = asOwner(seedState())
    const { client } = createMockBackend({ state, latency: () => 0, sessionTiming: { stepMs: 1, chunkMs: 1 } })
    const session = state.sessions.find((s) => s.sessionId === "web-vite")!
    Object.assign(session, { leased: true })
    // On devbox, whose worker uses the team proxy: "sonnet" is not among its models.
    expect(session.device).toBe("devbox")
    const refused = client.sessions.sendMessage({ sessionId: "web-vite", clientMsgId: "m0", text: "hi", model: "claude-sonnet-5-5" })
    await expect(refused).rejects.toMatchObject({ code: "failed_precondition", field: "model" })
    expect(await fieldOf(client.sessions.sendMessage({ sessionId: "web-vite", clientMsgId: "m0", text: "hi", model: "gpt-5" }))).toBe("model")
    expect(session.events.some((e) => e.kind === "input_accepted" && e.payloadJson.includes('"m0"'))).toBe(false)
    await client.sessions.sendMessage({ sessionId: "web-vite", clientMsgId: "m1", text: "go on", model: "proxy-sonnet-medium", effort: "max" })
    const updated = await client.sessions.getSession({ sessionId: "web-vite" })
    expect([updated.model, updated.effort, session.leased]).toEqual(["proxy-sonnet-medium", "max", true])
    // The CLI's responses and context reports name the new model.
    await vi.waitFor(() => {
      const context = session.events.findLast((e) => e.kind === "context")
      expect(context && JSON.parse(context.payloadJson)).toMatchObject({ selected_model: "proxy-sonnet-medium" })
      const reply = session.events.findLast((e) => e.kind === "assistant")
      expect(reply && JSON.parse(reply.payloadJson).message.model).toBe("proxy-sonnet-medium")
    })
  })

  it("schedule a session again only with a model one of its workers offers", async () => {
    const state = asOwner(seedState())
    const { client } = backend(state)
    // Not leased: a model no provider of devbox's worker offers makes it wait.
    await client.sessions.sendMessage({ sessionId: "web-vite", clientMsgId: "m1", text: "go on", model: "claude-sonnet-5-5" })
    await vi.waitFor(async () =>
      expect((await client.sessions.getSession({ sessionId: "web-vite" })).queueReason).toBe("model_unavailable"),
    )
  })

  it.each([
    // Neither Claude Code nor a provider: the agent comes first.
    ["agent_not_installed", { state: "not_installed" as const, wanted: false, providerId: "" }, "claude-opus-5-5"],
    // No provider, and the model wouldn't be offered anyway: the provider comes first.
    ["no_provider", { providerId: "" }, "gpt-5"],
    // The provider can't be read and doesn't offer the model: the model comes first.
    ["model_unavailable", { providerId: "provider-legacy" }, "claude-opus-5-5"],
    // The provider can't be read and is full: the secrets come first.
    ["provider_secrets_unreadable", { providerId: "provider-legacy" }, "claude-sonnet-5-5"],
  ] as const)("say why a session waits, in the server's order (%s)", async (reason, agent, model) => {
    const state = asOwner(seedState())
    const legacy = state.providers.find((p) => p.providerId === "provider-legacy")!
    legacy.maxSessions = 1
    // A worker on palace-builder's machine, which offers the session's
    // model when it is created, so the session runs there (local mode);
    // then its agent changes.
    const local = {
      ...state.workers[0],
      workerId: "worker-palace-builder",
      name: "palace-builder",
      machineKey: seedMachine("palace-builder"),
      agents: [mockAgent(Date.now(), { providerId: "provider-anthropic" })],
    }
    state.workers.push(local)
    const { client } = backend(state)
    // Another session holds the legacy provider's one lease.
    Object.assign(state.sessions.find((s) => s.sessionId === "web-vite")!, { leased: true, leaseProviderId: "provider-legacy" })
    const session = await client.sessions.createSession({ projectId: "palace", locationIndex: 0, clientRequestId: "k", model: "claude-sonnet-5-5" })
    expect(session.device).toBe("palace-builder")
    local.agents = [mockAgent(Date.now(), agent)]
    state.sessions.find((s) => s.sessionId === session.sessionId)!.model = model
    await client.sessions.sendMessage({ sessionId: session.sessionId, clientMsgId: "m1", text: "hi" })
    await vi.waitFor(async () =>
      expect((await client.sessions.getSession({ sessionId: session.sessionId })).queueReason).toBe(reason),
    )
  })

  it("run a session in remote mode when its machine's worker doesn't offer its model", async () => {
    const state = asOwner(seedState())
    const { client } = backend(state)
    // eric-win's worker has no provider: another worker whose provider offers opus takes it.
    state.workers.find((w) => w.workerId === "worker-eric-win")!.online = true
    const session = await client.sessions.createSession({ projectId: "toolbox", locationIndex: 0, clientRequestId: "k", model: "claude-opus-5-5" })
    expect(session.device).toBe("eric-win")
    expect(state.sessions.find((s) => s.sessionId === session.sessionId)?.local).toBeUndefined()
    await client.sessions.sendMessage({ sessionId: session.sessionId, clientMsgId: "m1", text: "hi" })
    await vi.waitFor(async () => expect((await client.sessions.getSession({ sessionId: session.sessionId })).state).toBe("running"))
    const s = state.sessions.find((x) => x.sessionId === session.sessionId)!
    expect(s.leased).toBe(true)
    expect(s.leaseProviderId).toBeTruthy()
  })

  it("keep a session in local mode on its machine's worker, which offered its model, whatever that worker offers later", async () => {
    const state = asOwner(seedState())
    const { client } = backend(state)
    const win = state.workers.find((w) => w.workerId === "worker-eric-win")!
    win.online = true
    win.agents = [mockAgent(Date.now(), { providerId: "provider-anthropic" })]
    const session = await client.sessions.createSession({ projectId: "toolbox", locationIndex: 0, clientRequestId: "k", model: "claude-opus-5-5" })
    expect(state.sessions.find((s) => s.sessionId === session.sessionId)?.local).toBe(true)
    win.agents = [mockAgent(Date.now(), { providerId: "" })]
    await client.sessions.sendMessage({ sessionId: session.sessionId, clientMsgId: "m1", text: "hi" })
    await vi.waitFor(async () =>
      expect((await client.sessions.getSession({ sessionId: session.sessionId })).queueReason).toBe("no_provider"),
    )
  })
})

describe("worker grants", () => {
  it("seeds one integrator", async () => {
    const client = await signedIn()
    const workers = await client.machines.listWorkers()
    expect(workers.filter((w) => w.integrator).map((w) => w.name)).toEqual(["cloud-runner"])
    expect(workers.length).toBeGreaterThan(1)
  })

  it("turns the grant on and off and returns the worker as listed", async () => {
    const client = await signedIn()
    const on = await client.machines.setWorkerGrant({ workerId: "worker-devbox", integrator: true })
    const listed = await client.machines.listWorkers()
    expect(on).toEqual(listed.find((w) => w.workerId === "worker-devbox"))
    expect(on.integrator).toBe(true)
    const off = await client.machines.setWorkerGrant({ workerId: "worker-devbox", integrator: false })
    expect(off.integrator).toBe(false)
    expect((await client.machines.listWorkers()).find((w) => w.workerId === "worker-devbox")?.integrator).toBe(false)
  })

  it("rejects an unknown worker and another user's", async () => {
    const { client } = backend()
    await client.auth.login(dev)
    await expectCode(client.machines.setWorkerGrant({ workerId: "worker-devbox", integrator: true }), "not_found")
    await expectCode(client.machines.setWorkerGrant({ workerId: "nope", integrator: true }), "not_found")
    await client.auth.logout()
    await client.auth.login(eric)
    const devbox = (await client.machines.listWorkers()).find((w) => w.workerId === "worker-devbox")
    expect(devbox?.integrator).toBe(false)
  })

  it("needs a signed-in user", async () => {
    const { client } = backend()
    await expectCode(client.machines.setWorkerGrant({ workerId: "worker-devbox", integrator: true }), "unauthenticated")
  })
})

describe("names and settings", () => {
  it("asks setup for the user's name, and lets the user change it", async () => {
    const { client } = backend(freshState())
    const setupReq = { token: DEV_SETUP_TOKEN, email: "admin@example.com", password: "password1" }
    expect(await fieldOf(client.auth.setup({ ...setupReq, displayName: "  " }))).toBe("display_name")
    expect(await fieldOf(client.auth.setup({ ...setupReq, displayName: "x".repeat(65) }))).toBe("display_name")
    expect(await client.auth.setup({ ...setupReq, displayName: " Ada " })).toMatchObject({ displayName: "Ada" })
    expect(await client.auth.updateSettings({ displayName: "Ada Lovelace" })).toMatchObject({ displayName: "Ada Lovelace" })
    expect(await fieldOf(client.auth.updateSettings({ displayName: "a\u0007b" }))).toBe("display_name")
  })

  it("keeps a project's setup script, guarded and versioned like its name", async () => {
    const { client } = backend(asOwner(seedState()))
    const project = await client.projects.getProject({ projectId: "palace" })
    expect(project.setupScript).toBe("")
    const saved = await client.projects.updateProject({
      projectId: "palace",
      setupScript: "make deps\n",
      expectedUpdatedAt: project.updatedAtUnixMs,
    })
    expect(saved.setupScript).toBe("make deps\n")
    expect(saved.updatedAtUnixMs).not.toBe(project.updatedAtUnixMs)
    await expectCode(
      client.projects.updateProject({ projectId: "palace", setupScript: "", expectedUpdatedAt: project.updatedAtUnixMs }),
      "aborted",
    )
    expect(await fieldOf(client.projects.updateProject({ projectId: "palace", setupScript: "x".repeat(16 * 1024 + 1) }))).toBe(
      "setup_script",
    )
  })

  it("names every session, uniquely in its project", async () => {
    const { client } = backend(asOwner(seedState()))
    const sessions = await client.sessions.listSessions({ projectId: "circus" })
    const names = sessions.map((s) => s.name)
    expect(names.every((name) => /^[a-z0-9]+(-[a-z0-9]+)*$/.test(name))).toBe(true)
    expect(new Set(names).size).toBe(names.length)
  })
})

describe("agents", () => {
  const team = () => {
    const state = asOwner(seedState())
    addTeamDemo(state)
    return backend(state).client
  }

  it("lists a main session's agents only when asked, never with the project's sessions", async () => {
    const client = team()
    const listed = await client.sessions.listSessions({ projectId: "circus" })
    expect(listed.some((s) => s.sessionId === TEAM_MAIN_ID)).toBe(true)
    expect(listed.some((s) => s.parentSessionId !== "")).toBe(false)
    const agents = await client.sessions.listAgents({ parentSessionId: TEAM_MAIN_ID })
    expect(agents.map((s) => s.name).sort()).toEqual([
      "bench-libvips",
      "codex-migrate",
      "docs-sweep",
      "e2e-flaky",
      "opus-12-review",
      "spike-quic",
      "thumb-cache",
    ])
    expect(agents.every((s) => s.parentSessionId === TEAM_MAIN_ID && s.agentInfo !== undefined)).toBe(true)
    // Waiting for the quota of every provider offering its model, with when it resets.
    const flaky = agents.find((s) => s.name === "e2e-flaky")!
    expect(flaky).toMatchObject({ serverState: "queued", queueReason: "quota_exhausted", leaseProviderId: "" })
    expect(flaky.queueResetsAtUnixMs).toBeGreaterThan(Date.now() + 2 * 3_600_000)
    // The window it waits for: Claude Max's Fable 5.2 window, used up until then.
    const max = await client.modelProviders.getProvider({ providerId: "provider-claude-max" })
    expect(max.usage?.windows.find((w) => w.modelMatch === "claude-fable-5-2")).toMatchObject({
      name: "model_claude_fable_5_2",
      utilization: 1,
      status: "rejected",
      resetsAtUnixMs: flaky.queueResetsAtUnixMs,
    })
    // No provider of their own: a running agent names its lease's, an idle one none.
    expect(agents.find((s) => s.name === "opus-12-review")?.leaseProviderId).toBe("provider-claude-max")
    expect(agents.find((s) => s.name === "docs-sweep")?.leaseProviderId).toBe("")
    expect(agents.find((s) => s.name === "docs-sweep")?.agentInfo).not.toHaveProperty("providerId")
    // With their config, unlike the other listings.
    expect(agents.find((s) => s.name === "docs-sweep")).toMatchObject({ model: "claude-sonnet-5-5", permissionMode: "bypassPermissions" })
    expect(agents.find((s) => s.name === "bench-libvips")).toMatchObject({ serverState: "queued", queueReason: "model_unavailable" })
    expect(agents.find((s) => s.name === "bench-libvips")?.agentInfo?.path).toMatch(/bench-libvips$/)
    await expectCode(client.sessions.listAgents({ parentSessionId: "agent-docs-sweep" }), "not_found")
    await expectCode(client.sessions.listAgents({ parentSessionId: "nope" }), "not_found")
  })

  it("refuses the user's messages, archiving and keepalive for an agent", async () => {
    const client = team()
    await expectCode(client.sessions.sendMessage({ sessionId: "agent-docs-sweep", clientMsgId: "m1", text: "hi" }), "failed_precondition")
    await expectCode(client.sessions.setSessionsArchived({ sessionIds: ["agent-docs-sweep"], archived: true }), "invalid_argument")
    await expectCode(client.sessions.updateSession({ sessionId: "agent-docs-sweep", keepalive: true }), "failed_precondition")
  })

  it("deletes a main session's agents with it", async () => {
    const client = team()
    await client.sessions.deleteSession({ sessionId: TEAM_MAIN_ID, discardLedgerChanges: true })
    await expectCode(client.sessions.getSession({ sessionId: "agent-docs-sweep" }), "not_found")
  })
})
