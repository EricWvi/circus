import { syntaxHighlighting } from "@codemirror/language"
import type { Extension } from "@codemirror/state"
import { EditorView } from "@codemirror/view"

import { codeHighlighter } from "./highlight"
import { codeText, contentBox, gutterBox, lineBox, lineNumberBox, MAX_HEIGHT, MIN_HEIGHT } from "./metrics"

const mix = (color: string, percent: number) => `color-mix(in oklab, var(${color}) ${percent}%, transparent)`

/**
 * How CodeMirror looks in the app, whatever it shows: the syntax coloring,
 * and the rest from the app's colors, which switch with the theme by
 * themselves (so CodeMirror needn't know which one is on). The frame around
 * it (border, background, focus ring) is the component's.
 */
export const codeTheme: Extension = [
  syntaxHighlighting(codeHighlighter),
  EditorView.theme({
    "&": {
      minHeight: "0",
      maxHeight: `var(${MAX_HEIGHT}, none)`,
      color: "var(--code-foreground)",
    },
    // The frame shows focus.
    "&.cm-focused": { outline: "none" },
    // Scrolls once the editor is as tall as it may be, or is given less room.
    ".cm-scroller": { ...codeText, height: "auto", minHeight: "0", overflow: "auto" },
    ".cm-content": { ...contentBox, minHeight: `var(${MIN_HEIGHT}, 0)`, caretColor: "var(--foreground)" },
    ".cm-line": lineBox,
    ".cm-cursor, .cm-dropCursor": { borderLeftColor: "var(--foreground)" },
    ".cm-placeholder": { color: "var(--muted-foreground)" },
    ".cm-selectionBackground, &.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground": {
      backgroundColor: mix("--ring", 40),
    },
    // Down to the bottom of the code's least height, too.
    ".cm-gutters": { ...gutterBox, alignSelf: "stretch", height: "auto" },
    ".cm-lineNumbers .cm-gutterElement": lineNumberBox,
    // Translucent, or it would hide the selection, which is drawn behind the text.
    ".cm-activeLine, .cm-activeLineGutter": { backgroundColor: "transparent" },
    "&.cm-focused .cm-activeLine, &.cm-focused .cm-activeLineGutter": { backgroundColor: mix("--foreground", 5) },
    "&.cm-focused .cm-activeLineGutter": { color: "var(--foreground)" },
    "&.cm-focused .cm-matchingBracket": { backgroundColor: mix("--ring", 40) },
    // Not marked: a shell script's `case` has them all over.
    "&.cm-focused .cm-nonmatchingBracket": { backgroundColor: "transparent" },
  }),
]
