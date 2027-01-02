// A project's draft the new session page finds as it opens (the `draft`
// preset): circus's, at its devbox location (not the one the page would
// choose by itself), with a terminal. See docs/mock/sessions.md.

import { MAX_TERMINALS_PER_SESSION } from "@/api/terminals"

import type { MockState } from "./state"
import type { MockTerminalSeed } from "./terminals"

/** The draft's session id. */
export const DRAFT_DEMO_ID = "circus-draft"

/** toolbox's draft, at its offline device's location. */
export const OFFLINE_DRAFT_DEMO_ID = "toolbox-draft"

/** Adds circus's draft at devbox:/home/eric/src/circus, as CreateDraftSession would have. */
export function addDraftDemo(state: MockState, now: number) {
  addDraft(state, now, { sessionId: DRAFT_DEMO_ID, projectId: "circus", device: "devbox", cwd: "/home/eric/src/circus" })
}

/** Adds toolbox's draft at eric-win (offline): whether its terminal runs a program can't be checked. */
export function addOfflineDraftDemo(state: MockState, now: number) {
  addDraft(state, now, { sessionId: OFFLINE_DRAFT_DEMO_ID, projectId: "toolbox", device: "eric-win", cwd: "C:\\Users\\eric\\src\\toolbox" })
}

function addDraft(state: MockState, now: number, at: { sessionId: string; projectId: string; device: string; cwd: string }) {
  if (state.sessions.some((s) => s.sessionId === at.sessionId)) return
  state.sessions.push({
    ...at,
    draft: true,
    orchestrator: false,
    issues: false,
    name: "quiet-heron",
    title: "",
    createdAtUnixMs: now - 20 * 60_000,
    lastActivityAtUnixMs: now - 20 * 60_000,
    state: "idle",
    lastTurnOutcome: "unspecified",
    events: [],
    approvals: [],
    queue: [],
    turns: 0,
  })
}

/** The draft's terminal. */
export const draftTerminal = (): MockTerminalSeed[] => [{ sessionId: DRAFT_DEMO_ID, commands: ["git status", "echo The draft's terminal."] }]

/** As many terminals as a session may have, in circus's draft. */
export const fullDraftTerminals = (): MockTerminalSeed[] =>
  Array.from({ length: MAX_TERMINALS_PER_SESSION }, (_, i) => ({ sessionId: DRAFT_DEMO_ID, commands: [`echo terminal ${i + 1}`] }))

/** The draft's terminal, running a program in the foreground. */
export const busyDraftTerminal = (): MockTerminalSeed[] => [{ sessionId: DRAFT_DEMO_ID, commands: ["sleep 86400"] }]

/** toolbox's draft's terminal, on its offline device. */
export const offlineDraftTerminal = (): MockTerminalSeed[] => [{ sessionId: OFFLINE_DRAFT_DEMO_ID, commands: ["ls"] }]
