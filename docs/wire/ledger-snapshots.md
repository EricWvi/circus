# Ledger snapshots on the daemon link

English | [中文](ledger-snapshots.zh.md)

## Session ledger snapshots

A main session has a plain directory on its device for each
repository enabled at creation. Ledger uses
`<work_root>/.circus/<session_name>/ledger/` and memory uses
`<work_root>/.circus/<session_name>/memory/`. The control plane persists
the device and the `SnapshotLocator` before preparing the snapshot.
Its work root is the absolute start directory, including a project
workspace when applicable. Its session name is immutable. The
control plane sends four device calls using that locator and the outer
session id `ledger-<session_id>` for both kinds.
The worker includes the ready Ledger path in its Ledger prompt. Agents
get their main session's ready paths with read-only access for file tools.

| Call | Operation |
| --- | --- |
| `prepare_ledger` | Install a snapshot in ordered chunks from the recorded base. A retry of an existing owned snapshot on that base can return READY immediately. Reset replaces the owned snapshot. |
| `collect_ledger` | Compare the tree with its manifest and return changed contents, deletions, reversions and problems. Omit bytes when the control plane supplied the same hash. Oversized collections leave the changeset unchanged. |
| `rebase_ledger` | Verify the known changes and expected file hashes, apply edits, then record the new base. A stale result causes a fresh collection and also reports the current manifest base when it exists. |
| `remove_ledger` | Remove the owned snapshot and its metadata using the stored binding, including after session deletion. |

A prepare chunk holds up to 4096 files and 8 MiB of content, excluding
Ledger's generated `INDEX.md`. With no main-line commit, the base is the
Git empty tree id. An empty Ledger preparation carries its generated
index. An empty memory preparation is one final chunk with zero files.
The control plane checks the device and locator binding on every call and
requires the READY path to match it.

The view is a main-line commit. After a session merge, the control plane
installs its complete main-line tree with whole-file edits made after
collection on top. The manifest's base names the exact installed tree,
which can differ from the view. A discard restores the changeset's base.
A clean ready snapshot syncs to the pinned head after a turn, when main
advances while the session is idle, or before an input-driven turn. An
open changeset freezes sync for its kind. The control plane collects
before syncing when the current view has not been collected or a turn
ended since its last collection.

The control plane checks both views and holds turn-starting inputs in
the `TakeInputs` transaction using the heads recorded in SQLite. A
publication after the check can leave the turn on its current view, as
when a publication lands just after turn start. With the device online
the turn waits for sync or for a collection to establish whether the
snapshot is clean. Already-delivered inputs can start a turn on the
previous view. An offline device allows the turn until a step has been
dispatched. A dispatched installation holds through backoff. Other sync
failures release the hold and retry at a later idle boundary. The status
reports an active sync as `APPLYING_SYNC`.

The control plane persists expected and target states, the bounded list
of note entries and the omitted count before dispatch. Large Ledger
installs use ordered requests of at most 4,096 edits and 8 MiB of content
per request, with
`INDEX.md` excluded from the content limit. Each checkpoint records the
exact manifest base and a write receipt for the edits the daemon applied.
Lost replies and stale installs are reconciled using `current_base_commit`,
the write receipt and a collection. Only the final install advances
the view. Held merge and sync notes coalesce by repository kind and
remain held after lease loss. They accompany the next turn starter.

Claude Code's worker denies file-writing tools from Explore and Plan
subagents. For agent sessions, it checks writes against the Ledger and
memory snapshots before granting permission. The remote check uses the
cleaned device path, while the local check also resolves symlinks for
existing paths. Remote agent reads within a snapshot available to the
current launch carry that snapshot as
`ReadRequest.allowed_root`, so the daemon verifies that the resolved
file stays within it. Bash retains its normal access.

### Daemon

**Layout.** Snapshot data lives at
`<work_root>/.circus/<session_name>/<ledger|memory>/`. The daemon creates
the layout below an existing work root and appends a wildcard `*` to
`.circus/.gitignore` when needed, preserving existing contents. Under the reserved `.circus/.snapshot-staging/`,
each snapshot key has its own directory for chunks, rebase recovery
files and the manifest's clock probe. In the daemon state directory
(`$XDG_STATE_HOME/circus/snapshots` or `$CIRCUS_HOME/state/snapshots`),
the key derived from the session ID and kind identifies the lock, durable
ownership record and manifest. The daemon resolves symlinked ancestors
of the state directory before opening the directory and its contents
without following symlinks.

The first prepare resolves the work root and records its real path.
Later calls refuse with `NOT_OWNED` if the locator now resolves to a
different path. The daemon opens the recorded path and layout through
pinned directory descriptors without following symlinks. It rechecks
device and inode before returning a snapshot path or removing data.
READY returns the path in the locator's original form. Durable directory
identity uses the inode and, on Linux ext4 and ZFS, the filesystem ID.
Other filesystems and macOS use the inode because their statfs IDs may be
absent or depend on the mount.
`PATH_CONFLICT` indicates a symlink or unexpected file in the layout.
`CROSS_DEVICE` indicates a mount crossing below the work root.
`WORK_ROOT_MISSING` indicates a missing work root. An existing target
without matching durable ownership is `NOT_OWNED`, even on reset or
removal. A locator that differs from the stored binding for the key is
`INVALID_REQUEST`. An unresolved state directory is
`STATE_DIR_UNKNOWN`. Windows snapshot calls are unsupported.

**Manifest.** JSON: for each base file its path, size, modification time
and inode change time in nanoseconds, inode and lowercase hex SHA-256, in
path order, plus the base commit and `written_at_ns`, a timestamp of the
snapshot's own file system taken from a probe file in staging, outside the snapshot. The daemon replaces
the manifest atomically with a synced temporary file and syncs its
directory. Collect and rebase require both the owned directory and its
manifest. An owned directory without a manifest is `ABSENT` for those
calls. A temporarily missing target leaves its manifest in state.
Explicit removal or a committed replacement clears the old manifest.
Directory syncs use `F_FULLFSYNC` where supported
on macOS.

**Ledger paths and content.** A path is relative, `/`-separated, valid UTF-8
without control characters, at most 4096 bytes, with no empty, `.` or `..`
segment and no segment over 255 bytes. Content is valid UTF-8 of at most
256 KiB, except the ledger's generated index, `INDEX.md` at the top (every
snapshot holds it; that of the empty ledger, base commit Git's empty tree,
is an empty table saying there are no decisions yet), which
may hold up to `MaxIndexBytes` (64 + 4096 × 2848 bytes, about 11 MiB: a
row per decision whose title's `<`, `>` and `&` take five bytes each) and
does not count toward a chunk's or a rebase's 8 MiB of content. Anything else, duplicate paths in one request, or a base commit
that is not 40 or 64 lowercase hex digits is `INVALID_REQUEST`. On macOS,
whose file systems usually take names differing in case or Unicode
normalization for one, two requested paths (or their directories) that
would be one name (canonical caseless matching) are `INVALID_REQUEST`
naming them, within a request, across a preparation's chunks, and for a
rebase's written paths against those already in the snapshot (a file an
edit deletes does not count, so a case-only rename works). Elsewhere such
names are prepared like any others, and the last chunk's check that the
file system holds exactly the requested paths catches a file system that
folds them anyway. The ledger's validation refuses such names in
changesets (a problem naming both paths), so a ledger written through
changesets holds none.

**Memory paths and content.** Memory has a flat directory of at most
200 regular UTF-8 files. Names match `[A-Za-z0-9._-]+\.md` and are unique
under ASCII case folding on every device. Each file can hold 64 KiB and
the whole tree can hold 2 MiB. `MEMORY.md` is an ordinary file. An empty
repository has zero files and uses Git's empty tree ID as its base.

**Preparation.** Chunks hold up to 4096 files and 8 MiB of content,
excluding the generated Ledger index. Chunk numbers advance from zero in
order. The last accepted chunk can be repeated. Other indices are
`INVALID_REQUEST` while a preparation is in progress. Staged files are
synced and installed without replacing an existing file. The last
chunk checks the combined tree, content and `total_files`. If valid,
the daemon durably records the staged directory identity and candidate
manifest, moves an owned target aside if resetting, and installs the
staged directory with an exclusive rename. It records an intent with a
random name before creating each staging directory. It publishes the
manifest after the install. If interrupted after the rename, a retry can publish
the recorded base while preserving subsequent edits as changes against
it. An owned snapshot with the requested base and no reset returns
`READY` after checking `.circus/.gitignore`. Replacing an owned snapshot
requires reset. Background maintenance processes stale owned staging at
most once an hour. It limits entries and time per run and resumes from its
directory cursor. It keeps rebase files that may contain uncollected edits.

**Collection.** The daemon compares the directory with the manifest as
git compares a work tree with its index (with `core.trustctime`, git's
default): a regular file whose size, modification time, inode change time
and inode equal its entry is unchanged and is not opened; any other file
is read and hashed, and so is every file whose modification time is not
earlier than `written_at_ns` (racy). The inode change time, which no one
can set, catches a same-size rewrite whose modification time was set back. Manifests
are taken once the file system clock has moved past the files written
(waiting at most 50 ms), so a fresh snapshot has no racy file. Dot files
are ordinary files. Directories are opened with `O_NOFOLLOW`; other
entries are examined without following them and regular files are opened
with `O_NOFOLLOW|O_NONBLOCK` and checked again on the descriptor, so a
symlink, FIFO, socket or device is a problem and is never opened. The
table gives the Ledger bounds. Collection of memory enforces the
memory file and tree limits.

| Bound | Beyond it |
| --- | --- |
| 8192 directory entries scanned | a problem of the whole snapshot (empty path), `too_large`, no changes, nothing reverted |
| 128 directory levels, 4096-byte paths | a problem at that path |
| 256 KiB per file, `MaxIndexBytes` for `INDEX.md` (reads stop one byte beyond) | a problem with the file's size |
| 4096 changes, deletions included | a problem of the whole snapshot, `too_large`, no changes |
| 8 MiB of changed content | `too_large`; every change has path, hash and size, `known` set, no content |
| 1024 problems | the first 1024 in path order |

Memory reports invalid names, case-fold collisions, non-regular entries,
subdirectories, files over 64 KiB and invalid UTF-8 as problems.
A tree over 200 files or 2 MiB yields a whole-snapshot problem and
`too_large`, with no changes or reversions.

Invalid UTF-8 content or names, and names with control characters, are
problems too. A base file at or below a problem path is not reported as
deleted. A change equal to its `known` entry (same SHA-256, or both
deleted) comes with `known` set and no content; `reverted` lists the known
paths that are no longer changed and are not problems. Every result made
while a manifest exists names its base commit in `current_base_commit`,
so the control plane reads the changes against the base they are relative
to.

**Rebase.** A rebase whose `base_commit` the manifest already records was
done by an earlier attempt whose answer was lost: it is `REBASED` when the
snapshot shows no change, and otherwise `STALE`; its edits are never
applied again, since any change since then (even one back to a file's
collected content) is the agent's. The result's `current_base_commit`
names the base the manifest records when the call ends, on every outcome
where a manifest exists: the request's `base_commit` when the snapshot is
on it, the kept base otherwise.

Otherwise `known` is the complete set of changes against the current
base that the control plane collected and merged. Before anything changes,
the daemon compares the snapshot with its manifest as a collection does
(hashes only) and requires, for every path, its collected state (its
`known` change, or the base's content for a path without one) or, on a
path with an edit, the edit's target (its content, or nothing for a
deletion); and every edit must find `expected_sha256` (empty: nothing at
the path) or its target. Any other state, and any problem a collection
would report (a symlink or other non-regular file, a file over its size limit,
invalid UTF-8, too many entries), is `STALE` and nothing changes: the
agent changed the snapshot after the collection the merge used, and
**a STALE rebase means "collect again"**, merge what is new and send the
rebase with the new `known`. Accepting an edit's target is what lets the
same request finish a rebase that stopped after some edits.

The daemon checks each file again immediately before applying its edit.
For memory, it runs deletions and size reductions before additions and
size increases. This keeps a partially applied rebase within the memory
limits. A file to replace or delete is first renamed into the snapshot's staging
directory. Its journal records the path and expected hash first. The daemon
hashes the moved file and restores it when the hash does not match. A new
file is written and synced in staging, then installed only where nothing
exists: `renameat2(RENAME_NOREPLACE)` on Linux, `renameatx_np(RENAME_EXCL)`
on macOS, else a hard link (which fails on an existing name) and an
unlink, else a check followed by a plain rename. So a file the agent
rewrote, deleted or created on an edit's path is never replaced or
removed: the rebase stops there with `STALE`, the edits before it stay
applied and the old manifest stays. The next collection reports the
agent's write (and the applied edits, as changes against the old base);
the same request sent again is `STALE`, as that path holds neither its
collected state nor its target; a rebase built from the new collection
finishes. What remains is a write through a descriptor the agent opened
before the file was renamed aside, landing in the moved file: before the
moved file is hashed, it is hashed with it and renamed back; after (within
microseconds of the moved file being discarded or replaced), it is lost,
as with any rename of a file someone holds open. Directories are synced
once, after all renames.

A daemon killed with a file aside leaves the journal, and the next
collection or rebase recovers it before anything else, never recreating
a directory the agent removed:

- the path is free: the file goes back;
- the path is taken (by the edit's target, or by the agent's newer file
  or directory): a file holding the expected content, which the control
  plane already has, is dropped; anything else is renamed beside it to
  `<name>.conflict-<first 12 hex digits of its SHA-256>`;
- a directory on the way is gone or is no longer a directory: the same,
  but the conflict file goes into the nearest directory that is still
  there;
- the journal cannot be read or parsed: the file goes to the snapshot's
  top as `recovered.conflict-<…>`.

A conflict file is an ordinary file of the snapshot: the agent sees it,
and the next collection reports it as an added file, which ledger
validation reports as a file that is not a decision, for the agent to
resolve. Nothing of the agent's is dropped, and memory uses a `.md` suffix for recovered conflict files.

Finally the daemon reads the whole directory into a new manifest with the
request's `base_commit`. That manifest must be exactly the merged view
(the base, then `known`, then the edits), else the answer is `STALE` with
the edits applied and the old manifest kept, so a file the agent wrote
while the rebase ran is collected next rather than made part of the base.
The manifest is written last: a crash before it leaves the old one, the
next collection reports the applied edits as changes against the old
base, and the same rebase sent again completes it.

**Removal.** The daemon removes the owned snapshot, its owned staging
and state records. The removal walk rechecks directory identities,
unlinks symlinks without following them and refuses mount crossings.
The result is `OUTCOME_REMOVED`, or `OUTCOME_ABSENT` when there was no
snapshot, staging or manifest. A missing work root returns
`OUTCOME_ABSENT` after clearing snapshot state under its lock.

**Concurrency and resources.** A non-blocking `flock` on
the per-key state lock serializes the calls on one snapshot (`BUSY` when
held). At most two calls across both kinds run at once per daemon.
`EACCES`/`EPERM` is `PERMISSION_DENIED`, `ENOSPC`/`EDQUOT` `NO_SPACE`, a
symlink or file in the way `PATH_CONFLICT`, anything else `IO`. One
collection holds at most 8 MiB of changed content plus one read buffer
(256 KiB, or about 11 MiB while the generated index is read), the manifest and the change and problem lists (a few megabytes for
a real ledger; with every path at 4096 bytes the bound is about 100 MiB).
A chunk holds its request (at most 8 MiB of content, plus the generated
index of up to about 11 MiB) and the last chunk
reads the staged files back one at a time. Disk holds one copy of the
repository per enabled main session and kind, with its manifest and a
staged copy during preparation or reset.

**Remote reads and memory index.** For a remote file read, the main
session's snapshot path can be used as `ReadRequest.allowed_root`. The
daemon applies the existing real-path containment check. Write and edit
calls use their own request's confinement. Memory-only loads skip the
[device Git snapshot](leases.md) with `skip_git`. When `project_context`
supplies `memory_dir`, the daemon reads only the regular file
`MEMORY.md` through descriptors without following symlinks or imports.
For an owned snapshot path in locator form, the daemon validates the
binding and opens the snapshot through its recorded real work root.
A durable index maps the hash of the locator path to its owner record.
The daemon records the index before creating ownership and removes it
after deleting ownership. An unverifiable binding produces `FAILED`.
Index readers share the snapshot lock and wait up to five seconds for
an exclusive snapshot operation, within the call deadline.
It returns `READ` with up to 64 KiB of original UTF-8 bytes and a
truncation flag, `ABSENT` for a missing index in an existing directory,
or `FAILED` for an invalid directory or unreadable index. The exact-name
check examines at most 4096 directory entries and reports `FAILED` if
the directory exceeds that bound. The environment and instruction files
are returned independently of the index outcome.

### Control plane

Preparation waits for a project's workspace to become ready. A workspace
readiness notification queues the session, and the periodic scan picks up
ready workspaces whose notification was missed.

The control plane collects ready snapshots after each main-session turn.
A successful problem-free memory collection publishes the entire
changeset automatically when its base still fast-forwards under the
repository lock. The normal rebase then updates the session's snapshot.
A non-fast-forward memory changeset waits for an integrator.

`Lease.ledger_path` and `Lease.memory_path` identify ready snapshots on the
session's device. An agent receives its main session's paths with
`snapshot_paths_read_only`. `GetLaunchEnv` supplies the effective memory
path at each Claude Code CLI start using the current setting and snapshot
readiness. A worker that submits `ProjectContextRequest.memory_dir` must
use the latest assigned path on the addressed device with a current
fenced lease. Remote agents may use an assigned snapshot as
`ReadRequest.allowed_root` on that device. The daemon checks real-path
containment for scoped reads.
