# The full view

English | [中文](full-view.zh.md)

Part of [Design rules](../design.md).

A main session's page can show its [tab panel](tab-panel.md) across the
whole page: the full view. The tab row spans the page, the conversation is a
pinned tab at its far left, like a browser's pinned tab, and over any other
tab a floating composer lets the user talk to the agent without leaving the
tab. The panel is in
[src/components/library/tab-panel.tsx](../../src/components/library/tab-panel.tsx),
its state in [src/lib/tab-panel.ts](../../src/lib/tab-panel.ts), the
floating composer in
[src/components/session/floating-composer.tsx](../../src/components/session/floating-composer.tsx).

The project's new session page has the full view too, in a "new session"
form (see [The new session page](new-session.md)): its pinned tab is the
page itself, "New session"; its row shows only while it has tabs, and it
has no way out (no ">", no "Exit full view", no "Full view", Ctrl+` does
nothing), a vertical line standing where ">" does, so the tabs don't move
when the first message makes it the session's full view; its floating composer
says "New session" and stays one line until the first message. The rest of
this page holds for it too.

## Entering and leaving

- **Entering**: the button at the right end of the panel's tab row, "Full
  view", left of the hide button. The selected tab stays selected.
- **Leaving**: "Exit full view", in words at the tab row's right end, or "Restore split view", the ">" right after the pinned tab. Both do
  the same; ">" also stands between the pinned tab, which has no close
  button, and the other tabs. Leaving gives the panel beside the
  conversation back, with the selected tab, or, while the conversation is
  selected, the tab selected before it (the first when that one is gone, a
  new tab when there is none).
- **No shortcut** enters or leaves it, and Ctrl+` does nothing while it is
  on (the key is taken, so it doesn't reach a terminal either). The
  tooltips that name Ctrl+` are on buttons that aren't there in the full
  view: the hide button and the title row's "Show tabs".
- **Focus**: "Full view" and "Exit full view" are one button that changes
  its name, so focus stays on it. ">" goes with the full view: focus goes to
  the selected tab.
- **Not on a phone** (under the panel's 768px breakpoint): there is no such
  button, and a session kept in the full view shows the panel's sheet, with
  the tab selected before the conversation.

## The tab row

The row is the panel's own, 48px high, across the page: the sessions
sidebar is collapsed as it is while the panel shows (the rail stays), and
the user's reopening of it is kept for the session as always (see [The
sidebar](tab-panel.md#the-sidebar)). From the left:

- **The pinned conversation**: a conversation icon and the session's title,
  truncated, the whole title in its tooltip. It carries no mark of the
  session's state (the corner button does, see [Marks](#marks)). It is one
  width, 10rem (as a terminal's tab), so the tabs after it don't move when
  the session gets its title after the first message. It has no close button and no menu: "Pin to sidebar" and
  "Close" don't apply to it, and closing the others from it is "Close all
  tabs" on any tab. It is part of the `tablist`: the arrow keys, Home and End
  reach it and select it, Delete and the menu keys do nothing on it.
- **">"**, "Restore split view".
- The other tabs, scrolling sideways as always, and "+".
- At the right end, "Exit full view": an icon and those words, with no
  tooltip (the words say it). It is the same button as "Full view", so focus
  stays on it, but not at the same place: outside the full view the hide
  button stands at the row's end and "Full view" is an icon to its left;
  in the full view there is no hide button (leaving the full view is the way
  back) and no room kept for it, and the worded button ends the row.

Closing tabs never closes the pinned one: "Close other tabs", "Close tabs to
the right" and "Close all tabs" leave it, and closing the last other tab
selects it and keeps the full view, with focus on it.

## What shows under the row

- **The conversation selected**: the whole session page as it is outside
  the full view (the title row with the session's menu and the header's
  entries, the conversation, the composer) at its usual column width, under
  the row. The title row has no "Show tabs" button. The page's element is
  the same one in and out of the full view, so the conversation is never
  unmounted: its scroll and whether it follows its end survive entering,
  leaving and switching tabs. While another tab is selected it stays
  mounted under it, unseen and unreachable (`inert`).
- **Another tab selected**: it fills the page under the row, as the panel's
  tabs fill the panel, and the floating composer lies over its bottom. The
  other tabs look unselected while the conversation is.

## The floating composer

Over a tab other than the conversation, in the full view only, for a
session that can take a message (not a read-only, archived, broken or gone
one). It has three forms, which belong to the session, not to a tab:
switching tabs keeps the form.

- **One line**, at the bottom centre over the tab's content: the editor
  and the send button, which is Stop while a turn runs. The button is
  smaller and quieter than the page's (24px, no fill, the muted text colour,
  the text colour while it is Stop), centred on the line's text: a filled
  block at the line's end pulled the box's weight down. Nothing else from
  the page's composer: no attach button, model, effort, speed, permission
  mode, context ring or keepalive (files still come in by paste and by
  dropping them on it, and what the page's composer holds shows above the
  line). Its box is the page's composer's: the same border, corners, fill
  and focus ring (the fill is opaque, since it lies over a tab's content:
  in the dark theme the composer's tint over the page's background), with a
  shadow. In the card, the row on top and the line keep that fill and the
  conversation between them is on the page's own fill, so every colour in it
  (message bubbles, code blocks, tool cards, borders) is the one it is on
  the page; the two fills differ only in the dark theme. Pointed at, or with keyboard
  focus on one of its controls, a row grows above it, inside the same box:
  the session's title as plain text and, at its right end, "–" ("Put
  away"). The box grows upward, so the line doesn't move.
- **The conversation is kept.** Once the card has been open, its
  conversation stays mounted while the card is folded or put away, not drawn
  and out of reach, in a box of the size it had: opening the card again,
  on this tab or another, shows it as it was (the same scroll position)
  instead of rendering it anew. Selecting the pinned tab takes the floating
  composer away, and the card's conversation with it.
- **The card**, while the editor has focus (a click into it, Tab into it,
  the corner button, a path put in the message): that row on top, the
  session's whole conversation in the middle, the line at the bottom where
  it was. The conversation is the page's rows
  (`SessionConversation`, as [an agent's dialog](agent-dialog.md) renders
  one), scrolled to the end and following it; here it is the session
  itself, so approvals and questions are answered in it, file paths and
  references open in tabs, and Retry and Continue work. The card has one
  size whatever it holds: as wide as the page's conversation column
  (`max-w-3xl` with its padding, narrower only with the page), 60% of the
  height under the row; the conversation scrolls inside. Escape, or a press
  or focus outside the card, folds it back to one line, keeping what was
  typed. "–" puts it away.
- **Put away**: a round button in the page's bottom right corner, over the
  tab's content, with the session's mark. Pressing it opens the card with
  the caret in the editor.

A layer opened from the card (a
code block enlarged, a tooltip, any dialog or popover over the page)
doesn't fold it: presses and focus there aren't outside. When it closes,
focus comes back into the card, to what opened it (the enlarged block's
button in the card, not its inert copy on the page under it) or, when
that is gone, to the editor.

The last action's failure (Stop, an approval, an answer) shows in the
card too, over the line and inside its box, as it shows over the page's
composer: the line and its controls don't move.

The card is the editor having focus, so it is never kept: switching
sessions gives it no focus, and a session shows one line or the corner
button. Whether it is put away is kept per session (`composerAway`).

### One draft

The floating composer and the page's are one composer state
(`SharedComposer`, [composer-shared.tsx](../../src/components/session/composer-shared.tsx)):
one text, one draft kept in this browser, one set of attachments. What is
typed in one is in the other at once, attachments included, and a send from
either drops the draft. The editor is the same component
(`ComposerTextarea`), so references, pasted images and the keys that send
behave the same; only the controls around it are fewer. The two are never
shown together. "Insert into the message" (a file row's "Insert path in
message") goes to the floating composer while it is shown, and brings it
out of its corner first. A composer registers where text goes only while
it is on screen, so with none on screen (a session without a floating
composer, a tab other than the conversation selected) the insert is
disabled, with the reason the menu gives for a session that can't take a
message when there is one. An action that hands the turn back (Retry,
Continue, a recovered session) focuses the composer on screen, the card's
editor from the card.

### Focus and keys

- A terminal under it keeps the keyboard until the user clicks the
  composer or the corner button (a press on the corner button doesn't take
  focus away from the terminal first). Escape in the card folds it and
  gives focus back to where it was, the terminal; when that is gone, to the
  selected tab's content.
- Keys in the one-line form go where they go: Escape in a terminal under it
  reaches the terminal.
- "–" moves focus to the corner button that takes its place when focus was
  in the card. Putting it away and folding it forget that it was pointed at,
  so the row doesn't stay shown after the pointer left meanwhile.
- The line covers the last rows of a terminal at the centre: that is
  accepted (it can be put away), and tabs aren't resized for it.
- What scrolls in a tab can be scrolled clear of the line: every
  scrolling box of a tab (`data-tab-scroll`, and a project's pages'
  `data-place-scroll`) ends with room as high as the line and its margin
  (4rem, the `::after` rule in `src/index.css`), so its last lines come
  above it. The room stays while the composer is put away, so nothing
  moves as it goes and comes back: scrolled to the very end, a box then
  ends with that much blank. A box whose content fills it and scrolls
  nothing (an image fitted to it, a message in its middle:
  `data-fills-scroll` on the content) has none. The split view has no
  floating composer and no room.
- What a tab pins to its own bottom stands above the line while it shows
  and goes back to the bottom when the composer is put away
  (`--floating-lift`, set on the tabs' contents): a terminal's
  "device offline" and "lost the connection" lines. Putting the composer
  away already changes the page's bottom, and a line left standing 58px
  up over nothing would look lost. A diff's sideways bar stays at the
  bottom, its middle under the line: a wheel, a trackpad and the keys
  still scroll it.
- The Ledger's count ("16 decisions · next D16") is the last line of the
  tree in a tab, scrolling with it, and stands under the tree on the whole
  page.

### Layering

Above the tab's content (z-10 inside the panel), below dialogs, menus,
popovers and tooltips (portaled, z-50) and the floating notices (z-60,
centered under the row). At 1280 wide the notices stand at the top of the
page under the row and the composer at its bottom, so they don't cover each
other.

## Marks

The corner button carries the marks a session list would
(`AttentionMark` of [status-dot.tsx](../../src/components/status-dot.tsx),
from `sessionAttention` in `lib/session-state.ts`): waiting for the user (an
approval, or a question that holds the turn), a turn running, waiting for
a worker (queued), then a question that holds nothing, then unread output. None otherwise, and none
on the one-line form or on the pinned tab. The mark lies over the corner
button's corner on a small patch of the page's fill, so the button doesn't
move as it changes; with nothing to mark there is no patch either, and the
button's border is whole.

## Read marking

The page marks the session read while the user sees its conversation
(`useReadMarking`'s `shown`): not while the full view shows another tab with
the floating composer folded or put away. The conversation coming back on
screen (the pinned tab selected, the card opened, the full view left) goes
the way the page coming back from another browser tab goes: the session is
read anew, the unread line is placed anew when it became unread meanwhile,
and it is marked read. So the corner button can show unread output.

## What is stored

With the panel (`circus.tabPanel`, see [State per
session](tab-panel.md#state-per-session); a draft's too, by its id, read
as the full view's: see [The new session page](new-session.md#what-is-stored)): `fullView`, the selected tab,
which is `conversation` for the pinned one, only in the full view, with
`lastTab`, the tab selected before it, and `composerAway`. Out of the full
view a stored `conversation` reads as `lastTab` (the first tab when that
one is gone, as leaving the full view selects). A stored `maximized` from
before is dropped.

## Checking it

- Tests: `src/lib/tab-panel.test.ts` (the full view's state functions,
  closing around the pinned tab, storage, put away per session),
  `src/components/library/tab-panel.test.tsx` (the buttons, the pinned tab,
  the keys, Ctrl+`, leaving from the conversation, the phone),
  `tab-panel-menu.test.tsx` (closing never touches the pinned tab),
  `src/routes/app-shell-panel.test.tsx` (the sidebar) and
  `src/components/session/floating-composer.test.tsx` (where it shows, the
  card, folding, putting away per session, the corner button, sending,
  Stop, the one draft, a path put in it, an approval in the card, a dialog
  opened from it, the row after putting away, an action's failure, the focus
  Continue hands back), `composer-shared.test.tsx` (no insert with no
  composer on screen) and `read-marking.test.tsx` (no marking while the
  conversation is off screen).
- `tab-panel.test.tsx` also checks that the page's conversation is one
  element, its scroll kept, through entering, switching and leaving.
- The states panel's entry `tabs.fullView`: a file with the one line, the
  row over it, the card with a long conversation, a code block of the card
  enlarged over it (`cardEnlarge`), the card with an approval,
  put away, the conversation selected, running (Stop, and the corner
  button's mark), a read-only session and a terminal under
  the line. `tabs.panel/fullView` enters it from the panel.
- Nothing jumps: at 1280 wide, measure with `boundingBox()` the selected
  tab before and after entering and leaving, the tabs after the pinned one
  while its title changes, the editor in the one-line form, with
  the row shown and in the card, the card's box for a short and a long
  conversation, while a turn streams and when an approval arrives, and the
  corner button and the line while the mark changes, and "Exit full
  view" ending the row with the tab row's usual padding after it.
  `elementFromPoint` at the centres of send, "–", the corner
  button, ">" and "Exit full view" finds them. From the card, enlarge a code block and press Escape: the card stays open and
  focus is in it.
