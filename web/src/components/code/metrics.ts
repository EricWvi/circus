// The sizes code is set in, shared by the editor's theme and what stands in
// for the editor while it loads, so that nothing moves when it takes over.
// Plain style objects: both React's `style` and CodeMirror's themes take them.

/** The user's code font and size (settings/code-font.ts); the line height is the one of `pre` in index.css. */
export const codeText = {
  fontFamily: "var(--font-mono)",
  fontSize: "var(--code-font-size)",
  lineHeight: "calc(1.25 / 0.875)",
}

/** The code: the padding of a Textarea, above and below all lines and beside each. */
export const contentBox = { padding: "0.5rem 0" }
export const lineBox = { padding: "0 0.625rem" }

/** The line numbers' column: room for two digits at least, so the tenth line doesn't widen it. */
export const lineNumberBox = {
  boxSizing: "border-box",
  minWidth: "calc(2ch + 1.125rem)",
  padding: "0 0.5rem 0 0.625rem",
  textAlign: "right",
} as const

/** The column's look, which the stand-in has too. Opaque: long lines scroll under it. */
export const gutterBox = {
  backgroundColor: "var(--muted)",
  borderRight: "1px solid var(--border)",
  color: "var(--muted-foreground)",
}

/** CSS variables the editor's frame sets: how tall the code is at least, and the editor at most. */
export const MIN_HEIGHT = "--code-editor-min-height"
export const MAX_HEIGHT = "--code-editor-max-height"

/** The height of `lines` lines with the padding around them. */
export const linesHeight = (lines: number) => `calc(${lines} * var(--code-font-size) * 1.25 / 0.875 + 1rem)`
