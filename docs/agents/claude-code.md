# Claude Code: notes for circus

English | [中文](claude-code.zh.md)

What we have learned about Claude Code that circus needs in order to keep
supporting it. Only facts that affect how the worker launches the CLI, what
ends up in the model's context and whether the prompt cache holds belong
here; general Claude Code documentation does not. The Codex counterpart is
[codex.md](codex.md).

What the CLI does when Opus 5.6's safety classifiers flag a request (model
fallback or refusal, depending on `switchModelsOnFlag`) is in
[claude-code-safeguards.md](claude-code-safeguards.md).

Unless stated otherwise, the facts below were measured on 2026-12-12 with
Claude Code 2.1.330 (Agent SDK 0.3.330), launched by the worker's real
`SessionRunner` against a fake Messages API that recorded each request.
The worker now pins Claude Code 2.1.358 (Agent SDK 0.3.358). The upgrade
re-ran the request capture, where the prompt prefixes still matched. Of
circus's injected text, only three sentences in the remote Bash and Read
tool descriptions changed, to follow what the tools now do. The upgrade did
not re-measure every fact here one by one (see the
[0.3.358 upgrade record](sdk-upgrades/claude-agent-sdk-0.3.358.md#model-requests)).

## Principle: control the loading, not the content

Circus does not control most of what the CLI sends. The system prompt, the
built-in tools and their descriptions, the skills list and the reminders
change with every Claude Code release, and differ between credential types
(see "API key and OAuth" below). Version pinning and the upgrade checks in
[sdk-upgrade.md](sdk-upgrade.md) make such changes visible; they cannot stop
them.

What circus does control is the set of inputs the CLI loads from:
environment variables, `HOME` and `CLAUDE_CONFIG_DIR`, setting sources,
MCP configuration, hooks, the working directory and its ancestors, and
circus's own system prompt append. The prompt cache only hits, and keepalive
only pays off, when two requests share a byte-identical prefix, so the rule
is: **every CLI process that continues the same conversation must load from
the same inputs**. That covers the main CLI across restarts and leases, local
and remote mode,
and the keepalive fork. Anything taken from the user's machine (the real
`~/.claude`, `~/.claude.json`, CLAUDE.md files above the project) is an input
circus does not control and should not be loaded.

## Request shape

The first request of a session is one `POST /v1/messages?beta=true`
(streaming). No auxiliary request (title generation and the like) is sent
before it. In order:

- **`tools`**: the directly loaded tools (13 for a main session: Agent,
  AskUserQuestion, Bash, Edit, Read, Write, ListAgents, ReportFindings,
  ScheduleWakeup, Skill, ToolSearch, Workflow and a `defer_loading`
  placeholder). All other tools, circus MCP tools included, are deferred:
  only their names reach the context, and the model loads a definition through
  ToolSearch. Tool definitions are about 58 % of the first request.
- **`system`**: three text blocks.
  1. A billing header, `x-anthropic-billing-header: cc_version=…;
     cc_entrypoint=sdk-ts;`, with no `cache_control`.
  2. The SDK identity line.
  3. The main prompt, followed by circus's append (see below).
- **`messages[0]`** (user): `<system-reminder>` blocks for native auto memory
  (`MEMORY.md` when the snapshot is writable), native Git and attribution
  reminders when enabled, then project instructions, the remote device
  block when applicable and the original user input.
- **`messages[1]`** (role `system`, a mid-conversation system turn):
  environment (cwd, platform, model), the deferred tool names, the subagent
  types, the skills list (about 2.3k tokens), permission mode notes and the
  date.

Other body fields that circus influences: `model`, `output_config.effort`
(the session effort, initially `medium` unless specified), and `safeguards`, which carries the
permission mode, cwd, `HOME` and the allow and deny rules (circus's
`allowedTools` appear there with source `cliArg`).

The worker sends [runtime notifications](../features/notifications.md) in user content, each inside `<system-reminder>`. Claude can prefix synthetic messages with `[MESSAGE FROM NON-USER SOURCE - NOT USER INPUT]` outside the wrapper.

## Prompt caching

The CLI marks cache breakpoints with `cache_control: {"type": "ephemeral"}`
on `system[1]`, `system[2]` and `messages[1].content[0]`. A breakpoint caches
the prefix up to and including its block, in the order `tools`, `system`,
`messages`; `ephemeral` is the only type and the cache expires unless it is
read again within its TTL.

- With an OAuth token the breakpoints carry `ttl: "1h"` (and the
  `extended-cache-ttl-2025-04-11` beta). With an API key there is no `ttl`,
  which means 5 minutes. Keepalive intervals have to follow the TTL actually
  sent.
- Because `tools` come first, any difference in the directly loaded tools
  (for example an MCP server whose tools are not deferred) misses the whole
  cache. A difference in deferred tool names, skills or environment misses
  from `messages[1]` on.
- Circus's append is part of `system[2]` and is fixed for the life of a CLI
  process; changing it misses everything after `system[1]`.

The CLI's main prompt says "The system may send updates, reminders, or
modifications to rules via mid-conversation system turns." Such a turn is a
`role: "system"` message inside `messages`, not the top-level `system`
field. The API only accepts it after a user message, as the last message or
followed by an assistant turn, so it is always appended at the current end
of the conversation and every byte before it stays the same: the cache still
hits, and from the next request on the new message is part of the prefix.
`messages[1]` of the first request is such a turn. The keepalive capture
checks an unchanged conversation across two turns. It does not exercise
newly loaded deferred tools or environment updates.

Changing the system prompt mid-session would invalidate the cache from
`system[2]` onward. circus delivers [approvals and questions](../features/approvals.md)
through tool results and later user messages. For tool approvals,
`canUseTool` tells the model that the user has been asked. If Claude Code
blocks the call before that callback, its rejection reaches the model
unchanged and circus creates no approval. Permission changes leave the
system prompt intact.

## What circus adds

The worker builds both CLIs' prompts in `worker/src/prompts/`. For Claude
Code it appends Ledger, attachments, the fixed remote `# Device` rule,
identity and memory to the `claude_code` preset in that order. It skips absent sections
and separates the others with blank lines.

Every main session receives collaboration instructions and the
`team`, `session_send` and `session_read` tools. Orchestrators also get the
agent instructions and `agent_create`, `agent_send`, `agent_stop`,
`agent_shutdown`, `agent_list` and `usage`. Agent sessions receive neither
tool group. An agent reports by ending its turn. Its main session decides
whether to forward the result to another main session.

Issue tools and identity instructions follow the session's
captured **Ledger and Issues** setting. The instruction to record decisions
in the Ledger requires a Ledger path.

Claude Code uses the mounted tool groups to build `allowedTools` and
the corresponding subagent hook matchers.

The first recorded user message carries
[project instructions](../features/project-instructions.md). The worker
reads local files. The remote daemon returns them in `project_context`.
Both read `CLAUDE.md` then `.claude/CLAUDE.md` at each level from the Git
root down to the start directory. Resumes and keepalive forks replay the
recorded text. Project files never enter the saved system prompt.

In [remote mode](../features/remote-mode.md), the device reminder follows
the project block. Remote leases probe Git on resume and fetch full status
in the background for hooks and subagents. The main conversation replays
the original snapshot. Native environment and date messages still describe
the worker.

In both modes the `SessionStart` hooks for `compact|clear` refresh
project instructions after automatic compaction, `/compact` or `/clear`.
The command reads a private file that the worker replaces atomically.
SDK callbacks split long instructions into parts of at most 10,000 UTF-16
code units so the CLI keeps the full text. After `/clear`, both the main
CLI and keepalive forks replay only the new history and its hook output. The worker
checks the mirrored transcript for a user block or hook attachment and
retries on the next input if delivery is still pending.

CLI subagents (Explore, Plan, general-purpose and the like) get a separate,
smaller context through `SubagentStart`. They get the latest project instructions
from launch, compaction or clear, preceded in
remote mode by the fixed rule and the current lease’s device reminder. They report to their parent CLI,
so they get no identity note, and the Ledger, attachments and memory sections
are not part of it either. They can call the main thread's circus tools,
but a PreToolUse hook refuses issue and agent writes from any subagent
("Subagents cannot change issues or manage agents. Report back to your
parent, which can do it."), and file writes and issue exports to files
from Explore and Plan.

Writable memory uses Claude Code's native auto memory with
`autoMemoryEnabled: true` and `autoMemoryDirectory`. Circus adds only the
collector note to the append. With read-only memory or no directory, the
worker disables native auto memory and leaves the directory unset.

For the same Claude session ID, memory path and read-only flag, the worker
reuses the saved read-only index across CLI starts and leases. If the worker
has no saved launch prefix, a real launch reads the current index locally
or from the device.

With a matching saved launch prefix, a keepalive fork reproduces circus's
append byte for byte. A changed memory path or read-only flag skips the
fork with `PREFIX_CHANGED`. Without a saved prefix a local fork rebuilds
the append and rereads any read-only index. A remote fork is skipped and
reports `FAILED`.

Only writable memory gets the collector note. It specifies a flat directory
with at most 200 UTF-8 files, 64 KiB per file and 2 MiB total. Names must
match `[A-Za-z0-9._-]+\.md`, fit in 255 bytes and be unique ignoring case.

Agents and sessions with `snapshotPathsReadOnly` share the same read-only
memory section across both CLIs. Circus names the directory, explains how
to read and verify memories, prohibits writes and includes the truncated
`MEMORY.md` index. An empty read-only index or a missing memory path leaves
out the section. See `worker/test/prompts.test.ts` and the per-scenario
snapshots in `worker/test/prompts/__snapshots__/`.

On 2026-12-12, before this change, circus's append measured about 1.8k
tokens for a main session, or about 2.8k tokens including the CLI's Memory
section and circus tool names. These figures need to be measured again.

## Load inputs today

| Input | Local main CLI | Remote main CLI | Keepalive fork |
|---|---|---|---|
| `settingSources` | `[]` | `[]` | `[]` |
| `strictMcpConfig` | on | on | inherited from main |
| Programmatic hooks | worker hooks | worker hooks | none |
| Tool list | CLI preset | fixed list from the preset probe | same as main |
| Working directory | project | session-specific private directory (`acquireRemoteDirectory`) | same as main |
| Device facts | native | first recorded input, then a hook at compaction or clear | replayed transcript |
| Project instructions | worker, first message and boundary hook | daemon, first message and boundary hook | replayed transcript |
| `HOME` | unchanged | unchanged | unchanged |
| `CLAUDE_CONFIG_DIR` | shared at launch, SDK staging on resume | same as local | `<data>/claude-config` |

The worker creates the shared directory with mode 0700 and overrides any
inherited config path. Only Claude Code populates it. Resumes link entries
into the SDK staging directory, skipping symlinks. Keepalive forks use
the fixed path when the staged transcript is found. Both main CLIs
stay in staging on resume so that the SDK also mirrors the new JSONL
after `/clear` changes the CLI session UUID. This changes the
`rule_roots.userSettings` metadata. The prompt prefix stays the same.
The model probe uses the fixed path. The remote preset
probe has a disposable directory. Git and SSH still use the user's home.

Neither mode loads user or project settings, hooks, skills, plugins,
`~/.claude.json`, project `.mcp.json` or instructions above the project root. Only
programmatically supplied MCP servers are available. Machine-managed
settings still apply. Only remote mode disables Git instructions. Forks
omit worker hooks and inherit strict MCP configuration. Removing
`disableAllHooks` left normalized requests unchanged.

### Remaining limitation

- **claude.ai connectors are not disabled explicitly.** The worker sets
  neither `ENABLE_CLAUDEAI_MCP_SERVERS=false` nor `disableClaudeAiConnectors`.
  Providers use a long-lived OAuth token (`CLAUDE_CODE_OAUTH_TOKEN`), which
  does not load connectors, so this only matters if a provider ever uses
  claude.ai login credentials.

## Context baseline

Historical measurements before input isolation (input plus cache creation plus cache read,
real API, OAuth, 2.1.330; not repeated on 2.1.358):

| Scenario | Tokens |
|---|---|
| Main session, empty `HOME` | 19,355 |
| Agent, empty `HOME` | 16,659 |
| Main session with a user's `~/.claude` configuration | 20,408 |

The `used_tokens` of the worker's `KIND_CONTEXT` event matched these numbers.
An agent uses about 2.7k fewer tokens, mostly because it has no
AskUserQuestion tool (about 1.5k) and shorter Ledger, Library and identity
prompts. These numbers predate session attachments: agents then had a
shorter Library section and now have no attachment section. The `count_tokens` endpoint reports about 2.2k more than the real
request for the same body, so use it only for relative sizes.

## API key and OAuth

The same launch produces different requests depending on the credential:

- OAuth adds the `oauth-2025-04-20` and `extended-cache-ttl-2025-04-11`
  betas and the 1-hour TTL on the cache breakpoints.
- OAuth adds the RemoteTrigger deferred tool and the `schedule` skill.
- ScheduleWakeup's description is written for a 5-minute cache with an API
  key and for a 1-hour cache with OAuth.

Compare captures of the same credential type when checking an upgrade.

## Measuring

`claude-remote-resume` changes Git history between leases and checks
that the original device block immediately precedes the first input,
replays byte for byte and causes no directory update. The `claude-remote-boundaries`
capture queues input during `/compact` and covers `/help`, `/clear` and resume.
`claude-remote-auto` reports 990,000 input tokens with a tool call to
force automatic compaction inside a turn. `claude-remote-clear-keepalive`
clears on the second lease and checks the new history, device block and
fork prefix on the third. `claude-remote-help` resumes
after only a local command. `claude-remote-fresh` discards the mirrored
history but leaves the local JSONL before a fresh start. The local resume,
date, UTC and remote SessionStart hook probes cover native attachments.
Set `CAPTURE_MIDNIGHT=1` to include the in-process date change. The wait
uses the time remaining until the selected zone's next midnight.

Run `npm -w worker run capture` from the repository root. See
[setup and comparison](sdk-upgrade.md#capture-model-requests). The real
runner uses a fake OAuth credential and a local Messages API for the local
main session, read-only agent, remote main session with a fake device and
local and remote keepalive. The hostile local main and keepalive scenarios check for
leaks from home, ancestors and project settings. Each local and remote subagent scenario has
the main thread start a general-purpose and an Explore subagent and records
each one's first request. The child's first user message must contain its
prompt and the request must have no tool result. The scenario runs in `bypassPermissions`, because auto mode's
classifier refuses the fake Agent calls. Each keepalive dump ends with the fork and the next main
request in order. The prefix check compares the original tools, system blocks
and message history byte for byte, dropping cache markers and the last user
message. A separate check compares the entire request body with the same
exclusions. On 2.1.358 the prompt passes while the full body differs in
session metadata and `safeguards`, as on 2.1.330.

For real counts, export an OAuth token as `CIRCUS_CAPTURE_CLAUDE_TOKEN` and
keep your proxy variables (including `HTTPS_PROXY`) in the environment.
Without them this network returns HTTP 403 `network_edge_blocked`. This
sends the local main and agent first requests once each to the real API
and writes `*.usage.json` with input, cache creation, cache read and their
sum. Unset the variable to return to offline capture.

## Speed and effort

For each resolved `supportedModels()` row, `supportsFastMode` enables Fast.
Standard leaves fast mode off. A live change uses `applyFlagSettings`.
Fast and Standard have separate prompt caches. The worker reports the
actual tier from init and result, including standard during cooldown.
When `supportsEffort` is false the row offers no effort. Otherwise
`supportedEffortLevels` supplies the choices. Only a missing list defaults
to low, medium, high, xhigh and max.
