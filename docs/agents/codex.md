# Codex: notes for circus

English | [中文](codex.zh.md)

What we have learned about Codex that circus needs in order to keep
supporting it. Only facts that affect how the worker launches `codex
app-server`, what ends up in the model's context and whether the prompt cache
holds belong here; general Codex documentation does not. The Claude Code
counterpart is [claude-code.md](claude-code.md); upgrade steps are in
[sdk-upgrade.md](sdk-upgrade.md).

Unless stated otherwise, the facts below were measured on 2026-12-12 with
Codex 0.172.0 (the binary the worker pins), launched by the worker's real
`CodexSessionRunner` and `CodexProcesses` against a fake Responses API that
recorded each request.

## Principle

The same rule as for Claude Code ([claude-code.md](claude-code.md#principle-control-the-loading-not-the-content)):
circus cannot control the base instructions or tool definitions,
which change with every Codex release, but it controls the inputs Codex loads
from, and every app-server that continues the same thread must load from the
same inputs. Local and remote mode differ only in whether commands run
through the daemon.

## Request shape

The first request of a turn is one streaming `POST /v1/responses` in the
"lite" form (header `x-openai-internal-codex-responses-lite: true`): `instructions` is empty and the
`tools` field is unused. Everything is an ordered `input` array:

1. **developer, `additional_tools`**: namespace `functions` with `exec`,
   `wait`, `request_user_input`, `request_user_input_async` and
   `send_message_to_user_async`; namespace `clock` with `sleep`. About 4.9k
   tokens, almost all of it `exec`. Agents omit both question tools.
2. **developer**: the base instructions ("You are Codex, an agent based on
   GPT-6…"), about 5.1k tokens.
3. **developer**: `<permissions instructions>` (follows circus's permission mode),
   `<collaboration_mode>`, and `<tools>Deferred tool namespaces: -
   mcp__circus</tools>`.
4. **user**: the project instructions (`# AGENTS.md instructions for <cwd>`)
   and `<environment_context>` (cwd, shell, date, time zone, permissions).
5. **developer**, one message per circus context entry, each wrapped in a tag
   named after its key (`<circus_001>`, …, `<circus_memory_001>`). See "What
   circus adds".
6. **user**: the turn's input.

`exec` is a code-mode tool: the model writes JavaScript that runs in a V8
isolate and calls nested tools through a global `tools` object (`apply_patch`,
`exec_command`, `write_stdin`, `view_image`, the MCP resource tools, `clock__curr_time`). The circus MCP server is a deferred namespace, and
its tools are called as `tools.mcp__circus__agent_create(...)`, so the
`mcp__circus__…` names in circus's prompts match what the model sees.

Other body fields: `model`, `reasoning.effort` (Codex picks its own default,
`low` in the capture, when circus sets no effort), `store: false`,
`parallel_tool_calls: false` and `prompt_cache_key`. Metering data travels in
HTTP headers (`originator: circus`, `x-codex-turn-metadata` with the sandbox
mode, model and effort), not in the prompt.

The worker sends [runtime notifications](../features/notifications.md) in user content, each inside `<system-reminder>`. Codex receives the same background warning as Claude in `turn/start` or `turn/steer`. It has no native equivalent.

## Prompt caching

`prompt_cache_key` is the thread id, so the cache is partitioned per thread;
this is why a thread keeps its cache across a change of account (D142). The
circus entries sit after the environment context and before the turn's
input, so a change in them misses only from there on.

Codex remembers entries by key. In both switch captures the second
request keeps the first request as a byte-for-byte prefix. Switching
from Full Access to Ask appends the native permission update and one
circus instruction (`circus_004` in this capture). Going from Ask to
Full Access appends the native update alone. The old instruction stays
in history, so it explicitly names the two modes where it applies.

The store of sent entries lives only in the app-server's memory. A thread
resumed by a new app-server (after the lease is released when idle for an
hour, a worker restart, a lease on another worker or a provider change)
starts with an empty store, so its first turn appends every circus entry
again, about 6.8 KB for a main session, after the existing history. The
cached prefix stays intact. The capture scenario `codex-main-resume` shows
this.

## What circus adds

The worker builds both CLIs' prompts in `worker/src/prompts/`. On each
`turn/start`, Codex receives Ledger, Library, identity, approval and memory
in that order through `additionalContext`. `codexInstructions` in
`worker/src/codex/thread.ts` splits the text into entries of at most 4,000
bytes, using `circus_001` onwards for instructions and `circus_memory_001`
onwards for memory.

Every main session receives collaboration instructions and the
`team`, `session_send` and `session_read` tools. Orchestrators also get the
agent instructions and `agent_create`, `agent_send`, `agent_stop`,
`agent_shutdown`, `agent_list` and `usage`. Agent sessions receive neither
tool group. An agent reports by ending its turn. Its main session decides
whether to forward the result to another main session.

Issue tools and identity instructions follow the session's
captured **Ledger and issues** setting. The instruction to record decisions
in the Ledger requires a Ledger path.

Only main sessions in Ask or Auto-review receive the approval entry.
It comes last among the instructions, so omitting it in Full Access
leaves all other keys untouched. Synchronous questions tell the model
to stop in the tool result. Async questions let it keep working.
See [Approvals and questions](../features/approvals.md) for the exact messages.

Codex has no native memory. For writable memory, circus supplies the
directory, instructions adapted from Claude Code's native `# Memory`
section (same file format and rules), the collector note and the truncated
index. The full text is in [features/memory.md](../features/memory.md#codex-main-session).

Only writable memory gets the collector note. It specifies a flat directory
with at most 200 UTF-8 files, 64 KiB per file and 2 MiB total. Names must
match `[A-Za-z0-9._-]+\.md`, fit in 255 bytes and be unique ignoring case.

Agents and sessions with `snapshotPathsReadOnly` share the same read-only
memory section across both CLIs. Circus names the directory, explains how
to read and verify memories, prohibits writes and includes the truncated
`MEMORY.md` index. An empty read-only index or a missing memory path leaves
out the section. See `worker/test/prompts.test.ts` and the per-scenario
snapshots in `worker/test/prompts/__snapshots__/`.

On 2026-12-12, before this change, circus's entries measured about 1.6k
tokens for a main session. This figure needs to be measured again.

Launch settings that change what the model sees (`worker/src/codex/processes.ts`,
`worker/src/codex/thread.ts`):

- `skills.include_instructions=false` removes the entire skills catalog.
- `agents.enabled=false`, `features.multi_agent=false` and
  `features.multi_agent_v2=false`: no Codex subagent tools (they would add
  about 1.6k tokens); circus agents replace them.
- Main sessions enable `features.default_mode_request_user_input` for
  synchronous questions outside Plan mode. Agents set
  `tools.experimental_request_user_input.enabled=false` to remove both
  question tools. The model catalog still supplies `send_message_to_user_async`.
  Its message stays in the agent's own transcript.
- Both set `features.goals=false`. In a 0.172 app-server probe,
  `thread/goal/set` on an idle thread produced `turn/started` without a
  client `turn/start`. The worker needs to initiate each turn to track it.
- `project_doc_fallback_filenames = ["CLAUDE.md"]`: a project without
  `AGENTS.md` gets its `CLAUDE.md`, still under the `# AGENTS.md instructions`
  heading. `@` imports are not expanded.
- `mcp_servers.circus` with `default_tools_approval_mode = "approve"`.
- `CODEX_INTERNAL_ORIGINATOR_OVERRIDE` sets the `originator` header.

## Load inputs today

| Input | Local | Remote |
|---|---|---|
| `CODEX_HOME` | worker-managed, one per provider under the worker's data directory (`codex/<sha256 of the provider id>`) | the provider's home plus `remote/<device id>`, with an `environments.toml` that points at the device and sets `include_local = false` |
| Environment | the worker's, minus `OPENAI_*`, `CODEX_*` and the parent Claude session variables | same |
| `HOME` | the worker's real `HOME` | same |
| Project instructions | `AGENTS.md`, else `CLAUDE.md`, read by Codex in the project | read by Codex on the device through the exec server |

Because `CODEX_HOME` is not `~/.codex`, the user's `~/.codex/AGENTS.md`,
`config.toml` and plugins are not loaded.

Codex still scans skill directories including `$HOME/.agents/skills`.
With the catalog disabled, neither built-in nor user skill listings reach
the model. Commands retain the worker's real `HOME`. The four captures
with an empty home all lost the `<skills_instructions>` block (2,255 bytes
in this worktree, including the temporary skill root path).

Known gaps against the principle:

- **ChatGPT login is not covered.** The capture used an API key. With a
  ChatGPT login, plugins and apps (ChatGPT connectors) may add tools or
  instructions; capture once through a recording proxy with a real ChatGPT
  provider.

## Context baseline

Historical measurements with the catalog enabled, counted with tiktoken `o200k_base` and
scaled by 1.036 (a real `codex exec` request reported 3.6 % more than
`o200k_base` for the same body; the GPT-6 tokenizer was not available):

| Scenario | Tokens |
|---|---|
| Main session, empty `HOME` | ≈13.0k |
| Agent, empty `HOME` | ≈12.1k |
| Main session with a user's `~/.agents/skills` | ≈16.8k |

By source (main session, `o200k_base`): tools 39 %, base instructions 40 %,
skills, permissions, collaboration mode and deferred tools 7 %, project
instructions and environment 2 %, circus's entries 13 %.

## Measuring

Run `npm -w worker run capture` at the repository root. See
[setup and comparison](sdk-upgrade.md#capture-model-requests). Check the
local Full Access and Ask main sessions, the agent and the project with
only `CLAUDE.md` for the absence of `<skills_instructions>`.

The tool points the app-server at a fake Responses API by appending `-c` overrides to
the worker's command line: a `model_provider` entry with the fake base URL and
`requires_openai_auth = false`, logged in with an API key. Everything else
(the `thread/start` config, the circus MCP mount, `additionalContext`) comes
from the worker's code. A ChatGPT login cannot be used this way: the worker
hands the ChatGPT tokens to the `CODEX_HOME` it manages, so `auth.json`
cannot be copied in.
