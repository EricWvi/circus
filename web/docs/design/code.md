# Code

Part of [Design rules](../design.md).

CodeMirror 6 is the one component for code in the Web UI. Today it is the
editor of the worktree setup script; a read-only file viewer, diffs and the
code blocks of conversations (which shiki still colors) are to follow. They
all share the coloring, the theme and the languages described here, so that
code has the same colors everywhere. Everything is in
[src/components/code/](../../src/components/code/):

| File | What it holds |
| --- | --- |
| `code-editor.tsx` | `CodeEditor`, the component to use: the frame, and the text while CodeMirror loads |
| `code-editor-view.tsx` | CodeMirror itself, loaded on demand |
| `editable.ts` | The props, and `focusEditorOnOpen` for dialogs |
| `highlight.ts` | `codeHighlighter`: which kind of token has which class |
| `theme.ts` | `codeTheme`: the coloring and CodeMirror's look, as one extension |
| `metrics.ts` | Font, line height and padding, for the editor and what stands in for it |
| `languages.ts`, `languages/` | The languages, their aliases and how each loads |

## Colors

A token gets a class (`code-keyword`), and `src/index.css` colors the class
with a variable that has a value for light and one for dark. CodeMirror
doesn't know which theme is on. To change a color, change the variable;
nothing else defines one.

| Variable | Colors |
| --- | --- |
| `--code-foreground` | Everything without a color of its own: variables, punctuation |
| `--code-comment` | Comments, a script's `#!` line |
| `--code-keyword` | Keywords, operators |
| `--code-string` | Strings, regular expressions, links |
| `--code-constant` | Numbers, `true`, `null`, built-in names, a command's options |
| `--code-function` | Functions, commands, types, attributes |
| `--code-tag` | Tags, quotations |
| `--code-inserted`, `--code-deleted` | A diff's lines |

The values are those of GitHub's themes, which shiki uses for the code
blocks in conversations. The kinds of token are coarser than shiki's, so a
few pieces differ: `cd` and `echo` look like any other command, and a
function's parameters have no color of their own.

The rest of the editor uses the app's colors: `--muted` and `--border` for
the line numbers' column, `--ring` for the selection and matching brackets,
`--foreground` for the cursor and, very faintly, the current line. The frame
(border, focus ring, red when invalid) is a Textarea's.

Code is set in the user's code font and size (`--font-mono`,
`--code-font-size`).

## Languages

`codeLanguage(name)` turns a name, such as the one after a code fence, into
one of our languages. It matches names and aliases exactly, whatever the
case, and gives plain text for any other. CodeMirror's own matching
(`LanguageDescription.matchLanguageName`) is fuzzy and takes `plaintext` for
LaTeX: don't use it.

| Language | Aliases |
| --- | --- |
| `text` | `plain`, `plaintext`, `txt` |
| `shell` | `bash`, `sh`, `shellscript`, `zsh` |

To add one, write `languages/<name>.ts` and add a line with its aliases and
an `import()` to `languages.ts`. That file is in the main bundle, so it may
import CodeMirror only as types. A language from `@codemirror/legacy-modes`
may name its tokens in ways that don't suit our colors; `languages/shell.ts`
shows how to rename them.

## CodeEditor

```tsx
<CodeEditor
  language="shell"
  value={script}
  onChange={setScript}
  minLines={8}
  maxHeight="50vh"
  aria-label={t("…")}
/>
```

- **`value`, `onChange`**: the text, as with a Textarea. A new `value` that
  didn't come from `onChange` replaces the text as a step of its own, which
  undo takes back. A text with other line breaks than `\n` stays as it is
  until it is edited, then has `\n` throughout.
- **`language`**: a name or an alias.
- **`readOnly`**: can't be edited but keeps focus, for while a form saves.
- **`minLines`, `maxHeight`**: it grows with its text between the two, then
  scrolls inside. Given less room than its text needs (in a column with
  `min-h-0`), it shrinks and scrolls too. Long lines scroll sideways; they
  don't wrap.
- **`aria-label`** or **`aria-labelledby`**: one is needed; a `<label for>`
  doesn't reach it. `aria-describedby`, `aria-invalid`, `aria-busy` and `id`
  go on the element with focus as well.
- **`placeholder`**, **`autoFocus`**.

### Keyboard

| Key | What it does |
| --- | --- |
| Tab, Shift+Tab | Indents the line or the selected lines by one step, and takes it back |
| Escape, then Tab or Shift+Tab within 2 seconds | Leaves the editor |
| Escape twice within 2 seconds | What Escape does around the editor: closes the dialog |
| Enter | A new line, indented as far as the one before; it never submits a form |

A step, and the indentation of a new line, are tabs if any line of the text
starts with a tab, and otherwise spaces, two to a step. This follows the
text as it is edited, pasted or reloaded. A text left without any
indentation by an edit keeps what it had. Tabs matter in a shell script: the
`EOF` that ends a `<<-EOF` may stand after tabs, but not after spaces.

The editor keeps the first Escape to itself, so a dialog around it stays
open; typing in between starts the count over. Its description tells screen
readers how to leave it. Read-only, Tab and Escape work as they do anywhere
else.

### In a dialog

- With `autoFocus` on the editor, pass `focusEditorOnOpen` as the dialog's
  `onOpenAutoFocus`. The dialog has focus until the editor has loaded, which
  then takes it, unless the user has moved it.
- A notice that appears under the editor takes its room from the editor, so
  the dialog and its buttons stay where they are (`keepsSize` of
  `ProjectSectionDialog`).

## Loading

CodeMirror is about 100 KB compressed, so it isn't in the main bundle.
`CodeEditor` imports `code-editor-view.tsx` when the first editor shows, and
the language alongside. Until then the same text stands there, uncolored,
with its line numbers, in the same place and size (both take their
measurements from `metrics.ts`). If CodeMirror can't be loaded, a plain text
field takes its place: there Tab moves on and the first Escape closes the
dialog, as in any other field, and the description says nothing of them.

Only modules loaded with `import()` may import `@codemirror/*` or `@lezer/*`
for more than types; `src/test/production-build.test.ts` checks that none of
it is in what the page loads at once.

## A viewer, diffs, code blocks

- **A viewer or a diff** is a CodeMirror view of its own, in a module loaded
  like `code-editor-view.tsx`, with `codeTheme` and `loadLanguage`. A diff's
  own parts (changed lines, collapsed regions) get their colors in
  `theme.ts`, from `--code-inserted` and `--code-deleted`.
- **A code block** needs no editor: parse the text with the language
  (`language.parser.parse(code)`), then pass the tree and `codeHighlighter`
  to `highlightCode` of `@lezer/highlight`, which gives each piece of text
  with its class. The classes in `index.css` color it; there is no theme to
  mount. Load all of this on demand too, and show the plain text until then.

## Checking

- Take screenshots in both themes, and next to a code block of a
  conversation with the same text.
- Hold back the request for `code-editor-view` and measure what is around the
  editor (`boundingBox()`) before and after it loads.
- In a DOM test, call `preloadCodeEditor` before all tests and use the
  helpers of `src/test/code-editor.ts` to read and change the text.
