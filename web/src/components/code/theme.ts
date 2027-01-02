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

/**
 * The merge package's parts in the app's colors: changed lines and text
 * from `--code-deleted` (the old side) and `--code-inserted` (the new),
 * the gutters' marks in the full colors, a collapsed stretch in the muted
 * colors and the interface font, and the find box's marks.
 */
export const diffTheme: Extension = EditorView.theme({
  "&.cm-merge-a .cm-changedLine, & .cm-deletedChunk": { backgroundColor: `${mix("--code-deleted", 10)} !important` },
  "&.cm-merge-b .cm-changedLine, & .cm-inlineChangedLine": { backgroundColor: `${mix("--code-inserted", 10)} !important` },
  "&.cm-merge-a .cm-changedText, & .cm-deletedChunk .cm-deletedText": { background: `${mix("--code-deleted", 28)} !important` },
  "&.cm-merge-b .cm-changedText": { background: `${mix("--code-inserted", 28)} !important` },
  // The old lines inline are set as the editor's lines are.
  "& .cm-deletedChunk": { paddingLeft: "0" },
  "& .cm-deletedChunk .cm-deletedLine": lineBox,
  "& .cm-changeGutter": { width: "3px", paddingLeft: "0" },
  // Both sides' line numbers as wide as the longer file's (`--diff-digits`): each side's text starts
  // as far into its half, so a column stands at the same place on both, and scrolled sideways
  // together both reach the same end.
  "&.cm-editor .cm-lineNumbers .cm-gutterElement": { minWidth: "calc(var(--diff-digits, 2) * 1ch + 1.125rem)" },
  "&.cm-merge-a .cm-changedLineGutter, & .cm-deletedLineGutter": { background: "var(--code-deleted) !important" },
  "&.cm-merge-b .cm-changedLineGutter, & .cm-changedLineGutter": { background: "var(--code-inserted) !important" },
  // Its words stay in view as the text scrolls sideways: it spans what shows, right of the gutter
  // (`--diff-gutter`, `--diff-shown`: set by the diff as it lays out). Exactly as tall as the package
  // guesses it (27px, in pixels so no zoom or interface size changes it): it sets its spacers while it
  // still guesses and doesn't always measure again, so a bar of another height left matching lines
  // apart side by side (6px per bar above them at 110% and 125%).
  "& .cm-collapsedLines": {
    color: "var(--muted-foreground) !important",
    background: "var(--muted) !important",
    fontFamily: "var(--font-sans)",
    fontSize: "0.75rem",
    padding: "0 0.625rem",
    height: "27px",
    display: "flex",
    alignItems: "center",
    position: "sticky",
    left: "var(--diff-gutter, 0px)",
    width: "var(--diff-shown, auto)",
    boxSizing: "border-box",
  },
  "& .cm-collapsedLines:hover": { color: "var(--foreground) !important" },
  // The package's marks around the text are in no font the app has.
  "& .cm-collapsedLines:before, & .cm-collapsedLines:after": { content: "none" },
  "& .cm-findMatch": { backgroundColor: "var(--find-match)" },
  "& .cm-findCurrent": { backgroundColor: "var(--find-current)" },
})
