import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { ApiError } from "../errors"
import type { CircusClient } from "../types"

import { clientMethods, FLAKY_FAILURES, mockCallsInFlight, NO_FAULTS, STREAM_DROP_MS, withFaults, type MockFaults } from "./faults"

function fakeClient() {
  return {
    auth: { whoAmI: vi.fn(async () => "me"), login: vi.fn(async () => "in") },
    projects: { listProjects: vi.fn(async () => ["circus"]), createProject: vi.fn(async () => "created") },
    sessions: {
      watchSession: vi.fn(async function* () {
        yield 1
        yield 2
      }),
    },
    library: { downloadUrl: vi.fn(() => "/download"), abandonFolderUpload: vi.fn(() => undefined) },
  }
}

describe("withFaults", () => {
  let faults: MockFaults
  let raw: ReturnType<typeof fakeClient>
  let client: CircusClient
  beforeEach(() => {
    faults = NO_FAULTS
    raw = fakeClient()
    client = withFaults(raw as unknown as CircusClient, () => faults)
  })
  afterEach(() => vi.useRealTimers())

  it("passes calls through without faults", async () => {
    await expect(client.auth.whoAmI()).resolves.toBe("me")
    expect(client.library.downloadUrl({ itemId: "x" } as never)).toBe("/download")
  })

  it("delays every call while the network is slow, read at each call", async () => {
    vi.useFakeTimers()
    faults = { slow: 3_000, fail: null }
    let done = false
    void client.projects.listProjects().then(() => (done = true))
    await vi.advanceTimersByTimeAsync(2_999)
    expect(done).toBe(false)
    await vi.advanceTimersByTimeAsync(1)
    expect(done).toBe(true)
    faults = NO_FAULTS
    await expect(client.projects.listProjects()).resolves.toEqual(["circus"])
  })

  it("never slows sign-in calls, so the app renders", async () => {
    vi.useFakeTimers()
    faults = { slow: "hang", fail: null }
    let done = false
    void client.auth.whoAmI().then(() => (done = true))
    await vi.advanceTimersByTimeAsync(0)
    expect(done).toBe(true)
  })

  it("holds calls while the network hangs, and carries on when it stops", async () => {
    vi.useFakeTimers()
    faults = { slow: "hang", fail: null }
    let settled = false
    const created = client.projects.createProject({} as never).finally(() => (settled = true))
    await vi.advanceTimersByTimeAsync(600_000)
    expect(settled).toBe(false)
    expect(raw.projects.createProject).not.toHaveBeenCalled()
    expect(mockCallsInFlight()).toBe(1)
    faults = NO_FAULTS
    await vi.advanceTimersByTimeAsync(250)
    await expect(created).resolves.toBe("created")
    expect(mockCallsInFlight()).toBe(0)
  })

  it("decides whether a hung call fails when it carries on", async () => {
    vi.useFakeTimers()
    faults = { slow: "hang", fail: null }
    const listed = client.projects.listProjects()
    const check = expect(listed).rejects.toMatchObject({ code: "internal" })
    faults = { slow: 0, fail: { targets: ["queries"], code: "internal" } }
    await vi.advanceTimersByTimeAsync(250)
    await check
  })

  it("fails queries, mutations or named calls with the chosen code", async () => {
    faults = { slow: 0, fail: { targets: ["queries"], code: "unavailable" } }
    await expect(client.auth.whoAmI()).rejects.toMatchObject({ code: "unavailable" })
    await expect(client.auth.login({ email: "", password: "" })).resolves.toBe("in")

    faults = { slow: 0, fail: { targets: ["mutations"], code: "permission_denied" } }
    await expect(client.auth.whoAmI()).resolves.toBe("me")
    await expect(client.auth.login({ email: "", password: "" })).rejects.toBeInstanceOf(ApiError)

    faults = { slow: 0, fail: { targets: ["auth.login"], code: "internal" } }
    await expect(client.auth.whoAmI()).resolves.toBe("me")
    await expect(client.auth.login({ email: "", password: "" })).rejects.toMatchObject({ code: "internal" })
    expect(raw.auth.login).toHaveBeenCalledTimes(1)
  })

  it("spares the calls a target with a leading dash names, a whole service with .*", async () => {
    faults = { slow: 0, fail: { targets: ["queries", "-auth.*"], code: "internal" } }
    await expect(client.auth.whoAmI()).resolves.toBe("me")
    await expect(client.projects.listProjects()).rejects.toMatchObject({ code: "internal" })
    await expect(client.projects.createProject({} as never)).resolves.toBe("created")

    faults = { slow: 0, fail: { targets: ["projects.*", "-projects.createProject"], code: "internal" } }
    await expect(client.projects.listProjects()).rejects.toMatchObject({ code: "internal" })
    await expect(client.projects.createProject({} as never)).resolves.toBe("created")
  })

  it("fails a stream before its first item", async () => {
    faults = { slow: 0, fail: { targets: ["sessions.watchSession"], code: "unavailable" } }
    const seen: unknown[] = []
    const watch = async () => {
      for await (const event of client.sessions.watchSession({ sessionId: "s", afterSeq: 0, signal: new AbortController().signal }))
        seen.push(event)
    }
    await expect(watch()).rejects.toMatchObject({ code: "unavailable" })
    expect(seen).toEqual([])
    faults = NO_FAULTS
    await watch()
    expect(seen).toEqual([1, 2])
  })

  describe("session streams", () => {
    /** A session stream that yields one event, then waits until aborted. */
    const endless = (signal: AbortSignal) =>
      (async function* () {
        yield "first"
        await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }))
      })()
    const open = () => {
      const seen: unknown[] = []
      const done = (async () => {
        for await (const event of client.sessions.watchSession({ sessionId: "s", afterSeq: 0, signal: new AbortController().signal }))
          seen.push(event)
      })().then(
        () => "ended",
        (error: unknown) => (error as ApiError).code,
      )
      return { seen, done }
    }
    beforeEach(() => {
      vi.useFakeTimers()
      raw.sessions.watchSession.mockImplementation(((req: { signal: AbortSignal }) => endless(req.signal)) as never)
    })

    it("drop a few seconds after they open, fail the next reconnects, then stay up while flaky", async () => {
      faults = { ...NO_FAULTS, stream: "flaky" }
      const first = open()
      await vi.advanceTimersByTimeAsync(STREAM_DROP_MS - 1)
      expect(first.seen).toEqual(["first"])
      await vi.advanceTimersByTimeAsync(1)
      await expect(first.done).resolves.toBe("unavailable")
      for (let i = 0; i < FLAKY_FAILURES; i++) {
        const retry = open()
        await vi.advanceTimersByTimeAsync(300)
        await expect(retry.done).resolves.toBe("unavailable")
        expect(retry.seen).toEqual([])
      }
      const back = open()
      await vi.advanceTimersByTimeAsync(10 * STREAM_DROP_MS)
      expect(back.seen).toEqual(["first"])
      let settled = false
      void back.done.then(() => (settled = true))
      await vi.advanceTimersByTimeAsync(0)
      expect(settled).toBe(false)
    })

    it("never come back while down", async () => {
      faults = { ...NO_FAULTS, stream: "down" }
      const first = open()
      await vi.advanceTimersByTimeAsync(STREAM_DROP_MS)
      await expect(first.done).resolves.toBe("unavailable")
      for (let i = 0; i < FLAKY_FAILURES + 2; i++) {
        const retry = open()
        await vi.advanceTimersByTimeAsync(300)
        await expect(retry.done).resolves.toBe("unavailable")
      }
    })
  })

  it("lists the client's methods but the synchronous ones", () => {
    expect(clientMethods(client).sort()).toEqual([
      "auth.login",
      "auth.whoAmI",
      "projects.createProject",
      "projects.listProjects",
      "sessions.watchSession",
    ])
  })
})
