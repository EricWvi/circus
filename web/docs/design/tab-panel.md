# The tab panel

English | [中文](tab-panel.zh.md)

Part of [Design rules](../design.md).

A session's page has a panel of tabs on its right, beside the conversation.
A tab shows a file from the Library or an attachment that the user opened
from a message or the composer, the session's attachments, a terminal (see
[Terminals](terminal.md)), the session's files on its device or a file of
the device (see [Files](files.md)), what changed in the session's
repository or a changed file's diff (see [Changes](changes.md)), one of the
project's pages (its Ledger, its issues, its memory), or a new tab that
offers what to open. The panel is in
[src/components/library/tab-panel.tsx](../../src/components/library/tab-panel.tsx),
its state in [src/lib/tab-panel.ts](../../src/lib/tab-panel.ts), and the
kinds of tab in
[src/components/library/tab-kinds.ts](../../src/components/library/tab-kinds.ts).

A project's new session page has the panel too, as the full view's row in
a "new session" form: its tabs are those of the project's draft session,
an ordinary session row of the server that holds them until the first
message (see [The new session page](new-session.md)). What this page says
of a session's panel, tabs and terminals holds for a draft's, by its
session id. The panel is the element of a layout route over both pages
(`SessionFrame`), so it stays as it is when the first message makes the
draft that session.

## The panel

- **Where**: on the right of the session's page, as tall as the page. Its
  left edge drags to resize it, and the arrow keys move the edge when it
  has focus. It takes 40% of the page at first and between 20% and 75%
  after that, but at least 18rem, and it always leaves the conversation
  22rem. This browser keeps the width, one width for every session.
- **Showing and hiding**: a button at the right end of the session's title
  row shows the panel ("Show tabs"), and a button at the right end of the
  panel's tab row hides it ("Hide tabs"). Both tooltips name the shortcut,
  Ctrl+` on every platform: the Control key with the key left of 1 (by its
  place on the keyboard, whatever character it types), and no other
  modifier. The shortcut works wherever focus is, in a text field, a
  popover or a menu too, but not while a modal dialog of something else is
  open, and not in the full view, where it does nothing. Holding it down
  acts once.
- **One button at a time**: while the panel is shown beside the
  conversation, the title row has no toggle, because the panel's hide
  button stands at the same place on the screen (the right end of the
  page). So the pointer doesn't have to move to hide the panel again, and
  two buttons that do the same thing never stand side by side.
- **Hidden is not closed**: hiding the panel keeps its tabs. Showing it
  while it has no tabs shows a new tab. Closing the last tab hides it.
- **Escape doesn't close it**: what a tab shows may need the key (a
  terminal does). The panel closes only by its button and the shortcut.
- **The full view**: "Full view" at the right end of the tab row spreads the
  row across the session's page, with the conversation as a pinned tab at
  its start and a floating composer over the other tabs (see [The full
  view](full-view.md)). The conversation stays mounted as it is, out of
  reach while another tab is selected.
- **On a phone** the panel is a full-screen sheet with the same tab row,
  without the full view. The title row's toggle stays under the sheet, at
  the place of the sheet's hide button.

## The tab row

The row at the top of the panel is as high as the session's title row
(48px), so the two line up, and its buttons are centered the same way.
From the left: the tabs, then "+" (a new tab), and at the far right
"Full view" and the hide button. In the full view the row starts with the
conversation's pinned tab and ">" ("Restore split view"), and it ends with
"Exit full view" in words, the same button as "Full view"; there is no hide
button there and no room kept for it (see [The full
view](full-view.md#the-tab-row)). When the tabs don't fit, they
scroll sideways (a mouse wheel scrolls them too) without a scrollbar: the
faded edge says there is more. "+" and the buttons at
the right end stay where they are. "+" moves only as the user opens or
closes tabs. The selected tab scrolls into view.

A tab shows its kind's icon, its title (truncated at 10rem, with the whole
title in its tooltip) and a close button. A kind whose title changes by
itself (a terminal's, set by its shell with every command) has tabs of one
width, 10rem (`fixedWidth`), so that "+" and the tabs after it don't move;
its placeholder and starting tabs have that width too. Other tabs size to
their title. The close button always takes its
room, so the title doesn't move: it is seen on the selected tab, and on the
others while they are pointed at (always on a touch screen).

The row follows the WAI-ARIA tabs pattern. The tabs are a `tablist`, which
holds the tabs only (it names them with `aria-owns`; each tab's close
button stands beside its tab in the row, outside the tablist); the left and
right arrow keys, Home and End move between them and select the tab they
reach; Delete closes the focused tab. Only the selected tab is in the Tab
order, followed by its close button, then "+" and the buttons at the end.
Pressing a close button again while its tab asks before closing does
nothing. Each tab has a menu (see [A tab's menu](#a-tabs-menu)).

## A tab's menu

A right click on a tab, a long press on a touch screen, or the
context-menu key or Shift+F10 on the focused tab opens the tab's menu,
with the app's menu component and look:

- On a Files tab, a device file's tab, the Changes tab and a diff's tab
  only, first, "Refresh", with the refresh icon: it reads again everything
  the tab shows, what timed out included (see [Files](files.md#reading-again)
  and [Changes](changes.md#reading-again)). It acts on the tab the
  menu was opened on and doesn't select it: a tab not shown lets go of
  what it keeps as timed out, and reads everything when it is next shown.
  Other kinds' menus don't have it, and nothing else moves in them.
- "Pin to sidebar", with a pin icon: not there yet. It looks like any item
  and pressing it only closes the menu.
- A separator, then four items, each with the close icon: "Close", "Close
  other tabs", "Close tabs to the right", "Close all tabs".

There are no keyboard shortcuts for them, and no shortcut hints in the
menu. An item that would close nothing is disabled ("Close other tabs"
with one tab, "Close tabs to the right" on the last tab).

- **Whose menu**: the tab it was opened on, which need not be the selected
  one; opening it doesn't select that tab, and a right click doesn't focus
  it either (the browser would scroll a tab half out of sight into view).
  While its menu is open, the tab looks pointed at. Opening the menu moves
  nothing in the row. The keyboard opens it under the tab.
- **Closing goes the close button's way**, so each kind's rules hold: a new
  tab gives up the terminal it waits for, closing the last tab hides the
  panel, and focus goes where closing a tab sends it (the tab selected
  next, or the title row's toggle once the panel hides).
- **After it**: "Close other tabs" selects the tab the menu was opened on;
  "Close tabs to the right" keeps the selection unless the selected tab
  closed, and then selects the tab the menu was opened on; "Close all
  tabs" hides the panel.
- **Terminals with a program running**: "Close" on one asks as its close
  button does. Closing several tabs first asks the server which of their
  terminals run a program and which it couldn't check (their device
  offline), closing none (`CheckTerminalBusy`), and asks once about those
  together: one dialog says how many terminals have a program running
  ("Close 2 terminals with programs running?"), and how many couldn't be
  checked ("Close a terminal that couldn't be checked?" when only those).
  Canceling closes nothing at all, idle terminals included, and sends no
  close. Confirming closes everything asked for: with `force` the
  terminals the user confirmed, plainly the others; one that started a
  program since the check is asked about on its own, as its close button
  does, and stays open on Cancel. When the check itself fails, nothing
  closes and a notice says so, where a failed close is said.
- **Focus**: a choice runs once the menu has gone, with focus first on the
  tab the menu was opened on: a dialog it asks with gives focus back
  there on Cancel, Refresh leaves it there, and closing sends focus where
  closing a tab does.

## Kinds of tab

- **Preview**: a Library file or folder, a file of a folder, or an
  attachment, opened by pressing its reference in a message or the composer.
  Its title is the name the reference shows. Pressing the same reference
  again selects the tab that it opened. "The same" means the same target:
  the same item, the same file of a folder (or the folder itself), the same
  session for an attachment, and the same version. A specific version of an
  attachment and its latest version are two tabs; the name is not part of
  it. The preview's own navigation (a folder's listing, a file opened from
  it, Back, another version) stays inside its tab, and the tab keeps the
  reference it was opened with, so pressing that reference still selects it.
- **Attachments**: the session's attachments. There is at most one such
  tab. The new tab's card opens it, or selects it as it is; the title row
  has no button for it. A file opened from the list shows in
  that tab, with Back to the list.
- **Terminal**: a shell on the session's device, one of the server's
  terminals of the session (see [Terminals](terminal.md)). Its tab comes
  from the server's list, and its content stays mounted. Closing it while a
  program runs asks first.
- **Files**: the session's working directory on its device, as a tree
  (see [Files](files.md)). There is at most one such tab, titled "Files".
- **File**: a file on the session's device, opened from the Files tab or
  from its name in a tool card (see [Files](files.md#a-files-tab)), titled
  by its name. A file has one tab however it was reached: a file of the
  working directory by its relative path, any other by its absolute path.
  Pressing the same file again selects its tab. It is a preview with the
  header below, read only: no Library action and no Refresh button
  (Refresh is in the tab's menu); Save as attachment and Download take the
  file off the device (see [Files](files.md#taking-a-file)); Show in Files
  at the header's end shows its row in the Files tab (see
  [Files](files.md#show-in-files)).
- **Changes**: what changed in the Git repository that holds the
  session's working directory (see [Changes](changes.md)). There is at most
  one such tab, titled "Changes". It uses the location's folder.
- **Diff**: a changed file's diff on one side, opened from a row of the
  Changes tab, titled by the file's name and the side ("main.ts (staged)",
  "main.ts (working tree)"), with the file's icon. One per file and side:
  pressing the same row again selects it. It uses the location's folder.
- **Ledger, Issues, Memory**: one of the project's pages, with what its
  whole page shows (`/p/<project>/ledger`, `…/issues`, `…/memory`) under
  no header, titled by the page ("Ledger", "Issues", "Memory", whatever it
  shows). There is at most one of each. It needs no session: the new
  session page keeps it without a draft (see [The new session
  page](new-session.md#the-projects-pages)). The page's own navigation
  stays inside the tab and never changes the browser's address: a
  decision, its history or an old version, an issue, the list's filters, a
  memory file or the memory's history, and the way back to the list. Where
  the tab is (what the page's address would say) is kept with it, and how
  it was left: how far each of its parts is scrolled (the Ledger's tree
  and decision, the issues' and memory's page) and what the Ledger's tree
  is filtered by, so selecting another tab (the conversation in the full
  view too) and coming back finds it as it was. The decision a narrow
  Ledger shows again on its list ("All decisions") takes focus once: the
  tab's place lets go of it then, so a reload or coming back leaves focus
  alone. Its columns follow the tab's width,
  not the window's: the Ledger's tree and decision are two steps in a
  narrow tab, with "All decisions" back, and an issue's relations go
  beside its body only in a wide one. Links out of the page:
  - to another of the project's pages (an issue named in a decision, a
    decision named in an issue) open that page's tab there, or move the
    tab it has and select it;
  - to anything else (a session, an agent's dialog, the project's
    settings, another project's decision) navigate the page, as a link
    elsewhere in the panel does (the preview's "Show in Library").

  A link opened in a new window (Ctrl or ⌘ held, the middle button) opens
  the whole page at its address. The page's title row (the project's name
  linking to its new session page, and the page's name) isn't in the
  tab. The whole pages stay as they were, at their addresses; the page
  and the tab share one content, which reads and changes where it is
  through `components/project-pages/place.ts` (the router's location on
  the page, the tab's place in a tab).
- **New tab**: opened by "+", titled "New tab". It shows a group titled
  "Open" with cards: "Terminal", "Files", "Changes" and "Attachments", then the
  project's "Ledger", "Issues" and "Memory" (the icons the sidebar's
  project menu had for them). The Ledger's and the issues' cards are
  there only while the project's "Ledger and Issues" setting is on (not
  disabled: absent); memory's always is. The issues' card shows how many
  issues are open, read while the card is on screen, as the header's
  entries draw a count (a number on a round patch, "50+" when there are
  more than a page, nothing at zero), at its top right: it takes no room
  of the card's, so nothing moves when it comes. The project's cards are
  never disabled. There is no
  search box. Choosing a card turns that same tab into what it opens; where
  the attachments, the files or that page already have a tab, that tab is
  selected as it is and the new tab goes. The terminal's card first shows the terminal starting
  in the tab, titled "Terminal", and the tab gives its place to the
  terminal once it is there. When a card can't be used, it is disabled and
  one line under the cards says why; the group (its heading and
  cards) is centered in the tab sideways and stands a little above the
  middle (two parts of the free height over it, three under: dead center
  looks low), and the line hangs under it
  without taking room, so it moves nothing.
  The Changes card shows how many files changed at its top right, as the
  issues' card draws its count, read while the cards are on screen (see
  [Changes](changes.md#the-card)).
  The Terminal, Files and Changes cards are disabled while the session is archived,
  its folder isn't ready or its device is offline, and the Terminal card
  also when the session has 8 terminals or the terminal service can't be
  reached, and the Changes card when the folder is in no Git repository,
  the device has no Git, or Git refuses the repository (another user's on
  the device; the line gives the command that trusts it). These reasons come from one list in that order, so when the
  cards are disabled for a shared reason, the line says it once
  for all ("This session is archived, so it can't open a terminal or its
  files."); the Changes card's own reason follows as a sentence of its own.
  The same group stands above the new session page's composer (its pinned
  tab's content); there, and in the new tabs of its row, the cards first
  make the project's draft, and two reasons come before the others, for
  every card of the session's: the project has no usable location, or no
  model is offered (see [The new session
  page](new-session.md#the-page-without-tabs)). The project's cards make
  no draft there and nothing blocks them.

The panes have no close buttons of their own: a tab closes by its close
button. Their titles and other controls stay.

## A preview's header

Every preview (a Library file or folder, an attachment, a file of the
session's device) starts with one row
([src/components/library/preview-parts.tsx](../../src/components/library/preview-parts.tsx)):

`[Back] icon  name · folder (· version) · size (i)      [state] [Rendered|Source] [Find] [Wrap] [actions]`

- **One height in every state**: loading, failed, gone, cleared, a
  folder's listing, a file. The content under it never moves when the
  file loads.
- **The name's line**: the name, then muted the folder, an attachment's
  version menu and the size, in the order they come (the folder once its
  item is read, the version with the attachment, the size last: from the
  folder's listing or the file), so what comes later stands after what is
  there and pushes nothing. When it doesn't fit, the folder gives way
  first (with its dot), then the version's text (its chevron stays), the
  size, and last the name, which keeps 4rem when it is longer than that;
  each has its whole text in a tooltip. Where the line is narrower than
  the name still (a phone's device file with Markdown's switch and five
  buttons), the name truncates to the line's width with an ellipsis,
  short or long, rather than being cut. The line is clipped: nothing of it
  is ever drawn under the switch or the buttons.
- **Notes about what is shown** ("Only the first 1 MB is shown"; "too long to render") are an info
  tip at the end of the name's line, not rows of their own. A tip holds
  nothing to press, since it goes when the pointer leaves its button: the
  header's Download gives the whole file. Its button's
  name is the note itself, for screen readers.
- **Rendered | Source** stands left of the actions, only for Markdown that
  renders. Its room is kept, unseen, from the start for a Markdown name,
  so the name's line doesn't give way when it comes; it goes when the
  file turns out too long to render, or doesn't load.
- **Wrap lines** stands between the switch and the actions: an icon button
  with a tooltip ("Wrap lines"), pressed (highlighted, `aria-pressed`)
  while long lines wrap. A text preview shows long lines unwrapped by
  default, scrolling sideways (the line numbers scroll with their lines),
  in a file's tab, a Library file's or an attachment's preview, and
  Markdown's Source; a diff's tab has it too (see
  [Changes](changes.md#a-diffs-tab)). Its room is kept, unseen, from the start for any file
  but an image or an archive by its name, so nothing moves when it comes;
  it goes for a file that turns out not to be text (only the name's line
  gets that room back). It is disabled, in its place, while Markdown shows
  rendered. The setting is the tab's: kept with it (across a reload and
  switching tabs), kept while the preview navigates inside the tab (a
  folder's file, Back, another version), and unwrapped in every new tab.
  Switching keeps the first line in view first in view.
- **Find** stands left of Wrap lines: an icon button (a magnifier) with
  the app's tooltip ("Find"), which opens the find box over the text (see
  [Search](code.md#search)). It has Wrap lines' room and states: its room
  kept, unseen, wherever Wrap lines' is, so nothing moves when it comes;
  gone where Wrap lines goes; disabled, in its place, while Markdown shows
  rendered. The find key (Ctrl+F, ⌘F on macOS) opens the box too while
  focus is anywhere in the tab's content (the header, the text, the box),
  and focuses its field again while it is open; where there is no text to
  search (rendered Markdown, an image, a file still loading) the browser's
  own find is left alone. The box floats in the body's top right corner,
  over the text, and takes no room: the header and the text don't move as
  it opens and closes. While it is open the text has room above its first
  line as high as the box, the scroll moved by as much in the same frame,
  so a match under the box can be scrolled clear of it; a text too short
  to scroll gets room under it too, as much as the scroll needs to take
  the room above up (none for a long one), so its first line stays where
  it was. Escape or its close button closes it and gives
  focus back to where it was in the preview (the tab's content when the
  header's Find opened it). Its open state and query are the preview's
  while it shows one file; they aren't kept.
- **The actions**: an attachment's Save to Library, which comes with the
  attachment, stands left of Download, which is there from the start; a
  Library item's Show in Library stands right of Download; a device
  file's actions are Save as attachment, Download and Show in Files, in
  that order after Find and Wrap lines, all three there from the start
  for every kind of file (Show in Files disabled for a file outside the
  working directory; Save and Download disabled, saying why in their
  tooltips, while the files are out of reach, the file isn't there or a
  save from the device runs; a running save's spinner takes Save's icon's
  place). On a phone (390 wide) a device file's header holds five buttons
  at its end (Find, Wrap lines, Save, Download, Show in Files; six with
  Markdown's switch): they keep their size, and the name's line gives way
  as always, the folder first, then the size, the name last.
- **What comes after the file has loaded moves nothing that was there**:
  the tip comes at the end of the name's line (after the version menu and
  the size, so they don't move), the switch in the room it had, left of
  the actions, which stand at the row's end. A file of the session's device says there too why it can't
  be read again now (see [Files](files.md)).
- A folder's listing keeps its own line of counts under the row; an
  image keeps its own row with Fit and Actual size.

Pressing a reference while the panel is hidden shows the panel with that
tab selected. A new preview tab goes at the end
of the row.

## The sidebar

On a wide screen, the sidebar beside the rail (a phone's is a sheet, and
nothing changes there) depends on three things: the user's own setting
(shown or collapsed, what the sidebar's button and ⌘B change, kept as
always), whether this session's panel is shown, and a flag of the
session: "don't collapse for the panel".

- **The rule**: on a session's page the sidebar is collapsed when the
  user's setting says so, or when the session's panel is shown and the
  session's flag isn't set; otherwise it is shown. Showing the panel
  collapses a shown sidebar, and hiding it shows the sidebar again; a
  sidebar the user collapsed stays collapsed whatever the panel does.
- **The flag**: beside a session's shown panel, the sidebar's button, ⌘B
  and keeping the floating sidebar open decide whether this session's
  panel collapses the sidebar. Opening the sidebar sets the session's
  flag: from then on the session's panel leaves the sidebar alone.
  Collapsing it there clears the flag: the panel collapses the sidebar
  again, and hiding the panel brings it back. Either way the user's own
  setting is "shown" (opening it there after the user had collapsed it
  makes it so). While the panel is hidden, and on every other page, the
  button and ⌘B change the user's own setting.
- **Per session**: going to another session, by the sidebar, the floating
  list, a link, back or forward, applies that session's panel and flag at
  once, without the sidebar's animation; pages that aren't a session's
  follow the user's setting alone. The full view collapses the sidebar as
  the shown panel does, with the same flag, whichever tab is selected.
- **No flash**: a session's page whose panel is shown has the sidebar
  collapsed from the first frame (what this browser keeps is read before
  the page renders), and switching sessions shows no sidebar in between.
  Showing or hiding the panel moves the sidebar at once as well, without
  its animation: the panel takes its room in one frame, and a sidebar that
  slid away meanwhile would squeeze the conversation first and widen it
  after, wrapping its text twice. The user's own toggling keeps the
  animation.
- The floating sidebar shows over the page while the sidebar is collapsed,
  whatever collapsed it.
- **Where**: the flag is kept with the session's panel
  (`keepSidebar` in `lib/tab-panel.ts`, the same 200 sessions); a session
  whose panel has no tabs and no flag is still not kept. The panel tells
  the shell its state through `components/library/panel-sidebar.ts`; the
  shell (`routes/app-shell.tsx`) controls the sidebar, and the automatic
  collapse never writes the user's setting (its cookie keeps what the user
  chose, and the shell reads it when the page loads, so a reload finds the
  sidebar as the user left it).

## An agent

An agent has no page and no panel: its session shows in a dialog over its
main session's page (see [An agent's dialog](agent-dialog.md)), where
references and paths don't open.

## State per session

Each session has its own panel: whether it is shown, whether it is in the
full view (with the conversation as the selected tab there, and the tab
selected before it, see [The full view](full-view.md#what-is-stored)),
whether its floating composer is put away, its tabs (with what each shows, a
folder's directory or a file opened from a list included), their order, and
which tab is selected.
Leaving a session and coming back, or reloading the page, finds it as it
was. This browser keeps it (`localStorage`, under `circus.tabPanel`) for the
200 sessions opened most recently; past that, the session opened least
recently is dropped. A panel with nothing in it is not kept. A draft's panel is kept by its
session id, read as the full view's, and forgotten when the draft is
deleted (see [The new session page](new-session.md#what-is-stored)). A kept preview
whose item is gone shows the failure that the preview shows for it. A Files
tab keeps which directories are expanded (the 200 expanded last), the row
that has its focus, its scroll and its search (whether it is on, the
query of at most 1024 characters, the mode and the three options; not
the results, see [Search](files.md#search)); a file's tab keeps its path
(relative, or absolute for a file outside the working directory) and the
size the tree listed (shown until the file is read), but not a line asked
for (see [Opening at a line](files.md#opening-at-a-line)). A project page's
tab keeps where it is: what its page's address has after the page's own
(`/D12?view=history`, `?state=closed`, `/MEMORY.md?at=…`, at most 2048
characters), the issue list's filters to go back to, and until it has
taken focus the decision a narrow Ledger shows again; and how it was left
(`view`): its parts' scrolls (by `data-place-scroll`, kept a moment after
the last scroll and as they were when the tab goes, scrolled back once the
content is tall enough unless the user scrolls or presses a key first) and
the Ledger tree's filter (at most 1024 characters). A panel has at most
one tab of each kind that has one (attachments, Files, the project's
pages, Changes): reading a kept panel keeps the first of each, and the new session
page's tabs joining its draft's keep the draft's. A Changes tab keeps its
layout (list or tree), what is collapsed, the row with focus and its
scroll; a diff's tab its file (by its path in the repository), its side,
the layout the user chose and whether it wraps long lines.

The mock (a scenario of the states panel, or `?mock=reset`) clears the kept
panels when it rebuilds its data, and the tests clear them after each test.

## Focus

- What a newly selected tab shows takes focus: a tab opened from a
  reference, "+", a card, a tab pressed with the
  pointer, the panel shown by its toggle or the shortcut, a file opened in a
  tab or Back. The control that led there is often gone, and focus would
  otherwise fall out of the page. Inside the content, the element marked
  `data-tab-autofocus` takes it when there is one (a terminal).
- On a phone, and in a window under 768px, the panel is a sheet whose
  content mounts after the panel's own effects run: focus goes into what
  the selected tab shows (a terminal included) when the sheet opens, so
  typing after the shortcut goes there and never into the page under the
  sheet.
- The arrow keys in the tab row keep focus on the tab they select. Closing a
  tab gives focus to the tab that is selected next.
- Hiding the panel while focus is in it (its button, the shortcut, closing
  the last tab) gives focus back to the title row's toggle, and never to the
  document. The shortcut from outside the panel
  leaves focus where it is.
- Focus goes to the same places after the mouse as after the keyboard;
  whether it shows a ring follows [Focus rings](focus.md).

## Adding a kind of tab

Every kind is an entry of `TAB_KINDS` in `tab-kinds.ts`, which gives its
icon, its title, its content component (in `tab-contents.tsx`), whether its
content stays mounted (`keepMounted`), optionally `fixedWidth`, optionally `confirmClose`, which
can keep the tab open until the user confirms (a terminal with a program
running asks), optionally `confirmCloseMany`, which asks once for several
of its tabs closed together from a tab's menu (and says which closed and
whether the user went on), optionally `closed`, told once the tab
closed (a new tab gives up the terminal it waits for), and optionally
`refresh`, which puts "Refresh" first in its tab's menu: a shown tab's
content is told by `refreshes` of its props and reads again itself; a tab
not shown is given back by `refresh` without what it holds back (a
Files or file tab's reads that timed out), so its next showing reads
everything.

- **A tab this browser keeps** gets a member in `StoredTab`
  (`lib/tab-panel.ts`), with a way to open it there and a reader in
  `parseTab`, so that stored data that doesn't read is left out. A content
  that changes what its tab keeps as it goes (a Files tab's tree) does so
  through `setTree` of its props, which leaves focus alone; the other
  changes (`navigate`, choosing a card, opening a file) move focus into
  what the newly selected tab shows.
- **A tab that comes from elsewhere** (a terminal: the server lists a
  session's terminals) gets a member in `SuppliedTab`, and
  `useSuppliedTabs` returns the session's list and how one is closed at its
  source. Only the order of the row and the selected tab are this browser's:
  `rowOf` merges the kept and the supplied tabs into one row by the kept
  order, a supplied tab that shows up goes at the end, and each change first
  writes the row as it shows into the order, so a tab opened later comes
  after it. The source also says whether it has listed its tabs yet
  (`loading`) and which ids of the order are its own (`owns`). While it
  loads, each id of its own that it doesn't supply yet holds its place as a
  quiet placeholder (a muted icon and "Loading", and an empty content of the
  same size), selected if it was, so a reload neither selects another tab
  and jumps back nor shows the panel a beat late. Once it has listed, such
  an id is gone for good: it leaves the order, and this browser's storage,
  as a closed tab does. Showing the panel before the list has come, with no
  tab to show, shows it empty, and a new tab opens once the list has come
  with none.
  A kept tab can give its place to a supplied one (`replacement`: a new tab
  to the terminal it created): the supplied tab takes its place in the row
  and its selection, and focus when the kept tab had it.
- **A content that must not be torn down** (`keepMounted`) is rendered once,
  into a node of its own, and that node moves into the selected tab's panel
  while the tab is selected and into a hidden holder otherwise. It stays
  mounted while another tab is selected, while the panel is hidden, and
  across the phone's sheet. Moving a node drops the focus inside it; when
  the node comes straight back (React's StrictMode runs the effect twice in
  development) while focus is nowhere, what had focus gets it again.
  Contents of other kinds unmount when their tab isn't selected. Every
  content is told whether it is shown (`visible`: its tab selected and the
  panel, or the phone's sheet, shown). A terminal is subscribed to its
  output only while it is visible and the page is too (see [Watched, kept
  and dormant](terminal.md#watched-kept-and-dormant)).

- **A content that scrolls** marks each box that scrolls with
  `data-tab-scroll`, so its end can be scrolled clear of the full view's
  floating composer, and what it pins to its own bottom takes
  `--floating-lift` into its offset (see [The full
  view](full-view.md#focus-and-keys)).

TypeScript asks for the `TAB_KINDS` entry once the type has the member.
`tab-panel-kinds.test.tsx` checks the supplied, kept-mounted and
confirm-before-closing paths with a made-up kind.

## Checking it

- The tests: `src/components/library/tab-panel.test.tsx` (the panel, the
  preview's header row in each state, and finding text in a Library file,
  an attachment and Markdown's source: the key and the button, around the
  ends, the count, none found, Escape, Find disabled while Markdown shows
  rendered), `text-find.test.ts` (the search and its marks),
  the full view's buttons, pinned tab and keys (see [The full
  view](full-view.md#checking-it)),
  `tab-panel-menu.test.tsx` (a tab's menu: its items, disabled ones, the
  keyboard, Refresh on a Files and a file's tab only, shown or not, what
  timed out included, and focus after it, each way to close with kept and supplied tabs, asked once,
  confirmed and canceled),
  `tab-panel-kinds.test.tsx` (the room for new kinds),
  `src/components/project-pages/project-tabs.test.tsx` (the project's
  pages: the cards by the setting, the issues' count, one tab per kind,
  their navigation inside the tab leaving the address, a link to another
  page opening its tab, links that leave the panel, the scroll and the
  Ledger's filter kept away and back, a kept decision focused once),
  `src/lib/tab-panel.test.ts` (the state and its storage), for
  terminals `src/components/terminal/terminal-tabs.test.tsx`, and for
  files `src/components/files/files-tab.test.tsx` (a file's text found in,
  and Show in Files).
- The states panel's entry `tabs.panel`: a new tab, one preview,
  several tabs, many tabs (scrolling), a tab's menu open, the sidebar
  collapsed by the panel and kept open for the session, the full view
  (`fullView`; the full view has the entry `tabs.fullView`), attachments,
  and a phone (open it 390px wide); terminals have the entry
  `tabs.terminal` (closing several while a program runs: `busySeveral`),
  the new session page's tabs `tabs.newSession` (see [The new session
  page](new-session.md#checking-it)), the project's pages
  `tabs.projectPages` (six cards, four with the setting off: `off`, the
  issues' count: `issueCount`, each page on its list and a detail in a
  session's panel and on the new session page, and the new session page's
  draft with them, see [The new session page](new-session.md#checking-it)), files `tabs.files` (a Files tab's menu with Refresh: `menu`; a file's
  text with the find box open and its matches marked: `find`; Show in
  Files: `showInFiles`), the Changes tab `tabs.changes` and a diff's tab
  `tabs.diff` (see [Changes](changes.md#checking-it)), and `library.preview` a Library file with the
  find box open (`find`).
- Nothing jumps: at 1280 and 390 wide, measure with `boundingBox()` the
  title row's buttons before and after showing the panel (they may move
  left by the panel's width, never up or down), and the tab row's buttons
  and height while switching tabs and while a preview loads (with the slow
  network switch). The panel's hide button stands where the title row's
  toggle was. A preview's header row: its height, each of its buttons
  (Find, Wrap lines, the actions, Show in Files) and the top of its
  content before and after the file loads (with the slow network switch),
  and before and after the find box opens and closes, with the first line
  of the text. The new tab's cards and the line under them with each reason
  and with none, and before and after the issues' count comes. The tab row's tabs before and after a tab's menu opens
(a Files tab's too, with Refresh in it).
