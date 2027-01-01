# An agent's dialog

English | [中文](agent-dialog.zh.md)

Part of [Design rules](../design.md).

An agent has no page of its own. Its session shows in a dialog over its
main session's page, read only: the user watches it and can stop its turn,
and only its main session sends it messages. The dialog is
[src/components/session/agent-dialog.tsx](../../src/components/session/agent-dialog.tsx),
its data [src/state/use-agent-watch.ts](../../src/state/use-agent-watch.ts).

## Opening it

- **From the agents list**: the "Agents" button in the main session's
  header (one of the [header's entries](pages.md#the-headers-entries); its
  number counts the agents that are not shut down) opens the list; each row starts with the icon of the agent's CLI (Claude Code's
  or Codex's mark, named for screen readers and on hover), then its name,
  its state in words at the right, and under it why it waits, a lost
  Codex thread, and its model, speed, effort and lease's provider. Pressing
  a row closes the list and opens the dialog.
- **From an agent's name** in the main session's conversation: an
  `agent_stopped` note, an agent tool card, a `session_read` card. Inside
  the dialog, another agent's name shows that agent in its place.
- **From elsewhere** (an issue's owner, a Library item's source session,
  an old link to the agent's own session): the main session's page with
  the dialog open.
- **Focus** goes to the dialog itself when it opens, never to a control a
  stray Enter would press (the name chip's Enter copies the name); Tab
  reaches the name chip first. The dialog's box shows no focus ring,
  opened with the mouse or the keyboard (its content is `outline-none`,
  see [Focus rings](focus.md)); from the keyboard, the next Tab shows the
  ring on the name chip. Closing gives focus back to what opened it, or to
  the agents button once that is gone or when it was opened from the
  address.

## The address

The dialog is in the main session's address: `?agent=<agent name>` on
`/p/:projectId/s/:mainSessionId`.

- Opening it from the page pushes a history entry, marked as one (its
  state, `AGENT_DIALOG_PUSHED`): Back closes it, and a reload shows it
  again.
- Closing it by its button or Escape goes back to the entry before when
  opening pushed it from this page; otherwise (a reload, a link from
  elsewhere) it takes the parameter away in place (replace). Either way,
  Back afterwards doesn't open it again.
- Another agent's name inside the dialog replaces the entry, keeping its
  state, so closing still goes back to the page as it was. The main
  session's own name inside the dialog is plain text, not a link: it is
  the page under the dialog.
- A name that isn't one of the session's agents shows nothing while the
  list loads, then nothing, and the parameter is dropped (replace). It is
  judged only on a list read since the page opened: a list cached from an
  earlier visit may predate the agent, so it is read again once first. A
  list that fails to load keeps the parameter.
- Issue participants and agent rows in the Library's Sessions list link
  directly to the main session with `?agent=<agent name>`. A participant
  without a main session ID appears as plain text.
- `/p/:projectId/s/:agentSessionId` renders no page: once the session is
  read it goes to its main session's page with `?agent=<its name>`
  (replace); until then it shows what a loading session page shows.
- `sessionLinkPath` (`lib/tree.ts`) is where a session opens, a main
  session's page or an agent's dialog; `agentDialogPath` builds the latter.

## What it shows

One fixed size whatever the agent's state or how much it has said: the
conversation's column as wide as the session page's (`max-w-3xl`, the
same padding, `content-size` and `CONVERSATION_COLUMN` container, so
message actions behave the same), the dialog `min(52rem, window − 2rem)`
wide and 85% of the window high; the conversation scrolls inside. Under
768px it is a full-screen sheet. It is a pane of the shared dialog (see
[Dialogs](dialogs.md#exceptions)).

- **Top row**: the CLI's icon, the session's title (plain text), the name
  chip (pressing it copies the agent's name, as on a session's page; it
  doesn't give way in a narrow window here), the state in the list's words
  (`session.agents.state.*`), and the close button.
- **Second row**, quiet, always there so the height doesn't depend on
  data: the context ring (`ContextRing` without keepalive: its card has
  the model, the context and the usage, no switch), in a room kept for it
  before the context is known, then the model's name and the effort as
  text. No model panel opens.
- **Middle**: the conversation, read only, rendered by the session page's
  own rows (`SessionConversation`: `EventItem` or `CodexEventItem`, tool
  groups, notes, thinking, request usage lines in developer mode, the
  queue notice, following the end and the button back to it). Code blocks
  enlarge in a dialog over this one; Escape closes only the top one, and
  focus goes back to the block. File paths in tool cards and text are
  plain text, and Library references and attachments don't open: there is
  no tab panel. Approvals and questions can't be decided here ("Only its
  main session talks to this agent"). No unread line, no Edit, Retry or
  Continue; Copy stays.
- **Bottom**: the notice in the composer's place: why the user doesn't
  send it messages (shut down by its main session, its Codex thread lost,
  its history full, or "Only its main session … sends this agent
  messages"), naming the main session as plain text (it is the page under
  the dialog), and Stop while a turn runs (disabled with its reason while
  disconnected). Stop's room is kept beside the sentence while no turn
  runs, so the notice keeps its height as turns start and end.
- **Not shown**: breadcrumbs, the title's menu, rename, delete, archive,
  mark unread, the device, the agents and background tasks indicators,
  Ledger, the tab panel, terminals and files, keepalive, the composer. An
  agent can't be renamed or deleted by itself anywhere; deleting its main
  session deletes it.
- **Loading**: until its events come, the dialog has its two rows and the
  notice, and an empty middle, as a session page's first load.
- **Gone** (deleted with its main session while open): its middle says
  so with the session page's text, and the dialog can only be closed.

## Its data: live only while open

- Its watch doesn't go through `sessionWatches` (the cache): it never
  counts among the 8 viewed sessions, never holds a background stream
  slot, and is never marked working (Stop doesn't mark it). Each time the
  dialog opens, a watch of its own reads the session's events from the
  beginning and then receives live.
- Closing it (or leaving the page, or another agent named) stops the
  stream and drops the transcript, the watch, which of its tool cards were
  open (`forgetToolCards`) and its read, unless something else shows it.
  Opening it again reads everything again.
- While it is open the tab has two shown streams, the main session's and
  the agent's. When the server refuses the agent's as one too many for the
  user, it takes the shown session's path: the cache's `makeRoom` stops the
  connected background stream acted on longest ago, and the agent's tries
  again a moment later.
- The main session's own watch, its agents list's polling and its read
  marking go on as without the dialog.

## Checking it

- `src/components/session/agent-sessions.test.tsx`: the list's icon and
  no dot; opening from the list and from a note's name; the address
  gaining and losing `?agent=`, Back, a reload and the old address; the
  name chip copying; Stop and its note; no rename or delete; the watch not
  in the cache (eight agents opened and closed leave it as it was),
  closing stopping the stream, opening again reading from the beginning.
- The states panel's `team.agentDialog` (running, queued, shut down,
  Codex, a lost thread, broken, history full, phone, loading, a block
  enlarged over it, opened from a note, stopped) and `team.codex`.
- Nothing jumps: in a real browser at 1280 and 390 wide, measure with
  `boundingBox()` the dialog's box and its top row for a running, a
  queued, a shut-down and a Codex agent, while loading (`&mockSlow=3000`)
  and loaded: they are the same. The page under it doesn't move when it
  opens or closes. `elementFromPoint` at the centres of the name chip,
  Stop and the close button finds them.
