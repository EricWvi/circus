import { StreamLanguage, type Language, type StreamParser } from "@codemirror/language"

/**
 * What a mode calls a piece of code to what it is in our coloring, where the
 * two differ, by our name for the language. (A `tokenTable` can't say this:
 * names the mode shares with CodeMirror's own table keep their meaning there.)
 * Null leaves the piece uncolored.
 */
const RENAMES: Partial<Record<string, Record<string, string | null>>> = {
  shell: {
    // Commands it knows: `cp`, `git`, `npm`.
    builtin: "variableName.function",
    // Options: `-f`, `--force`.
    attribute: "atom",
    // The `#!` line.
    meta: "comment",
    // What `$(…)` and backquotes run: code, not a quotation.
    quote: null,
  },
  ruby: {
    // Constants, classes and modules: `Lease`, `Base`.
    tag: "typeName",
    // The name after `def`.
    def: "variableName.function",
  },
  ini: {
    // A key's value: text, not a quotation.
    quote: "string",
  },
  perl: {
    // `my`, `our`, `local`.
    def: "keyword",
  },
  cmake: {
    // Commands: `set`, `add_executable`.
    def: "variableName.function",
  },
}

/** A language from one of CodeMirror's ports of its version 5 modes, by our name for it. */
export function legacyLanguage<State>(id: string, parser: StreamParser<State>): Language {
  const renames = RENAMES[id]
  if (!renames) return StreamLanguage.define(parser)
  return StreamLanguage.define({
    ...parser,
    token(stream, state) {
      const token = parser.token(stream, state)
      return token !== null && token in renames ? renames[token]! : token
    },
  })
}
