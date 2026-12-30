# Files

English | [中文](files.zh.md)

Part of [The Web UI's API mock](../mock.md).

The mock serves a session's working directory (`ListSessionFiles`, the
file preview, the two searches `SearchSessionFiles` and
`SearchSessionFileContents`, the download and
`SaveSessionFileAsAttachment`) behind the same client interface as the
server (`src/api/mock/session-files.ts`, the searches in
`src/api/mock/session-files-search.ts`), from one made-up project that every
main session has under its own directory
(`src/api/mock/session-files-demo.ts`), and a few files and directories
of the device outside it, which its links out lead to. What the Web UI does with it is in
[Files](../design/files.md). Like the rest of the mock, none of it is in a
server build.

## What it does as the server would

- A listing has directories first, then names in byte order, hidden
  entries included, and at most 5,000 entries, as the server's; past that
  it says it is cut.
  Its `root` is the session's directory.
- The device is one file system: the working directory at the session's
  directory, the files and directories below outside it. A path is
  resolved as the operating system resolves it, a listing's and a
  preview's alike: links are followed wherever they lead, a relative
  target from the link's directory, at most 40 links on one path (past
  that, a loop: not found).
- In a listing, a link inside the working directory whose text stays
  inside is listed as what it points to, with `symlink` set ("other" when
  it leads nowhere); one whose text leads out, and every link of a
  directory outside the working directory, is "link", without a size: its
  target isn't touched (a test asserts that listing the working directory
  reads nothing outside it). Every link has its text in `linkTarget`, up
  to 2 MiB of targets in one listing, in its order: a target that doesn't
  fit what is left is left out, and a shorter one after it may still fit,
  as the server's.
  Listing a link's path answers what it is: its listing, not a directory
  (a file), not found, not allowed, or, after two seconds, timed out.
- A preview takes a relative path or an absolute one (lexically clean; a
  path inside the session's directory is the same file as its relative
  path), and isn't confined to the working directory
  (`shared/notes.txt` reads `/srv/shared/notes.txt`). Outside the working
  directory it knows only what is below; anything else there is not
  found, as is a preview's path through a file (`README.md/x`, which a
  listing refuses as not a directory).
- It refuses, in the server's order, a malformed path or one over 4,096
  bytes (`FILES_INVALID_PATH`), a session that isn't the user's (not found,
  `NOT_FOUND`), an agent's (`FILES_MAIN_SESSION_ONLY`), an archived session
  (`FILES_SESSION_ARCHIVED`), one whose device is offline
  (`FILES_DEVICE_OFFLINE`), one whose folder isn't ready
  (`FILES_FOLDER_NOT_READY`), a path not there (`FILES_PATH_NOT_FOUND`), a
  listing of a file (`FILES_NOT_DIRECTORY`), a directory or file its
  user can't read (`FILES_PERMISSION_DENIED`) and a mount that doesn't
  answer (`FILES_TIMEOUT`, after two seconds). A ninth device read in flight is
  refused at once (`FILES_BUSY`, HTTP 429 for a preview), as the server
  refuses a user's ninth.
- A preview is typed as the Library's (text up to 1 MiB, an image, 415, 413),
  with the file's whole size in `X-Circus-File-Size`; a directory or a
  special file is 415 without it. Refusals come as the HTTP endpoint's,
  with their reason in `Circus-Error-Reason`.
- The states panel's slow network switch delays its calls, as every call.

## The searches

- Both walk the working directory as ripgrep does: recursively, without
  following links, skipping `.git` directories and what its `.gitignore`
  and `.ignore` skip (a name at any depth; a trailing slash for
  directories only; a path with a slash from the top): `node_modules/`,
  `logs/` and `.env` here. Hidden files are searched; directories its user
  can't read are skipped; a file listed but gone isn't there.
- By name: every whitespace-separated term a case-insensitive substring of
  the relative path; ranked as the device ranks (more terms in the file's
  name, then the terms in the order typed, then shorter, then byte order);
  at most 200, `truncated` past them. `docs claude` finds
  `docs/agents/claude-code.md` first.
- In the contents: text files only (no NUL byte, valid UTF-8), sorted by
  path, each matching line with its matches as UTF-16 offsets; Match case,
  Whole word (`\b` around the pattern) and a regular expression
  (JavaScript's, near enough to ripgrep's); at most 200 files and 2,000
  lines, `truncated` past them. A line over 512 bytes comes as the device
  sends it: 512 bytes centered on its first match, moved in to stay within
  the line, `cut`. A regular expression JavaScript can't compile is
  refused (`FILES_INVALID_QUERY`) with a message in ripgrep's form
  (`regex parse error: …`).
- The session's checks come first, in the listing's order; then an empty
  query, one longer than the device takes (256 bytes by name, 1,024 in
  the contents) or one with a line break or NUL (`FILES_INVALID_QUERY`).
- Each search waits twice the mock's latency first (none in tests); a
  canceled call stops (`canceled`); a newer search of the same session, of
  either kind, supersedes the one waiting (`FILES_SEARCH_SUPERSEDED`).
  Searches don't count among the device reads.
- Presets: `nosearch` takes ripgrep off the devices
  (`FILES_SEARCH_UNAVAILABLE`); `searchtimeout` makes every search time
  out after two seconds (`FILES_TIMEOUT`).

## Taking a file

- **The download** is a `data:` URL of the file's whole content (the mock
  serves no HTTP), made once per file and kept (the last 16); a path it
  can't read downloads empty.
- **The save** takes the path a preview takes and refuses as a preview
  does (the session's checks, a malformed path, gone, not allowed), and a
  path that isn't a regular file (`FILES_NOT_REGULAR`). Then the device
  "reads" the file for eight times the mock's latency (none in tests) and
  the file becomes a new user attachment of the session, named after the
  file, every time, even for the same name (the mock Library's
  `addDeviceFile`, which checks the attachments' room as an upload does:
  `TOO_MANY_ATTACHMENTS`, `STORAGE_FULL`). A device sends one file at a
  time: a second save while one runs is refused (`FILES_BUSY`).
- Presets: `saveslow` makes the device read for a minute (the save's
  pending state); `savetoolarge` refuses every save as too large
  (`FILES_TOO_LARGE`), `savechanged` as changed while read
  (`FILES_CHANGED`), `savebusy` as busy (`FILES_BUSY`).
- **A terminal in a directory**: the mock's CreateTerminal resolves
  `directory` on the same device (see [Terminals](terminals.md)).

## The working directory

| Path | What it shows |
| --- | --- |
| `.git/`, `.github/workflows/ci.yml`, `.vscode/`, `.env`, `.gitignore` | Hidden entries |
| `README.md`, `docs/design.md`, `docs/architecture.md` | Markdown |
| `docs/agents/claude-code.md`, `docs/agents/codex.md` | Found by name in a folder of their own (`docs claude`) |
| `assets/icons/icon-000.svg` … `icon-239.svg` | More files than a search by name answers (`icon`) |
| `assets/app.min.js` | One line far longer than a contents search answers whole, `thumbnail` in its middle: a cut line |
| `assets/thumbnails.csv` | Text longer than a preview (1.2 MB), with more `thumbnail` lines than a contents search answers, and `checksum` only on its last line, past the first 1 MiB |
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
| `dangling-link` → `nowhere` | A link inside to nothing: "other" |
| `shared` → `/srv/shared` | A link out to a directory a few levels deep, with a link of its own (`latest` → `reports/2026/q4`) |
| `hosts` → `/etc/hosts` | A link out to a file |
| `old-build` → `/opt/build/output` | A link out to nothing: not found |
| `ssl-private` → `/etc/ssl/private` | A link out to a directory its user can't read |
| `workspace` → `..` | A link out to the working directory's parent, which holds the working directory again: as deep as it is pressed |
| `nfs` → `/mnt/nfs` | A link out to a mount that doesn't answer: timed out |
| `vendor/pkg-000` … `pkg-559` → `/srv/shared/./././…`, `vendor/store` → `/srv/shared` | 560 links out with texts of 4,011 bytes: the last ones don't fit the listing's 2 MiB of targets and have none (they resolve all the same); the short `store` after them still has its own |
| `thumbnailer.sock` | A socket: "other" |

## Outside the working directory

| Path | What it shows |
| --- | --- |
| `<home>/.gitconfig` (`<home>`: `/home/<user>` or `/Users/<user>` of the session's directory, else `/root`) | A file in the home directory |
| `/etc/hosts` | A file under `/etc` |
| `/etc/shadow` | A file its user can't read |
| `/etc/ssl/private/` | A directory its user can't read |
| `/srv/shared/notes.txt`, `/srv/shared/reports/2026/q3/summary.md`, `/srv/shared/reports/2026/q4/summary.md`, `/srv/shared/reports/2026/q4/sizes.csv`, `/srv/shared/latest` → `reports/2026/q4` | Where the link `shared` leads |
| `/mnt/nfs/` | A mount that doesn't answer: any read of it times out |
| The directories above, and those of the session's directory (`/`, `/etc`, `/srv/shared`, `<home>`, the session directory's parent) | Directories: 415 |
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
and one outside the working directory (`outside`), links out of the
working directory not found out yet (`linkOut`), `shared` opened as a
folder with its `latest` (`linkDirectory`), `hosts` opened as a file
(`linkFile`), `old-build`, `ssl-private` and `nfs` failing (`linkFailed`),
long names, and a phone; and the search: on (`search`), by name
(`searchFiles`, `searchFilesMore`), in the contents (`searchContent`,
`searchContentCut`), nothing found (`searchNone`), an invalid pattern
(`searchInvalid`), too long (`searchTooLong`), without ripgrep
(`searchUnavailable`, the `nosearch` preset), timed out (`searchTimeout`,
the `searchtimeout` preset), a file opened at a line (`searchLine`) and a
line past what is shown (`searchLinePast`); and taking a file: a file's
and a folder's menu (`rowMenu`, `rowMenuDirectory`), a terminal opened in
`src/lib` (`openInTerminal`), Save as attachment and Download on a file
without a preview (`take`), a save running (`saving`, the `saveslow`
preset), done (`saved`) and failed (`saveFailed`, the `savechanged`
preset).
`fromCard` and `outside` send `file cards` (see [Sessions](sessions.md)), whose Read,
Edit and Write cards name files the mock has.
