import { BinaryWriter, WireType } from "@bufbuild/protobuf/wire"
import { Code, ConnectError, createRouterTransport, type ServiceImpl } from "@connectrpc/connect"
import {
  ApprovalKind,
  CacheTtl,
  FastState_State,
  InputPriority,
  KeepaliveState,
  KeepaliveStopReason,
  QueueReason,
  SessionEvent_Kind,
  SessionService,
  Session_State,
  TurnOutcome,
} from "@circus/proto/circus/v1/session_pb"
import { AgentKind } from "@circus/proto/circus/v1/agent_pb"
import { LedgerSnapshotError, PrepareWorkspaceResult_Action, WorkspaceError } from "@circus/proto/circus/v1/device_pb"
import { SessionLedgerStatus_Applying, SessionLedgerStatus_State } from "@circus/proto/circus/v1/ledger_pb"
import { WorkspaceStatus_State, WorkspaceStatus_Waiting } from "@circus/proto/circus/v1/workspace_pb"
import { afterEach, describe, expect, it } from "vitest"

import { ApiError } from "@/api/errors"
import { onUnauthenticated } from "@/api/unauthenticated"

import { createConnectSessions } from "./sessions"

/** A client against a fake SessionService, over JSON like the browser's. */
function sessions(impl: Partial<ServiceImpl<typeof SessionService>>) {
  return createConnectSessions(
    createRouterTransport(({ service }) => service(SessionService, impl), {
      transport: { useBinaryFormat: false },
    }),
  )
}

const protoSession = {
  sessionId: "s1",
  projectId: "p1",
  title: "Fix the build",
  state: Session_State.IDLE,
  lastTurnOutcome: TurnOutcome.INTERRUPTED,
  turnCount: 4n,
  createdAtUnixMs: 1_000n,
  lastActivityAtUnixMs: 2_000n,
  pendingApprovalCount: 0,
}

let stop = () => {}
afterEach(() => stop())

describe("the Connect session client", () => {
  it("maps sessions to what the UI shows, with the device's working directory", async () => {
    const client = sessions({
      getSession: () => ({
        ...protoSession,
        config: { device: "box", cwd: "/src", local: true },
        leaseProviderId: "prov-1",
        orchestrator: true,
        leaseWorkerId: "w-1",
        archivedAtUnixMs: 7_000n,
        unread: true,
        readSeq: 41n,
      }),
    })
    expect(await client.getSession({ sessionId: "s1" })).toEqual({
      sessionId: "s1",
      projectId: "p1",
      orchestrator: true,
      title: "Fix the build",
      state: "interrupted",
      serverState: "idle",
      turnCount: 4,
      viewTruncated: false,
      lastActivityAtUnixMs: 2_000,
      pendingApprovalCount: 0,
      pendingAsyncQuestionCount: 0,
      createdAtUnixMs: 1_000,
      device: "box",
      cwd: "/src",
      permissionMode: "auto",
      agent: "claude_code",
      model: "",
      effort: "",
      fast: false,
      local: true,
      queueReason: "unspecified",
      queueResetsAtUnixMs: 0,
      workerDisconnectedAtUnixMs: 0,
      leaseProviderId: "prov-1",
      leaseWorkerId: "w-1",
      archivedAtUnixMs: 7_000,
      unread: true,
      readSeq: 41,
      keepalive: false,
      cache: null,
      name: "",
      parentSessionId: "",
    })
  })

  it("lists a main session's agents with their config: name, main session and what an agent has beyond a session", async () => {
    let request: { parentSessionId?: string } | undefined
    const agent = {
      ...protoSession,
      name: "docs-sweep",
      parentSessionId: "main-1",
      state: Session_State.QUEUED,
      queueReason: QueueReason.QUOTA_EXHAUSTED,
      queueResetsAtUnixMs: 1_765_400_000_000n,
      leaseProviderId: "",
      config: { device: "box", cwd: "/src/.circus/worktrees/docs-sweep", model: "claude-sonnet-5-5", effort: "high", fast: true },
      agent: {
        path: "/src/.circus/worktrees/docs-sweep",
        branch: "agent/docs-sweep",
        baseCommit: "abc",
        sharedDirectory: false,
        preparing: false,
        shutdownAtUnixMs: 5_000n,
        fast: { state: FastState_State.OFF, reason: "extra_usage_disabled" },
      },
    }
    const client = sessions({
      listSessions: (req) => {
        request = req
        return { sessions: [agent], nextPageToken: "" }
      },
    })
    const [listed] = await client.listAgents({ parentSessionId: "main-1" })
    expect(request?.parentSessionId).toBe("main-1")
    expect(listed).toMatchObject({
      model: "claude-sonnet-5-5",
      effort: "high",
      fast: true,
      cwd: "/src/.circus/worktrees/docs-sweep",
      name: "docs-sweep",
      parentSessionId: "main-1",
      queueReason: "quota_exhausted",
      queueResetsAtUnixMs: 1_765_400_000_000,
      leaseProviderId: "",
      agentInfo: {
        path: "/src/.circus/worktrees/docs-sweep",
        branch: "agent/docs-sweep",
        baseCommit: "abc",
        sharedDirectory: false,
        preparing: false,
        shutdownAtUnixMs: 5_000,
        fast: { state: "off", reason: "extra_usage_disabled" },
      },
    })
  })

  it("reads an agent's fast mode, none reported or a state it doesn't know as not reported", async () => {
    const agentInfo = { path: "", branch: "", baseCommit: "", sharedDirectory: false, preparing: false, shutdownAtUnixMs: 0n }
    const listed = async (fast: { state: FastState_State; reason: string } | undefined) => {
      const agent = { ...protoSession, parentSessionId: "main-1", config: { device: "box", cwd: "", fast: true }, agent: { ...agentInfo, fast } }
      const client = sessions({ listSessions: () => ({ sessions: [agent], nextPageToken: "" }) })
      return (await client.listAgents({ parentSessionId: "main-1" }))[0]!
    }
    expect((await listed({ state: FastState_State.ON, reason: "" })).agentInfo?.fast).toEqual({ state: "on", reason: "" })
    expect((await listed({ state: FastState_State.COOLDOWN, reason: "" })).agentInfo?.fast).toEqual({ state: "cooldown", reason: "" })
    expect((await listed(undefined)).agentInfo).not.toHaveProperty("fast")
    expect((await listed({ state: FastState_State.UNSPECIFIED, reason: "" })).agentInfo).not.toHaveProperty("fast")
    expect((await listed({ state: 99 as FastState_State, reason: "x" })).agentInfo).not.toHaveProperty("fast")
    expect((await listed(undefined)).fast).toBe(true)
  })

  it("maps the keepalive switch and the cache, values it doesn't know as unspecified", async () => {
    const cache = {
      expiresAtUnixMs: 9_000n,
      ttl: CacheTtl.CACHE_TTL_1H,
      keepaliveState: KeepaliveState.STOPPED,
      stopReason: KeepaliveStopReason.PROVIDER_UNAVAILABLE,
      nextKeepaliveAtUnixMs: 8_000n,
      keepaliveUntilUnixMs: 99_000n,
      prefixStable: true,
    }
    let read = { ...protoSession, keepalive: true, cache, config: { device: "box", cwd: "" } }
    const client = sessions({ getSession: () => read })
    expect(await client.getSession({ sessionId: "s1" })).toMatchObject({
      keepalive: true,
      cache: {
        expiresAtUnixMs: 9_000,
        ttl: "1h",
        keepaliveState: "stopped",
        stopReason: "provider_unavailable",
        nextKeepaliveAtUnixMs: 8_000,
        keepaliveUntilUnixMs: 99_000,
        prefixStable: true,
      },
    })
    read = {
      ...read,
      cache: { ...cache, ttl: 9 as CacheTtl, keepaliveState: 9 as KeepaliveState, stopReason: 9 as KeepaliveStopReason },
    }
    expect((await client.getSession({ sessionId: "s1" })).cache).toMatchObject({
      ttl: "unspecified",
      keepaliveState: "unspecified",
      stopReason: "unspecified",
    })
  })

  it("maps the session's ledger snapshot, and leaves it out when unset", async () => {
    const client = sessions({
      listSessions: () => ({
        sessions: [
          {
            ...protoSession,
            ledger: {
              state: SessionLedgerStatus_State.FAILED,
              path: "",
              error: LedgerSnapshotError.NO_SPACE,
              errorDetail: "disk full",
              collectedAtUnixMs: 5n,
              collectionDue: true,
              changesetId: "c1",
              changeCount: 3,
              problemCount: 1,
              updatedAtUnixMs: 9n,
              applying: SessionLedgerStatus_Applying.DISCARD,
            },
          },
          { ...protoSession, sessionId: "s2", ledger: { state: 99 as SessionLedgerStatus_State, error: 77 as LedgerSnapshotError } },
          { ...protoSession, sessionId: "s3" },
        ],
        nextPageToken: "",
      }),
    })
    const [a, b, c] = await client.listSessions({})
    expect(a.ledger).toEqual({
      state: "failed",
      path: "",
      error: "no_space",
      errorDetail: "disk full",
      collectedAtUnixMs: 5,
      collectionDue: true,
      changesetId: "c1",
      changeCount: 3,
      problemCount: 1,
      updatedAtUnixMs: 9,
      applying: "discard",
    })
    // Values from a newer server read as unspecified.
    expect(b.ledger).toMatchObject({ state: "unspecified", error: "unspecified" })
    expect(c).not.toHaveProperty("ledger")
  })

  it("deletes a session, discarding its Ledger changes only when asked, and names the refusal", async () => {
    const seen: boolean[] = []
    const failure = () => {
      const w = new BinaryWriter()
      w.tag(1, WireType.LengthDelimited).fork()
      w.tag(1, WireType.LengthDelimited).string("LEDGER_CHANGES")
      w.tag(2, WireType.LengthDelimited).string("s1")
      w.join()
      return w.finish()
    }
    const client = sessions({
      deleteSession: (req) => {
        seen.push(req.discardLedgerChanges)
        if (req.discardLedgerChanges) return {}
        const error = new ConnectError("unmerged ledger changes", Code.FailedPrecondition)
        error.details.push({ type: "google.rpc.PreconditionFailure", value: failure() })
        throw error
      },
    })
    await expect(client.deleteSession({ sessionId: "s1" })).rejects.toMatchObject({
      code: "failed_precondition",
      preconditionType: "LEDGER_CHANGES",
    })
    await client.deleteSession({ sessionId: "s1", discardLedgerChanges: true })
    expect(seen).toEqual([false, true])
  })

  it("names ledger events", async () => {
    const client = sessions({
      async *watchSession() {
        yield { tsUnixMs: 4n, kind: SessionEvent_Kind.LEDGER, payloadJson: '{"event":"collected"}', ephemeral: true }
      },
    })
    const kinds: string[] = []
    for await (const e of client.watchSession({ sessionId: "s1", afterSeq: 0, signal: new AbortController().signal })) {
      kinds.push(e.kind)
    }
    expect(kinds).toEqual(["ledger"])
  })

  it("names Codex's auto-review events", async () => {
    const client = sessions({
      async *watchSession() {
        yield { seq: 3n, tsUnixMs: 4n, kind: SessionEvent_Kind.CODEX_REVIEW, payloadJson: '{"method":"item/autoApprovalReview/started"}' }
      },
    })
    const kinds: string[] = []
    for await (const e of client.watchSession({ sessionId: "s1", afterSeq: 0, signal: new AbortController().signal })) {
      kinds.push(e.kind)
    }
    expect(kinds).toEqual(["codex_review"])
  })

  it("names the settings events, and reads the values in effect, an explicit false too", async () => {
    const client = sessions({
      async *watchSession() {
        yield { seq: 0n, tsUnixMs: 4n, kind: SessionEvent_Kind.SETTINGS, payloadJson: "{}", ephemeral: true }
        yield { seq: 5n, tsUnixMs: 5n, kind: SessionEvent_Kind.SETTING_CHANGED, payloadJson: '{"setting":"fast","chosen":true,"effective":false}' }
      },
      getSession: () => ({
        ...protoSession,
        config: { agent: AgentKind.CODEX, device: "box", permissionMode: "ask", effectivePermissionMode: "", fast: true, effectiveFast: false },
      }),
    })
    const kinds: string[] = []
    for await (const e of client.watchSession({ sessionId: "s1", afterSeq: 0, signal: new AbortController().signal })) {
      kinds.push(e.kind)
    }
    expect(kinds).toEqual(["settings", "setting_changed"])
    expect(await client.getSession({ sessionId: "s1" })).toMatchObject({
      permissionMode: "ask",
      effectivePermissionMode: "full-access",
      fast: true,
      effectiveFast: false,
    })
  })

  it("maps when the worker holding the session disconnected, 0 while it is connected", async () => {
    const client = sessions({
      listSessions: () => ({
        sessions: [
          { ...protoSession, state: Session_State.RUNNING, workerDisconnectedAtUnixMs: 1_763_380_800_000n },
          { ...protoSession, sessionId: "s2" },
        ],
        nextPageToken: "",
      }),
    })
    const list = await client.listSessions({})
    expect(list.map((s) => s.workerDisconnectedAtUnixMs)).toEqual([1_763_380_800_000, 0])
  })

  it("names worker events", async () => {
    const client = sessions({
      async *watchSession() {
        yield {
          tsUnixMs: 4n,
          kind: SessionEvent_Kind.WORKER,
          payloadJson: '{"disconnected_at_unix_ms":"3"}',
          ephemeral: true,
        }
      },
    })
    const kinds: string[] = []
    for await (const e of client.watchSession({ sessionId: "s1", afterSeq: 0, signal: new AbortController().signal })) {
      kinds.push(e.kind)
    }
    expect(kinds).toEqual(["worker"])
  })

  it("maps why a queued session waits; a newer reason reads as none", async () => {
    const queued = { ...protoSession, state: Session_State.QUEUED }
    const client = sessions({
      listSessions: () => ({
        sessions: [
          { ...queued, queueReason: QueueReason.PROVIDER_FULL },
          { ...queued, sessionId: "s2", queueReason: QueueReason.PROVIDER_SECRETS_UNREADABLE },
          { ...queued, sessionId: "s3", queueReason: 99 as QueueReason },
          { ...queued, sessionId: "s4", queueReason: QueueReason.AGENT_NOT_INSTALLED },
          { ...queued, sessionId: "s5", queueReason: QueueReason.NO_PROVIDER },
          { ...queued, sessionId: "s6", queueReason: QueueReason.MODEL_UNAVAILABLE },
          { ...queued, sessionId: "s7", queueReason: QueueReason.DEVICE_OFFLINE },
          { ...queued, sessionId: "s8", queueReason: QueueReason.QUOTA_EXHAUSTED, queueResetsAtUnixMs: 9_000n },
        ],
        nextPageToken: "",
      }),
    })
    const list = await client.listSessions({})
    expect(list.map((s) => s.queueReason)).toEqual([
      "provider_full",
      "provider_secrets_unreadable",
      "unspecified",
      "agent_not_installed",
      "no_provider",
      "model_unavailable",
      "device_offline",
      "quota_exhausted",
    ])
    expect(list.map((s) => s.queueResetsAtUnixMs)).toEqual([0, 0, 0, 0, 0, 0, 0, 9_000])
  })

  it("creates a session with the requested model, effort and orchestrator choice", async () => {
    const created: unknown[] = []
    const client = sessions({
      createSession: (req) => {
        created.push([req.config?.model, req.config?.effort, req.orchestrator])
        const config = { device: "box", cwd: "", model: req.config?.model ?? "", effort: req.config?.effort ?? "" }
        return { session: { ...protoSession, config } }
      },
    })
    const first = await client.createSession({
      projectId: "p1",
      locationIndex: 0,
      clientRequestId: "k1",
      model: "claude-opus-5-5",
      orchestrator: true,
    })
    expect([first.agent, first.model, first.effort]).toEqual(["claude_code", "claude-opus-5-5", ""])
    await client.createSession({ projectId: "p1", locationIndex: 0, clientRequestId: "k2", model: "glm-5", effort: "xhigh", orchestrator: false })
    // Not asked: not an orchestrator, as on the server.
    await client.createSession({ projectId: "p1", locationIndex: 0, clientRequestId: "k3", model: "glm-5" })
    expect(created).toEqual([
      ["claude-opus-5-5", "", true],
      ["glm-5", "xhigh", false],
      ["glm-5", "", false],
    ])
  })

  it("reads an effort this client doesn't know as the default", async () => {
    const client = sessions({
      // Codex's levels (ultra, minimal, ...) are known; this one isn't.
      getSession: () => ({ ...protoSession, config: { device: "box", cwd: "", model: "claude-opus-5-5", effort: "turbo" } }),
    })
    expect((await client.getSession({ sessionId: "s1" })).effort).toBe("")
  })

  it("sends the permission mode in the config, and reads a session's mode (auto when none)", async () => {
    const modes: (string | undefined)[] = []
    const client = sessions({
      createSession: (req) => {
        modes.push(req.config?.permissionMode)
        return {
          session: { ...protoSession, config: { device: "box", cwd: "", permissionMode: req.config?.permissionMode ?? "" } },
        }
      },
    })
    expect((await client.createSession({ projectId: "p1", locationIndex: 0, clientRequestId: "k1", model: "claude-opus-5-5" })).permissionMode).toBe("auto")
    const edits = await client.createSession({ projectId: "p1", locationIndex: 0, clientRequestId: "k2", model: "claude-opus-5-5", permissionMode: "acceptEdits" })
    expect(edits.permissionMode).toBe("acceptEdits")
    expect(modes).toEqual(["", "acceptEdits"])
  })

  it("leaves the agent to the server, sends Codex's mode and fast mode, and reads a Codex session's empty mode as full access", async () => {
    const configs: unknown[] = []
    const client = sessions({
      createSession: (req) => {
        configs.push({ agent: req.config?.agent, model: req.config?.model, permissionMode: req.config?.permissionMode, fast: req.config?.fast })
        return {
          session: {
            ...protoSession,
            config: { device: "box", cwd: "", model: req.config?.model, agent: AgentKind.CODEX, fast: req.config?.fast, permissionMode: "" },
          },
        }
      },
    })
    const created = await client.createSession({
      projectId: "p1",
      locationIndex: 0,
      clientRequestId: "k1",
      model: "gpt-6.2-sol",
      permissionMode: "full-access",
      fast: true,
    })
    expect(configs).toEqual([{ agent: AgentKind.UNSPECIFIED, model: "gpt-6.2-sol", permissionMode: "full-access", fast: true }])
    expect(created).toMatchObject({ agent: "codex", permissionMode: "full-access", fast: true })
    await client.createSession({ projectId: "p1", locationIndex: 0, clientRequestId: "k2", model: "claude-opus-5-5" })
    expect(configs[1]).toMatchObject({ fast: false, permissionMode: "" })
  })

  it("keeps a session running when only non-blocking questions are pending", async () => {
    const running = { ...protoSession, state: Session_State.RUNNING, pendingAsyncQuestionCount: 2 }
    const client = sessions({
      listSessions: () => ({ sessions: [running, { ...running, sessionId: "s2", pendingApprovalCount: 1 }] }),
      getSession: () => ({ ...running, config: { agent: AgentKind.CODEX } }),
    })
    const expected = { state: "running", pendingApprovalCount: 0, pendingAsyncQuestionCount: 2 }
    expect(await client.listSessions({})).toMatchObject([
      expected,
      { state: "awaiting_approval", pendingApprovalCount: 1, pendingAsyncQuestionCount: 2 },
    ])
    expect(await client.getSession({ sessionId: "s1" })).toMatchObject(expected)
  })

  it("follows list pages to the end", async () => {
    const tokens: string[] = []
    const client = sessions({
      listSessions: (req) => {
        tokens.push(req.pageToken)
        return req.pageToken === ""
          ? { sessions: [protoSession], nextPageToken: "next" }
          : { sessions: [{ ...protoSession, sessionId: "s2", pendingApprovalCount: 2 }], nextPageToken: "" }
      },
    })
    const list = await client.listSessions({ projectId: "p1" })
    expect(tokens).toEqual(["", "next"])
    expect(list.map((s) => [s.sessionId, s.state])).toEqual([
      ["s1", "interrupted"],
      ["s2", "awaiting_approval"],
    ])
  })

  it("lists the archived sessions or the others, following pages with the same flag", async () => {
    const seen: [boolean, string, number][] = []
    const client = sessions({
      listSessions: (req) => {
        seen.push([req.archived, req.pageToken, req.pageSize])
        return req.pageToken === ""
          ? { sessions: [{ ...protoSession, archivedAtUnixMs: req.archived ? 5n : 0n }], nextPageToken: "next" }
          : { sessions: [{ ...protoSession, sessionId: "s2" }], nextPageToken: "" }
      },
    })
    const archived = await client.listSessions({ projectId: "p1", archived: true })
    expect(archived.map((s) => [s.sessionId, s.archivedAtUnixMs])).toEqual([
      ["s1", 5],
      ["s2", 0],
    ])
    await client.listSessions({})
    expect(seen).toEqual([
      [true, "", 1000],
      [true, "next", 1000],
      [false, "", 1000],
      [false, "next", 1000],
    ])
  })

  it("reads one page at a time, with the size and token asked for", async () => {
    let asked: { projectId: string; archived: boolean; pageSize: number; pageToken: string } | null = null
    const client = sessions({
      listSessions: (req) => {
        asked = { projectId: req.projectId, archived: req.archived, pageSize: req.pageSize, pageToken: req.pageToken }
        return { sessions: [protoSession], nextPageToken: "more" }
      },
    })
    const page = await client.listSessionsPage({ projectId: "p1", archived: true, pageSize: 50, pageToken: "t1" })
    expect(asked).toEqual({ projectId: "p1", archived: true, pageSize: 50, pageToken: "t1" })
    expect(page.sessions.map((s) => s.sessionId)).toEqual(["s1"])
    expect(page.nextPageToken).toBe("more")
  })

  it("archives and unarchives sessions in one call, and reports a missing one as not_found", async () => {
    const calls: [string[], boolean][] = []
    const client = sessions({
      setSessionsArchived: (req) => {
        calls.push([req.sessionIds, req.archived])
        if (req.sessionIds.includes("gone")) throw new ConnectError("session not found", Code.NotFound)
        return {}
      },
    })
    await client.setSessionsArchived({ sessionIds: ["s1", "s2"], archived: true })
    await client.setSessionsArchived({ sessionIds: ["s1"], archived: false })
    const error = await client.setSessionsArchived({ sessionIds: ["s1", "gone"], archived: true }).catch((e: unknown) => e)
    expect(error).toBeInstanceOf(ApiError)
    expect((error as ApiError).code).toBe("not_found")
    expect(calls).toEqual([
      [["s1", "s2"], true],
      [["s1"], false],
      [["s1", "gone"], true],
    ])
  })

  it("marks sessions read or unread in one call, and reports a missing one as not_found", async () => {
    const calls: [string[], boolean][] = []
    const client = sessions({
      setSessionsRead: (req) => {
        calls.push([req.sessionIds, req.read])
        if (req.sessionIds.includes("gone")) throw new ConnectError("session not found", Code.NotFound)
        return {}
      },
    })
    await client.setSessionsRead({ sessionIds: ["s1", "s2"], read: true })
    await client.setSessionsRead({ sessionIds: ["s1"], read: false })
    const error = await client.setSessionsRead({ sessionIds: ["gone"], read: true }).catch((e: unknown) => e)
    expect((error as ApiError).code).toBe("not_found")
    expect(calls).toEqual([
      [["s1", "s2"], true],
      [["s1"], false],
      [["gone"], true],
    ])
  })

  it("creates a session with its client request id, and reports a reused id as already_exists", async () => {
    const seen: unknown[] = []
    const client = sessions({
      createSession: (req) => {
        seen.push({ projectId: req.projectId, locationIndex: req.locationIndex, clientRequestId: req.clientRequestId })
        if (req.locationIndex === 1) throw new ConnectError("key reused", Code.AlreadyExists)
        return { session: { ...protoSession, config: { device: "box", cwd: "/src" } } }
      },
    })
    const created = await client.createSession({ projectId: "p1", locationIndex: 0, clientRequestId: "key-1", model: "claude-opus-5-5" })
    expect(created).toMatchObject({ sessionId: "s1", device: "box", cwd: "/src" })
    await expect(client.createSession({ projectId: "p1", locationIndex: 1, clientRequestId: "key-1", model: "claude-opus-5-5" })).rejects.toMatchObject({
      code: "already_exists",
    })
    expect(seen).toEqual([
      { projectId: "p1", locationIndex: 0, clientRequestId: "key-1" },
      { projectId: "p1", locationIndex: 1, clientRequestId: "key-1" },
    ])
  })

  it("sends a message with its id, text, priority, model and effort", async () => {
    const seen: unknown[] = []
    const client = sessions({
      sendMessage: (req) => {
        seen.push({ clientMsgId: req.clientMsgId, text: req.text, priority: req.priority, model: req.model, effort: req.effort })
        return { inputId: "in-1", eventSeq: 7n }
      },
    })
    expect(await client.sendMessage({ sessionId: "s1", clientMsgId: "c1", text: "hi" })).toEqual({
      inputId: "in-1",
      eventSeq: 7,
    })
    await client.sendMessage({ sessionId: "s1", clientMsgId: "c2", text: "now", priority: "now", model: "claude-sonnet-5-5", effort: "" })
    expect(seen).toEqual([
      { clientMsgId: "c1", text: "hi", priority: InputPriority.NORMAL, model: undefined, effort: undefined },
      { clientMsgId: "c2", text: "now", priority: InputPriority.NOW, model: "claude-sonnet-5-5", effort: "" },
    ])
  })

  it("sends a Codex main session's permission mode and fast mode only when set", async () => {
    const seen: unknown[] = []
    const client = sessions({
      updateSession: (req) => {
        seen.push({ permissionMode: req.permissionMode, fast: req.fast })
        return { ...protoSession, config: { agent: AgentKind.CODEX, device: "box", fast: req.fast, effectiveFast: req.fast } }
      },
    })
    await client.updateSession({ sessionId: "s1", permissionMode: "auto-review", fast: false })
    await client.updateSession({ sessionId: "s1", title: "new" })
    expect(seen).toEqual([
      { permissionMode: "auto-review", fast: false },
      { permissionMode: undefined, fast: undefined },
    ])
  })

  it("lists pending approvals", async () => {
    const client = sessions({
      listApprovals: () => ({
        approvals: [
          {
            approvalId: "a1",
            sessionId: "s1",
            toolUseId: "t1",
            tool: "bash",
            device: "box",
            display: "git push",
            reason: "needs a remote",
            expiresAtUnixMs: 9_000n,
          },
          {
            approvalId: "a2",
            sessionId: "s1",
            toolUseId: "t2",
            tool: "AskUserQuestion",
            display: "Which color?",
            kind: ApprovalKind.QUESTION,
            inputJson: '{"questions":[]}',
          },
        ],
      }),
    })
    expect(await client.listApprovals({ sessionId: "s1" })).toEqual([
      {
        approvalId: "a1",
        sessionId: "s1",
        toolUseId: "t1",
        tool: "bash",
        device: "box",
        display: "git push",
        reason: "needs a remote",
        expiresAtUnixMs: 9_000,
        // An unspecified kind is a tool approval.
        kind: "tool",
        inputJson: "",
      },
      {
        approvalId: "a2",
        sessionId: "s1",
        toolUseId: "t2",
        tool: "AskUserQuestion",
        device: "",
        display: "Which color?",
        reason: "",
        expiresAtUnixMs: 0,
        kind: "question",
        inputJson: '{"questions":[]}',
      },
    ])
  })

  it("resolves approvals, with a question's answers", async () => {
    const seen: { approvalId: string; approve: boolean; answers: { question: string; selected: string[]; other: string }[] }[] = []
    const client = sessions({
      resolveApproval: (req) => {
        seen.push({
          approvalId: req.approvalId,
          approve: req.approve,
          answers: req.answers.map((a) => ({ question: a.question, selected: [...a.selected], other: a.other })),
        })
        return {}
      },
    })
    await client.resolveApproval({ approvalId: "a1", approve: true })
    await client.resolveApproval({
      approvalId: "a2",
      approve: true,
      answers: [{ question: "Which color?", selected: ["Red"], other: "" }],
    })
    expect(seen).toEqual([
      { approvalId: "a1", approve: true, answers: [] },
      { approvalId: "a2", approve: true, answers: [{ question: "Which color?", selected: ["Red"], other: "" }] },
    ])
  })

  it("renames a session, and reads a full view", async () => {
    let title = ""
    let keepalive: boolean | undefined
    const client = sessions({
      updateSession: (req) => {
        title = req.title ?? ""
        keepalive = req.keepalive
        return { ...protoSession, title: req.title, viewTruncated: true, config: { device: "box", cwd: "" } }
      },
    })
    expect(await client.updateSession({ sessionId: "s1", title: "Renamed" })).toMatchObject({
      title: "Renamed",
      viewTruncated: true,
      cwd: "",
    })
    expect([title, keepalive]).toEqual(["Renamed", undefined])
  })

  it("turns the keepalive on and off, leaving the title as it is", async () => {
    const sent: [string | undefined, boolean | undefined][] = []
    const client = sessions({
      updateSession: (req) => {
        sent.push([req.title, req.keepalive])
        return { ...protoSession, keepalive: req.keepalive ?? false, config: { device: "box", cwd: "" } }
      },
    })
    expect(await client.updateSession({ sessionId: "s1", keepalive: true })).toMatchObject({ keepalive: true })
    expect(await client.updateSession({ sessionId: "s1", keepalive: false })).toMatchObject({ keepalive: false })
    expect(sent).toEqual([
      [undefined, true],
      [undefined, false],
    ])
  })

  it("maps a session's workspace, and retries it", async () => {
    let retried = ""
    const client = sessions({
      listSessions: () => ({
        sessions: [
          {
            ...protoSession,
            workspace: {
              state: WorkspaceStatus_State.FAILED,
              device: "box",
              path: "~/circus/projects/p1",
              repoUrl: "https://h/r.git",
              error: WorkspaceError.REMOTE_MISMATCH,
              errorDetail: "git@h:other/r",
              attemptStartedAtUnixMs: 10n,
              updatedAtUnixMs: 20n,
            },
          },
          protoSession,
        ],
        nextPageToken: "",
      }),
      retryWorkspace: (req) => {
        retried = req.sessionId
        return { workspace: { state: WorkspaceStatus_State.PENDING, waiting: WorkspaceStatus_Waiting.RETRY, device: "box" } }
      },
      getSession: () => ({
        ...protoSession,
        config: { device: "box", cwd: "/home/u/circus/projects/p1" },
        workspace: {
          state: WorkspaceStatus_State.READY,
          device: "box",
          path: "/home/u/circus/projects/p1",
          action: PrepareWorkspaceResult_Action.USED_REPOSITORY,
          error: 77 as WorkspaceError,
        },
      }),
    })
    const [withWorkspace, without] = await client.listSessions({})
    expect(withWorkspace.workspace).toEqual({
      state: "failed",
      waiting: "unspecified",
      device: "box",
      path: "~/circus/projects/p1",
      repoUrl: "https://h/r.git",
      background: false,
      action: "unspecified",
      error: "remote_mismatch",
      errorDetail: "git@h:other/r",
      attemptStartedAtUnixMs: 10,
      updatedAtUnixMs: 20,
    })
    expect(without.workspace).toBeUndefined()
    expect((await client.getSession({ sessionId: "s1" })).workspace).toMatchObject({
      state: "ready",
      action: "used_repository",
      error: "unspecified",
    })
    expect(await client.retryWorkspace({ sessionId: "s1" })).toMatchObject({ state: "pending", waiting: "retry" })
    expect(retried).toBe("s1")
  })

  it("treats a retry answer without a workspace as malformed", async () => {
    const client = sessions({ retryWorkspace: () => ({}) })
    await expect(client.retryWorkspace({ sessionId: "s1" })).rejects.toMatchObject({ code: "internal" })
  })

  it("names workspace events", async () => {
    const client = sessions({
      async *watchSession() {
        yield { seq: 3n, tsUnixMs: 4n, kind: SessionEvent_Kind.WORKSPACE, payloadJson: '{"state":"ready"}' }
      },
    })
    for await (const e of client.watchSession({ sessionId: "s1", afterSeq: 0, signal: new AbortController().signal })) {
      expect(e.kind).toBe("workspace")
    }
  })

  it("recovers by accepting the gap", async () => {
    let accepted: boolean | undefined
    const client = sessions({
      recoverSession: (req) => {
        accepted = req.acceptTranscriptGap
        return {}
      },
    })
    await client.recoverSession({ sessionId: "s1" })
    expect(accepted).toBe(true)
  })

  it("streams raw events after after_seq", async () => {
    let afterSeq: bigint | undefined
    const client = sessions({
      async *watchSession(req) {
        afterSeq = req.afterSeq
        yield { seq: 0n, tsUnixMs: 5n, ephemeral: true }
        yield { seq: 4n, tsUnixMs: 6n, kind: SessionEvent_Kind.INPUT_ACCEPTED, payloadJson: "{}" }
        yield { seq: 5n, tsUnixMs: 7n, kind: 99 as SessionEvent_Kind, truncated: true }
      },
    })
    const events = []
    for await (const e of client.watchSession({ sessionId: "s1", afterSeq: 3, signal: new AbortController().signal })) {
      events.push(e)
    }
    expect(afterSeq).toBe(3n)
    expect(events).toEqual([
      { seq: 0, tsUnixMs: 5, kind: "unspecified", payloadJson: "", ephemeral: true, truncated: false },
      { seq: 4, tsUnixMs: 6, kind: "input_accepted", payloadJson: "{}", ephemeral: false, truncated: false },
      { seq: 5, tsUnixMs: 7, kind: "unspecified", payloadJson: "", ephemeral: false, truncated: true },
    ])
  })

  it("ends a stream with an ApiError, and reports a signed-out user", async () => {
    let reported = 0
    stop = onUnauthenticated(() => reported++)
    const failing = (code: Code) =>
      sessions({
        // eslint-disable-next-line require-yield -- fails before the first message
        async *watchSession() {
          throw new ConnectError("no", code)
        },
      })
    const drain = async (client: ReturnType<typeof sessions>) => {
      try {
        for await (const _ of client.watchSession({ sessionId: "s1", afterSeq: 0, signal: new AbortController().signal })) {
          // nothing
        }
      } catch (error) {
        return error
      }
    }
    const notFound = await drain(failing(Code.NotFound))
    expect(notFound).toBeInstanceOf(ApiError)
    expect((notFound as ApiError).code).toBe("not_found")
    expect(reported).toBe(0)
    expect(((await drain(failing(Code.Unauthenticated))) as ApiError).code).toBe("unauthenticated")
    expect(reported).toBe(1)
  })

  it("reports a signed-out user from a unary call too", async () => {
    let reported = 0
    stop = onUnauthenticated(() => reported++)
    const client = sessions({
      interrupt: () => {
        throw new ConnectError("signed out", Code.Unauthenticated)
      },
    })
    await expect(client.interrupt({ sessionId: "s1" })).rejects.toMatchObject({ code: "unauthenticated" })
    expect(reported).toBe(1)
  })
})
