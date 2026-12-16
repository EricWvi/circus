# Upgrade record for Codex 0.178.0

2026-12-16 · Linux x64 · Node 24.20.0

The worker moved from `@openai/codex` 0.172.0 to 0.178.0. We followed the
[upgrade procedure](../sdk-upgrade.md), checked the Rust sources at
[`rust-v0.178.0`](https://github.com/openai/codex/tree/rust-v0.178.0/codex-rs)
(commit `1009efd55b93`), and read the release notes for
[0.173](https://github.com/openai/codex/releases/tag/rust-v0.173.0),
[0.174](https://github.com/openai/codex/releases/tag/rust-v0.174.0),
[0.175](https://github.com/openai/codex/releases/tag/rust-v0.175.0),
[0.176](https://github.com/openai/codex/releases/tag/rust-v0.176.0),
[0.177](https://github.com/openai/codex/releases/tag/rust-v0.177.0) and
[0.178](https://github.com/openai/codex/releases/tag/rust-v0.178.0).

Much of what the worker relies on in Codex is not a public interface: the
launch overrides, the rollout files and SQLite databases in its home, and
experimental app-server methods. Most of this record checks those against
the source.

## Running the collector

We ran `task sdk-upgrade KIND=codex VERSION=0.178.0` from a clean worktree.
The baseline install and its double capture, the target install, manifest
and protocol generation, the script tests and all four Go fixture packages
passed. The surface diff exited 1, as expected when files change. In the
selected protocol bindings, 18 files changed and 39 files were added for
the types they now depend on.

Three steps failed. Type checking failed in history reconciliation. The
new capture stopped on a missing direct question tool, so the collector
skipped the comparison. The worker suite failed 131 of 1503 tests across
six files. Three changes addressed those failures:

- The fake app-server still identified itself as 0.172.0, so
  initialization failed before tests could drive turns or shutdown. We
  updated the version fixtures, the artifact expectations and the Web
  mock, along with the lockfile and the generated Linux and macOS
  manifest.
- The guard that protects the history projection (see
  [Projection and recovery](#projection-and-recovery)) rejected migration
  11, both when replacing a local rollout and on a remote cold resume. We
  checked the new schema before changing the guard.
- The synchronous question tool moved into the deferred catalog, which the
  model reaches through Code Mode. The old assertion only looked for a
  direct tool, so it missed this path. The capture and the main-session
  test now ask the real Code Mode host what the model can call.

We then repeated the collector with `REUSE_BASELINE=038b02e9bfe2`. The
repeat captured the old pin in a temporary checkout and regenerated the
target in the working tree. Both versions passed their normalized double
captures, and the comparison completed.

## Launch configuration

The worker passes its launch overrides from `processes.ts` to
`codex app-server` as `-c` flags. The [CLI dispatch](https://github.com/openai/codex/blob/rust-v0.178.0/codex-rs/cli/src/main.rs)
handles the app-server in a separate branch. That branch skips the
interactive usage warning but **still validates the keys**: it calls
[`validate_server_overrides`](https://github.com/openai/codex/blob/rust-v0.178.0/codex-rs/cli/src/config_override_args.rs)
and checks the result before starting stdio. The exception for saved
feature toggles on the default Unix daemon socket does not apply here.
Validation calls `legacy_keys()` in `utils/cli/src/config_override.rs`
against [`legacy_fields.rs`](https://github.com/openai/codex/blob/rust-v0.178.0/codex-rs/utils/cli/src/legacy_fields.rs),
and with the real binary an unknown field failed at startup.

To confirm that the overrides win, we put conflicting values in a private
`config.toml` and ran `config/read` with `includeLayers: true`. Both the
session flags and the effective config showed all six overrides:

| Key | Effective value |
|---|---|
| `thread_unload_delay_secs` | `0` |
| `agents.enabled` | `false` |
| `features.multi_agent` | `false` |
| `features.multi_agent_v2` | `false` |
| `skills.include_instructions` | `false` |
| `cli_auth_credentials_store` | `"ephemeral"` for API-key or remote processes |

All six stay on the command line. Both `-c` and the V1 fallback flag are
deprecated, so recheck the allowlist on the next upgrade.

## Rollout storage

The rollout is Codex's JSONL log of a thread. The worker mirrors it to the
session transcript and rebuilds it on another worker or provider, so it
depends on how Codex writes the file:

- **Creation and append.** In `rollout/src/recorder.rs` and
  `rollout_file_name.rs`, ordinary threads are stored at
  `CODEX_HOME/sessions/YYYY/MM/DD/rollout-YYYY-MM-DDTHH-MM-SS-<thread id>.jsonl`,
  named with local time. The rollout ID defaults to the thread ID. A
  separate rollout ID can add a suffix on revert, which circus does not
  use. Persistence may wait for input, but the first record is still
  `session_meta`.
- **Writer.** Starting a thread creates the recorder and resuming reopens
  it for append; both can add a missing final newline. Turn start, steer,
  interrupt and settings changes persist their events through the same
  live writer. Compaction replaces the in-memory context and appends a
  compacted record. None of these rewrites or relocates the existing
  prefix. Archive and unarchive can move files, but the worker requests
  only unarchive, when it resumes an archived thread. See
  [live_writer.rs](https://github.com/openai/codex/blob/rust-v0.178.0/codex-rs/thread-store/src/local/live_writer.rs).
- **Compression.** `features/src/lib.rs` still defaults
  `local_thread_store_compression` to false. When it is enabled, the
  maintenance worker can publish cold files at least seven days old as
  `.jsonl.zst`. A completed pass sets the cooldown; an interrupted pass can
  retry immediately and reclaim its partial output under the maintenance
  lock. Readers resolve either representation, and appending materializes
  plain JSONL. We checked this in `rollout/src/compression.rs` and its
  tests, but did not enable compression or interrupt a compression run.
- **Input acknowledgement.** Circus still marks an input persisted only
  after the transcript append containing it is acknowledged. The
  paginated branch in `rollout/src/policy.rs` preserves completed user
  items. The real rollout test now asserts the first record's ID and
  provider and the exact `event_msg` / `item_completed` /
  `UserMessage.client_id` record.

### Projection and recovery

Codex's SQLite databases live under its SQLite home, normally `CODEX_HOME`
(`state/src/sqlite.rs`); the worker reads `sqlite_home` via `config/read`.
The simplified local reader can resolve thread metadata from either the
rollout or SQLite. We still prefer `thread/read`. If the metadata is
unreadable, the worker recovers the rollout path from `state_5.sqlite`,
using `threads.rollout_path` keyed by `id`.

`thread_history_1.sqlite` holds Codex's history projection, which stores
byte offsets into the rollout. Before the worker replaces a rollout, it
therefore deletes the thread's projection rows. In
[thread_history_migrations](https://github.com/openai/codex/tree/rust-v0.178.0/codex-rs/state/thread_history_migrations),
migration 10 adds `thread_turns.client_turn_id`, and migration 11 adds
`items_revision` and `items_revision_byte_offset` to the projection state
and initializes them at the checkpoint. Neither adds a table.
`thread-store/src/local/thread_history.rs` deletes rows by `thread_id`
from the same four tables, in the same order, as circus:

1. `thread_items`
2. `thread_realtime_items`
3. `thread_turns`
4. `thread_history_projection_state`

The worker now requires every migration in `thread_history_1.sqlite` to
have succeeded, with maximum version 11. With all four tables present,
versions 10 and 12 are refused without changing any rows, and version 11
clears only the target thread. Separate tests with missing tables verify
the rollback and that the old rollout is preserved. A fresh home can still
lack the database. We keep the single-thread transaction rather than
calling `thread/delete`, because `thread/delete` may delete descendants or
reject attached or referenced threads.

After committing that transaction, Codex also sends `TurnChange::Deleted`,
a step the worker's direct SQL had missed. The worker now mirrors
[`TurnCache::delete`](https://github.com/openai/codex/blob/rust-v0.178.0/codex-rs/app-server/src/turn_metadata.rs)
before replacement. If `turn_metadata_1.sqlite` exists in the SQLite home,
the worker deletes from `turns` by `rollout` with foreign keys enabled, so
the matching `facts` cascade. This cache is optional, including on NFS.
The crash test waits until the real cache holds a completed but not yet
uploaded turn and its commentary fact, then verifies that both disappear
when the input is redelivered.

The real test moved a thread between provider homes, replaced a longer
crashed history, repaired damaged metadata, resumed by ID and read back
the corrected inputs with `thread/turns/list`; the stale tail was gone.
A resume reuses the provider ID saved in the metadata unless the caller
explicitly overrides it. Both test homes define `fixture`, and managed
homes use the built-in `openai` provider. Account credentials may differ.

History reconciliation, which matches the user items Codex recorded
against circus's inputs, now accepts `ThreadListItem`, including its
deferred-image variant. It needs only the user item's `clientId` or `id`.
We still request full items with no deferral and keep the existing page
and byte bounds.

### Cold storage

Cold storage clears tool output from old rollouts, and Codex must still
resume the cleaned file. We compared the
[cleaner](../../../internal/controlplane/coldstorage/clear_codex.go) with
`history/src/rollout_payload.rs`, `protocol/src/models.rs`,
`protocol/src/items.rs` and `ext/items/src/lib.rs`. The existing shapes
still match:

- Response items, and both replacement and Guardian histories, use the
  same output variants. Function results can be strings or content
  arrays, search tools remain an array and image results remain strings.
- Completed turn items still use PascalCase tags. Command, patch, MCP,
  dynamic tool, web search and image outputs keep their typed containers.
- Standalone search and image generation use the extension's `kind` tag.
- The other rollout variants need no new tool-result rewrite.

`TestClearCodexRolloutResume` ran the Go cleaner on a paginated fixture,
then resumed the result by ID with the installed 0.178.0 app-server in a
private home. The completed turn kept its user message and all three
cleaned items: a structured function output, a command output and a web
search extension. The test checks each placeholder, so a skipped item
cannot pass as a successful resume. The other variants are covered by the
fixture and the source comparison.

## Questions, approvals and settings

We generated the full experimental TypeScript protocol with **both**
binaries. For all six methods below, the request and response files
matched byte for byte, including those outside the bindings the worker
selects.

| Method | Worker contract |
|---|---|
| `item/tool/requestUserInput` | Thread, turn and item IDs plus questions. Reply with `answers` keyed by question ID, each containing an answer array. |
| `item/commandExecution/requestApproval` | Correlate by thread, turn and item, use the command when present and reply with an accept or decline decision. |
| `item/fileChange/requestApproval` | Look up the recorded change by item ID. Reply with accept or decline. |
| `item/permissions/requestApproval` | Match the permission profile and return granted network and file-system permissions or an empty profile, scoped to the turn. |
| `mcpServer/elicitation/request` | Form or URL with server and thread, nullable turn ID. Main sessions decline with null content and null `_meta`. |
| `thread/settings/update` | Experimental, enabled by `initialize.capabilities.experimentalApi`. Wait for the update to complete before submitting input. |

**Questions.** The under-development
`features.default_mode_request_user_input` still defaults off, and circus
enables it for main sessions. The handler still requires nonempty options,
even though the wire type permits null. `core/src/tools/spec_plan.rs`
defers the synchronous tool when it can be discovered. The real
main-session test found `message_user__request_user_input` through
`ALL_TOOLS` and called it inside `functions.exec`. The question card uses
the native nested item ID; the test checks that ID, the native reply, the
outer call's output and the later user answer. The async question round
trip passed too. Moving `request_permissions` under `permissions` affects
model dispatch only.

**Approvals.** Ask explicitly sends `on-request` and `user`, and Full
Access sends `never` and `user`. Only Auto-review requests `auto_review`.
The generated reviewer comment still describes automatic defaults for
eligible accounts, but the unconstrained default in
`core/src/config/mod.rs` is back to `User`. The real test switched to Ask
and saw the rule-gated command reach circus. It verified that a refusal
left the file absent and that a matching one-time grant allowed the
retry. File, permissions and MCP replies were checked against the schema
and worker fixtures, without live external services.

**Settings on resume.** In
`app-server/src/request_processors/thread_processor.rs`, the saved policy
and reviewer fill unset values on resume, and an explicit sandbox
selection prevents restoring a conflicting permission profile. Fork has
similar inheritance rules. Circus unloads a thread before resuming it,
passes the sandbox, policy and reviewer on start and resume, and sends the
corresponding overrides on every turn; the turn processor also accepts
them on settings updates. Remote resume checks the cwd and reapplies the
device environment. The reconnect hold for unconfirmed settings belongs to
the TUI's queue. Circus drives stdio directly and owns its input queue.

## Native agents and model requests

Circus replaces Codex's native subagents with its own agents, so the
launch switches must keep every native spawn path closed. The explicit V2
switch can override `agents.enabled`. With V2 off, `agents.enabled=false`
rules out model-selected backends, including V3, and
`features.multi_agent=false` removes the V1 fallback. We checked
`multi_agent_version_override` in `core/src/config/mod.rs`, collaboration
registration in `core/src/tools/spec_plan.rs` and the client RPCs in
`app-server-protocol/src/protocol/common.rs`. No model tool bypassed the
switches, and `thread/fork` remains a client operation. Because the
top-level tools array can be absent, the fresh and resumed local and
remote probes now inspect the actual Code Mode catalogs as well as the
Responses input.

### Request comparison

The repeat compared 461 changed sections, eleven of which were Claude
fields containing the temporary baseline checkout path. Comparing the
original clean-tree capture with the final target from the same path gave
450 changed sections, all Codex. These include repeated sections, shifted
input positions and the two extra catalog responses. Across both double
runs (36 old and 40 new requests), no Codex body contained
`<skills_instructions>`, `<subagents>` or native spawn tools. Compressed
skill paths and the host roster added no sections. The agent catalog had
neither question tool, and both roles kept the async message tool.

The table gives the compact UTF-8 body size in bytes from the same-path
comparison.

| Request | Before | After | Change |
|---|---:|---:|---:|
| Full Access main | 56842 | 54313 | −2529 |
| Ask main | 60944 | 58499 | −2445 |
| Agent | 48126 | 46923 | −1203 |
| Main with CLAUDE.md only | 56859 | 54330 | −2529 |
| Second request after resume | 66374 | 54599 | −11775 |

In the main request, the functions namespace shrank by 1381 bytes and the
base instructions were unchanged. The 1056-byte collaboration-mode block
disappeared, the deferred namespace list gained `message_user`, and the
Full Access permissions text shrank by 84 bytes. Circus entries now
precede the project instructions.

The cache prefixes held. Both switch scenarios kept the prefix: Ask to
Full Access added no circus entry, and the reverse added only the approval
entry. Steer and the following turn kept the context keys. Resume kept the
prefix and stopped repeating unchanged entries. All four Claude keepalive
prefixes passed on both versions. Full bodies still differed in metadata.

Two preliminary captures differed in the Git snapshot under
`x-codex-turn-metadata`, because `core/src/turn_metadata.rs` publishes
HEAD and status asynchronously. Normalizing both dumps with the same rule
removed 18 spurious differences from the earlier count. The comparison
omits only the fixture workspace in that metadata field, and only after
checking its hash against the fixture's Git HEAD; raw requests and size
tables retain it. The capture also checks top-level, inline and deferred
tools, and rejects any first-turn circus key repeated in the resumed
suffix.

## Candidates left for later

- Paginated turn metadata can summarize file edits, MCP calls, tool cards
  and subagent activity.
- Caller-supplied turn IDs could correlate work across reconnects.
  `Turn` and `ThreadListTurn` report `clientTurnId`, but this binary's
  experimental `TurnStartParams` has no corresponding input field.
- Per-thread `useSearchMcp` could select the web search backend.
- Image references, output deferral on `thread/items/read` and item
  revisions could reduce history reads. Circus does not request them.

## Validation

The repeated collector passed type checking, all 1506 worker tests in 75
files and all four Go fixture packages. Focused runs with the pinned Linux
binary and a loopback Responses API passed the main-session, local
rollout and remote cold-resume scenarios. No paid model calls were made.

The final gate, `VITEST_MAX_WORKERS=4 scripts/gate/standard.sh`, passed
all 12 checks. The Go race run took 152 seconds and the end-to-end tests
468 seconds. The worker passed 1507 tests, including an additional check
that metadata cleanup preserves other threads when the history database
is absent. All 3253 Web tests and 14 script tests passed. No deadlines,
resource limits or lint settings changed.
