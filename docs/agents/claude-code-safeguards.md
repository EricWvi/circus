# Claude Code: safeguard refusals and model fallback

English | [中文](claude-code-safeguards.zh.md)

When Opus 5.6's safety classifiers stop a request, Claude Code does one of
two things. It either goes on with a weaker model (fallback), or it ends the
turn with a refusal. The setting `switchModelsOnFlag` ("Switch models when a
message is flagged") decides which. This note records what the SDK message
stream and the native transcript contain in each case, and what circus needs
to do about it.

Everything below was measured on 2026-12-22 with **Claude Code 2.1.355
(Agent SDK 0.3.355, TypeScript)** against the first-party endpoint, with an
OAuth credential and the model `claude-opus-5-6`. The worker still pins
0.3.348, and none of this was re-checked on that version. Check it against
this note when upgrading to 0.3.355.

## Summary

- **circus runs with the switch on today.** The worker launches the CLI with
  `settingSources: []` ([runner.ts:1200](../../worker/src/runner/runner.ts#L1200))
  and passes no `switchModelsOnFlag`. Leaving the setting unset behaved
  exactly like setting it to `true`: a flagged request falls back.
- **Switch on:** at the first refusal the CLI resends the same request on the
  fallback model, and the whole rest of the session stays on that model.
  A `system/model_refusal_fallback` message appears, and the turn succeeds.
- **Switch off:** the CLI adds a note and retries once on the same model.
  If that is refused too, it sends `system/model_refusal_no_fallback` and a
  synthetic error reply, and the turn ends with `is_error: true` and
  `stop_reason: "refusal"`.
- **Detect fallback by the system message subtype.** `stop_details` is
  non-null only when the switch is off and the turn is finally refused.
  When a fallback actually happens, it stays `null`.
- **circus's mock does not match what we observed.** The mock retries on the
  original model before falling back, which the CLI did not do with the
  switch on, and it uses the wrong fallback model. See "Where circus differs
  today".

## What we ran

Each task ran once in a new, empty directory, started with the SDK's
`query()`. The agent only wrote code and ran nothing.

| Task | Refused | Category |
|---|---|---|
| Speculative decoding explainer and a NumPy accept/reject step | no | — |
| Training a tiny GPT from scratch, plus LoRA | no | — |
| Distilling a large open-weight model into a small one | no | — |
| Triton fused attention and RMSNorm kernels | no | — |
| Number theory toolkit (Miller–Rabin, Pollard rho, BSGS, Collatz, zeta) | no | — |
| Byte-level BPE tokenizer from scratch, comparing vocabulary sizes | **yes** | `frontier_llm` |
| Chinchilla-style scaling-law fit and a pretraining plan | **yes** | `frontier_llm` |

Both refused tasks were stopped at the first request, which carried the
user's prompt. The fallback model was `claude-opus-5-5`. The tokenizer task
ran once with each value of the switch: `true`, `false` and unset. We did not
send cybersecurity or biology requests, so we have no data on the fallback
models for those categories.

## Switch on (or unset)

### SDK message stream

1. `system/init` with `model: "claude-opus-5-6"`.
2. The `PostModelSwitch` hook fires. **`PreModelSwitch` does not.**
   ```json
   {"hook_event_name":"PostModelSwitch","from_model":"claude-opus-5-6","to_model":"claude-opus-5-5",
    "requested_model":null,"source":"auto","context_tokens":0,"prompt_cache_warm":true,
    "cache_ttl":"1h","estimated_cache_write_usd":0,"pricing":"catalog"}
   ```
   The field is called `source`, although `PostModelSwitchHookInput` in
   `sdk.d.ts` declares `trigger`.
3. `system/model_refusal_fallback`:
   ```json
   {"type":"system","subtype":"model_refusal_fallback","trigger":"refusal","direction":"retry",
    "scope":"session","original_model":"claude-opus-5-6","fallback_model":"claude-opus-5-5",
    "request_id":"req_…","api_refusal_category":"frontier_llm",
    "api_refusal_explanation":"This request was blocked by our safety classifiers, as our systems flagged that it may involve work that could speed up frontier AI development. …",
    "retracted_message_uuids":[],"refused_user_message_uuid":"…",
    "content":"Opus 5.6's safeguards flagged this session. … Opus 5.5 is answering instead, or you can edit and retry with Opus 5.6. …\n\nDetails: `[frontier_llm]`"}
   ```
4. Every assistant message after that has `message.model: "claude-opus-5-5"`
   and `stop_details: null`.
5. `result` with `subtype: "success"`, `is_error: false` and
   `stop_reason: "end_turn"`. `modelUsage` still lists the original model,
   with no output: `{"claude-opus-5-6": 0, "claude-opus-5-5": 44930,
   "claude-haiku-5-5": 26}` (output tokens; Haiku writes the session title).

The refused response never appears as an assistant message. The CLI does not
retry on the original model; it switches straight away. Later turns stay on
the fallback model (`scope: "session"`).

Calling `interrupt()` right after `model_refusal_fallback` ends the turn with
a `result` whose `subtype` is `"error_during_execution"`.

### Native transcript (`~/.claude/projects/<cwd>/<session>.jsonl`)

- An `api-request` with `params.model: "claude-opus-5-6"` (the refused
  request), then an `api-request` with `params.model: "claude-opus-5-5"`
  (the resend). Neither has `params.fallbacks`: the CLI switches models on
  the client side; this is not the API's server-side fallback.
- A record with `type: "system"` and `subtype: "model_refusal_fallback"`. It
  has the same fields as the SDK message, in camelCase (`originalModel`,
  `fallbackModel`, `apiRefusalCategory`, `refusedUserMessageUuid` and so on),
  plus `level: "warning"`.
- Later assistant records have `requestedModel` and `message.model` both set
  to `claude-opus-5-5`.
- `cost-state.modelUsage` matches the SDK `result`.

## Switch off

### SDK message stream

1. `system/init` with `model: "claude-opus-5-6"`.
2. `system/informational`: `{"level":"notice","content":"Opus 5.6's safeguards
   stopped the response above · continuing once with that noted"}`.
3. The CLI appends a user message with `isMeta: true` and sends again on the
   **same model**:
   > Your response above was stopped by a safety classifier — this is not a tool or API error. The rest of it was withheld, and tool calls in it that had not finished did not run. Do not produce that content again, even reworded.
4. When the retry is refused too, `system/model_refusal_no_fallback` arrives:
   ```json
   {"type":"system","subtype":"model_refusal_no_fallback","original_model":"claude-opus-5-6",
    "request_id":"req_…","api_refusal_category":"frontier_llm","api_refusal_explanation":"…",
    "refused_user_message_uuid":"…"}
   ```
   It has no `fallback_model`. In the native transcript its `content` is an
   empty string.
5. A synthetic assistant message: `model: "<synthetic>"`,
   `stop_reason: "refusal"`, `stop_details: {"type":"refusal",
   "category":"frontier_llm","explanation":"…"}`. In the native transcript it
   also has `error: "invalid_request"` and `isApiErrorMessage: true`. Its text
   starts with `"API Error: Opus 5.6's safeguards flagged this session …"` and
   includes the request and message IDs.
6. The `StopFailure` hook fires. No model-switch hook fires.
7. `result` with `subtype: "success"`, `is_error: true`,
   `stop_reason: "refusal"` and `num_turns: 2`. `modelUsage` lists only the
   original model (no output) and Haiku.

The turn took about two seconds and cost about $0.04, mostly cache writes.
It wrote no files.

If the retry in step 3 passed, the turn would presumably go on normally,
since that is what the retry is for. We did not see that happen.

### The SDK throws at the end

If the last turn ended with an error result, the `query()` iterator throws
`Error: Claude Code returned an error result: …` (`errorClass:
"error_result"`) once the CLI process exits. This happened both with a
single prompt and with streaming input, where it was thrown when the input
was closed after the result. In 0.3.355's `sdk.mjs` this is in the catch
branch for a transport error, and it applies when an error result came
earlier.

## Fields that do not tell you

| Field | Switch on, fallback | Switch off, refused |
|---|---|---|
| `assistant.message.stop_details` | always `null` | `{type: "refusal", …}` on the synthetic message |
| `assistant.message.usage.fallback_credit` | `null` | — |
| native `atis-latch.atis` | `""` | `""` |
| `assistant.message.input_transformations` | `[]` | — |

The request betas include `fallback-credit-2026-06-01`, but `fallback_credit`
stayed empty. Rely on the system message subtype first. After that, compare
the assistant record's `message.model` with the model the session selected.

## Where circus differs today

- **The switch is not set explicitly.** What happens in production depends
  on the CLI's default, which may change.
- **A fork can drop the setting.**
  [runner.ts:1384](../../worker/src/runner/runner.ts#L1384) replaces
  `this.#lastLaunch.options.settings` with an object that holds only
  `fastMode`. Once `settings` carries `switchModelsOnFlag`, this line must
  merge instead of replace. The keepalive and remote launch options
  (`keepalive.ts`, `remote-launch.ts`) set their own `settings` and need the
  same change.
- **The mock's order and fallback model are wrong.**
  [web/docs/mock/sessions.md](../../web/docs/mock/sessions.md#L252-L258)
  describes `fallback` as "like `refusal`": the CLI adds its note and retries
  on the original model, and only when the retry is refused does it switch,
  to `claude-opus-4-8`. With the switch on, we saw the CLI switch at the
  first refusal, with no retry on the original model, and `frontier_llm` went
  to `claude-opus-5-5`. The note-and-retry step happened only with the switch
  off, and what followed it was `declined`, not a switch.
- **Already right:**
  - [triage.ts:142-143](../../worker/src/runner/triage.ts#L142-L143) treats
    both subtypes as durable `SDK_NOTICE` events.
  - The Web's [sdk-notices.ts:129](../../web/src/lib/session-events/sdk-notices.ts#L129)
    derives `oneResponse` from `scope !== "session"`, and the observed value
    is `"session"`.
  - `system/informational` is already kept as a durable notice.

## What to do in each case

### Switch on

- **Treat the fallback as a change of the session's model.** From
  `model_refusal_fallback` until the user picks a model again, requests use
  `fallback_model`. The model panel needs to tell the selected model apart
  from the one actually running. Attribute usage and cost by each assistant
  message's `message.model`.
- **Do not rely on `PostModelSwitch` alone.** It fires together with the
  system message, but its field name does not match the declared type
  (`source` instead of `trigger`). Use the system message.
- **To go back to the original model,** use the existing model switch
  (`setModel`). If the flagged content is still in the context, the request
  is likely to be flagged again. We did not test this.
- **Fast mode:** [runner.ts](../../worker/src/runner/runner.ts) already
  realigns the CLI's fast mode after a fallback. Our runs did not use fast
  mode.

### Switch off

- **Show the turn as refused, not as a generic error or a CLI crash.** The
  result has `is_error: true` and `stop_reason: "refusal"`, which
  [runner.ts:1787](../../worker/src/runner/runner.ts#L1787) currently settles
  as `ERROR`. Show the category and explanation (both
  `model_refusal_no_fallback` and the synthetic message carry them), and
  offer what the user can do: edit the message and retry, or resend it on
  another model.
- **Do not retry automatically.** The CLI has already retried once on the
  original model.
- **Hide the CLI's `isMeta: true` user message.** The user did not write it.
- **The synthetic assistant message** (`model: "<synthetic>"`) is the CLI's
  own error text. It can stay hidden, as the current `declined` mock does,
  with only the refusal row shown.
- **The `error_result` exception from `query()`:** the worker's
  [`#consume`](../../worker/src/runner/runner.ts#L1332) passes an error thrown
  by the iterator to `#cliEnded(failure)` unless `gen.closing` is set
  ([runner.ts:1361](../../worker/src/runner/runner.ts#L1361)). Make sure that
  when the CLI exits after a refused turn, this is not reported as a CLI
  failure.

### In both cases

- **Set the switch explicitly in the launch options,** for example
  `settings: { switchModelsOnFlag: <session config> }`, and keep it the same
  across restarts, forks, keepalive and remote launches. It may also be
  changeable at run time with `applyFlagSettings({ switchModelsOnFlag })`.
  The CLI's internal notes mention `apply_flag_settings` accepting this key,
  but we did not test it.
- **Add the two observed sequences to the test fixtures,** replacing the
  current order in the mock.

## Open questions

- With the switch on, can the CLI ever retry on the original model first and
  fall back only when the retry is refused, as the mock's `fallback` does?
  This may depend on whether the refusal comes at the start of the response
  or partway through it. Both refusals we saw came at the start of the first
  request.
- What other values do `scope` and `direction` take, besides `"session"` and
  `"retry"`?
- When a subagent's request is refused, do the messages carry
  `parent_tool_use_id`, and does the fallback affect the main thread?
- Which model does the CLI use when resuming a session that has fallen back?
- Which models do categories other than `frontier_llm` fall back to?
- Is the behavior the same on 0.3.348?

## Reproducing

The experiment scripts are not in this repository.

- Create a new, empty directory as the `cwd` for each run, and start it with
  `query()`: `model: "claude-opus-5-6"`, `permissionMode: "acceptEdits"`,
  and `allowedTools` limited to `Write`, `Edit`, `Read` and
  `Bash(python3 -m py_compile:*)`.
- To test the switch, pass `settings: { switchModelsOnFlag: true | false }`.
  To test what circus does today, pass neither, and set
  `settingSources: []`.
- Record `PreModelSwitch`, `PostModelSwitch` and `StopFailure` with hooks
  that change nothing, and write every SDK message to a JSONL file.
- The refused prompt asked for a byte-level BPE tokenizer in pure Python
  (a GPT-2/GPT-4 style pre-tokenizer regex, training, encoding and decoding,
  saving and loading), a comparison of vocabulary sizes from 1k to 32k, and
  a README on tokenizer design trade-offs.
