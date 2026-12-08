# Ledger

The Ledger is a project's record of decisions: Markdown files, one per
decision (`D<n>-<title>.md` with a `number: D<n>` front matter field), kept
in a bare Git repository per project with a generated `INDEX.md`. Agents
read and change it through a session's **ledger snapshot**, a copy on the
session's device; changes reach the main line only through **changesets**,
which a project's owner or an integrator merges. The Web UI shows it
read-only on `/p/<project>/ledger`.

Code: `internal/ledger` (repository and index), `internal/ledger/snapshot`
(local copies), `internal/controlplane/ledgersnaps` (session snapshots),
`internal/controlplane/ledgerslots` (write slots),
`internal/daemon/ledgersnap` (device calls) and `cmd/circus/ledger.go` (the
CLI). Protocol: `proto/circus/v1/ledger.proto` and
[wire.md, "Session ledger snapshots"](wire.md#session-ledger-snapshots).

## Storage and recovery

Each project with ledger entries has a bare Git repository at
`ledger/<project_id>.git` beside the SQLite database (`/data/circus/ledger/`
in the container). Back up these repositories with the rest of the data
volume. At startup the server rebuilds any stale SQLite ledger index from
the repository's main line and removes repositories for deleted projects.

A snapshot permits up to 4096 decision files of 256 KiB each, about 1 GiB of
uncompressed data plus the generated index. CommitMain scans the complete
submitted snapshot to validate and hash it. It reads prior bodies when
their blob hashes differ, reuses unchanged subtrees, streams new blobs one
at a time, and updates the changed index rows. The caller owns the input
bodies. Repository work uses bounded file buffers and metadata for up to
4096 decisions and their directory paths. Git objects and the SQLite
history index grow with recorded changes.

Each new Git object is compressed into a temporary file, fsynced and only
then renamed to its final name, and main moves only after the object
directories are fsynced. An object file that already exists but is not
reachable from the parent commit, for example one left by a crash, is
inflated and hashed before it is reused, and replaced when it is wrong. A
blob reused from the parent only has to exist and be nonempty, unless an
earlier read of it failed; then it is verified in full as well, so the
next commit that supplies its bytes repairs it.

On Linux amd64 with Go 1.26.4, a local run with 4096 files of about 256 KiB
each in 16 directories measured the following. Allocation is cumulative
within the operation. The peak RSS of the run with repeating text was
1.21 GiB, including the roughly 1 GiB of caller-owned input; the run with
random text peaked at 1.74 GiB because generating its input leaves garbage.

| Full-size workload | Time | Allocated |
| --- | ---: | ---: |
| Initial commit, repeating text | 3.95 s | 41 MiB |
| One changed body, repeating text | 0.92 s | 12 MiB |
| All bodies changed, repeating text | 6.27 s | 125 MiB |
| Initial commit, seeded random Base64 text | 17.66 s | 41 MiB |
| One changed body, seeded random Base64 text | 0.88 s | 12 MiB |
| All bodies changed, seeded random Base64 text | 25.53 s | 124 MiB |

Compression, fsync latency and directory depth affect wall time.

A rebuild replays main's first-parent line from Git before it writes to
SQLite, and spools 20 bytes per commit plus the encoded versions on
temporary disk. When the indexed head is on that line and at most 4096
versions follow it, one transaction keeps the indexed prefix and adds the
rest. Otherwise the index is replaced in transactions of at most 64 rows
each: the new rows are staged under a new generation, readers keep the
previous complete index until a final one-row update switches them over,
and the old rows are deleted in batches afterwards. Rows staged by an
install that failed are deleted right away, even when its request was
cancelled; rows left by a crash are deleted by the next commit or
replacement. Deleting a project, or a user with projects, first clears
its ledger index and deletes the rows in transactions of 64 rows, then
removes the project; rows written meanwhile are deleted the same way
first. These steps continue when the request ends. If the project
survives, for example because a session was created meanwhile, the next
read rebuilds its index from the repository. In the same local run,
replacing an index of 102,400 versions took 4.1 s while other store calls
waited at most 7 ms.

The server isolates unreadable repositories during startup. A read of such
a project returns an internal error and, once a retry delay has passed,
starts a check of the repository, so a transient error clears without a
restart. The check runs apart from the request, with a budget of ten
minutes, which covers rebuilding a long history. One check per project
and two in total run at a time, and the server stops them on shutdown. The delay starts at one
second and doubles after each failed or timed-out check, up to one minute.

The Web API serves up to four authenticated, decoded ledger requests at
once, at most two for one user: one user's clients that stop reading cannot
keep others out, though two users' clients together can. Each response is
bounded by its procedure, with a full listing capped at about 31 MiB of
encoded data. A body over a procedure's limit is refused without reading
the rest of it.

## Changesets

The ledger changes only through changesets (`LedgerChangesetService` in
`proto/circus/v1/ledger.proto`), which `circus ledger` drives with the
worker credential from `circus join`; the same credential exports it:

```sh
circus ledger open <project>             # prints the changeset id and its directory
# edit, add, move files in the directory with any tool
circus ledger check <changeset>          # problems, fast-forward, conflicts
circus ledger merge <changeset> [--commit <sha>] [--resolved <dir>]
circus ledger discard <changeset> --reason <text>
circus ledger list <project> [--state open|merged|discarded] [--session <id>]
circus ledger export <project> --dir <dir>  # prints the commit
```

`export` writes the files of the main line's head, the decisions in their
directories and the generated `INDEX.md`, to `--dir` with
`ReadMainLine`, which pages through a main-line commit like a changeset's
base. It creates no changeset. The read writes nothing on the server
itself, but like every ledger read it may start the project's background
recovery when the repository needs it (rebuilding a stale index,
recording an interrupted merge or archive), which does. The first page
fixes the commit and resolves a project name to its id; the later pages
name the project by that id, and their tokens bind them to the commit, so
a merge while it reads does not mix two trees. An empty ledger exports its
`INDEX.md` alone; a project deleted while it reads is not found.

The directory must not exist, and its parent must. The export is written
through the parent, opened once, to a new private directory
`.<dir>.export-*` beside it, whose files and directories are synced after
it takes the mode the umask gives a new directory; it is then renamed to
the directory with an exclusive rename (`renameat2` with
`RENAME_NOREPLACE` on Linux, `renameatx_np` with `RENAME_EXCL` on macOS),
which fails rather than replace anything that appeared there meanwhile; a
file system without one refuses the export. On a failure before that, only
the temporary directory is removed, relative to the parent, and the
directory is not created; if syncing the parent fails after the rename,
the export is in place but may not be durable, and the command says so. A
crash can leave a `.<dir>.export-*` directory behind, which is safe to
delete. Paths from the server are checked as for `open`, and must also
come in order and stay distinct on a case-insensitive,
normalization-insensitive file system, directories included; file systems
with further aliasing rules (exFAT, for one, drops trailing dots from
names) are not checked for. To refresh an existing copy, export to a new
directory and mirror it, for example with
`rsync -a --delete <export>/ <dir>/`.

`open` writes the main line's files to
`$XDG_STATE_HOME/circus/ledger/cli/<changeset>/` (under
`$CIRCUS_HOME/state` when that is set), or `--dir`, and a manifest of their
sizes, modification times, inodes and hashes beside it
(`<changeset>.manifest.json`), so `check` and `merge` find the changes by
the id alone and read only the files whose size, modification time or
inode changed (its inode change time included, as git does). Symlinks
and other non-regular files, files over 256 KiB and invalid UTF-8 are
never followed or sent: `check` prints them as `problem:` lines, and
`check` and `merge` stop with exit 3, as for the server's problems.
A new decision is `<dir>/D?<letters>-<title>.md` with `number: D?<letters>`
(one to four lowercase letters, unique in the changeset), and other changed
files may refer to it by that number. A merge gives new decisions the next
numbers, in the order a, b, …, z, aa, …, renames their files, and replaces
every reference `D?<letters>` without a letter, digit or underscore next to
it in every changed file. References to letters no new decision has are
kept, and `check` warns of them without stopping the merge. Inside
Markdown code (inline code spans and fenced code blocks, not indented code
blocks) `D?<letters>` is text, not a reference: it is never replaced,
warned of or counted. Merged files are written with the canonical front
matter, and every changed file's name is derived again from its title: a
title that refers to a new decision renames its file.

Each check replaces the changeset's content on the `changesets/<id>`
branch, committed with its opener as author on top of its base; a check
without changes removes the branch. A discarded changeset's branch moves to
`refs/discarded/<id>`, on a commit that records the reason. The worker
that opened a changeset may check, discard and merge it while it
fast-forwards: its base's tree is the main line head's tree, which for a
changeset opened here means its base is the head. Otherwise only a worker
with the integrator grant, set on the Web devices page, may merge it, even
when the main line changed other files only, and every file that both
changed after the base must be resolved: `check` writes the versions that
exist to `<changeset>.conflicts/<path>.base`, `.changeset` and `.main` in
the state directory above, whatever `--dir` is, and `merge --resolved
<dir>` sends `<dir>/<path>`, or removes the file for an empty
`<dir>/<path>.deleted`. When the conflicts' contents exceed what one
response carries (8 MiB), the check reports the rest without contents, and
`check` reads them with `ReadChangesetConflicts`, in pages, from the
changeset's branch and the main-line commit the check compared with. Each
page after the first is bound to the branch commit the first was read
from. When the main line moved meanwhile, or the changeset was checked
again between pages, it writes nothing for them and says to check again.
`merge --resolved` does not read them. A page reads the trees of the base,
the main line and the branch to find the conflicts, about 3.5 MiB at most,
and then the blobs of its own conflicts and at most one more, so a check
reads each conflicting file's versions about once: at the bounds, about
2 GiB of contents (a base and a main-line version of up to 256 KiB for each
of 4097 files, and 8 MiB of the changeset's), and with a binary client about
260 pages, about 0.9 GiB of trees. A JSON client, whose pages fill up to six
times faster with control characters, reads trees for up to about 1,500
pages, about 5 GiB. The merge validates the
resolutions like any change, checks everything again under the project's
lock and is one ordinary commit on the main line; a merge that would change
nothing, as when every conflict is resolved to the main line's version, is
refused like a changeset without changes. Merging a merged changeset again
returns the same result, and `circus ledger merge` of a merged changeset
prints its numbers again.

A merge records the commit it is about to publish, with the numbers it
assigned, before main moves. A merge interrupted after main moved is
recorded as merged by the next operation on the project, by reading it or
at startup, and one interrupted before is forgotten; an interrupted archive
is finished the same way. A changeset whose repair fails, as when one of
its objects is damaged, is logged and refuses its own operations until a
repair succeeds; the project's other changesets stay usable, since the main
line remains what later merges build on. Listing and getting it show the
state as recorded, with the reason in `repair_failure`; this covers a
discarded changeset whose archive cannot be finished too. Changeset rows are deleted with their project, after it and in
transactions of 64 rows; rows of a deleted project are never read, and
startup deletes any that a crash left.

A project has at most 64 open changesets of each kind. A check carries at most 8 MiB of
changed content in at most 8194 files, and a merge's resolutions as much
again. `LedgerChangesetService` admits up to four requests at once, two per
user, before reading their bodies, and of them at most three checks,
merges or conflict reads, one per user. One user's clients that stop
sending or reading hold only that user's share: keeping everyone else out
takes the clients of two users together (every request slot), or of three
(every check and merge slot). A refusal, of a credential or for want of a
slot, is answered at once and closes the connection, without waiting for
the request's body; after a request, the server waits at most a second
for any of its body the handler left unread. A refusal for want of a slot
carries the ErrorInfo reason `LEDGER_BUSY`; `circus ledger` then tries again
with jittered exponential backoff, from a quarter of a second up to five
seconds, for up to two minutes, and says once that it waits, so agents of
one user that check or merge at the same time take turns.
See [Memory](#memory) for the worst cases at these bounds.

## Session snapshots

A main session created while its project's Ledger setting is on gets a
copy at `<work_root>/.circus/<session_name>/ledger/` on its default device.
`work_root` is the session's absolute start directory and `session_name`
is its immutable name. The control plane stores both and the device
before the first prepare and reuses that binding for every call. The
daemon records the real work root separately when the start path has a
symlinked ancestor.
Agents receive their main session's ready snapshot paths as read-only
lease paths.
([Session ledger snapshots](wire.md#session-ledger-snapshots))

The control plane prepares it from the main
line's head when the preparation starts, sending the files in chunks of at
most 8 MiB (and half the message limit) and 4096 files, the generated
`INDEX.md` apart (up to about 11 MiB, the most 4096 decisions make). Every
snapshot holds `INDEX.md`, that of a project without decisions included:
the empty ledger (no commit yet) is its index alone, an empty table that
says the ledger has no decisions yet, so the agent never has to look for
it anywhere else. The session's first turn waits while the device is offline or the snapshot is
prepared, as for a workspace, and the worker gets the snapshot's path in
the lease (`Lease.ledger_path`) and tells the model about it. Agents receive
the main session's path and a shorter prompt that asks them to put proposed
Ledger decisions in their reply or an issue comment. In Claude Code, the
worker blocks file-writing tools for these snapshots in agent sessions and
for Explore and Plan subagents. Remote Claude agents can read the snapshot
even when it lies outside their own starting directory. A failure,
a daemon without the ledger calls or a revoked device included, leaves the
session without a ledger (`FAILED`). Sessions created before snapshots
existed have none.

After every turn the control plane collects the snapshot in the
background: the daemon compares it with its manifest and sends the
contents only of files that differ from what the control plane already
holds. The changes become the session's changeset, opened by the first
collection that finds any (at most one open per session and repository kind, no opener,
counted in the project's 64 open Ledger changesets); a collection is skipped when
a new turn has started and runs when that one ends, and one due while the
device is offline runs when it connects (the session's status shows
`collection_due` meanwhile, and the turn's end is announced as a
`KIND_LEDGER` event). Nothing changes a snapshot while a turn runs. At most
16 snapshot operations run at once, two per device; the others wait in a
queue that holds only session ids, and work that finds its device busy is
queued again when one of the device's operations ends. Work for an offline
device does nothing but a cheap check until the device connects; a revoked
device fails the snapshot. The check of a collection takes one of the
ledger write slots and waits for it rather than failing. Problems (a file
that is not a decision, a changed number, a removed decision, a symlink or
a file over 256 KiB, or two paths that differ only in case or Unicode
normalization, which are one name on macOS; ledger validation refuses
those in every changeset) are told to the agent in a note,
`ledger_problems`, which starts a turn when the session is idle; the same
set of problems is not told again. Each such note starts a turn without
the user, so after three of them in a row with no input of the user
between them, new problems are told only after the user's next input: an
agent that cannot fix its snapshot does not run on forever. The notes of a
merge and a discard (below) start no turn: they wait, pending, for the
next input that starts one (the user's message, an approval's retry or a
problems note) and reach the agent in that turn, before it: the worker
hands them to Claude Code to record without a model call of their own, so
the agent reads them with that input and answers both in one turn, and the
session view shows them right before that message. They do not count
towards the three. A turn the CLI starts by itself (a background task
ending) takes no input and so carries none of them. Held notes count towards
no bound of the session's open inputs, so they never keep the user's
messages or an approval's retry out; at most eight are held per session,
and one more folds them into a single note asking the agent to re-read
the relevant snapshots. If a lease is lost after
the CLI got the input a held note was taken with but not the note itself,
the note comes back as one that starts a turn: it can no longer go before
that input, so it goes as soon as possible. The reason an integrator gives
for a discard is quoted in the note as data (escaped, at most 300 bytes),
marked as not an instruction. A note is written in the transaction that records
what it tells, so it is given exactly when that is recorded, and it survives
a worker's restart or a lost lease like the user's inputs. A held note is never dropped silently: past the bound its text is
replaced, together with the other held notes', by the one summary note
above, which carries none of their details. A session takes notes before
the user's messages that arrived with them. On a lost lease, an input
counts as received when the transcript holds an entry with its id or the
`queued_command` attachment Claude Code writes for a message it absorbed
into a running turn (whose `source_uuid` is the input's id); such an input
is not given again.
The worker pushes ledger notes to the agent as ordinary user messages,
not as synthetic ones (which Claude Code marks as not coming from the
user), each starting with `[circus ledger]`; the system prompt's ledger
section tells the agent that such a message comes from circus's ledger
collector on the user's behalf.

The project's owner merges a session's changeset from the session page
(`LedgerService.MergeSessionLedger`) when it fast-forwards; the server
collects the snapshot first and refuses a merge while a turn runs, while
the device is offline after a turn ended, with problems, or for another
changeset than the one shown. Otherwise an integrator merges it with
`circus ledger merge`: `circus ledger list <project> --session <id>` lists
a session's changesets, and `check`, `merge` and `discard` take a session's
changeset by its id without a local copy (the server collects the snapshot,
or with the device offline uses the last collection and says so); only a
worker with the integrator grant may change a session's changeset.

After a merge the control plane builds the session's **view**: the
changeset's base with the merged files (new decisions renamed, their
references rewritten, conflicts as resolved), kept on `refs/sessions/<id>`
as a commit on top of the merge commit. The next changeset starts from the
view, so it fast-forwards until someone else merges, and the snapshot
never takes in others' changes. An integrator's merge or discard of a
session's changeset is refused (`TURN_RUNNING`) while a turn of the
session runs or is about to start (its worker took inputs for it), as the
owner's is, checked in the transaction that records the merge or the
discard; once it succeeds, the session's turns are
held until the snapshot follows, as for a preparation, the session's status
says so (`applying`), and a worker that keeps its lease takes no inputs
meanwhile and is not nudged to start a turn (the session is woken when the
hold ends). So between the merge's collection and the rebase only a
process the agent left running in the background, or a turn the Claude CLI
starts on its own (a subagent or background task finishing, which nothing
can hold back), can change the snapshot. The control plane collects the
snapshot and applies the merge's numbers to what the agent holds now
(`rebase_ledger`): a new decision whose temporary number the merge
assigned becomes `D<n>` where the agent left it, under its current title,
its references rewritten as the merge rewrote them, also when the agent
moved, retitled, revised or rewrote it after the collection the merge
used; other files keep the agent's content with the temporary references
replaced. A file stands for the merged decision only when it is at the
decision's collected path, or that path is gone and it is the only file
with the decision's temporary number; any other file with that number is
another new decision, which gets fresh letters while the merged file is
kept, and the agent is asked to check it; its references to the reused
letters stay, and are problems of the next changeset ("refers to D?a,
which no decision of this changeset has") until the agent resolves them. A merged new decision the agent
deleted is put back, since the ledger keeps every decision. When nothing
changed since that collection the snapshot is the view; otherwise its base
is a commit on top of the view holding those later changes, which then go
into the next changeset as changes of `D<n>` (never a second new
decision). The agent is told (`ledger_merged`) with one list of the
renames, what was put back and what to check, in its next turn.
Every rebase's base commit names exactly the files it installs, and is
recorded before it is sent; each collection and rebase answer names the
base the snapshot's manifest records (`current_base_commit`), so a
collection on that commit finds an attempt whose answer was lost
finished, and one on a base the control plane does not expect is collected
again relative to it rather than mixed with the old base. A rebase
refused as stale (the snapshot changed meanwhile) is planned again from a
new collection. Files a collection cannot take (a symlink, say) stop the
rebase: the agent is told, its turns are not held meanwhile, and the
rebase is tried again at the end of its next turn or after a backoff. A
rebase or reset the device keeps refusing (permissions, a full disk, a
file in the way, or a snapshot that keeps changing) is retried after a
backoff, and after three failed attempts in a row (about 15 seconds) is
recorded as a problem of the snapshot the same way, so a session is never
held without a word. A file the daemon could not put back
(`<name>.conflict-<hash>`) is collected as a file that is not a decision,
and the agent is told what to do with it. After an integrator discards a
session's changeset the snapshot is written again from the view, between
turns as well, and the agent told (`ledger_discarded`).

The Ledger merge note lists up to 100 affected paths in bytewise order
and gives the remaining count. It asks the agent to re-read files whose
merged contents or presence differ from what the session collected after
normal numbering, reference rewriting and canonical rendering. The full
list is recorded with the merge intent before main moves so the note can
be reconstructed after a restart or a lost reply.

## Project memory

Project memory is the shared Markdown that Claude Code's auto memory
reads and writes across sessions in one project. Its Git repository at
`memory/<project_id>.git` beside SQLite shares the Ledger changeset,
publication and recovery machinery. Its main line holds up to 200 flat
Markdown files, with at most 64 KiB per file and 2 MiB total. Names match
`[A-Za-z0-9._-]+\.md`, are at most 255 bytes and are distinct under ASCII
case folding. Files retain their original UTF-8 bytes. `MEMORY.md` can be
added, edited or removed like any other file.

**Auto memory** in project settings defaults to on and is independent of
**Ledger**. Main sessions created with it on get a snapshot at
`<work_root>/.circus/<session_name>/memory/`. The daemon ensures
`.circus/.gitignore` ignores the generated directories. Preparation
starts from the memory main line's head, or an empty tree before the
first commit. Agents have no snapshots of their own and receive their
main session's ready paths with read-only access for Claude Code's file
tools. Each Claude CLI start uses the current setting and the available
snapshot. A user's `settings.json` can override that launch behavior
through its `env` entries.
[Wire protocol](wire.md#session-ledger-snapshots)

The control plane collects both kinds after every main-session turn
using the same queue and write slots. It automatically publishes a
problem-free memory changeset in the session's name when its base tree
still equals main under the repository lock. Then it rebases the device
snapshot. A memory changeset with a different base tree stays open in full
for an integrator, even if its files are disjoint or both sides wrote the
same bytes. Identical file contents or a deletion on both sides need no
resolution during integration. One worker integrator grant covers both
Ledger and memory changesets. An automatic merge with no file edits
during rebase sends no reminder. Memory notes start with
`[circus memory]` and wait for the next input that starts a turn.

Use `circus ledger open|list|export --kind memory` to select the memory
repository. Exports send the repository kind in `ReadMainLine` on every
page. Changeset ids select their repository for check, base and
conflict reads, merge and discard. The read-only **Memory** page at
`/p/<project>/memory` lists files and their optional front matter fields.
It shows first-parent history and links to the originating session when
available. `MemoryService` retains the session ID after deletion and
returns an empty name. A history page token remains valid across server
restarts while its commit is on the main line's first-parent history.
The page remains available with Auto memory or Ledger turned off.

## Deleting sessions and projects

Deleting a session needs `discard_ledger_changes` when either snapshot
has an open changeset with changes. A due Ledger collection or a ready
Ledger snapshot with a running turn or live lease also requires the
flag. A due memory collection alone allows deletion, which may discard
edits that have yet to be collected. The sweep
discards open changesets and removes session Git refs after physical
deletion. It removes device snapshots when the device is reachable, for up
to 30 days. Deleting a project removes its Ledger and memory repositories.
A daemon without the snapshot calls permanently fails the affected
snapshot. The session continues without that snapshot.

## Memory

The worst cases of `LedgerChangesetService` at the bounds above, in memory
held at once:

| Request | Memory |
| --- | ---: |
| Check: request buffer 32 MiB (it grows by doubling, so about 48 MiB while the last 24 MiB body is read), message 13 MiB, file copies 8 MiB, base and main snapshots 14 MiB with the index read once (up to 12 MiB), conflict contents 8 MiB and their copies 8 MiB, response 21 MiB, object cache 4 MiB | ≈ 120 MiB |
| Merge: request buffer 32 MiB and message 13 MiB, resolutions 8 MiB, snapshots and index 26 MiB, changeset content 8 MiB, rewritten files 48 MiB (a reference of at least 4 bytes grows to at most 12), object cache 4 MiB | ≈ 140 MiB |
| A conflicts page: contents 8 MiB, or a single conflict alone up to 30.5 MiB (two versions of the generated index and an 8 MiB changeset file), their copies 30.5 MiB, the encoded page up to 70 MiB (six bytes per control character), which JSON encoding grows by doubling, so about 126 MiB while the last copy is made, the three file lists about 8 MiB, object cache 4 MiB: 30.5 + 30.5 + 126 + 8 + 4 | ≈ 199 MiB |
| A base or main-line page: files 8 MiB, or the generated index alone up to 12 MiB, their copies and the encoded page (the first main-line page given a project name also reads the user's project list, as open and list do) | ≈ 36 MiB |
| Open, discard, list, get | < 1 MiB |

The three write slots are the server's, shared with the session
snapshots, whose collections and rebases wait for one instead of
being refused. With every write slot held by a conflict read (3 × 199) the
four admitted requests can all be lighter ones, such as base or main-line
pages or a session changeset's check after its collection (4 × 36): the
service and the snapshots' engine work hold at most about 741 MiB. With
the four
requests of `LedgerService` (a full listing about 45 MiB each with its index
rows and message; a session's ledger about 95 MiB, of which at most two
run at once, see below) and the snapshot operations (1,072 MiB), the ledger
holds at most about 2,093 MiB before its queues. With the default
`GOGC=100` and no `GOMEMLIMIT`, the heap may grow to about twice the live
data before a collection, about 4.1 GiB for the ledger budget. A
process-wide `GOMEMLIMIT` includes the rest of the server as well.

The snapshot's memory: a collection holds the device's result (8 MiB of
contents, 4096 paths of up to 4 KiB with their hashes, 4096 reverted paths
and 1024 problems: about 46 MiB), a copy of its contents for the check
(8 MiB; the decoded result is dropped before the check) and the known
changes it sent (about 5 MiB); a rebase holds first such a collection
(its contents are dropped before the rebase is sent), then its request:
edits of at most 8 MiB plus the generated index (about 11 MiB; a larger
merge fails the snapshot) and the known changes, copied into the request
and encoded (about 48 MiB); a preparation holds one chunk, or the
generated index alone, and its copy in the request: at most about 67 MiB
for one operation, 1,072 MiB for 16. The engine work of a collection's
check (about 70 MiB) and of a rebase's plan (the view, about 106 MiB with
the index, and the agent's later changes renumbered, up to 8 MiB more:
about 114 MiB) runs in a write slot, below a conflict read's 199 MiB. `GetSessionLedger`
reads the changeset's base and its changed files one at a time (about
27 MiB) and answers with up to 4096 entries (titles cut to 512 bytes, their
control characters replaced, so JSON at most doubles them), the last
collection's problems and warnings and the merged changesets' numbers:
about 28 MiB of JSON at most, about 95 MiB with its message and the
encoding buffer's growth. At most two session ledger reads run at once,
one per user, within the four `LedgerService` requests.
