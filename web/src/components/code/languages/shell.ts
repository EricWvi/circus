import { StreamLanguage } from "@codemirror/language"
import { shell } from "@codemirror/legacy-modes/mode/shell"

/**
 * What the mode calls a piece of a script to what it is in our coloring,
 * where the two differ. (A `tokenTable` can't say this: names the mode
 * shares with CodeMirror's own table keep their meaning there.)
 */
const TOKENS: Record<string, string | null> = {
  // Commands it knows: `cp`, `git`, `npm`.
  builtin: "variableName.function",
  // Options: `-f`, `--force`.
  attribute: "atom",
  // The `#!` line.
  meta: "comment",
  // What `$(…)` and backquotes run: code, not a quotation.
  quote: null,
}

/** Shell scripts, by CodeMirror's port of its version 5 mode. */
export const shellLanguage = StreamLanguage.define({
  ...shell,
  token(stream, state) {
    const token = shell.token(stream, state)
    return token !== null && token in TOKENS ? TOKENS[token]! : token
  },
})
