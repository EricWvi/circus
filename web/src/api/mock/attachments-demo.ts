// The attachments demo (`?mock=attachments`): a session whose messages
// carry attachments and whose replies link them, with every state an
// attachment has: the user's files and folder, the model's report in three
// versions, and a file whose content was cleared.

import type { MessageAttachment } from "@/api/types"

import type { MockSeedAttachment } from "./library"
import { Recorder, result, userMessage } from "./sessions"
import { seedSessions, type MockState } from "./state"

export const ATTACHMENTS_DEMO_ID = "attachments-demo"

const MINUTE = 60_000

const report = (version: number) =>
  [
    "# Thumbnail benchmarks",
    "",
    `Revision ${version}.`,
    "",
    "| Library | p50 | p99 |",
    "| --- | --- | --- |",
    `| libvips | ${12 - version} ms | ${40 - version} ms |`,
    `| ImageMagick | ${34 + version} ms | ${130 - version * 4} ms |`,
    "",
  ].join("\n")

/** The demo session's attachments, by id. */
export const ATTACHMENTS_DEMO_SEEDS: MockSeedAttachment[] = [
  { itemId: "att_demo_dashboard", name: "dashboard.png", source: "user", daysAgo: 0.02, versions: [{ sizeBytes: 182_400 }] },
  {
    itemId: "att_demo_fixtures",
    name: "fixtures",
    kind: "folder",
    source: "user",
    daysAgo: 0.02,
    versions: [
      {
        files: [
          { path: "README.md", sizeBytes: 1_200 },
          { path: "images/landscape.jpg", sizeBytes: 2_400_000 },
          { path: "images/portrait.jpg", sizeBytes: 1_900_000 },
          { path: "expected/latency.csv", sizeBytes: 3_400 },
        ],
      },
    ],
  },
  {
    itemId: "att_demo_report",
    name: "report.md",
    source: "model",
    daysAgo: 0.015,
    versions: [{ text: report(1), hoursAfter: 0 }, { text: report(2), hoursAfter: 0.1 }, { text: report(3), hoursAfter: 0.2 }],
  },
  { itemId: "att_demo_trace", name: "old-trace.json", source: "user", daysAgo: 0.03, versions: [{ sizeBytes: 48_200 }], cleared: true },
]

const meta = (id: string): MessageAttachment => {
  const seed = ATTACHMENTS_DEMO_SEEDS.find((s) => s.itemId === id)!
  const last = seed.versions.at(-1)!
  const files = last.files
  return {
    attachmentId: id,
    name: seed.name,
    kind: seed.kind ?? "file",
    source: seed.source,
    version: seed.versions.length,
    sizeBytes: files ? files.reduce((n, f) => n + f.sizeBytes, 0) : (last.sizeBytes ?? last.text?.length ?? 0),
    fileCount: files ? files.length : 1,
  }
}

/** A turn: the input with its attachments, the worker handing it over, and a reply. */
function turn(r: Recorder, text: string, attachments: MessageAttachment[], reply: string) {
  const inputId = r.input(text, undefined, undefined, attachments)
  r.turnStarted()
  r.durable("user", userMessage(inputId, text, undefined, attachments))
  r.text(reply, undefined, false, inputId)
  r.durable("result", result(reply, inputId))
}

/** Adds the demo session; its attachments are seeded in the Library (`attachmentsDemo`). */
export function addAttachmentsDemo(state: MockState, now: number) {
  const [session] = seedSessions(state, now, [
    { id: ATTACHMENTS_DEMO_ID, projectId: "circus", title: "Benchmark the thumbnails", minutesAgo: 40, device: "devbox", ending: "idle" },
  ])
  if (!session) return
  state.sessions.push(session)
  let at = now - 40 * MINUTE
  const r = new Recorder(session, () => (at += 30_000), undefined, () => "claude-opus-5-5")
  turn(
    r,
    "Here is last month's trace. Find where the thumbnails spend their time.",
    [meta("att_demo_trace")],
    "Most of the time goes to decoding: the resize itself is under a tenth of it.",
  )
  turn(
    r,
    "Benchmark libvips against ImageMagick on these fixtures, and compare with the dashboard.",
    [meta("att_demo_dashboard"), meta("att_demo_fixtures")],
    [
      "Done. The report is [report.md](circus://attachment/att_demo_report?v=1).",
      "",
      "libvips is about three times faster at p50 on both fixtures.",
    ].join("\n"),
  )
  turn(
    r,
    "Add the p99 numbers and fix the table.",
    [],
    "Updated: [report.md](circus://attachment/att_demo_report?v=3). The second version, [report.md](circus://attachment/att_demo_report?v=2), had the old table.",
  )
  session.state = "idle"
  session.lastTurnOutcome = "completed"
  session.readSeq = session.events.at(-1)?.seq ?? 0
}
