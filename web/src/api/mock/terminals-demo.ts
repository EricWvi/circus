// The terminals the states panel's scenarios start with (`presets.ts`):
// in circus's web-vite session (on devbox, online) and toolbox's
// dotfiles-go (on eric-win, offline, so its terminal is unreachable).

import { DEEP_PATH } from "./session-files-demo"
import type { MockTerminalSeed } from "./terminals"

/** The session the terminal scenarios show. */
export const TERMINAL_SESSION = "web-vite"
/** A session whose device is offline in the seed. */
export const OFFLINE_TERMINAL_SESSION = "dotfiles-go"

/** A title as long as a program's can get. */
export const LONG_TERMINAL_TITLE =
  "npm run dev -- --host 0.0.0.0 --port 5173 (vite, watching web/src and gen/ts for changes, proxying /v1 to 127.0.0.1:8443)"

/**
 * A compiler's line naming a file of the session's folder by a path long
 * enough to wrap in a narrow panel (a path in a terminal has a `/`: what
 * `ls` prints doesn't count).
 */
export const COMPILER_LINE = `echo warning: unused variable \`value\` at ${DEEP_PATH}:4:13 (dead code)`

/** One terminal with some output, and one on the offline device. */
export const oneTerminal = (): MockTerminalSeed[] => [
  { sessionId: TERMINAL_SESSION, commands: ["ls", COMPILER_LINE, "echo Terminals run on the session's device, in its folder.", "seq 40"] },
  { sessionId: OFFLINE_TERMINAL_SESSION, commands: ["ls", "pwd"] },
]

/** Three terminals, one of them with a long title. */
export const severalTerminals = (): MockTerminalSeed[] => [
  { sessionId: TERMINAL_SESSION, commands: ["ls"] },
  { sessionId: TERMINAL_SESSION, commands: ["seq 200"], title: LONG_TERMINAL_TITLE },
  { sessionId: TERMINAL_SESSION, commands: ["title go test ./...", "echo ok  github.com/EricWvi/circus/internal/server  4.211s"] },
]

/** As many terminals as a session may have. */
export const fullTerminals = (): MockTerminalSeed[] =>
  Array.from({ length: 8 }, (_, i) => ({ sessionId: TERMINAL_SESSION, commands: [`echo terminal ${i + 1}`] }))

/** One terminal with a program running in the foreground: closing it asks first. */
export const busyTerminal = (): MockTerminalSeed[] => [{ sessionId: TERMINAL_SESSION, commands: ["sleep 86400"] }]
