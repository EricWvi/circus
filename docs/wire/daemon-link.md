# Daemon link operations

English | [中文](daemon-link.zh.md)

## Foreground Bash output

Whenever a `WatchSession` stream opens, the control plane sends
`CallOutputWanted` with `wanted = true` for each running foreground Bash call
in that session. It also sends it just after dispatching a new foreground
call while the session has watchers. The last stream to close sets
`wanted = false` on the remaining calls. Interest ends on disconnect.
A query on reconnect identifies a running command by `CallStatus.foreground_bash`
so the control plane can request output again.

The daemon samples the combined stdout and stderr file immediately on request
and then every 500 ms. It sends a `CallOutput` when the output changes or
a new watcher requests the current tail. Even on repeated requests, the
daemon sends at most one report per command every 500 ms.
Both messages use the Data class and the ordering key `call/<call_id>`.
Each report carries the call ID, the last at most 8 KiB of UTF-8 text in
`output`, the full byte count in `total_bytes` and a `truncated` flag.
A result supersedes any queued preview. Moving the call to the background
also stops sampling.

The control plane uses the submission's session and tool-use IDs to publish
[TOOL_OUTPUT](turns.md) directly to watchers. It ignores late reports and
reports from another connection. It never stores, logs or forwards the
preview to the worker.

## Native Codex tunnels on daemon links

The control plane orders `OpenCodexTunnel` for its authenticated device and
identifies the worker and boot. The daemon checks the device ID, tunnel ID and
manifest and returns one typed `CodexTunnelOpenResult`. It shares a verified
install between opens for the same version and artifact, with at most two
downloads in flight. The registry URL is set by the daemon. Downloads are
limited to 512 MiB compressed, 1 GiB decompressed and 4096 tar entries. The
daemon checks SRI before atomically publishing the executable and artifact
identity. The download idle timeout is 60 seconds and the absolute open
deadline is 30 minutes. Daemon startup clears staging left by interrupted
installs. A cache hit checks that the executable is still a regular
executable file. Expired versions are renamed out of the cache before
their files are deleted.

One `codex exec-server --listen stdio` runs per worker and device. The daemon
holds the process slot through cleanup and caps pending, live and retained
slots at 64 per device, with at most 16 bound or opening on one link. The
executor inherits the daemon environment and runs in its own session in the
user's home. The daemon logs stderr and retains its last 64 KiB. A terminal
close closes stdin and allows two seconds for exit. On Linux the daemon's
exec-guard adopts orphaned descendants, including commands in separate
sessions. The guard sends TERM, allows two seconds for exit, then kills
and reaps remaining descendants. On macOS the daemon signals the process
group, session groups, and descendants it finds at close. A process that
daemonizes itself and leaves the session and parent tree can escape on
macOS. The process exit close carries the native signal or exit code,
including zero.

The daemon removes LF and an optional CR from stdout lines and adds one LF
on stdin. Each UTF-8 JSON object can occupy up to 64 MiB and is split into
nonempty data fragments of up to 192 KiB. `end_of_message` marks the last
fragment. End-to-end sequence numbers are contiguous, and cumulative Acks
cover retained partial input or complete messages written to stdin. The daemon
keeps at most 8 MiB or 64 unacknowledged frames, stops reading stdout at the
window limit, and needs one control-plane credit per outgoing data frame.

The daemon reserves space for credited frames when it admits the binding.
If it cannot decode an Open within the receive budget, it returns a compact
refusal through the tunnel control allowance outside the liveness reserve.
The worker link preserves the operation's request ID for the same refusal.

A lost link or `CodexTunnelSuspended` fences the binding and resets its credit.
The daemon retains a running process and its stream for two minutes.
Opening while an install is pending keeps the original open deadline.
A cursor-bearing reopen from the original worker boot reclaims confirmed
frames and wakes a stdout reader blocked on the full window. It replays
the remaining frames before newly staged output. A successful Opened write
or a subsequent frame from that binding clears the suspension deadline. Already accepted input
survives the rebind, including partial messages. `NO_LEASES` or `LEASE_ENDED`
retains the process idle for ten minutes, with the earlier suspension
deadline taking precedence if already suspended. Terminal closes end the
stream, and a later cursor-bearing reopen returns `STATE_LOST`.

## Device queries on daemon links

`DaemonDownlink.device_query` asks the daemon for read-only information
outside the device call path. The control plane gives each query a fresh
`request_id` and tracks at most 16 on the current connection. It drops
unmatched results, removes requests on cancellation or after 10 seconds
without a valid response or preview chunk (35 seconds for searches),
and fails pending requests as soon as the link closes or is superseded.
Queries have no persistent state, boot ID, resend or deduplication.

`DaemonUplink.device_query_result` echoes the ID and carries either a
query error or the result for the requested query kind. An ID outside
1–128 bytes of `[A-Za-z0-9_-]` gets `CODE_INVALID` with an empty ID. A
missing or unknown query type gets `CODE_UNSUPPORTED`. The daemon runs
up to four concurrent queries excluding searches and answers
additional queries with `CODE_BUSY`. During shutdown it uses `CODE_SHUTTING_DOWN`
while the link can still send. An empty or mismatched outcome fails the
pending request. The Web API shares eight in-flight slots per user across
`MachineService.ListDirectory`, `MachineService.GetGitRemote`, session file
listings, previews and session Git reads. File searches have a separate allowance of eight
distinct sessions per user. Both search kinds share that allowance.

### Session Git changes

`session_git_status` and `session_git_diff` both require
`device_query.session_git`. At handshake the control plane disables this
feature if the negotiated message or transmission capacity is below
2.25 MiB. This fits two full text sides and the first batch of hunks,
and leaves room for 5,000 long renames within 20 messages. The daemon
also needs that much local queue space to advertise the feature.
The control plane supplies the session's
absolute working directory as `root`. `SessionGitStatusQuery` adds
`summary_only`. `SessionGitDiffQuery` adds a repository-relative `path`
and `side`. Both share the four device slots and the five-second budget.
The five seconds cover reading and starting each result part. The control
plane waits ten seconds in all and sends `CancelDeviceQuery` on cancellation
or timeout. When a read expires or is canceled, the daemon stops the Git
process group, releases the slot without waiting for the socket, and skips
parts that have not started. Once the first frame starts, the link finishes
that part under its ordinary write limits. The control plane drops late
or incomplete results.

The results carry `GetSessionGitStatusResponse` or
`GetSessionGitDiffResponse` directly. A large result uses consecutive
messages with the same request ID and kind. `git_part` starts at zero
and increments by one. Each nonfinal message sets `git_more`. Append
the three lists or the hunks in order. Missing, duplicate or out-of-order
parts and metadata after the first part fail the request. Each message
fits the negotiated size, the 4 MiB query limit and the 8192-node limit. The receiver allows at most 20 messages and 42 MiB per read.
An error discards partial data.

`CODE_GIT_INVALID_PATH`, `CODE_GIT_UNAVAILABLE`, `CODE_GIT_NOT_REPOSITORY`,
`CODE_GIT_PATH_NOT_CHANGED` and `CODE_GIT_TIMEOUT` give the corresponding
[Web API reasons](../web-api.md#session-git-changes). When Git refuses
the checkout because of ownership, both reads return
`CODE_GIT_UNSAFE_REPOSITORY`. The Web API reports `FAILED_PRECONDITION`
with `GIT_UNSAFE_REPOSITORY`. Unexpected Git, parsing and file errors use `CODE_GIT_IO` and surface as `INTERNAL`.
Git diagnostics stay on the device. There are no write queries.

### Session files

`list_session_files` and `preview_session_file` require the respective
Hello features `device_query.list_session_files` and
`device_query.preview_session_file`. Both carry a `SessionFileQuery` with
the absolute working directory in `root` and the requested `path`, each
at most 4096 UTF-8 bytes without NUL. An empty path names the working
directory. Paths have no empty names, `.` or `..` components.

Listings require a relative path. The daemon walks it from the pinned
working directory. An absolute link may spell the root with the supplied
or resolved path. The daemon strips a matching prefix at a component
boundary. When a link would leave the root, the daemon reserves outside
capacity before touching the target and lets the OS follow the path.
A file returns `CODE_FILES_NOT_DIRECTORY`, a missing target or loop
`CODE_FILES_NOT_FOUND`, and denied access `CODE_FILES_PERMISSION_DENIED`.

For each entry the daemon checks the entry itself with `lstat` semantics.
It sets `symlink` and copies the link's own text to `link_target` (up to
4096 bytes, empty for invalid UTF-8). Inside the root it follows links
until a target's spelling leaves the root. It reports `LINK` without
probing that target, even if a later link might lead back inside. In an
outside directory every symbolic link is `LINK`. A link that stays inside
takes the target's kind, or `OTHER` if broken, looping or over 40 links.
Only `FILE` has `size_bytes`.

The daemon reads up to 20,000 names in batches of 256 and returns at most
5,000 entries in [Files order](../features/files.md#limits). In that
order, the daemon includes up to 2 MiB of `link_target` text in total.
If a target would exceed the remaining budget, its field stays empty and
later entries can use the remaining bytes. The daemon sends one
`ListSessionFilesResponse` in a single query result within the 4 MiB
envelope limit. The gateway waits up to ten seconds for that result.

Browser downloads and saves use [attachment transfers](#attachment-transfers-on-the-daemon-link) and take no device query slot.

For previews, a leading `/` in `path` selects an absolute device path.
Otherwise the path is relative to `root`. The OS follows links in either
form, including links outside the working directory. A missing component,
a loop or a chain exceeding the OS limit returns `CODE_FILES_NOT_FOUND`.
Only regular files can be read. Directories and special files return
`CODE_FILES_NOT_REGULAR`.

A preview returns one or more `SessionFilePreview` results with the same
request ID and file size. For Linux procfs and sysfs, the size is the
number of bytes read, capped at one byte beyond the type's limit.
Each chunk carries a byte offset starting at
zero and up to 192 KiB of data. A chunk with `more` set must be full.
Only an empty file has a zero-length chunk. The daemon waits for each
socket write before sending the next chunk on the same ordering key.
The gateway rejects gaps, overlaps, size changes and totals above 20 MiB.
It assembles the bytes in memory for the Web API to type. An error,
timeout or link loss discards incomplete previews. Each valid nonfinal
chunk renews the gateway's ten-second wait. The entire preview query
expires five minutes after it starts, even if data is still arriving.

Both operations allow five seconds for filesystem work. A blocked syscall
keeps its slot until it returns. All previews and listings that leave the
working directory together occupy at most three of the four device query
slots. The daemon allows five seconds for each preview chunk's socket
write. Failures use `DeviceQueryError` with the `CODE_FILES_` codes in
`daemon_link.proto` or a common query error.

`search_session_files` and `search_session_file_contents` require the
Hello features `device_query.search_session_files` and
`device_query.search_session_file_contents` respectively. Each carries
the absolute `root` and the corresponding Web API `request` including
`session_id`. The daemon returns one [search response](../web-api.md#session-files)
or a query error. `CODE_FILES_INVALID_QUERY` carries ripgrep's diagnostic
for a pattern it cannot compile. Failure to find or start ripgrep gives
`CODE_FILES_SEARCH_UNAVAILABLE`.

Searches use no device query slot. The newest search for a session stops
the previous one with `CODE_FILES_SEARCH_SUPERSEDED`. A replacement reuses
the session's slot even at capacity. Once the gateway queues it, the
gateway completes the old request as superseded and reuses its place
among the 16 pending queries. The daemon waits for the old process to
exit before starting the new one. At 30 seconds the
daemon stops ripgrep and returns what it has with `truncated` set. The
gateway waits 35 seconds. On browser cancellation or gateway timeout it
sends `cancel_device_query` on the original link with the same `request_id`
and ordering key. The daemon stops that search without replying and
ignores unknown IDs. Disconnect and shutdown also stop searches.

### Directory picker and Git remote

Directory listings resolve empty paths, `~`, and `~/...` using the
daemon user's home. Other paths must be absolute. Paths must be valid
UTF-8, with up to 4096 bytes and no NUL. Results carry the lexically
cleaned path and parent, preserving symlinks in the path. At the root,
the parent is empty. The home is also lexically cleaned. An unknown, relative or
non-UTF-8 home is empty, and paths that need it return
`DIRECTORY_ERROR_INVALID_PATH`.

Listings include subdirectories and symbolic links whose targets are
directories or could not be checked within the probe budget. Dot-prefixed
names are included on request. Names that are not valid UTF-8 count toward
the 20000 raw entries but are omitted from the result. The daemon sorts
directories by name in byte order and returns up to 1000. It uses a
one-entry lookahead to set `truncated` only if more raw entries exist or
it omits entries at the result cap.

Path and filesystem failures are carried in `ListDirectoryResult.error`.
If reading the listed directory has not returned after five seconds, the
daemon replies with `DIRECTORY_ERROR_TIMEOUT`. The blocked directory read
holds its query slot until it returns, including across reconnects.

After reading the directory, the daemon checks symlink targets and
`.git` markers on a best-effort basis using a separate pool of 16
probe slots. Each query can probe until two seconds from its start or
one second before its query deadline, whichever is earlier. If time
runs out or no probe slot is free, it returns the listing with the
markers it has. Unchecked entries get `git_repository = false` and
unchecked symlinks keep `symlink = true`, so a listed symlink may point
to a file and listing it yields `DIRECTORY_ERROR_NOT_DIRECTORY`. Blocked
probes hold only their probe slots until the syscall returns; the daemon
logs a warning when a listing finds every probe slot busy. On
filesystems that do not report entry types (some FUSE filesystems, XFS
without ftype), reading the directory itself stats each entry, so a hung
mount below the listed directory can still make the listing time out.

If a listing exceeds the link's size limits, the daemon reports
`DIRECTORY_ERROR_IO`. Listings larger than a frame use regular fragmentation.

Git remote queries use the same path resolution as directory listings,
with `GIT_REMOTE_ERROR_INVALID_PATH` for an invalid path. The daemon
stats the path and reports `GIT_REMOTE_ERROR_NOT_FOUND` if the path is
missing or points to a non-directory. It runs
`git -C <path> rev-parse --git-dir` to locate a repository, including a
bare repository, then `git -C <path> remote get-url origin` to obtain the
fetch URL with Git's `url.*.insteadOf` rules applied. A missing repository
or origin reports `GIT_REMOTE_ERROR_NOT_REPOSITORY` or
`GIT_REMOTE_ERROR_NO_ORIGIN`, respectively. A missing executable reports
`GIT_REMOTE_ERROR_GIT_UNAVAILABLE`.

Both commands run without a shell or prompts. They share a five-second
budget with path resolution and stat, with independent 64 KiB caps on
stdout and stderr. The daemon reports `GIT_REMOTE_ERROR_TIMEOUT` if the
budget expires and kills the subprocess group on timeout or cancellation.
The query holds its slot until stat returns and the daemon reaps its
subprocesses. The daemon waits up to one more second for an external
adopter to reap any remaining killed group members. The result carries
the trimmed URL, up to 2048 UTF-8 bytes. Scheme URLs have passwords
removed, and HTTP(S) and FTP(S) URLs have all userinfo removed.
SCP-style URLs keep their user. An empty trimmed URL or the literal `origin` is
`GIT_REMOTE_ERROR_NO_ORIGIN`. A dubious-ownership refusal, invalid URL
output or another unexpected failure is `GIT_REMOTE_ERROR_FAILED`, with
details in the daemon log.

Go sender detail, for reference only (`Link.next`): each scheduling round
writes at most one eligible control frame, then one small business frame,
then up to `min(2, max_in_flight_messages)` fragments, rotating between
started large messages. A started fragmented control message rotates like
any large message. A sender is conforming as long as it keeps the rules of
[Classes and ordering keys](transport.md#classes-and-ordering-keys) and [Fragmentation](transport.md#fragmentation); this round structure is not required.

## Direct file orders on daemon links

`raw_file` reads or writes one absolute path under an allowed root.
`scan_native_memory` reads the selected project location's native memory.
Both use a fresh request ID and one result on the same connection. The
control plane ignores late results, fails pending orders on disconnect
or after 60 seconds, and sends no replay. The daemon runs filesystem
work off the link reader.

The scan resolves the stored absolute location path on the device. Git
finds its checkout and main working tree, including from a subdirectory
or a linked worktree. The daemon maps every UTF-16 code unit outside
ASCII alphanumerics to a hyphen. Keys over 200 characters keep the first
200 and append a hyphen and Claude Code's base-36 hash of the original
path. The daemon follows symlinks in the path to
`$HOME/.claude/projects/<key>/memory/` and opens its entries relative to
the directory descriptor. It ignores subdirectories, skips symlink
entries and checks the opened file descriptor before reading. The first
applicable skip reason is non-regular, invalid name, ASCII case-folding
collision, more than 64 KiB, or invalid UTF-8. Skipped names escape invalid
bytes as `\xNN`. Both lists are in original byte order.

Entries that vanish during inspection or open are excluded. Unreadable
directories and other file I/O failures refuse the whole scan. The
daemon stops enumerating at the first count above 200 non-directory
entries and returns `OVER_LIMIT` with that count, a zero byte count and
no lists. More than 2 MiB of accepted bytes also returns `OVER_LIMIT`,
with the entry and accepted byte counts. Two scans can run concurrently
on a daemon. Excess orders receive `BUSY` and can be retried with a fresh ID.

## Attachment transfers on the daemon link

The control plane resolves the session's device and its start
directory, regardless of the current shell directory,
then sends `AttachmentTransfer{transfer_id, session_id, cwd, op}` on
that user's current device connection. That exact connection owns its
transfer IDs. Downloads and uploads share two active slots. Device checks
(`Scan` and `Prepare`) share four active slots. Worker orders queue in a FIFO per class.
A scan reads metadata and returns a fingerprint. `Prepare`
makes `.circus/` ready before the first turn, including its Git ignore
and local output directory.

A worker download uses `ListFolder` for a folder's layout, file sizes and SHA-256
digests. It requests missing content with `ReadChunk`. A file item supplies
its metadata with the first chunk reply. The daemon stages writes outside
the destination tree, verifies size and SHA-256 and installs files with
mode 0400 under `<cwd>/.circus/attachments/<id>/v<version>/<name>`. The daemon reuses copies whose
recorded digest, size, modification time, change time and inode match. A
cached folder file needs only its listing entry. The daemon
reserves the remaining write bytes before staging content. It leaves at
least 1 GiB and 5% of the destination volume free. It checks names on that
volume before writing and prunes unlisted entries in the requested folder
or subtree.

Browser downloads and saves use `TakeFile{path}` with the session's working
directory in `cwd`. They require no worker lease. The browser can occupy
one of the two transfer slots per link. Workers can use both slots and
queue in arrival order when both are busy. A browser request returns
`FILES_BUSY` immediately if a browser transfer is active or both slots
are in use. A canceled browser transfer keeps its slot until the daemon
acknowledges it or the link closes. Across connections the daemon allows
two browser readers. A blocked filesystem call counts until it returns,
even after a reconnect. At that limit the daemon returns `BUSY`, which
the browser sees as `FILES_BUSY`.

The daemon accepts clean absolute or working-directory-relative paths
and follows all links to readable regular files, including a final link
and links outside the working directory. It sends `BeginUpload` with
kind `FILE`, count 1 and size up to 2 GiB. To measure Linux procfs and
sysfs files it first makes a snapshot in the daemon state directory.
The daemon unlinks the temporary file immediately after opening it and
closes it on every exit. Snapshots over 64 MiB fail with `TOO_LARGE`
(`FILES_TOO_LARGE` in the browser). Sequential `WriteChunk` requests use
an empty path and start at offset zero. The receiver acknowledges each
write before the daemon reads the next chunk. An empty file needs no chunk.

The daemon checks size and modification time on the open file and returns
`Taken` on success or `CHANGED` on a mismatch. Only `Taken` lets the control
plane create a new user attachment or send the last HTTP chunk.

Model uploads must resolve inside the session's start directory. The
daemon rejects a final symlink and checks confinement on scan, reopen and
commit. The model must first copy outside files into that directory.
Bash retains its own approval rules.

For a model upload, the daemon verifies the scan fingerprint, then sends
`BeginUpload`, batches of at most 1000 `DeclareFiles` entries for a folder,
and sequential `WriteChunk` requests. It checks file identity during a
read and repeats the walk before each `CommitUpload` attempt. After a
commit returns `LIMIT`, the daemon backs off from 250 ms to at most
5 seconds before the next walk. Scan and upload skip the session's own
`<cwd>/.circus` only when it is below the chosen path. The caller may
select `.circus` itself or a path under it, such as `.circus/local/report.pdf`.
The control plane reserves bytes against the user's storage quota, validates
the manifest and offsets, publishes the objects, and commits a new model attachment or version. Repeating a successful commit of an active transfer
returns the same item. Too many unfinished uploads returns `USER_LIMIT`.
The storage and item count limits return `QUOTA`.

Every order, request, reply, cancel and result fits one frame. A chunk
carries up to 192 KiB of content. The daemon keeps one request in flight
per transfer and retries `LIMIT` with a bounded backoff. The daemon sends
`Progress` within 20 seconds when local work has advanced between
requests. While a download waits for another transfer to write the same
copy, the writing transfer's progress also counts. Only progress extends the 60-second stall deadline. A refused request does not reset it. Each request has a 30-second backoff budget. The control plane
handles requests off the receive loop with four slots per daemon link. A
slot stays occupied through the socket write of its reply. Slot or upload
receive-budget exhaustion returns `LIMIT` without waiting. The transfer
ordering key is `attachment/<transfer_id>`, including replies paired with a
request by request ID. Both writers serve eight ordinary business frames
per attachment frame while both have eligible work. Heartbeats and small call
acknowledgements have first service.

The daemon sends one terminal `AttachmentTransferResult` per accepted order
on a live connection. `CancelAttachmentTransfer` interrupts the work and
releases temporary files, and later requests for that transfer receive
`Ended`. The control plane cancels browser transfers when the request ends
and worker transfers on lease loss, worker disconnect or explicit cancellation.
Transfers do not resume after a disconnect. Model uploads that end before
commit release their reservation.

After 60 seconds without progress the worker gets `DEVICE_UNAVAILABLE`
and the browser gets `FILES_TIMEOUT`. On daemon disconnect the worker gets
`DEVICE_UNAVAILABLE` and the browser gets `FILES_DEVICE_OFFLINE`. The save
RPC reports either browser error as `UNAVAILABLE`. Before the first byte
of a download the server returns HTTP 503 with the reason in
`Circus-Error-Reason`. After the first byte it aborts the stream.
Explicit worker cancellation returns `CANCELED`.

## Machine updates

UpdateMachine{update_id = 1, version = 2} asks a role that advertised
`machine_update` to run `circus update` for its whole machine: the daemon
its own executable, the worker `CIRCUS_BIN` (or `circus` on PATH), as a
child process in its own process group with the service's environment.
`update_id` is 1-128 bytes of `[A-Za-z0-9_-]` and names the attempt;
`version` is the expected release, informational. It is
`DaemonDownlink.update_machine` (16) on the daemon link and
`WorkerEvent.update_machine` (6) on the worker link's Attach stream; the
other WorkerEvent fields are offer 1, nudge 2, lease_revoked 3,
release_idle 4 and agents_wanted 5. It is a one-shot command, unlike the
WorkerEvent hints: not persisted, acknowledged, coalesced, repeated or
resent after a reconnect. A role runs at most
one such child: a command that arrives while one runs is ignored, and the
next one is taken as soon as the child has ended. The role kills the
child's process group after 4 minutes 30 seconds, and once the child has
exited, whatever it left in its group; it does not stop the child when it
shuts down itself (that shutdown is normally the restart the command asked
for). On success the role reports nothing: the service manager restarts
the services, and a role of the machine connecting with a version at least
the target completes the update. On a non-zero exit, a failure to start or
the deadline, it sends UpdateFailed{update_id, error}
(`DaemonUplink.update_failed`, or `WorkerUplink.update_failed`, answered
as in [Worker link operations](worker-link.md#worker-link-operations)) with the tail of the command's output, at most 2048
bytes. On both links the control plane keeps the last 2048 bytes of a
longer error and removes control characters other than newlines and tabs;
it ignores a report that does not name the reporter's machine's running
attempt (UpdateFailed{update_id = 1, error = 2}). A failure report, or the
deadline 5 minutes after the start, finds the update done instead when
every role of the machine already reports a version at least the target;
otherwise the report fails it, and the deadline fails it as timed out.

## Workspace preparation

A project location without a path uses the device's default directory
`~/circus/projects/<project_id>`, the project's **workspace**. Two device
calls manage it: `PrepareWorkspaceRequest` (`DeviceCall.prepare_workspace`)
creates it, clones the project's repository into it, or accepts what is
there; `RemoveWorkspaceRequest` (`DeviceCall.remove_workspace`) deletes it.
Only the control plane sends the default-workspace calls, with a `session_id` of the form
`workspace-<workspace_id>` that no session has, and only to daemons that
advertised `device_call.prepare_workspace` or `device_call.remove_workspace`
in their current Hello. Results carry `DeviceResult.prepare_workspace` or
`DeviceResult.remove_workspace`; `output` holds one human-readable line and
`is_error` matches `OUTCOME_FAILED`. Daemon failures remain `DaemonFault`s.

Agent creation uses a separate control-plane call, `DeviceCall.check_directory`.
The daemon resolves `cwd` relative to `start_directory` if needed, follows
symlinks and checks that the target exists and is a directory.
`DeviceResult.check_directory` returns an absolute path or a diagnostic.
This call runs no Git command and creates no files.

On main session launches, `AttachmentTransfer.Prepare.setup_script` carries
the project script. Inside a Git repository the daemon atomically replaces
`<git top>/.circus/worktree-setup.sh` and returns its absolute path in
`Prepared.setup_path`. An empty script removes the file. Outside Git the
daemon skips installation. Both cases return an empty path. Agent launches
and attachment retries omit the field and leave any wrapper alone.
Preparing the start directory and installing the script are independent.
`Prepared.workspace_error` and `Prepared.setup_error` describe failures
separately. A blocked `.circus/` in a subdirectory still allows a script
update at the repository root.

### Daemon

**Paths.** Both calls resolve `path` like `ListDirectoryQuery.path`
(`~/` and absolute paths, valid UTF-8, at most 4096 bytes, no NUL);
`""`, `~` alone, the root and anything else are
`WORKSPACE_ERROR_INVALID_REQUEST`. A `~/` path while the home is unset,
relative or not UTF-8 is `WORKSPACE_ERROR_HOME_UNKNOWN`. Results carry the
lexically cleaned absolute path with symlinks unresolved, once it could be
resolved. A Windows daemon answers `WORKSPACE_ERROR_UNSUPPORTED_OS`.

**Preparation.** `repo_url` is at most 2048 bytes of UTF-8 without control
characters, not starting with `-`, and must be a URL whose credentials can
be located (otherwise `INVALID_REQUEST`). The daemon:

1. creates the parent directories (mode 0755). A non-directory in the way
   is `PATH_CONFLICT`; `EACCES`/`EPERM` is `PERMISSION_DENIED`;
2. takes a non-blocking `flock` on `<parent>/.<name>.circus-lock`. If it is
   held (another preparation or removal, in this daemon or another one on
   the device) the answer is `BUSY`. The kernel releases the lock when the
   daemon dies; releasing it normally also deletes the file;
3. while holding the lock, deletes `<parent>/.<name>.circus-partial-<hex>`
   (exactly 16 lowercase hex digits, the suffix clones get), the hidden
   clones of attempts that died, with the removal walk described under
   **Removal**. No other name matches, so neither lock files nor the
   clones of a workspace whose name starts with `<name>.circus-partial-`.
   If that does not finish before the call's deadline the answer is
   `BUSY`; the next attempt continues;
4. acts on the target. A symlink to a directory is resolved first; the
   clone and rename then happen beside the real directory, under its lock
   as well, and the symlink stays:

| Target | `repo_url` empty | `repo_url` set |
| --- | --- | --- |
| absent | create it → `READY`/`CREATED` | clone → `READY`/`CLONED` |
| file, special file, dangling symlink | `PATH_CONFLICT` | `PATH_CONFLICT` |
| empty directory | `READY`/`USED_EMPTY` | clone, replacing the empty directory → `READY`/`CLONED` |
| non-empty; `git rev-parse --show-toplevel` is the target itself; origin is the same remote | `NOT_EMPTY` | `READY`/`USED_REPOSITORY` |
| non-empty repository root with another origin or none | `NOT_EMPTY` | `REMOTE_MISMATCH`, `error_detail` = the existing origin (sanitized; empty without one) |
| anything else non-empty, including a subdirectory of an enclosing repository | `NOT_EMPTY` | `NOT_EMPTY` |

The daemon never modifies the target's existing contents. A clone runs
`git clone --progress -- <repo_url> <parent>/.<name>.circus-partial-<hex>`
(a full clone) and renames the result onto the target only once complete,
so a repository of the same remote at the target is always a finished
clone. If the rename finds the target no longer empty the answer is
`NOT_EMPTY`; a non-directory there is `PATH_CONFLICT`. Repeating a
successful preparation reports `READY` without changing anything.

**Same remote.** Both the origin and `repo_url` pass
`git -C <target> ls-remote --get-url`, which applies `url.*.insteadOf`
without network access. The results are compared after trimming
whitespace, trailing `/` and one `.git` suffix, lower-casing scheme and
host, dropping passwords (all userinfo for HTTP(S) and FTP(S)) and
default ports, reading `[user@]host:path` as `ssh://[user@]host/path` and
`file:///path` as `/path`.

**git.** git is found on the `PATH` of the environment Bash commands get
(the captured login-shell exports, so credential helpers and
`SSH_AUTH_SOCK` work as in Bash); none, or a file that is not executable,
is `GIT_UNAVAILABLE` (other start failures, such as a parent directory
removed meanwhile, are `IO`). It runs without a shell, in its own session
and process group, with stdin on the null device, without the
repository-locating variables of `git rev-parse --local-env-vars`, without
tracing (`GIT_TRACE*`, `GIT_CURL_VERBOSE`, `GIT_REDACT_COOKIES`), without
anything that could open a graphical prompt (`SSH_ASKPASS`, `DISPLAY`,
`WAYLAND_DISPLAY`), and with `GIT_TERMINAL_PROMPT=0`, `GIT_EDITOR=true`,
`LC_ALL=C`, `GCM_INTERACTIVE=never`, an empty `GIT_ASKPASS` (which also
stops git from using `core.askPass` or `SSH_ASKPASS`) and
`SSH_ASKPASS_REQUIRE=never`. A prompt for credentials therefore fails the
clone (`CLONE_FAILED`) instead of waiting. On Linux git gets `SIGKILL`
when the daemon dies (`PR_SET_PDEATHSIG`); on macOS, which has no such
signal, git outlives a crashed daemon until it ends on its own, and the
next attempt deletes its hidden directory under the lock. Collecting that
environment counts as tool preparation (the Bash preparation budget), not
against `timeout_ms`. When git exits, its group is killed and reaped. A
non-zero clone exit is `CLONE_FAILED`, or `NO_SPACE` if git reported
`No space left on device` or `Disk quota exceeded` (`ENOSPC`/`EDQUOT`
from the daemon's own file operations is `NO_SPACE` too); `error_detail`
carries the end of git's stderr: progress lines folded to their last
state, the last 16 lines, at most 1024 bytes of valid UTF-8. Other
filesystem failures are `IO`, with details only in the daemon log.

**Background.** The control plane sends `timeout_ms` = 120000. If the
clone is still running at the deadline, the daemon turns it into a job of
the call's session (`JobEvent`, command `git clone <sanitized URL>`; its
`output_path` is empty, since git's stderr is not kept in a file) and
answers `OUTCOME_IN_BACKGROUND` with `job_id`. The job
may run for two hours more; then its group is killed (TERM, KILL two
seconds later) and its outcome is `TIMEOUT`. It ends `EXITED` with exit
code 0 when the workspace is ready and 1 when it failed, and `KILLED`
when stopped or expired. `StopSessionJobs` of the session (and daemon
shutdown) stops it with outcome `CANCELLED`.

The daemon keeps a finished job's structured outcome for 30 minutes. A
call with `resume_job_id` naming a job of the same session and path:

- running: waits for it until this call's deadline, then answers its
  outcome, or `IN_BACKGROUND` with the same `job_id` if it still runs;
  cancelling this call stops the job (`CANCELLED`);
- finished and retained: answers the retained outcome at once;
- unknown (another session or path, restart, retention expired): prepares
  as if `resume_job_id` were empty.

`CancelCall` of a foreground preparation kills the clone's group and
answers `CANCELLED`. A stopped clone's hidden directory is deleted after
the answer, still under the lock, so a quick retry may see `BUSY`.

**Limits.** At most two preparations run per daemon, foreground and
background together; more are `BUSY` (retryable, like a held lock). Each
git output stream is captured up to 64 KiB (stderr keeps its end).

**Credentials.** `repo_url` is passed to git as given, since it may carry
the credentials the clone needs; as with a manual clone it is stored in
the clone's `.git/config` and visible in the device's process list. It
never leaves the device otherwise: results, job commands and daemon logs
carry it only with passwords removed (all userinfo for HTTP(S) and
FTP(S)) and its query string replaced by `?[redacted]`. git's stderr has
every occurrence of `repo_url` replaced by the sanitized form, then every
remaining `scheme://user:password@` (quotes in the password included)
and every scheme URL's query string redacted the same way, before it is
cut to size; if the capture lost its beginning, the first, possibly
partial, line is dropped first. The same applies to the existing origin
in a `REMOTE_MISMATCH` detail.

**Removal.** `RemoveWorkspaceRequest` is foreground only and stops at the
call's deadline (the control plane sends 30 seconds). The daemon refuses
(`REFUSED`) anything but a real directory, not a symlink, whose path is
exactly `<home>/circus/projects/<name>` for a single, non-hidden path
element `<name>`, where neither `circus` nor `projects` is a symlink and
the directory is not a mount point. A symlinked home is resolved first. It
takes the preparation's lock (`BUSY` if held), answers `OUTCOME_ABSENT`
when nothing is there, and refuses before deleting anything when
`/proc/self/mountinfo` lists a mount point below the directory (Linux).
It then removes leftover hidden clones of that workspace and deletes the
tree through directory descriptors: each directory is opened relative to
its open parent, and the descriptor that is read is the one that was
checked, so no check can be raced. On Linux the open is
`openat2(RESOLVE_NO_SYMLINKS | RESOLVE_NO_XDEV)`, which rejects a symlink
and stepping onto any mount, same-filesystem bind mounts included; a
kernel without `openat2` (before 5.6) gets `REFUSED` rather than a weaker
check (hidden clones, which the daemon made itself, fall back to the
macOS rule there). On macOS the open uses `O_NOFOLLOW` and the directory
must have its parent's `st_dev`; that covers macOS's mounts (volumes, disk
images, network and FUSE filesystems), as it has no bind mounts. Symlinks
and other non-directories inside are unlinked, never followed. A mount
found by the walk itself stops it: `REFUSED` if nothing was removed yet,
otherwise `IO`. Read-only directories the daemon user owns are made
writable before being emptied; if the removal stops, the directories it
leaves keep their original modes. A directory that writers refill while
it is being emptied is emptied again up to three times, then the removal
fails with `IO`. `EACCES`/`EPERM` is `PERMISSION_DENIED`, anything else
`IO`; if the deadline or a cancellation stops it, the outcome is
`FAILED`/`IO`. Removal fails safe: it stops at the first error, and
`error_detail` (at most 1024 bytes) says what failed, how many entries
were removed before and that the rest remains in the directory.

### Control plane

Each project and device has at most one default workspace. A session at a
default location creates that row if needed. Sessions at explicit paths use
the existing scheduling path. Removing a location from a project leaves its
workspace and sessions in place.

| State | Control plane behavior |
| --- | --- |
| PENDING | Waits for a device connection, the preparation feature, a free preparation slot, or the end of retry backoff. |
| PREPARING | Runs a device call or follows a background job on that device. |
| READY | Holds the absolute directory and the action taken. The row is final, including after a project repository URL change. |
| FAILED | Holds a structured error. RetryWorkspace or another session created in that default location starts preparation again. |

A workspace session can accept input immediately. It stays IDLE or QUEUED
according to the ordinary session rules. Until its workspace is READY, a
queued session receives no Offer and AcquireLease refuses it. The READY
transaction stores the absolute main-thread cwd for existing sessions and
appends their workspace events. The daemon's READY path must be absolute,
lexically clean, and end in `/circus/projects/<project_id>`. An invalid
path fails preparation with DAEMON_FAULT. After commit, the scheduler
wakes each writable session. New sessions use the stored absolute path directly.

The project owner makes the unleased device call, under a synthetic
`session_id` of `workspace-<workspace_id>`. Workspace operations are
control-plane-only. Preparation uses `PrepareWorkspaceRequest` with the
default path and `timeout_ms = 120000`. The control plane checks
`device_call.prepare_workspace` on the current daemon connection.
Windows devices fail with UNSUPPORTED_OS without a call. Revoked devices
fail with DEVICE_REVOKED.

The control plane commits each call ID and its request snapshot before
submitting. Recovery can resubmit the identical request to attach to the
call or fetch its retained result. After a foreground call transfers to a
job, the control plane keeps the job ID, dispatch boot and registration
time. The job's terminal notification or a scan starts a follow-up call
with a new call ID and `resume_job_id`. A missing job record is given 2 hours and 32 minutes
from when its ID was recorded, covering execution and result retention.
Each attempt sends at most one follow-up due to an expired missing record.
A second missing record gets its own full window, then fails with TIMEOUT.
This bound survives control-plane restarts.

A lost call, missing retained result or lost job starts a fresh attempt.
The third loss in the streak fails with INTERRUPTED. Consecutive retryable
failures back off for 5 seconds times two for each preceding failure in the
streak, capped at 5 minutes. READY, manual retry, and successful preparation
admission after a wait other than backoff reset the counter. Moving into a
background job also resets it. TOOL_UNAVAILABLE waits for a fresh daemon
connection. Background work survives deletion of a session, because
the real session and the synthetic call session have different IDs.

At most two workspaces per device, four per user, and 64 globally prepare
at once, including preparations in background jobs. Each preparing
workspace has one runner and at most one subscription. Releasing a slot
prompts another attempt for workspaces queued on the concurrency limits.
Device connections and job-end notifications trigger recovery. A scan runs every 30 seconds
and reads at most 1,000 active rows. Terminal calls are pruned in chunks
once their current write-ahead reference is gone, including after project
deletion.

KIND_WORKSPACE records state changes for each writable workspace session.
When the state stays the same, changes to the waiting reason or
`WorkspaceStatus.background` are ephemeral with seq 0. Each workspace
change advances `updated_at` in Unix milliseconds.
`WorkspaceStatus.updated_at_unix_ms` reports that value. If the clock has not advanced past it, the value
increases by 1 ms. A workspace event's `ts_unix_ms` equals the version
it reports. Moving a draft records the destination workspace's current
version, which can predate the old workspace's last update. A move to
an explicit path records `{"state":"none"}` at the time of the move.
The control plane checks queued ephemeral notices against the current
workspace before sending them. Workspace events
do not move session activity. Payloads are JSON of at most 4 KiB and use
lower-case workspace enum names. Workspace status and events redact
repository credentials. RetryWorkspace resets a failed workspace and both
retry counters. It returns the current state for PENDING,
PREPARING and READY, and also accepts read-only workspace sessions.

Project deletion asks the router to cancel active preparations and stop
the synthetic session's jobs. For the requested devices with READY
workspaces, the control plane sends one unleased `RemoveWorkspaceRequest`
per online device that advertises `device_call.remove_workspace`. Calls
run in parallel with a shared 30-second budget and
`timeout_ms = 30000` on each call. The project cascade proceeds after the
responses or the deadline. A timed-out removal is reported as KEPT,
which means the control plane received no confirmation. No removal is
retried. Workspace records cascade with the project.

## Interactive terminals

After Welcome the daemon sends a `TerminalReport` with its process ID,
live `TerminalRecord` entries and pending exit statuses. A record contains
the terminal ID, session ID, title, shell, creation time, size, reachability
and original client request ID. The control plane checks session ownership,
device and eligibility before adopting records. It forces pending closes
and refuses archived or removed sessions. A missing terminal from the same
process has exited. A changed process ID ends missing terminals with
`REASON_DAEMON_EXITED` and produces one notification for the device.
`TerminalExit` reports a shell exit or completed close. `terminal_forget_exit`
acknowledges a status so the daemon can discard it.

`TerminalCheck` carries a request ID and up to eight live terminal IDs in
one session. The daemon uses the same foreground process group check as
a non-forced stop and replies with `TerminalResult.busy_terminal_ids`.
The check neither stops a shell nor cancels a start. Link loss leaves
the terminals open and the control plane reports their status as unknown.

`TerminalOpen` carries the terminal record, the session's working directory
in `cwd` and the requested `directory`. Empty selects `cwd`. The daemon
resolves a relative path from `cwd` and uses an absolute path directly.
Both forms follow symbolic links, including links outside `cwd`. If the
shell cannot start in that directory, `TerminalResult.error` carries the
device's diagnostic. The directory is used only at startup.

`TerminalStop` supplies the force flag and a request ID. `TerminalResult` answers either
order, using the terminal ID for an open. It carries the started terminal,
a startup error or a busy indication. `terminal_state` carries the whole
terminal on size and title changes. `TerminalInput` and `TerminalResize` go
straight to the daemon. Both the downlink queue and the daemon limit
pending input to 1 MiB per terminal. They drop an input message that
does not fit, leaving the link and other terminals running. The daemon
allows four concurrent starts and gives shell lookup and startup a combined
10 seconds. On natural exit it drains the pseudo-terminal and gives
subscriptions up to 500 ms to finish sending within their windows.
The exit event follows the terminal's queued output.

`TerminalWatch` creates one page's subscription with its own ID, resume
offset and last acknowledgement. `TerminalConsumed` advances that window
and `TerminalUnwatch` releases it. Each `TerminalFrame` carries the
subscription ID and up to 32 KiB of output with a byte offset and reset
flag. Small bursts coalesce for 1 ms from their first read. Full frames
are spaced by 6 ms. At most one frame per subscription waits for a socket
write. The 256 KiB window stops delivery while the daemon keeps reading
into its 1 MiB ring. After a gap, a reset starts at the oldest retained
byte. Reconnect uses the next byte already queued for the page and preserves
outstanding credit. The `replay_pending` flag in `TerminalFrame` and
`TerminalWatch` preserves a pending repaint through reconnect. For a
one-row terminal the daemon briefly grows it to two rows before restoring
the original size. There is no second replay buffer on the link.
