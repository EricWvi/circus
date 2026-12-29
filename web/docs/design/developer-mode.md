# Developer mode

English | [中文](developer-mode.zh.md)

Part of [Design rules](../design.md).

Developer mode is a per-user setting (Settings, Account; `User.developerMode`).
With it on, the Web UI shows internal detail that helps someone working on
circus and means nothing to anyone else. Everything that only developer
mode shows goes through one component, `DevOnly`
([src/components/dev-only.tsx](../../src/components/dev-only.tsx)), so
`grep DevOnly` finds all of it, and so the mock can mark it.

## What belongs in developer mode

Internal detail: what describes how circus, its worker or an agent's CLI
works inside, rather than something the user can act on.

- **Raw messages** from the worker, Claude Code or Codex, in English as they
  wrote them: the message of a failed turn (and the turn's further failure
  lines, such as a failed repair after a transcript that failed to save:
  ordinary users read one line), of one that couldn't start, of
  something that failed inside a turn that went on, of an error Codex
  retries, the error behind an agent's notice that it couldn't start or
  that its turn failed ("Show error"), and the CLI's reason when a
  permission mode, model, speed or effort runs other than chosen.
- **Addresses and paths**: the repository and the path while the session's
  folder is prepared, and the line recording how it was made ready.
- **Timings and cache use**: the time a folder's preparation has taken so
  far, each API request's cache line, each keepalive attempt, and each
  Codex turn's usage line.

A cause the user can do something about is not internal: it is said to
everyone, in the UI's own words and in every language. A failed turn, or
one that couldn't start, whose error has a code (see ERROR in
[docs/wire/turns.md](../../../docs/wire/turns.md#worker-event-payloads))
says why for everyone ("The turn couldn't start: Codex isn't installed on
the worker that runs this session.", "The turn ended with an error: The
provider has used up its quota. Wait until it resets, or switch model.");
only its raw message is developer-only. Without a code, everyone reads
"The turn ended with an error" or "The turn couldn't start", and developer
mode adds the message. So does what failed inside a turn that went on: its
quiet row says it in the UI's words by its code ("Couldn't ask you to
approve this. The tool call was denied."), or "Something went wrong. The
turn goes on." without one, and developer mode adds the worker's message
after that sentence.

## The component

`DevOnly` renders its children only when the signed-in user has developer
mode on. It reads the setting itself.

- **Inline** (`<DevOnly>…</DevOnly>`): a piece of a sentence, rendered as a
  `span`. The detail is its own element, never written into the sentence's
  text, so that the sentence reads the same without it.
- **Block** (`<DevOnly block className="-mt-4">…</DevOnly>`): a whole row or
  card, rendered as a `div`. The row's own layout classes go on `DevOnly`,
  which is the row in the conversation's column.

A sentence that developer mode extends is the sentence everyone reads, then
a `DevOnly` with the detail and its separator, from `common`:
`detailAfterClause` after a clause (": {{detail}}" in English, "：{{detail}}"
in Chinese, without spaces around the Chinese colon), `detailAfterSentence`
after a whole sentence (a space in English, nothing in Chinese, after its
period):

```tsx
<span>
  {t("session.turnFailed")}
  {message && <DevOnly>{t("common.detailAfterClause", { detail: message })}</DevOnly>}
</span>
```

Code that only decides, without rendering (whether to work out the request
lines, whether a clock ticks, whether the conversation keeps the line about
a ready folder), reads `useDeveloperMode()`
([src/hooks/use-developer-mode.ts](../../src/hooks/use-developer-mode.ts)).
What developer mode changes that isn't content stays as it is: message
actions always shown (`AlwaysShowMessageActions`) are behaviour, not text.

## The marking in the mock

In the mock build (`VITE_CIRCUS_BACKEND=mock`), developer-only content is
marked, so that someone reviewing the UI sees at a glance what ordinary
users don't get. `MARK_DEV_ONLY` is that build-time constant: a server build
keeps no marking, and its content looks exactly as it would unmarked.

The marking is a quiet violet tint, a hue no state uses (red is an error,
amber and green the context ring's levels), defined as `--dev-only` next to
the other colors in [src/index.css](../../src/index.css):

| Theme | `--dev-only` |
| --- | --- |
| Light | `oklch(0.965 0.028 300)` |
| Dark | `oklch(0.26 0.045 300)` |

- **Inline**: the tint behind the text alone, with 2px rounded corners. It
  reaches no further: a line's inline backgrounds are painted in order with
  its text, so a tint reaching left would cover the end of the words before
  it. Nothing else changes either: `box-decoration-break: clone`, for
  instance, would round each line of a wrapped piece but changes where the
  text wraps.
- **Block**: the same tint behind the whole row, reaching 3px around it by
  a shadow. Blocks' backgrounds are painted before any text, so the shadow
  never covers the rows around it.

The marking takes no room: no padding, no border, no margin, and a shadow
is drawn outside the box without moving anything, so with the marking on or
off, nothing changes position or size. Text keeps its color: the muted
gray stays readable on the light tint (about 4.4:1), and every text color
on the dark one.

## Checking

- `src/components/dev-only.test.tsx`: nothing outside developer mode, the
  inline and block forms, the tint only when `MARK_DEV_ONLY` is set.
- In the browser, with the mock: open a scenario with developer mode on
  and off (`mockDev=1`, `mockDev=0`), such as
  `/?mockState=chat.turns&mockVariant=causes&mockDev=1` (every cause a failed
  or unstarted turn names), `…&mockVariant=stepErrors` (what failed while a
  turn went on) or `…&mockVariant=codexRetry` (an error Codex retries). With
  it off nothing is tinted and no raw message shows; with it on, only the
  developer-only pieces are.
- Nothing moves: measure each `[data-dev-only]` element and the rows around
  it with `boundingBox()`, then remove the marking's classes from them in
  the page (`bg-dev-only` and the shadow) and measure again. The boxes are
  the same.
- Look at it in light and dark, English and Chinese: the marking reads as
  "developer only", quietly, and never as a warning or a selection.
