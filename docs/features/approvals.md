# Approvals and questions

English | [中文](approvals.zh.md)

While it works, the model in a main session can need two things from you.
An approval lets it retry, once, an action that circus blocked. A question
asks you for information. Only main sessions can ask you for either; agents
cannot. Codex can also ask asynchronously: you can answer while it keeps
working or after it finishes.

## What each session gets

The session kind decides whether the model can ask you, how tool approvals
work and where your reply reaches the model. The worker named below is the
circus process that runs the session's CLI.

| Session | Tool approvals | Questions |
| --- | --- | --- |
| Claude Code main | The SDK permission callback (`canUseTool`) denies the call and tells the model what to do next. Once you approve, a later user message asks it to retry. | `AskUserQuestion` returns instructions to end the turn. Your answers start a new turn. |
| Claude Code agent | Never asks you. A call that still needs approval is denied. | The worker removes `AskUserQuestion`. |
| Codex main | In Ask and Auto-review, the model gets a developer instruction. The worker declines each native approval request immediately and asks you instead. Once you approve, a later user message asks it to retry. | `request_user_input` tells the model to end the turn. `request_user_input_async` lets it keep working. |
| Codex agent | Runs in Full Access. The worker accepts native approval requests and MCP elicitation requests. | Both question tools are disabled. `send_message_to_user_async` still works; its message stays in the agent’s own transcript. |

Some cases fall outside the table:

- Claude Code can deny a call before the permission callback runs. If the
  permission mode caused the denial (for example, the Auto classifier
  refused the call), circus still creates an approval. A denial from an
  explicit deny rule or a hook stands.
- In `dontAsk` mode, the CLI can refuse a question before the worker sees it.
- A Claude Code CLI subagent (one of the CLI's own subagents, not a circus
  agent) inside a main session cannot ask questions either.

Both kinds of circus agent get this rule in their identity prompt:

```text
Every message comes from your main session. You cannot ask the user questions or talk to them directly.
```

## Answering

This section covers how long a request stays open, how many can wait at
once and how a client answers through the API.

### Lifetime and limits

- You can answer a registered question after the turn ends, after an
  interrupt or after another worker takes over the session.
- Each async request stays open on its own. Only a new synchronous question
  replaces the previous synchronous one.
- Dismissing a question sends nothing to the model.
- Tool requests and questions have no timer. Both expire when the session
  goes read-only (including when the Codex thread is lost) or is deleted.
- Repeated requests for the same action share a card and one retry.
- Approval queues a normal-priority retry. Its one-time grant waits with the input,
  even across a worker change. It applies only to the turn that receives that input.
  Claude can accept it mid-turn. Codex holds it for the next prompt.
  Once the input is persisted, the grant ends with that turn, including on
  interruption, failure or lease loss. An unused grant follows a retry
  returned to the queue. A spent grant never returns. Read-only mode and deletion revoke all grants. Library uploads follow
  the same rule and still require a matching file fingerprint.
- Questions and tool requests share 32 pending slots. When all are taken,
  the oldest pending tool request is superseded to make room. If every slot
  holds a question, the control plane refuses any request that needs
  another slot.

### Answering through the API

A client sees a question in `ListApprovals` and in the `APPROVAL_PENDING`
event, and answers it with `ResolveApproval`.

- The kind is the enum `APPROVAL_KIND_QUESTION` in `ListApprovals` and
  `"kind":"question"` in the JSON payload of `APPROVAL_PENDING`.
- In both places, `tool=request_user_input_async` marks an async request,
  and `tool_use_id` is the ID of the Codex message that asked.
- An async request's `input_json.questions` has the same shape as a
  synchronous Codex question: each title becomes `question`, each option
  becomes a `label`, and `isOther=true` allows a free-text answer.
- A set of questions fits in 32 KiB and holds up to four questions with up
  to four options each. If the worker cannot register an async set, for
  example because it is too large, it shows the message as plain text.

To answer, send `ResolveApproval` with the approval ID, `approve=true` and
an `answers` array in question order. Each answer repeats its question
verbatim, then picks labels in `selected`, types a response in `other`, or
both. An async question takes exactly one of the two: one label in
`selected` or a response in `other`.

To dismiss, set `approve=false` and omit `answers`. Neither answering nor
dismissing a question creates a grant.

### Interrupts and lease loss

Answers and other messages you send while Codex is running reach the
running turn as steers (`turn/steer`). Codex can acknowledge a steer before
it records the input, so the worker counts a steer as delivered only once
the rollout confirms it. The rollout is Codex's conversation log, which the
worker mirrors.

- If you interrupt with an urgent message, the replacement turn carries any
  steers that were not recorded.
- If you just press Stop, the control plane keeps those messages and
  answers and delivers them with the next input that starts a turn. They
  never start a turn by themselves, even after a reconnect or a change of
  worker. While they wait, the session can release its idle lease and move
  to cold storage.

A worker runs a session under a lease. If it loses the lease, two gaps
remain:

- If Codex accepted a question before the worker registered it, the next
  worker does not recreate the request.
- If the worker had mirrored the rollout entry with an answer but had not
  yet marked the answer persisted, the next worker may deliver the answer
  twice when it cannot read the thread history.

## Modes and native clients

Approvals in circus are narrower than in the native CLIs:

- An approval grants one retry of the same action. Neither CLI offers its
  native “don’t ask again” option here.
- Neither CLI supports Plan mode in circus.
- In main sessions, every [Library upload](library.md) needs its own
  one-time approval. Agents have no upload tool.

### Codex permission modes

- **Ask** uses the approval policy `on-request` with no sandbox
  (`danger-full-access`). Native Codex Ask runs in a `workspace-write`
  sandbox instead. So in circus, Ask does not guarantee a prompt before
  every write.
- **Auto-review** routes native requests through Codex’s reviewer.
- **Full Access** uses the approval policy `never`.

### When permission and speed changes apply

A main session saves both switches immediately, even when idle. Claude Code
uses the new permission mode at the next tool check, including checks in
the running turn. Pending approvals stay open. Codex uses the new mode
from the next turn. Both CLIs apply fast mode from the next turn.
Agents keep the permission mode and speed they started with.

If the CLI refuses a switch or changes mode itself, the session adopts
the actual value and records a notice. For example, switching models
can take Claude Code out of Auto.

Fast and standard speeds use separate caches. The first time you enable
fast mode, writing the existing conversation to its cache costs the fast
rate. Entering or leaving Claude Code Auto changes beta headers and
safeguards. Whether that affects the provider's cache is unknown.

### Codex instructions

circus gives Codex its instructions through `additionalContext`, a
set of keyed developer messages. Codex remembers which entries it has
already received.

- The approval entry is the last circus *instruction*. Memory entries may
  follow under their own keys.
- Switching from Full Access to Ask adds only the approval entry.
- Switching back adds no circus entry. The old approval text stays in
  history, which is why it opens by limiting itself to Ask and Auto-review.
  Codex also updates its own permission instructions.
- Each steer resends the running turn’s `additionalContext`, so Codex keeps
  track of the entries it already has. A steer delivers text; it never
  changes the current mode.

## Prompts

Approval retries and answers are separate input types (`APPROVAL` and `ANSWER`). The worker sends their text without the `<system-reminder>` used for [runtime notifications](notifications.md). The Web labels `approval_retry` and `question_answer` identify these messages in the conversation.

These are the texts circus supplies. Angle-bracket placeholders in the
templates stand for values from the request.

### Waiting for approval

When circus sends a call for approval, Claude Code gets the first text as
the tool result. A Codex main session in Ask or Auto-review gets the second
text as a developer instruction. Full Access has no approval or question
entry.

```text
This call was sent to the user for approval. Do not retry it until approved. Continue with work that does not need it, then end your turn and tell the user what you are waiting for. If the user approves it, a later message will ask you to retry it unchanged.
```

```text
In Ask for approval or Auto-review mode, Circus sends any call it declines to the user for approval. Do not retry it until approved. Continue with work that does not need it, then end your turn and tell the user what you are waiting for. If the user approves it, a later message will ask you to retry it unchanged.
```

After you approve, the control plane sends a user message. The first form
is for a local session, the second for a remote one.

```text
The user approved this <action> once: <display>
Retry it now.
```

```text
The user approved this <action> on device "<device>" once: <display>
Retry it now.
```

`<display>` is the call as the approval showed it. For Claude Code and MCP
tools, `<action>` is `<tool> call`. Native Codex requests use these names:

| Stored tool | Action |
| --- | --- |
| `commandExecution` | `command` |
| `fileChange` | `file change (apply_patch)` |
| `permissions` | `permission request` |

### Questions that end the turn

Claude Code gets the first text as a denial. In the `request_user_input`
result, Codex gets the second text once for each question ID.

```text
Your questions were shown to the user. End your turn now, without guessing the answers: the user's answers will arrive as the next user message.
```

```text
The user will answer in a later message. End your turn now.
```

Your answers arrive as the next user message, with each question and answer
quoted as a JSON string. For Claude Code, several chosen options are joined
with a comma and a space. For Codex, each question also carries its ID.

```text
The user answered your questions: "Which color?"="Blue, Green". Continue with these answers in mind.
```

```text
The user answered your questions: "Which color?" (id "color")="Blue". Continue with these answers in mind.
```

### Async questions and updates

Both async tools return `{"accepted":true}` to Codex immediately. Only
`request_user_input_async` carries questions. Its answer is ordinary user
text: the worker sends it with `turn/steer` while a turn runs, or with
`turn/start` when the session is idle.

- `questionItemId` encodes the tool, the message ID and the question's
  zero-based position.
- The question title is cut to 512 UTF-8 bytes at a character boundary, and
  its line breaks become spaces.
- One submission can carry several answers.

```text
<send_user_message_question_reply>
[{"answer":"Blue","question":"Color?","questionItemId":"[\"request_user_input_async\",\"call_color\",0]"}]
</send_user_message_question_reply>
```

The model catalog also gives agents `send_message_to_user_async`. The worker
shows its message in the session that sent it. Neither async tool supplies
the turn’s final answer.

### Failures and unavailable tools

If the worker cannot register a synchronous Codex question, the model gets
this result:

```text
Your question could not be shown to the user. Ask it in your reply instead.
```

Claude Code gets separate texts for an oversized input, an invalid input and
a failed request. `<reason>` is cut to 512 JavaScript string units (UTF-16
code units).

```text
Your questions were not shown to the user: their input is larger than 32 KiB. Ask again with shorter questions and options.
```

```text
Your questions were not shown to the user: <reason>. Ask again with a corrected AskUserQuestion call.
```

```text
Your questions could not be shown to the user. Continue without the answers, and tell the user what you wanted to ask.
```

The first refusal below goes to a Claude Code CLI subagent. The other two
are guards for circus agents.

```text
Only the main conversation can ask the user questions; AskUserQuestion is not available to subagents. Continue without asking, and say in your result what you would have asked.
```

```text
Agents cannot ask the user questions.
```

```text
Agents cannot request user approval.
```

These messages cover a failed approval request and a session that is
closing.

```text
This call was not allowed, and asking the user for approval failed. Do not retry it; continue with work that does not need it, and tell the user it was not run.
```

```text
The session is ending.
```

Library uploads have their own messages. In order: the Claude Code denial,
the Codex error, the refusal for agents and the Claude Code confirmation of
a grant.

```text
Upload denied pending user approval. This call was sent to the user for approval. Do not retry it until approved. Continue with work that does not need it, then end your turn and tell the user what you are waiting for. If the user approves it, a later message will ask you to retry it unchanged.
```

```text
Upload was sent to the user for approval. Do not retry it until approved. Continue with work that does not need it, then end your turn and tell the user what you are waiting for. If the user approves it, a later message will ask you to retry it unchanged.
```

```text
Agents cannot ask the user for upload approval. Tell your main session what to upload.
```

```text
The user approved this upload once.
```
