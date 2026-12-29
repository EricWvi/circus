# Code

English | [中文](code.zh.md)

Part of [Design rules](../design.md).

CodeMirror 6 is the one component for code in the Web UI. It is the editor
of the worktree setup script, and its parsers color every code block: tool
cards, approvals, fences in Markdown, the Library's previews, the settings'
font preview. A read-only file viewer and diffs are to follow. They all
share the coloring and the languages described here, so that code has the
same colors everywhere. Everything is in
[src/components/code/](../../src/components/code/), but the code block,
which is `CodeBlock` in `src/components/ai-elements/code-block.tsx`:

| File | What it holds |
| --- | --- |
| `code-editor.tsx` | `CodeEditor`, the component to use: the frame, and the text while CodeMirror loads |
| `code-editor-view.tsx` | CodeMirror itself, loaded on demand |
| `editable.ts` | The props, and `focusEditorOnOpen` for dialogs |
| `highlight.ts` | `codeHighlighter`: which kind of token has which class |
| `theme.ts` | `codeTheme`: the coloring and CodeMirror's look, as one extension |
| `metrics.ts` | Font, line height and padding, for the editor and what stands in for it |
| `languages.ts`, `languages/` | The languages, their aliases and file names, and how each loads |
| `use-code-lines.ts` | `useCodeLines`: a code block's text as colored lines, plain until they are |
| `static-highlight.ts` | What colors code without an editor, loaded on demand |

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

The values are those of GitHub's themes. Lezer's kinds of token are coarser
than the TextMate scopes those themes were made for, so a few pieces have no
color of their own: a function's parameters, the keys of JSON and YAML, a
Python decorator; and `cd` and `echo` look like any other command.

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
LaTeX: don't use it, nor `@codemirror/language-data`.

`fileLanguage(path)` gives a file's language (the Library's previews, the
Read tool's card): a whole name it is known by (`Dockerfile`, `go.mod`),
whatever the case, else its extension; plain text for any other.

| Language | Aliases | Files |
| --- | --- | --- |
| `text` | `plain`, `plaintext`, `txt` | `*.txt`, `*.text` |
| `typescript` | `ts`, `mts`, `cts` | `*.ts`, `*.mts`, `*.cts` |
| `tsx` | | `*.tsx` |
| `javascript` | `js`, `mjs`, `cjs`, `node` | `*.js`, `*.mjs`, `*.cjs` |
| `jsx` | | `*.jsx` |
| `python` | `py`, `python3`, `py3` | `*.py`, `*.pyi`, `*.pyw` |
| `go` | `golang` | `*.go`, `go.mod`, `go.work` |
| `rust` | `rs` | `*.rs` |
| `java` | | `*.java` |
| `cpp` (C too) | `c`, `c++`, `cc`, `cxx`, `h`, `hpp`, `cuda`, `arduino` | `*.c`, `*.h`, `*.cc`, `*.cpp`, `*.cxx`, `*.c++`, `*.hh`, `*.hpp`, `*.hxx`, `*.h++`, `*.cu`, `*.ino` |
| `json` | `jsonc`, `json5` | `*.json`, `*.jsonc`, `*.json5` |
| `yaml` | `yml` | `*.yaml`, `*.yml` |
| `toml` | | `*.toml` |
| `ini` | `properties`, `dosini`, `cfg`, `conf`, `dotenv`, `env`, `editorconfig`, `gitconfig` | `*.ini`, `*.cfg`, `*.conf`, `*.properties`, `*.env`, `.env`, `.editorconfig`, `.gitconfig`, `.npmrc` |
| `html` | `htm`, `xhtml` | `*.html`, `*.htm`, `*.xhtml` |
| `css` | | `*.css` |
| `scss` | | `*.scss` |
| `sass` | | `*.sass` |
| `less` | | `*.less` |
| `sql` | | `*.sql` |
| `postgresql` | `postgres`, `pgsql`, `plpgsql` | `*.pgsql` |
| `mysql` | `mariadb` | |
| `sqlite` | `sqlite3` | |
| `markdown` | `md`, `gfm` | `*.md`, `*.markdown`, `*.mdown`, `*.mkd` |
| `xml` | `svg`, `xsd`, `xsl`, `xslt`, `plist` | `*.xml`, `*.svg`, `*.xsd`, `*.xsl`, `*.xslt`, `*.plist`, `*.rss`, `*.atom`, `*.csproj`, `*.fsproj`, `*.vbproj` |
| `php` | | `*.php`, `*.phtml` |
| `shell` | `bash`, `sh`, `shellscript`, `zsh`, `ksh`, `console`, `shell-session`, `sh-session`, `shellsession`, `terminal` | `*.sh`, `*.bash`, `*.zsh`, `*.ksh`, `.bashrc`, `.bash_profile`, `.zshrc`, `.zprofile`, `.profile`, `.envrc` |
| `diff` | `patch`, `udiff` | `*.diff`, `*.patch` |
| `dockerfile` | `docker`, `containerfile` | `*.dockerfile`, `*.containerfile`, `Dockerfile`, `Containerfile` |
| `ruby` | `rb` | `*.rb`, `*.rake`, `*.gemspec`, `*.ru`, `Gemfile`, `Rakefile`, `Podfile`, `Vagrantfile`, `Brewfile` |
| `swift` | | `*.swift` |
| `kotlin` | `kt`, `kts` | `*.kt`, `*.kts` |
| `csharp` | `cs`, `c#` | `*.cs`, `*.csx` |
| `scala` | | `*.scala`, `*.sc` |
| `dart` | | `*.dart` |
| `objectivec` | `objc`, `objective-c`, `obj-c` | `*.m`, `*.mm` |
| `protobuf` | `proto`, `proto3` | `*.proto` |
| `lua` | | `*.lua` |
| `perl` | `pl` | `*.pl`, `*.pm` |
| `r` | | `*.r` |
| `powershell` | `ps1`, `pwsh`, `posh` | `*.ps1`, `*.psm1`, `*.psd1` |
| `nginx` | `nginxconf` | `nginx.conf` |
| `cmake` | | `*.cmake`, `CMakeLists.txt` |
| `haskell` | `hs` | `*.hs` |
| `groovy` | `gradle` | `*.groovy`, `*.gradle`, `Jenkinsfile` |
| `julia` | `jl` | `*.jl` |
| `latex` | `tex` | `*.tex`, `*.sty` |

TypeScript, TSX, JavaScript, JSX, Python, Go, Rust, Java, C and C++, JSON,
YAML, HTML, CSS, SCSS, Sass, Less, the SQLs, Markdown, XML and PHP are Lezer
grammars of the `@codemirror/lang-*` packages. The others, TOML and ini
among them, are CodeMirror's ports of its version 5 modes
(`@codemirror/legacy-modes`). There are no third-party
grammars: GraphQL, HCL and Terraform, Nix, Zig, Makefiles, CSV, logs and
Mermaid (as code) are plain text. PHP is colored from `<?php` on, as in a
file; a snippet without it is HTML. Code in Markdown stays plain.

To add one, add a line with its aliases, files and loader to `languages.ts`.
That file is in the main bundle, so it may import CodeMirror only as types:

- **A Lezer grammar**: a module in `languages/` that exports just its
  `Language` (`languages/python.ts`), loaded with `import()`. Not the
  package itself: its editor extras (completions, linting) would come along.
- **A legacy mode**: `legacy(name, () => import(mode))`. A mode may name its
  tokens in ways that don't suit our colors; `RENAMES` in
  `languages/legacy.ts` renames them, by our name for the language (the
  shell's commands are functions, Ruby's classes are types, an ini file's
  values are strings). Check a new mode's names on a sample before adding
  it.

`languages.test.ts` checks that no name belongs to two languages and that
every language loads.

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
it is in what the page loads at once, and that shiki isn't in the build at
all.

## Code blocks

`CodeBlock` shows code that is only read: a command, a tool's output, a
file, a fence in Markdown. It mounts no editor. `useCodeLines` parses the
text with the language (`language.parser.parse`) and passes the tree and
`codeHighlighter` to `highlightCode` of `@lezer/highlight`, which gives each
piece of text with its class; the classes in `index.css` color it, with no
theme to mount.

```tsx
<CodeBlock code={output} language="json" capHeight scrollLabel={path} preview={…} />
```

- **`language`**: a name or an alias, as for the editor.
- **`showLineNumbers`**: numbers each line, in the code's font.
- **`capHeight`**: `true` caps the code at ten lines, a number at that many;
  longer code scrolls in a box whose edges fade. `scrollLabel` names that
  box.
- **`preview`**: an enlarge button, while the code doesn't fit, that opens it
  in a large dialog (where a `CodePreviewProvider` is around). With
  `button: "header"` the block has no corner button: its header holds a
  `CodeBlockEnlargeButton`, given what the block is given.
- **`followTail`**: keeps the end of growing code in view (a task's output,
  a fence streaming in) until the reader scrolls away from it; back at the
  end, it follows again.
- **`plain`**: never colored, for code that changes too often (output still
  coming in).
- **`streaming`**: code still coming in that is colored as it grows (a
  fence): kept out of the cache until it is complete.
- **Children** go over the code: a fence's header.

The text shows at once, uncolored, at its size and place; the colors come
when `static-highlight.ts` and the language have loaded, and change nothing
else. The first colored block loads CodeMirror's core, which the editor
shares, with `@lezer/highlight` and its language: TypeScript, the largest
of those usual in chats, is about 35 KB compressed. Short code (up to 4 KiB) is colored during the render once both have
loaded, so a block seen again doesn't flicker. Colored lines are kept in a
cache shared by all blocks (300 blocks, 8 Mi characters of code), keyed by
the language and the whole text. The Library's previews skip it.

Past 256 KiB (`HIGHLIGHT_MAX_CHARS`) code stays plain. Below that, parsing
runs a slice at a time (8 ms each): 200 KiB of TypeScript parses in about
150 ms in slices, where at once it held the page for about 90 ms. Building
the lines from the tree (`highlightCode` over the whole text) and drawing
them are not sliced: when the colors of a very long block arrive, the page
still stops for each of those (about 110 to 120 ms each for 250 KiB of
TSX, as drawing the same block plain does). A block that grows is parsed
again from where it changed, reusing the parse before (`TreeFragment`); one
parse runs at a time per block, and what came in meanwhile is colored once
it is done. Until the new end is colored, the lines before it keep their
colors and the new text shows plain. A line that comes out the same keeps
its pieces, so React redraws only the lines that changed.

### A preview's text

A file's text in the tab panel (a file's tab, a Library file's or an
attachment's preview, Markdown's Source) is a `CodeBlockBody` with line
numbers, and its `wrap` follows the tab's Wrap lines toggle (see [A
preview's header](tab-panel.md#a-previews-header)). Unwrapped, the default,
the block is as wide as its longest line and the preview's body scrolls
sideways, the line numbers going with their lines; wrapped, a line goes on
under its own text, not under its number. Switching keeps the first line
in view first in view.

### A command's output

A command's output on a tool card, a Codex command's or a Claude Code Bash
call's, is a `CommandOutput` (`components/session/command-output.tsx`): a
capped block under the Output heading. While the command runs, the block
is `plain` and follows its end (`followTail`), redrawn at most once a
frame: Codex's output as it streams in, and for Bash the last 8 KiB the
worker publishes live, with "Showing the end of the output" above it once
its beginning is left out. When the command ends, its output (Bash: its
result) takes the place of the live text in the same block, which is then
colored: the card doesn't collapse and the conversation doesn't move.

### Fences in Markdown

Streamdown's `code` component is ours (`components/ai-elements/markdown-code.tsx`):
each of the four Markdown renderers (messages, reasoning, Ledger bodies, the
Library's Markdown preview) passes `codeComponents`, or
`codeComponentsWithDiagrams` where the Mermaid plugin draws `mermaid` fences.
A fence is a `CodeBlock` with line numbers, capped at 20 lines (about the
400 pixels Streamdown gave one), and a header: the language as it is written
after the fence, then its buttons, an enlarge button and a copy button
(`CopyButton`), which stays last. The enlarge button opens the preview
dialog with the fence's code, colors and line numbers, titled by the
language as written (a plain title, not a path) or "Code" without one. It
is there only where a dialog is provided (`CodePreviewContext`): in a
session's page, its conversation and its tab panel, not in a Ledger
body or on the Memory page. A fence has no corner button (`button: "header"`). Its
preview id comes from `useId`: the same for as long as the fence is shown,
so focus goes back to its button when the dialog closes, and different for
two fences alike. While the fence streams in, the open dialog shows its code
as it grows and follows its end, as a running task's output does.

A fence still streaming
(`useIsCodeFenceIncomplete()`) is a `streaming` block that follows its end
(`followTail`): once it is taller than its cap, the new lines stay in view,
the last one too, until the reader scrolls away from the end; it stays where
it is when the stream ends. Streamdown says this of a block, not a fence: a
complete fence may be marked streaming again while a later one in its block
streams in, and then keeps where the reader left it. Inline code and math
stay Streamdown's own; so does a `mermaid` fence where diagrams are drawn.
Elsewhere it shows as code.

## A viewer, diffs

- **A viewer or a diff** is a CodeMirror view of its own, in a module loaded
  like `code-editor-view.tsx`, with `codeTheme` and `loadLanguage`. A diff's
  own parts (changed lines, collapsed regions) get their colors in
  `theme.ts`, from `--code-inserted` and `--code-deleted`.

## Checking

- Take screenshots in both themes and both languages: a conversation with
  fences in several languages (the mock's `code fences` word), a tool card,
  the settings' font preview, a Library preview, a Ledger body with a fence.
- Hold back the request for `static-highlight` (or `code-editor-view`) and
  measure the blocks' lines and what follows them (`boundingBox()`) before
  and after the colors come; measure a fence while it streams in: its header
  and the lines above the new one stay where they are.
- In a DOM test of the editor, call `preloadCodeEditor` before all tests and
  use the helpers of `src/test/code-editor.ts` to read and change the text.
  A code block's colors come on the real clock: `waitFor` a class
  (`.code-keyword`).
