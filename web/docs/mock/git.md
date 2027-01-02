# Git

English | [中文](git.zh.md)

Part of [The Web UI's API mock](../mock.md).

The mock serves a session's repository (`GetSessionGitStatus`,
`GetSessionGitDiff`) behind the same client interface as the server
(`src/api/mock/session-git.ts`), from one demo of changes
(`src/api/mock/session-git-demo.ts`) made for each location (a session's
working directory) the first time it is read. What the Web UI does with it
is in [Changes](../design/changes.md). Like the rest of the mock, none of it
is in a server build.

## What it does as the server would

- The status has the head (`main`, tracking `origin/main`, 2 commits
  ahead), the three groups each sorted by path in byte order (of the
  paths' UTF-8, in every preset), at most 5,000
  files together (conflicts first, then staged, then unstaged), the counts
  whole and `truncated` when the lists hold fewer. A summary lists no file.
- A diff has the change as the status lists it, both sides, and the hunks
  as git cuts them with three lines of context (a side with no lines starts
  at the line before), none unless both sides are text or absent.
- It refuses, in the server's order: a malformed path or side
  (`GIT_INVALID_PATH`), a session that isn't the user's (`NOT_FOUND`), an
  agent's (`GIT_MAIN_SESSION_ONLY`), an archived session
  (`GIT_SESSION_ARCHIVED`), one whose device is offline
  (`GIT_DEVICE_OFFLINE`), one whose folder isn't ready
  (`GIT_FOLDER_NOT_READY`); then no git (`GIT_UNAVAILABLE`), a diff outside
  a repository (`GIT_NOT_REPOSITORY`; the status answers `repository:
  false`), and a path with no change on that side (`GIT_PATH_NOT_CHANGED`).
- Each read waits the mock's latency; the states panel's slow network
  switch delays its calls, as every call.

## The demo's changes

The working tree's side of a file the Files demo has is that file as the
Files tab reads it (see [Files](files.md)).

| Path | Group | What it shows |
| --- | --- | --- |
| `Cargo.toml` | staged | Added |
| `docs/agents/codex.md` | staged | Copied from `docs/agents/claude-code.md` |
| `docs/architecture.md` | staged | Renamed from `docs/overview.md`, with edits |
| `internal/store/store.go` | staged | Many lines, four hunks far apart: collapsed stretches between them |
| `src/lib/hooks.ts` | staged and unstaged | Staged, then changed again in the working tree |
| `src/legacy/old-client.ts` | staged | Deleted |
| `.github/workflows/ci.yml` | unstaged | Only its mode changed: no differences left |
| `README.md`, `src/main.ts`, `src/server/handler.go` | unstaged | Modified (two hunks in `README.md`) |
| `assets/logo.png`, `assets/Inter.woff2` | unstaged | Binary (modified, untracked) |
| `assets/thumbnails.csv` | unstaged | Larger than 1 MiB |
| `current` | unstaged | A file that became a link (`T`) |
| `notes.md` | unstaged | A link pointing elsewhere: its two targets |
| `scripts/build.bat` | unstaged | Only its line endings changed: CRLF before, LF now |
| `docs/windows.md` | unstaged | Its line endings changed (CRLF → LF) and a line too; a line long enough to scroll sideways or wrap, and a stretch that collapses |
| `vendor/protocol` | unstaged | A submodule: its two commits |
| `src/lib/thumbnail.py` | unstaged | Untracked |
| `tmp/scratch.txt` | unstaged | Deleted |
| `src/lib/flaky.ts` | unstaged | Listed, but its change is gone when its diff is read |
| `src/lib/deep/a/b/c/d/e/f/…rs`, `docs/a-file-whose-name-goes-on-…md` | unstaged | A deep path (one folded row in the tree), a long name |

## Presets

| Preset | What the repositories are |
| --- | --- |
| `gitclean` | Nothing changed |
| `gitnone` | No repository (the card disabled) |
| `gitmerge` | A merge under way: three files in conflict (both added, both modified, deleted by them) and two staged |
| `gitrebase` | A rebase under way on a detached head, one file in conflict |
| `gitdetached` | A detached head |
| `gitnoupstream` | A branch without an upstream |
| `gitdiverged` | 3 commits ahead of the upstream and 12 behind |
| `gitmany` | 5,210 more untracked files: the status is cut at 5,000 |
| `gitsubdir` | The session works in `app/` of a repository one level up: its changes under `app/`, and `go.work` and `docs/ops.md` outside it |
| `gitslow` | Every read takes four seconds |
| `gitfail` | Every read fails with the server's own failure |
| `nogit` | The devices have no git (`GIT_UNAVAILABLE`) |
| `gitunsafe` | Git refuses every repository: it belongs to another user on the device (`GIT_UNSAFE_REPOSITORY`) |

## The states panel

The entry `tabs.changes` (in the "Session: tab panel" category) shows the
card with its count (`card`), without one (`cardClean`), disabled
(`cardDisabled`, `cardNoGit`, `cardUnsafe`), the tab as a list and as a tree (`tree`), a
row's menu (`menu`), nothing changed (`clean`), no repository
(`notRepository`), no git (`noGit`), the repository refused (`unsafe`), a failing read (`failed`), a slow one
(`slow`), a merge (`merge`), a rebase (`rebase`), a detached head
(`detached`), no upstream (`noUpstream`), ahead and behind (`diverged`), the
cut at 5,000 (`many`) and a working directory in a subdirectory
(`subdirectory`). The entry `tabs.diff` shows `store.go` side by side in the
full view, inline chosen with the switch (`inline`), inline in the narrow
panel (`narrow`), the next change (`next`), the find box (`find`), and each
state: `added`, `deleted`, `untracked`, `renamed`, `copied`, `conflict`,
`lineEndings`, `lineEndingsToo`, long lines scrolled sideways (`longLines`)
and wrapped inline (`wrap`),
`binary`, `tooLarge`, `submodule`, `link`, `typeChanged`, `same`, `gone`,
`failed` and the repository refused (`unsafe`).
