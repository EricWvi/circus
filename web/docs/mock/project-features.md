# Issues, Remote mode, Ledgers, Memory, Library and Session attachments

English | [中文](project-features.zh.md)

Part of [The Web UI's API mock](../mock.md).

## Issues

Issues live in the tab's memory; without `?mock=team` every project has
none, so its issue list is empty. While a project's Ledger and issues are
off, reading its issues fails with `failed_precondition` ("issues are off
for this project"), as on the server; its issues are kept. `?mock=team` gives circus the team's
issues (`src/mock/issues.ts`, read by `src/api/mock/issues.ts` with the
server's filters, order, page tokens and refusals), opened by
`brave-otter` but for #7 and #8, with the team's agents as participants
(each links to its read-only session). Each has an owner, shown in its
list row and its header (linked to the session while it exists), or none;
owner changes show in the timeline as one-line entries:

| Issue | Type, priority | State | What it shows |
| --- | --- | --- | --- |
| #1 Review the worker protocol before v0.3 | task, P1 | open | The parent of #2 and #3 (one of two sub-issues closed); its body has references (`#2`, `#3`, `D3`, `D10`) and look-alikes that stay text (`#4` in code, a URL fragment, `&#6;`, `C#7`, a code block) |
| #2 A worker that lost its lease can still write events | bug, P0 | open | Depends on #4; a long Markdown comment from `opus-12-review` (a table, a code block, lists) |
| #3 Docs describe the current session states | task, P2 | closed | Its body starts with `## 总结`, as a closed issue's must |
| #4 Flaky end-to-end specs | bug, P1 | open | 60 comments from `e2e-flaky`, more than a page holds (50), from three days ago; then `brave-otter` handed it over to `quiet-heron` (on the second page) |
| #5 QUIC transport for the worker link | idea, P3 | open | `brave-otter` released it two days ago: no owner |
| #6 Benchmark the thumbnailer with libvips | task, P2 | open | `brave-otter` released it, then `quiet-heron` took over the unowned issue and commented |
| #7 Retry device jobs after a lost link | bug, P2 | open | Opened by `calm-finch`, a deleted session; `quiet-heron` took it over from `calm-finch` |
| #8 Clean up stale directories | idea, P3 | open | Opened and still owned by `calm-finch`: the owner has no session to link |

Owners: `brave-otter` has #1 to #3, `quiet-heron` #4, #6 and #7,
`calm-finch` #8, and #5 has none.

`brave-otter`'s summary of its agents names #1 to #4, so the references
in a chat message (links with a preview) show there too.

`?mock=manyissues` gives `palace` 70 issues (56 open, more than the list's
page of 50) opened by `calm-finch`, with no owner. The three updated last
show what the team's never do: #1 has no body, #2's body refers to #1 and
to `#99`, which doesn't exist, and #3's type and priority are unspecified
(values a newer server could send).

## Remote mode

In remote mode Claude Code runs on a worker and its file and shell tools
run on the user's device, as the `device` MCP server's tools
(`mcp__device__bash`, `_read`, `_write`, `_edit` and `_task_stop`) with the
native tools' inputs. The model calls them by the MCP name or by the
native name aliased to it, approvals always name the MCP tool, and their
results are MCP content blocks instead of the native tools' records.
`?mock=remote` adds `Remote demo: tidy up the screenshot importer` to
circus, on `eric-mbp`, in remote mode although that machine has a worker
(seeded sessions on such a machine are otherwise in local mode), for that
page load (`src/api/mock/sessions.ts`,
the `device` ending). Its second turn makes, by both names: a bash call
with a `cd` (its result carries Claude Code's `# Environment update`
block), a Read of a text file, a Read of an image (an image block and the
note naming where the worker saved it), an edit, a write and a bash call
that fails (a plain string result with `is_error`). Its third turn asks to
approve a `git push` of `mcp__device__bash`; approved, the retry runs as
`mcp__device__bash` too. The Web shows all of them as the native tools.

## Ledgers

Ledgers live in the tab's memory too (`src/api/mock/ledger.ts`, demo data in
`src/mock/ledger.ts`), rebuilt on every page load. `circus` has sixteen
decisions in a few directories (one nested), with history: one decision
edited many times (its history pages), one moved, one retitled, some with a
code commit. Its bodies use lists, tables, code, links (absolute, relative
and `mailto:`), raw HTML, an image, and references to existing and missing
decisions and to `palace#D1`. `palace` has two decisions and `toolbox` none.
A decision's history names each version's author and the session it came
from: the commits of `Which Vite version does web use?`, `Spike: QUIC
transport for the worker link` and `Fix flaky auth token refresh tests`
link to those sessions (their names are the authors), one by a session
deleted since keeps its name (`quiet-heron`) unlinked, and `import` and
`orchestrator` commits came from no session.
`?mock=stress` adds two decisions to `palace` for that page load: `Layout
torture` (long words, inline code, headings, links, deep lists and quotes,
footnotes) and `Large body` (about 250 KiB with some 25,000 references).
`?mock=ledgeredges` gives `toolbox` one decision (the summary's singular)
with 25 versions: the 20th newest, the last of the history's first page,
moved it and gave it a new title, so it says where it moved to and that
it was retitled until the next page brings the version before; one
version has neither an author nor a session ("not from a session").
`?mock=ledgeroff` turns `toolbox`'s Ledger and issues off, as its settings
would: a new tab's Ledger and Issues cards are gone and both pages say they are off.

A session's Ledger diff sends each side whole up to 256 KiB, and cuts a
longer one one byte past it, marked truncated, as the server does.
`?mock=ledgerstates` adds sessions whose snapshot is in each state the
session page shows (`src/api/mock/ledger-states.ts`, snapshots in
`session-ledger.ts`), each titled `Ledger demo: …` after what it shows:
being prepared; applying a merge, a discard and a sync (these four each
with one open change, since the header has the Ledger's button only for a
session that changed the Ledger); a collection due
(in toolbox on the offline `eric-win` too, so the merge waits for the
device); a deleted decision with deleted, changed and moved files; diffs
too big to show whole (a revision cut at 256 KiB a side, one with more
lines than a diff compares, one too different to compare in time); only
revisions (the merge assigns no numbers); three merges that lose a race
(just before them a collection opened another changeset, the main line
moved, or an integrator discarded the changes, so the merge is refused
with `CHANGESET_CHANGED`, `NOT_FAST_FORWARD` or `NO_CHANGES` once); and a
failed snapshot for each error but `permission_denied` (which `Fix flaky
auth token refresh tests` has).

## Memory

Project memory lives in the tab's memory too (`src/api/mock/memory.ts`,
demo data in `src/mock/memory.ts`), rebuilt on every page load; only an
import from a device writes it. `circus` has eight files and
thirty commits, so the history pages: a `MEMORY.md` index of about 240
lines (past the 200 lines sessions load), files with front matter of each
type (`user`, `feedback`, `project` in Chinese, `reference`), one without
front matter, one whose front matter can't be read, and
`untrusted-html.md`, whose raw HTML, image and links must not run, load or
link (but its link to `user_role.md` opens that file, as the index's links
to memory files do). Each commit has an author and a summary, as the
server writes them: the demo sessions (their names are the authors), a
session deleted since (its commits keep its name, `brisk-birch`, as the
author; the page doesn't link it), and one change a worker made
(`cloud-runner`, the worker that opened the changeset); `old_notes.md` was
added and later removed. `palace` has two files, imported from
`palace-builder` by Eric (the first commit, no session) and changed by a
session since. `toolbox` has none.

`circus` also has four memory changesets waiting for an integrator, which
the memory page lists: one whose base is the head (it fast-forwards) with
two problems, two behind the main line (one from the deleted session) and
one a worker opened (no session, never collected). The other projects
have none, so the page hides the list.

`?mock=memoryedges` gives `toolbox` only a `MEMORY.md`, which isn't
empty, so an import is refused (and the button checks it first). Its
current version has fewer than 200 lines but more than 25,000 characters
(the character limit); its first, a single line longer than that (the
partial line), was written on the main line by hand: no session, no
author and no summary. Two changesets wait: one from a session, not
collected yet, and one a worker opened.

### Importing from a device

The memory page's "Import from a device" is enabled while memory is empty
(as in `toolbox`, or a new project). Each location gets an id from its
project, device and path (`mockLocationId` in `src/api/mock/state.ts`), so
editing a location's device or path gives it another. The preview and the
import read the location's device (`src/api/mock/memory-import.ts`): an
offline device (`eric-win`) fails as offline, an unknown location id as
not in the project, and otherwise the native memory directory is
`<home>/.claude/projects/<key>/memory`, the key being the location's path
with every character but letters and digits replaced by `-` (the home is
`/home/eric`, `/Users/eric` on macOS). What the device finds there depends
on the first of these words in the location's path:

| Path contains | Outcome |
| --- | --- |
| `not-git` | not a Git repository (no native directory) |
| `no-memory` | the native directory doesn't exist |
| `unreadable` | the directory can't be read |
| `busy` | the daemon is busy with another scan |
| `io-error` | reading failed |
| `bad-request` | the daemon refuses the request (invalid request) |
| `too-many` | over the limit: 240 entries, 96 kB |
| `too-large` | over the limit: 150 entries, 2.4 MB |
| `timeout` | no answer: times out after three seconds |
| `nothing` | only files that are left out, so nothing to import |
| `no-index` | the demo files without `MEMORY.md` (a project's index is kept) |
| `changing` | the demo files, changed once after the first scan, so the first import after a preview is refused as changed |
| `slow` | the demo files, after two seconds |
| `racing` | the demo files, but a session merges a memory file while the first scan runs, so the preview says memory isn't empty |
| `rebound` | the location's binding changes during the scan (not in the project) |
| `single` | one file to import and one left out for a reason this Web doesn't know (the singular forms) |
| `mystery` | a failure code this Web doesn't know |

Any other path finds the demo native memory: `MEMORY.md` and four files
to import, and seven left out, one for each reason a file is skipped
(a name that isn't allowed, two names that differ only in case, a file
too large, one that isn't UTF-8, a link). A native name that differs from
a kept `MEMORY.md` only in case is left out too. The import is one commit
by the user (`Import native memory from <device>:<directory>`, no
session), with exactly the files the preview listed, and refuses as the
server does: `changed` when the head or the files differ from the
preview's, then `memory_not_empty`, then `nothing_to_import`. The page
offers the import only when the preview says memory is empty and lists
files, so the last two only answer an import it doesn't send (the
preview shows the same messages); `src/api/mock/memory.test.ts` covers
them. To try a word, add a location with it to `toolbox` in the project's
settings (on `devbox`), then import from it. Only the project's owner may
preview or import: anyone else is refused with `permission_denied`, and an
unknown project is `not_found`.

## Library

The Library (`/library`) lives in the tab's memory too
(`src/api/mock/library.ts`), rebuilt on every page load, and only in this
tab. The demo owner starts with ten files and two folders:
`project-archive` holds 301 files in nested directories (`docs/design/diagrams`,
`src/components/ui`, 150 icons under `assets/icons`, one page of entries), and
`design-mockups` six. `thumbnail.py` was saved from an attachment of
`Migrate thumbnailer to libvips` and `benchmarks.csv` from a session deleted
since, which the item list says. The usage counts the items, the transcripts of the
user's sessions (a size each session stands for, plus what it records here;
the read-only one is at its 256 MiB cap), the sessions' attachments (every
version, until cleared) and the folder uploads not yet committed, against a
20 GiB quota. Uploads take fake time, about 6 MiB a
second and at least two and a half seconds each, with progress as they go;
the mock keeps sizes, not contents, so a download is a short text file.
The mock refuses what the server refuses, naming the reason as the server
does (an ErrorInfo over Connect, the `Circus-Error-Reason` header over HTTP):
past the quota, a fifth upload request or a fifth open folder upload at
once, the 10000th item, a name or path against the rules. A folder upload
not committed expires 24 hours after it is created, or an hour after its
last file upload; leaving the page (or signing out) aborts this tab's
open ones at once. Words in a file's name (or in the last segment of a
folder file's path) play a failure:

- `fail`: the upload fails once part of the way through, with the server's
  message; Retry then succeeds;
- `busy`: refused as too many uploads at once, twice, so the client's own
  retry is refused too; Retry then succeeds;
- `diskfull`: refused as the server's disk being full, every time;
- `overloaded`: refused once as the server being busy (503); Retry then
  succeeds;
- `toolarge`: refused as larger than 2 GB, as the server finds a body that
  grew past it while it was read (the browser refuses a file it already
  knows is that large);
- `expire` (a folder's file): its folder upload expires as the file is
  sent, once; Retry declares the folder again and succeeds.

Previews (in the session page's tab panel) are typed from the content as
the server types them (`src/api/mock/library-content.ts`): an uploaded file
keeps what was sent; a demo file's content is made up from its name.
`notes.md` is Markdown with raw HTML (a script, an image with `onerror`)
and an external image, none of which may run or load; `build.log` is over
1 MiB, so its preview is cut; `screenshot 2026-11-30.png` and the
archive's PNGs are a small picture; `logo.svg` (and the archive's
`docs/design/diagrams/overview.svg`) is an SVG with a script, an `onload`
handler, a `foreignObject` and external loads, which must show only as a
picture; `thumbnail.py`, `.ts` and `.json` files are code;
`quarterly-report.pdf`, the `.gz`, `.parquet`, `.fig` and font files have
no preview (415).

`?mock=storagehigh` fills the demo owner's storage past 80 % and
`?mock=storagefull` past the quota, each with a `vm-backups` folder of large
files, for that page load. `?mock=manyitems` adds 60 older files (more
than a page of the list), `photo-dump` with 1,200 photos in its `raw`
directory (more than a page of a folder's entries), a folder of one file,
and `bench-results`, a folder saved from an attachment of
`Migrate thumbnailer to libvips`. `?mock=itemsfull` sets the item limit to the demo owner's item
count, so the next upload is refused as too many items. Over the quota, uploads are refused and every
session's next turn waits as storage full until an item, an upload or a
session is deleted and the usage is under the quota again.

## Session attachments

A main session's attachments live in the same tab's memory as the
Library (`src/api/mock/library.ts`), apart from its items. A file the
composer uploads becomes an attachment of the session (a pending one in a
new session's composer, which the session's first message takes, or
which goes after 24 hours); a Library item (or a file of a folder) chosen
there is copied as one. SendMessage checks the ids as the server does:
the session's own or pending ones, none cleared, repeated or over ten
(`invalid_argument` on `attachment_ids`), at most 1000 a session and 100
pending (`TOO_MANY_ATTACHMENTS`). As on the server, it takes the
attachments and records the input together at the end of the call, a step
after it was asked, so a read meanwhile doesn't find a pending attachment
in the session yet. The message's INPUT_ACCEPTED and USER name them. Every version counts against the quota until the attachment is
cleared; saving one to the Library makes a new item that names the
session; deleting the session deletes its attachments.

`?mock=attachments` adds `Benchmark the thumbnails` to circus
(`src/api/mock/attachments-demo.ts`), whose messages carry
`old-trace.json` (cleared since: it keeps its name and versions, but its
content can't be read), `dashboard.png` and the folder `fixtures`, and
whose replies link `report.md`, the model's attachment, in its three
versions.

