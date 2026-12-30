// The device the mock's sessions have: one made-up project as the working
// directory (the same for every session, under the session's own
// directory), with what the Files tab must show well: nested directories,
// hidden files, a directory longer than a listing (cut), Markdown, code in
// a few languages, an image, a binary, a text longer than a preview (cut),
// links inside the working directory (one dangling), links out of it (to a
// directory a few levels deep with a link of its own, to a file, to
// nothing, to a directory its user can't read, to an ancestor, to a mount
// that doesn't answer; a directory of more links than a listing carries
// the texts of), a socket, an empty directory, one the device's
// user can't read and a file deleted before it is read; and, outside the
// working directory, a file in the home directory, a few under /etc (one
// the device's user can't read) and what the links out lead to. Contents
// are made up from the path when read.

import { seededContent } from "./library-content"

/** A node of the demo device. */
export type DemoNode =
  /** `unreadable`: the device's user may not read it; `hangs`: on a mount that doesn't answer. */
  | { kind: "directory"; children: Record<string, DemoNode>; unreadable?: boolean; hangs?: boolean }
  /** `gone`: deleted before it is read; `unreadable`: the device's user may not read it. */
  | { kind: "file"; content: () => Uint8Array<ArrayBuffer>; gone?: boolean; unreadable?: boolean }
  /** A symbolic link: `target` is its own text, relative to the link's directory or absolute. */
  | { kind: "link"; target: string }
  /** A socket, a device or a FIFO. */
  | { kind: "other" }

const encoder = new TextEncoder()
const text = (value: string) => () => encoder.encode(value)
const seeded = (path: string) => () => seededContent(path)

/** A directory longer than a listing: `count` packages. */
export const LONG_DIRECTORY = "node_modules"
export const LONG_DIRECTORY_COUNT = 5040

/** A name long enough to truncate in the tree and in a tab. */
export const LONG_FILE_NAME = "a-file-whose-name-goes-on-long-enough-to-be-cut-off-in-the-tree-and-in-its-tab.md"

/**
 * What the searches find in the demo (`SearchSessionFiles`,
 * `SearchSessionFileContents`): a file found by name in a folder of its
 * own (`docs claude`); more icons than a search by name answers (`icon`);
 * a line longer than a contents search answers whole, the match in its
 * middle (`thumbnail` in the minified script); a text longer than a
 * preview shows, with a line found only past its first 1 MiB (`checksum`),
 * and more lines with `thumbnail` than a contents search answers.
 */
export const SEARCH_DEMO = {
  agentsFile: "docs/agents/claude-code.md",
  iconsDirectory: "assets/icons",
  iconCount: 240,
  minified: "assets/app.min.js",
  table: "assets/thumbnails.csv",
  /** The table's last line holds it, past the first 1 MiB. */
  pastWord: "checksum",
} as const

/** The deepest file, under eight levels. */
export const DEEP_PATH = "src/lib/deep/a/b/c/d/e/f/innermost_module_with_a_long_name.rs"

const GO = `package server

import (
	"encoding/json"
	"net/http"
)

// Handler serves the thumbnails API.
type Handler struct {
	store Store
}

// ServeHTTP answers GET /thumbnails/{id} with the thumbnail's metadata.
func (h *Handler) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	thumb, err := h.store.Get(r.Context(), r.PathValue("id"))
	if err != nil {
		http.Error(w, err.Error(), http.StatusNotFound)
		return
	}
	_ = json.NewEncoder(w).Encode(thumb)
}
`

const RUST = `//! The innermost module: deep in the tree, to check indentation.

/// Adds one, saturating at the top.
pub fn bump(value: u32) -> u32 {
    value.saturating_add(1)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn saturates() {
        assert_eq!(bump(u32::MAX), u32::MAX);
    }
}
`

const README = `# thumbnailer

Makes thumbnails of uploaded images with **libvips**.

## Layout

- \`src/\`: the server and its helpers
- \`docs/\`: design notes
- \`logs/\`: build logs (long)

\`\`\`sh
go run ./cmd/thumbnailer --listen :8080
\`\`\`

| Size | ImageMagick | libvips |
| --- | ---: | ---: |
| 320 | 41 ms | 9 ms |
| 1280 | 302 ms | 72 ms |
`

const CI = `name: ci
on:
  push:
    branches: [main]
  pull_request:

jobs:
  test:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-go@v5
        with:
          go-version: "1.24"
      - run: go test ./...
`

const CARGO = `[package]
name = "thumbnailer-core"
version = "0.3.1"
edition = "2021"

[dependencies]
image = "0.25"
`

/** A text a little longer than a preview shows (1 MiB), so its preview is cut. */
function longLog(): Uint8Array<ArrayBuffer> {
  const lines: string[] = []
  let bytes = 0
  for (let i = 0; bytes < 1.3 * 1024 * 1024; i++) {
    const line = `2026-12-28T14:${String(Math.floor(i / 60) % 60).padStart(2, "0")}:${String(i % 60).padStart(2, "0")}Z [${i % 11 === 0 ? "WARN" : "INFO"}] thumbnail ${i}: 1280x720 in ${(i * 29) % 400} ms`
    lines.push(line)
    bytes += line.length + 1
  }
  return encoder.encode(lines.join("\n") + "\n")
}

/** Bytes that are no text: a font's signature and NUL bytes. */
function fontBytes(): Uint8Array<ArrayBuffer> {
  const bytes = new Uint8Array(18_432)
  bytes.set(encoder.encode("wOF2"))
  for (let i = 4; i < bytes.length; i++) bytes[i] = i % 5 === 0 ? 0 : (i * 97) % 256
  return bytes
}

const dir = (children: Record<string, DemoNode>, unreadable = false): DemoNode & { kind: "directory" } => ({
  kind: "directory",
  children,
  ...(unreadable ? { unreadable } : {}),
})
const file = (content: () => Uint8Array<ArrayBuffer>): DemoNode => ({ kind: "file", content })

/** A content made once, the first time it is read (a long one is read by every contents search). */
function once(make: () => Uint8Array<ArrayBuffer>): () => Uint8Array<ArrayBuffer> {
  let made: Uint8Array<ArrayBuffer> | null = null
  return () => (made ??= make())
}

const CLAUDE_CODE = `# Claude Code

How the thumbnailer runs Claude Code for its sessions.

- Sessions start in the repository's root.
- Claude Code reads \`CLAUDE.md\` first.
`

const CODEX = `# Codex

Codex runs with the same working directory as Claude Code.
`

function icons(): Record<string, DemoNode> {
  const out: Record<string, DemoNode> = {}
  for (let i = 0; i < SEARCH_DEMO.iconCount; i++) {
    out[`icon-${String(i).padStart(3, "0")}.svg`] = file(text(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><title>icon ${i}</title></svg>\n`))
  }
  return out
}

/** One line far longer than a contents search answers, `thumbnail` in its middle. */
function minified(): Uint8Array<ArrayBuffer> {
  const half = Array.from({ length: 80 }, (_, i) => `function f${i}(a){return a+${i}}`).join(";")
  return encoder.encode(`${half};var thumbnail=function(w,h){return [w,h]};${half}\n`)
}

/** A table longer than a preview shows (1 MiB), its last line the only one with the past word. */
function table(): Uint8Array<ArrayBuffer> {
  const lines = ["name,width,height,ms"]
  let bytes = lines[0]!.length + 1
  for (let i = 0; bytes < 1.2 * 1024 * 1024; i++) {
    const line = `thumbnail-${String(i).padStart(6, "0")}.webp,1280,720,${(i * 37) % 400}`
    lines.push(line)
    bytes += line.length + 1
  }
  lines.push(`${SEARCH_DEMO.pastWord},${lines.length - 1} rows`)
  return encoder.encode(`${lines.join("\n")}\n`)
}

function packages(): Record<string, DemoNode> {
  const out: Record<string, DemoNode> = {}
  for (let i = 0; i < LONG_DIRECTORY_COUNT; i++) {
    const name = `pkg-${String(i).padStart(3, "0")}`
    out[name] = dir({ "package.json": file(seeded(`${name}.json`)), "index.js": file(text(`module.exports = ${i}\n`)) })
  }
  out[".package-lock.json"] = file(text('{\n  "lockfileVersion": 3\n}\n'))
  return out
}

/** The home directory of the device's user, from a working directory under it (`/root` for any other). */
export function homeOf(cwd: string): string {
  return /^\/(?:home|Users)\/[^/]+/.exec(cwd)?.[0] ?? "/root"
}

/** A file outside the working directory the demo has: in the home directory. */
export const HOME_FILE = ".gitconfig"
/** One under `/etc`, readable. */
export const ETC_FILE = "/etc/hosts"
/** One the device's user can't read. */
export const UNREADABLE_FILE = "/etc/shadow"
/** One in the directory the demo's link `shared` leads to. */
export const SHARED_FILE = "/srv/shared/notes.txt"

/**
 * The working directory's links out of it, by name: to a directory a few
 * levels deep (with a link of its own, `latest`), to a file, to nothing,
 * to a directory its user can't read, to the working directory's parent,
 * and to a mount that doesn't answer.
 */
export const LINKS_OUT = {
  directory: "shared",
  file: "hosts",
  dangling: "old-build",
  unreadable: "ssl-private",
  ancestor: "workspace",
  hangs: "nfs",
} as const

/**
 * A directory of links out (vendored packages kept in a shared store),
 * each with a long text, more of them than one listing has room for the
 * texts of (2 MiB): the last long ones are listed without their target,
 * and resolve all the same (each leads to `/srv/shared`); a short one
 * after them still carries its own.
 */
export const MANY_LINKS = "vendor"
export const MANY_LINKS_COUNT = 560
/** Each one's text: 4,011 bytes. */
const LONG_LINK_TEXT = `/srv/shared${"/.".repeat(2000)}`

/** The last link of `vendor`, with a short text: it fits what the long ones left, and carries it. */
export const MANY_LINKS_SHORT = "store"

function manyLinks(): Record<string, DemoNode> {
  const out: Record<string, DemoNode> = {}
  for (let i = 0; i < MANY_LINKS_COUNT; i++) out[`pkg-${String(i).padStart(3, "0")}`] = { kind: "link", target: LONG_LINK_TEXT }
  out[MANY_LINKS_SHORT] = { kind: "link", target: "/srv/shared" }
  return out
}

/** The link inside the directory `shared` leads to, and where it leads (relative to that directory). */
export const SHARED_LINK = { name: "latest", target: "reports/2026/q4" } as const

const GITCONFIG = `[user]
	name = Demo User
	email = demo@example.com
[pull]
	rebase = true
[init]
	defaultBranch = main
`

const HOSTS = `127.0.0.1	localhost
::1	localhost ip6-localhost ip6-loopback
127.0.1.1	devbox
127.0.0.1	preview.circus.test
`

const summary = (quarter: string) =>
  text(`# Thumbnails, ${quarter}\n\n| Size | Median | p99 |\n| ---: | ---: | ---: |\n| 320 | 9 ms | 31 ms |\n| 1280 | 72 ms | 240 ms |\n`)

/** What the device has outside the working directory, by absolute path (`home` the device user's). */
function outsideNodes(home: string): Record<string, DemoNode> {
  return {
    [`${home}/${HOME_FILE}`]: file(text(GITCONFIG)),
    [ETC_FILE]: file(text(HOSTS)),
    [UNREADABLE_FILE]: { kind: "file", content: text("root:*:20000:0:99999:7:::\n"), unreadable: true },
    "/etc/ssl/private": dir({ "server.key": file(text("-----BEGIN PRIVATE KEY-----\n")) }, true),
    [SHARED_FILE]: file(text("Shared notes: the thumbnail sizes are 320, 640 and 1280.\n")),
    "/srv/shared/reports/2026/q3/summary.md": file(summary("Q3 2026")),
    "/srv/shared/reports/2026/q4/summary.md": file(summary("Q4 2026")),
    "/srv/shared/reports/2026/q4/sizes.csv": file(text("size,median_ms\n320,9\n1280,72\n")),
    [`/srv/shared/${SHARED_LINK.name}`]: { kind: "link", target: SHARED_LINK.target },
    "/mnt/nfs": { kind: "directory", children: {}, hangs: true },
  }
}

const components = (path: string) => path.split("/").filter((part) => part !== "")

/** Puts `node` at the absolute `path` of `root`, making the directories on the way; none inside `skip`. */
function place(root: DemoNode & { kind: "directory" }, path: string, node: DemoNode, skip?: string) {
  if (skip !== undefined && (path === skip || path.startsWith(`${skip}/`))) return
  const parts = components(path)
  let at = root
  for (const part of parts.slice(0, -1)) {
    const next = (at.children[part] ??= dir({}))
    if (next.kind !== "directory") return
    at = next
  }
  at.children[parts.at(-1)!] = node
}

/**
 * Where the device has a session's working directory: `cwd` when it is an
 * absolute `/`-separated path, else (a Windows path, say) a made-up one.
 */
export function deviceCwd(cwd: string): string {
  if (!cwd.startsWith("/")) return "/work"
  const clean = `/${components(cwd).join("/")}`
  return clean === "/" ? "/work" : clean
}

const devices = new Map<string, DemoNode & { kind: "directory" }>()

/** The device's file system of a session whose working directory is `cwd` (its root, `/`; built once per directory). */
export function deviceTree(cwd: string): DemoNode & { kind: "directory" } {
  const at = deviceCwd(cwd)
  let root = devices.get(at)
  if (!root) {
    root = { kind: "directory", children: {} }
    place(root, at, demoTree())
    for (const [path, node] of Object.entries(outsideNodes(homeOf(at)))) place(root, path, node, at)
    devices.set(at, root)
  }
  return root
}

let built: (DemoNode & { kind: "directory" }) | null = null

/** The demo working directory (built once, on first use). */
export function demoTree(): DemoNode & { kind: "directory" } {
  built ??= dir({
    ".git": dir({ HEAD: file(text("ref: refs/heads/main\n")), config: file(text("[core]\n\trepositoryformatversion = 0\n")) }),
    ".github": dir({ workflows: dir({ "ci.yml": file(text(CI)) }) }),
    ".vscode": dir({ "settings.json": file(text('{\n  "editor.formatOnSave": true\n}\n')) }),
    assets: dir({
      "logo.png": file(seeded("logo.png")),
      "Inter.woff2": file(fontBytes),
      icons: dir(icons()),
      "thumbnails.csv": file(once(table)),
      "app.min.js": file(once(minified)),
    }),
    docs: dir({
      agents: dir({ "claude-code.md": file(text(CLAUDE_CODE)), "codex.md": file(text(CODEX)) }),
      "architecture.md": file(seeded("architecture.md")),
      "design.md": file(text(README.replace("# thumbnailer", "# Design notes"))),
      [LONG_FILE_NAME]: file(seeded(LONG_FILE_NAME)),
    }),
    empty: dir({}),
    logs: dir({ "thumbnails.log": file(longLog) }),
    [LONG_DIRECTORY]: dir(packages()),
    private: dir({ "secrets.env": file(text("TOKEN=redacted\n")) }, true),
    src: dir({
      lib: dir({
        "thumbnail.py": file(seeded("thumbnail.py")),
        "hooks.ts": file(seeded("hooks.ts")),
        deep: dir({ a: dir({ b: dir({ c: dir({ d: dir({ e: dir({ f: dir({ "innermost_module_with_a_long_name.rs": file(text(RUST)) }) }) }) }) }) }) }),
      }),
      server: dir({ "handler.go": file(text(GO)), "handler_test.go": file(text(GO.replace("// Handler", "// Tests of Handler"))) }),
      "main.ts": file(seeded("main.ts")),
    }),
    tmp: dir({ "scratch.txt": { kind: "file", content: text("gone\n"), gone: true } }),
    ".env": file(text("LISTEN=:8080\nSTORE=./data\n")),
    ".gitignore": file(text("node_modules/\nlogs/\n.env\n")),
    "Cargo.toml": file(text(CARGO)),
    "README.md": file(text(README)),
    current: { kind: "link", target: "src" },
    "notes.md": { kind: "link", target: "docs/design.md" },
    "dangling-link": { kind: "link", target: "nowhere" },
    [LINKS_OUT.directory]: { kind: "link", target: "/srv/shared" },
    [LINKS_OUT.file]: { kind: "link", target: ETC_FILE },
    [LINKS_OUT.dangling]: { kind: "link", target: "/opt/build/output" },
    [LINKS_OUT.unreadable]: { kind: "link", target: "/etc/ssl/private" },
    [LINKS_OUT.ancestor]: { kind: "link", target: ".." },
    [LINKS_OUT.hangs]: { kind: "link", target: "/mnt/nfs" },
    [MANY_LINKS]: dir(manyLinks()),
    "thumbnailer.sock": { kind: "other" },
  })
  return built!
}
