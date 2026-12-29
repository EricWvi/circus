# Files

English | [中文](files.zh.md)

Part of [The Web UI's API mock](../mock.md).

The mock serves a session's working directory (`ListSessionFiles` and the
file preview) behind the same client interface as the server
(`src/api/mock/session-files.ts`), from one made-up project that every
main session has under its own directory
(`src/api/mock/session-files-demo.ts`), and a few files of the device
outside it. What the Web UI does with it is in
[Files](../design/files.md). Like the rest of the mock, none of it is in a
server build.

## What it does as the server would

- A listing has directories first, then names in byte order, hidden
  entries included, and at most 5,000 entries, as the server's; past that
  it says it is cut.
  Its `root` is the session's directory.
- A listing stays inside the working directory: a link inside it is
  listed as what it points to, with `symlink` set; one that points out of
  it or to nothing is "other", and listing through a link that points out
  is refused (`FILES_OUTSIDE_ROOT`).
- A preview takes a relative path or an absolute one (lexically clean; a
  path inside the session's directory is the same file as its relative
  path), and isn't confined to the working directory: it follows links
  wherever they lead (`shared/notes.txt` reads `/srv/shared/notes.txt`).
  Outside the working directory it knows only the files below; anything
  else there is not found, as is a preview's path through a file
  (`README.md/x`, which a listing refuses as not a directory).
- It refuses, in the server's order, a malformed path or one over 4,096
  bytes (`FILES_INVALID_PATH`), a session that isn't the user's (not found,
  `NOT_FOUND`), an agent's (`FILES_MAIN_SESSION_ONLY`), an archived session
  (`FILES_SESSION_ARCHIVED`), one whose device is offline
  (`FILES_DEVICE_OFFLINE`), one whose folder isn't ready
  (`FILES_FOLDER_NOT_READY`), a path not there (`FILES_PATH_NOT_FOUND`), a
  listing of a file (`FILES_NOT_DIRECTORY`) and a directory or file its
  user can't read (`FILES_PERMISSION_DENIED`). A ninth device read in flight is
  refused at once (`FILES_BUSY`, HTTP 429 for a preview), as the server
  refuses a user's ninth.
- A preview is typed as the Library's (text up to 1 MiB, an image, 415, 413),
  with the file's whole size in `X-Circus-File-Size`; a directory or a
  special file is 415 without it. Refusals come as the HTTP endpoint's,
  with their reason in `Circus-Error-Reason`.
- The states panel's slow network switch delays its calls, as every call.

## The working directory

| Path | What it shows |
| --- | --- |
| `.git/`, `.github/workflows/ci.yml`, `.vscode/`, `.env`, `.gitignore` | Hidden entries |
| `README.md`, `docs/design.md`, `docs/architecture.md` | Markdown |
| `src/main.ts`, `src/lib/hooks.ts`, `src/lib/thumbnail.py`, `src/server/handler.go`, `Cargo.toml`, `ci.yml` | Code in a few languages |
| `src/lib/deep/a/b/c/d/e/f/innermost_module_with_a_long_name.rs` | A deep tree |
| `docs/a-file-whose-name-goes-on-…-in-its-tab.md` | A long name |
| `assets/logo.png` | An image |
| `assets/Inter.woff2` | A binary: no preview |
| `logs/thumbnails.log` | Text longer than a preview (1.3 MB): cut at 1 MiB |
| `node_modules/` | 5,041 entries: the listing is cut at 5,000 |
| `empty/` | An empty directory |
| `private/` | A directory its user can't read |
| `tmp/scratch.txt` | Listed, but deleted before it is read: gone |
| `current` → `src`, `notes.md` → `docs/design.md` | Links inside the working directory |
| `shared` → `/srv/shared`, `dangling-link` | Links out and to nothing: "other" |
| `thumbnailer.sock` | A socket: "other" |

## Outside the working directory

| Path | What it shows |
| --- | --- |
| `<home>/.gitconfig` (`<home>`: `/home/<user>` or `/Users/<user>` of the session's directory, else `/root`) | A file in the home directory |
| `/etc/hosts` | A file under `/etc` |
| `/etc/shadow` | A file its user can't read |
| `/srv/shared/notes.txt` | Where the link `shared` leads |
| `/`, `/etc`, `/srv`, `/srv/shared`, `<home>` | Directories: 415 |
| Anything else, such as `<home>/.config/missing.toml` | Not there |

Sessions on an offline device (toolbox's `dotfiles-go`), archived ones
(`archived-1` with the `archived` preset) and ones whose folder isn't ready
(the `workspaces` preset's `folders-slow-link`) are refused as the server
refuses them.

## Taking it offline

A script takes every device's file service offline, and back, with
`window.__circus_mock_files__.setOffline(true)` (`false` to bring it
back); the states panel's play does so through `setMockFilesOffline`, for
the line a Files tab shows when the device goes offline while it is open.
The devices themselves stay as they are.

## The states panel

The entry `tabs.files` (in the "Session: tab panel" category) shows the tree
collapsed, expanded deep, a directory that fails, one cut short, an empty
one, each kind of file's tab (Markdown, code, cut text, an image, no
preview, gone), the Files card disabled for each reason, the device going
offline while the tab is open, a file opened from a tool card (`fromCard`)
and one outside the working directory (`outside`), long names, and a phone.
Both of those send `file cards` (see [Sessions](sessions.md)), whose Read,
Edit and Write cards name files the mock has.
