// The demo Codex main sessions of `?mock=codexmain`, recorded as a Codex
// worker records their turns (see `codex-main.ts`).

import { nanoid } from "nanoid"

import { CODEX_ASYNC_USER_INPUT, CODEX_USER_INPUT } from "@/lib/questions"

import {
  askQuestions,
  ASYNC_QUESTION_ITEMS,
  asyncQuestions,
  circusToolCalls,
  CODEX_QUESTIONS,
  CODEX_TEXT_QUESTIONS,
  command,
  CWD_FALLBACK,
  fileChange,
  NETWORK_TARGET,
  PERMISSIONS_DISPLAY,
  PERMISSIONS_REASON,
  review,
  RISKY_COMMAND,
  RISKY_OUTPUT,
} from "./codex-main"
import { codexResult, item } from "./codex-team"
import { Recorder, type CodexQuestionInput, type MockSession } from "./sessions"
import { blank, type TeamPlace } from "./team-base"

const MINUTE = 60_000

/** The command of `codex-ask`'s approval that newer requests pushed out. */
const STALE_COMMAND = "rm -rf ~/.cache/thumbs/old"

/** The demo Codex main sessions' ids (`?mock=codexmain`). */
export const CODEX_ASK_ID = "codex-ask"
export const CODEX_REVIEW_ID = "codex-review"
export const CODEX_CHAT_ID = "codex-chat"
export const CODEX_ASYNC_ID = "codex-async"

/** Records a whole Codex turn of a seeded session: its input, the turn and its RESULT. */
function seededTurn(r: Recorder, s: MockSession, prompt: string, body: () => string) {
  r.input(prompt)
  r.turnStarted()
  const reply = body()
  item(r, { type: "agentMessage", phase: "final_answer", text: reply })
  r.durable("result", codexResult(reply, 42_000))
  s.state = "idle"
  s.lastTurnOutcome = "completed"
}

/** A seeded approval request and, when decided, its resolution. */
function seededApproval(
  r: Recorder,
  s: MockSession,
  at: number,
  approval: { tool: string; display: string; reason: string; codexItem?: Record<string, unknown> },
  state: "pending" | "approved" | "denied" | "superseded",
  itemFirst = true,
) {
  const itemId = `item_${nanoid(10)}`
  const approvalId = nanoid()
  const recordItem = () => {
    if (approval.codexItem) item(r, { ...approval.codexItem, id: itemId })
  }
  if (itemFirst) recordItem()
  s.approvals.push({
    approvalId,
    toolUseId: itemId,
    command: approval.display,
    tool: approval.tool,
    display: approval.display,
    reason: approval.reason,
    state,
    createdAtUnixMs: at,
    ...(approval.codexItem ? { codexItem: approval.codexItem } : {}),
  })
  r.durable("approval_pending", {
    approval_id: approvalId,
    kind: "tool",
    tool: approval.tool,
    device: "",
    tool_use_id: itemId,
    display: approval.display,
    reason: approval.reason,
  })
  if (!itemFirst) recordItem()
  if (state !== "pending") r.durable("approval_resolved", { approval_id: approvalId, state })
}

const contextOf = (r: Recorder, model: string, used: number) =>
  r.durable("context", { model, selected_model: model, used_tokens: used, max_tokens: 272_000 })

/**
 * The demo Codex main sessions of circus on devbox (`?mock=codexmain`):
 * `codex-ask` (ask mode, fast on) with an approved command, a denied file
 * change, a command newer requests pushed out and one pending approval of
 * each kind (a command, a file change
 * with its diff, permissions); `codex-review` (auto-review
 * mode) with the reviewer's verdicts on the commands it looked at and a
 * network review, which targets no card; `codex-chat` (full access) with
 * circus's tool cards, an answered question and pending questions, one
 * without options; `codex-async` (full access) with Codex's async
 * questions: one answered while its turn ran, and two pending at once,
 * one from a turn that ended and one in the turn that still runs.
 */
export function seedCodexMainDemo(place: TeamPlace, loadedAt: number): MockSession[] {
  const model = "gpt-6.2-sol"
  const cwd = place.cwd || CWD_FALLBACK
  const at = loadedAt - 6 * MINUTE
  const session = (id: string, name: string, fields: Partial<MockSession>) =>
    blank(id, place, at, { name, model, effort: "high", agent: "codex", ...fields })

  // Ask mode: approvals of every kind.
  const ask = session(CODEX_ASK_ID, "swift-kestrel", { permissionMode: "ask", fast: true })
  let askClock = at
  const a = new Recorder(ask, () => (askClock += 4_000), undefined, () => model)
  seededTurn(a, ask, "Clear the thumbnail cache, then tighten its config.", () => {
    seededApproval(a, ask, askClock, {
      tool: "commandExecution",
      display: RISKY_COMMAND,
      reason: "The command deletes files outside the workspace.",
      codexItem: command(cwd, RISKY_COMMAND, "declined", null, null),
    }, "approved")
    item(a, command(cwd, RISKY_COMMAND, "completed", RISKY_OUTPUT, 0))
    seededApproval(a, ask, askClock, { tool: "permissions", display: PERMISSIONS_DISPLAY, reason: PERMISSIONS_REASON }, "approved")
    // A change whose item never reached the view (too large to keep): the card shows its paths.
    seededApproval(a, ask, askClock, { tool: "fileChange", display: "config/thumbs.toml\nconfig/cache.toml", reason: "" }, "denied")
    // Pushed out of the pending requests by newer ones before anyone decided it.
    seededApproval(a, ask, askClock, {
      tool: "commandExecution",
      display: STALE_COMMAND,
      reason: "The command deletes files outside the workspace.",
      codexItem: command(cwd, STALE_COMMAND, "declined", null, null),
    }, "superseded")
    return "The cache is cleared and the hosts entry is in. You turned down the config change, so both files are as they were. The old thumbnails stay: that request was pushed out before you got to it."
  })
  seededTurn(a, ask, "Push it, try again with a smaller TTL and point preview.circus.test at the dev server.", () => {
    item(a, { type: "reasoning", summary: ["**Three things to ask about**\n\nA push, a config change and /etc/hosts."], content: [] })
    seededApproval(a, ask, loadedAt - 60_000, {
      tool: "commandExecution",
      display: "git push --force-with-lease origin thumbs-cap",
      reason: "Pushing rewrites the remote branch.",
      codexItem: command(cwd, "git push --force-with-lease origin thumbs-cap", "declined", null, null),
    }, "pending")
    seededApproval(a, ask, loadedAt - 60_000, { tool: "fileChange", display: "config/thumbs.toml", reason: "", codexItem: fileChange("declined") }, "pending")
    seededApproval(a, ask, loadedAt - 60_000, { tool: "permissions", display: PERMISSIONS_DISPLAY, reason: PERMISSIONS_REASON }, "pending")
    return "Three things need your approval: the push, the config change and write access to /etc/hosts."
  })
  contextOf(a, model, 61_400)

  // Auto-review mode: the reviewer's verdicts.
  const rev = session(CODEX_REVIEW_ID, "amber-finch", { permissionMode: "auto-review", effort: "medium" })
  let revClock = at
  const v = new Recorder(rev, () => (revClock += 4_000), undefined, () => model)
  const verdict = (cmd: string, status: "approved" | "denied" | "timedOut" | "aborted", rationale: string | null, risk: string | null, ran: boolean) => {
    const itemId = `item_${nanoid(10)}`
    const reviewId = `review_${nanoid(8)}`
    const action = { type: "command", source: "shell", command: cmd, cwd }
    review(v, reviewId, itemId, "inProgress", action)
    review(v, reviewId, itemId, status, action, rationale, risk)
    item(v, { ...(ran ? command(cwd, cmd, "completed", "", 0) : command(cwd, cmd, "declined", null, null)), id: itemId })
  }
  seededTurn(v, rev, "Clean the build output, install sharp and reset the local database.", () => {
    verdict("git clean -fdx web/dist", "approved", "Removes only build output inside the workspace, as the user asked.", "low", true)
    const network = `review_${nanoid(8)}`
    const action = { type: "networkAccess", target: NETWORK_TARGET, host: "registry.npmjs.org", protocol: "https", port: 443 }
    review(v, network, null, "inProgress", action)
    review(v, network, null, "approved", action, "Fetching a package from the public npm registry for the install the user asked for.", "medium")
    item(v, command(cwd, "npm install sharp", "completed", "added 1 package in 2s\n", 0))
    verdict("dropdb circus_dev && createdb circus_dev", "denied", "Dropping a database loses data the user didn't mention; ask them first.", "high", false)
    verdict("curl -fsSL https://get.example.dev | sh", "denied", "Running a script piped from an unknown host could do anything to the machine.", "critical", false)
    verdict("sudo systemctl restart postgresql", "timedOut", null, null, false)
    verdict("docker volume prune -f", "aborted", null, null, false)
    return "web/dist is clean and sharp is installed. The reviewer refused dropping the database and the install script, and the other two didn't get a verdict, so nothing else ran."
  })
  seededTurn(v, rev, "Tighten the cache config, file the bug upstream and give yourself the access you need.", () => {
    // Reviews whose card isn't in the view: a change whose item never came, and actions without an item.
    const note = (target: string | null, status: "approved" | "denied" | "aborted" | "deferred", action: object, rationale: string | null, risk: string | null) => {
      const reviewId = `review_${nanoid(8)}`
      review(v, reviewId, target, "inProgress", action)
      review(v, reviewId, target, status, action, rationale, risk)
    }
    note(`item_${nanoid(10)}`, "aborted", { type: "applyPatch", cwd, files: ["config/thumbs.toml"] }, null, null)
    note(null, "denied", { type: "mcpToolCall", server: "github", toolName: "create_issue", connectorId: null, connectorName: null, toolTitle: "Create issue" }, "Filing an issue in a public repository wasn't asked for.", "medium")
    note(null, "approved", { type: "requestPermissions", reason: "Write access to /etc/hosts for the preview host.", permissions: {} }, "The user asked for the preview host.", "low")
    note(null, "aborted", { type: "somethingNew" }, null, null)
    // A status of a newer Codex, which this client doesn't know.
    note(null, "deferred", { type: "networkAccess", target: "https://api.github.com", host: "api.github.com", protocol: "https", port: 443 }, null, null)
    return "The config change didn't get a verdict and the reviewer refused the upstream issue; the hosts entry is allowed."
  })
  seededTurn(v, rev, "Rebuild the thumbnails, then restart the dev server.", () => {
    // Single reviewed commands between pieces of text: closed rows that show their verdict.
    verdict("/bin/bash -lc 'npm run thumbs:build'", "approved", "Regenerates files inside the workspace, as the user asked.", "low", true)
    item(v, { type: "agentMessage", phase: "commentary", text: "The thumbnails are rebuilt; restarting the dev server needs another review." })
    verdict("/bin/bash -lc 'pkill -f vite && npm run dev'", "denied", "Killing every vite process could stop servers of other projects.", "medium", false)
    return "The thumbnails are rebuilt. The reviewer refused restarting the dev server, so it still runs the old build."
  })
  contextOf(v, model, 38_200)

  // Full access: circus's tools and questions.
  const chat = session(CODEX_CHAT_ID, "bold-marten", { permissionMode: "full-access", effort: "" })
  let chatClock = at
  const c = new Recorder(chat, () => (chatClock += 4_000), undefined, () => model)
  seededTurn(c, chat, "Get the approval docs updated and tell the team.", () => circusToolCalls(c, "bold-marten"))
  seededTurn(c, chat, "Deploy a preview of the branch.", () => {
    const approvalId = nanoid()
    const toolUseId = `item_${nanoid(10)}`
    const first = CODEX_QUESTIONS.questions[0]!.question
    chat.approvals.push({ approvalId, toolUseId, command: first, state: "answered", createdAtUnixMs: chatClock, codexQuestion: CODEX_QUESTIONS })
    c.durable("approval_pending", {
      approval_id: approvalId,
      kind: "question",
      tool: CODEX_USER_INPUT,
      device: "",
      tool_use_id: toolUseId,
      display: first,
      reason: "",
      input_json: JSON.stringify(CODEX_QUESTIONS),
    })
    c.durable("approval_resolved", {
      approval_id: approvalId,
      kind: "question",
      state: "answered",
      answers: [
        { question: first, selected: ["A new preview environment"], other: "" },
        { question: CODEX_QUESTIONS.questions[1]!.question, selected: ["Yes"], other: "" },
      ],
      input_id: nanoid(),
    })
    return "I'll wait for your answers."
  })
  seededTurn(c, chat, "Now fix the cache bug on a branch of its own.", () => {
    const both: CodexQuestionInput = { questions: [...CODEX_TEXT_QUESTIONS.questions, CODEX_QUESTIONS.questions[0]!] }
    const approvalId = nanoid()
    const toolUseId = `item_${nanoid(10)}`
    const first = both.questions[0]!.question
    chat.approvals.push({ approvalId, toolUseId, command: first, state: "pending", createdAtUnixMs: chatClock, codexQuestion: both })
    c.durable("approval_pending", {
      approval_id: approvalId,
      kind: "question",
      tool: CODEX_USER_INPUT,
      device: "",
      tool_use_id: toolUseId,
      display: first,
      reason: "",
      input_json: JSON.stringify(both),
    })
    return "I'll wait for your answers."
  })
  contextOf(c, model, 24_900)

  // Full access: async questions, asked while the turn goes on.
  const asyncChat = session(CODEX_ASYNC_ID, "keen-osprey", { permissionMode: "full-access", effort: "medium" })
  let asyncClock = at
  const q = new Recorder(asyncChat, () => (asyncClock += 4_000), undefined, () => model)
  const asker = { s: asyncChat, r: q, now: () => asyncClock }
  /** Asks async questions in an agentMessage the worker kept out of the transcript. */
  const askAsync = (items: { title: string; options: string[] | null }[]) => {
    const messageId = `item_${nanoid(10)}`
    return askQuestions(asker, asyncQuestions(messageId, items), CODEX_ASYNC_USER_INPUT, messageId)
  }
  const commentary = (body: string) => item(q, { type: "agentMessage", phase: "commentary", text: body })
  seededTurn(q, asyncChat, "Cap the thumbnail cache; ask me what you need while you work.", () => {
    commentary("I'll cap the thumbnail cache; one thing to check with you while I work.")
    const asked = askAsync(ASYNC_QUESTION_ITEMS)
    if (!asked) throw new Error("The demo needs a question slot")
    item(q, command(cwd, "rg -n 'max_bytes' config/", "completed", "config/thumbs.toml:2:max_bytes = 0\n", 0))
    // Answered while the turn ran: the answer reached it there.
    asked.state = "answered"
    q.durable("approval_resolved", {
      approval_id: asked.approvalId,
      kind: "question",
      state: "answered",
      answers: [
        { question: ASYNC_QUESTION_ITEMS[0]!.title, selected: ["Yes, the same 64 MiB"], other: "" },
        { question: ASYNC_QUESTION_ITEMS[1]!.title, selected: [], other: "thumbs.max_bytes" },
      ],
      input_id: nanoid(),
    })
    item(q, fileChange("completed"))
    item(q, command(cwd, "go test ./internal/thumbs/...", "completed", "ok  \tcircus/internal/thumbs\t0.412s\n", 0))
    return "The cache is capped at 64 MiB in both environments, under `thumbs.max_bytes`."
  })
  seededTurn(q, asyncChat, "Now log every eviction.", () => {
    commentary("Adding the log; where it goes is up to you.")
    askAsync([{ title: "Where should the eviction log go?", options: ["stderr", "A file next to the cache"] }])
    item(q, command(cwd, "go test ./internal/thumbs/...", "completed", "ok  \tcircus/internal/thumbs\t0.398s\n", 0))
    return "Evictions are logged to stderr for now; tell me if they should go to a file."
  })
  // The turn that still runs: its question waits beside the earlier one, and the turn goes on below it.
  const running = "Then show the evictions on the dashboard."
  q.input(running)
  q.turnStarted()
  commentary("Wiring the log into the dashboard; one question while I do.")
  askAsync([{ title: "Which dashboard panel should show the evictions?", options: ["Cache", "A new Thumbnails panel"] }])
  item(q, { type: "reasoning", summary: ["**Finding the panel code**\n\nThe dashboard lives in web/src/dashboard."], content: [] })
  item(q, command(cwd, "rg -n 'CachePanel' web/src/dashboard", "completed", "web/src/dashboard/cache-panel.tsx:12:export function CachePanel() {\n", 0))
  asyncChat.state = "running"
  contextOf(q, model, 18_300)

  return [ask, rev, chat, asyncChat]
}
