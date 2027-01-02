// The Git repository of a session's working directory against the control
// plane: SessionGitService's two reads over Connect. An enum value this
// client doesn't know reads as "other" (a change's kind, a conflict, a
// side's state) or as no operation.

import { createClient, type Transport } from "@connectrpc/connect"
import {
  SessionGitChange_Conflict as ProtoConflict,
  SessionGitChange_Kind as ProtoKind,
  SessionGitContent_State as ProtoState,
  SessionGitOperation as ProtoOperation,
  SessionGitService as SessionGitServiceDesc,
  SessionGitSide as ProtoSide,
  type GetSessionGitDiffResponse,
  type SessionGitChange as ProtoChange,
  type SessionGitContent as ProtoContent,
  type SessionGitStatus as ProtoStatus,
} from "@circus/proto/circus/v1/session_git_pb"

import type { SessionGitChange, SessionGitContent, SessionGitDiff, SessionGitOperation, SessionGitService, SessionGitStatus } from "../types"
import { call, malformed } from "./call"

const KINDS: Record<ProtoKind, SessionGitChange["kind"]> = {
  [ProtoKind.MODIFIED]: "modified",
  [ProtoKind.ADDED]: "added",
  [ProtoKind.DELETED]: "deleted",
  [ProtoKind.RENAMED]: "renamed",
  [ProtoKind.COPIED]: "copied",
  [ProtoKind.TYPE_CHANGED]: "typeChanged",
  [ProtoKind.UNTRACKED]: "untracked",
  [ProtoKind.CONFLICT]: "conflict",
  [ProtoKind.UNSPECIFIED]: "other",
}

const CONFLICTS: Record<ProtoConflict, NonNullable<SessionGitChange["conflict"]>> = {
  [ProtoConflict.BOTH_MODIFIED]: "bothModified",
  [ProtoConflict.BOTH_ADDED]: "bothAdded",
  [ProtoConflict.BOTH_DELETED]: "bothDeleted",
  [ProtoConflict.ADDED_BY_US]: "addedByUs",
  [ProtoConflict.ADDED_BY_THEM]: "addedByThem",
  [ProtoConflict.DELETED_BY_US]: "deletedByUs",
  [ProtoConflict.DELETED_BY_THEM]: "deletedByThem",
  [ProtoConflict.UNSPECIFIED]: "other",
}

const OPERATIONS: Record<ProtoOperation, SessionGitOperation> = {
  [ProtoOperation.NONE]: "none",
  [ProtoOperation.MERGE]: "merge",
  [ProtoOperation.REBASE]: "rebase",
  [ProtoOperation.CHERRY_PICK]: "cherryPick",
  [ProtoOperation.REVERT]: "revert",
  [ProtoOperation.BISECT]: "bisect",
  [ProtoOperation.APPLY]: "apply",
  [ProtoOperation.UNSPECIFIED]: "none",
}

const STATES: Record<ProtoState, SessionGitContent["state"]> = {
  [ProtoState.TEXT]: "text",
  [ProtoState.ABSENT]: "absent",
  [ProtoState.BINARY]: "binary",
  [ProtoState.TOO_LARGE]: "tooLarge",
  [ProtoState.REFERENCE]: "reference",
  [ProtoState.UNSPECIFIED]: "other",
}

export function toChange(c: ProtoChange): SessionGitChange {
  const kind = KINDS[c.kind] ?? "other"
  return {
    path: c.path,
    kind,
    ...(c.originalPath ? { originalPath: c.originalPath } : {}),
    ...(kind === "conflict" ? { conflict: CONFLICTS[c.conflict] ?? "other" } : {}),
    submodule: c.submodule,
  }
}

export function toStatus(s: ProtoStatus): SessionGitStatus {
  const head = s.head
  return {
    repository: s.repository,
    root: s.root,
    workingDirectory: s.workingDirectory,
    head: {
      branch: head?.branch ?? "",
      commit: head?.commit ?? "",
      upstream: head?.upstream ?? "",
      ...(head?.ahead === undefined ? {} : { ahead: head.ahead }),
      ...(head?.behind === undefined ? {} : { behind: head.behind }),
    },
    operation: OPERATIONS[s.operation] ?? "none",
    conflicts: s.conflicts.map(toChange),
    staged: s.staged.map(toChange),
    unstaged: s.unstaged.map(toChange),
    conflictCount: s.conflictCount,
    stagedCount: s.stagedCount,
    unstagedCount: s.unstagedCount,
    truncated: s.truncated,
  }
}

const toContent = (c: ProtoContent | undefined): SessionGitContent =>
  c ? { state: STATES[c.state] ?? "other", text: c.text, sizeBytes: Number(c.sizeBytes) } : { state: "absent", text: "", sizeBytes: 0 }

export function toDiff(res: GetSessionGitDiffResponse): SessionGitDiff {
  if (!res.change) throw malformed("GetSessionGitDiff")
  return {
    change: toChange(res.change),
    old: toContent(res.old),
    new: toContent(res.new),
    hunks: res.hunks.map((h) => ({ oldStart: h.oldStart, oldLines: h.oldLines, newStart: h.newStart, newLines: h.newLines })),
    version: res.version,
  }
}

export function createConnectSessionGit(transport: Transport): SessionGitService {
  const client = createClient(SessionGitServiceDesc, transport)
  return {
    status: ({ sessionId, summaryOnly = false, signal }) =>
      call(async () => {
        const res = await client.getSessionGitStatus({ sessionId, summaryOnly }, { signal })
        if (!res.status) throw malformed("GetSessionGitStatus")
        return toStatus(res.status)
      }),
    diff: ({ sessionId, path, side, signal }) =>
      call(async () =>
        toDiff(await client.getSessionGitDiff({ sessionId, path, side: side === "staged" ? ProtoSide.STAGED : ProtoSide.UNSTAGED }, { signal })),
      ),
  }
}
