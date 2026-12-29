// Codex main sessions in the mock: the turns a Codex worker records for
// one (`codexMainSteps`, played when a message reaches a Codex main
// session); the demo sessions of `?mock=codexmain` are in
// `codex-main-demo.ts`.
// As a Codex worker records them: no SDK messages, the user's message
// shown by its INPUT_ACCEPTED; app-server's items as KIND_CODEX_ITEM;
// approvals (ask mode) as the worker's RequestApproval for a request it
// declined at once; questions as a QUESTION approval in Codex's shape;
// auto-reviews (auto-review mode) as KIND_CODEX_REVIEW; the context from
// thread/tokenUsage/updated; and circus's own RESULT.

import { nanoid } from "nanoid"

import { CODEX_ASYNC_USER_INPUT, CODEX_USER_INPUT } from "@/lib/questions"

import { makeRoomForApproval } from "./approval-limit"
import { item } from "./codex-team"
import type { CodexQuestionInput, MockApproval, MockSession, Recorder } from "./sessions"

type Step = () => number | void

/** What a Codex main session's turn needs from the session runtime. */
export interface CodexMainTurn {
  s: MockSession
  r: Recorder
  input: { inputId: string; text: string; approval: boolean; answer?: boolean; tool?: string; codexItem?: Record<string, unknown> }
  now: () => number
  stepMs: number
  /** Reports the context (`grow` tokens more), live or recorded. */
  reportContext: (durable: boolean, grow: number) => void
  /** The turn's last step: its RESULT with `reply`, and the session idle. */
  finish: (reply: string) => Step
  /** The turn's last step when it failed: its RESULT with `errors`, and the session idle. */
  fail: (errors: string[]) => Step
  /** A new synchronous question replaces the pending synchronous ones; async ones stay. */
  supersedeQuestions: () => void
}

export const CWD_FALLBACK = "/home/eric/projects/circus"

export const RISKY_COMMAND = "rm -rf ~/.cache/circus/thumbs && git clean -fdx web/dist"
export const RISKY_OUTPUT = "Removing web/dist/\n"
const PATCH_DIFF = `@@ -1,6 +1,6 @@
 # Thumbnail cache
-max_bytes = 0
+max_bytes = 67108864
 eviction = "lru"
-ttl = "24h"
+ttl = "6h"
 `
export const PERMISSIONS_DISPLAY = "Network: enabled\nWrite access: /etc/hosts"
export const PERMISSIONS_REASON = "Pointing preview.circus.test at the dev server needs write access to /etc/hosts."
export const NETWORK_TARGET = "https://registry.npmjs.org/sharp"

/** The Codex questions a message with "question" asks; with "question text", one without options. */
export const CODEX_QUESTIONS: CodexQuestionInput = {
  questions: [
    {
      id: "deploy_target",
      header: "Target",
      question: "Where should I deploy the preview?",
      isOther: true,
      isSecret: false,
      options: [
        { label: "Staging", description: "The shared staging cluster; it replaces what runs there now." },
        { label: "A new preview environment", description: "One of its own, deleted after a week." },
      ],
    },
    {
      id: "seed_data",
      header: "Data",
      question: "Seed it with the demo data?",
      isOther: false,
      isSecret: false,
      options: [
        { label: "Yes", description: "Projects, sessions and a Library like the mock's." },
        { label: "No", description: "Start empty." },
      ],
    },
  ],
}

export const CODEX_TEXT_QUESTIONS: CodexQuestionInput = {
  questions: [
    {
      id: "branch",
      header: "Branch",
      question: "Which branch name should I use for the fix?",
      isOther: false,
      isSecret: false,
      options: null,
    },
  ],
}

/**
 * Codex's async questions (request_user_input_async) as the worker
 * registers them for the agentMessage `messageId` that carried them:
 * each title as the question, its suggestions as options (none for a
 * question that takes only text), Other always allowed, and ids naming
 * the message and the question's place.
 */
export function asyncQuestions(messageId: string, items: { title: string; options: string[] | null }[]): CodexQuestionInput {
  return {
    questions: items.map(({ title, options }, index) => ({
      id: JSON.stringify([CODEX_ASYNC_USER_INPUT, messageId, index]),
      header: `Question ${index + 1}`,
      question: title,
      isOther: true,
      isSecret: false,
      options: options?.map((label) => ({ label, description: "" })) ?? null,
    })),
  }
}

/** What a message with "async question" asks; with "async question text", only the second. */
export const ASYNC_QUESTION_ITEMS = [
  { title: "Should the preview environment get the same cache cap?", options: ["Yes, the same 64 MiB", "No cap in preview"] },
  { title: "What should the new setting be called?", options: null },
]

/** The command item of a Codex turn: `status` and its output as Codex reports them. */
export const command = (cwd: string, text: string, status: string, output: string | null, exitCode: number | null) => ({
  type: "commandExecution",
  command: text,
  cwd,
  status,
  aggregatedOutput: output,
  exitCode,
  durationMs: exitCode === null ? null : 420,
  commandActions: [],
})

export const fileChange = (status: string) => ({
  type: "fileChange",
  status,
  changes: [{ path: "config/thumbs.toml", kind: { type: "update", move_path: null }, diff: PATCH_DIFF }],
})

/** An approval auto-review's notification, as the worker forwards it. */
export function review(
  r: Recorder,
  reviewId: string,
  targetItemId: string | null,
  /** Codex's status; another one stands for a status of a newer Codex. */
  status: "inProgress" | "approved" | "denied" | "timedOut" | "aborted" | "deferred",
  action: object,
  rationale: string | null = null,
  riskLevel: string | null = null,
) {
  r.durable("codex_review", {
    method: status === "inProgress" ? "item/autoApprovalReview/started" : "item/autoApprovalReview/completed",
    params: {
      threadId: "thr_mock",
      turnId: "turn_mock",
      startedAtMs: Date.now(),
      ...(status === "inProgress" ? {} : { completedAtMs: Date.now(), decisionSource: "agent" }),
      reviewId,
      targetItemId,
      review: { status, riskLevel, userAuthorization: null, rationale },
      action,
    },
  })
}

/** The approval a Codex worker requests for a request it declined; recorded as the control plane does. */
function requestApproval(t: CodexMainTurn, approval: Omit<MockApproval, "approvalId" | "state" | "createdAtUnixMs">) {
  if (!makeRoomForApproval(t.s, t.r, "tool", approval.tool)) return
  const approvalId = nanoid()
  t.s.approvals.push({ ...approval, approvalId, state: "pending", createdAtUnixMs: t.now() })
  t.r.durable("approval_pending", {
    approval_id: approvalId,
    kind: "tool",
    tool: approval.tool,
    device: t.s.local ? "" : t.s.device,
    tool_use_id: approval.toolUseId,
    display: approval.display ?? approval.command,
    reason: approval.reason ?? "",
  })
}

/**
 * A question the worker answered at once ("the user answers later"), as a
 * QUESTION approval, which replaces the pending synchronous ones; for an
 * async question (`tool` request_user_input_async), the agentMessage
 * `toolUseId` the worker kept out of the transcript, which replaces
 * nothing. Returns the approval.
 */
export function askQuestions(
  t: Pick<CodexMainTurn, "s" | "r" | "now"> & Partial<Pick<CodexMainTurn, "supersedeQuestions">>,
  questions: CodexQuestionInput,
  tool = CODEX_USER_INPUT,
  toolUseId = `item_${nanoid(10)}`,
): MockApproval | undefined {
  if (tool === CODEX_USER_INPUT) t.supersedeQuestions?.()
  if (!makeRoomForApproval(t.s, t.r, "question")) return
  const approvalId = nanoid()
  const first = questions.questions[0]!.question
  const approval: MockApproval = {
    approvalId,
    toolUseId,
    command: first,
    state: "pending",
    createdAtUnixMs: t.now(),
    codexQuestion: questions,
    ...(tool === CODEX_USER_INPUT ? {} : { tool }),
  }
  t.s.approvals.push(approval)
  t.r.durable("approval_pending", {
    approval_id: approvalId,
    kind: "question",
    tool,
    device: "",
    tool_use_id: toolUseId,
    display: first,
    reason: "",
    input_json: JSON.stringify(questions),
  })
  return approval
}

const text = (r: Recorder, body: string, phase: "commentary" | "final_answer" = "final_answer") =>
  item(r, { type: "agentMessage", phase, text: body })

/** The worker's note about a turn its lost worker cut off (worker/src/runner/notes.ts). */
const PREVIOUS_TURN_INTERRUPTED =
  "The previous turn was interrupted before it finished: the process running this session stopped. " +
  "Its last actions may be incomplete; check their effects before relying on them, and do not resume them unless asked."

/** A note as a Codex worker publishes the ones it delivers with a turn's input: a synthetic user message with its kind. */
const noteEvent = (s: MockSession, kind: string, body: string) => ({
  type: "user",
  session_id: s.sessionId,
  uuid: nanoid(),
  parent_tool_use_id: null,
  message: { role: "user", content: [{ type: "text", text: body }] },
  isSynthetic: true,
  circus_note: kind,
})

/**
 * The steps of a Codex main session's turn for `input`. Words in the
 * message play Codex's corners (docs/mock/agent-sessions.md): `danger` a risky command,
 * which the session's permission mode decides (it runs, comes to the user
 * or to the reviewer); `approval command`, `approval files` and
 * `approval permissions` an approval of that kind whatever the mode; `review approved`, `review denied`, `review timeout`, `review
 * aborted` and `review network` an auto-review; `question` Codex's
 * questions, `question text` one without options; `async question`
 * Codex's async questions, asked while the turn goes on (`async question
 * text`: only the one without options); `circus tools` calls of circus's
 * own tools; `file cards` file changes that name files of the mock's
 * device (relative, absolute, a move); `worker lost` streams the start of a reply and loses its
 * worker, so the turn ends interrupted with the streamed text unsaved, and
 * the next turn tells Codex so first. Anything else reads the repository
 * and answers.
 */
export function codexMainSteps(t: CodexMainTurn): Step[] {
  const { s, r, input } = t
  const cwd = s.cwd || CWD_FALLBACK
  const words = input.text.toLowerCase()
  const start: Step = () => {
    r.turnStarted()
    // A new lease delivers its recovery note with the turn's input.
    if (s.previousTurnInterrupted) {
      delete s.previousTurnInterrupted
      r.durable("user", noteEvent(s, "previous_turn_interrupted", PREVIOUS_TURN_INTERRUPTED))
    }
  }
  const context: Step = () => t.reportContext(false, 900)
  const wait = (steps: number): Step => () => t.stepMs * steps

  if (input.answer) {
    const reply = "Thanks, I'll go with your answers."
    return [start, () => void text(r, reply), t.finish(reply)]
  }
  if (input.approval) {
    // The retry the approval let through: the same call, run once.
    const retried = input.codexItem ?? command(cwd, input.text, "inProgress", null, null)
    const done =
      retried.type === "commandExecution"
        ? { ...retried, status: "completed", aggregatedOutput: RISKY_OUTPUT, exitCode: 0, durationMs: 380 }
        : { ...retried, status: "completed" }
    const reply = "Done: it ran once with your approval."
    return [start, wait(2), () => void item(r, done), context, () => void text(r, reply), t.finish(reply)]
  }

  const mode = s.permissionMode || "full-access"
  const asked = /\bapproval (command|files|permissions)\b/.exec(words)?.[1]
  const reviewed = /\breview (approved|denied|timeout|aborted|network)\b/.exec(words)?.[1]
  const danger = /\bdanger\b/.test(words)

  if (asked || (danger && mode === "ask")) {
    const kind = asked ?? "command"
    const itemId = `item_${nanoid(10)}`
    const steps: Step[] = [
      start,
      () => void item(r, { type: "reasoning", summary: ["**Asking first**\n\nThis needs the user's approval in this mode."], content: [] }),
      () => void text(r, "This one needs your approval first.", "commentary"),
    ]
    if (kind === "command") {
      const declined = command(cwd, RISKY_COMMAND, "declined", null, null)
      // The declined item first, then the request: the card takes the item's place.
      steps.push(() => {
        item(r, { ...declined, id: itemId })
        requestApproval(t, {
          toolUseId: itemId,
          command: RISKY_COMMAND,
          tool: "commandExecution",
          display: RISKY_COMMAND,
          reason: "The command deletes files outside the workspace.",
          codexItem: declined,
        })
      })
    } else if (kind === "files") {
      const declined = fileChange("declined")
      // The request first, then the declined item: the card shows the item once it arrives.
      steps.push(
        () =>
          requestApproval(t, {
            toolUseId: itemId,
            command: "config/thumbs.toml",
            tool: "fileChange",
            display: "config/thumbs.toml",
            reason: "",
            codexItem: declined,
          }),
        () => void item(r, { ...declined, id: itemId }),
      )
    } else {
      steps.push(() =>
        requestApproval(t, {
          toolUseId: itemId,
          command: PERMISSIONS_DISPLAY,
          tool: "permissions",
          display: PERMISSIONS_DISPLAY,
          reason: PERMISSIONS_REASON,
        }),
      )
    }
    const reply = "I asked you before going on. Approve it and I'll retry it."
    steps.push(context, () => void text(r, reply), t.finish(reply))
    return steps
  }

  if (reviewed || (danger && mode === "auto-review")) {
    const outcome = reviewed ?? "approved"
    const reviewId = `review_${nanoid(8)}`
    const itemId = `item_${nanoid(10)}`
    if (outcome === "network") {
      const action = { type: "networkAccess", target: NETWORK_TARGET, host: "registry.npmjs.org", protocol: "https", port: 443 }
      const reply = "The reviewer let me fetch the package; sharp is installed."
      return [
        start,
        () => review(r, reviewId, null, "inProgress", action),
        wait(4),
        () =>
          review(r, reviewId, null, "approved", action, "Fetching a package from the public npm registry for the install the user asked for.", "low"),
        () => void item(r, { ...command(cwd, "npm install sharp", "completed", "added 1 package in 2s\n", 0), id: itemId }),
        context,
        () => void text(r, reply),
        t.finish(reply),
      ]
    }
    const action = { type: "command", source: "shell", command: RISKY_COMMAND, cwd }
    const verdicts = {
      approved: {
        status: "approved",
        rationale: "The user asked to clear the cache; the paths are the cache and a build folder.",
        risk: "medium",
        item: command(cwd, RISKY_COMMAND, "completed", RISKY_OUTPUT, 0),
        reply: "The reviewer approved it; the cache and web/dist are gone.",
      },
      denied: {
        status: "denied",
        rationale: "Deleting a folder in the home directory goes beyond what the user asked for.",
        risk: "high",
        item: command(cwd, RISKY_COMMAND, "declined", null, null),
        reply: "The reviewer refused it, so I left the files alone.",
      },
      timeout: {
        status: "timedOut",
        rationale: null,
        risk: null,
        item: command(cwd, RISKY_COMMAND, "declined", null, null),
        reply: "The review timed out, so the command didn't run.",
      },
      aborted: {
        status: "aborted",
        rationale: null,
        risk: null,
        item: command(cwd, RISKY_COMMAND, "declined", null, null),
        reply: "The review stopped before it decided, so the command didn't run.",
      },
    } as const
    const v = verdicts[outcome as keyof typeof verdicts]
    return [
      start,
      () => void text(r, "Clearing the cache needs a review in this mode.", "commentary"),
      () => review(r, reviewId, itemId, "inProgress", action),
      wait(4),
      () => review(r, reviewId, itemId, v.status, action, v.rationale, v.risk),
      () => void item(r, { ...v.item, id: itemId }),
      context,
      () => void text(r, v.reply),
      t.finish(v.reply),
    ]
  }

  if (/\basync question\b/.test(words)) {
    // The question's agentMessage: the worker registers it and records no item for it.
    const messageId = `item_${nanoid(10)}`
    const items = /\basync question text\b/.test(words) ? ASYNC_QUESTION_ITEMS.slice(1) : ASYNC_QUESTION_ITEMS
    let question: MockApproval | undefined
    return [
      start,
      () => void text(r, "I'll cap the thumbnail cache; one thing to check with you while I work.", "commentary"),
      () => {
        question = askQuestions(t, asyncQuestions(messageId, items), CODEX_ASYNC_USER_INPUT, messageId)
      },
      () => void item(r, { type: "reasoning", summary: ["**Capping the cache**\n\nThe limit lives in config/thumbs.toml."], content: [] }),
      () => void item(r, command(cwd, "rg -n 'max_bytes' config/", "completed", "config/thumbs.toml:2:max_bytes = 0\n", 0)),
      wait(6),
      () => void item(r, fileChange("completed")),
      wait(6),
      () => void item(r, command(cwd, "go test ./internal/thumbs/...", "completed", "ok  \tcircus/internal/thumbs\t0.412s\n", 0)),
      context,
      () => {
        // An answer that came while the turn ran reached it.
        const reply =
          question?.state === "answered"
            ? "The cache is capped at 64 MiB, and I followed your answer."
            : "The cache is capped at 64 MiB. Your answer to my question can still come; I'll take it from there."
        text(r, reply)
        t.finish(reply)()
      },
    ]
  }

  if (/\bquestion text\b/.test(words) || /\bquestion\b/.test(words)) {
    const questions = /\bquestion text\b/.test(words) ? CODEX_TEXT_QUESTIONS : CODEX_QUESTIONS
    const reply = "I'll wait for your answer."
    return [
      start,
      () => void text(r, "Before I start, a question.", "commentary"),
      () => void askQuestions(t, questions),
      () => void text(r, reply),
      t.finish(reply),
    ]
  }

  if (/\bworker lost\b/.test(words)) {
    const itemId = `item_${nanoid(10)}`
    const delta =
      (chunk: string): Step =>
      () =>
        r.ephemeral("codex_delta", { method: "item/agentMessage/delta", params: { itemId, delta: chunk } })
    return [
      start,
      delta("Reading the thumbnail cache's config first, "),
      delta("then I'll tighten its limits."),
      wait(2),
      () => {
        // As the control plane records a lease lost while the turn ran.
        r.durable("turn_interrupted", { turn_no: String(s.turns), outcome: "interrupted" })
        s.state = "idle"
        s.lastTurnOutcome = "interrupted"
        s.previousTurnInterrupted = true
      },
    ]
  }

  if (/\busage limit\b/.test(words)) {
    // An error Codex doesn't retry, whose error info names its cause.
    const message = "You've hit your usage limit. Try again in 2 hours."
    return [
      start,
      () => void item(r, { type: "reasoning", summary: ["**Looking around**\n\nThe thumbnail code first."], content: [] }),
      () => {
        r.durable("codex_error", {
          error: { message, codexErrorInfo: "usageLimitExceeded", additionalDetails: null },
          willRetry: false,
          threadId: "thr_mock_main",
          turnId: `turn_${nanoid(8)}`,
        })
      },
      t.fail([message]),
    ]
  }

  if (/\bretry error\b/.test(words)) {
    // An error Codex retries, then the reply.
    const reply = "The request went through on the second try."
    return [
      start,
      () => {
        r.durable("codex_error", {
          error: {
            message: "stream disconnected before completion: error sending request for url (https://chatgpt.com/backend-api/codex/responses)",
            codexErrorInfo: { responseStreamDisconnected: { httpStatusCode: null } },
            additionalDetails: null,
          },
          willRetry: true,
          threadId: "thr_mock_main",
          turnId: `turn_${nanoid(8)}`,
        })
      },
      wait(2),
      context,
      () => void text(r, reply),
      t.finish(reply),
    ]
  }

  if (/\bfile cards\b/.test(words)) {
    // Paths of the demo working directory (session-files-demo.ts): relative,
    // absolute, and a move to a file it has.
    const reply = "I tightened the handler and the README, and moved the notes into docs."
    const update = (path: string) => ({ path, kind: { type: "update", move_path: null }, diff: "@@ -1,2 +1,2 @@\n-// Handler serves the thumbnails API.\n+// Handler serves the thumbnail API.\n" })
    return [
      start,
      () => void item(r, { type: "fileChange", status: "completed", changes: [update("src/server/handler.go"), update(`${cwd}/README.md`)] }),
      () => void text(r, "Then the notes.", "commentary"),
      () =>
        void item(r, {
          type: "fileChange",
          status: "completed",
          changes: [{ path: `${cwd}/notes.txt`, kind: { type: "update", move_path: `${cwd}/docs/architecture.md` }, diff: "" }],
        }),
      context,
      () => void text(r, reply),
      t.finish(reply),
    ]
  }

  if (/\bcircus tools\b/.test(words)) {
    const reply = circusToolCalls(r, s.name ?? "")
    return [start, wait(2), context, () => void text(r, reply), t.finish(reply)]
  }

  if (danger) {
    // Full access: Codex never asks.
    const reply = "Done: the cache and web/dist are gone."
    return [
      start,
      () => void item(r, command(cwd, RISKY_COMMAND, "completed", RISKY_OUTPUT, 0)),
      context,
      () => void text(r, reply),
      t.finish(reply),
    ]
  }

  const reply = `I looked into it: ${input.text.trim().slice(0, 120)}\n\nThe code is in \`internal/thumbs\`; nothing there needs to change for this.`
  return [
    start,
    () => void item(r, { type: "reasoning", summary: ["**Looking around**\n\nThe thumbnail code first."], content: [] }),
    () => void item(r, command(cwd, "rg -n 'thumbs\\.' --type go -l", "completed", "internal/thumbs/cache.go\ninternal/worker/thumbs.go\n", 0)),
    context,
    () => void text(r, reply),
    t.finish(reply),
  ]
}

/** One call of circus's own tools from a Codex session, with its result (or its error). */
function circusCall(r: Recorder, tool: string, args: object, result: string | { error: string }) {
  item(r, {
    type: "mcpToolCall",
    server: "circus",
    tool,
    arguments: args,
    status: typeof result === "string" ? "completed" : "failed",
    ...(typeof result === "string" ? { result: { content: [{ type: "text", text: result }] } } : { error: { message: result.error } }),
    durationMs: 120,
  })
}

/** The calls of circus's tools a message with "circus tools" plays; returns the reply. */
export function circusToolCalls(r: Recorder, self: string): string {
  circusCall(
    r,
    "usage",
    {},
    "Codex · gpt-6.2-sol: ChatGPT Pro (provider-codex-chatgpt) would take a new agent; five-hour window at 22 %, weekly at 31 %.\nClaude Code · claude-opus-5-5: Claude Max (provider-claude-max); five-hour window at 41 %.",
  )
  circusCall(
    r,
    "agent_create",
    { name: "docs-pass", cwd: "docs-pass", prompt: "Update docs/wire/sessions.md for the Codex approval flow.", model: "claude-sonnet-5-5", effort: "medium" },
    "Agent docs-pass (ag-docs-pass) created in /home/eric/projects/circus/docs-pass.",
  )
  circusCall(r, "agent_send", { name: "docs-pass", message: "Also mention that a retry needs one more approval when the patch changed." }, "Sent; docs-pass takes it in its running turn.")
  circusCall(r, "agent_list", {}, "docs-pass: running (claude-sonnet-5-5, medium), started 1 minute ago.")
  circusCall(
    r,
    "team",
    {},
    `### ${self}\nThis session.\n\n### quiet-heron\nMake the end-to-end suite stable on CI. Idle.`,
  )
  circusCall(r, "session_send", { name: "quiet-heron", message: "The approval docs are being updated by docs-pass." }, "Accepted; at acceptance it would start a turn.")
  circusCall(r, "issue_create", { title: "Codex approvals: document the retry", labels: ["docs"] }, "Created #9 Codex approvals: document the retry.")
  circusCall(r, "attachment_read", { id: "att_missing" }, { error: "attachment_read: no such attachment" })
  return "docs-pass is updating the docs, quiet-heron knows, and #9 tracks it."
}
