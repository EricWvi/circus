import { BinaryWriter, WireType } from "@bufbuild/protobuf/wire"
import { Code, ConnectError, createRouterTransport, type ServiceImpl } from "@connectrpc/connect"
import { createConnectTransport } from "@connectrpc/connect-web"
import { EnrollRole, MachineService } from "@circus/proto/circus/v1/machine_pb"
import { WorkspaceError } from "@circus/proto/circus/v1/device_pb"
import {
  ProjectService,
  WorkspaceRemoval_Outcome,
  type DeleteProjectRequest,
  type UpdateProjectRequest,
} from "@circus/proto/circus/v1/project_pb"
import { WorkspaceStatus_State } from "@circus/proto/circus/v1/workspace_pb"
import { describe, expect, it } from "vitest"

import { ApiError } from "@/api/errors"
import { enrollLinkErrorMessage } from "@/lib/enroll"

import { createConnectMachines } from "./machines"
import { createConnectProjects, toVersion } from "./projects"

/** Past Number.MAX_SAFE_INTEGER: a `number` would round it to ...992. */
const BIG = 9007199254740993n

const protoProject = {
  projectId: "p1",
  name: "web",
  repoUrl: "git@github.com:owner/web.git",
  locations: [
    { device: "box", path: "/src/web", effectivePath: "", deviceRevoked: false, locationId: "l1" },
    { device: "old", path: "", effectivePath: "~/circus/projects/p1", deviceRevoked: true, locationId: "l2" },
  ],
  lastUsedLocation: 1,
  ledgerAndIssues: true,
  setupScript: "pnpm install",
  createdAtUnixMs: 1_700_000_000_000n,
  updatedAtUnixMs: BIG,
}

/** Clients against a fake ProjectService, over JSON like the browser's. */
function projects(impl: Partial<ServiceImpl<typeof ProjectService>>) {
  return createConnectProjects(
    createRouterTransport(({ service }) => service(ProjectService, impl), {
      transport: { useBinaryFormat: false },
    }),
  )
}

async function rejection(promise: Promise<unknown>): Promise<ApiError> {
  const error = await promise.then(
    () => undefined,
    (e: unknown) => e,
  )
  expect(error).toBeInstanceOf(ApiError)
  return error as ApiError
}

/** A google.rpc.BadRequest detail naming one field. */
function badRequest(field: string) {
  const w = new BinaryWriter()
  w.tag(1, WireType.LengthDelimited).fork()
  w.tag(1, WireType.LengthDelimited).string(field)
  w.join()
  return { type: "google.rpc.BadRequest", value: w.finish() }
}

describe("projects over Connect", () => {
  it("maps a project, keeping its version exact", async () => {
    const project = await projects({ getProject: () => ({ project: protoProject }) }).getProject({ projectId: "p1" })
    expect(project).toEqual({
      projectId: "p1",
      name: "web",
      repoUrl: "git@github.com:owner/web.git",
      locations: [
        { device: "box", path: "/src/web", locationId: "l1", effectivePath: "", deviceRevoked: false },
        { device: "old", path: "", locationId: "l2", effectivePath: "~/circus/projects/p1", deviceRevoked: true },
      ],
      lastUsedLocation: 1,
      ledgerAndIssues: true,
      // Unset: on, as for a project that predates the setting.
      autoMemory: true,
      setupScript: "pnpm install",
      createdAtUnixMs: 1_700_000_000_000,
      updatedAtUnixMs: "9007199254740993",
    })
  })

  it("reads auto memory as on unless the server says false", async () => {
    const read = (autoMemory: boolean | undefined) =>
      projects({ getProject: () => ({ project: { ...protoProject, autoMemory } }) }).getProject({ projectId: "p1" })
    expect((await read(false)).autoMemory).toBe(false)
    expect((await read(true)).autoMemory).toBe(true)
    expect((await read(undefined)).autoMemory).toBe(true)
  })

  it("sends the version back unchanged as the expected one", async () => {
    let received: UpdateProjectRequest | undefined
    const client = projects({
      getProject: () => ({ project: protoProject }),
      updateProject: (req) => {
        received = req
        return { project: { ...protoProject, updatedAtUnixMs: BIG + 1n } }
      },
    })
    const project = await client.getProject({ projectId: "p1" })
    const updated = await client.updateProject({
      projectId: "p1",
      name: "web2",
      locations: project.locations,
      expectedUpdatedAt: project.updatedAtUnixMs,
    })
    expect(received?.expectedUpdatedAtUnixMs).toBe(BIG)
    expect(updated.updatedAtUnixMs).toBe("9007199254740994")
    // Only what a request carries: output-only fields stay behind.
    expect(received?.locations?.locations.map((l) => [l.device, l.path, l.effectivePath, l.deviceRevoked])).toEqual([
      ["box", "/src/web", "", false],
      ["old", "", "", false],
    ])
  })

  it("leaves unset fields unset", async () => {
    let received: UpdateProjectRequest | undefined
    const client = projects({
      updateProject: (req) => {
        received = req
        return { project: protoProject }
      },
    })
    await client.updateProject({ projectId: "p1", lastUsedLocation: 0 })
    expect(received?.lastUsedLocation).toBe(0)
    expect(received?.name).toBeUndefined()
    expect(received?.repoUrl).toBeUndefined()
    expect(received?.locations).toBeUndefined()
    expect(received?.expectedUpdatedAtUnixMs).toBeUndefined()
    expect(received?.ledgerAndIssues).toBeUndefined()
    expect(received?.autoMemory).toBeUndefined()
    // Auto memory goes alone, false included.
    await client.updateProject({ projectId: "p1", autoMemory: false })
    expect(received?.autoMemory).toBe(false)
    expect(received?.ledgerAndIssues).toBeUndefined()
    expect(received?.expectedUpdatedAtUnixMs).toBeUndefined()
    // The Ledger switch goes alone, false included.
    await client.updateProject({ projectId: "p1", ledgerAndIssues: false })
    expect(received?.ledgerAndIssues).toBe(false)
    expect(received?.name).toBeUndefined()
    expect(received?.expectedUpdatedAtUnixMs).toBeUndefined()
    // "" clears the repository URL, so it must be sent, not dropped.
    await client.updateProject({ projectId: "p1", repoUrl: "", locations: [] })
    expect(received?.repoUrl).toBe("")
    expect(received?.locations?.locations).toEqual([])
  })

  it("puts the int64 on the wire as an exact decimal string", async () => {
    const bodies: string[] = []
    const client = createConnectProjects(
      createConnectTransport({
        baseUrl: "https://circus.test",
        fetch: async (_input, init) => {
          const body = init?.body
          bodies.push(typeof body === "string" ? body : new TextDecoder().decode(body as Uint8Array))
          return new Response(
            `{"project":{"projectId":"p1","name":"web","updatedAtUnixMs":"9007199254740993","createdAtUnixMs":"1700000000000"}}`,
            { headers: { "content-type": "application/json" } },
          )
        },
      }),
    )
    const project = await client.getProject({ projectId: "p1" })
    expect(project.updatedAtUnixMs).toBe("9007199254740993")
    await client.updateProject({ projectId: "p1", name: "x", expectedUpdatedAt: project.updatedAtUnixMs })
    expect(JSON.parse(bodies[1])).toEqual({ projectId: "p1", name: "x", expectedUpdatedAtUnixMs: "9007199254740993" })
  })

  it("refuses a version that isn't an integer", () => {
    expect(toVersion("12")).toBe(12n)
    expect(() => toVersion("1.5")).toThrow(/not a project version/)
  })

  it("maps a stale update to aborted, without a field", async () => {
    const error = await rejection(
      projects({
        updateProject: () => {
          throw new ConnectError("the project changed since it was read", Code.Aborted)
        },
      }).updateProject({ projectId: "p1", name: "x", expectedUpdatedAt: "1" }),
    )
    expect(error.code).toBe("aborted")
    expect(error.field).toBeUndefined()
  })

  it("keeps the code and the field of other errors", async () => {
    const fail = (code: Code, field?: string) =>
      rejection(
        projects({
          createProject: () => {
            const error = new ConnectError("no", code)
            if (field) error.details.push(badRequest(field))
            throw error
          },
        }).createProject({ name: "x", repoUrl: "", locations: [] }),
      )
    expect(await fail(Code.InvalidArgument, "locations[2].path")).toMatchObject({
      code: "invalid_argument",
      field: "locations[2].path",
    })
    expect(await fail(Code.InvalidArgument, "repo_url")).toMatchObject({ field: "repo_url" })
    expect(await fail(Code.AlreadyExists, "name")).toMatchObject({ code: "already_exists", field: "name" })
    expect(await fail(Code.ResourceExhausted)).toMatchObject({ code: "resource_exhausted" })
    expect(await fail(Code.NotFound)).toMatchObject({ code: "not_found" })
  })

  it("treats a response without a project as malformed", async () => {
    const error = await rejection(projects({ getProject: () => ({}) }).getProject({ projectId: "p1" }))
    expect(error.code).toBe("internal")
  })

  it("lists and deletes", async () => {
    let deleted = ""
    const client = projects({
      listProjects: () => ({ projects: [protoProject, { ...protoProject, projectId: "p2", locations: [] }] }),
      deleteProject: (req) => {
        deleted = req.projectId
        return {}
      },
    })
    expect((await client.listProjects()).map((p) => [p.projectId, p.locations.length])).toEqual([
      ["p1", 2],
      ["p2", 0],
    ])
    expect(await client.deleteProject({ projectId: "p2" })).toEqual({ workspaceRemovals: [] })
    expect(deleted).toBe("p2")
  })

  it("maps a default location's workspace", async () => {
    const client = projects({
      getProject: () => ({
        project: {
          ...protoProject,
          locations: [
            protoProject.locations[0],
            {
              device: "box",
              path: "",
              effectivePath: "~/circus/projects/p1",
              deviceRevoked: false,
              workspace: { state: WorkspaceStatus_State.READY, device: "box", path: "/home/u/circus/projects/p1" },
            },
          ],
        },
      }),
    })
    const [explicit, fallback] = (await client.getProject({ projectId: "p1" })).locations
    expect(explicit.workspace).toBeUndefined()
    expect(fallback.workspace).toMatchObject({ state: "ready", device: "box", path: "/home/u/circus/projects/p1" })
  })

  it("asks to delete folders and reports what happened to each", async () => {
    let request: DeleteProjectRequest | undefined
    const client = projects({
      deleteProject: (req) => {
        request = req
        return {
          workspaceRemovals: [
            { device: "a", outcome: WorkspaceRemoval_Outcome.REMOVED, path: "/home/u/circus/projects/p1" },
            {
              device: "b",
              outcome: WorkspaceRemoval_Outcome.FAILED,
              path: "/home/u/circus/projects/p1",
              error: WorkspaceError.REFUSED,
              errorDetail: "symlink",
            },
            { device: "c", outcome: WorkspaceRemoval_Outcome.KEPT, path: "~/circus/projects/p1" },
          ],
        }
      },
    })
    const res = await client.deleteProject({ projectId: "p1", removeWorkspacesOn: ["a", "b", "c"] })
    expect(request?.removeWorkspacesOn).toEqual(["a", "b", "c"])
    expect(res.workspaceRemovals).toEqual([
      { device: "a", outcome: "removed", path: "/home/u/circus/projects/p1", error: "unspecified", errorDetail: "" },
      { device: "b", outcome: "failed", path: "/home/u/circus/projects/p1", error: "refused", errorDetail: "symlink" },
      { device: "c", outcome: "kept", path: "~/circus/projects/p1", error: "unspecified", errorDetail: "" },
    ])
  })
})

describe("devices over Connect", () => {
  it("maps devices", async () => {
    const client = createConnectMachines(
      createRouterTransport(({ service }) =>
        service(MachineService, {
          listDevices: () => ({
            devices: [
              { deviceId: "d-box", name: "box", online: true, lastSeenUnixMs: 1_700_000_000_000n, os: "linux", arch: "amd64", version: "0.1.0", machineKey: "m1", hostname: "box.lan", osUser: "eric", machineDuplicate: true },
              { deviceId: "d-new", name: "new", online: false, lastSeenUnixMs: 0n, os: "", arch: "", version: "", machineKey: "m2" },
            ],
          }),
        }),
      ),
    )
    expect(await client.listDevices()).toEqual([
      { deviceId: "d-box", name: "box", online: true, lastSeenUnixMs: 1_700_000_000_000, os: "linux", arch: "amd64", version: "0.1.0", updateVersion: "", machineKey: "m1", hostname: "box.lan", osUser: "eric", machineDuplicate: true },
      { deviceId: "d-new", name: "new", online: false, lastSeenUnixMs: 0, os: "", arch: "", version: "", updateVersion: "", machineKey: "m2", hostname: "", osUser: "", machineDuplicate: false },
    ])
  })

  it("asks for a rejoin link and deletes devices and workers", async () => {
    const seen: string[] = []
    const client = createConnectMachines(
      createRouterTransport(({ service }) =>
        service(MachineService, {
          createEnrollLink: (req) => {
            seen.push(`link ${req.role} ${req.replaceId}`)
            return { link: "https://cp/join#t", expiresUnixMs: 1n, serverVersion: "v1.0.0" }
          },
          deleteDevice: (req) => {
            seen.push(`device ${req.deviceId}`)
            return {}
          },
          deleteWorker: (req) => {
            seen.push(`worker ${req.workerId}`)
            return {}
          },
        }),
      ),
    )
    await client.createEnrollLink({ role: "worker", replaceId: "w1" })
    await client.createEnrollLink({ role: "daemon" })
    await client.deleteDevice({ deviceId: "d1" })
    await client.deleteWorker({ workerId: "w1" })
    expect(seen).toEqual([`link ${EnrollRole.WORKER} w1`, `link ${EnrollRole.DAEMON} `, "device d1", "worker w1"])
  })

  it.each([
    ["daemon", EnrollRole.DAEMON],
    ["worker", EnrollRole.WORKER],
    ["both", EnrollRole.BOTH],
  ] as const)("asks for a %s link", async (role, protoRole) => {
    let received: EnrollRole | undefined
    const client = machines({
      createEnrollLink: (req) => {
        received = req.role
        return { link: "https://cp.example/join#a.b", expiresUnixMs: 1_700_000_360_000n, serverVersion: "v0.1.0" }
      },
    })
    expect(await client.createEnrollLink({ role })).toEqual({
      link: "https://cp.example/join#a.b",
      expiresUnixMs: 1_700_000_360_000,
      serverVersion: "v0.1.0",
    })
    expect(received).toBe(protoRole)
  })

  it.each([
    [Code.ResourceExhausted, "resource_exhausted", "Too many unused links. Wait for some to expire, then try again."],
    [
      Code.FailedPrecondition,
      "failed_precondition",
      "The server has no public URL configured, so it can't issue links. Ask the server admin to set public_url.",
    ],
  ] as const)("reports a refused link by its code (%s)", async (code, apiCode, message) => {
    const client = machines({
      createEnrollLink: () => {
        throw new ConnectError("at most 16 unused enrollment tokens", code)
      },
    })
    const error = await rejection(client.createEnrollLink({ role: "daemon" }))
    expect(error.code).toBe(apiCode)
    // What people read comes from the code, not the server's text.
    expect(enrollLinkErrorMessage(error)).toBe(message)
  })

  it("rejects a response without a link", async () => {
    const client = machines({ createEnrollLink: () => ({ link: "", expiresUnixMs: 1n, serverVersion: "dev" }) })
    expect((await rejection(client.createEnrollLink({ role: "daemon" }))).code).toBe("internal")
  })
})

/** A machine client against a fake MachineService, over JSON like the browser's. */
function machines(impl: Partial<ServiceImpl<typeof MachineService>>) {
  return createConnectMachines(
    createRouterTransport(({ service }) => service(MachineService, impl), {
      transport: { useBinaryFormat: false },
    }),
  )
}
