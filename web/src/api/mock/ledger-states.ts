// The `ledgerstates` preset: sessions whose Ledger snapshot is in each
// state the session page shows (their snapshots are in `session-ledger.ts`,
// by the session's id): being prepared, applying a merge, a discard or a
// sync, a collection due with the device online and offline, every kind of
// file change, diffs too big to show whole, only revisions, merges that
// lose a race, and a failed snapshot for each error. Each session's first
// message says what it shows.
//
// The `ledgererrors` preset: only a session per snapshot error, for a person
// to open one by one.

import type { SeedSession } from "@/mock/data"

import { LEDGER_APPLYING_DEMOS, LEDGER_DEMO_PREFIX, LEDGER_ERROR_DEMOS } from "./session-ledger"
import { seedSessions, type MockState } from "./state"

/** A demo session of circus on devbox, by the rest of its id. */
const demo = (name: string, title: string, minutesAgo: number, fields: Partial<SeedSession> = {}): SeedSession => ({
  id: `${LEDGER_DEMO_PREFIX}${name}`,
  projectId: "circus",
  title: `Ledger demo: ${title}`,
  minutesAgo,
  device: "devbox",
  ending: "idle",
  ...fields,
})

export const ledgerStateSessions: SeedSession[] = [
  demo("preparing", "snapshot being prepared", 31),
  ...LEDGER_APPLYING_DEMOS.map((kind, i) => demo(`applying-${kind}`, `applying a ${kind}`, 32 + i)),
  demo("due", "collection due", 40),
  // toolbox on eric-win, which is offline: the merge waits for the device.
  demo("due-offline", "collection due, device offline", 41, { projectId: "toolbox", device: "eric-win" }),
  demo("files", "deleted, changed and moved files", 42),
  demo("big", "diffs too big to show whole", 43),
  demo("revise", "only revisions", 44),
  demo("race-changed", "merge refused, changeset changed", 45),
  demo("race-behind", "merge refused, main line moved", 46),
  demo("race-gone", "merge refused, changes discarded", 47),
  ...LEDGER_ERROR_DEMOS.map(([code], i) => demo(`error-${code.replaceAll("_", "-")}`, `snapshot failed, ${code}`, 60 + i)),
]

/** Adds the `ledgerstates` sessions; the mock gives them their snapshots when it starts. */
export function addLedgerStatesDemo(state: MockState, now: number = Date.now()) {
  state.sessions.push(...seedSessions(state, now, ledgerStateSessions))
}

/**
 * The `ledgererrors` preset's sessions: one per snapshot error and nothing
 * else, spread over the three projects so the sidebar lists every one (it
 * shows a project's ten latest). The error leads the title, so a title cut
 * short still tells them apart. Their ids are the `ledgerstates` ones, so
 * each gets the same failed snapshot.
 */
const ERROR_PROJECTS = [
  { projectId: "circus", device: "devbox" },
  { projectId: "palace", device: "eric-mbp" },
  { projectId: "toolbox", device: "devbox" },
] as const

export const ledgerErrorSessions: SeedSession[] = LEDGER_ERROR_DEMOS.map(([code], i) => ({
  ...demo(`error-${code.replaceAll("_", "-")}`, "", 1 + i),
  ...ERROR_PROJECTS[Math.floor((i * ERROR_PROJECTS.length) / LEDGER_ERROR_DEMOS.length)]!,
  title: `${code}: Ledger snapshot error`,
}))

/** Replaces every session with the `ledgererrors` ones. */
export function showLedgerErrorsOnly(state: MockState, now: number = Date.now()) {
  state.sessions = seedSessions(state, now, ledgerErrorSessions)
}
