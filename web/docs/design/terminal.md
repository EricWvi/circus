# Terminals

English | [中文](terminal.zh.md)

Part of [Design rules](../design.md).

A main session's page can open terminals: interactive shells on the
session's device, started in the session's directory (or in a folder of
it, from the Files tree). They are tabs of the
session's [tab panel](tab-panel.md) and should feel like an editor's
integrated terminal. A terminal belongs to its session, not to the page: it
keeps running while no page shows it, and ends when it is closed, its shell
exits, its session is archived or deleted, or the device's daemon exits. An
agent has none: its dialog has no tab panel.

The project's new session page opens terminals too, in its draft session
(see [The new session page](new-session.md)): they are the draft's, and
all of this page holds for them. When the first message makes the draft
the session, in place, they stay: their tabs are the same nodes, they
aren't subscribed again and replay nothing. Moving the draft to another
location (after the location's confirmation) ends them first
(`TerminalClosed.REASON_SESSION_MOVED`), or, when every tab would close,
the draft is deleted instead: their tabs go, as any ended terminal's, with
no tab left saying so. On that page the Terminal card is
also disabled while the project has no usable location or no model is
offered.

The interface is `proto/circus/v1/terminal.proto`: `TerminalService`
creates and closes terminals, and one WebSocket per page (the terminal
channel, `/v1/web/terminal`) carries the list of terminals and their bytes.
In the Web UI:

- [src/api/terminals.ts](../../src/api/terminals.ts): the client interface;
  [src/api/connect/terminals.ts](../../src/api/connect/terminals.ts)
  implements it over Connect and a WebSocket, and
  [src/api/mock/terminals.ts](../../src/api/mock/terminals.ts) in the mock
  (see [Terminals in the mock](../mock/terminals.md)).
- [src/state/terminals.ts](../../src/state/terminals.ts): the manager that
  owns the channel, the list, the subscriptions, the positions in the output
  and the xterm instances.
  [src/lib/terminal-keep.ts](../../src/lib/terminal-keep.ts) decides which
  terminals keep their instance.
- [src/lib/terminal-xterm.ts](../../src/lib/terminal-xterm.ts): a
  terminal's xterm instance, as thin as can be;
  [src/lib/terminal-keys.ts](../../src/lib/terminal-keys.ts): the keys and
  how pasted text goes out.
- [src/components/terminal/](../../src/components/terminal/): the tab, the
  new tab's card, starting one for a tab (`start-terminal.ts`), the
  session page's part, and the confirmation.

## The tab

- **Which tabs**: a session's terminal tabs are the server's terminals of
  that session, in the order they were created among themselves. The
  browser keeps only where they stand among the other tabs and which tab is
  selected, so they follow the user to another browser. When a terminal
  ends (its shell exited, its session was archived, the daemon restarted),
  its tab goes; if it was the last tab, the panel hides, as closing any last
  tab does. When a device's daemon restarts and ends terminals with it, the
  user also gets a notification ("The daemon on devbox restarted, so 2
  terminals ended").
- **Title and icon**: the title the shell or a program set (with OSC 0 or
  2, the escape sequences that set a window's title), or the shell's name (`zsh`) while there is none. The icon is a terminal.
  A terminal's tab is one width, 10rem, its title truncated (the whole
  title is in its tooltip): many shells set the title with every command,
  and a tab sized to it would move "+" and the tabs after it under the
  pointer. Its starting tab and its placeholder on a reload have the same
  width.
- **Opening one**: the new tab's "Terminal" card creates a terminal with the
  size the tab's area gives, and the tab becomes it, with focus in it. While
  the device starts the shell, the tab, titled "Terminal", shows a quiet
  "Starting" the size of the terminal. If the shell didn't start, the tab
  says why (the device's own words when it couldn't start the shell) with
  "Try again". The request carries a client request id that the tab keeps,
  so a reload while it starts finds the terminal the first request made.
  Terminals that show up in the session meanwhile wait until the request
  is answered, so the new terminal takes the new tab's place rather than
  showing up at the end of the row first. Closing the tab while its terminal
  starts closes that terminal once it is there.
- **When a terminal can't be opened**, the card is disabled and one line
  under the cards says why: the session is archived; its folder isn't ready
  yet; its device is offline; it already has 8 terminals; or the page can't
  reach the terminal service (its channel's first attempt failed and it
  hasn't connected since: a proxy may block WebSockets). The line's room is
  always there, two lines high, so nothing moves when it says something.
  The first three disable the Files card too, and the line then says it
  once for both cards (see [Kinds of tab](tab-panel.md#kinds-of-tab)).
- **Closing** the tab ends the terminal (`CloseTerminal`). When a program is
  still running in it (anything but the shell waiting at its prompt), a
  dialog asks first ("A program is still running in this terminal. Close it
  anyway?"); "Close" ends it anyway. Closing a terminal's placeholder tab
  (on a reload, before the list has come) closes that terminal once the
  list has it, the same way, rather than letting it come back.

### Opening one from the Files tree

A directory's menu in the Files tab (the top row's working directory
too) has "Open in terminal" (see [A row's menu](files.md#a-rows-menu)).
It opens a new tab at the end of the row that starts a terminal exactly
as the card does, through the same code (`useStartTerminal`): the size
the tab's area gives, a new client request id the tab keeps, "Starting",
then the terminal with focus in it, a failed start with "Try again". The
request carries the directory (`CreateTerminalRequest.directory`): the
row's path in the tree, relative to the session's directory, symbolic
links followed by the device; none for the working directory itself. The
tab keeps the directory with its request, so "Try again" and a reload ask
for the same one (a repeated request id returns the first terminal,
whatever directory it names). A directory the shell can't enter (gone
meanwhile, not allowed) fails to start, with the device's words. The item
is disabled for the card's reasons, from the same list, its reason under
it.

## The terminal

- **xterm.js** with the fit, WebGL, web-links, search and Unicode 11
  add-ons; where no WebGL context can be had, or after one is lost, xterm's
  DOM renderer draws it. All of it loads the first time a terminal is shown,
  in a chunk of its own, so none of it is in the main bundle. If that chunk
  doesn't load (a page older than the server's release), the tab says so
  with "Try again".
- **Scrollback**: 5000 lines.
- **Size**: the terminal fits its area and fits again whenever the area's
  size changes (the panel resized, the full view entered or left, the window, the tab
  selected), on every frame of a drag. It is neither fitted nor measured
  while its element isn't laid out (the panel's hidden holder is
  `display: none`, where it would measure no cells), so no size comes from
  there. Its size goes to the server only while it is watched (its tab
  selected in the shown panel on a visible page; see [Watched, kept and
  dormant](#watched-kept-and-dormant)), when the fitted size differs from
  the terminal's, and once it has stayed the same for 100 ms. So a drag of
  the panel's edge is one resize, and the program gets one SIGWINCH (the
  signal that tells it its window's size changed). It never answers another page's resize, so two
  pages that show one terminal don't take turns; the last one to change
  wins, as the server says.
- **Links**: a URL in the output opens in a new browser tab on Ctrl+click
  (⌘+click on macOS), without access to this page (`noopener`). Pointing at
  one shows that hint by the pointer. A file's path in the output (as
  [Files](files.md#paths-in-text) counts one in output: a run with a `/`,
  `src/a.ts:12`, `/etc/hosts`; a bare `main.go` isn't, nor a prompt's
  `user@host:…`) opens in a file's tab on the same click, at its line: an
  xterm link provider beside the web links (`lib/terminal-paths.ts`), its
  underline, hand and hint ("Ctrl+click to open the file") only while the
  key is held over it, following the key as it goes down and up (and the
  window losing focus) without the pointer moving. A line the terminal
  wrapped over rows is read as one (each row after the first
  `isWrapped`, as xterm's web-links add-on does), so a long path broken
  over rows opens whole, underlined on each of its rows. A relative path
  is relative to the session's working directory: the shell's own
  directory isn't known to the page, so after a `cd` it may name another
  file (or none: the tab says so). A plain click selects text as usual.
- **Screen readers**: xterm's screen reader mode stays off (it costs
  speed). The terminal's area is a group named "Terminal" and its title.
- **Phone**: the panel is the full-screen sheet; the terminal works with the
  system keyboard once it is tapped. There is no extra key bar.

## Font and colors

- **Font**: the user's terminal font and size from the settings (see
  [Settings](settings.md)). Unset, the terminal uses the code font's family
  and size (`settings/code-font.ts`). Like the code font, the size is in
  pixels at the Medium interface size and scales with the interface size.
  Changing either setting restyles open terminals and fits them again.
- **Colors** follow the theme, light and dark: the background, foreground
  and cursor are the app's own background and foreground, the selection its
  ring color, translucent; the 16 ANSI colors are VS Code's default light
  and dark terminal palettes (`lib/terminal-theme.ts`). A theme change
  restyles open terminals.

## Keys

Every key goes to the program, Escape and Tab included, except these:

| | Windows and Linux | macOS |
| --- | --- | --- |
| Copy | Ctrl+C with a selection (it copies, clears the selection and sends nothing); Ctrl+Shift+C | ⌘C |
| Interrupt | Ctrl+C without a selection | Ctrl+C, always |
| Paste | Ctrl+V, Ctrl+Shift+V | ⌘V |
| Find | Ctrl+F | ⌘F |
| Show or hide the panel | Ctrl+` | Ctrl+` |
| Leave the terminal for its tab | Ctrl+Shift+` | Ctrl+Shift+` |

- **Paste** is the browser's own: it uses bracketed paste when the program
  asked for it, and a long paste goes as several input messages of at most
  64 KiB, in order. Input the program doesn't read piles up on the device;
  past 1 MiB waiting, the server drops what comes after, so a huge paste
  into a program that isn't reading is cut short.
- **Find** opens a search box floating in the terminal's top right corner,
  over the text, so it takes no room. Enter (or its down arrow button) finds
  the next match, Shift+Enter (or its up arrow button) the previous one, and
  the matches are marked; the box turns red when there is none. Escape (or
  its close button) closes it and gives focus back to the terminal. The
  box is the one a text preview has (`FindBox` of
  `src/components/find-box.tsx`, see [Search](code.md#search)), with the
  same look; the terminal's has no count.
- **Leaving the terminal**: since Tab and Escape belong to the program, a
  keyboard user leaves a terminal with the panel's shortcut, Ctrl+` (the
  panel hides and focus goes back to the title row's toggle), or with
  Ctrl+Shift+`, which moves focus to the terminal's tab in the tab row and
  leaves the panel as it is. Both stand for Tab, so pressed in a terminal
  they start keyboard navigation and the control that takes focus (the
  toggle, the tab) shows its focus ring (see [Focus rings](focus.md)).
  From the tab, Tab and the arrow keys go on as in the tab row. In the full
  view, where Ctrl+` does nothing, Ctrl+Shift+` is the way out, or a click
  on the floating composer (see [The full view](full-view.md#focus-and-keys)).
- **Leaving the page**: the browser doesn't let a page take Ctrl+W, Ctrl+T
  or Ctrl+N, and Ctrl+W is a common key in a shell. So while a terminal has
  focus, leaving the page asks first (`beforeunload`); at any other time it
  doesn't.

## Focus

The terminal takes focus when its tab is selected, as what any newly
selected tab shows does (see [Focus](tab-panel.md#focus)), and when a new
tab becomes it. A terminal with focus has no ring, around itself or on its
tab: its cursor says so (a filled block with focus, an outline without),
and a ring on the tab would make a terminal's tab look unlike every other
kind's. When
the terminal that has focus ends, focus goes to the tab selected next, or
to the title row's toggle when the panel hid.

## Unreachable

While the session's device has no live daemon link (`Terminal.reachable`
is false), or while the page's channel is down and reconnecting, the
terminal keeps what it shows and takes no input. The device's loss shows at
once; the channel's only once it has lasted two seconds (`LOST_NOTICE_MS`,
as the session page's connection notice), so the server's routine hourly
close and a brief drop show nothing. Then the terminal is dimmed and one
line floats at its bottom: "The device is offline. The terminal continues
when it reconnects.", or while the page reconnects to the server, "Lost the
connection to the server. The terminal continues when it reconnects." It
floats over the terminal, so nothing moves as it comes and goes. In the
full view it stands above the floating composer's line, and at the bottom
again once the composer is put away (see [The full
view](full-view.md#focus-and-keys)).

## Watched, kept and dormant

The channel opens the first time a main session's page shows while the
user is signed in, and stays open for the page. It reconnects on the
session page's schedule (1, 2, 4 and 8 seconds, then every 10 seconds, and
at once when the page becomes visible or the network comes back). After a
reconnect the new list of terminals is the truth, and the watched terminal
subscribes again from its position.

- The server closes the channel when the browser session ends (a sign-out
  elsewhere, an expiry) and about once an hour as a matter of course; the
  page reconnects as after any drop. When a reconnect is refused, the page
  asks whether the user is still signed in: if not, it stops trying, and
  the app's own signed-out handling takes over (the sign-in page).
- A user may have 16 channels open; a seventeenth page makes the server
  close the oldest. A channel that drops within 30 seconds of opening goes
  on with the backoff instead of starting it over, so pages that take each
  other's place don't reconnect in a tight loop.
- On a reload, before the list has come, a terminal tab the browser kept
  holds its place and its selection with a quiet placeholder, and the panel
  shows at once; a terminal the list doesn't have any more leaves the row
  and the browser's storage (see [Tabs that come from
  elsewhere](tab-panel.md#adding-a-kind-of-tab)).

Each terminal is in one of three states in the page
([src/lib/terminal-keep.ts](../../src/lib/terminal-keep.ts)):

- **Watched**: its session is on screen, the panel is shown (or the phone's
  sheet is open), its tab is the selected one, and the page is visible.
  Only a watched terminal is subscribed to its output; normally that is one
  terminal, or none. Only a watched terminal takes input and sends its
  size.
- **Kept**: not subscribed, but its xterm instance and its position (the
  offset after the last byte it received) are kept. When it becomes watched
  it shows what it had at once and subscribes from its position
  (`resume_offset`): the output since then arrives and continues, or, when
  the device no longer holds that offset, a replay of what it holds
  (`reset`).
- **Dormant**: no instance. Becoming watched subscribes from nothing, so
  the device replays the last output it keeps (up to 1 MiB) and then it
  continues.

A terminal stops being watched when another tab is selected, the panel is
hidden, another session is on screen or the page is hidden
(`visibilitychange`), and it is unsubscribed at once; output it received
before is still written. A terminal is watched again when the page shows
again. So terminals that print while nobody looks at them send the page
nothing: checked against the server, three unselected terminals printing
without pause sent 4.3 MB a second while they were subscribed.

Which terminals are kept: every terminal of the session on screen, always;
other sessions' terminals by how recently their session was on screen,
while the page keeps at most 16 instances; past that, the terminals of the
session shown least recently go dormant, a whole session at a time. A
terminal never watched in this page has no instance until it is (it is
dormant, not kept), so opening a session with eight terminals makes one
xterm, not eight. The server allows a page 16 subscriptions and closes its
channel on a seventeenth; the page unsubscribes before it subscribes, and
holds one subscription as a rule. State messages (a title, a terminal
closed, reachability) come for every terminal, watched or not, and keep the
tabs right. A kept or dormant terminal's new output puts no mark on its tab
or in the sidebar.

The manager writes the watched terminal's output with xterm's write callback and acknowledges
what xterm consumed at least every 64 KiB and within 100 ms; the server
sends at most 256 KiB past the last acknowledgement. Output that starts the
terminal over (`reset`) resets the instance first. Output that doesn't
start at the offset expected next makes the manager subscribe again
without an offset, so the device replays what it keeps. Input goes out at once,
one message per xterm data event.

## Checking it

- **Tests**: `src/lib/terminal-keep.test.ts` (which terminals are kept),
  `src/state/terminals.test.ts` (the manager with a fake channel: only the
  watched terminal subscribed, a kept one resuming from its position, the
  panel and the page hidden, resuming after a reconnect and after offline
  and online, `reset`, acknowledgements, output before the instance, dormant
  past the budget, a closed terminal and the focus it had, unreachable, the
  channel's notice and a channel that never connects, the settled size, the
  style, an instance whose code didn't load, a closed placeholder's
  terminal, and `beforeunload`), `src/lib/terminal-keys.test.ts` (the keys on each
  platform and long pastes), `src/components/terminal/terminal-tabs.test.tsx`
  (the card and why it is disabled, starting, a failed start, closing and the
  busy confirmation, the tab's fixed width, the unreachable line, leaving
  for the tab, focus when the terminal ends, a terminal whose code didn't
  load, nothing received for unselected terminals, and a channel that never
  connects), `src/components/files/file-take.test.tsx` (Open in terminal
  from the Files tree: the directory asked for, the working directory's
  none, a failed start tried again in the same directory, disabled with
  the card's reason), `src/api/mock/terminals.test.ts` (the directory too) and
  `src/api/connect/terminals.test.ts`. xterm itself needs a real browser:
  what touches it is kept thin and checked by hand and in the states panel.
- **The states panel**: the entry `tabs.terminal`, with the new tab and the
  card enabled, each reason the card is disabled, starting, one terminal
  with output, several terminals, a long title, unreachable (the device
  offline, and the page reconnecting), a failed start, the busy confirmation,
  search open, a file's path in the output opened by ⌘/Ctrl+click
  (`pathClick`), and a phone (open it 390px wide); `tabs.files` has a
  terminal opened in a folder (`openInTerminal`); `tabs.newSession` a
  terminal of the new session page's draft, the location's confirmation
  naming one that runs a program (`switchBusy`) and the first message
  sent with one open (`sentFromPage`, `sentFromFloating`). The settings rows are in
  `shell.settings`.
- **By hand** with the mock's fake shell ([Terminals in the
  mock](../mock/terminals.md)): typing echoes; `seq 20000` scrolls, and the
  scrollback holds 5000 lines; `flood` in one terminal doesn't slow the page
  or the other tabs, and Ctrl+C stops it; `flood` in unselected terminals
  sends the page nothing, and selecting one shows its old content at once
  and catches up (a replay past 1 MiB); hiding the panel stops the stream
  and showing it resumes; switching sessions and back shows a kept terminal
  at once; with 17 terminals over three sessions, the session shown least
  recently goes dormant and replays when watched; copy,
  paste, search, a link, resizing the panel, the full view, both themes, both
  languages and a phone's width.
- **Nothing jumps**: at 1280 and 390 wide, measure with `boundingBox()` "+"
  while a terminal's title changes, while the list arrives on a reload and
  while a terminal goes from starting to running; the tab row and the
  terminal's area while a terminal goes from starting to running, while the unreachable line comes and goes (the session stream
  switch "Drops once" drops the channel too), and while the search box opens
  and closes; and the new tab's cards with and without the line under them.
