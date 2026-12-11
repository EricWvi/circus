// The permission modes of each agent kind (`SessionConfig.permission_mode`):
// each kind has its own set, one to one with its native modes. An empty
// mode on the wire is the kind's default.
//
// Claude Code: the mode a new session starts in, fixed at creation. Plan
// mode is not offered: a session has no way to leave it yet (no
// `ExitPlanMode`), so it could never change anything.
//
// Codex: who answers Codex's approval requests. The sandbox is always
// unrestricted, so files and the network are open in every mode; `ask`
// sends what Codex asks about to the user, `auto-review` to Codex's own
// reviewer. A Codex main session changes it with a message, from its next
// turn on.

import type { AgentKind } from "@/api/types"

export const PERMISSION_MODES = ["auto", "default", "acceptEdits", "dontAsk", "bypassPermissions"] as const

/** A Claude Code permission mode. */
export type PermissionMode = (typeof PERMISSION_MODES)[number]

export const DEFAULT_PERMISSION_MODE: PermissionMode = "auto"

export const isPermissionMode = (mode: string): mode is PermissionMode =>
  (PERMISSION_MODES as readonly string[]).includes(mode)

export const CODEX_PERMISSION_MODES = ["full-access", "ask", "auto-review"] as const

/** A Codex permission mode. */
export type CodexPermissionMode = (typeof CODEX_PERMISSION_MODES)[number]

export const DEFAULT_CODEX_PERMISSION_MODE: CodexPermissionMode = "full-access"

export const isCodexPermissionMode = (mode: string): mode is CodexPermissionMode =>
  (CODEX_PERMISSION_MODES as readonly string[]).includes(mode)

/** The modes a session of `agent` can run in, its default first. */
export const permissionModesOf = (agent: AgentKind): readonly string[] =>
  agent === "codex" ? CODEX_PERMISSION_MODES : PERMISSION_MODES

/** The mode a session of `agent` runs in when it names none. */
export const defaultPermissionMode = (agent: AgentKind): string =>
  agent === "codex" ? DEFAULT_CODEX_PERMISSION_MODE : DEFAULT_PERMISSION_MODE

/** Whether `mode` is one of `agent`'s modes. */
export const isPermissionModeOf = (agent: AgentKind, mode: string): boolean =>
  agent === "codex" ? isCodexPermissionMode(mode) : isPermissionMode(mode)

/** A session's mode as the server keeps it: empty is its kind's default. */
export const sessionPermissionMode = (mode: string, agent: AgentKind = "claude_code"): string =>
  mode || defaultPermissionMode(agent)

/** A Codex mode's name in the catalog (the wire values have dashes). */
export const codexModeKey = (mode: CodexPermissionMode) => codexModeKeys[mode]

const codexModeKeys = {
  "full-access": "fullAccess",
  ask: "ask",
  "auto-review": "autoReview",
} as const satisfies Record<CodexPermissionMode, string>
