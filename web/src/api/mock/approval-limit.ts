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
 * pushed out (`superseded`), which its card then says. When every pending
 * request is a question, the control plane refuses the new one: the worker
 * says so with a step's error (a tool approval's or a question's) and the
 * turn goes on.
 */
export function makeRoomForApproval(
  s: MockSession,
  r: Pick<Recorder, "durable">,
  kind: "tool" | "question" = "tool",
  /** The tool asked for, as the worker names it in its message. */
  tool = "Bash",
) {
  const pending = s.approvals.filter((a) => a.state === "pending")
  if (pending.length < MAX_PENDING_APPROVALS) return true
  const oldest = pending.find((a) => !a.question && !a.codexQuestion)
  if (!oldest) {
    const refused = "LIMIT: all pending approval slots hold questions."
    r.durable(
      "error",
      kind === "question"
        ? { message: `Asking the user the model's questions failed: ${refused}`, scope: "step", code: "question_request_failed" }
        : { message: `Asking for approval of ${tool} failed: ${refused}`, scope: "step", code: "approval_request_failed" },
    )
    return false
  }
  oldest.state = "superseded"
  r.durable("approval_resolved", { approval_id: oldest.approvalId, kind: "tool", state: "superseded" })
  return true
}
