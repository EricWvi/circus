import type { MockMemories, MockMemoryChange, MockMemoryCommit, MockOpenMemoryChangesets } from "@/api/mock/memory"

import { fakeCommitId } from "./ledger"

/**
 * Demo memory of the mock backend: `circus` has eight files with history
 * (thirty commits, so the history pages), a `MEMORY.md` longer than the
 * 200 lines sessions load, files with and without front matter (one
 * malformed, one in Chinese), raw HTML and images that must not run or
 * load, and a file removed since. `palace` has two files, imported from
 * a device, and `toolbox` none. Each commit has its author and summary as
 * the server writes them.
 */

const HOUR = 60 * 60_000
const DAY = 24 * HOUR

/** A session deleted since; the history names it but can't link to it. */
export const GONE_SESSION_ID = "0f3c9a1e-gone-4d2b-9d6e-5a7f1c2b8e40"
/** The deleted session's name, kept as its commits' author. */
export const GONE_SESSION_NAME = "brisk-birch"
/** The worker that opened changesets not from a session, the author of their merges. */
export const OPENER_WORKER = "cloud-runner"

const facts = [
  "`task web:check` runs typecheck, lint and the Vitest suite; run it before handing work back",
  "the control plane listens on 127.0.0.1:8443 in development (`task web:dev:server`)",
  "Web text goes through i18n in English and Chinese; Chinese puts spaces around Latin words",
  "never build Docker images locally; CI builds them",
  "the mock backend lives in `web/src/api/mock/`, its demo data in `web/src/mock/`",
  "Go tests that touch the database need `CIRCUS_TEST_PG`; the rest run without it",
  "the daemon keeps its state under `$XDG_STATE_HOME/circus`",
  "`proto/` is the contract: regenerate with `task gen` and commit `gen/` with it",
  "prefer one commit per task; the commit message explains why, not what",
  "the worker runs Claude Code through the Agent SDK, one process per lease",
]

/** The index: a short head, then dated notes, longer than the 200 lines sessions load. */
function memoryIndex(notes: number): string {
  const head = [
    "# Memory",
    "",
    "Sessions load this index; each line points to one memory file.",
    "",
    "- [User role](user_role.md) — Eric maintains circus: Go control plane, React Web UI",
    "- [Testing feedback](feedback_tests.md) — run the real checks, never loosen a deadline",
    "- [Release plan](project_release.md) — v0.3 ships the worker protocol; freeze on 12-15",
    "- [Dashboards](reference_dashboards.md) — where CI, logs and metrics live",
    "- [Debugging notes](debugging-notes.md) — what broke before and how it was found",
    "",
    "## Notes",
    "",
  ]
  const lines = Array.from({ length: notes }, (_, i) => {
    const day = new Date(Date.UTC(2026, 3, 1) + i * DAY).toISOString().slice(0, 10)
    return `- ${day}: ${facts[i % facts.length]}`
  })
  return [...head, ...lines, ""].join("\n")
}

const userRole = `---
name: User role
description: Eric maintains circus and reviews every change
type: user
---

Eric maintains **circus** alone and reviews every change before it lands.

- Backend: Go (control plane, daemon); frontend: React with Vite.
- Prefers short answers in Chinese, code and commit messages in English.
- Works across a MacBook (\`eric-mbp\`) and a Linux box (\`devbox\`).
`

const feedbackTests = (revision: number) => `---
name: Testing feedback
description: "Run the real checks; never loosen a deadline to make a test pass"
type: feedback
---

Run \`task web:check\` (or \`scripts/gate/web.sh\`) before saying a Web change is done.

1. Find the root cause of a failing test; don't raise limits or delete assertions.
2. Keep stress runs to three processes at most: others share the machine.
${revision > 0 ? "3. Wait while the load average is above 16 before starting tests.\n" : ""}
**Why:** a flaky test hid a real race in the session watcher for two weeks.

**How to apply:** when a test fails twice, read the code under test before touching the test.
`

const projectRelease = `---
name: 发布计划
description: v0.3 发布 worker 协议，12 月 15 日冻结
type: project
---

v0.3 的重点是 worker 协议和 Codex agent。

| 事项 | 负责 | 状态 |
| --- | --- | --- |
| Worker 协议评审 | Eric | 进行中 |
| Codex 登录 | Eric | 已完成 |
| 发布说明 | 待定 | 未开始 |

**原因：** 用户需要在 12 月中旬之前用上 agent。

\`\`\`sh
task build:webui && bin/circus version
\`\`\`
`

const referenceDashboards = `---
name: Dashboards
description: Where CI, logs and metrics live
type: reference
---

- CI: [GitHub Actions](https://github.com/EricWvi/circus/actions)
- Logs of the dev control plane: \`.tmp/dev-server.log\` in the worktree
- Metrics: <https://grafana.example.com/d/circus> (needs the VPN)
- Mail the on-call list: [oncall](mailto:oncall@example.com)
`

const debuggingNotes = `Debugging notes, without front matter.

## Session watcher stalls

The watcher stopped when a stream ended *exactly* at a page boundary. Found by
replaying the recorded events with \`-count=200\`.

## Worker "Not logged in"

A worker started from inside Claude Code inherited \`CLAUDE_CODE_ENTRYPOINT\`. The fix
removes the parent's variables before starting the CLI.
`

const brokenFrontMatter = `---
name: Broken front matter
this line is not YAML
type: feedback
---

The front matter above can't be read, so the list shows no name, description or type.
`

const untrustedHtml = `---
name: Untrusted HTML
description: Raw HTML, images and links that must stay inert
type: reference
---

<script>alert("memory")</script>

<img src="x" onerror="alert('memory')">

<a href="javascript:alert(1)">a script link</a>

![a tracking pixel](https://example.com/pixel.png)

A link to another memory file opens it here: [user role](user_role.md). Other relative links stay
text: [the notes](../notes.md), [a folder](docs/), [a script](javascript:alert(1)).
`

const oldNotes = `---
name: Old notes
type: project
---

Notes from before the worker protocol; replaced by the release plan.
`

const palaceIndex = `# Memory

- [Thumbnails](thumbnails.md) — libvips replaces ImageMagick for thumbnails
`

const palaceThumbnails = `---
name: Thumbnails
description: libvips replaces ImageMagick for thumbnails
type: project
---

Thumbnails are made with **libvips** since November; ImageMagick is gone from the image.
`

/** The demo memories, by project id, with times relative to `now`. */
export function seedMemories(now: number): MockMemories {
  const circus: MockMemoryCommit[] = []
  const sessions = ["fix-auth-refresh", "web-vite", "quic-spike", GONE_SESSION_ID, ""]
  // A session's merge is authored by the session's name; the deleted
  // session's keeps the name it had, a worker's changeset its opener's.
  const authorOf = (sessionId: string) =>
    sessionId === GONE_SESSION_ID ? { author: GONE_SESSION_NAME } : sessionId === "" ? { author: OPENER_WORKER } : {}
  const commit = (hoursAgo: number, sessionId: string, summary: string, changes: MockMemoryChange[]) => {
    circus.push({
      commit: fakeCommitId(`memory:circus:${circus.length}`),
      atUnixMs: now - hoursAgo * HOUR,
      sessionId,
      ...authorOf(sessionId),
      summary,
      changes,
    })
  }
  commit(30 * 24, "quic-spike", "Remember the user's role and early notes", [
    { path: "MEMORY.md", content: memoryIndex(4) },
    { path: "user_role.md", content: userRole },
    { path: "old_notes.md", content: oldNotes },
  ])
  commit(29 * 24, GONE_SESSION_ID, "Remember how to run the tests", [{ path: "feedback_tests.md", content: feedbackTests(0) }])
  commit(28 * 24, "", "Add debugging notes", [{ path: "debugging-notes.md", content: debuggingNotes }])
  // The index grows by some notes with each commit, past 200 lines.
  for (let i = 0; i < 24; i++) {
    const sessionId = sessions[i % sessions.length]!
    commit(27 * 24 - i * 24, sessionId, `Add notes to the index (${i + 1})`, [{ path: "MEMORY.md", content: memoryIndex(10 + i * 9) }])
  }
  commit(60, "web-vite", "Record the release plan; drop the old notes", [
    { path: "project_release.md", content: projectRelease },
    { path: "old_notes.md", deleted: true },
  ])
  commit(26, "quic-spike", "Add dashboards and two odd files", [
    { path: "reference_dashboards.md", content: referenceDashboards },
    { path: "broken-front-matter.md", content: brokenFrontMatter },
    { path: "untrusted-html.md", content: untrustedHtml },
  ])
  commit(3, "fix-auth-refresh", "Note the load average rule", [
    { path: "MEMORY.md", content: memoryIndex(230) },
    { path: "feedback_tests.md", content: feedbackTests(1) },
  ])

  const palace: MockMemoryCommit[] = [
    {
      commit: fakeCommitId("memory:palace:0"),
      atUnixMs: now - 6 * DAY,
      sessionId: "",
      author: "Eric",
      summary: "Import native memory from palace-builder:/home/eric/.claude/projects/-srv-palace/memory",
      changes: [
        { path: "MEMORY.md", content: palaceIndex },
        { path: "thumbnails.md", content: palaceThumbnails.replace("since November", "since the autumn") },
      ],
    },
    {
      commit: fakeCommitId("memory:palace:1"),
      atUnixMs: now - 5 * DAY,
      sessionId: "libvips",
      summary: "Date the switch to libvips",
      changes: [{ path: "thumbnails.md", content: palaceThumbnails }],
    },
  ]
  return new Map([
    ["circus", circus],
    ["palace", palace],
  ])
}

/**
 * The demo's open memory changesets: `circus` has four waiting for an
 * integrator (one from a session whose base is the head, with problems;
 * two behind the main line, one of them from the deleted session; one a
 * worker opened). The other projects have none.
 */
export function seedOpenMemoryChangesets(now: number, memories: MockMemories): MockOpenMemoryChangesets {
  const circus = memories.get("circus") ?? []
  const head = circus.at(-1)?.commit ?? ""
  const behind = circus.at(-3)?.commit ?? ""
  return new Map([
    [
      "circus",
      [
        {
          changesetId: "mcs-web-vite",
          sessionId: "web-vite",
          changeCount: 3,
          openedAtUnixMs: now - 2 * HOUR,
          collectedAtUnixMs: now - 20 * 60_000,
          problemCount: 0,
          baseCommit: behind,
        },
        {
          changesetId: "mcs-quic-spike",
          sessionId: "quic-spike",
          changeCount: 1,
          openedAtUnixMs: now - 50 * 60_000,
          collectedAtUnixMs: now - 5 * 60_000,
          problemCount: 2,
          baseCommit: head,
        },
        {
          changesetId: "mcs-gone",
          sessionId: GONE_SESSION_ID,
          changeCount: 12,
          openedAtUnixMs: now - 4 * DAY,
          collectedAtUnixMs: now - 4 * DAY + HOUR,
          problemCount: 0,
          baseCommit: behind,
        },
        {
          changesetId: "mcs-worker",
          sessionId: "",
          changeCount: 2,
          openedAtUnixMs: now - 26 * HOUR,
          collectedAtUnixMs: 0,
          problemCount: 1,
          baseCommit: behind,
        },
      ],
    ],
  ])
}

/** A note of `toolbox`'s long index (`edgeMemories`), about 180 characters. */
const longNote = (i: number) =>
  `- ${String(i + 1).padStart(3, "0")}: the installer of toolbox runs on the NAS, the router and both laptops; it must stay POSIX sh, print what it changes and never touch a file outside the user's home folder`

/**
 * The demo memories with `toolbox` holding only its index (`?mock=memoryedges`),
 * which isn't empty, so an import is refused. Its first version was one line
 * longer than sessions load, written by hand on the main line (no session,
 * no author, no summary); the current one has fewer than 200 lines but more
 * characters than sessions load.
 */
export function edgeMemories(now: number): MockMemories {
  const memories = seedMemories(now)
  memories.set("toolbox", [
    {
      commit: fakeCommitId("memory:toolbox:0"),
      atUnixMs: now - 10 * DAY,
      sessionId: "",
      author: "",
      summary: "",
      changes: [{ path: "MEMORY.md", content: `${Array.from({ length: 160 }, (_, i) => longNote(i).slice(2)).join("; ")}\n` }],
    },
    {
      commit: fakeCommitId("memory:toolbox:1"),
      atUnixMs: now - 2 * DAY,
      sessionId: "golangci-v2",
      summary: "Split the installer notes into lines",
      changes: [{ path: "MEMORY.md", content: `# Memory\n\n${Array.from({ length: 150 }, (_, i) => longNote(i)).join("\n")}\n` }],
    },
  ])
  return memories
}

/**
 * The demo's open changesets, with two in `toolbox` (`?mock=memoryedges`):
 * one from a session, opened but not collected yet, and one a worker opened.
 */
export function edgeOpenMemoryChangesets(now: number, memories: MockMemories): MockOpenMemoryChangesets {
  const changesets = seedOpenMemoryChangesets(now, memories)
  const head = memories.get("toolbox")?.at(-1)?.commit ?? ""
  changesets.set("toolbox", [
    {
      changesetId: "mcs-golangci",
      sessionId: "golangci-v2",
      changeCount: 1,
      openedAtUnixMs: now - 15 * 60_000,
      collectedAtUnixMs: 0,
      problemCount: 0,
      baseCommit: head,
    },
    {
      changesetId: "mcs-toolbox-worker",
      sessionId: "",
      changeCount: 4,
      openedAtUnixMs: now - 3 * HOUR,
      collectedAtUnixMs: 0,
      problemCount: 0,
      baseCommit: head,
    },
  ])
  return changesets
}

/** The memory options of `?mock=memoryedges`: the memories and their open changesets. */
export function memoryEdges(now: number): { memories: MockMemories; openMemoryChangesets: MockOpenMemoryChangesets } {
  const memories = edgeMemories(now)
  return { memories, openMemoryChangesets: edgeOpenMemoryChangesets(now, memories) }
}
