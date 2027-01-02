# The new session page

English | [中文](new-session.zh.md)

Part of [Design rules](../design.md).

A project's new session page starts a session: the composer at the bottom,
with the location, the model, effort, speed, permission mode and the
orchestrator choice over it, and above it the cards that open tabs. It has
tabs as a session's page has: the [full view](full-view.md)'s row, in a
"new session" form whose pinned tab is the page itself, titled "New
session". The tabs belong to the project's **draft session** (the draft, below:
not the composer's unsent text), a session that holds them until the
first message (the project's pages' tabs need none, see [The project's
pages](#the-projects-pages)); sending it turns the draft into that session
in place, and the page becomes the session's full view with everything
where it was. The page is
[src/routes/new-session-page.tsx](../../src/routes/new-session-page.tsx);
the panel's shell it shares with a session's page is
[src/components/session/session-frame.tsx](../../src/components/session/session-frame.tsx).

## The draft

A draft is an ordinary session row of the server
(`Session.draft` in `proto/circus/v1/session.proto`, `docs/web-api.md`), so
terminals, the session's files and its attachments work on it through the
same calls, by its session id. It is in no list and takes no message; a
project has at most one.

- **Made by the first tab that needs it**: choosing a card of the
  session's (Terminal, Files, Changes, Attachments) makes it
  (`CreateDraftSession`, with the composer's location and model; one that
  is there already is used), then opens the tab on it. Only looking at the
  page makes nothing. While it is being made, the card pressed again does
  nothing, another card waits for the same draft (each press opens one
  tab), and the location can't be chosen. A card chosen while the draft is
  being deleted waits for that, then makes a new one.
- **Found on opening**: the page reads the project's draft
  (`GetDraftSession`); when there is one its tabs show as they were (the
  layout is kept by the draft's session id, as a session's is). The
  composer's location and the draft's never disagree: whenever the server
  says where the draft is (found, made, moved, read again after a failed
  move), the composer's location follows it. Until the answer comes, the page shows the
  draft this browser last knew (`lib/draft-hint.ts`), so the row doesn't
  come in a beat late; the answer decides.
- **Gone with the last tab that needs it**: closing the last tab that
  isn't one of the project's pages (its close button, a tab's menu,
  Delete) deletes the draft, and hides the row when no tab is left, only
  while it is still a draft (`DeleteSession` with `draft_only`): when another
  window has sent its first message meanwhile (`failed_precondition`) or
  it is gone (`not_found`), nothing is deleted, no error shows, and the
  page is at its default. The project has no draft from the moment the
  deletion starts. A deletion that fails otherwise leaves it: the project's
  draft is read again and the next tab opened uses it. Tabs that end by
  themselves (a terminal's shell exiting) don't delete it.
- **Deleted from another window**: the draft's stream ends as its session
  is gone; the page reads the project's draft again and, with none, is at
  its default as when its own last tab closes (what this browser kept of
  the tabs goes too), so a card makes a new draft.
- **Its folder**: a draft at a default location has its folder prepared on
  the device. The shell watches the draft's stream (`WatchSession` serves
  a draft; the session page's own `useSessionWatch`), which tells each
  step and, after a move, the new location's workspace or none at a path;
  the cards say it isn't ready meanwhile.
- **Its attachments**: the Attachments card shows the draft's. What the
  composer holds are pending attachments, as before: the first message
  takes them.

## The project's pages

The project's Ledger, issues and memory open as tabs from their cards (see
[Kinds of tab](tab-panel.md#kinds-of-tab)). They need no session:

- **Without a draft**: with only these tabs open, no draft is made and
  nothing is stored. The tabs live in the page's memory: a reload, leaving
  the page or going to another project's loses them, and the first message
  doesn't take them along (the session starts without them, and the
  project's new session page is at its default after it). The row and the
  floating composer are as with any tab, and the sidebar follows the full
  view's rule as with a draft; kept open there, it stays so once the draft
  is made.
- **With a draft**: once a tab that needs it made the draft, these tabs
  are stored with the draft's layout like the others, and go with the
  session at the first message. Those open before the draft was made join
  it when it is made.
- **The draft gone**: when the last tab that needs the draft closes, a new
  tab that was the last is turned into one of these, a switch of location
  closes every other tab, or another window deletes the draft, it is deleted (or forgotten) as when the last tab closes, and
  these tabs stay in the page's memory, the row with them.
- **Nothing blocks them**: a device offline, a folder not ready, no model
  or no location don't disable their cards, and they use no location.

## The page without tabs

With no tab open the tab row isn't shown at all: the page is as it was,
with the cards. The sessions sidebar isn't collapsed by it then; once the
row shows, it follows the full view's rule (see [The
sidebar](tab-panel.md#the-sidebar)), with the draft's "don't collapse"
flag.

- **The cards**: the new tab's group (`OpenCards` of
  [tab-contents.tsx](../../src/components/library/tab-contents.tsx)):
  "Open" and the cards Terminal, Files, Changes and Attachments, then Ledger, Issues
  (both while the project keeps them) and Memory, in the space above
  the composer, in the middle sideways and a little above the middle of
  that space (two parts over, three under), as in a new tab. Choosing one
  opens that tab at the end of the row and selects it; the pinned tab's
  content stays as it is.
- **Why a card is disabled**: the project's cards never are. One line under the cards, hanging below them
  without taking room, as in a new tab, one sentence. The reasons, in
  order: the project has no usable location, or no model is offered (the
  draft is made with both: every card); the chosen location's device is
  offline (Terminal, Files and Changes; said of that location, as there is no
  session yet: "The chosen location's device is offline."); then the
  draft's own (its folder not ready, said of the chosen location too: "The
  chosen location's folder isn't ready yet."; 8 terminals, said of the new
  session; the terminal service unreachable; for Changes, the chosen
  location's folder in no Git repository, its device without Git, or Git
  refusing its repository, with the command that trusts it, once the draft
  can be read). The Changes card has no count before the draft: there
  is no session to read yet. While the models are
  still read the cards are disabled and the line says nothing.
- **Nothing jumps**: the composer is anchored to the page's bottom and the
  cards to the space above it. The reason line comes and goes without
  moving anything. The row coming for the first time takes 49px at the
  top: the composer and the location row stay; the cards, centred in what
  is left, move down by less than the row's height (30px at 1280 wide).
  The six cards are two rows (192px with the heading, the reason line
  48px under them); at 1280×800 the line ends 215px above the location
  row, at 1280×600 95px above it. The issues' count comes at its card's
  top right and moves nothing. A
  notice above the location row (the device offline) makes that space
  smaller and moves the cards by two fifths of its height.

## The row

The full view's row, in the "new session" form:

- **The pinned tab**: "New session", in the conversation's icon slot and
  at its width (10rem), with no close button and no menu, part of the
  tablist as the conversation's is.
- **No way out**: no ">", no "Exit full view", no "Full view", and Ctrl+`
  does nothing. Where ">" stands in a session's full view, after the
  pinned tab, a vertical line parts it from the tabs (16px tall, the
  border's color, midway between the two tabs, in room as wide as ">"), so
  the tabs don't move when the first message makes the row the session's
  full view. No room is left empty there.
- The tabs, "+", as always; there is no hide button.

Under it, the pinned tab shows the page; another tab fills the page with
the floating composer over it, as in the full view.

## The floating composer

Over the other tabs ("+"'s new tab included) the [full
view](full-view.md#the-floating-composer)'s floating composer: its title
row says "New session", it has the one-line form, the row shown when
pointed at, "–" and the corner button. **It doesn't expand** into the card
before the first message: focus in its editor keeps it one line (there is
no conversation yet). It is the same composer state as the page's
(`SharedComposer`: one text, one set of attachments, kept per project in
this browser). Sending from it does what the page's send does; where the
page can't start a session (no location, no model, a start in flight) its
send is disabled for the same reason.

## The first message

From either composer: the session is created naming the draft when there
is one (`CreateSession` with `draftSessionId`; without a draft, as
before). A draft being made for a card, being deleted, or the project's
draft still being read: the send waits for it (starting meanwhile, so a
second Enter does nothing), then names the draft, at the draft's
location. When that read fails, the send names the draft the page shows
(the one cached, or this browser's last known) rather than going without
it. A draft that is gone meanwhile (its tabs closed, or its first
message sent, in another window) is said in the page's words ("This
page's tabs were closed or sent from another window. Send again to start
a new session."), forgotten, and the next send starts a session without
it; one moved elsewhere is read again, the location follows it, and the
page asks to send again. Without a draft, the page's tabs of the
project's pages stay behind: the session starts without them. Then the message goes to the outbox, and the
page goes to the session's address. With a draft it is the same session id, so the layout
kept for the draft is the session's: it becomes the full view
(`promoteNewForm` in `lib/tab-panel.ts`), the pinned tab the conversation,
selected or not as it was. Without tabs it is the session's page as it
opens. On a phone the sheet stays as it was left.

**Nothing flashes.** The new session page and a session's page are the
two children of one layout route (`SessionFrameRoute` in
[router.tsx](../../src/router.tsx)), whose element holds the tab panel
(`TabPanelLayout`) and what its tabs need of the session (its terminals,
its files, where a path put in the message goes). Going from one page to
the other keeps that element: the row, the tabs' contents and the
terminals' kept nodes are the same DOM nodes before and after, a terminal
isn't subscribed again and replays nothing, and only the page under the
pinned tab changes. The shell reads the session it shows itself (the
draft on the new session page, the session on its page) and is told by
the page what only the page knows (a session's stream: its folder, a
turn running; the new session page's cards: how to make the draft). The
floating composer is the page's, portaled into the panel, so it stays
inside the page's composer state. The project's draft is forgotten once
the session's page shows it as a session, not before: the new session
page keeps the draft's tabs until the page changes. A floating composer
the message was sent from asks the session's to open as the card
(`requestCard`), which it does before its first frame, showing the
message just sent. After the send the project's new session page is at
its default: no draft, no tabs, empty text.

## Switching the location

With a draft, choosing another location on the composer moves it:

- **Tabs that use the folder** (terminals, starting ones too, the Files
  tab, files' tabs, the Changes tab, diffs' tabs): a confirmation dialog first, with the shared dialog
  components ([Dialogs](dialogs.md)), says switching to the new location
  closes them and names them; a terminal running a program (or one that
  couldn't be checked) is pointed out, from the same check closing
  several terminals asks (`CheckTerminalBusy`). "Switch and close" moves
  the draft (`MoveDraftSession`); then those tabs close (the server has
  ended the terminals with `REASON_SESSION_MOVED`; their tabs go, with no
  "ended" tab) and the location changes. Cancel changes nothing: the
  picker shows the old location.
- **Every tab would close**: after the same confirmation, the draft is
  deleted instead of moved (`draft_only`, as when the last tab closes),
  and the row hides; an empty draft is deleted without asking. A deletion
  that fails is said as a failed move is; the draft is read again where it
  was, and the location follows it back.
- **No such tab** (attachments, a new tab): it moves without asking.
- **The project's pages' tabs** use no folder: a switch never closes them
  and the confirmation doesn't name them; "every tab would close" counts
  the other tabs only, and then the draft is deleted and these stay.
- **No draft**: the location changes, as before.
- **A failed move**: the draft is read again, and the location and the
  tabs go by it. A move the server made before its answer failed counts as
  made; otherwise the old location stays chosen and the page says so above
  the location row, where a failed start is said.

## On a phone

Under the panel's 768px breakpoint the page stays as it was: no cards, no
pinned tab, no floating composer. "Show tabs", the session page's toggle,
stands at its top right and opens the same full-screen sheet with the tab
row; the first time it holds a new tab, whose cards make the draft.
Closing the sheet returns to the page, where messages are sent. Drafts,
the location's confirmation and the tabs following the session after the
first message are as on a wide screen.

## What is stored

The draft's panel is kept as a session's (`circus.tabPanel`, by the
draft's session id, see [State per session](tab-panel.md#state-per-session)),
read as the full view's (`asNewForm`), and forgotten when the draft is
deleted. Without a draft nothing of the panel is kept: the project's
pages' tabs open then live in the page's memory. Which session is each project's draft is kept too
(`circus.draftSessions`, for the first frame only). The composer's text is
kept per project, as before.

## Checking it

- Tests: `src/routes/new-session-tabs.test.tsx` (no row without tabs, a
  card making the draft once, closing the last tab deleting it, a draft
  found on opening, the location switched with and without asking,
  canceled and confirmed, the floating composer one line before the first
  message and the card after, the first message with and without a draft,
  the panel and a terminal's content the same nodes across it, the phone;
  two windows: a stale page deleting nothing, a draft deleted from another
  window, a send naming a gone draft, a send while the draft can't be read;
  cards pressed twice or together, a card right after the last tab closed,
  a send while the draft is made or read; a move closing the Files and a
  file's tab, every tab closing (and its deletion failing), a move whose
  answer failed, the location
  locked while the draft is made; the folder told by the stream; the
  project's pages: their cards by the setting and never disabled, no
  draft and nothing kept with only them, joining the draft when it is
  made (with the sidebar kept open), staying when it is deleted (the last
  such tab closed, several closed from a tab's menu, a new tab turned into
  one), not named by a switch of location, another project's not shown,
  the first message with and without a draft),
  `src/router.test.tsx` (the app's own route table keeps both pages under
  the shell), `src/lib/tab-panel.test.ts` (the new form's state functions),
  `src/api/mock/drafts.test.ts` (the mock's drafts).
- The states panel's entry `tabs.newSession`: the page without tabs, a
  file and a terminal open (`tabs`), the floating composer as one line
  (`floating`), pointed at (`floatingRow`) and put away (`floatingAway`),
  the location's confirmation (`switch`, and `switchBusy` with a terminal
  running a program), just after the first message from the pinned tab
  (`sentFromPage`) and from the floating composer (`sentFromFloating`), a
  draft found on opening (`foundDraft`), the cards disabled with their
  reason (`disabled`: the device offline; `folder`: the chosen location's
  folder being prepared; `limit`: 8 terminals; `noModel`; `noLocation`), a
  terminal that couldn't be checked (`switchUnknown`) and a phone
  (`phone`, 390px wide). The project's pages on this page are in
  `tabs.projectPages`: each page's list and detail without a draft
  (`newLedger`, `newLedgerDecision`, `newIssues`, `newIssue`, `newMemory`,
  `newMemoryFile`), only such tabs (`newOnly`: the mock made no draft,
  as its `window.__circus_mock_drafts__` says), with a draft
  (`newWithDraft`), and after the first message without a draft
  (`newSentWithout`) and with one (`newSentWith`). Every play works at 1280 and at 390 wide, where
  the cards are a new tab's in the sheet and there is no floating composer.
- Nothing jumps: at 1280 wide, with `boundingBox()`, the composer, the
  location row and the cards before and after the row first shows and
  while the reason line comes and goes; the row, the tabs' left edges and
  a terminal's area before and after the first message, and whether the
  panel's and the terminal's nodes are the same and its output was sent
  again (the mock's `window.__circus_mock_terminals__.stats()`). At 390
  wide, the composer before and after the sheet.
