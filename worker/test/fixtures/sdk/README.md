# Recorded SDK sequences

Each file is what one real `query()` of `@anthropic-ai/claude-agent-sdk`
0.3.358 (bundled Claude Code 2.1.358) produced against a local fake Messages
API, in arrival order: SDK messages (`msg`), SessionStore appends
(`append`), PreToolUse hook calls (`hook`), the driver's pushes (`push`) and
interrupts (`interrupt`). No real model was called.

The recordings were made with `sessionStoreFlush: 'eager'`,
`includePartialMessages: true` and `settingSources: []`, with permission
mode `bypassPermissions` except `denied` (`auto`, the fake classifier flags
the Bash call). Bulky strings and the `system/init` metadata were trimmed,
paths replaced by `/work` and `/repo` (the uid by `UID`, the git branch by `main`), the session id by `$SESSION` and
pushed uuids by `$PUSH<i>`; SDK retries of a failed append were collapsed
because `test/runner/replay.ts` performs them itself.

| File | Scenario |
| --- | --- |
| `text.json` | One text turn. |
| `tool.json` | One Bash call, then text. |
| `merged.json` | A second input pushed during a Bash call merges into the turn. |
| `now.json` | A `priority: 'now'` input stops a Bash call: empty `result`, then a new turn. |
| `interrupt-stream.json` | `interrupt()` during a stalled text stream, then a follow-up turn. |
| `interrupt-tool.json` | `interrupt()` during a Bash call, then a follow-up turn. |
| `cli-turn.json` | A background Bash task ends while idle and the CLI starts a turn itself. |
| `denied.json` | Auto mode denies a Bash call (`system/permission_denied`, `result.permission_denials`). |
| `mirror.json` | Every attempt of one append fails: `system/mirror_error` before `result`. |
| `held.json` | A slow append holds back `result`. |
| `silent.json` | Idle: two notes pushed with `shouldQuery: false`, then a message. Each note gets a `system/init` and an empty `result` without a model call; the message runs the turn (its one model request holds the notes first). |
| `silent-busy.json` | Mid-turn (Bash call): a note with `shouldQuery: false` and a message are absorbed into the running turn (`queued_command` attachments). |

From the repository root, run `node worker/scripts/record-sdk.mjs` after
installing the worker dependencies. Supply scenario names to run a subset.
The fake classifier flags an absolute path in a disposable directory. The
recording maps that path to the stable example used by the approval tests.
The classifier denial carries `denial_words` with separate lead and advice
strings. The corresponding transcript entry stores `toolRefusal`. This
sequence does not model a content refusal or a change of model.
SessionStore now includes api-request-route entries. The recorder preserves
user_message_uuids on init, including silent inputs. Task and run IDs come
from the recorded task_started message. No provider credentials are needed.
