import { describe, expect, it, vi } from "vitest"

import { makeRoomForApproval, MAX_PENDING_APPROVALS } from "./approval-limit"
import type { MockApproval, MockSession } from "./sessions"

const tool = (n: number, state: MockApproval["state"] = "pending"): MockApproval => ({
  approvalId: `tool-${n}`,
  toolUseId: `toolu_${n}`,
  command: "git push",
  state,
  createdAtUnixMs: n,
})
const question = (n: number): MockApproval => ({ ...tool(n), approvalId: `q-${n}`, question: { questions: [] } })

const session = (approvals: MockApproval[]) => ({ approvals }) as unknown as MockSession

describe("the mock's limit on pending requests", () => {
  it("pushes out the oldest pending tool approval once the session holds the most it keeps", () => {
    // Questions count too, but only a tool approval is pushed out.
    const approvals = [tool(0, "denied"), question(1), ...Array.from({ length: MAX_PENDING_APPROVALS - 1 }, (_, i) => tool(i + 2))]
    const s = session(approvals)
    const r = { durable: vi.fn() }
    makeRoomForApproval(s, r)
    expect(approvals.filter((a) => a.state === "superseded").map((a) => a.approvalId)).toEqual(["tool-2"])
    expect(r.durable).toHaveBeenCalledExactlyOnceWith("approval_resolved", { approval_id: "tool-2", kind: "tool", state: "superseded" })
    expect(approvals.find((a) => a.approvalId === "q-1")!.state).toBe("pending")
  })

  it("refuses a new request when every pending slot holds a question", () => {
    const approvals = Array.from({ length: MAX_PENDING_APPROVALS }, (_, i) => question(i))
    const r = { durable: vi.fn() }
    expect(makeRoomForApproval(session(approvals), r)).toBe(false)
    expect(approvals.every((a) => a.state === "pending")).toBe(true)
    expect(r.durable).toHaveBeenCalledExactlyOnceWith("error", {
      message: expect.stringMatching(/^Asking for approval of Bash failed: LIMIT/),
      scope: "step",
      code: "approval_request_failed",
    })
    r.durable.mockClear()
    expect(makeRoomForApproval(session(approvals), r, "question")).toBe(false)
    expect(r.durable).toHaveBeenCalledExactlyOnceWith("error", {
      message: expect.stringContaining("LIMIT"),
      scope: "step",
      code: "question_request_failed",
    })
  })

  it("leaves everything pending below the limit, however old", () => {
    const approvals = Array.from({ length: MAX_PENDING_APPROVALS - 1 }, (_, i) => tool(i))
    const r = { durable: vi.fn() }
    makeRoomForApproval(session(approvals), r)
    expect(approvals.every((a) => a.state === "pending")).toBe(true)
    expect(r.durable).not.toHaveBeenCalled()
  })
})
