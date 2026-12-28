# Remote mode

English | [中文](remote-mode.zh.md)

In a remote Claude Code session, the CLI runs on a worker, while the daemon
runs file and shell tools in the user's checkout on the device. What the CLI
itself knows about its environment, date and directory therefore describes
the worker, not the device. This page covers what circus tells the model
about the device, and how that survives resumes, compaction and subagents.

These rules apply to Claude Code main and agent sessions. Local Claude Code
and remote Codex keep their existing behavior.

## Device tool results

In a remote session, Bash, Read, Write, Edit and TaskStop normally run on the
device: the daemon executes them and the worker hands the result to the
CLI. The results are meant to read like native Claude Code's.
[`NATIVE-BEHAVIOR.md`](../../tests/parity/NATIVE-BEHAVIOR.md) records the
captured native behavior and every intended deviation. This section covers
what the model sees when a device call fails, and where the device tools
differ from the native ones.

### When a device call fails

A failed call returns plain sentences rather than an internal error code.
They say what happened, whether the tool ran, and what to do next:

- **The tool did not run.** The device was offline, the request was
  rejected, or the call was cancelled before dispatch. The same holds when
  the control plane restarted after accepting a call but before dispatching
  it, so that call can be retried.
- **The tool may have run.** The worker stopped waiting, the result was
  lost, or the daemon restarted before delivering it. Check the file or
  process state before repeating a change.
- **A stop request was interrupted.** TaskStop may have reached the device.
  Check the task before trying to stop it again.

When the device itself needs attention, a main session is told to ask the
user to check the device. An agent session or a CLI subagent is told to
report the problem to its main session instead.

### Invalid arguments

Arguments are checked before anything is sent to the device, and invalid
ones get the native validation errors. Read accepts numeric strings for
`offset` and `limit` and clamps negative ranges to zero. It rejects
positive fractions and integers beyond the safe integer range.
The worker sends the validated offset as an optional 64-bit unsigned
integer in `ReadRequest.offset`. The daemon includes the full value in
its warning when the offset is past the end of the file.

A session whose [ledger snapshots](ledger.md#session-snapshots) are
read-only refuses writes to them. A malformed Write or Edit still gets the
validation error first, as it would natively. A valid one then goes through
the read-only check.

The worker keeps one ticket per tool use ID between the permission check
and MCP dispatch. It consumes the ticket before waiting for a device
slot. A `tool_result` clears any unused ticket for that call. At turn
end, the worker clears only foreground calls whose `tool_use` blocks it
has already processed. Permission hooks for the next turn can run ahead
of the message loop. Background calls can span turns, so a task completion
clears only calls seen in the matching run, even if the task has resumed.

### File context for Edit

What a successful Edit says depends on how much of the file its caller has
seen, as in native Claude Code:

- **The whole file** (a complete Read, a Write, or a file the caller
  created): the result ends with a note that the file state is current in
  context, so there is no need to read it back.
- **Part of the file** (a Read with `offset` or `limit` that did not cover
  it all): the first Edit just reports success. Later Edits return a
  numbered excerpt of the lines around the change.
- **None of it**: every Edit returns the excerpt.

The main thread and each subagent are tracked separately for the same path,
so one reading a file does not count for the other. After `/compact` or
`/clear` the main thread counts as having seen none of its files. The
records are stored on the control plane and survive a worker restart or a
move to another worker.

This is separate from the check for outside changes: the device compares
the file with the digest of the caller's last Read, Write or Edit whatever
the caller has seen, and warns or refuses as before when the file changed
in between.

Like native Edit, the device matches Unicode escapes literally. Searching
for `<` leaves `\u003c` untouched.

### Images

Remote Read sends the original image to the worker. Claude Code resizes
and re-encodes it as it does for native Read. The longest side is at most
2000 px. Some models use a tighter limit for nearly square images, such as
1932×1932 for squares on Sonnet 5.5.

Claude Code saves the original on the worker, including images from PDF
pages and notebook outputs. The `[Image: source: …]` note gives the path
and, for resized images, explains how to map coordinates back to the
original. If the CLI replaces an image with `[media removed: request limit. …]`,
the source note stays. Use Read on that path to see the image again.

### Saved tool results

When Bash reports `Full output saved to:`, the daemon saved the file on
the device. You can use Read, `grep` or `tail` on that path.

For text on the device and copies saved on the worker, Read accepts up to
256 KiB by default. Use `offset` and `limit` to select lines from larger files.
`allow_large: true` skips the default size check. Range and MCP result
limits still apply. The worker accepts saved files up to 20 MiB, the same
upper bound the daemon uses for images.

The worker reads only the current CLI session's `tool-results` files.
It rejects paths that escape through symlinks or `..`. After a resume,
Read recognizes both the worker's usual directory and the current CLI
process's temporary directory. Temporary copies disappear at cleanup.
If a copy is gone, read the original file on the device again. When an
earlier process already saved images, the resumed CLI may neither save new
images nor attach source notes for them; the worker does not make up
copies or paths.

Write and Edit cannot change those files. Bash rejects the entire command
if it contains either directory path, including with backslash-escaped spaces.
This is a string check. Variables, globs and paths relative to a previous
`cd` can go undetected and run on the device. To process an image with
commands, use the original device file. For a PDF page, render it on the
device with `pdftoppm`.

### Notebooks

Read returns a notebook's cells and their outputs in order, images
included. A large notebook is read in parts: `offset` is a one-based cell
number and `limit` a positive cell count.

All outputs of a cell share a limit of 10,000 UTF-16 units. Read prefers
plain text to HTML. When a cell's outputs together exceed the limit, they
are all replaced with a jq command that extracts `.cells[N].outputs`, and
this check happens before paging. A single result keeps the last 87
images and replaces earlier ones with a note that they were removed.

The daemon streams the notebook cell by cell. It applies the 256 MiB
whole-file limit and caps processing at 50,000 cells, 50,000 processed
outputs and one million structural separators (the notebook's JSON
delimiters).

### PDFs

Native Claude Code hands a PDF of up to 10 pages to the model as a
document block: the file itself, which the model reads directly. Device
tool results reach the CLI through MCP, and this CLI cannot pass a PDF
document through MCP. Remote Read therefore sends the document in a form
MCP can carry: the text extracted from the selected pages, followed by one
JPEG image of each page. Scanned pages without a text layer still appear
as images, and so do figures and layout.

To read PDFs, install Poppler on the device:
`apt-get install poppler-utils` on Debian or Ubuntu,
`brew install poppler` on macOS. Native Claude Code needs Poppler only to
render pages, but remote mode needs it for every PDF, however small. If
only `pdftotext` is missing, Read still sends the page images with a short
description of the file, just without the text.

Use `pages` to choose what to read from a `.pdf` file: one page, as in
`pages: "3"`, or a range, as in `pages: "11-20"`, up to 20 pages per call.
Without it, Read returns up to the first 10 pages. For a longer document it
says how many pages there are and suggests the next range.

The limits:

- **File size.** The file limit is 20 MiB for a whole document (the default
  for 10 pages or fewer) and 100 MiB for page rendering (a `pages`
  selection, or the first pages of a longer document).
- **Page size.** Each selected page can have up to 50 million pixels at
  100 dpi. ARCH E drawings (36 × 48 inches) fit at 3600 × 4800 pixels. If
  any selected page is larger, the read fails. For an oversized page, make
  a smaller copy.
- **Result size.** The text and images also count against the
  [size limits](#size-limits-and-other-deviations) of every device tool
  result. For an oversized result, request fewer pages.
- **Time.** The device processes up to two PDFs at once, across all
  sessions. Each read gets 30 seconds, including any wait for its turn; a
  read that runs out of time asks for fewer pages.

[`NATIVE-BEHAVIOR.md`](../../tests/parity/NATIVE-BEHAVIOR.md#notebooks-and-pdf-delivery)
records the exact page syntax, the error texts and how the device runs
Poppler.

### Bash, rm and find guards

As with native Claude Code, set `BASH_DEFAULT_TIMEOUT_MS`,
`BASH_MAX_TIMEOUT_MS` and `BASH_DEFAULT_BACKGROUND_TIMEOUT_MS` in the
provider's environment, since values set on the device have no effect.

Bash shortens long output from a failed command in the middle, as native
does, without saving it to a result file. When it checks shell syntax, it
skips the bodies of literal heredocs.

Every device Bash puts the daemon's own rm wrapper first on `PATH`. This is
the local variant of Claude Code's rm guard. The wrapper sees operands
after the shell has expanded them, and refuses to remove the home
directory, its ancestors, system directories, or a set of operands that
would sweep away the home directory's contents. A command with ambiguous
shell syntax can get the native approval refusal before it runs. Remote
mode has no interactive approval to override this check.

For symlinks, a project symlink without a trailing slash removes the link
itself. With a trailing slash, rm checks the target. Links to system
directories whose parent resolves to `/`, such as `/bin` and `/lib` on
merged-usr Linux, stay protected even without a trailing slash. Processes
started by a Bash call keep the wrapper after the shell profile is
refreshed.

After loading user functions and aliases, Bash replaces any `find` alias
or function with a shell function. It returns exit status 2 before running
find if the expanded arguments joined with spaces contain both `-prune`
and `-delete` as space-delimited words. This also catches both words in a
single quoted argument. A temporary `PATH` assignment leaves the check in
place. As in native Bash, `command find` bypasses the function. For allowed
calls the daemon runs the `find` on the caller's `PATH`, where native runs
its built-in bfs; when `PATH` has no `find`, it uses the one on the system's
default path.

### Size limits and other deviations

The CLI accepts up to 500,000 UTF-16 units of text per device tool result.
Above that, the CLI would save the result in the worker's `tool-results`
directory and show the model only the file's path. Read can open that file,
but Bash, Write and Edit cannot (see above), so the worker refuses a larger
result instead, asking for a smaller range. The refused Read does not replace the record of the version the
model last read, so a Write based on stale content still fails.

Results with images, such as PDF pages and notebook outputs, also count
against the CLI's separate token limit for MCP results. Its default is too
small for long text plus many images, so the worker sets
`MAX_MCP_OUTPUT_TOKENS=300000` for remote Claude Code: the full text and
every image then arrive together. The existing limits of 500,000 UTF-16
units, 87 images and 20 MiB per image still apply.

NotebookEdit, Monitor, EnterWorktree and ExitWorktree are not available in
remote mode yet.

## Prompts

The model gets two texts: a fixed rule in the system prompt, and a block
describing the device in the first user message.

### The fixed rule

The worker appends this rule to the system prompt, after the attachments
section and before identity, skipping whichever is absent (agents have no
attachments section).

```text
# Device
File and shell tools normally run on the user's device, not on the computer running this conversation. The device's environment and git status are in "# Device environment" and "# gitStatus" at the start of the conversation. The "# Environment" and "# Environment update" sections describe the computer running this conversation: don't take a platform, shell or path for a tool call from it. "Today's date" is the date on that computer: convert it to the device's time zone, given in that context, before you use it. The difference is expected: do not run commands to verify which one applies. To see an image again, use Read on the path in "[Image: source: …]". Commands cannot reach that path. To process the image, use the original file on the device.
```

### The device block

The first user message recorded by the CLI carries the
[project instructions](project-instructions.md) when present, then the
device block, then the input. The Web shows the original input. This example shows a
clean linked worktree, so it includes both worktree notes:

```text
<system-reminder>
As you answer the user's questions, you can use the following context:
# Device environment
 - Primary working directory: /device/project
 - This is a git worktree — an isolated copy of the repository. Run all commands from this directory. Do NOT `cd` to the original repository root.
 - The git stash stack is shared with the main checkout and all other worktrees, and other Claude sessions may push or pop it concurrently. Never use bare `git stash` / `git stash pop` — you could pop another session's changes. Prefer a temporary WIP commit to set work aside; if you must stash, use `git stash push -u -m "<unique-tag>"`, immediately capture your entry's SHA via `git stash list --format='%H %gs'`, restore with `git stash apply <sha>` (not pop), and afterwards drop the entry, re-finding its current `stash@{n}` by tag first.
 - Is a git repository: true
 - Platform: darwin
 - Architecture: arm64
 - OS Version: Darwin 24.1.0
 - Hostname: device.local
 - Shell: zsh
 - Time zone: Asia/Shanghai
# gitStatus
This is the git status at the start of the conversation. Note that this status is a snapshot in time, and will not update during the conversation.

Current branch: topic

Main branch (you will usually use this for PRs): main

Git user: Alex

Status:
(clean)

Recent commits:
abc1234 init
</system-reminder>
```

The daemon takes this snapshot in the session's start directory:

- Only linked worktrees get the two worktree notes.
- An unknown time zone omits the time zone line.
- Only repository discovery determines "Is a git repository". If a later
  Git command fails, times out or is skipped, the flag stays true and the
  reminder omits `# gitStatus`.

In `# gitStatus`:

- A detached checkout shows `HEAD` as the current branch.
- The main branch is the target of `origin/HEAD` when that branch exists,
  falling back to `origin/main`, then `origin/master`, then the name `main`.
- Unset `user.name` omits the Git user line.
- Recent commits come from `git log --oneline -n 5`.
- Each commit line, the branch names and the Git user name are limited to
  512 characters each.
- The status preserves the columns of `git status --short`. After 2000
  UTF-16 code units the daemon cuts the output and adds this line:

```text
... (truncated because it exceeds 2k characters. If you need more information, run "git status" using Bash)
```

Collecting the status runs nothing the repository configures: the daemon
disables repository filters, hooks, filesystem monitors and interactive
prompts. It skips the status, and so omits `# gitStatus`, when the
repository's config uses includes or redirects the work tree outside the
checkout. See [Git collection limits](../wire/leases.md).

## Resume and native context

The device block has to stay in the model's context for the whole session:
across restarts, resumes, compaction and `/clear`.

### Resume

At startup the worker checks the main transcript for a recorded device
block. If it is missing, because a local command such as `/help` consumed
the input or the CLI exited before writing it, the next input gets another
chance, even after a restart or lease change. On ordinary resumes the CLI
replays the recorded block byte for byte.

Before a fresh start, the worker removes any leftover local JSONL of that
session in its private project directory.

### Compaction and `/clear`

In main and agent sessions, circus supports only two Claude Code slash
commands, `/compact` and `/clear`. For other known built-in commands, circus
shows a "not supported" notice below the message without starting a model
turn. File paths starting with `/` pass through unchanged.

circus does not support Claude Code's built-in scheduling features, including
`ScheduleWakeup`, `CronCreate`, `CronList`, `CronDelete`, `RemoteTrigger`,
`/loop` and `/schedule`.

Automatic compaction, `/compact` and `/clear` start a new context, without
the block. The main CLI runs `SessionStart` hooks to restore the project
instructions first and the device block separately. The worker allows
2.5 seconds to reread project files before using the previous snapshot.
The command hook reads the device block from a private JSON file.
Claude Code includes the combined output in the first
system-role message after the boundary, prefixed with
`SessionStart hook additional context:` and with escaped reminder tags.

- This also works during a tool loop, and when the next input is already
  queued.
- Earlier messages stay unchanged.

The worker checks that the block arrived: it looks for a mirrored user
block or a `hook_additional_context` attachment in the current context. If
the hook supplied no block, the worker retries on the next input. Ordinary
resumes and keepalive forks replay the recorded attachment.

After `/clear` the CLI writes under a new UUID. Remote resumes keep the SDK
staging directory, so its mirror follows the new JSONL. The control plane
keeps the same session key. On resume the main CLI and keepalive forks
load only the latest conversation from its clear hook onward. This keeps
an older `last-prompt` from selecting the previous conversation.

### The worker's own environment

Remote mode disables Claude Code's native Git instructions. Still, after the
first user message Claude Code sends a system-role message with the
worker's `# Environment` and `Today's date`, and the CLI keeps the worker's
time zone. The fixed rule directs the model to use the device for tool
calls, and to convert the date to the device's time zone.

The CLI appends changes to the date or environment at the end of the
conversation. To avoid needless ones, the CLI runs in a private directory
under the worker's state root that the session ID determines: reusing the
path avoids a directory update on that worker. A different root can still
produce an `# Environment update`.

## CLI subagents

Each CLI subagent starts a new conversation, which does not include the
main conversation's device block. The `SubagentStart` hook adds the fixed
rule, the device block from the current lease and the most recently
loaded or refreshed project instructions, in that order.

A resumed lease probes the repository at startup and collects the full
status in the background. The worker replaces the private file atomically
when the full status arrives. Until that is ready, the boundary hook has the
probe, without `# gitStatus`. A subagent waits up to three seconds for the
full status before using the same fallback.

Claude Code escapes the reminder tags in hook output, and includes its own
worker environment and date. See
[Claude Code](../agents/claude-code.md#what-circus-adds).
