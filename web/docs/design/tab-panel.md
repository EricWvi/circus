# The tab panel

English | [中文](tab-panel.zh.md)

Part of [Design rules](../design.md).

A session's page has a panel of tabs on its right, beside the conversation.
A tab shows a file from the Library or an attachment that the user opened
from a message or the composer, the session's attachments, a terminal (see
[Terminals](terminal.md)), the session's files on its device or one of
them (see [Files](files.md)), or a new tab that offers what to open. The panel is in
[src/components/library/tab-panel.tsx](../../src/components/library/tab-panel.tsx),
its state in [src/lib/tab-panel.ts](../../src/lib/tab-panel.ts), and the
kinds of tab in
[src/components/library/tab-kinds.ts](../../src/components/library/tab-kinds.ts).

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
  open. Holding it down acts once.
- **One button at a time**: while the panel is shown beside the
  conversation, the title row has no toggle, because the panel's hide
  button stands at the same place on the screen (the right end of the
  page). So the pointer doesn't have to move to hide the panel again, and
  two buttons that do the same thing never stand side by side.
- **Hidden is not closed**: hiding the panel keeps its tabs. Showing it
  while it has no tabs shows a new tab. Closing the last tab hides it.
- **Escape doesn't close it**: what a tab shows may need the key (a
  terminal does). The panel closes only by its button and the shortcut.
- **Maximized**, the panel takes the whole of the session's page and the
  conversation isn't shown (it stays mounted underneath, out of reach).
  "Restore" brings the conversation back.
- **On a phone** the panel is a full-screen sheet with the same tab row,
  without Maximize. The title row's toggle stays under the sheet, at the
  place of the sheet's hide button.

## The tab row

The row at the top of the panel is as high as the session's title row
(48px), so the two line up, and its buttons are centered the same way.
From the left: the tabs, then "+" (a new tab), and at the far right
Maximize (or Restore) and the hide button. When the tabs don't fit, they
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
nothing.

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
  tab. The header's attachments button opens it, or selects it as it is;
  the new tab's card does the same. A file opened from the list shows in
  that tab, with Back to the list.
- **Terminal**: a shell on the session's device, one of the server's
  terminals of the session (see [Terminals](terminal.md)). Its tab comes
  from the server's list, and its content stays mounted. Closing it while a
  program runs asks first.
- **Files**: the session's working directory on its device, as a tree
  (see [Files](files.md)). There is at most one such tab, titled "Files".
- **File**: a file of the working directory, opened from the Files tab,
  titled by its name. Pressing the same file again selects its tab. It is
  a preview with the header below, read only: no Download and no Library
  action, and a Refresh button.
- **New tab**: opened by "+", titled "New tab". It shows a group titled
  "Open" with cards: "Terminal", "Files" and "Attachments". There is no
  search box. Choosing a card turns that same tab into what it opens; where
  the attachments or the files already have a tab, that tab is selected and
  the new tab goes. The terminal's card first shows the terminal starting
  in the tab, titled "Terminal", and the tab gives its place to the
  terminal once it is there. When a card can't be used, it is disabled and
  one line under the cards says why; the group (its heading and
  cards) is centered in the tab sideways and stands a little above the
  middle (two parts of the free height over it, three under: dead center
  looks low), and the line hangs under it
  without taking room, so it moves nothing.
  The Terminal and Files cards are disabled while the session is archived,
  its folder isn't ready or its device is offline, and the Terminal card
  also when the session has 8 terminals or the terminal service can't be
  reached. These reasons come from one list in that order, so when both
  cards are disabled it is for the same reason, and the line says it once
  for both ("This session is archived, so it can't open a terminal or its
  files."). An agent's page has no new tab, so no Files card either.

The panes have no close buttons of their own: a tab closes by its close
button. Their titles and other controls stay.

## A preview's header

Every preview (a Library file or folder, an attachment, a file of the
working directory) starts with one row
([src/components/library/preview-parts.tsx](../../src/components/library/preview-parts.tsx)):

`[Back] icon  name · folder (· version) · size (i)      [state] [Rendered|Source] [actions]`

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
  each has its whole text in a tooltip. The line is clipped: nothing of it
  is ever drawn under the switch or the buttons.
- **Notes about what is shown** ("Only the first 1 MB is shown", with its
  Download link where the file has one; "too long to render") are an info
  tip at the end of the name's line, not rows of their own. Its button's
  name is the note itself, for screen readers.
- **Rendered | Source** stands left of the actions, only for Markdown that
  renders. Its room is kept, unseen, from the start for a Markdown name,
  so the name's line doesn't give way when it comes; it goes when the
  file turns out too long to render, or doesn't load.
- **The actions**: an attachment's Save to Library, which comes with the
  attachment, stands left of Download, which is there from the start; a
  Library item's Show in Library stands right of Download.
- **What comes after the file has loaded moves nothing that was there**:
  the tip comes at the end of the name's line (after the version menu and
  the size, so they don't move), the switch in the room it had, left of
  the actions, which stand at the row's end. A file of the working directory says there too why it can't
  be read again now (see [Files](files.md)).
- A folder's listing keeps its own line of counts under the row; an
  image keeps its own row with Fit and Actual size.

Pressing a reference or the attachments button while the panel is hidden
shows the panel with that tab selected. A new preview tab goes at the end
of the row.

## An agent's page

An agent's page uses the same panel, with preview tabs only: there is no
"+", no new tab, no attachments tab and no shortcut. With no tabs the
panel is hidden and the title row has no toggle. The tab row still has
Maximize and the hide button. Hiding keeps the tabs, and the title row's
toggle shows while the page has tabs. Closing the last tab hides the panel.

## State per session

Each session has its own panel: whether it is shown, whether it is
maximized, its tabs (with what each shows, a folder's directory or a file
opened from a list included), their order, and which tab is selected.
Leaving a session and coming back, or reloading the page, finds it as it
was. This browser keeps it (`localStorage`, under `circus.tabPanel`) for the
200 sessions opened most recently; past that, the session opened least
recently is dropped. A panel with nothing in it is not kept. A kept preview
whose item is gone shows the failure that the preview shows for it. A Files
tab keeps which directories are expanded (the 200 expanded last), the row
that has its focus and its scroll; a file's tab keeps its path and the
size the tree listed (shown until the file is read).

The mock (a scenario of the states panel, or `?mock=reset`) clears the kept
panels when it rebuilds its data, and the tests clear them after each test.

## Focus

- What a newly selected tab shows takes focus: a tab opened from a
  reference, the attachments button, "+", a card, a tab pressed with the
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
  document. On an agent's page without tabs, where there is no toggle,
  focus goes to the page's content. The shortcut from outside the panel
  leaves focus where it is.
- Focus goes to the same places after the mouse as after the keyboard;
  whether it shows a ring follows [Focus rings](focus.md).

## Adding a kind of tab

Every kind is an entry of `TAB_KINDS` in `tab-kinds.ts`, which gives its
icon, its title, its content component (in `tab-contents.tsx`), whether its
content stays mounted (`keepMounted`), optionally `fixedWidth`, optionally `confirmClose`, which
can keep the tab open until the user confirms (a terminal with a program
running asks), and optionally `closed`, told once the tab closed (a new tab
gives up the terminal it waits for).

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

TypeScript asks for the `TAB_KINDS` entry once the type has the member.
`tab-panel-kinds.test.tsx` checks the supplied, kept-mounted and
confirm-before-closing paths with a made-up kind.

## Checking it

- The tests: `src/components/library/tab-panel.test.tsx` (the panel and
  the preview's header row in each state),
  `tab-panel-kinds.test.tsx` (the room for new kinds),
  `src/lib/tab-panel.test.ts` (the state and its storage), for
  terminals `src/components/terminal/terminal-tabs.test.tsx`, and for
  files `src/components/files/files-tab.test.tsx`.
- The states panel's entry `tabs.panel`: a new tab, one preview,
  several tabs, many tabs (scrolling), maximized, attachments, and a phone
  (open it 390px wide); terminals have the entry `tabs.terminal`, files
  `tabs.files`.
- Nothing jumps: at 1280 and 390 wide, measure with `boundingBox()` the
  title row's buttons before and after showing the panel (they may move
  left by the panel's width, never up or down), and the tab row's buttons
  and height while switching tabs and while a preview loads (with the slow
  network switch). The panel's hide button stands where the title row's
  toggle was. A preview's header row: its height, its actions and the top
  of its content before and after the file loads (with the slow network
  switch). The new tab's cards and the line under them with each reason
  and with none.
