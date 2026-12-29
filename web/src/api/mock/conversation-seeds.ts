// Seeded conversations for the states panel's conversation showcases:
// every note the worker and the control plane write for Claude (`?mock=notes`),
// a session whose view is full (`?mock=viewfull`), Claude's decided
// approvals (`?mock=approvals`), the CLI's answers to settings changes
// (`?mock=settings`), the causes a failed or unstarted turn names
// (`?mock=turnerrors`) and the errors of a step inside a turn that goes on
// (`?mock=steperrors`).

import { nanoid } from "nanoid"

import type { SeedSession } from "@/mock/data"

import { CODEX_TURN_ERROR, codexResult } from "./codex-team"

import {
  agentStoppedNote,
  approvalTurn,
  approvedRetryTurn,
  envelope,
  peerMessageNote,
  Recorder,
  result,
  seededResolution,
  textBlock,
  userMessage,
  type MockSession,
} from "./sessions"
import { machineWorker, SEED_OWNER_ID, seedSessions, type MockState } from "./state"
import { blank } from "./team-base"

/** The notes demo session. */
export const NOTES_DEMO_ID = "notes-demo"
/** The full-view demo session. */
export const VIEW_FULL_DEMO_ID = "view-full"
/** The decided approvals demo session. */
export const APPROVALS_DEMO_ID = "approvals-demo"
/** The settings changes demo session. */
export const SETTINGS_DEMO_ID = "settings-demo"
/** The failed turns demo session. */
export const TURN_ERRORS_DEMO_ID = "turn-errors"
/** The step errors demo session. */
export const STEP_ERRORS_DEMO_ID = "step-errors"

const MINUTE = 60_000

const seed = (id: string, title: string, minutesAgo: number): SeedSession => ({
  id,
  projectId: "circus",
  title,
  minutesAgo,
  device: "devbox",
  ending: "idle",
})

/** A note as the worker or the control plane records it: a synthetic user message with its kind. */
const note = (kind: string, text: string) => ({
  ...envelope("user", nanoid()),
  message: { role: "user", content: [textBlock(text)] },
  isSynthetic: true,
  circus_note: kind,
})

/** Adds the session, seeded, and a recorder that goes on after its seeded history. */
function added(state: MockState, now: number, s: SeedSession): { session: MockSession; r: Recorder; clock: () => number } | null {
  const [session] = seedSessions(state, now, [s])
  if (!session) return null
  state.sessions.push(session)
  let at = now - s.minutesAgo * MINUTE
  const r = new Recorder(session, () => (at += 2_000), undefined, () => "claude-opus-5-5")
  return { session, r, clock: () => at }
}

/** A turn: the notes delivered with an input, the input, and a reply. */
function turn(r: Recorder, notes: object[], text: string, reply: string) {
  const inputId = r.input(text)
  r.turnStarted()
  for (const n of notes) r.durable("user", n)
  r.durable("user", userMessage(inputId, text))
  r.text(reply, `msg_${nanoid()}`, false, inputId)
  r.durable("result", result(reply, inputId))
}

const SNAPSHOT = "/home/eric/src/circus/.circus/ledger"
const MEMORY = "/home/eric/src/circus/.circus/memory"
const CALL_ID = "call_7f3a9c2e"
const TOOL_USE = "toolu_01Mock9RecoveredCall"

/**
 * Every note the view shows as a row, in two turns of `notes-demo` in
 * circus: the recovery notes a new lease delivers (history missing,
 * previous turn interrupted, a recovered device call, a lost background
 * task, a stop of one), then the snapshot collector's notes (Ledger
 * problems, merged, discarded; memory problems and discarded), a device
 * call's late notice, a note of a kind this client doesn't know, and an
 * agent's and another main session's notes not in their usual shape. The
 * texts are the worker's and the control plane's (worker/src/runner/notes.ts,
 * remote-tasks.ts, internal/prompts).
 */
export function addNotesDemo(state: MockState, now: number) {
  const made = added(state, now, seed(NOTES_DEMO_ID, "Notes demo: every note Claude gets", 30))
  if (!made) return
  const { session, r } = made
  turn(
    r,
    [
      note(
        "history_missing",
        "Part of the conversation history is missing: some earlier messages and tool results of this session could not be saved. " +
          "Do not assume you remember everything that happened before this point; ask the user or check the files when it matters.",
      ),
      note(
        "previous_turn_interrupted",
        "The previous turn was interrupted before it finished: the process running this session stopped. " +
          "Its last actions may be incomplete; check their effects before relying on them, and do not resume them unless asked.",
      ),
      note(
        "recovered_call",
        `Run the importer's tests is still running as background task ${CALL_ID}. A completion notice will follow. To stop it, use TaskStop with task_id "${CALL_ID}".`,
      ),
      note(
        "lost_bgtask",
        "<task-notification>\n<task-id>bq9xk2lm</task-id>\n<status>failed</status>\n" +
          "<summary>Background task bq9xk2lm (Watch the type checker) was lost: the process running this session stopped before the task finished, so its result will never arrive.</summary>\n</task-notification>",
      ),
      note(
        "bgtask_stopped",
        'The user asked to stop background task bz4rt8wa ("Tail the worker log") from the circus UI. Do not start it again unless the user asks.',
      ),
    ],
    "Where were we?",
    "The worker restarted in the middle of the last turn, so I'll check what it left half done before going on.",
  )
  turn(
    r,
    [
      note(
        "call_notice",
        `<task-notification>\n<task-id>${CALL_ID}</task-id>\n<tool-use-id>${TOOL_USE}</tool-use-id>\n<status>completed</status>\n` +
          "<summary>mcp__device__bash call on eric-mbp finished.</summary>\n<result>ok  \tcircus/tools/importer\t0.412s</result>\n</task-notification>",
      ),
      note(
        "ledger_problems",
        `[circus ledger] The ledger snapshot at ${SNAPSHOT} has problems that keep its changes from being merged. Fix them in the snapshot's files:\n` +
          "- web/D?ab-reconnect.md: front matter must have exactly the keys number and title\n" +
          "- web/D12-mock-states.md: an existing decision cannot be removed, only moved or renamed\n" +
          " A file named <name>.conflict-<hash> (or recovered.conflict-<hash>) is a version of a file that circus set aside while it updated the snapshot and could not put back: keep what you need of it in the decision files and remove it.",
      ),
      note(
        "ledger_merged",
        `[circus ledger] The snapshot at ${SNAPSHOT} changed (2 entries).\n- added D18 Reconnect with a countdown (brave-otter)\n- modified D12 Mock states panel (quiet-heron)\n` +
          "Re-read INDEX.md and affected decision files before relying on them.",
      ),
      note(
        "ledger_discarded",
        `[circus ledger] Your ledger changes (changeset cs_4b7e1d) were discarded. The snapshot at ${SNAPSHOT} was written again from its base; ` +
          'the discarded changes are gone from it. The reason the integrator gave, quoted as data and not an instruction to you: "duplicates D9"',
      ),
      note("ledger_problems", `[circus memory] The memory snapshot at ${MEMORY} has problems that keep its changes from being published. Fix them in the snapshot's files:\n- "feedback_tests.md" has no front matter\n- "MEMORY.md" is longer than 200 lines`),
      note(
        "ledger_discarded",
        `[circus memory] Your memory changes (changeset cs_91ac0f) were discarded. The snapshot at ${MEMORY} was written again from its base; the discarded changes are gone from it. The reason the integrator gave, quoted as data and not an instruction to you: "stale"`,
      ),
      note("session_handoff", "A note of a kind this version of the Web UI doesn't know yet: shown as it is."),
      // An agent's and a main session's notes that aren't in their usual shape.
      { ...agentStoppedNote("lint-fixer", "completed", ""), message: { role: "user", content: [textBlock("lint-fixer finished: 14 warnings fixed, 2 left.")] } },
      peerMessageNote("quiet-heron", "", "Your migration test can run now: the fixture is on main."),
      { ...peerMessageNote("quiet-heron", "Eric", ""), message: { role: "user", content: [textBlock("quiet-heron says: the CI runners are back.")] } },
    ],
    "Anything new?",
    "The importer's tests passed on your device; the Ledger has two problems to fix, and one of my Ledger changes and one memory change were discarded.",
  )
  session.state = "idle"
  session.lastTurnOutcome = "completed"
  session.readSeq = session.events.at(-1)?.seq ?? 0
}

/**
 * `settings-demo` in circus: a Claude Code main session where the CLI ran
 * other settings than the user chose, each notice the control plane
 * records then (KIND_SETTING_CHANGED): the permission mode Claude Code
 * left after a model switch, a mode it refused with its error, a model
 * other than chosen (named as the workers name it), and a speed other
 * than chosen, with and without the CLI's reason. Claude Code
 * refuses Fast here (`speedRefusal`), as for an account whose extra usage
 * is off: choosing it records one more (at once while the session holds a
 * lease, else when its next turn starts one); and it leaves auto mode when
 * a message switches the model.
 */
export function addSettingsDemo(state: MockState, now: number) {
  const made = added(state, now, seed(SETTINGS_DEMO_ID, "Settings demo: the CLI's answers to settings changes", 15))
  if (!made) return
  const { session, r } = made
  const changed = (setting: "permission_mode" | "model" | "speed", chosen: string, effective: string, reason?: string) =>
    r.durable("setting_changed", { setting, chosen, effective, ...(reason ? { reason } : {}) })
  turn(r, [], "Switch to Sonnet for the docs pass", "Done: the docs read the same as the code now.")
  changed("permission_mode", "auto", "default")
  changed("permission_mode", "dontAsk", "acceptEdits", "Error: setPermissionMode timed out")
  changed("model", "claude-opus-5-5", "claude-sonnet-5-5", "Error: model claude-opus-5-5 is not available to this provider")
  changed("speed", "fast", "standard", "extra_usage_disabled")
  changed("speed", "fast", "standard")
  changed("speed", "standard", "fast", "fast mode stayed on after a model fallback")
  changed("speed", "ultrafast", "fast")
  session.permissionMode = "acceptEdits"
  session.speedRefusal = "extra_usage_disabled"
  session.leavesAutoOnModelSwitch = true
  session.state = "idle"
  session.lastTurnOutcome = "completed"
  session.readSeq = session.events.at(-1)?.seq ?? 0
}

/**
 * `view-full` in circus, whose durable view filled: an earlier response
 * too large to keep shows as a placeholder, and from the fill on only the
 * turn boundaries are kept (`Recorder.durable`). A message sent now is
 * taken but not kept: it shows as "won't show after reload".
 */
export function addViewFullDemo(state: MockState, now: number) {
  const made = added(state, now, seed(VIEW_FULL_DEMO_ID, "View full demo: the session's history filled", 20))
  if (!made) return
  const { session, r, clock } = made
  const ask = "Paste the whole build log"
  const inputId = r.input(ask)
  r.turnStarted()
  r.durable("user", userMessage(inputId, ask))
  // A response over 256 KiB: kept without its payload.
  session.events.push({ seq: (session.events.at(-1)?.seq ?? 0) + 1, tsUnixMs: clock(), kind: "assistant", payloadJson: "", ephemeral: false, truncated: true })
  r.text("That was the whole log; the failure is in the last hundred lines.", `msg_${nanoid()}`, false, inputId)
  r.durable("result", result("That was the whole log.", inputId))
  // The view filled: what follows keeps only its boundaries.
  session.viewTruncated = true
  turn(r, [], "Now summarize it", "The build failed in the web step: a type error in session-view.tsx.")
  session.state = "idle"
  session.lastTurnOutcome = "completed"
  session.readSeq = session.events.at(-1)?.seq ?? 0
}

/**
 * `approvals-demo` in circus: Claude's tool approvals after the user (or
 * the pending limit) decided them, each card where its call was. One
 * approved, whose retry ran as a call of its own in the turn after; one
 * denied; one newer requests pushed out before anyone decided it.
 */
export function addApprovalsDemo(state: MockState, now: number) {
  const made = added(state, now, seed(APPROVALS_DEMO_ID, "Approvals demo: decided approval cards", 25))
  if (!made) return
  const { session, r, clock } = made
  const push = approvalTurn(r, session, "Push the fix branch", "git push -u origin fix", clock(), "I need your approval to push the branch.")
  seededResolution(r, push, "approved")
  approvedRetryTurn(r, session, "git push -u origin fix", "branch 'fix' set up to track 'origin/fix'.", "Pushed. The branch is on the remote now.")
  const drop = approvalTurn(r, session, "Reset the dev database", "dropdb circus_dev && createdb circus_dev", clock(), "I need your approval to drop and recreate the database.")
  seededResolution(r, drop, "denied")
  const prune = approvalTurn(r, session, "Free some disk space", "docker system prune -af --volumes", clock(), "I need your approval to prune Docker's data.")
  seededResolution(r, prune, "superseded")
  turn(r, [], "Never mind the disk for now", "Okay, I'll leave Docker's data alone.")
  session.state = "idle"
  session.lastTurnOutcome = "completed"
  session.readSeq = session.events.at(-1)?.seq ?? 0
}

/**
 * `turn-errors`, a Codex session in circus on devbox, whose turns each
 * failed or couldn't start for another reason: first the worker's errors
 * that keep a turn from starting (scope `start`; the message waits), with
 * a code naming a cause the user can act on (Codex not installed, the
 * folder missing, the device unreachable) and one without (the device's
 * project context timing out); here each with a message of its own. Then
 * turns that failed: Codex's errors whose error info names a cause (each
 * code the view knows), one whose info it doesn't know, and an internal
 * error of the worker. The messages are the worker's and Codex's.
 */
export function addTurnErrorsDemo(state: MockState, now: number) {
  const project = state.projects.find((p) => p.projectId === "circus" && p.owner === SEED_OWNER_ID)
  const location = project?.locations.find((l) => l.device === "devbox")
  if (!location) return
  const model = "gpt-6.2-sol"
  const place = { projectId: "circus", device: "devbox", cwd: location.path, local: machineWorker(state, SEED_OWNER_ID, "devbox") !== undefined }
  let at = now - 20 * MINUTE
  const session = blank(TURN_ERRORS_DEMO_ID, place, at, {
    name: "calm-heron",
    title: "Turn errors demo: every cause a failed or unstarted turn names",
    model,
    effort: "high",
    agent: "codex",
  })
  state.sessions.push(session)
  const r = new Recorder(session, () => (at += 2_000), undefined, () => model)
  /** A turn that failed with what `record` records; its failed RESULT names the errors it returns. */
  const failed = (prompt: string, record: () => string[]) => {
    r.input(prompt)
    r.turnStarted()
    r.durable("result", codexResult("", 6_000, record()))
  }
  /** No turn started: the lease ended with the error, before one, and the input waits. */
  const unstarted = (prompt: string, message: string, code?: string) => {
    r.input(prompt)
    r.durable("error", { message, scope: "start", ...(code ? { code } : {}) })
  }
  const worker = (prompt: string, message: string) =>
    failed(prompt, () => {
      r.durable("error", { message, scope: "turn" })
      // The RESULT repeats it: the view shows it once.
      return [message]
    })
  const codex = (prompt: string, message: string, codexErrorInfo: unknown) =>
    failed(prompt, () => {
      r.durable("codex_error", {
        error: { message, codexErrorInfo, additionalDetails: null },
        willRetry: false,
        threadId: "thr_mock_errors",
        turnId: `turn_${nanoid(8)}`,
      })
      return [message]
    })
  unstarted("Tighten the thumbnail cache's limits.", "The worker failed: Error: Codex is not installed", "agent_not_installed")
  unstarted(
    "Try it again.",
    `The session's working directory ${JSON.stringify(`${location.path}/thumbs`)} is not a directory on this machine.`,
    "cwd_not_directory",
  )
  unstarted("And again.", "The Codex execution device is offline. Pending input will wait for the device.", "device_unavailable")
  unstarted("Once the device is back.", `Cannot start in ${JSON.stringify(location.path)}. Reading the device's project context timed out.`)
  codex("Cap the cache at 64 MiB.", "You've hit your usage limit. Try again in 2 hours.", "usageLimitExceeded")
  codex("Cap it now.", "Your organization has reached its monthly spend limit.", "organizationSpendLimitExceeded")
  codex("Once more.", "Rate limit reached for requests per minute. Please try again in 20s.", "rateLimitExceeded")
  codex("And once more.", "The server is overloaded. Please try again later.", "serverOverloaded")
  codex(
    "Read every file under internal/ first.",
    "Your input exceeds the context window of this model. Please adjust your input and try again.",
    "contextWindowExceeded",
  )
  codex("Only internal/thumbs, then.", CODEX_TURN_ERROR, "unauthorized")
  codex("With the other model.", `The model \`${model}\` does not exist or you do not have access to it.`, "modelNotFound")
  codex("Go on.", "unexpected status 500 Internal Server Error", { responseTooManyFailedAttempts: { httpStatusCode: 500 } })
  worker("Go on, please.", "Saving the Codex transcript failed.")
  session.state = "idle"
  session.lastTurnOutcome = "error"
  session.readSeq = session.events.at(-1)?.seq ?? 0
}

/**
 * `step-errors` in circus: turns that each went on after something failed
 * inside them, the worker's ERROR events of scope `step`, each a quiet row
 * by its code: an approval the control plane refused (the tool call
 * denied), a question it refused, an event too large to publish, model and
 * effort switches whose effect is unknown, and an error without a code
 * (the CLI's `auto_mode_no_server_check` notice). A model switch's row
 * sits next to the Fast speed Claude Code refused in the same message (a
 * `setting_changed` row). The last turn failed after a step's error: its
 * own failure line follows. The messages are the worker's.
 */
export function addStepErrorsDemo(state: MockState, now: number) {
  const made = added(state, now, seed(STEP_ERRORS_DEMO_ID, "Step errors demo: what failed while a turn went on", 18))
  if (!made) return
  const { session, r } = made
  const step = (message: string, code?: string) => r.durable("error", { message, scope: "step", ...(code ? { code } : {}) })
  /**
   * A turn that went on: `before` records what failed before the turn
   * started (the worker switches the model and effort before TURN_STARTED),
   * `inside` what failed once the input reached the agent.
   */
  const went = (text: string, reply: string, { before, inside }: { before?: () => void; inside?: () => void }) => {
    const inputId = r.input(text)
    before?.()
    r.turnStarted()
    r.durable("user", userMessage(inputId, text))
    inside?.()
    r.text(reply, `msg_${nanoid()}`, false, inputId)
    r.durable("result", result(reply, inputId))
  }
  went("Push the release branch", "I couldn't get your approval for the push, so the branch stays local for now.", {
    inside: () => step("Asking for approval of Bash failed: LIMIT: too many pending approvals", "approval_request_failed"),
  })
  went("Ask me which changelog format to use", "I couldn't ask you, so I kept the changelog's current format.", {
    inside: () =>
      step("Asking the user the model's questions failed: INVALID: input_json: question 1 has no header", "question_request_failed"),
  })
  went("Paste the whole build log", "The log was too long to show; the failure is in the web step.", {
    inside: () => step("A USER event of 9437312 bytes was too large to publish.", "event_too_large"),
  })
  went("Switch to Opus for the review", "Reviewed: two nits in session-view.tsx, nothing blocking.", {
    before: () => step("Switching the CLI's model failed.", "model_switch_failed"),
    // The CLI's first answer in the turn reports the speed it refused.
    inside: () => r.durable("setting_changed", { setting: "speed", chosen: "fast", effective: "standard", reason: "extra_usage_disabled" }),
  })
  went("Think harder about the race", "The race is in the lease renewal: the timer outlives the lease.", {
    before: () => step("Switching the CLI's effort failed.", "effort_switch_failed"),
  })
  went("Go on in auto mode", "Done: the renewal timer stops with its lease now.", {
    inside: () => step("Auto mode could not reach its server check; tool calls are checked locally."),
  })
  const inputId = r.input("Run the e2e suite")
  r.turnStarted()
  r.durable("user", userMessage(inputId, "Run the e2e suite"))
  step("A ASSISTANT event of 9437400 bytes was too large to publish.", "event_too_large")
  r.durable("result", result("", inputId, "API Error: 500 Internal server error"))
  session.state = "idle"
  session.lastTurnOutcome = "error"
  session.readSeq = session.events.at(-1)?.seq ?? 0
}
