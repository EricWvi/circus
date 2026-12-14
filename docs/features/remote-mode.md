# Remote mode

English | [中文](remote-mode.zh.md)

In a remote Claude Code session, the CLI runs on a worker. The daemon
runs file and shell tools in the user's checkout on the device. These
rules apply to Claude Code main and agent sessions. Local Claude Code
and remote Codex keep their existing behavior.

## Prompts

The worker appends this fixed rule to the system prompt between Library
and the project instructions, skipping any absent sections.

```text
# Device
Every file and shell tool call runs on the user's device, not on the computer running this conversation. The device's environment and git status are in "# Device environment" and "# gitStatus" at the start of the conversation. The "# Environment" and "# Environment update" sections describe the computer running this conversation: don't take a platform, shell or path for a tool call from it. "Today's date" is the date on that computer: convert it to the device's time zone, given in that context, before you use it. The difference is expected: do not run commands to verify which one applies. Paths in "[Image: source: …]" notes are on the computer running this conversation, not on the device: no tool can read them.
```

The first user message recorded by the CLI carries a separate text block before the
input. The Web shows the original input. This example shows a clean
linked worktree, including both worktree notes.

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

The daemon takes the snapshot in the session's start directory.
Only linked worktrees get the two worktree notes. An unknown time zone
omits the time zone line. Only repository discovery determines the repository
flag. If a later Git command fails, times out or is skipped, the flag
stays true and the reminder omits `# gitStatus`.

A detached checkout shows `HEAD`. The main branch is the valid target
of `origin/HEAD`, falling back to `origin/main`, then `origin/master`,
then the name `main`. Unset `user.name` omits the Git user line.
The status preserves the columns of `git status --short`. After 2000
UTF-16 code units the daemon cuts the output and adds this line.

```text
... (truncated because it exceeds 2k characters. If you need more information, run "git status" using Bash)
```

Recent commits come from `git log --oneline -n 5`. Each line, branch
name and Git user name is limited to 512 characters. The daemon disables
repository filters, hooks, filesystem monitors and interactive prompts.
It skips the snapshot for repository includes or a redirected work tree
outside the checkout. See [Git collection limits](../wire/leases.md).

## Resume and native context

At startup the worker checks the main transcript for a recorded device
block. If a local command such as `/help` consumes the input or the CLI
exits before writing it, the next input gets another chance, even after
a restart or lease change. On ordinary resumes the CLI replays the block
byte for byte. Before a fresh start the worker removes any leftover local
JSONL for that session in its private project directory.

Automatic compaction, `/compact` and `/clear` start a new context.
The remote main CLI runs a `SessionStart` command hook for `compact`
and `clear`. It reads the current lease's reminder from a private JSON
file. Claude Code includes it in the first system-role message after
the boundary, prefixed with `SessionStart hook additional context:`
and with escaped reminder tags. This also works during a tool loop and
when the next input is already queued. Earlier messages stay unchanged.

The worker checks for a mirrored user block or a `hook_additional_context`
attachment in the current context. If the hook supplied no block, the
worker retries on the next input. Ordinary resumes and keepalive forks
replay the recorded attachment. After `/clear` the CLI writes under a new
UUID. Remote resumes keep the SDK staging directory so its mirror follows
the new JSONL. The control plane keeps the same session key.

Remote mode disables native Git instructions. After the first user
message Claude Code still sends a system-role message with the worker's
`# Environment` and `Today's date`. The CLI keeps the worker's time zone.
The fixed rule directs the model to use the device for tool calls and
convert the date to the device's time zone. The CLI appends changes to
the date or environment at the end of the conversation. The session ID
determines the private directory under the worker's state root. Reusing
the path avoids a directory update on that worker. A different root can
still produce an `# Environment update`.

## CLI subagents

Each subagent starts a new conversation. The `SubagentStart` hook adds
the fixed rule, the device block from the current lease and the project
instructions, in that order. Resumed leases probe the repository at startup
and collect full status in the background. Until it is ready, the
boundary hook has the probe without `# gitStatus`. A subagent waits up to
three seconds before using the same fallback.
Claude Code escapes the reminder tags in hook output and includes its own worker environment and date. See
[Claude Code](../agents/claude-code.md#what-circus-adds).
