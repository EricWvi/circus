# Upgrade record for Claude Agent SDK 0.3.358

2026-12-28 · Linux x64 · Node 24.20.0 · npm 11.19.0

The worker and native harness moved together from SDK 0.3.348 / Claude
Code 2.1.348 to 0.3.358 / 2.1.358. Peer versions and the Codex pin stayed
unchanged. See the [procedure](../sdk-upgrade.md), the
[previous record](claude-agent-sdk-0.3.348.md), the
[SDK changelog](https://github.com/anthropics/claude-agent-sdk-typescript/blob/main/CHANGELOG.md#03358)
and the [Claude Code changelog](https://github.com/anthropics/claude-code/blob/main/CHANGELOG.md#21358).
Both release histories were read from the first release after the old pin
through the target. All model traffic in this run used loopback endpoints.

## Collection

The clean-tree `task sdk-upgrade KIND=claude VERSION=0.3.358` run exited
nonzero. Its summary and logs are under `.tmp/sdk-upgrade/claude-0.3.358/`.
The installs, manifest, surface generation, type check, 12 recordings,
both native runs, all seven measurement invocations and pin checks passed.
The surface diff exited 1 for expected differences. The first 526 cases
and the tools array matched across runs. The differential command exited
zero with mismatches. The collector ran while fixes were being made, so
its intermediate test results describe different stages of the upgrade.

- Both prompt renders failed on the Full Access to Ask transition, so
  the collector skipped the comparison. The probe still sent the mode
  on the input. It now changes lease settings and sends the settings
  nudge with the input. Both directions pass the original checks.
- On the next run 39 sections varied between identical launches.
  The differences were 32-digit hexadecimal entries in the classifier's
  `text_provenance.instructions`. The normalized view masks just those
  entries, assigning a number on first appearance within a capture and
  reusing it across requests. Tests distinguish two different fingerprints
  from two equal ones and check array length, adjacent fields and raw size. Local compaction requests now have distinct labels.
  A saved checkout uses the current capture probe on the old source and
  dependencies. We verified that pairing with a local clone.
- The sleep measurement's old blocked upper endpoint now runs. The
  script repeats the seven original search points, then all shape,
  timeout, cleanup and encoding probes. All 51 ran.
- The intermediate worker run failed three tests. They exposed variable
  Read advice, a damaged test PNG, and a change to the Opus alias.
  Native replay still lacked the new Edit excerpts at that point.
  The final checks below include the fixes and 15 added native cases.

## Surface and compilation

The [generated snapshot](../../../worker/sdk-surface.generated.md) grew
from 278096 to 281279 bytes. No discriminant was added, removed or moved
out of the undeclared set. The existing exhaustive
[triage table](../../../worker/src/runner/triage.ts) passed as written.
No new public Query method, Options key, built-in name or input parameter
for the five device tools appeared.

- Remote Control slash replies can have only the plural user UUID field.
  A resumed subagent can start in the foreground. The runner uses actual
  start and update fields. Client-composed prompts cannot authorize a
  user-only skill. The cloud CLI can drop that flag.
- Init documents two conditional rewind capabilities. Permission rules
  can use a capability-gated live reply. The bundle sends
  `ask_remote_control` and `report_under_notice` outside the control union.
  The rename sender attribution also moved in the heuristic bundle scan.
- MCP docs clarify Artifacts deny rules, UI metadata from resource lists,
  delivery outside argv and copying of configuration at launch. Remote
  file lookup has additional roots. Network ask and deny lists merge.
  The alpha fork-copy result includes cut and worktree information.
- The close documentation specifies a queued startup interrupt can still
  be sent even though its promise rejects. Suggestion frequency changed
  after unattended and interrupted turns. Artifact upload gained
  `origin`, findings gained `branch` and loop prompt wording changed.

## Runtime and recordings

The bundled CLI in isolated homes advertised 44 slash commands and
16 skills with a dummy API key, 45 and 17 with dummy OAuth. Only
`schedule` was OAuth-only in both lists. Both real inventory tests passed.
The worker still supports `compact` and `clear`. The launch environment
now filters inherited `CLAUDE_CODE_WEB_SEARCH_MODEL` like other model
overrides. No worker defaults or session settings enable a new feature.

We re-recorded [all 12 streams](../../../worker/test/fixtures/sdk/README.md)
and the cold-storage queued image during a Read. The latter kept the
same attachment shape. The stream comparison found the new findings
schema in stored tool listings. The classifier denial keeps
`refused_by: auto_mode`, gains `denial_words.lead` and `.advice`, and
loses `remedy` in this example. SessionStore similarly recorded
`toolRefusal` in place of `toolResultRemedy`.

The targeted real-worker run passed 32 Claude tests. We saved 12 event
scenarios to `.tmp/real-events.json`. The permission callbacks in the
compared deny and question scenarios report `user_reject`. They exercise
a different path from the classifier recording above. The real-worker
comparisons passed with existing payloads, counts, text and interrupt
ordering. No Go fake, golden, Web recording or mock needed regeneration.
No unknown SDK kind or result warning appeared in the inspected logs or
the runner refusal probes. Capability storage per session remains open.

### Behavior the worker relies on

- **Approvals.** The classifier sees more block rules and additional
  facts. Upstream changed how deferred siblings, tool-hook failures,
  interrupted actions and subagent denials are explained. Bare allows
  still shadow `canUseTool` for some tools, as the test logs warn.
  Mandatory checks remain in PreToolUse. The real approval and retry
  scenarios passed.
- **Questions.** Upstream now waits for a chat reply on
  `replied_in_chat` and delays using picks in auto mode. Circus continues
  to end the question turn and submit answers as later input. Two
  questions, dismissal and the four tested permission modes passed.
- **Background work.** The CLI now lets leading sleeps run. Promotion,
  stop and notification results are covered below. Upstream also fixed
  waking and late reports from subagents and cleanup of output files at
  normal exit with persistence disabled. No test here established a new
  lifetime for a long-running workflow.
- **Keepalive and compaction.** Upstream fixed long-message forks, goal
  ownership, post-compact skill retention, resume after an empty item or
  job report, idle compaction and queued input around compaction. Launch
  options are copied when the query starts. Main and fork probes passed
  with inline settings. The exercised manual and automatic compactions
  kept the injected context. The fake usage values establish no live
  auto-compaction threshold.
- **Interrupts.** The stream closes before the interruption notice.
  A stopped call still reports `stopped_during_run`. Immediate input,
  stopped Bash and the following turns passed. Release notes also cover
  interrupted MCP reconnection, startup close ordering, and pre-aborted
  launches. Those races were not separately timed here.
- **Models.** The `opus` alias resolved to 5.6 on the mock endpoint.
  A fast request there stayed standard with `sdk_opt_in_required`.
  The fast-mode integration test now selects explicit 5.5 on both
  relevant turns. It still verifies actual fast requests, provider
  rejection, standard retry and the next turn. Upstream also changed
  default effort, provider availability, retention and fast billing.
  Check provider policy before relying on an alias.

### Foreground Bash output

The SDK drove the bundled 2.1.358 CLI against a local streaming Messages
server. Times below start at the mock tool response. A foreground Bash
loop printed `line1` through `line7` one second apart, then wrote a padded
suffix ending in `xEND` and waited two seconds.

| Elapsed | Observed |
|---|---|
| 3.200 s | `system/task_started`, `task_type: local_bash`, `is_backgrounded: false`, tool and task IDs present |
| 3.201–6.371 s | Polls every 350 ms saw 18, 24, 30, 36 and 42 bytes with truncation false |
| 7.427 s | `total_bytes: 10045`, last 8192 bytes returned, ending in `xEND`, `truncated: true` |
| 9.230–9.262 s | Task notification, full tool result, successful turn |

Three calls reading distinct FIFOs started together at 3.049 s, each
with its own task and tool ID. Writers released them at 6.2 s and the
three results contained their respective file markers. Three bare sleeps
in a single reply ran serially, so they did not establish overlap.

For `echo go; sleep 7` with a 4500 ms timeout, start arrived at 3.032 s,
`task_updated` with `patch.is_backgrounded: true` at 4.532 s and the
tool result at 5.034 s. No polling or fallback change was needed.
`getTaskOutput` remains undocumented on Query.

### Model refusal and fallback

Neither system subtype is new. Both snapshots list
`model_refusal_fallback` and `model_refusal_no_fallback`.
Both installed declaration files also contain `switchModelsOnFlag` and
`PostModelSwitch`. The snapshot does not expand those settings and
hook types. None of the four was added by this diff.

We injected an empty streamed refusal with `stop_details.category`
set to `frontier_llm` on the first two attempts on the original model,
then answered OK. The real SessionRunner used its ordinary unset switch
or a probe-only override of false. Direct SDK runs also tested true
and dummy OAuth. Each successful probe sent a second user input.

| Selected model, unset switch | 2.1.348 requests | 2.1.358 requests |
|---|---|---|
| Explicit Opus 5.6 | 5.6, 5.6, 5.5, 5.5 | 5.6, 5.6, 5.5, 5.5 |
| Explicit Opus 5.5 | 5.5, 5.5, 5, 5 | 5.5, 5.5, 5, 5 |
| `opus` | 5.5, 5.5, 5, 5 | 5.6, 5.6, 5.5, 5.5 |

- **Unset or true.** Both local CLIs added an informational notice and
  retry note, retried once on the original model, then fired
  PostModelSwitch with `source: auto` and no `trigger` or preceding
  PreModelSwitch. The fallback notice had direction `retry`, scope
  `session` and an empty retraction list. Both turns completed.
- **False.** Both local CLIs retried once on the original model. After
  another refusal the no-fallback notice, synthetic refusal and StopFailure
  were followed by a success-subtype result with `is_error: true` and
  `stop_reason: refusal`. The runner settled the turn as ERROR.
- **Worker behavior.** Both notices were forwarded as durable SDK_NOTICE
  events. Neither notice alone fails the turn. The runner sends no
  switch preference and installs no PostModelSwitch handler. It already
  synchronizes fast mode on init and result. An ordinary follow-up on
  the same query used the fallback model. This upgrade changes the
  models reached via the alias. We observed no new silent switch for
  a fixed model.

The owner's first-party OAuth measurements on 2.1.355 switched immediately
at the first refusal with the switch on or unset. The local mock cannot
establish production retry order. Web's scripted fallback assumes a
same-model retry followed by Opus 4.8 and a retracted partial reply.
The mock uses a different category. The local 5.6 example fell back to
5.5 and retracted nothing. The first-party example also contradicts
the mock's retry order. The synthetic one-response variant uses
`scope: response` where the declaration names `local`. The recorded
Bash denial and fast-provider rejection are separate mechanisms. No
refusal feature or mock behavior was added. The real runner probes
found no unknown SDK warnings in either version. Paid API behavior,
subagent scope, resume after fallback and the iterator error at
process shutdown remain unverified on 2.1.358.

## Model requests

The old and new CLI each passed two normalized launches of all 42
default scenarios. The opt-in wall-clock midnight scenario was skipped.
All four keepalive prompt prefixes passed on both versions. The full
bodies still differ in metadata and safeguards after ignoring cache
markers and the last user message. The two Codex permission transitions,
resume and steering checks passed. The initial comparison kept circus-injected text fixed.

There were **452 changed normalized sections**, counting repeats across
69 Claude requests. The same-path comparison and a separate checkout
comparison gave the same count. These are the first request sizes in
compact UTF-8 JSON at the same project path length, with original
metadata included.

| Scenario | Before | After | Change |
|---|---:|---:|---:|
| Local main | 62958 | 63809 | +851 |
| Remote main | 67461 | 68583 | +1122 |
| Agent | 50145 | 50962 | +817 |

- HTTP client and billing versions changed. System text now names Opus
  and Sonnet 5.6 at the same length. The system-role message includes
  updated skill listings and approval guidance. Its first text block
  grew by 556 bytes locally and for the agent, and 584 remotely.
- The compact tool array grew by 214 bytes locally and for the agent
  (Bash +1, Read +121, ReportFindings +92), and by 92 remotely
  (ReportFindings). The separate wording changes below are excluded
  from these initial deltas.
- Compact safeguards grew by 79, 442 and 45 bytes for local main,
  remote main and agent respectively. They include a dropped-cd
  classifier fact, instruction fingerprints and more tool exclusions
  on the remote path. The pretty-printed fields in the size tables
  grew by 127, 896 and 69 bytes.
- The six local boundary bodies changed by +851, +772, +772, +1372,
  +772 and +851 bytes. The fourth included additional auto-mode and
  shell guidance. The remote deltas were +1122, +680, +680, +680,
  +680 and +1122. The keepalive fork preserved the prompt despite
  these upstream changes. No production token counts were measured.

### Remote description corrections

Two fresh captures with the revised descriptions had zero normalized
differences. Compared with the saved 0.3.358 baseline rendered with the
same numbered placeholders, exactly 68 sections changed in 34 requests.
The Bash definition grew from 3178 to 3258 bytes and Read from 1936 to
2088. This adds 232 UTF-8 bytes per affected request. With the same
80-character project root length, the compact remote main request grew
from 68367 to 68599 bytes. Re-rendering the original pair still gave 452
changed sections. Comparing 0.3.348 with the final capture gave 520.
The remote tool schemas, other definitions and all non-tool sections
were unchanged. The Read sentence was then shortened to the one in the
table below, 101 bytes less. By arithmetic, without another capture, Read
is 1987 bytes, each affected request gains 131 bytes and the compact
remote main request is 68498 bytes.
Remote sessions lack Monitor. The Read limits come from device byte
checks and the worker's formatted text guard. Without a range,
native returned the entire ten-page PDF and pages 1–10 of the 21-page sample. The device also defaults to the first ten
pages, using its existing MCP rendering path.

| Tool | Before | After |
|---|---|---|
| Bash | Foreground `sleep` is blocked; use Monitor with an until-loop to wait on a condition. | To poll until a condition is met, use `run_in_background` with an until-loop (e.g. `until <check>; do sleep 2; done`) — you get a notification when the loop exits. |
| Read | Reads up to 2000 lines by default. | By default, reads the whole file, up to 256 KiB; use `offset` and `limit` for larger files. |
| Read PDF | required for PDFs over 10 pages | not needed up to 10 pages |

## Device tools

Two full runs of **596 cases, 858 steps** produced 597 byte-identical
files including `tools.json`. Both manifests passed the case, step and
SHA-256 checks. The first 541 cases covered the upgrade itself. The
additional 55 cover shell resolution, early progress, failure clipping,
excerpts and context across readers and session boundaries. See
[native behavior](../../../tests/parity/NATIVE-BEHAVIOR.md) and the
[capture harness](../../../tests/parity/native-capture/README.md).

- **Bash and TaskStop.** The leading-sleep guard and special timeout
  kill path are gone. Standalone, compound, piped and unit-suffixed
  sleep cases now run. A shell with a detached child can return its
  output. Unfinished foreground calls promote with the existing job
  ID, preview, buffering advice and lifetime rules. The 24 and 25
  second cases both promoted and accepted TaskStop. The 65-second
  timeout was measured in real time twice in each capture pair.
  Replay advances the dispatcher's fake clock once the actual sleep
  starts, preserving the 15-second test deadline. Process tests check
  that promotion keeps the child and stopping the job reaps it.
- **Timing and validation.** Promotion labels round to whole seconds
  with minimum one. A 1500 ms timeout displayed 2s. The short job in
  the 50 ms case finished before the first progress check and reported
  an ordinary background start and completion. With 50 and 1000 ms
  deadlines, output at 0.6 and 1.4 seconds included `hidone` on success
  and `Exit code 2` plus `failure` on error. An ongoing command included
  `extra` written after the deadline. The daemon samples bounded output
  on exit or at the inferred first progress check around two seconds.
  The maximum-duration branch also rounds 500 and 1500 ms to 1s and 2s.
  Negative timeout input completed normally
  and the positive fractional example promoted. The worker keeps the
  whole-millisecond wire representation, treating negatives as default.
- **Shell environment.** The environment versions and snapshot changed,
  including the Linux core dump filter command. Two symlink probe inputs
  now normalize the host temporary path. After loading user definitions,
  the snapshot unaliases find and installs a function checking the
  space-padded expansion of `$*`. An alias, a function and an inline PATH
  assignment all preserved the protected file. The diagnostic also
  applied to a single quoted argument containing both words.
  `command find` bypassed the function. The stdin probes printed
  `hello` and `.`. The daemon runs the find on the caller's PATH in place
  of embedded bfs, and the one on the default path when PATH has none.
  The previous PATH wrapper fed `/bin/find` to cat in the failing replay.
  Failed Bash clips before replacing NULs. The 15,000-byte sample
  omitted 5012 characters. Both 30,001-byte probes omitted 20012,
  retaining a final `y` only when it fell inside the prefix.
- **Read.** The advertised default changed to a token budget. Both new
  2001 and 25001 line probes returned all lines under fixed fake usage.
  The measured 256 KiB file, 3200000-byte selected range and 30000-byte
  shell cutoffs held. NULs display as spaces, including in ranged,
  BOM and unmarked big-endian samples. Raw hashes and write guards
  are unchanged. The warning about insufficient context first appeared
  at 1398481 and 1398487 bytes in the two bisections, and varied on
  identical repeats. Both readers use the single-line approximation.
  The new stable probes cover both layouts on either side.
- **Edit and Write.** An unread replacement can return an excerpt with
  numbered header and surrounding lines, omitting whole replacement
  lines. We added partial-line, repeated, whole-file, deletion and
  truncation cases. Distant changes keep both context windows, and
  unchanged lines around the supplied replacement remain visible.
  The implementation streams the preview and limits
  it to 30 displayed lines, clipping long lines at 200 UTF-16 units.
  The Unicode miss no longer needs the replay exception for an escape
  retry. Write and post-edit file bytes showed no new differences.
  New probes kept an unchanged inner line between hidden edits, hid
  inserted blanks and omitted the final marker. The daemon uses the
  actual curly-quote match for the window, accounts for consumed and
  inserted line endings, and keeps 199 ASCII units before a surrogate
  pair crossing the 200-unit boundary. Inner alignment shares the
  existing line and cell budgets.
- **Reader context.** The [transition table](../../../tests/parity/NATIVE-BEHAVIOR.md#file-context-by-reader)
  covers 26 sequences. A partial Read gave plain success then excerpts,
  including across resume. Three unread Edits gave three excerpts.
  A full Read, Write or creation sustained current responses. An
  outside edit triggered a warning and later excerpts. The main thread
  and Agent kept independent views of one path in both directions.
  Compact and clear restored unread replies. The daemon computes
  coverage from the line count before formatting and returns the next
  visibility on Read and Edit. The worker and Go replays save every
  successful digest separately from visibility. The device request
  carries both. The session store restores them by device, agent ID
  and path, within the original shared 4096 records and 4096-byte
  paths. A reset clears the main reader's visibility and keeps digests.
  A digest without coverage gives unread behavior.
- **Images.** All 19 real-CLI cases passed including the near-square
  boundaries. The six Sonnet 5.5 schemas gained the Read wording.
  Native and remote bytes and source notes matched. The eviction test's
  old pixel had an invalid IDAT checksum and produced a damaged-image
  notice. A valid pixel fills the window again, preserving the eviction,
  re-read, original-byte and local command refusal assertions.

### Differential runs

The collector's intermediate default run matched 69/70 deck and
189/200 combo cases. Nine combo mismatches included missing unread
Edit previews, reordered shell diagnostics and NUL clipping. Two
native pairs were unstable. A later run exposed four partial-read
differences. The first expanded run caught a CRLF excerpt regression.
Comparing the supplied line literally with the displayed line restored
`combo-1-13`. The final `task parity-diff` with seed 1 matched **70/70
deck and 197/200 combo**, with two mismatches, one unstable pair and
no capture failures.

- `combo-1-27` is in the concurrent stderr ordering group. The missing
  file diagnostic and the command substitution warning swapped order.
  The earlier run matched.
- `combo-1-58` remains in the [Edit context group](../../../tests/parity/NATIVE-BEHAVIOR.md#intended-deviations).
  After CR normalization the third response added a current suffix
  only on the daemon side. File bytes matched. Coverage and the digest
  do not encode the exact text displayed to the model.
- `combo-1-169` is in the SIGINT pipeline group. Native alternated
  between exit 1 and `[unset]`, so it was excluded from replay.
  `combo-1-63` and `combo-1-70` were unstable in the preceding run
  but matched in the final run.
- The 18-case regression corpus also matched in full.
- The bounded mixed-ending alignment, encoding and media limits,
  CLI-specific shell integrations and other previously documented
  differences still apply except where superseded above.

## New features not adopted

The following are candidates for later cross-provider work.

- An explicit refusal switch could make retry policy consistent across main, fork and remote launches.
- Separate selected and running models could clarify billing after a switch and let users return to their choice.
- Refusal-specific outcomes and fixtures could distinguish classifier stops from process failure and cover first-party event ordering.
- Opus and Sonnet 5.6 availability, effort and fast pricing could guide provider-aware model selection.
- Conditional rewind could protect an open session and avoid removing a prompt that already has an answer.
- Live permission-rule replies could show current rules without storing the reply.
- Fork-copy status could warn about cut history and display a previous worktree as text.
- Context category IDs could give the usage panel stable categories across wording changes.
- Session-not-found codes could improve recovery after an external deletion.
- Interrupted Grep and Glob fields could distinguish partial results from empty searches.
- Task blockers and nested subagent results could show why work has stalled and who returned an answer.
- MCP skills and event subscriptions could expose connector instructions and asynchronous updates.
- Parameter-specific MCP rules could narrow approvals to particular operations.
- Filesystem prompts and per-port sandbox rules could grant narrower access to files and local services.
- Connector transfer support could simplify attachments if it becomes available in headless sessions.
- Artifact origin and branch metadata could preserve file provenance and associate findings with the right branch.
- A separate web-search model could control search cost independently from the main query.
- Tool-name telemetry and cache warnings could improve diagnostics without collecting input text.
- Earlier JSON results and wakeup metadata could help reconstruct multi-turn background work.
- Internal remote-control and reporting methods need stable contracts before use.
- `refused_by`, denial wording and optional remedies could explain permission failures more precisely.
- Result tool counts could distinguish refused reads from mutations.
- `written_at` could measure event latency.
- `call_ended` could flag partial effects after interruption.
- `abandoned_blocks` could help discard provisional output.
- In-chat question variants, auto-mode escalation and domain rules could improve approval handling.
- Background durations, retry metadata and compaction controls could explain waits and context pressure.
- Per-session capability detection could gate interrupt and other optional control behavior.

The current device protocol already carries Read's `allow_large`, and
the daemon implements the local rm guard. The CLI-specific checked
variant remains outside the device implementation.

## Validation

- The final standard gate with `VITEST_MAX_WORKERS=4` passed **12/12**.
  It included `task e2e` (444 s), repository-wide Go race tests, 1605
  worker tests across 77 files and 3767 Web tests across 236 files.
  A temporary Git index held the generated protocol changes for
  `task check-gen`. Regeneration left them unchanged.
- Before the fixes, the shell, progress and excerpt probes failed against
  the old implementations. A separate Go overlay replacing NULs before
  clipping reduced the 15,000-byte result to 11 bytes and the cut-through
  result to 13. Both tests failed. The unmodified implementation passed
  all three NUL probes. The fingerprint regression likewise failed before
  numbering and passed afterwards.
- The new end-to-end test runs a partial Read and three consecutive Edits
  through the remote stack and checks both the returned context and disk
  bytes. The initial gate flagged its missing race group. Registering it
  in the existing group with the most headroom passed all 15 script tests.
- The snapshot test now requires the find function and still excludes
  the bundled executable. The stale-path test makes a second external
  change because a successful Edit now advances the replay digest.
  Worker tests check the visibility on the request and the returned
  text, with the daemon responsible for producing that text.
- Both device packages passed uncached `TestNativeParity`. The Go
  suite also passed the large Edit allocation checks. The session
  round-trip test used a 4096-byte path with two reader identities,
  then reset main visibility and verified both digests and the child’s
  partial state.
- The separately recorded queued-image sample passed the cold-storage
  clearing and resume test. The live Bash, refusal and API inventory
  probes used isolated configuration directories. No paid probe ran.
- The existing SDK warnings about shadowed tool callbacks and settings
  delivery in test launches remain visible.
