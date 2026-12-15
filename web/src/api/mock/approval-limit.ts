// The control plane's limit on a session's pending requests, as the mock
// keeps it: tool approvals and questions together. A pending tool
// approval waits until the user decides it; only newer requests can push
// it out.

import type { MockSession, Recorder } from "./sessions"

/** Most requests (tool approvals and questions together) a session keeps pending. */
export const MAX_PENDING_APPROVALS = 32

/**
 * Makes room for a new request, before it is recorded: with the session's
 * pending requests at the limit, its oldest pending tool approval is
 * pushed out (`superseded`), which its card then says.
 */
export function makeRoomForApproval(s: MockSession, r: Pick<Recorder, "durable">) {
  const pending = s.approvals.filter((a) => a.state === "pending")
  if (pending.length < MAX_PENDING_APPROVALS) return true
  const oldest = pending.find((a) => !a.question && !a.codexQuestion)
  if (!oldest) {
    r.durable("error", { message: "LIMIT: all pending approval slots hold questions." })
    return false
  }
  oldest.state = "superseded"
  r.durable("approval_resolved", { approval_id: oldest.approvalId, kind: "tool", state: "superseded" })
  return true
}
