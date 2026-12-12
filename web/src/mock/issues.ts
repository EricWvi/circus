import { TEAM_AGENT_IDS, TEAM_MAIN_ID, TEAM_MAIN_NAME, TEAM_PEER_ID, TEAM_PEER_NAME } from "@/api/mock/agent-team"
import type { MockIssue, MockIssues } from "@/api/mock/issues"
import type { IssueParticipant } from "@/api/types"

/**
 * The agent team's issues in `circus` (`?mock=team`): a review with two
 * children (one closed, whose body starts with its summary), a bug that
 * depends on another, an idea and a benchmark. Participants are the team's
 * agents; one issue has more comments than a page holds, one comment is
 * long, and bodies hold references (and look-alikes that are not). Owners
 * differ: the team's main session, the project's second main session
 * (handed one, took over two), a deleted session, and none (released);
 * their timelines hold each kind of owner change.
 */

const MINUTE = 60_000
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR

const BASE32 = "abcdefghijklmnopqrstuvwxyz234567"

/** A stable comment id: 8 base32 characters. */
function commentId(issue: number, index: number): string {
  let n = issue * 7919 + index * 104729 + 12345
  let out = ""
  for (let i = 0; i < 8; i++) {
    out += BASE32[n % 32]
    n = Math.floor(n / 32) + (i + 1) * 17
  }
  return out
}

const agent = (name: string, joinedAtUnixMs: number): IssueParticipant => ({
  agentSessionId: TEAM_AGENT_IDS[name] ?? name,
  agentSessionName: name,
  joinedAtUnixMs,
})

interface Author {
  authorSessionId: string
  authorSessionName: string
}

const MAIN: Author = { authorSessionId: TEAM_MAIN_ID, authorSessionName: TEAM_MAIN_NAME }
const PEER: Author = { authorSessionId: TEAM_PEER_ID, authorSessionName: TEAM_PEER_NAME }
/** A main session of circus that was deleted since: its issues keep its name, with no session to open. */
const DELETED: Author = { authorSessionId: "deleted-calm-finch", authorSessionName: "calm-finch" }
const byAgent = (name: string): Author => ({ authorSessionId: TEAM_AGENT_IDS[name] ?? name, authorSessionName: name })

/** The owner fields for a main session, or none. */
const ownedBy = (session: Author | null) => ({
  ownerSessionId: session?.authorSessionId ?? "",
  ownerSessionName: session?.authorSessionName ?? "",
})

const reviewBody = `Review the worker protocol before v0.3, in separate parts:

- #2: fence every write from a worker that lost its lease
- #3: the docs still describe the old session states

The lease rules are in D3 and the rendering rules in D10. Each part gets its own agent; findings go into the child issues, decisions into the Ledger.

Not references: \`#4\` in code, https://github.com/EricWvi/circus/issues/5#issuecomment-12, &amp;#6; and C#7.

\`\`\`text
grep -rn "#2" docs/
\`\`\`
`

const leaseBody = `A worker whose lease ended can still finish a write it started, because the epoch is checked before the store call and not inside it.

### Steps

1. Start a turn on a worker.
2. Drop its link for longer than the lease.
3. Let a second worker take the session and write.

The first worker's late write lands after the second one's. Blocked by #4: the end-to-end suite has to be stable before the fencing test can run there.`

const leaseReview = `I went through \`internal/controlplane/lease.go\` against \`docs/wire/leases.md\`. **Three places** let a worker that lost its lease still change the session:

| Where | What slips through | Fix |
| --- | --- | --- |
| \`lease.go:88\` | the epoch is compared, then the store call runs without it | pass the epoch into the store and compare inside the transaction |
| \`lease.go:132\` | \`epoch++\` happens after the new lease is visible | bump the epoch in the same write that hands the lease over |
| \`events.go:214\` | appended events carry no epoch at all | add \`lease_epoch\` to the append and refuse stale ones |

The first one is the bug in this issue. A sketch of the check:

\`\`\`go
func (s *Store) AppendEvents(ctx context.Context, sessionID string, epoch uint64, events []Event) error {
	return s.tx(ctx, func(tx *sql.Tx) error {
		var current uint64
		if err := tx.QueryRowContext(ctx, "SELECT lease_epoch FROM sessions WHERE id = ?", sessionID).Scan(&current); err != nil {
			return err
		}
		if current != epoch {
			return ErrFenced
		}
		return appendEvents(ctx, tx, sessionID, events)
	})
}
\`\`\`

Things I checked that are fine:

- Approvals already carry the epoch and are refused when it moved.
- The keepalive path only reads.
- \`interrupt\` goes through the same check as a new input.

Open questions for the main session:

1. Should a fenced worker get a distinct error on the link, so it stops at once, or is the lease expiry it already sees enough?
2. The fix changes the store interface; \`worker/\` has its own fake store in tests that needs the same parameter. I'd do both in one change.

I have not written the fencing test yet: it needs two workers in the end-to-end suite, which is what #4 is about.`

const docsBody = `## 总结

文档已更新为当前的会话状态（\`idle\`、\`running\`、\`queued\`、\`read_only\`），共 4 页，每页一个提交，在 \`agent/docs-sweep\` 分支上。\`docs/wire/\` 本来就是最新的。

## Original request

Find the docs that still describe the old session states (\`stopped\`, \`paused\`) and update them to the current ones. Keep the wording style of each page.`

const flakyBody = `The end-to-end suite fails about one run in five. Find which specs fail at least once in ten runs and the first error of each.

Needed by #2.`

const quicBody = `Could the worker link run over QUIC with the current framing? See the spike's report in the comments; not before v0.3.`

const retryBody = `A device job that was running when the worker link dropped is never retried. Retry it once the link is back, unless its session moved on.`

const worktreesBody = `Shut-down agents leave their worktrees under \`.circus/worktrees\`. Offer to remove the ones whose branch is merged.`

const benchBody = `Benchmark the thumbnailer before and after the libvips change on the sample set: median and p95 per size.`

/** The team's issues, by project id. */
export function teamIssues(loadedAt: number): MockIssues {
  const start = loadedAt - 50 * MINUTE
  const at = (minutes: number) => start + minutes * MINUTE
  const comment = (issue: number, index: number, author: Author, minutes: number, body: string) => ({
    id: commentId(issue, index),
    kind: "comment" as const,
    ...author,
    body,
    createdAtUnixMs: at(minutes),
  })
  /** An owner change by `acting`, from `from` to `to` (null: none). */
  const ownerChange = (issue: number, index: number, acting: Author, minutes: number, from: Author | null, to: Author | null) => ({
    id: commentId(issue, index),
    kind: "owner_change" as const,
    ...acting,
    body: "",
    ownerChange: {
      previousOwnerSessionId: from?.authorSessionId ?? "",
      previousOwnerSessionName: from?.authorSessionName ?? "",
      newOwnerSessionId: to?.authorSessionId ?? "",
      newOwnerSessionName: to?.authorSessionName ?? "",
    },
    createdAtUnixMs: at(minutes),
  })

  const flakyRuns = Array.from({ length: 60 }, (_, i) =>
    comment(
      4,
      i,
      byAgent("e2e-flaky"),
      -3 * 24 * 60 + i * 30,
      i % 7 === 3
        ? `Run ${i + 1}: \`session-view.spec.ts\` failed: \`Timeout 5000ms exceeded waiting for getByRole('log')\`.`
        : `Run ${i + 1}: all specs passed.`,
    ),
  )

  const issues: MockIssue[] = [
    {
      number: 1,
      title: "Review the worker protocol before v0.3",
      body: reviewBody,
      type: "task",
      priority: "p1",
      parentNumber: 0,
      dependsOn: [],
      ...MAIN,
      ...ownedBy(MAIN),
      createdAtUnixMs: at(1),
      updatedAtUnixMs: at(44),
      closedAtUnixMs: 0,
      participants: [agent("opus-12-review", at(2)), agent("docs-sweep", at(2))],
      comments: [
        comment(1, 0, MAIN, 2, "Split into #2 and #3. **opus-12-review** takes the leases, **docs-sweep** the docs."),
        comment(1, 1, byAgent("docs-sweep"), 20, "The docs part is done, see #3."),
        comment(1, 2, MAIN, 44, "#3 is closed. #2 waits for #4 before its test can run end to end."),
      ],
    },
    {
      number: 2,
      title: "A worker that lost its lease can still write events",
      body: leaseBody,
      type: "bug",
      priority: "p0",
      parentNumber: 1,
      dependsOn: [4],
      ...MAIN,
      ...ownedBy(MAIN),
      createdAtUnixMs: at(2),
      updatedAtUnixMs: at(41),
      closedAtUnixMs: 0,
      participants: [agent("opus-12-review", at(2))],
      comments: [
        comment(2, 0, byAgent("opus-12-review"), 12, "The first turn stopped on an overloaded API; picking it up again at the epoch check."),
        comment(2, 1, byAgent("opus-12-review"), 38, leaseReview),
        comment(2, 2, MAIN, 41, "One change for both stores is fine. A distinct error on the link: yes, `FENCED`, so the worker stops at once."),
      ],
    },
    {
      number: 3,
      title: "Docs describe the current session states",
      body: docsBody,
      type: "task",
      priority: "p2",
      parentNumber: 1,
      dependsOn: [],
      ...MAIN,
      ...ownedBy(MAIN),
      createdAtUnixMs: at(2),
      updatedAtUnixMs: at(43),
      closedAtUnixMs: at(43),
      participants: [agent("docs-sweep", at(2))],
      comments: [
        comment(3, 0, byAgent("docs-sweep"), 14, "Updated 4 pages; nothing committed yet. `docs/wire/` was already current."),
        comment(3, 1, byAgent("docs-sweep"), 19, "Committed: four commits on `agent/docs-sweep`, one per page."),
        comment(3, 2, MAIN, 43, "Reviewed and merged. Closing with the summary on top."),
      ],
    },
    {
      number: 4,
      title: "Flaky end-to-end specs",
      body: flakyBody,
      type: "bug",
      priority: "p1",
      parentNumber: 0,
      dependsOn: [],
      ...MAIN,
      ...ownedBy(PEER),
      createdAtUnixMs: start - 3 * DAY,
      updatedAtUnixMs: at(38),
      closedAtUnixMs: 0,
      participants: [agent("e2e-flaky", start - 3 * DAY)],
      // More than a page: the handover is on the second.
      comments: [...flakyRuns, ownerChange(4, 60, MAIN, 38, MAIN, PEER)],
    },
    {
      number: 5,
      title: "QUIC transport for the worker link",
      body: quicBody,
      type: "idea",
      priority: "p3",
      parentNumber: 0,
      dependsOn: [],
      ...MAIN,
      ...ownedBy(null),
      createdAtUnixMs: start - 2 * DAY,
      updatedAtUnixMs: at(-2 * 24 * 60 + 130),
      closedAtUnixMs: 0,
      participants: [agent("spike-quic", start - 2 * DAY)],
      comments: [
        comment(5, 0, byAgent("spike-quic"), -2 * 24 * 60 + 110, "It works with two changes: **one stream per session** (or a mux on top), and keepalives as QUIC `PING` frames. Not worth it before v0.3."),
        comment(5, 1, MAIN, -2 * 24 * 60 + 125, "Not before v0.3. Leaving it for whoever picks up the transport later."),
        ownerChange(5, 2, MAIN, -2 * 24 * 60 + 130, MAIN, null),
      ],
    },
    {
      number: 6,
      title: "Benchmark the thumbnailer with libvips",
      body: benchBody,
      type: "task",
      priority: "p2",
      parentNumber: 0,
      dependsOn: [],
      ...MAIN,
      ...ownedBy(PEER),
      createdAtUnixMs: at(3),
      updatedAtUnixMs: at(26),
      closedAtUnixMs: 0,
      participants: [agent("bench-libvips", at(3))],
      comments: [
        ownerChange(6, 0, MAIN, 10, MAIN, null),
        ownerChange(6, 1, PEER, 25, null, PEER),
        comment(6, 2, PEER, 26, "Taking this one: the sample set lives next to the end-to-end fixtures I'm working on."),
      ],
    },
    {
      number: 7,
      title: "Retry device jobs after a lost link",
      body: retryBody,
      type: "bug",
      priority: "p2",
      parentNumber: 0,
      dependsOn: [],
      ...DELETED,
      ...ownedBy(PEER),
      createdAtUnixMs: start - 5 * DAY,
      updatedAtUnixMs: at(23),
      closedAtUnixMs: 0,
      participants: [],
      comments: [
        comment(7, 0, DELETED, -5 * 24 * 60 + 20, "A job that was running when the link dropped is never retried; the session waits for its result until the turn times out."),
        ownerChange(7, 1, PEER, 22, DELETED, PEER),
        comment(7, 2, PEER, 23, "calm-finch is gone; I took this over since the end-to-end suite hits it."),
      ],
    },
    {
      number: 8,
      title: "Clean up stale agent worktrees",
      body: worktreesBody,
      type: "idea",
      priority: "p3",
      parentNumber: 0,
      dependsOn: [],
      ...DELETED,
      ...ownedBy(DELETED),
      createdAtUnixMs: start - 4 * DAY,
      updatedAtUnixMs: start - 4 * DAY,
      closedAtUnixMs: 0,
      participants: [],
      comments: [],
    },
  ]
  return new Map([["circus", issues]])
}

/** Topics `palace`'s many issues are named after (`manyIssues`). */
const PALACE_TOPICS = [
  "Thumbnail cache misses after a deploy",
  "Resize uploads in a worker pool",
  "Show EXIF dates in the gallery",
  "Retry failed object storage writes",
  "Paginate the album API",
  "Strip GPS data on upload",
  "Speed up the duplicate finder",
  "Document the backup restore",
]

/**
 * `palace`'s issues (`?mock=manyissues`): 70 (56 open), more than a page of the list
 * holds, all by a session deleted since. The three most recent show what
 * the team's issues never do: one without a body, one whose body refers
 * to an issue that doesn't exist (and to one that does), and one whose
 * type and priority are unspecified (as a newer server's values read).
 */
export function manyIssues(now: number): MockIssues {
  const issues: MockIssue[] = Array.from({ length: 70 }, (_, i) => {
    const number = i + 1
    const updated = now - (number + 3) * HOUR
    return {
      number,
      title: `${PALACE_TOPICS[i % PALACE_TOPICS.length]} (${number})`,
      body: `Part ${number} of the palace backlog.`,
      type: (["task", "bug", "idea"] as const)[i % 3]!,
      priority: (["p0", "p1", "p2", "p3"] as const)[i % 4]!,
      parentNumber: 0,
      dependsOn: [],
      ...DELETED,
      ...ownedBy(null),
      createdAtUnixMs: updated - DAY,
      updatedAtUnixMs: updated,
      // Every fifth one is closed.
      closedAtUnixMs: number % 5 === 0 ? updated : 0,
      participants: [],
      comments: [],
    }
  })
  const top = (number: number, fields: Partial<MockIssue>) => {
    const issue = issues[number - 1]!
    Object.assign(issue, { updatedAtUnixMs: now - (4 - number) * 10 * MINUTE, closedAtUnixMs: 0, ...fields })
  }
  top(1, { title: "Decide where originals live", body: "" })
  top(2, { title: "Follow up on the storage review", body: "Picks up where #1 left off. The old tracker's #99 was never moved here." })
  top(3, { title: "Imported from the old tracker", type: "unspecified", priority: "unspecified" })
  return new Map([["palace", issues]])
}
