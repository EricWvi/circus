# Upgrading the Claude Agent SDK

English | [中文](sdk-upgrade.zh.md)

The worker pins `@anthropic-ai/claude-agent-sdk` in `worker/package.json`
(see "Claude Agent SDK" in `worker/README.md`); each SDK release bundles one
Claude Code version, the only one the worker installs and runs. An upgrade
should tell us what the SDK newly supports, not only whether our code still
compiles. Much of it is only stated in doc comments of `sdk.d.ts` (new
message subtypes, control requests the `Query` object implements without
declaring them, new options, `system/init` capabilities), so the upgrade
checks five layers.

## Weekly procedure

At the start of each week's work, read the latest upgrade records for
[Claude](sdk-upgrades/claude-agent-sdk-0.3.358.md) and
[Codex](sdk-upgrades/codex-0.180.0.md)
and run `task sdk-check`. When npm has a newer release, queue one upgrade;
there is no need to follow every patch release.

### Run the collector

Start from a clean worktree on Linux with Node 24, npm, Go, Task, Bash and
bubblewrap, and run one of these entries, replacing the example version with
the exact release you are upgrading to:

```sh
task sdk-upgrade KIND=claude VERSION=0.3.358
task sdk-upgrade KIND=codex VERSION=0.180.0
```

The command, called the collector below, changes the working tree but only
gathers evidence: it does not commit, choose features or accept test
changes. Read `.tmp/sdk-upgrade/<kind>-<version>/summary.md` and its logs
even when it exits with zero.

Both entries install the old lockfile and capture the prompts, update the
chosen pin and lockfile, regenerate the manifests and compare the API
surfaces. They then run type checking, the prompt comparison, and the worker
and fixture tests. The worker tests inherit the normal temporary directory.

- **Claude** also updates the native capture harness's pin, records the SDK
  streams, captures every native case twice and compares the bytes
  (tools.json included), and runs all measurement families and the default
  differential corpus. Each native run must succeed with the full case set,
  step counts, matching digests and tools.json; an incomplete run is
  reported as `cannot verify`.
- **Codex** regenerates the worker protocol types it uses; then follow
  [the Codex checks](#upgrading-codex).

The collector stops before installing anything if the tree is dirty or
already pins the target. Once it is running, a failed install stops the
steps that depend on it, while a failed check is recorded and the other
checks continue.

To repeat a run, add `REUSE_BASELINE=<trusted-pre-upgrade-git-revision>`.
The collector then checks out that revision in a temporary local clone under
`.tmp/`, installs its lockfile and captures the old prompts and surface from
there. Both sides use the current `worker/capture/` probe so that fixes to
the scenarios and normalization also apply to the saved checkout.
The collector rejects a baseline that is already at the target. The target steps
still modify the current tree, and each repeated report goes to a fresh
`run-<timestamp>/` inside the version directory.

Network and credentials: `sdk-check` reads the npm dist-tags and always
exits successfully, saying so explicitly when the registry is unavailable.
Installing and registry queries need network access and any npm credentials
your registry requires; uncached build dependencies and the upstream release
notes need network access too. The local fake API captures, SDK recordings,
generation and replay need no model credentials.

### Review and record

- Read the [Claude Code changelog](https://github.com/anthropics/claude-code/blob/main/CHANGELOG.md)
  for built-in tools and the [SDK changelog](https://github.com/anthropics/claude-agent-sdk-typescript/blob/main/CHANGELOG.md)
  for APIs and events, over the entire interval between the two versions.
  The recorded requests, native results and sdk-surface diff are
  authoritative: release notes can omit changes to wording, tool
  descriptions, compaction prompts and the environment.
- Work through the layers below. Keep observed changes apart from
  inferences, describe new capabilities for the feature owner to decide on,
  fix parity differences and rerun the gate.
- Write an English [upgrade record](sdk-upgrades/README.md) for the next
  upgrade.

## Capture model requests

The collector runs these captures itself. To run one standalone, run
`npm ci` at the repository root first. The probe uses the versioned CLI in
the worker's agents directory, or else the matching binary installed by npm.
If neither exists, the collector marks the capture and the comparison that
depends on it as skipped: install the CLI version it names for this platform
from the worker's row on `/devices` in the circus Web UI, and check the path
in the log.

The upgrade command removes `CIRCUS_CAPTURE_CLAUDE_TOKEN` from its child
environment. Only a standalone capture with this OAuth variable explicitly
set sends two requests to the real API and consumes usage.

```sh
npm -w worker run capture
npm -w worker run capture -- --compare <runA> <runB>
```

Use the printed run names from before and after the upgrade. Each capture
runs all scenarios twice against localhost with private homes. Check both
keepalive prompt prefixes and the normalized double run for PASS. Both
Codex switch scenarios change the lease configuration, send a settings
nudge and wait for the worker to report the requested mode as effective
before the second input. Check that each preserves the first request as a
prefix and appends the native permissions update.
`codex-ask-switch` (Ask to Full Access) adds no circus entry.
`codex-full-switch` (Full Access to Ask) adds only the approval entry.
`codex-ask-steer` checks that steering and then starting another turn
does not repeat the entries. `codex-main-resume` checks the prefix and
fails if any circus entry from the first turn is sent again, by key,
after the resume. Inspect
[full-body differences](claude-code.md#measuring) separately. Under
`worker/.tmp/prompt-capture/<run>/`, each scenario has redacted requests
(JSON), a normalized dump (TXT) and sizes (TSV). Sizes count original UTF-8
bytes and Unicode characters, using plain text for text blocks and compact
JSON for tools and whole messages or input items. Nested rows overlap.
The comparison masks 32-digit hexadecimal instruction fingerprints in
Claude classifier metadata (`text_provenance.instructions`). Within each
scenario the first occurrence gets a numbered placeholder and later
occurrences reuse it, including across requests. Raw JSON and size
measurements retain the original values. Record changed sections, size
differences and prefix results in the upgrade notes. Capture runs
separately from the test suite.

## 1. Surface snapshot

`worker/sdk-surface.generated.md` records the SDK's API surface with every
item's doc comment: the SDK and Claude Code versions, every `SDKMessage`
member by discriminant with its fields (and the union aliases it is reached
through, such as `SDKResultMessage`, with their docs), every control request
(`SDKControlRequestInner`) with the method that sends it and its response
type, the control requests `sdk.mjs` sends that the union does not list,
every type of `sdk.d.ts` whose name ends in `Response` or `Result` (so a
response changes in the diff even when no request is linked to it), the
`Query` methods, the `Options` keys, `BUILTIN_TOOL_NAMES` and every tool
input schema of `sdk-tools.d.ts`.

Names are resolved with the checker, through aliases, intersections,
extended interfaces and merged declarations of the SDK's own files, so an
equivalent refactor of the declarations does not change the content. A
response type is the one named after the request (`SDKControl<Name>Response`),
else the declared type the sending `Query` method resolves to, else that
method's return type as text, else "not declared"; which method sends which
subtype is found by scanning the bundled `sdk.mjs` for
`request({subtype:"..."})` calls (a heuristic: a request built elsewhere,
such as `initialize`, shows as sent by no method). The script fails when
a section that should be large (`SDKMessage`, control requests, the
`sdk.mjs` scan, responses and results, `Query`, `Options`, tool inputs)
comes out small or empty.

The snapshot is a review aid, not a proof. Known gaps: a base type with
type arguments (`extends Base<string>`, `Base<T> & {...}`) and any type
declared outside the SDK's own files are kept as text, not expanded; a
response that a method returns wrapped (`Promise<X[]>`, `Promise<A | B>`)
or that comes back through an option callback is not linked to its
request (it is still listed under "Responses and results" if its name
ends in `Response` or `Result`).

Regenerate it with `npm -w @circus/worker run sdk-surface`
(`worker/scripts/sdk-surface.mjs`). `worker/test/sdk-surface.test.ts` fails
while the committed file differs from what the installed SDK gives, so a
bump fails `npm -w @circus/worker test` until the snapshot is regenerated;
commit its diff with the bump. A missing snapshot fails the same way. The
test runs the script in a child process (`--stdout`) in its own process
group, which is killed after 30 s, so a hung compiler fails the test
instead of hanging the run or staying behind. The file is
LF only (`.gitattributes`). The script reads the declarations with
TypeScript's `typescript/unstable/sync` API; when a TypeScript upgrade
breaks it, fix the script rather than the snapshot.

It is Markdown, not JSON, because the diff is read by people: doc comments
keep their source lines, so a changed sentence shows as that line, and
type text needs no escaping. Fields keep their declared order; messages,
control requests, tools and the members of union aliases are sorted by
name, so a reordered union is no diff.

Read the whole diff. What matters:

- **New message types or subtypes** (`### ` headings under `SDKMessage`):
  each also fails the compile-time triage below.
- **New control requests or Query methods**: a request may be implemented by
  the SDK before `Query` declares a method for it (`get_task_output` was;
  `sdk.mjs` had `getTaskOutput`): look for "not declared on `Query`" and the
  section of requests not in `SDKControlRequestInner`.
- **New `Options` keys**, notably ones that change what the CLI sends (for
  example `perTaskStopAffordance`).
- **Changed doc comments** of anything the worker uses: a field that is now
  absent in some case, a message whose order or meaning changed, a
  capability that now gates a behaviour.
- **New tool input fields and new built-in tools**: what the Web UI renders
  and what approvals show (`AskUserQuestion` especially).

## 2. Compile-time triage

`SDK_MESSAGES` in `worker/src/runner/triage.ts` gives every SDK message
discriminant a disposition: forwarded to the view as which event, handled
by the runner (`SessionRunner.#onMessage` in `worker/src/runner/runner.ts`)
and how, or deliberately ignored. A discriminant is the message's `type`,
or `<type>/<subtype>` for a message with a `subtype` field (system and
result messages: `system/init`, `result/success`, `result/error_max_turns`,
...; an optional subtype gives one key per value). The table is checked against
the SDK's `SDKMessage` union with
`satisfies Record<SdkDiscriminant, Disposition>`, so after a bump `tsc`
(`npm -w @circus/worker run typecheck`, also `task lint`) fails:

- `Property '"system/<new>"' is missing ...` (or `"result/<new>"`): the
  SDK added a message or a result subtype. Read
  its doc comment in the snapshot and decide: ignored (the default when the
  view does not need it; say why if not obvious), forwarded (a view event
  kind, which needs the control plane and the Web UI to know it), or
  handled by the runner (write the handling in `#onMessage`).
- `Object literal may only specify known properties, and '"..."' does not
  exist`: the SDK removed or renamed one; drop or rename the entry and its
  handling.
- `Type '"none"' is not assignable to type '"<name>"'`: the SDK now
  declares a message listed in `Undeclared` (messages the CLI sends and the
  SDK passes on without declaring them, such as `command_lifecycle`); move
  it out of `Undeclared`.
- An error at `unkeyable` naming a member type: its `type` or `subtype` is
  not a string literal (`string`, a template literal type, a number, a
  subtype that can only be `undefined`), or its `type` contains `/`, so no
  run-time key could tell it apart. An error at `mixed` naming a type: it has members
  both with and without a subtype. Neither can be keyed as is: extend
  `triage.ts` deliberately.

A new result subtype is a result to the runner whatever its key: the turn
ends `STOPPED` (or `ERROR`) when `terminal_reason` says it was aborted,
else `COMPLETED` only for `success` without `is_error`, `ERROR` otherwise.
Give it the shared `RESULT` disposition unless it needs more.

Forwarded entries drive `sdkEvent` (`worker/src/runner/events.ts`); runner
entries describe code in `#onMessage`, so keep the two in step.

## 3. Run-time feature detection

Implemented: a message the table does not know (the CLI sends something
the types lack) is ignored and logged once per worker process per kind:
`unknown SDK message ignored`, with `type`, `subtype` and
`claude_code_version`, never the payload. Only a string `type` without `/`
(and, for system messages, a string `subtype`) is looked up; anything else
is unknown. A result whose subtype the table does not know (new, missing
or not a string) is handled as every result is: forwarded, and the turn
settled by the rules above (so `STOPPED` or `ERROR`, as it is not a
`success`); it is logged as `unknown SDK result subtype handled as a
result`. Kinds are told apart by their whole values; logged values are cut
to 128 characters. At most 1024 kinds are logged per process: after that
one `too many unknown SDK message kinds` line, and later new kinds are not
logged. Search worker logs for these after an
upgrade.

**Planned, not implemented:** record `system/init`'s `capabilities` (the
CLI's own feature list; its doc says to feature-detect instead of
version-sniffing) and `claude_code_version` per session, and gate behaviour
on a capability rather than on a version wherever a capability exists (for
example `interrupt_receipt_v1` for the interrupt response).

## 4. Live probe

**Planned, not implemented:** a script that runs the bundled CLI through
the SDK on fixed scenarios (a background Bash with output polling and stop,
a subagent, an interrupt, an approval, an AskUserQuestion), records the raw
message stream with run-specific values (ids, paths, times) replaced by
placeholders, and diffs it against the previous version's recording. It
costs API usage, so it runs by hand on each upgrade.

Until then: the replayed recordings in `worker/test/fixtures/sdk/` (see
its README) are made against a fake Messages API and are to be re-recorded
when the SDK version changes. Also read the upstream changelog entries of
the SDK and of Claude Code between the two versions.

The [real-worker comparison](../../tests/e2e/README.md) checks event fields,
refusal text and interrupt ordering against the real worker; set
`CIRCUS_E2E_RECORD_REAL=.tmp/real-events.json` to record the events it
publishes. When
the two disagree, the real worker is right: update the Go fake worker to
match, then regenerate its SDK golden file and the Web event fixture with
the command below. Save Web-only scenarios, such as `approval_expired`,
before regenerating, and restore them afterwards with the same payload
changes. Finally run `task e2e` and `task web:check` against the updated
recordings.

```sh
go test ./internal/testutil/fakeworker -count=1 -run '^(TestSDKMessages|TestWebEventFixture)$' -update-sdk-golden -update
```

## 5. Native tool parity

In remote mode the device tools (Bash, Read, Write, Edit, TaskStop) run
through the daemon and must return what native Claude Code returns. The
reference is the set of fixtures in `tests/parity/fixtures/native/`,
captured from the real built-in tools by `tests/parity/native-capture/`
(see its README) and summarized in `tests/parity/NATIVE-BEHAVIOR.md`. The
parity tests compare the daemon with these stored fixtures and never rerun
native Claude Code. A change in native behavior therefore leaves them green
until the fixtures are captured again.

The capture harness and the worker must pin the same exact SDK version; the
scripts test checks both `package.json` manifests. Upgrade the SDK regularly, and recapture
the fixtures on every upgrade:

- Bump the harness's SDK to the worker's new version, run `node capture.mjs`
  for all cases and the `measure-*` scripts, and read the `changed` cases.
- Run `npm -w @circus/worker test -- test/runner/remote.test.ts -t read-imgsize`
  with the bundled CLI installed. Check that all 19 cases run. Compare image
  bytes and source notes for each model, including the near-square boundaries.
  The daemon test checks original bytes before CLI processing.
- Where the new fixtures differ, change the daemon (and the worker) to match
  native behavior. Do not keep an old fixture to keep a test green. A
  deliberate deviation stays only if `NATIVE-BEHAVIOR.md` already lists it.
- Update the versions and measured values in `NATIVE-BEHAVIOR.md` and in the
  harness README.
- Follow new Claude Code features in the changelog: new built-in tools,
  new tool parameters, and changed results or limits. Add capture cases for
  them.

The reference is Claude Code only; there is no native capture for Codex.
When a feature depends strongly on Claude Code, find a way to make it work
for every CLI that circus runs (for example through the worker or a circus
MCP tool) instead of leaving it Claude Code only.

## Checklist

1. Bump `@anthropic-ai/claude-agent-sdk` in `worker/package.json` (and its
   peers `@anthropic-ai/sdk`, `@modelcontextprotocol/sdk`, `zod` if it
   requires), then `npm install` at the repository root so
   `package-lock.json` has the new SDK and platform packages.
2. `npm -w @circus/worker run manifest` (rewrites the ignored
   `worker/src/agents/claude-code.generated.ts`; build, typecheck and test
   run it too) and `npm -w @circus/worker run sdk-surface`.
3. `npm -w @circus/worker run typecheck`; triage every error in
   `SDK_MESSAGES` (layer 2) and fix other type errors.
4. Read the surface diff (layer 1) and the changelogs; note what is new
   and what the worker should use.
   Check the new CLI's `system/init.slash_commands`. For each new command,
   choose whether to support it and add it to the corresponding set in
   `worker/src/runner/slash-commands.ts`. Verify OAuth-only names against the
   bundled `claude` executable by comparing `slash_commands` and `skills` with
   a dummy `ANTHROPIC_API_KEY` and then a dummy `CLAUDE_CODE_OAUTH_TOKEN`,
   using isolated configs and a local fake Messages API. Run the command
   inventory tests in `remote.test.ts`.
5. Update the version references: `worker/README.md`, the measured
   behavior in `worker/DESIGN.md`, the recordings in
   `worker/test/fixtures/sdk/` (re-recorded), and tests that name the
   versions (`git grep` the old SDK and Claude Code versions).
6. Recapture the native tool fixtures with the new SDK (layer 5), change the
   daemon where they differ, and update `NATIVE-BEHAVIOR.md`.
7. Update the version references in the hand-written docs (`docs/`,
   `web/DESIGN.md` and the like, both languages). Find them with
   `git grep -n -F -e <old Claude Code version> -e <old SDK version> -- '*.md'`,
   leaving out the upgrade records under `docs/agents/sdk-upgrades/`. Where
   the new recordings, fixtures or capture confirm a statement, change it to
   the new version; otherwise say which version it was measured on.
8. `npm -w @circus/worker test`, then the CI gate: `task lint test
   check-gen` and `task e2e`.
9. Probe (layer 4) once it exists; meanwhile check the worker log for
   `unknown SDK message ignored` and `unknown SDK result subtype` while
   using a session.
10. Run a local foreground Bash command that prints a line every second for
    several seconds. Check that the CLI emits `system/task_started` with
    `task_type: "local_bash"` and `is_backgrounded: false`. Check that repeated
    calls to `getTaskOutput(task_id)` return growing output. Measure the delay,
    the last 8 KiB and `truncated` for larger output. Use concurrent reads
    of separate FIFOs to check that overlapping calls have distinct IDs.
    On promotion, check that `task_updated` with `patch.is_backgrounded`
    true precedes the tool result. Without the start or output, live
    output stops appearing. The command, final result and turn
    still work. Note the change for a later fix.
11. Against the local fake API, compare refusal handling on both CLIs
    with the same explicit model and settings. Record the requested model
    on each attempt and on a subsequent turn, the model-switch hooks,
    system notices and result. Distinguish local responses from first-party
    observations.
12. Note the findings (new features, changed semantics, follow-up work) in
   the commit or the change's description.

# Upgrading Codex

Run the Codex entry of the [weekly procedure](#weekly-procedure).
Read every intervening [release](https://github.com/openai/codex/releases)
and compare the tagged sources. Generate the full protocol on both pins
with `codex app-server generate-ts --experimental --out <dir>`. Some
approval requests and notifications fall outside the worker's selection.

[Capture model requests](#capture-model-requests) before and after upgrading,
and check that no Codex request contains `<skills_instructions>` or
`<subagents>`. Codex defers some tools: the request names their
namespaces without describing them, and the model looks them up through
Code Mode's `ALL_TOOLS`. The main and agent probes therefore also list
`ALL_TOOLS`. Check that list as well as the top-level `tools` and
`input[].tools`, and exercise the synchronous question through `exec`.

The `x-codex-turn-metadata` header carries a Git snapshot of the fixture
project, which Codex fills in asynchronously, so it can differ between
otherwise identical runs. On both sides of the comparison the capture
checks the snapshot's commit against the fixture's before omitting it.
Raw requests keep the snapshot, so byte counts include it.

Check the worker's `-c` keys against the tagged CLI's legacy allowlist.
Unknown keys prevent startup. Run [the launch test](../../worker/test/codex-config.test.ts)
with the pinned binary. It uses `config/read` to verify that all six values
come from the command line despite conflicting settings in each home's
`config.toml`, both locally and remotely.

If Codex removes `-c` or drops a key from the allowlist, have the worker
atomically rewrite `config.toml` in every managed `CODEX_HOME` before each
launch, including local launches. Follow the remote `environments.toml`
pattern in `processes.ts`. The file has lower precedence than `-c`, so
decide how to handle runtime writes from `config/write` or saved defaults.

The worker pins `@openai/codex` in `worker/package.json` and drives
`codex app-server` (generated protocol types in
`worker/src/codex/protocol/`). Besides regenerating the protocol and
running the Codex tests, check what the worker relies on in Codex's local
thread store, because none of it is a public interface:

- **Rollout files.** The worker uploads each session's rollout
  (`CODEX_HOME/sessions/YYYY/MM/DD/rollout-<timestamp>-<thread id>.jsonl`)
  line by line and rebuilds it on another worker or provider
  (`worker/src/runner/codex-rollout.ts`). Check in the Codex source that
  the file name scheme, the `session_meta` first line, and append-only
  writing for every app-server method the worker uses (thread start and
  resume, turn start, steer, interrupt, compaction, settings updates) are
  unchanged, and whether a new feature rewrites, moves or compresses
  rollouts (`local_thread_store_compression`, off by default in 0.180.0,
  turns cold rollouts into `.zst` files). Check that `rollout_image_blobs`
  still defaults off. The worker transfers JSONL alone and cannot restore
  images stored separately in `rollout-images/images_1.sqlite`.
  Check that paginated rollouts
  still record completed user items as `event_msg` / `item_completed`
  with the `UserMessage` item's `client_id`. The worker uses this exact
  record to mark the input persisted after the append is acknowledged.
- **History projection.** Before replacing a rollout, the worker deletes
  the thread's rows in `thread_history_1.sqlite` (tables `thread_items`,
  `thread_realtime_items`, `thread_turns`,
  `thread_history_projection_state`), because Codex keeps byte offsets
  into the old file. Public `thread/delete` can delete a spawned subtree
  and rejects attached or referenced threads, so it is unsuitable for
  replacing this one projection. The worker checks `_sqlx_migrations`
  for the expected version (11 in 0.180.0) and requires every table in the
  cleanup transaction. A fresh home may have no projection database yet.
  Check the database filename, location, migrations and cleanup tables
  in `codex-rollout.ts` against the new Codex source before raising the
  expected version. Also check the `state_5.sqlite` path lookup used
  when `thread/read` cannot parse the local metadata. Run the real-binary
  rollout test (`worker/test/codex-rollout.test.ts`) including a resume
  by ID after replacement and `thread/turns/list`.
- **Turn metadata.** After deleting a thread's history, Codex also sends
  `TurnChange::Deleted`, whose handler clears the thread from the optional
  turn metadata cache, `turn_metadata_1.sqlite` in the SQLite home. The worker
  mirrors this after its own history cleanup: it deletes rows from
  `turns` by `turns.rollout`, and a foreign-key cascade removes the
  matching `facts`. Check that the file, table and cascade are unchanged.
  In the real crash test, verify that both kinds of row existed for the
  discarded turn before replacement and that neither survives. For the
  projection database, test complete schemas below, at and above the
  expected version, and test missing tables separately.
- **Cold storage.** Cold storage clears tool output from stored rollouts
  with `internal/controlplane/coldstorage/clear_codex.go`, and Codex must
  still resume the result. Compare the cleaner with the tagged
  `RolloutItem`, `ResponseItem` and `TurnItem` variants, including
  compacted histories and extension results. With the pinned binary
  installed, run `go test -count=1 -v ./internal/controlplane/coldstorage -run TestClearCodexRolloutResume`.
  Check that the test actually ran rather than skipped, and that it
  recovered the cleaned items by thread ID: Codex can skip malformed
  records and still report a successful resume.
- **Provider name.** A resumed thread uses the `model_provider` name saved
  in its rollout; every managed `CODEX_HOME` must define the same name.
- **Questions and approvals.** Main-session questions depend on the
  under-development `features.default_mode_request_user_input` flag.
  Recheck the flag and the `item/tool/requestUserInput` request and reply
  on every upgrade. Recheck `thread/settings/update` and its experimental
  capability, the permission overrides on start, resume and turn start,
  and the command, file change, permissions and MCP elicitation request
  and reply shapes. Run the real-binary main-session tests with the fake
  Responses API to check the question, refusal, retry and mode-change
  flows. Check that Ask explicitly selects the user as reviewer even when
  Codex could default to automatic review. Check callback IDs on retries.
- **Live command output.** Compare `item/commandExecution/outputDelta` and
  its string fields `threadId`, `turnId`, `itemId` and `delta`. Run
  [the main-session test](../../worker/test/codex-main.test.ts) to check
  that the worker publishes output while the command is still running.
- **Native subagents.** Circus disables the V1 fallback, the explicit V2
  override, and model-selected backends at app-server launch. Check that
  `features.multi_agent=false`, `features.multi_agent_v2=false`, and
  `agents.enabled=false` still remove the native collaboration tools.
  Review the feature definitions, tool registration, and fork RPCs for new
  model-accessible ways to spawn subagents or fork threads. Run the
  Responses fixture checks for fresh and resumed local and remote sessions.
