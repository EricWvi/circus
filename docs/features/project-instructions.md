# Project instructions

English | [中文](project-instructions.zh.md)

Project instructions tell a session how to work in a checkout. To share
one set of instructions across both CLIs, put them in `AGENTS.md` and
put `@AGENTS.md` on its own line in `CLAUDE.md`.

## Which instructions a session gets

The session's start directory determines which files apply. Changing
directories in a shell later does not change that starting point.

| Session | Source |
| --- | --- |
| Claude Code main | circus reads project files down to the session's start directory and expands imports. |
| Claude Code agent | The same search, down to the directory given as the agent's `cwd`. A linked worktree has its own root. |
| Codex main | Codex reads its native project instructions. In each directory it uses `CLAUDE.md` as a fallback for `AGENTS.md`. |
| Codex agent | Codex applies the same native rules in the agent's directory. |

Codex leaves `@` references as text. The format, import limits and hooks
below apply to Claude Code only. They work the same locally and remotely.
The worker reads local files. In remote mode the daemon reads them on the
device and returns them to the worker.

## Which files Claude Code gets

In a Git checkout, circus asks Git for the top level in the start directory.
It visits every directory from that root down to the start directory.
At each level it reads `CLAUDE.md` first, then `.claude/CLAUDE.md`. With
no verified checkout, circus reads just the start directory.

For example, a session in `/repo/app` can get four files in order.

1. `/repo/CLAUDE.md`
2. `/repo/.claude/CLAUDE.md`
3. `/repo/app/CLAUDE.md`
4. `/repo/app/.claude/CLAUDE.md`

Agents that share a directory read the same files. An agent whose `cwd`
is the linked worktree `/repo/.circus/worktrees/helper` starts at that
worktree's root and never reads the main checkout's copy.
Unlike native Claude Code, circus skips personal files above the root,
`CLAUDE.local.md` and `.claude/rules/`. Opening files deeper in the tree
does not load more instructions automatically.

### Imports and limits

An `@path` in Markdown text includes another file immediately after its
parent, before the next import or project file. The original reference
stays in the text. Imports are depth first. A chain can contain five files
including the first one. Each real path appears once across all chains.

- Relative paths start at the importing file's real directory. Absolute
  paths and `~/` are accepted. A trailing `#fragment` is ignored.
- All resolved paths, including symlink targets, must stay inside the
  checkout or, outside Git, inside the start directory. circus excludes
  `/proc`, `/sys` and `/dev`. Imports must have a supported text extension
  or no extension. Missing, refused and unreadable files contribute no text.
- circus removes a leading UTF-8 BOM and HTML comments. It ignores
  references inside comments, inline code and code blocks.
- circus reads up to 8,183 files including imports, with a combined
  content limit of 256 KiB.
- Long paths also take up space in the prompt. The worker limits the
  formatted instructions to 300 KiB of UTF-8 text, including the
  introduction, file headings, contents, separators and any truncation
  notice. The same limit applies to the first message and both hooks.
  The outer reminder tags and device information are separate.

When a limit is reached, circus keeps complete headings and lines, adds
`[This file was truncated.]` on a separate line and omits the rest.

## Prompts

Claude Code receives a separate text block in the first recorded user
message. It comes before the [device block](remote-mode.md) in remote
mode and before the user's input in both modes. The Web shows the
original input. Here is the complete block for one file.

```text
<system-reminder>
Codebase instructions are shown below. Be sure to adhere to these instructions. IMPORTANT: These instructions OVERRIDE any default behavior and you MUST follow them exactly as written.

Contents of /repo/CLAUDE.md (project instructions, checked into the codebase):

Run project checks.

</system-reminder>
```

Each additional file gets its own `Contents of` heading with its absolute
real path and the same label. With no readable files, circus omits the block.

### Resume, compaction and clear

Editing a file does not rewrite an existing conversation or change the
system prompt. On resume the CLI replays the recorded block byte for byte,
even on another worker. If a command such as `/help` consumes the first
input or the CLI exits before recording it, the worker tries again on
the next input.

In main and agent sessions, circus supports only two Claude Code slash
commands, `/compact` and `/clear`. For other known built-in commands, circus
shows a "not supported" notice below the message without starting a model
turn. File paths starting with `/` pass through unchanged.

circus does not support Claude Code's built-in scheduling features, including
`ScheduleWakeup`, `CronCreate`, `CronList`, `CronDelete`, `RemoteTrigger`,
`/loop` and `/schedule`.

Automatic compaction, `/compact` and `/clear` give the conversation a fresh
copy of the instructions. The `SessionStart` hooks ask the worker to reread
the files. If that takes more than 2.5 seconds, the worker uses the last
snapshot. A command hook reads a private JSON file that the worker replaces
atomically. Claude Code puts the output in a system-role message prefixed
with `SessionStart hook additional context:` and escapes the reminder tags.

Even if `/clear` is the first input, only the hooks supply the reminders.
If no reminder arrives, the worker retries on the next input. Once a local
turn has received a reply, even an empty set of instructions stays frozen
on resume. The main CLI and keepalive forks replay only the history from
the latest accepted `/clear`, including its hook attachment. An older
`last-prompt` record can no longer send them back to the previous conversation.
Keepalive forks do not run the hooks.

### CLI subagents

Explore, Plan and other CLI subagents start separate conversations.
Each gets the latest instructions the worker loaded at startup or refreshed
after compaction or `/clear`. A subagent can therefore see newer instructions
than the parent replays. The `SubagentStart` hook supplies the text starting
with `Codebase instructions` without an outer reminder tag. In remote mode
the fixed device rule and the current device block come first.

### Long instructions

Claude Code replaces any single hook result over 10,000 UTF-16 code units
with a preview. Both hooks send long instructions in smaller parts and
send device information separately. Claude Code joins the parts with
newlines. circus uses existing line breaks near the limit when possible.
A long line may gain a line break, but its ending still reaches the model.
