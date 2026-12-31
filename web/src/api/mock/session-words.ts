// More words in a message that make the mock's reply play a behavior (see
// sessions.ts for the first ones): every native tool card and its states,
// cards that name files of the mock's device (inside the working directory
// and out of it),
// a Markdown showcase, the thinking time, the SDK notices' variants, a
// session deleted while open, and the corners of questions and approvals.
// `sessionWord` looks at a message before the words of sessions.ts, so a
// word here may extend one there (`retry 500` before `retry`).

import { nanoid } from "nanoid"


// Types only: sessions.ts imports this module, and hands over its payload builders in the context.
import { makeRoomForApproval } from "./approval-limit"
import { ETC_FILE, HOME_FILE, homeOf } from "./session-files-demo"
import type { MockQuestionInput, MockSession, MockSessionTiming, Recorder, WordPayloads } from "./sessions"

type Step = () => number | void

/** What a word's steps need of the session runtime (see `startNext` in sessions.ts). */
export interface WordContext {
  s: MockSession
  text: string
  inputId: string
  r: Recorder
  now: () => number
  timing: MockSessionTiming
  /** The model the session's CLI runs now. */
  model: () => string
  /** The turn's start: TURN_STARTED and the user's message. */
  start: Step
  /** The turn's successful end with `text`. */
  finish: (text: string) => Step
  /** The turn ends with the CLI's synthetic error `text`. */
  failWith: (text: string, error: string, stopReason: string) => void
  /** Records the refused start of a response; its uuid. */
  refusedStart: () => string
  /** Streamed text. */
  stream: (text: string) => Step[]
  /** A recorded call of any tool, then its successful result. */
  call: (name: string, input: object, output: string, messageId?: string) => Step[]
  /** A recorded call whose result is MCP content blocks. */
  content: (name: string, input: object, content: object[]) => Step[]
  /** A streamed tool use, recorded before its content_block_stop. */
  streamToolUse: (toolId: string, input: string | object, name: string) => void
  /** Starts a response's stream (its message_start); the input the turn's first one names. */
  begin: (messageId: string) => string | undefined
  /** The call the turn waits for (a stop interrupts it); null when none. */
  setTool: (toolId: string | null) => void
  reportContext: (durable: boolean, grow: number) => void
  /** Deletes the session, as DeleteSession does: its open streams end as not found. */
  remove: () => void
  /** The payload builders of sessions.ts. */
  payloads: WordPayloads
}

const MINUTE = 60_000

const accepted = { permission_decision: { decision: "accept", reason_type: "classifier", source: "config" } }

/** A tool's result; `error`: a tool error with that text. */
const resultOf = (c: WordContext, toolId: string, output: string, error = false) =>
  c.payloads.toolResult(nanoid(), toolId, output, error, error ? `Error: ${output}` : { type: "text" }, accepted)

/**
 * The behavior a message asks for with one of this file's words, as the
 * steps of its turn; null when it names none.
 */
export function sessionWord(c: WordContext): Step[] | null {
  const text = c.text
  const has = (word: RegExp) => word.test(text)
  if (has(/\ball tools\b/i)) return allTools(c)
  if (has(/\bfile cards\b/i)) return fileCards(c)
  if (has(/\bfile paths\b/i)) return filePaths(c)
  if (has(/\btool running\b/i)) return toolRunning(c)
  const output = /\btool output(?: (long|done))?\b/i.exec(text)
  if (output) return toolOutput(c, (output[1]?.toLowerCase() ?? "running") as "running" | "long" | "done")
  if (has(/\btool cut off\b/i)) return toolCutOff(c)
  if (has(/\btool no result\b/i)) return toolNoResult(c)
  if (has(/\bmarkdown\b/i)) return [c.start, ...c.stream(markdownShowcase(c)), c.finish("Here is the Markdown showcase.")]
  if (has(/\bcode fences\b/i)) return [c.start, ...c.stream(codeFences), c.finish("Those are the code fences.")]
  if (has(/\bthink\b/i)) return thinkLong(c)
  if (has(/\bdelete me\b/i)) return deleteMe(c)
  if (has(/\bnot installed\b/i)) return notInstalled(c)
  const retry = /\bretry (429|500|other)\b/i.exec(text)
  if (retry) return retrying(c, retry[1]!.toLowerCase() as "429" | "500" | "other")
  const limit = /\b(ratelimit|ratewarn)\b/i.exec(text)
  const window = /\b(weekly|opus|sonnet|unnamed)\b/i.exec(text)?.[1]?.toLowerCase()
  const bare = has(/\b(notime|nopercent)\b/i)
  if (limit && (window || bare)) return rateLimited(c, limit[1]!.toLowerCase() === "ratelimit", window, bare)
  if (has(/\bautocompact\b/i)) return compacted(c, "auto", has(/\bpre\b/i) ? "pre" : "both")
  if (has(/\bcompact (pre|bare)\b/i)) return compacted(c, "manual", has(/\bcompact pre\b/i) ? "pre" : "none")
  const variant = /\b(once|nocategory|unnamed)\b/i.exec(text)?.[1]?.toLowerCase() as "once" | "nocategory" | "unnamed" | undefined
  if (variant && has(/\bfallback\b/i)) return fallback(c, variant)
  if (variant && variant !== "once" && has(/\bdeclined\b/i)) return declined(c, variant)
  if (has(/\bquestion one\b/i)) return asked(c, ONE_QUESTION)
  if (has(/\bquestion unsent\b/i)) return questionUnsent(c)
  if (has(/\bquestion unshowable\b/i)) return questionUnshowable(c)
  if (has(/\bapproval without reason\b/i)) return approvalWithoutReason(c)
  return null
}

// --- Tools ---------------------------------------------------------------

/** Every native tool's card, in its usual states; then the calls that show alone, each with its label. */
function allTools(c: WordContext): Step[] {
  const dir = c.s.cwd
  const r = c.r
  const denied = `toolu_${nanoid()}`
  const failed = `toolu_${nanoid()}`
  return [
    c.start,
    ...c.stream("I'll go through every tool once."),
    ...c.call("Glob", { pattern: "web/src/**/*.test.tsx", path: dir }, `${dir}/web/src/app.test.tsx\n${dir}/web/src/components/session/session-view.test.tsx\n${dir}/web/src/routes/login.test.tsx`),
    ...c.call("Grep", { pattern: "viewTruncated", path: `${dir}/web/src`, output_mode: "content", "-n": true }, `web/src/api/types.ts:683:  viewTruncated: boolean\nweb/src/components/session/session-view.tsx:761:                  {session.viewTruncated && (`),
    ...c.call("WebSearch", { query: "Claude Code thinking_duration_ms" }, 'Web search results for query: "Claude Code thinking_duration_ms"\n\n1. Agent SDK reference: streaming messages (https://docs.claude.com/en/docs/agent-sdk)\n2. Extended thinking (https://docs.claude.com/en/docs/build-with-claude/extended-thinking)'),
    ...c.call("WebFetch", { url: "https://example.com/changelog", prompt: "What changed in the last release?" }, "The last release adds keepalives for the prompt cache and fixes two reconnect bugs."),
    () => {
      r.durable("assistant", c.payloads.assistantMessage(`msg_${nanoid()}`, { type: "tool_use", id: failed, name: "WebFetch", input: { url: "https://intranet.example.invalid/wiki", prompt: "Summarize the page." } }))
      c.setTool(failed)
      return c.timing.stepMs * 2
    },
    () => {
      r.durable("user", resultOf(c, failed, "getaddrinfo ENOTFOUND intranet.example.invalid", true))
      c.setTool(null)
    },
    ...c.call("TodoWrite", {
      todos: [
        { content: "Read the session view", status: "completed", activeForm: "Reading the session view" },
        { content: "Try every tool", status: "in_progress", activeForm: "Trying every tool" },
        { content: "Write the summary", status: "pending", activeForm: "Writing the summary" },
      ],
    }, "Todos have been modified successfully. Ensure that you continue to use the todo list to track your progress."),
    ...c.call("Agent", { description: "Find the reconnect tests", prompt: "List the tests that cover the session stream's reconnect, with file and name.", subagent_type: "Explore" },
      "Three tests cover it: state/session-watch.test.ts (\"reconnects with after_seq\", \"backs off after a stream that broke soon\") and state/connection.test.ts (\"retries on the backoff schedule\")."),
    ...c.call("MultiEdit", {
      file_path: `${dir}/web/src/state/connection.ts`,
      edits: [
        { old_string: "FIRST_RETRY_MS = 1_000", new_string: "FIRST_RETRY_MS = 1_000 // 1 s" },
        { old_string: "MAX_RETRY_MS = 30_000", new_string: "MAX_RETRY_MS = 30_000 // 30 s" },
      ],
    }, `Applied 2 edits to ${dir}/web/src/state/connection.ts`),
    ...c.call("Skill", { skill: "code-review", args: "since main" }, "Launching skill: code-review"),
    ...c.call("ExitPlanMode", { plan: "1. Read the session view\n2. Try every tool\n3. Write the summary" }, "User has approved your plan. You can now start coding."),
    ...c.call("TaskStop", { task_id: "b7kq2xw9" }, 'Stopped background task b7kq2xw9 ("Start the Web UI dev server").'),
    // Denied by the permission mode, with no approval to ask for.
    () => {
      r.durable("assistant", c.payloads.assistantMessage(`msg_${nanoid()}`, { type: "tool_use", id: denied, name: "Bash", input: { command: "rm -rf ~/.cache", description: "Clear the cache" } }))
    },
    () => {
      r.durable("permission_denied", c.payloads.permissionDenied(denied, "Deleting files outside the project is blocked"))
      r.durable("user", c.payloads.toolResult(nanoid(), denied, "Permission to use Bash has been denied.", true, "Error: Permission to use Bash has been denied.", {
        permission_decision: { decision: "reject", reason_type: "classifier", source: "config" },
      }))
    },
    // Calls alone between texts: their group shows the call's own label.
    ...c.stream("One file at a time now."),
    ...c.call("Read", { file_path: `${dir}/web/src/state/connection.ts` }, "1\t// The browser's connection to the control plane, as the session view shows\n2\t// it: the backoff and state core, independent of what carries the stream."),
    ...c.stream("Then an edit."),
    ...c.call("Edit", { file_path: `${dir}/web/src/state/connection.ts`, old_string: "export const LOST_NOTICE_MS = 2_000", new_string: "export const LOST_NOTICE_MS = 3_000" }, `The file ${dir}/web/src/state/connection.ts has been updated successfully.`),
    ...c.stream("A new file."),
    ...c.call("Write", { file_path: `${dir}/docs/reconnect.md`, content: "# Reconnecting\n\nThe session view reconnects on a backoff of 1, 2, 4… seconds, at most 30.\n" }, `File created successfully at: ${dir}/docs/reconnect.md`),
    ...c.stream("A notebook."),
    ...c.call("NotebookEdit", { notebook_path: `${dir}/bench/latency.ipynb`, cell_id: "cell-3", new_source: "df.describe()" }, "Updated cell cell-3 with df.describe()"),
    ...c.stream("A search in one folder."),
    ...c.call("Grep", { pattern: "LOST_NOTICE_MS", path: `${dir}/web/src/state` }, "Found 2 files\nweb/src/state/connection.ts\nweb/src/state/use-session-watch.ts"),
    ...c.stream("A screenshot."),
    ...c.content("Read", { file_path: `${dir}/docs/screenshots/banner.png` }, [{ type: "image", source: { type: "base64", media_type: "image/png", data: c.payloads.samplePng() } }]),
    ...c.stream("That's every tool: one fetch failed and the cache clean-up was denied."),
    c.finish("Every tool ran once."),
  ]
}

/**
 * Read, Edit and Write cards whose files the mock's device has (see
 * `session-files-demo.ts`): three reads together (a file of the working
 * directory, one in the home directory, one under /etc), then an edit and
 * a write, each alone between texts.
 */
function fileCards(c: WordContext): Step[] {
  const dir = c.s.cwd
  const home = homeOf(dir)
  const numbered = (text: string) => text.split("\n").map((line, i) => `${i + 1}\t${line}`).join("\n")
  return [
    c.start,
    ...c.stream("I'll read the handler, your git config and the hosts file."),
    ...c.call("Read", { file_path: `${dir}/src/server/handler.go` }, numbered("package server\n\nimport (\n\t\"encoding/json\"\n\t\"net/http\"\n)")),
    ...c.call("Read", { file_path: `${home}/${HOME_FILE}` }, numbered("[user]\n\tname = Demo User\n\temail = demo@example.com")),
    ...c.call("Read", { file_path: ETC_FILE }, numbered("127.0.0.1\tlocalhost\n127.0.0.1\tpreview.circus.test")),
    ...c.stream("Then the README's layout section."),
    ...c.call("Edit", { file_path: `${dir}/README.md`, old_string: "- `logs/`: build logs (long)", new_string: "- `logs/`: build logs (cut in previews)" }, `The file ${dir}/README.md has been updated successfully.`),
    ...c.stream("And the design notes."),
    ...c.call("Write", { file_path: `${dir}/docs/design.md`, content: "# Design notes\n\nThumbnails are made with libvips.\n" }, `The file ${dir}/docs/design.md has been updated successfully.`),
    ...c.stream("Each card's file name opens the file in a tab."),
    c.finish("Read three files, edited one and wrote one."),
  ]
}

/**
 * Files' paths written in text: as inline code, which opens on a plain
 * click; in prose, in a command in inline code and in a fence, with a line
 * suffix, and in the output of Bash, Grep and Glob cards, which open on
 * ⌘/Ctrl+click; all of files the mock's device has.
 */
function filePaths(c: WordContext): Step[] {
  const dir = c.s.cwd
  return [
    c.start,
    ...c.stream(
      [
        "The handler is in src/server/handler.go, and its tests in `src/server/handler_test.go:12`. Find its uses with `rg -n Handler src/server/handler.go`.",
        "",
        "The layout is in README.md (see docs/design.md#L3 too), and the hosts file is /etc/hosts.",
        "",
        "```sh",
        "go test ./src/server/...",
        "cat src/lib/thumbnail.py",
        "```",
      ].join("\n"),
    ),
    ...c.call("Bash", { command: "ls src/lib src/server", description: "List the sources" }, "src/lib:\nhooks.ts\nthumbnail.py\n\nsrc/server:\nhandler.go\nhandler_test.go"),
    ...c.call("Grep", { pattern: "Handler", path: dir, output_mode: "content", "-n": true }, "src/server/handler.go:8:// Handler serves the thumbnails API.\nsrc/server/handler.go:14:func (h *Handler) ServeHTTP(w http.ResponseWriter, r *http.Request) {"),
    ...c.call("Glob", { pattern: "docs/**/*.md", path: dir }, `${dir}/docs/design.md\n${dir}/docs/architecture.md`),
    c.finish("Click a path written as code to open it; hold ⌘ (Ctrl) to open any other."),
  ]
}

/** A Bash call that runs until the user stops it (or ten minutes pass). */
function toolRunning(c: WordContext): Step[] {
  const toolId = `toolu_${nanoid()}`
  return [
    c.start,
    ...c.stream("I'll run the release build; it takes a while."),
    () => {
      c.streamToolUse(toolId, { command: "make release", description: "Build the release" }, "Bash")
      c.setTool(toolId)
      return 10 * MINUTE
    },
    () => {
      c.r.durable("user", resultOf(c, toolId, "release built: dist/circus-v0.2.0"))
      c.setTool(null)
    },
    c.finish("The release is built."),
  ]
}

/** What `npm run build` writes, line by line. */
const BUILD_LINES = [
  "> circus-web@0.2.0 build",
  "> tsc -b && vite build",
  "",
  "vite v7.1.4 building for production...",
  "transforming...",
  "\u2713 2481 modules transformed.",
  "rendering chunks...",
  "computing gzip size...",
  "dist/index.html                   0.52 kB \u2502 gzip:   0.33 kB",
  "dist/assets/index-Cq3xv9Zk.css   84.10 kB \u2502 gzip:  14.02 kB",
]

/** What `go test -v -count=1 ./...` writes: far more than the 8 KiB the worker publishes. */
const LONG_TEST_LINES = Array.from({ length: 240 }, (_, i) =>
  i % 2 === 0
    ? `=== RUN   TestSessionStream/reconnect_case_${String(i / 2 + 1).padStart(3, "0")}`
    : `--- PASS: TestSessionStream/reconnect_case_${String((i - 1) / 2 + 1).padStart(3, "0")} (0.0${i % 10}s)`,
)

/**
 * A foreground Bash call that writes as it runs, its output published live:
 * `running` writes a line at a time and keeps running; `long` writes more
 * than is published at once (only its end shows) and keeps running; `done`
 * writes, then its result takes the output's place while the turn goes on.
 */
function toolOutput(c: WordContext, variant: "running" | "long" | "done"): Step[] {
  const toolId = `toolu_${nanoid()}`
  const long = variant === "long"
  const lines = long ? LONG_TEST_LINES : BUILD_LINES
  const input = long
    ? { command: "go test -v -count=1 ./internal/controlplane/...", description: "Run the control plane's tests" }
    : { command: "npm run build", description: "Build the Web UI" }
  // As the worker publishes it: all written so far, paced like the other steps.
  const ticks = long ? 4 : lines.length
  const written = (tick: number) => lines.slice(0, Math.ceil((lines.length * tick) / ticks)).join("\n") + "\n"
  const write = (tick: number) => () => {
    c.r.ephemeral("tool_output", c.payloads.toolOutput(toolId, written(tick)))
  }
  const result = () => {
    c.r.durable("user", resultOf(c, toolId, lines.join("\n")))
    c.setTool(null)
  }
  return [
    c.start,
    ...c.stream(long ? "I'll run the control plane's tests." : "I'll build the Web UI."),
    () => {
      c.streamToolUse(toolId, input, "Bash")
      c.setTool(toolId)
    },
    ...Array.from({ length: ticks }, (_, i) => write(i + 1)),
    ...(variant === "done"
      ? [result, () => 10 * MINUTE, c.finish("The build is done.")]
      : [() => 10 * MINUTE, result, c.finish(long ? "Every test passes." : "The build is done.")]),
  ]
}

/** The worker is lost while a call runs: the turn ends interrupted, the call cut off. */
function toolCutOff(c: WordContext): Step[] {
  const toolId = `toolu_${nanoid()}`
  return [
    c.start,
    ...c.stream("Running the migration."),
    () => {
      c.streamToolUse(toolId, { command: "go run ./cmd/migrate --all", description: "Migrate every store" }, "Bash")
      c.setTool(toolId)
      return c.timing.stepMs * 2
    },
    () => {
      // As the control plane records a lease that ended while the turn ran.
      c.r.durable("turn_interrupted", { turn_no: String(c.s.turns), outcome: "interrupted" })
      c.s.state = "idle"
      c.s.lastTurnOutcome = "interrupted"
    },
  ]
}

/** The turn's result arrives while a call has none: the call ends without one. */
function toolNoResult(c: WordContext): Step[] {
  const toolId = `toolu_${nanoid()}`
  return [
    c.start,
    () => {
      c.streamToolUse(toolId, { command: "cat build.log", description: "Show the build log" }, "Bash")
    },
    // Its result was too large for the view, as the worker drops one.
    c.finish("The build log is long; the failure is near its end."),
  ]
}

// --- Text ----------------------------------------------------------------

const LONG_CODE = Array.from({ length: 60 }, (_, i) => `\tlog.Printf("step %d of 60", ${i + 1})`).join("\n")

/** Every kind of Markdown a reply can have. */
const markdownShowcase = (c: WordContext) => [
  "## Markdown showcase",
  "",
  "Some **bold**, *italic*, ~~struck~~ and `inline code`; an [external link](https://example.com/docs), a bare https://example.org, and [a footnote][^1].",
  "",
  "### Lists",
  "",
  "- one",
  "- two",
  "  1. nested",
  "  2. ordered",
  "- [x] a done task",
  "- [ ] an open one",
  "",
  "> A quote, with **emphasis**.",
  "",
  "### Table",
  "",
  "| Name | Value | Notes |",
  "| --- | ---: | --- |",
  "| alpha | 1 | first |",
  "| beta | 22 | second |",
  "| gamma | 333 | a much longer note that wraps |",
  "",
  "### Code",
  "",
  "```go",
  "func main() {",
  LONG_CODE,
  "}",
  "```",
  "",
  "### Diagram",
  "",
  "```mermaid",
  "graph LR",
  "  Web -->|WatchSession| ControlPlane",
  "  ControlPlane -->|lease| Worker",
  "  Worker --> CLI[Claude Code]",
  "```",
  "",
  "### Math",
  "",
  "Inline $$e^{i\\pi} + 1 = 0$$, and a block:",
  "",
  "$$",
  "\\sum_{k=1}^{n} 2^{k-1} = 2^n - 1",
  "$$",
  "",
  "A single dollar sign doesn't start a formula: $e^{i\\pi} + 1 = 0$ stays as written. Sessions aren't only about code, and text with $HOME and $PATH, or a price from $5 to $10, must not turn into math.",
  "",
  "### Images",
  "",
  `![a small image](data:image/png;base64,${c.payloads.samplePng()})`,
  "",
  "![missing](https://example.invalid/missing.png)",
  "",
  "### Raw HTML",
  "",
  "<kbd>Ctrl</kbd> + <kbd>C</kbd>, <sub>sub</sub> and <sup>sup</sup>.",
  "",
  "<details><summary>Details</summary>Hidden until opened.</details>",
  "",
  "### References",
  "",
  "Issues #1 and #99 (which doesn't exist), `#12` in code, a decision link [D4](circus://ledger/D4) and a Library chip [notes.md](circus://library/lib_notes).",
  "",
  "[^1]: The footnote's text.",
].join("\n")

/** Code fences in the languages replies use most, one unknown and one without a language. */
const codeFences = [
  "Fences in several languages, with `inline code` between them.",
  "",
  "```ts",
  "// Backs off from one second, doubling.",
  "export async function reconnect(attempt: number): Promise<void> {",
  "  const delay = Math.min(1000 * 2 ** attempt, 30_000)",
  "  await new Promise((resolve) => setTimeout(resolve, delay))",
  "}",
  "```",
  "",
  "```python",
  "@dataclass",
  "class Lease:",
  '    """A worker holds a session."""',
  "    worker: str",
  "    expires_at: float = 0.0",
  "",
  "    def expired(self, now: float) -> bool:",
  "        return now >= self.expires_at  # inclusive",
  "```",
  "",
  "```bash",
  "#!/usr/bin/env bash",
  'set -euo pipefail',
  'for f in "$@"; do git diff --stat -- "$f"; done',
  "```",
  "",
  "```json",
  '{ "name": "circus", "port": 8080, "debug": false, "tags": ["web", null] }',
  "```",
  "",
  "```diff",
  "--- a/lease.go",
  "+++ b/lease.go",
  "@@ -1,2 +1,2 @@",
  "-const ttl = 30 * time.Second",
  "+const ttl = 45 * time.Second",
  "```",
  "",
  "```rs",
  "fn main() {",
  '    let name = "circus";',
  '    println!("hello, {name}");',
  "}",
  "```",
  "",
  "```yaml",
  "server:",
  "  port: 8080 # the default",
  "  tls: true",
  "```",
  "",
  "```hcl",
  'resource "aws_s3_bucket" "logs" {}',
  "```",
  "",
  "```",
  "No language: plain text.",
  "```",
].join("\n")

/** Thinking that streams, then its block with the time Claude Code measured. */
function thinkLong(c: WordContext): Step[] {
  const r = c.r
  const messageId = `msg_${nanoid()}`
  const thinking = "The reconnect backoff doubles from one second. Two questions: does a stream that served a while reset it, and is the countdown shown before the first retry? The first: yes, after HEALTHY_STREAM_MS. The second: only once the loss has lasted two seconds."
  const chunks = thinking.match(/.{1,40}(\s|$)/g) ?? [thinking]
  const event = (e: object) => c.payloads.streamEvent(messageId, e)
  let startedBy: string | undefined
  return [
    c.start,
    () => {
      startedBy = c.begin(messageId)
      r.ephemeral("assistant", event({ type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "", signature: "" } }))
      return c.timing.chunkMs
    },
    ...chunks.map((chunk) => () => {
      r.ephemeral("assistant", event({ type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: chunk } }))
      return c.timing.chunkMs * 3
    }),
    () => {
      // Claude Code's measure of the block, on the message's envelope.
      r.durable("assistant", { ...c.payloads.assistantMessage(messageId, { type: "thinking", thinking, signature: "" }, false, startedBy), thinking_duration_ms: 12_400 })
      r.ephemeral("assistant", event({ type: "content_block_stop", index: 0 }))
      r.ephemeral("assistant", c.payloads.messageDelta(messageId, "end_turn"))
      r.ephemeral("assistant", event({ type: "message_stop" }))
    },
    ...c.stream("Yes: a stream that served a while resets the backoff, and the countdown shows after two seconds."),
    c.finish("The backoff resets."),
  ]
}

/** Says goodbye, then the session is deleted while the page shows it. */
function deleteMe(c: WordContext): Step[] {
  return [
    c.start,
    ...c.stream("This session will be deleted in a few seconds."),
    c.finish("Deleting this session."),
    () => 3_000,
    () => c.remove(),
  ]
}

/**
 * The worker has no Claude Code at its version: its lease ends with an
 * error naming that cause before the turn starts, and the message waits.
 */
function notInstalled(c: WordContext): Step[] {
  return [
    () => {
      c.r.durable("error", {
        message: "Claude Code is not installed on this worker. Install it from the worker's page in the Web UI.",
        scope: "start",
        code: "agent_not_installed",
      })
      c.s.state = "idle"
    },
  ]
}

// --- SDK notices ---------------------------------------------------------

/** API retries for a rate limit (429), a server error (500) or another reason. */
function retrying(c: WordContext, kind: "429" | "500" | "other"): Step[] {
  const [error, status] = kind === "429" ? ["rate_limit", 429] : kind === "500" ? ["server_error", 500] : ["unknown", null]
  return [
    c.start,
    ...[1, 2].map((attempt) => () => {
      c.r.ephemeral("sdk_notice", c.payloads.sdkSystem("api_retry", { attempt, max_retries: 10, retry_delay_ms: 1000, error_status: status, error }))
      return c.timing.retryMs ?? 1000
    }),
    ...c.stream("The API answered on the third try."),
    c.finish("The API answered on the third try."),
  ]
}

const WINDOWS: Record<string, string> = { weekly: "seven_day", opus: "seven_day_opus", sonnet: "seven_day_sonnet", unnamed: "overage" }

/**
 * A limit reached (`ratelimit`) or near (`ratewarn`) for another window
 * than the five-hour one; `bare`: without the reset time or the percentage.
 */
function rateLimited(c: WordContext, rejected: boolean, window: string | undefined, bare: boolean): Step[] {
  const type = WINDOWS[window ?? ""] ?? "five_hour"
  // A weekly window resets days from now: the notice shows the date.
  const resetsAt = bare ? 0 : Math.ceil((c.now() + (type === "five_hour" ? 134 * MINUTE : 3 * 24 * 60 * MINUTE)) / 1000)
  const info = {
    status: rejected ? "rejected" : "allowed_warning",
    ...(resetsAt ? { resetsAt } : {}),
    rateLimitType: type,
    ...(rejected || bare ? {} : { utilization: 0.92, surpassedThreshold: 0.9 }),
    isUsingOverage: false,
  }
  if (rejected) {
    return [
      c.start,
      () => {
        c.r.durable("sdk_notice", c.payloads.rateLimitEvent(info))
        c.failWith("You've hit your limit · resets later", "rate_limit", "stop_sequence")
      },
    ]
  }
  return [
    c.start,
    () => {
      c.r.durable("sdk_notice", c.payloads.rateLimitEvent(info))
    },
    ...c.stream("Done, though the limit is close."),
    c.finish("Done."),
  ]
}

/**
 * A compaction: one the CLI started itself as the context neared its
 * limit (`auto`), or one the user typed; `tokens` says what its notice
 * reports of the context's size.
 */
function compacted(c: WordContext, trigger: "auto" | "manual", tokens: "both" | "pre" | "none"): Step[] {
  const r = c.r
  const compact: Step[] = [
    () => {
      r.ephemeral("sdk_notice", c.payloads.sdkSystem("status", { status: "compacting" }))
      return c.timing.stepMs * 3
    },
    () => {
      r.ephemeral("sdk_notice", c.payloads.sdkSystem("status", { status: null, compact_result: "success" }))
      const pre = trigger === "auto" ? 968_400 : (c.s.contextTokens ?? 14_000)
      const post = Math.max(3_000, Math.round(pre * 0.06))
      const metadata = {
        trigger,
        ...(tokens !== "none" ? { pre_tokens: pre } : {}),
        ...(tokens === "both" ? { post_tokens: post, cumulative_dropped_tokens: pre - post } : {}),
        duration_ms: 31_200,
      }
      r.durable("sdk_notice", c.payloads.sdkSystem("compact_boundary", { compact_metadata: metadata }))
      r.durable("user", c.payloads.syntheticUser(c.payloads.compactSummary(), { isReplay: false }))
      c.s.contextTokens = post
      c.reportContext(true, 0)
    },
  ]
  if (trigger === "manual") return [...compact, c.start, c.finish("")]
  // The CLI compacts in the middle of the turn, before its next request.
  return [c.start, ...c.stream("Reading the whole history first."), ...compact, ...c.stream("Picking up after the compaction."), c.finish("Done.")]
}

/**
 * The model declined and the CLI switched: for this response only
 * (`once`), without a category, or without the models' names.
 */
function fallback(c: WordContext, variant: "once" | "nocategory" | "unnamed"): Step[] {
  const FALLBACK = "claude-opus-4-8"
  let refused = ""
  return [
    c.start,
    () => {
      refused = c.refusedStart()
    },
    () => {
      const original = variant === "unnamed" ? "" : c.model()
      if (variant !== "once") c.s.fallbackModel = FALLBACK
      c.r.durable("sdk_notice", c.payloads.sdkSystem("model_refusal_fallback", {
        trigger: "refusal",
        direction: "retry",
        scope: variant === "once" ? "response" : "session",
        original_model: original,
        fallback_model: variant === "unnamed" ? "" : FALLBACK,
        request_id: "req_mock_refusal",
        api_refusal_category: variant === "nocategory" ? "" : "cyber",
        api_refusal_explanation: "mock refusal",
        retracted_message_uuids: [refused],
        refused_user_message_uuid: c.inputId,
        content: "",
      }))
    },
    ...c.stream("Here is how to go about it."),
    c.finish("Here is how to go about it."),
  ]
}

/** The model declined and nothing took over: without a category, or without the model's name. */
function declined(c: WordContext, variant: "nocategory" | "unnamed"): Step[] {
  return [
    c.start,
    () => void c.refusedStart(),
    () => {
      c.r.durable("sdk_notice", c.payloads.sdkSystem("model_refusal_no_fallback", {
        original_model: variant === "unnamed" ? "" : c.model(),
        request_id: "req_mock_refusal",
        api_refusal_category: "",
        api_refusal_explanation: "",
        refused_user_message_uuid: c.inputId,
        content: "",
      }))
      c.failWith("API Error: the model's safeguards flagged this message.", "invalid_request", "refusal")
    },
  ]
}

// --- Questions and approvals ---------------------------------------------

const ONE_QUESTION: MockQuestionInput = {
  questions: [
    {
      question: "Which branch should the release be cut from?",
      header: "Branch",
      options: [
        { label: "main", description: "Everything merged so far." },
        { label: "release/v0.2", description: "Only the fixes picked for v0.2." },
      ],
      multiSelect: false,
    },
  ],
}

const QUESTIONS_SENT =
  "The questions were sent to the user, who answers them in the Web UI. End your turn now; their answers arrive as the next message."

/** Asks `input`'s questions, as the `question` word of sessions.ts does. */
function asked(c: WordContext, input: MockQuestionInput, display = input.questions[0]?.question ?? ""): Step[] {
  const r = c.r
  const toolId = `toolu_${nanoid()}`
  return [
    c.start,
    ...c.stream("One question first."),
    () => {
      r.durable("assistant", c.payloads.assistantMessage(`msg_${nanoid()}`, c.payloads.askToolUse(toolId, input)))
    },
    () => {
      if (!makeRoomForApproval(c.s, r, "question")) return
      const approvalId = nanoid()
      c.s.approvals.push({ approvalId, toolUseId: toolId, command: display, state: "pending", createdAtUnixMs: c.now(), question: input })
      r.durable("approval_pending", {
        approval_id: approvalId,
        kind: "question",
        tool: "AskUserQuestion",
        device: "",
        tool_use_id: toolId,
        display,
        reason: "",
        input_json: JSON.stringify(input),
      })
      r.durable("user", resultOf(c, toolId, QUESTIONS_SENT, true))
    },
    c.finish(""),
  ]
}

/**
 * The questions never reached the user: the worker couldn't ask them, told
 * Claude so, and the turn ended. (The worker's exact words for this case
 * were not checked; the card shows whatever Claude was told.)
 */
function questionUnsent(c: WordContext): Step[] {
  const toolId = `toolu_${nanoid()}`
  const told = "The questions could not be shown to the user. Ask them in your reply instead."
  return [
    c.start,
    ...c.stream("A question first."),
    () => {
      c.r.durable("assistant", c.payloads.assistantMessage(`msg_${nanoid()}`, c.payloads.askToolUse(toolId, ONE_QUESTION)))
    },
    () => {
      c.r.durable("user", resultOf(c, toolId, told, true))
    },
    ...c.stream("I couldn't ask you directly: which branch should the release be cut from, main or release/v0.2?"),
    c.finish("Asked in the reply."),
  ]
}

/** A question request whose questions can't be read: its card can only be dismissed. */
function questionUnshowable(c: WordContext): Step[] {
  return [
    c.start,
    () => {
      if (!makeRoomForApproval(c.s, c.r, "question")) return
      const approvalId = nanoid()
      const toolId = `toolu_${nanoid()}`
      c.s.approvals.push({ approvalId, toolUseId: toolId, command: "", state: "pending", createdAtUnixMs: c.now(), question: { questions: [] } })
      // Neither its tool use nor its input reached the view.
      c.r.durable("approval_pending", { approval_id: approvalId, kind: "question", tool: "AskUserQuestion", device: "", tool_use_id: toolId, display: "", reason: "" })
    },
    c.finish(""),
  ]
}

/** A canUseTool request without a decision reason. */
function approvalWithoutReason(c: WordContext): Step[] {
  const r = c.r
  const toolId = `toolu_${nanoid()}`
  const command = "docker compose down -v"
  return [
    c.start,
    () => {
      c.streamToolUse(toolId, { command, description: "Stop the stack and drop its volumes" }, "Bash")
    },
    () => {
      if (!makeRoomForApproval(c.s, r)) return
      const approvalId = nanoid()
      c.s.approvals.push({ approvalId, toolUseId: toolId, command, state: "pending", createdAtUnixMs: c.now(), reason: "" })
      r.durable("approval_pending", { approval_id: approvalId, tool: "Bash", kind: "tool", device: c.s.device, tool_use_id: toolId, display: command, reason: "" })
      r.durable("user", c.payloads.approvalResult(toolId))
    },
    ...c.stream("I need your approval to stop the stack."),
    c.finish("I need your approval to stop the stack."),
  ]
}
