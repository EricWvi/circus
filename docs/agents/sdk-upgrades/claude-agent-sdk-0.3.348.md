# Upgrade record for Claude Agent SDK 0.3.348

2026-12-16 · Linux x64 · Node 24.20.0

The worker moved from SDK 0.3.330 / CLI 2.1.330 to 0.3.348 / 2.1.348. The
native capture fixtures were previously on 0.3.319 / 2.1.319, except eight
image samples that were already on 0.3.330. Codex remains 0.172.0, and the
npm peer pins stayed unchanged. See the [upgrade procedure](../sdk-upgrade.md),
the [SDK release history](https://github.com/anthropics/claude-agent-sdk-typescript/blob/main/CHANGELOG.md#03348)
and the [Claude Code release history](https://github.com/anthropics/claude-code/blob/main/CHANGELOG.md#21348).

## Repeating the upgrade

The complete `task sdk-upgrade` command passed in a fresh local copy of the
repository with the old package pins, no installed dependencies and no
worker scratch directory. Because the target already contained the changes
under test, we passed the saved pre-upgrade Git revision as
`REUSE_BASELINE`. By default the collector rejects a dirty tree or an
already pinned target; with a baseline, it captures that trusted revision in
a short-lived local checkout and keeps each run's report separate.

This upgrade also fixed the collector and its tests:

- The capture creates the worker scratch parent directory independently of
  the report location.
- Ordinary tests inherit their normal temporary directory, so project
  instructions from the enclosing worktree stay out of test projects. With
  normal system temporary storage, the three shell environment fixtures no
  longer show the local rm-guard shim observed with worktree temporary
  storage. The exact condition under which the shim is installed remains
  unverified.
- The local socket test uses short directory names, so it exercises the
  intended runtime path within the CLI's 103-byte limit, and it moves only
  its own socket. A longer checkout had triggered the fallback path.
- Missing prompt directories and missing filtered-capture schemas now give
  actionable diagnostics. An empty capture, a missing size table or a
  malformed section produces a one-line comparison error and a nonzero exit
  status.
- A native comparison requires two successful processes, and matching case
  sets, file counts, step counts and SHA-256 digests for each run's results.
  Incomplete evidence yields `cannot verify`.
- A saved baseline without the package pin fails through the same cleanup
  path, which removes the temporary checkout.

## Surface and compilation

We regenerated the platform manifest and the [API surface](../../../worker/sdk-surface.generated.md).
Type checking found no new or removed `SDKMessage` discriminants, so the
existing `SDK_MESSAGES` dispositions still cover the union. What the
surface diff shows:

- The result docs clarify ordering, the assistant supersedes and truncation
  semantics changed, and retry events can carry `usage_limit`.
- Additions include progress descriptions, an optional background duration,
  a resume reason and task type, MCP status and permission-mode responses,
  more internal control methods, settings delivery and an opt-in fallback
  for unchecked actions.
- The SDK removed the `ClaudeDesign` and `SendFeedback` input types.

## Runtime and recordings

The SDK now stages a resume under
`claude-resume-<uuid>/.claude/claude-resume-<first eight hex digits>`.
The worker's old directory check rejected that path, so all four keepalive
probes failed before `message_start`. The worker now validates the inner
path, links its launch configuration there, and identifies the outer
directory by device and inode so that it owns it for cleanup.

Main sessions and keepalive forks send their settings inline in
`initialize`, and the CLI must confirm them with `settings_applied`. The
fake CLI used in tests now acknowledges those settings too.

We re-recorded all 12 [SDK sequences](../../../worker/test/fixtures/sdk/README.md)
against a fake Messages endpoint. They cover interruptions, queued input,
background completion, silent inputs, classifier denial, and held and
retried appends. Changes the recordings brought:

- SessionStore emits `api-request-route` entries.
- Replay keeps the init input UUIDs.
- Synthetic CLI-only turns explicitly clear input attribution.
- Background tests derive the task and run IDs from the recording.

No paid live probe or OAuth token measurement was performed.

## Model requests

We ran the worker capture before and after the upgrade with the matching
CLI binaries, then compared the normalized dumps. Both final double runs
passed, and all four keepalive prompt prefixes passed on both versions. No
circus-injected prompt text changed.

- The new temporary resume path needed a placeholder for its inner UUID
  prefix.
- One preliminary Codex switch capture also differed in the optional git
  `has_changes` metadata. The final pair did not differ there, so no Codex
  normalization was added.
- The separate full-body comparisons still differ in request metadata.

An initial, deeply nested checkout produced variable shortened Claude
project keys; a shallow baseline checkout fixed that instability. The fresh
copy then counted 623 changed sections, three of which were the encoded
checkout location in transcript and subagent output paths. Comparing the
same saved captures with only that project root normalized gave zero
changes within each version and 620 changes across versions. These 620 are
normalized sections across all scenarios, repeated sections included. The
underlying byte measurements are unchanged.

The table below gives the size of each scenario's first request, measured
as compact UTF-8 JSON of the captured body. These are bytes, not token
estimates.

| Scenario | Before | After | Change |
|---|---:|---:|---:|
| Local main | 66628 | 67134 | +506 |
| Remote main | 70894 | 71472 | +578 |
| Agent | 54948 | 55537 | +589 |

In local main, the request fields grew by 155 bytes and the system message
content by 206, while the user reminder shrank by 87. The tools changed by
Agent +122, Bash +116, Read −6, ToolSearch −14 and Workflow +57. In remote
main, the fields grew by 800 and the system message by 93. ReadNotifications
shrank by one byte where present. The billing system block and the HTTP
metadata also changed, without a size change.

The six local boundary request bodies changed by +623, −426, −426, +36,
+433 and +652 bytes. The large Read compaction attachment now requests a
summary alone and includes a reminder to preserve checks and changed files.
The [SDK notes](https://github.com/anthropics/claude-agent-sdk-typescript/blob/main/CHANGELOG.md)
also describe an earlier auto-compaction default for some long contexts;
the fake usage probes do not establish a production threshold.

## Device tools

Two complete captures of all 355 cases (490 steps) and tools.json matched
byte for byte, including 180 previously unregistered inputs and 49 new
definitions. The [native findings](../../../tests/parity/NATIVE-BEHAVIOR.md)
contain the measured thresholds, output and remaining exceptions. The main
changes:

- **Bash** rejects a call after its cwd is deleted, returns the recovered
  directory and lets the next call run there. Timeout labels include
  milliseconds. Background promotion omits the TaskStop suggestion and
  honors the default background lifetime setting. Long task fields are
  clipped independently at 1000 UTF-16 units, keeping up to 500 leading and
  300 trailing units.
- **Read** numbers offset zero from one. The 256 KiB, 3200000-byte selected
  range and 30000-byte shell cutoffs did not move. Files of 10 MiB or more
  show their real rounded size and the context-limit warning. The old size
  bisection lost its bracket, so the script repeats all 38 historic points.
- **Encodings:** the invalid UTF-8 and NUL guidance and the odd-length
  UTF-16LE handling were updated.
- **Edit** preserves aligned context within the limits in
  [Bounded Edit alignment](#bounded-edit-alignment), with focused tests for
  replacements in mixed files. Filling an empty file now preserves
  whitespace.
- **Images:** the image test checks the additional token-reminder block and
  the original bytes.

### Differential runs

Fixed fixture replay passed. With the final default seed, the differential
runner matched 70/70 deck cases. Of 200 combo cases, 196 matched, three
differed and one native pair was unstable; there were no capture failures.

- Two differences are repeatable across runs; the native behavior behind
  both is recorded in the
  [differential-runner rules](../../../tests/parity/NATIVE-BEHAVIOR.md#differential-runner-rules). In
  `combo-1-58` the daemon adds the context-current suffix after an Edit when
  the stored text differs from disk; the file bytes agree. In `combo-1-104`
  the daemon persists large output on failure, while native truncates it
  inline.
- In `combo-1-169` native returned `Exit code 1` and the daemon returned
  `[unset]`. Its native pair was unstable in the fresh copy.
- `combo-1-63` was unstable in both runs.
- The fresh copy matched 194/200: the same two repeatable differences, a
  third mismatch in `combo-1-70`, and three unstable pairs including
  `combo-1-27`, which varied in output order.

The other variable cases involve SIGINT pipelines. Scheduling is a likely
explanation, not a proven cause.

### Bounded Edit alignment

To decide which line endings an Edit keeps, the daemon computes a longest
common subsequence (LCS) of whole lines in each contiguous block of
affected lines:

- Source CRLF becomes LF for comparison, and the terminator takes part in
  equality. An unterminated last line counts, with no extra line after a
  final LF.
- Single-line matches also take this path in mixed files.
- Equal lines are consumed immediately, which keeps the earlier of two
  duplicates. Ties consume the old line first, so a swap retains the second
  original line.
- A trailing insertion can extend the block over following complete lines
  that repeat the inserted lines one for one. The extension stops at the
  next match, at the first line that differs, when the inserted text's own
  lines are used up, or at the budget.
- Aligned lines keep their original bytes. No sliding cleanup runs.

The lines between aligned ones form changed runs. A changed run expands LF
to CRLF only when CRLF strictly outnumbers bare LF in the first 4096 UTF-16
units and all removed endings are CRLF. Insertions and missing final
terminators also consult the preceding source ending, falling back to the
following line at the start when available. Otherwise the supplied endings
remain. The separate whole-file path for CR CR LF surviving normalization as
CRLF remains in effect.

The limits are **4096 lines per side and 1,048,576 line pairs per block**,
both inclusive. Before allocating line arrays or an LCS table, the daemon
checks both counts and their product. Above either limit the entire block
uses the changed-run rule, so context inside the block may change endings;
bytes outside it stay intact. There is no timer-based fallback. These are
daemon limits; native limits were not measured.

All 15 alignment probes matched on both captures. See the
[examples and inferred rule](../../../tests/parity/NATIVE-BEHAVIOR.md#differential-runner-rules),
which also list the known line-ending deviations accepted after review.

The large-file tests measure the Go heap bytes allocated during Edit,
including file I/O and excluding test input construction and final
verification. They check every output byte, and enforce a five-second
budget and an allocation ceiling of 12 times the combined input and output
sizes. The limits are tested at 4096 and 4097 lines on each side and at
1024 × 1024 and 1024 × 1025 line pairs.

| Edit probe | Input → output bytes | Elapsed | Cumulative allocation | Single-CPU race elapsed | Single-CPU race allocation |
|---|---:|---:|---:|---:|---:|
| 560,000 distinct numbered lines with alternating endings | 4,200,000 → 4,480,000 | 36.84 ms | 25,804,992 B | 244.24 ms | 30,060,624 B |
| Expand 64 line endings into 1 MiB of LF | 640 → 1,049,120 | 5.51 ms | 3,199,000 B | 9.76 ms | 3,199,336 B |

The test processes peaked at 53.7 MiB normally and 145.6 MiB with race
instrumentation. These are process peaks for both probes and the boundary
tests together; the per-edit allocations above are cumulative, not peaks.

### Additional parity coverage

- **Edit** compares normalized lines and copies unchanged context from the
  original bytes. Leading, middle, trailing, deletion and repeated matches
  have native fixtures, and a fixed seed exercises 300,000 ending
  combinations. The empty-file fixture now names the whitespace it
  preserves.
- **Unmarked UTF-16:** BOM-less Greek and Cyrillic probes cover both byte
  orders, whole and ranged reads, raw hashes and mutation refusal. If an
  odd-length UTF-16LE file shrinks during a ranged read, Read returns a tool
  error that explains the shrink and suggests a fresh Read, with no digest.
- **Read size advice:** single and multiline reads switch advice at
  1,399,009 bytes with equal request lengths; a longer prompt reduced that
  budget. Calls lack live context usage, so the daemon uses the measured
  approximation.
- **cwd:** a subagent can recover the current shared cwd after deletion,
  while its normal directory changes stay private. Output sampling uses the
  start folder. A late recovery refusal, from either the main thread or a
  subagent, cannot overwrite a newer main cwd.
- **Background jobs:** the dispatcher honors the Bash foreground default and
  maximum separately from other tools. A job with no description stores a
  bounded command label for takeover: the router copies at most 1024 UTF-8
  bytes before RUNNING releases the request and keeps them until
  settlement, and the job receives the label on registration. A
  control-plane restart before registration can still lose it.
- **Truncation:** both truncation cuts keep surrogate pairs intact and count
  omitted UTF-16 units from the actual cuts.
- **Web mock and events:** Web mock question results include the original
  input and tool ID plus the recorded read-only refusal counts. Local CLI
  task start and end events carry `written_at`, with `duration_ms` on
  completion. The SDK golden and the live comparison check these fields
  independently of device jobs and synthetic closure events.

## New features not adopted

The worker records and compares the following SDK fields but does not use
them yet. The host could use them as follows:

- `tool_result_meta.refused_by` and `remedy` could identify the source of a refusal and offer a relevant permission action.
- `result.tool_calls` could distinguish refused reads from mutations in turn summaries.
- `written_at` could measure event delivery latency against receipt time.
- `call_ended` could warn users about possible partial effects of an interrupted tool.
- `abandoned_blocks` could identify provisional streamed blocks to discard after cancellation.

### Other capabilities left for later

- The [SDK approval changes](https://github.com/anthropics/claude-agent-sdk-typescript/blob/main/CHANGELOG.md#03347)
  send more shell syntax to `canUseTool`, but bare allowed tools can still
  shadow that callback, so mandatory checks stay in `PreToolUse`. Auto mode
  can now check a Bash alias, and requests it cannot check can be routed to
  a human with `askWhenAutoModeCannotCheck`. No extra automatic approvals
  were enabled.
- [AskUserQuestion](https://github.com/anthropics/claude-agent-sdk-typescript/blob/main/CHANGELOG.md#03348)
  can wait for an in-chat reply and skip pending sibling calls. The worker
  did not adopt the new answer UI, background duration display, extra retry
  metadata, non-public control methods or new compaction tuning. Evaluate
  these across providers before exposing them.
- The stock Read schema includes `allow_large`, and a native probe with it
  succeeded, but the device protocol lacks the flag, so the native advice is
  kept unchanged. The SDK also exposes the auto-only `allowed_domains` on
  Bash and Monitor, which is absent from the measured bypass schema. This
  upgrade expands neither the sandbox nor the protocol.
- The daemon will implement the local rm-guard separately. The CLI-specific
  checked variant is an intended deviation; see
  [shell integration](../../../tests/parity/NATIVE-BEHAVIOR.md#shell-integration-in-21348).

## Validation and worker events

In the fresh copy, the worker suite passed all 1430 tests across 75 files.
The synthetic unclaimed-input scenarios clear the newly recorded init UUID
list, preserving their intended absence of attribution. No assertion or
timeout was relaxed, and lint passed again.

The native replays and the repository-wide Go race run passed after an
early encoded-size check was added for CRLF expansion; the test still
enforces its original subprocess deadline. Ranged and whole reads now agree
on the unmarked LE and odd-byte examples, including the hash of the
original bytes. The configurable timeout probe sets the foreground default
below the maximum, because otherwise Claude Code clamps that maximum up to
the default.

### Worker event parity

Six real-worker comparisons exposed stale expectations. We recorded the
worker again and updated the Go fake worker, its SDK golden and the Web
event fixture, after which all six comparisons passed with the real worker.
Among the 28 Web scenarios, only the interrupt scenario changed event
order. The Web reducer already handles this order and the additional
metadata, so its code is unchanged.

The Web mock tests parse the recorded result keys. Successful and
interrupted results both gained `written_at`, and a refused turn also
gained `tool_calls`. The mock now publishes these fields, the updated Bash
refusal and the recorded stream order. Separate assertions compare plain
and refused turns with their own recordings, and the interrupt test stays
subscribed through the stop so that it can observe ephemeral events.

The event changes in detail:

- SDK notices, permission denials and results carry `written_at`. The
  fixture keeps its string type while masking the run-specific time.
- Refused turns include `tool_calls`. A refused AskUserQuestion increments
  `refused.read_only`, and a refused Bash increments `refused.may_change`.
  The comparison checks every count, including zeroes under `not_refused`.
- Bash refusals add `"refused_by":"auto_mode"` and
  `"remedy":{"kind":"allow_rule","tool":"Bash"}` to `tool_result_meta`.
  The classifier now says “But do not get the denied action itself done
  with a different tool, in smaller steps or with a script.”
- A stopped tool reports `"call_ended":"stopped_during_run"`. For an
  interrupted text stream, `content_block_stop`, `message_delta` and
  `message_stop` with `abandoned_blocks` precede the user interruption
  notice. The fake now closes the stream before publishing that notice.

After a clean npm install, the final standard gate passed all 12 checks
with `VITEST_MAX_WORKERS=4`. The full `task e2e` step took 443 seconds.
The worker suite passed 1433 tests and Web passed 3253. Both daemon
packages also passed an uncached `TestNativeParity` run.
