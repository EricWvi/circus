// File paths written in text (a message's prose, a command's output, a
// terminal's screen), which a ⌘/Ctrl+click opens in a file's tab.
//
// A path is a run without whitespace that has a `/` in it (`src/app/x.ts`,
// `./a/b`, `../x`, `/etc/hosts`), with the quotes, brackets, backticks and
// punctuation around it left out, and a line to open at read from its end:
// `:line`, `:line:col`, `(line)` or `#Lline`; or, as grep and compilers
// print it, a path with its line and more after it (`src/a.go:14:func x()`,
// `src/a.go:14:5: error`), the path and its line alone. In a message's
// prose (`prose`), a bare file name is one too (`main.go`, `Node.js`): a
// stem with a letter or digit, a dot, and an extension of 1 to 8 letters
// and digits with a letter among them (not an abbreviation such as `e.g`),
// or a dotfile, a dot and a letter first (`.env`, `.gitignore`);
// in a tool's output and a terminal (`output`) a bare name isn't (`ls`
// prints names relative to the directory it listed, not the working one).
// On a diff's `--- `, `+++ ` and `diff --git ` lines a leading `a/` or `b/`
// is left out. What follows the last `=` of a run (`--out=dist/app.js`), or
// the last `](` (a Markdown link's target, `[a](src/a.ts)`), is taken alone.
//
// Not a path: a URL (`scheme://…`, or anything starting with a scheme such
// as `mailto:`), a Windows path, a home-relative one (`~/x`), an email
// address, a shell prompt's `user@host:…`, a run with characters a path
// wouldn't have in prose (`<`, `>`, `|`, `*`, `?`, `"`, `$`, a backslash),
// one without a letter (`2026/12/30`, `1/2`), and a directory (ending in
// `/`, which a file's tab can't open).
//
// `wholePath` says whether a whole string is one path and nothing more, by
// the same rule; `linkPath` is what a message's inline code links to the
// file by: only a path with a `/` or a dotfile whose last segment has an
// extension or is a dotfile, as a bare name such as `main.go` looks the
// same as a dotted API name (`console.log`, `Node.js`) and a `/` alone also
// stands in branch names, media types and routes (`origin/main`,
// `application/json`, `/api/sessions`).
//
// Everything here is linear in the text's length: a long run of
// punctuation is cut in one pass.

/** A path found in a text: where it stands (`[start, end)`, its line suffix included), the path, and the line to open at. */
export interface TextPath {
  start: number
  end: number
  path: string
  line?: number
  column?: number
}

/** Where a text is: a message's prose (bare file names count), or a tool's or a terminal's output (only runs with a `/`). */
export type PathContext = "prose" | "output"

const OPENERS = "\"'`([{<"
const CLOSERS = "\"'`)]}>.,;:!?"

/** A line suffix at the end of a candidate: `:12`, `:12:3`, `(12)`, `(12,3)`, `#L12`, `#L12C3`, `#L12-L20`. */
const SUFFIX = /(?::(\d+)(?::(\d+))?|\((\d+)(?:,\s*(\d+))?\)|#L(\d+)(?:C(\d+))?(?:-L?\d+)?)$/

/** A diff's lines that name files as `a/…` and `b/…`. */
const DIFF_LINE = /^(?:--- |\+\+\+ |diff --git )/

const isDigit = (c: string | undefined) => c !== undefined && c >= "0" && c <= "9"

/**
 * Whether `s[from, end)` ends in a `(12)` or `(12, 3)` line suffix: a walk
 * back over the suffix alone, so cutting a long run of `)` stays linear.
 */
export function endsInParenLine(s: string, from: number, end: number): boolean {
  let i = end - 1
  if (i < from || s[i] !== ")") return false
  i--
  const digits = () => {
    const was = i
    while (i >= from && isDigit(s[i])) i--
    return i < was
  }
  if (!digits()) return false
  // `, 3`: the column, after a comma and maybe spaces.
  let j = i
  while (j >= from && s[j] === " ") j--
  if (j >= from && s[j] === ",") {
    i = j - 1
    if (!digits()) return false
  }
  return i >= from && s[i] === "("
}

const positive = (text: string | undefined) => {
  if (text === undefined) return undefined
  const n = Number(text)
  return Number.isSafeInteger(n) && n >= 1 ? n : undefined
}

/**
 * The path a run of text without whitespace holds, at its offset `at` in
 * the text; null when it holds none. `diff`: the run stands on a diff's
 * line that names files as `a/…` and `b/…`.
 */
function pathInRun(run: string, at: number, context: PathContext, diff: boolean): TextPath | null {
  let end = run.length
  // Text before the last `=` (an option's name, an assignment's) or `](` (a Markdown link's text).
  const link = run.lastIndexOf("](")
  let start = Math.max(run.lastIndexOf("=") + 1, link < 0 ? 0 : link + 2)
  while (start < end && OPENERS.includes(run[start]!)) start++
  // Trailing punctuation and closing marks go, but a `(12)` line suffix stays: one pass.
  while (end > start && CLOSERS.includes(run[end - 1]!) && !endsInParenLine(run, start, end)) end--
  if (diff && end - start > 2 && (run.startsWith("a/", start) || run.startsWith("b/", start))) start += 2
  let candidate = run.slice(start, end)
  if (candidate === "" || candidate.includes("://")) return null
  // A path, its line (and column), and more after a colon: grep's and compilers' form.
  const printed = /^(.+?):(\d+)(?::(\d+))?:(?!\d)/.exec(candidate)
  if (printed && isPath(printed[1]!, context)) {
    const line = positive(printed[2])
    const column = positive(printed[3])
    const length = printed[0].length - 1
    return {
      start: at + start,
      end: at + start + length,
      path: printed[1]!,
      ...(line === undefined ? {} : { line }),
      ...(column === undefined ? {} : { column }),
    }
  }
  let line: number | undefined
  let column: number | undefined
  const suffix = SUFFIX.exec(candidate)
  let path = candidate
  if (suffix) {
    line = positive(suffix[1] ?? suffix[3] ?? suffix[5])
    column = positive(suffix[2] ?? suffix[4] ?? suffix[6])
    path = candidate.slice(0, suffix.index)
  }
  // A trailing colon or dot left once the suffix went (`main.go:` read as `main.go`): one cut.
  let kept = path.length
  while (kept > 0 && (path[kept - 1] === "." || path[kept - 1] === ":")) kept--
  if (kept < path.length) {
    path = path.slice(0, kept)
    if (!suffix) candidate = path
  }
  if (!isPath(path, context)) return null
  const length = suffix ? candidate.length : path.length
  return {
    start: at + start,
    end: at + start + length,
    path,
    ...(line === undefined ? {} : { line }),
    ...(column === undefined ? {} : { column }),
  }
}

/** A dotfile: a dot and a letter first (`.env`, `.gitignore`, `.eslintrc.json`). */
const isDotfile = (name: string) => /^\.[A-Za-z][\w.-]*$/.test(name)

/**
 * A name with an extension: a stem with a letter or digit, a dot, and an
 * extension of 1 to 8 letters and digits with a letter among them
 * (`main.go`, `a.c`).
 */
function hasExtension(name: string): boolean {
  const dot = name.lastIndexOf(".")
  if (dot <= 0) return false
  const extension = name.slice(dot + 1)
  if (!/^[A-Za-z0-9]{1,8}$/.test(extension) || !/[A-Za-z]/.test(extension)) return false
  return /[\p{L}\p{N}]/u.test(name.slice(0, dot))
}

/**
 * A bare file name in prose: a dotfile (a dot and a letter first: `.env`,
 * `.gitignore`), or a name with an extension; not an abbreviation whose
 * every part is one letter (`e.g`, `i.e`).
 */
function isFileName(name: string): boolean {
  if (isDotfile(name)) return true
  return hasExtension(name) && !/^(?:\p{L}\.)+\p{L}$/u.test(name)
}

/** Whether `path` (quotes, punctuation and a line suffix taken off) is one a click opens, in `context`. */
export function isPath(path: string, context: PathContext = "prose"): boolean {
  if (path === "" || path.length > 4096) return false
  // A scheme (`http:`, `mailto:`), or a Windows drive (`C:`).
  if (/^[A-Za-z][A-Za-z0-9+.-]*:/.test(path)) return false
  // A shell prompt's (or scp's) `user@host:`.
  if (/^[^/]*@[^/]*:/.test(path)) return false
  if (/[<>|*?"\\$]/.test(path)) return false
  if (path.startsWith("~")) return false
  // No letter at all: a date, a fraction, a number.
  if (!/\p{L}/u.test(path)) return false
  // A directory: a file's tab can't open it.
  if (path.endsWith("/")) return false
  if (path.includes("/")) return !path.startsWith("//")
  // A name without a slash: a file in prose only, not an email address.
  return context === "prose" && !path.includes("@") && isFileName(path)
}

/** Every path in `text`, in order. */
export function findPaths(text: string, context: PathContext = "prose"): TextPath[] {
  const found: TextPath[] = []
  let lineStart = 0
  for (const line of text.split("\n")) {
    const diff = DIFF_LINE.test(line)
    for (const match of line.matchAll(/\S+/g)) {
      const path = pathInRun(match[0], lineStart + match.index, context, diff)
      if (path) found.push(path)
    }
    lineStart += line.length + 1
  }
  return found
}

/** The path standing at `offset` of `text`, or null. */
export function pathAt(text: string, offset: number, context: PathContext = "prose"): TextPath | null {
  if (offset < 0 || offset >= text.length || /\s/.test(text[offset]!)) return null
  let start = offset
  while (start > 0 && !/\s/.test(text[start - 1]!)) start--
  let end = offset
  while (end < text.length && !/\s/.test(text[end]!)) end++
  const lineStart = text.lastIndexOf("\n", start - 1) + 1
  const diff = DIFF_LINE.test(text.slice(lineStart, lineStart + 11))
  const path = pathInRun(text.slice(start, end), start, context, diff)
  return path && offset >= path.start && offset < path.end ? path : null
}

/**
 * The path `text` is as a whole, its line suffix included (`src/a.ts:14`,
 * `main.go`, `.env`, `/etc/hosts`), or null: text with whitespace (a
 * command), with anything around or after the path (quotes, punctuation,
 * an option's name, grep's text after a line), or no path at all.
 */
export function wholePath(text: string, context: PathContext = "prose"): TextPath | null {
  if (text === "" || /\s/.test(text)) return null
  const path = pathAt(text, 0, context)
  return path && path.start === 0 && path.end === text.length ? path : null
}

/**
 * The path a message's inline code is as a whole, to show it as a link to
 * the file: `wholePath`'s whose last segment is a file's name, with an
 * extension or a dotfile, and that has a `/` in it (`src/a.ts:14`,
 * `config/.env`) or is a dotfile alone (`.env`). Not a bare name
 * (`main.go`, which reads the same as `console.log` or `Node.js`), nor a
 * last segment without an extension (`origin/main`, `application/json`,
 * `/api/sessions`, `/etc/hosts`): a `/` alone also stands in branch names,
 * media types and routes. Those keep the ⌘/Ctrl+click of prose.
 */
export function linkPath(text: string): TextPath | null {
  const path = wholePath(text)
  if (!path) return null
  const name = path.path.slice(path.path.lastIndexOf("/") + 1)
  if (!isDotfile(name) && !hasExtension(name)) return null
  return path.path.includes("/") || isDotfile(path.path) ? path : null
}
