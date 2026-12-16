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

In a remote session, Bash, Read, Write, Edit and TaskStop run on the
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

A session whose [ledger snapshots](ledger.md#session-snapshots) are
read-only refuses writes to them. A malformed Write or Edit still gets the
validation error first, as it would natively. A valid one then goes through
the read-only check.

### Notebooks

Read returns a notebook's cells and their outputs in order, images
included. A large notebook is read in parts: `offset` is a one-based cell
number and `limit` a positive cell count.

Each cell's output has its own limit of 10,000 UTF-16 units. Read prefers
plain text to HTML. An output that is still too large is replaced with a jq
command for extracting it, and this check happens before paging. A single
result keeps up to 87 images.

The daemon streams the notebook cell by cell. It applies the 256 MiB
whole-file limit and caps processing at 50,000 cells, 50,000 processed
outputs and one million structural separators (the notebook's JSON
delimiters).

### Bash and the rm guard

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

### Size limits and other deviations

The CLI accepts up to 500,000 UTF-16 units of text per device tool result.
Above that, the CLI would save the result to a file and show the model its
path, but that file would sit on the worker, where device tools cannot
reach it. A larger result is therefore refused with a request for a smaller
range. The refused Read does not replace the record of the version the
model last read, so a Write based on stale content still fails.

Edit does not swap `\uXXXX` escapes for the characters they encode, or the
other way round. Both the search text and the replacement are taken
literally, so copy the spelling Read shows. Searching for `<`, for example,
leaves `\u003c` untouched. Actual trailing spaces still follow the file
type's whitespace rules, but a replacement ending in the six characters
`\u0020` keeps them.

Read does not support PDF yet: this CLI's conversion of MCP results cannot
pass a PDF document to the model.

NotebookEdit, Monitor, EnterWorktree and ExitWorktree are not available in
remote mode yet.

## Prompts

The model gets two texts: a fixed rule in the system prompt, and a block
describing the device in the first user message.

### The fixed rule

The worker appends this rule to the system prompt, after Library and before
identity when present.

```text
# Device
Every file and shell tool call runs on the user's device, not on the computer running this conversation. The device's environment and git status are in "# Device environment" and "# gitStatus" at the start of the conversation. The "# Environment" and "# Environment update" sections describe the computer running this conversation: don't take a platform, shell or path for a tool call from it. "Today's date" is the date on that computer: convert it to the device's time zone, given in that context, before you use it. The difference is expected: do not run commands to verify which one applies. Paths in "[Image: source: …]" notes are on the computer running this conversation, not on the device: no tool can read them.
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
