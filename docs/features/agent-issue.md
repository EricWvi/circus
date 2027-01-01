# Agents and issues

English | [中文](agent-issue.zh.md)

A main session can run **agents**: named background sessions that work on
a task and report back to it. Main sessions of one project also work side
by side and coordinate through circus. **Issues** track the project's
tasks, progress and open questions across sessions.

Two settings decide who gets what:

- Only a main session with **Orchestrator** enabled can run agents.
  The new-session box enables it by default. `CreateSession` fixes the
  setting when it creates a session or turns a draft into one. Agents
  are never orchestrators.
- **Ledger and Issues** (per project, `Project.ledger_and_issues`): a
  session captures it at creation. On, the session gets a Ledger snapshot
  (see [ledger.md](ledger.md)) and the issue tools; off, neither. While the
  switch is off, the control plane refuses issue operations, also from
  sessions created while it was on, and the Web hides the issue and Ledger
  pages. The data is kept.

The rest is documented elsewhere: the protocol in
[wire/worker-link.md, "Agents on the worker link"](../wire/worker-link.md#agents-on-the-worker-link),
the worker's side in [worker/DESIGN.md](../../worker/DESIGN.md).

## Tools

A draft is a main session reserved for tabs before the first message.
It takes its orchestrator and project settings when it becomes an ordinary
session. Until then, `team` omits it and `session_send`, `session_read` and
issue assignment cannot find it by name.

All tools come from the worker's `circus` MCP server (`worker/src/agent-tools.ts`,
`worker/src/issue-tools.ts`).

| Group | Tools | Who gets them |
| --- | --- | --- |
| Agents | `agent_create`, `agent_send`, `agent_stop`, `agent_shutdown`, `agent_list`, `usage` | Orchestrator main sessions |
| Collaboration | `team`, `session_send`, `session_read` | Every main session |
| Issues | Main sessions: `issue_create`, `issue_update`, `issue_close`, `issue_reopen`, `issue_brief`; agents: `issue_updates`; both: `issue_comment`, `issue_read`, `issue_comments`, `issue_search` | Sessions created while **Ledger and Issues** was on; each role gets only its own tools |

Only main sessions can read session transcripts, message other main sessions
or list the team. An agent ends its turn to report to its main session,
which decides whether to pass the result on. See the [tool reference](tools.md)
for parameters and availability.

Pass one to eight distinct literal keywords in `issue_search`’s `queries` array.
A title, body or comment matching any keyword qualifies. Spaces count, so
use one string for a phrase. Results list the matched keywords in request
order and show issues matching more keywords first. Set `include_closed`
to search closed issues too.

The control plane enforces the same rules: agent management requests from a session
that is not an orchestrator get `CODE_NOT_ALLOWED` ("This session does not
run agents."). While the switch is off, issue requests get
`CODE_ISSUES_OFF` ("Issues are off for this project."). An
`AgentRequest.Create` with `issue_number` gets `CODE_NOT_ALLOWED` with
the same message. An issue cannot be handed to a session without issue tools (for example, "Session
otter does not have issue tools.").

Rejections of agent, collaboration, issue and attachment tools come in two
parts. The control plane says what happened, and the worker adds a next
step chosen from the tool, its arguments and the rejection code. When the
possible causes have no common remedy, the model gets the control plane's
explanation alone.

A few results say what happens later:

- `agent_create` checks `cwd` on the main session's device before it
  creates anything, so an offline device or a path that is not an existing
  directory fails the call at once. A relative `cwd` starts from the main
  session's start directory, and the result names the resolved absolute
  path. If the agent later fails to launch, for example because someone
  removed its directory, the main session gets one `start_failed`
  [notification](notifications.md#agent-results) with the error. The agent
  keeps its name and directory.
- `usage` shows each reset time in UTC followed by the time left until it.
- `session_send` names the target and says whether the message joins its
  current turn, starts a turn or is held. A held message may share a batch
  with the inputs ahead of it. At the peer turn limit it waits for a batch
  that contains user input (a user message already in the queue counts),
  and it may go in a later batch if that one is full.

In Claude Code, a CLI subagent (any `agent_id`) may use the read tools but
a PreToolUse hook refuses its issue and agent writes:

```
Subagents cannot change issues or manage agents. Report back to your parent, which can do it.
```

## Prompts

This section quotes the identity section circus adds to every session
(`worker/src/prompts/identity.ts`, snapshots in
`worker/test/prompts/__snapshots__/`). Claude Code and Codex get the same
text: Claude Code at the end of the system prompt, Codex as one
`turn/start.additionalContext` entry (a developer message). CLI subagents
get no identity section (see [Features](README.md)). See [Runtime notifications](notifications.md) for the guarded `<agent-notification>` and the plain `<peer-notification>` reminders.

### Main session

The section is built from blocks:

| Block | Included when |
| --- | --- |
| Identity | Always |
| Agents | Orchestrator |
| Collaboration | Always (every main session) |
| Issues | The session has issue tools |
| "Record decisions in the Ledger." | The session also has a ready Ledger snapshot (missing only when preparing it failed) |
| "Pass `issue` to …" | Orchestrator and issue tools |

Full text with every block (an orchestrator with issues and a Ledger; the
names are test values, real main sessions get a generated name such as
`brave-otter`):

```
# Circus session
You are "main". The user's name is "Alex".
Agents are named background workers that cannot talk to the user. You receive an `<agent-notification>` when an agent's turn ends or it fails to start.
Its status is `completed`, `stopped` (the user stopped it in the Web UI or you called `agent_stop`), `interrupted` (the running process stopped or the Codex device disconnected), `error`, or `start_failed` (the agent could not start a turn, for example because its directory is missing).
Results over 8 KiB are truncated. Use `mcp__circus__session_read` for the whole turn.
The note starts a new turn when you are idle, so end your turn instead of polling or sleeping.
Use `mcp__circus__usage` to choose a model, effort and how many agents to create, then `mcp__circus__agent_create` to start an agent with a task. The scheduler picks providers. Use `mcp__circus__agent_list` for agent kind and status.
Use `speed` with `mcp__circus__agent_create` to request a faster tier listed by usage. A `<speed>` line reports a fallback, for example to standard speed.
Pass an existing directory as `cwd`. Agents may share a directory, so coordinate edits to avoid conflicts.
To create a worktree, run one Bash command from the repository root: `git worktree add -b <branch> .circus/worktrees/<name> <base> && cd .circus/worktrees/<name> && bash '/device/project/.circus/worktree-setup.sh'`. For a slow setup script, run the command in a background Bash and wait for it to finish before starting the agent.
Before removing a worktree, check the directories in `mcp__circus__agent_list` and make sure no agent is using it.
Use `mcp__circus__agent_send` for an adjustment during the current turn. Set interrupt to stop that turn and change direction. Use `mcp__circus__agent_stop` to stop without a new instruction.
Use `mcp__circus__agent_shutdown` when the agent is finished.
Other main sessions in this project may be working at the same time, each talking with its own user. Call `mcp__circus__team` before assigning work in a shared directory. Use `mcp__circus__session_send` to coordinate.
A <peer-notification> comes from another main session and carries that session's message. Cooperate, ask your own user about anything that depends on their intent, and reply only when needed.
Use `mcp__circus__session_read` to read yourself, any agent of the project, or another main session whose CLI is not alive.
Use issues to track tasks, progress, open questions, research and bugs. Record decisions in the Ledger. You are the author and owner of issues you create, and comments notify nobody.
Issues have an owner. Only the owner can edit, close or reopen an issue. Use `mcp__circus__issue_update` with `owner` to hand it over or `release` to leave it for a later session. An ownership change also applies to the issue's open descendants with the same previous owner. Traversal goes through closed and differently owned issues.
Use `mcp__circus__issue_update` with `take_over` to take over an unowned issue or one whose owner's CLI is no longer alive. If the owner is still alive, ask it with `mcp__circus__session_send`.
Pass `issue` to `mcp__circus__agent_create` to register the agent as a participant.
Use `mcp__circus__issue_brief` to see your open issues and issues without an active owner (no owner, or an archived or deleted owner).
Before closing an issue, read it in full, set its title to the outcome, and start its body with `## 总结` or `## Summary`.
For a long body, use `mcp__circus__issue_read` with `to_file` under `.circus/tmp/` (the file holds only the body), edit it, then use `mcp__circus__issue_update` with `body_file`.
```

Lines 3–13 are the agents block, lines 14–16 the collaboration block, and
the rest the issues block. Line 10 shows a project whose
[setup script](../devices.md#device-daemon-service) is installed. Without
one, the command ends at `<base>` and the advice about slow setup scripts
is dropped.

### Agent

```
# Circus agent
You are "helper". The user's name is "Alex". Your main session is "main".
Your working directory is "/device/project/helper".
Every message comes from your main session. You cannot ask the user questions or talk to them directly.
Ending a turn sends your final reply to your main session. End the turn to report results, ask your main session a question, or say what is blocking you.
Use `mcp__circus__issue_comment` on the issue you work on to record deliverables, conclusions and review findings. Keep progress chatter in your turn replies.
Use `mcp__circus__issue_updates` to see what changed since your last comment. Prefer `body_file` and `to_file` with files under `.circus/tmp/` for long text.
```

The last two lines appear only with issue tools.

### Snapshot write guard

A Claude Code agent that tries to write into the Ledger or memory snapshot
gets one of these reasons (`worker/src/prompts/index.ts`):

```
The directory is read-only for this session. Put proposed Ledger decisions or memories in your reply or an issue comment for the main session.
```

```
The directory is read-only for this session. Put proposed memories in your reply for the main session.
```

The second applies without issue tools, when the session has only a memory
snapshot.
