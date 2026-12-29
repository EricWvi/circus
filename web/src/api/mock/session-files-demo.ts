// The working directory the mock's sessions have on their devices: one
// made-up project (the same for every session, under the session's own
// directory), with what the Files tab must show well: nested directories,
// hidden files, a directory longer than a listing (cut), Markdown, code in
// a few languages, an image, a binary, a text longer than a preview (cut),
// a link inside the working directory and one out of it, a socket, an
// empty directory, one the device's user can't read and a file deleted
// before it is read; and, outside the working directory, a file in the
// home directory, one under /etc, one the device's user can't read and
// the file the link out leads to. Contents are made up from the path when
// read.

import { seededContent } from "./library-content"

/** A node of the demo directory. */
export type DemoNode =
  | { kind: "directory"; children: Record<string, DemoNode>; unreadable?: boolean }
  /** `gone`: deleted before it is read; `unreadable`: the device's user may not read it. */
  | { kind: "file"; content: () => Uint8Array<ArrayBuffer>; gone?: boolean; unreadable?: boolean }
  /** A symbolic link to `target` (relative to the working directory); `outside`: it points out of it. */
  | { kind: "link"; target: string; outside?: boolean }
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

const dir = (children: Record<string, DemoNode>, unreadable = false): DemoNode => ({ kind: "directory", children, ...(unreadable ? { unreadable } : {}) })
const file = (content: () => Uint8Array<ArrayBuffer>): DemoNode => ({ kind: "file", content })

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
/** One the demo's link `shared` leads to. */
export const SHARED_FILE = "/srv/shared/notes.txt"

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

/**
 * What the device has outside the working directory (`cwd`) that the demo
 * knows, by absolute path: a few files (one the device's user can't read)
 * and the directories that hold them. Anything else outside is missing.
 */
export function outsideNode(cwd: string, path: string): Exclude<DemoNode, { kind: "link" }> | null {
  const home = homeOf(cwd)
  const files: Record<string, DemoNode & { kind: "file" }> = {
    [`${home}/${HOME_FILE}`]: { kind: "file", content: text(GITCONFIG) },
    [ETC_FILE]: { kind: "file", content: text(HOSTS) },
    [SHARED_FILE]: { kind: "file", content: text("Shared notes: the thumbnail sizes are 320, 640 and 1280.\n") },
  }
  const known = files[path]
  if (known) return known
  if (path === UNREADABLE_FILE) return { kind: "file", content: text("root:*:20000:0:99999:7:::\n"), unreadable: true }
  const directories = ["/", "/etc", "/srv", "/srv/shared", "/home", "/Users", home]
  return directories.includes(path) ? { kind: "directory", children: {} } : null
}

let built: DemoNode | null = null

/** The demo working directory (built once, on first use). */
export function demoTree(): DemoNode {
  built ??= dir({
    ".git": dir({ HEAD: file(text("ref: refs/heads/main\n")), config: file(text("[core]\n\trepositoryformatversion = 0\n")) }),
    ".github": dir({ workflows: dir({ "ci.yml": file(text(CI)) }) }),
    ".vscode": dir({ "settings.json": file(text('{\n  "editor.formatOnSave": true\n}\n')) }),
    assets: dir({
      "logo.png": file(seeded("logo.png")),
      "Inter.woff2": file(fontBytes),
    }),
    docs: dir({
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
    shared: { kind: "link", target: "/srv/shared", outside: true },
    "dangling-link": { kind: "link", target: "nowhere" },
    "thumbnailer.sock": { kind: "other" },
  })
  return built
}
