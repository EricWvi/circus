import { createClient, type Transport } from "@connectrpc/connect"
import {
  ApprovalKind as ProtoApprovalKind,
  CacheTtl as ProtoCacheTtl,
  KeepaliveState as ProtoKeepaliveState,
  KeepaliveStopReason as ProtoKeepaliveStopReason,
  InputPriority as ProtoInputPriority,
  QueueReason as ProtoQueueReason,
  SessionEvent_Kind,
  SessionService as SessionServiceDesc,
  Session_State,
  TurnOutcome as ProtoTurnOutcome,
  type AgentInfo as ProtoAgentInfo,
  type Session as ProtoSession,
  type SessionApproval as ProtoApproval,
  type SessionCache as ProtoSessionCache,
  type SessionEvent as ProtoEvent,
} from "@circus/proto/circus/v1/session_pb"

import type {
  AgentInfo,
  ApprovalKind,
  CacheTtl,
  KeepaliveState,
  KeepaliveStopReason,
  ListSessionsRequest,
  QueueReason,
  RawSessionEvent,
  SessionDetails,
  SessionEventKind,
  SessionCache,
  SessionPage,
  SessionService,
  SessionSummary,
} from "@/api/types"
import { DEFAULT_AGENT } from "@/lib/agents"
import { isSpeed, sessionEffort } from "@/lib/models"
import { sessionPermissionMode } from "@/lib/permission-mode"
import { viewState, type ServerSessionState, type TurnOutcome } from "@/lib/session-state"

import { call, malformed, stream } from "./call"
import { toSessionLedgerStatus } from "./ledger"
import { agentKindOf } from "./machines"
import { toWorkspace } from "./workspaces"

const states: Record<Session_State, ServerSessionState> = {
  [Session_State.UNSPECIFIED]: "unspecified",
  [Session_State.IDLE]: "idle",
  [Session_State.QUEUED]: "queued",
  [Session_State.RUNNING]: "running",
  [Session_State.BROKEN]: "broken",
  [Session_State.READ_ONLY]: "read_only",
}

const outcomes: Record<ProtoTurnOutcome, TurnOutcome> = {
  [ProtoTurnOutcome.UNSPECIFIED]: "unspecified",
  [ProtoTurnOutcome.COMPLETED]: "completed",
  [ProtoTurnOutcome.INTERRUPTED]: "interrupted",
  [ProtoTurnOutcome.ERROR]: "error",
  [ProtoTurnOutcome.STOPPED]: "stopped",
}

const queueReasons: Record<ProtoQueueReason, QueueReason> = {
  [ProtoQueueReason.UNSPECIFIED]: "unspecified",
  [ProtoQueueReason.PROVIDER_FULL]: "provider_full",
  [ProtoQueueReason.PROVIDER_SECRETS_UNREADABLE]: "provider_secrets_unreadable",
  [ProtoQueueReason.WORKER_OFFLINE]: "worker_offline",
  [ProtoQueueReason.DEVICE_OFFLINE]: "device_offline",
  [ProtoQueueReason.AGENT_NOT_INSTALLED]: "agent_not_installed",
  [ProtoQueueReason.NO_PROVIDER]: "no_provider",
  [ProtoQueueReason.MODEL_UNAVAILABLE]: "model_unavailable",
  [ProtoQueueReason.STORAGE_FULL]: "storage_full",
  [ProtoQueueReason.WORKERS_FULL]: "workers_full",
  [ProtoQueueReason.RESTORING]: "restoring",
  [ProtoQueueReason.QUOTA_EXHAUSTED]: "quota_exhausted",
}

const cacheTtls: Record<ProtoCacheTtl, CacheTtl> = {
  [ProtoCacheTtl.CACHE_TTL_UNSPECIFIED]: "unspecified",
  [ProtoCacheTtl.CACHE_TTL_5M]: "5m",
  [ProtoCacheTtl.CACHE_TTL_1H]: "1h",
}

const keepaliveStates: Record<ProtoKeepaliveState, KeepaliveState> = {
  [ProtoKeepaliveState.UNSPECIFIED]: "unspecified",
  [ProtoKeepaliveState.WAITING]: "waiting",
  [ProtoKeepaliveState.SCHEDULED]: "scheduled",
  [ProtoKeepaliveState.RUNNING]: "running",
  [ProtoKeepaliveState.STOPPED]: "stopped",
}

const stopReasons: Record<ProtoKeepaliveStopReason, KeepaliveStopReason> = {
  [ProtoKeepaliveStopReason.UNSPECIFIED]: "unspecified",
  [ProtoKeepaliveStopReason.LIMIT]: "limit",
  [ProtoKeepaliveStopReason.PREFIX_CHANGED]: "prefix_changed",
  [ProtoKeepaliveStopReason.MISSED]: "missed",
  [ProtoKeepaliveStopReason.PROVIDER_UNAVAILABLE]: "provider_unavailable",
}

/** Values this client doesn't know read as unspecified. */
function toCache(cache: ProtoSessionCache): SessionCache {
  return {
    expiresAtUnixMs: Number(cache.expiresAtUnixMs),
    ttl: cacheTtls[cache.ttl] ?? "unspecified",
    keepaliveState: keepaliveStates[cache.keepaliveState] ?? "unspecified",
    stopReason: stopReasons[cache.stopReason] ?? "unspecified",
    nextKeepaliveAtUnixMs: Number(cache.nextKeepaliveAtUnixMs),
    keepaliveUntilUnixMs: Number(cache.keepaliveUntilUnixMs),
    prefixStable: cache.prefixStable,
  }
}

/** The proto kind names, lower case without `KIND_`; a newer kind reads as unspecified. */
const kinds = Object.fromEntries(
  Object.entries(SessionEvent_Kind)
    .filter((entry): entry is [string, number] => typeof entry[1] === "number")
    .map(([name, value]) => [value, name.toLowerCase() as SessionEventKind]),
) as Record<number, SessionEventKind>

/** An agent's reported speed in a tier this client doesn't know reads as not reported. */
function toAgentInfo(agent: ProtoAgentInfo): AgentInfo {
  const actual = agent.speed
  return {
    path: agent.path,
    shutdownAtUnixMs: Number(agent.shutdownAtUnixMs),
    ...(actual && isSpeed(actual.state) ? { speed: { state: actual.state, reason: actual.reason } } : {}),
    codexThreadLost: agent.codexThreadLost,
  }
}

export function toSummary(session: ProtoSession): SessionSummary {
  const serverState = states[session.state] ?? "unspecified"
  return {
    sessionId: session.sessionId,
    orchestrator: session.orchestrator,
    projectId: session.projectId,
    title: session.title,
    serverState,
    turnCount: Number(session.turnCount),
    viewTruncated: session.viewTruncated,
    state: viewState({
      state: serverState,
      lastTurnOutcome: outcomes[session.lastTurnOutcome] ?? "unspecified",
      pendingApprovalCount: session.pendingApprovalCount,
      pendingAsyncQuestionCount: session.pendingAsyncQuestionCount,
    }),
    lastActivityAtUnixMs: Number(session.lastActivityAtUnixMs),
    pendingApprovalCount: session.pendingApprovalCount,
    pendingAsyncQuestionCount: session.pendingAsyncQuestionCount,
    createdAtUnixMs: Number(session.createdAtUnixMs),
    ...(session.workspace ? { workspace: toWorkspace(session.workspace) } : {}),
    // A reason this client doesn't know yet reads as none.
    queueReason: queueReasons[session.queueReason] ?? "unspecified",
    queueResetsAtUnixMs: Number(session.queueResetsAtUnixMs),
    workerDisconnectedAtUnixMs: Number(session.workerDisconnectedAtUnixMs),
    ...(session.ledger ? { ledger: toSessionLedgerStatus(session.ledger) } : {}),
    leaseProviderId: session.leaseProviderId,
    leaseWorkerId: session.leaseWorkerId,
    archivedAtUnixMs: Number(session.archivedAtUnixMs),
    unread: session.unread,
    readSeq: Number(session.readSeq),
    name: session.name,
    parentSessionId: session.parentSessionId,
    ...(session.agent ? { agentInfo: toAgentInfo(session.agent) } : {}),
    ...(session.draft ? { draft: true } : {}),
  }
}

/** A session with its config, which GetSession and the writes return. */
export function toDetails(session: ProtoSession | undefined, rpc: string): SessionDetails {
  if (!session?.config) throw malformed(rpc)
  const device = session.config.device
  // Unspecified (or an agent this client doesn't know) reads as Claude Code.
  const agent = agentKindOf(session.config.agent) ?? DEFAULT_AGENT
  return {
    ...toSummary(session),
    device,
    cwd: session.config.cwd,
    permissionMode: sessionPermissionMode(session.config.permissionMode, agent),
    agent,
    model: session.config.model,
    effort: sessionEffort(session.config.effort),
    // A speed this client doesn't know reads as standard; one in effect, as unknown.
    speed: isSpeed(session.config.speed) ? session.config.speed : "standard",
    effectiveSpeed: session.config.effectiveSpeed !== undefined && isSpeed(session.config.effectiveSpeed) ? session.config.effectiveSpeed : undefined,
    effectivePermissionMode: session.config.effectivePermissionMode === undefined
      ? undefined : sessionPermissionMode(session.config.effectivePermissionMode, agent),
    local: session.config.local,
    keepalive: session.keepalive,
    cache: session.cache ? toCache(session.cache) : null,
  }
}

export function toRawEvent(event: ProtoEvent): RawSessionEvent {
  return {
    seq: Number(event.seq),
    tsUnixMs: Number(event.tsUnixMs),
    kind: kinds[event.kind] ?? "unspecified",
    payloadJson: event.payloadJson,
    ephemeral: event.ephemeral,
    truncated: event.truncated,
  }
}

const approvalKinds: Record<ProtoApprovalKind, ApprovalKind> = {
  [ProtoApprovalKind.UNSPECIFIED]: "tool",
  [ProtoApprovalKind.TOOL]: "tool",
  [ProtoApprovalKind.QUESTION]: "question",
  [ProtoApprovalKind.PLAN]: "plan",
}

const toApproval = (a: ProtoApproval) => ({
  approvalId: a.approvalId,
  sessionId: a.sessionId,
  toolUseId: a.toolUseId,
  tool: a.tool,
  device: a.device,
  display: a.display,
  reason: a.reason,
  expiresAtUnixMs: Number(a.expiresAtUnixMs),
  kind: approvalKinds[a.kind] ?? "tool",
  inputJson: a.inputJson,
})

/** The largest page the server sends; a whole list takes up to ten (a user has at most 10,000 sessions). */
const MAX_PAGE_SIZE = 1000

/** The session service of a real control plane, over Connect. */
export function createConnectSessions(transport: Transport): SessionService {
  const client = createClient(SessionServiceDesc, transport)
  const page = async (req: ListSessionsRequest & { pageSize?: number; pageToken?: string }): Promise<SessionPage> => {
    const res = await client.listSessions({
      projectId: req.projectId,
      archived: req.archived ?? false,
      pageSize: req.pageSize ?? 0,
      pageToken: req.pageToken ?? "",
    })
    return { sessions: res.sessions.map(toSummary), nextPageToken: res.nextPageToken }
  }
  return {
    listSessions: (req) =>
      call(async () => {
        const out: SessionSummary[] = []
        let pageToken = ""
        do {
          const res = await page({ ...req, pageSize: MAX_PAGE_SIZE, pageToken })
          out.push(...res.sessions)
          pageToken = res.nextPageToken
        } while (pageToken !== "")
        return out
      }),
    listSessionsPage: (req) => call(() => page(req)),
    listAgents: ({ parentSessionId }) =>
      call(async () => {
        const out: SessionDetails[] = []
        let pageToken = ""
        do {
          const res = await client.listSessions({ parentSessionId, pageSize: MAX_PAGE_SIZE, pageToken })
          out.push(...res.sessions.map((s) => toDetails(s, "ListSessions")))
          pageToken = res.nextPageToken
        } while (pageToken !== "")
        return out
      }),
    setSessionsArchived: (req) =>
      call(async () => void (await client.setSessionsArchived({ sessionIds: req.sessionIds, archived: req.archived }))),
    setSessionsRead: (req) =>
      call(async () => void (await client.setSessionsRead({ sessionIds: req.sessionIds, read: req.read }))),
    createSession: (req) =>
      call(async () => {
        const res = await client.createSession({
          projectId: req.projectId,
          locationIndex: req.locationIndex,
          clientRequestId: req.clientRequestId,
          orchestrator: req.orchestrator ?? false,
          draftSessionId: req.draftSessionId,
          // The agent is left unspecified: the server derives it from the model.
          config: {
            model: req.model,
            effort: req.effort ?? "",
            permissionMode: req.permissionMode ?? "",
            speed: req.speed ?? "standard",
          },
        })
        return toDetails(res.session, "CreateSession")
      }),
    getSession: (req) => call(async () => toDetails(await client.getSession(req), "GetSession")),
    getDraftSession: (req) =>
      call(async () => {
        const res = await client.getDraftSession({ projectId: req.projectId })
        return res.session ? toDetails(res.session, "GetDraftSession") : null
      }),
    createDraftSession: (req) =>
      call(async () => {
        const res = await client.createDraftSession({ projectId: req.projectId, locationIndex: req.locationIndex, model: req.model })
        return { session: toDetails(res.session, "CreateDraftSession"), existing: res.existing }
      }),
    moveDraftSession: (req) =>
      call(async () =>
        toDetails((await client.moveDraftSession({ sessionId: req.sessionId, locationIndex: req.locationIndex })).session, "MoveDraftSession"),
      ),
    sendMessage: (req) =>
      call(async () => {
        const res = await client.sendMessage({
          sessionId: req.sessionId,
          clientMsgId: req.clientMsgId,
          attachmentIds: req.attachmentIds,
          text: req.text,
          priority: req.priority === "now" ? ProtoInputPriority.NOW : ProtoInputPriority.NORMAL,
          model: req.model,
          effort: req.effort,
          speed: req.speed,
        })
        return { inputId: res.inputId, eventSeq: Number(res.eventSeq) }
      }),
    watchSession: ({ sessionId, afterSeq, signal }) =>
      stream(() => client.watchSession({ sessionId, afterSeq: BigInt(afterSeq) }, { signal }), toRawEvent),
    interrupt: (req) => call(async () => void (await client.interrupt(req))),
    stopBackgroundTask: (req) => call(async () => void (await client.stopBackgroundTask(req))),
    listApprovals: (req) => call(async () => (await client.listApprovals(req)).approvals.map(toApproval)),
    resolveApproval: (req) =>
      call(
        async () =>
          void (await client.resolveApproval({
            approvalId: req.approvalId,
            approve: req.approve,
            answers: req.answers ?? [],
          })),
      ),
    deleteSession: (req) =>
      call(
        async () =>
          void (await client.deleteSession({
            sessionId: req.sessionId,
            discardLedgerChanges: req.discardLedgerChanges ?? false,
            draftOnly: req.draftOnly ?? false,
          })),
      ),
    recoverSession: (req) =>
      call(async () => void (await client.recoverSession({ sessionId: req.sessionId, acceptTranscriptGap: true }))),
    updateSession: (req) =>
      call(async () =>
        toDetails(
          await client.updateSession({
            sessionId: req.sessionId,
            title: req.title,
            keepalive: req.keepalive,
            permissionMode: req.permissionMode,
            speed: req.speed,
          }),
          "UpdateSession",
        ),
      ),
    retryWorkspace: (req) =>
      call(async () => {
        const res = await client.retryWorkspace({ sessionId: req.sessionId })
        if (!res.workspace) throw malformed("RetryWorkspace")
        return toWorkspace(res.workspace)
      }),
  }
}
