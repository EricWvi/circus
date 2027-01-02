# Files

English | [中文](files.zh.md)

Part of [Design rules](../design.md).

A main session's page can show the session's working directory on its
device as a tree, and its files read only, as tabs of the session's
[tab panel](tab-panel.md): the Files tab and a tab per file, opened from
it or from a tool card that names the file. Nothing watches the device:
what a tab shows is read when it is shown, and again on the occasions
below. An agent's dialog has no Files tab and no file tabs (see
[An agent's dialog](agent-dialog.md)). The Files tab
searches the working directory by name and in its files' contents. A
file can be taken off the device: downloaded, or saved as an attachment
of the session (see [Taking a file](#taking-a-file)); a folder can open a
terminal there. Editing and git status are not part of it.

The project's new session page has them too, for its draft session (see
[The new session page](new-session.md)): the working directory is the
draft's location's, all of this page holds for it, and the tabs stay as
they are when the first message makes the draft the session. Switching
the location on the page's composer closes the Files tab and the files'
tabs, after a confirmation that names them.

The interface is `SessionFileService.ListSessionFiles` of
`proto/circus/v1/session_file.proto` for a directory's listing,
`SearchSessionFiles` and `SearchSessionFileContents` for the searches
(see [Search](#search)), `SaveSessionFileAsAttachment` and
`GET /v1/sessions/<session id>/files/download?path=<path>` for taking a
file (see [Taking a file](#taking-a-file)), and
`GET /v1/sessions/<session id>/files/preview?path=<path>` for a file's
preview, which answers as the Library's preview does (`Circus-Truncated`
for text cut at 1 MiB, 415 for a type without a preview, 413 for an image
too large), with the file's whole size in `X-Circus-File-Size` on a
preview, a 413 and a 415 for a regular file (not on the 415 for anything
else). The backend's side is in
[docs/features/files.md](../../../docs/features/files.md). A listing's paths are relative to the working
directory, `/`-separated, without a leading `/` and without `.` or `..`;
`""` is the working directory. A preview takes such a path, or an
absolute one (lexically clean: no `.` or `..` component, no repeated
slash): a file anywhere on the session's device. A preview isn't confined
to the working directory, by either form: it follows symbolic links
wherever they lead, as opening the file in a shell would. Nor is a
listing's path: it is resolved as the operating system resolves it, so
`shared/reports` lists the directory `reports` of wherever the link
`shared` points. A link whose target leaves the working directory (told
from the link's own text: its target isn't touched while listing), and
every link of a directory outside it, is listed as kind `LINK`, without a
size; listing its path finds out what it is. Every link has its own text
(as `readlink` gives it) in `link_target`, empty when it isn't valid
UTF-8, or when it doesn't fit what is left of the listing's 2 MiB of link
targets in all (a shorter one after it may still carry its own). In the
Web UI:

- [src/api/session-files.ts](../../src/api/session-files.ts): the
  refusals' reasons and path helpers; `SessionFilesService` in
  [src/api/types.ts](../../src/api/types.ts) is the client interface.
- [src/api/connect/session-files.ts](../../src/api/connect/session-files.ts):
  against the server: the listing and the searches over Connect (a kind
  this client doesn't know reads as "other"), the preview over HTTP (`fetchSessionFilePreview`
  in [src/api/library-http.ts](../../src/api/library-http.ts)).
- [src/api/mock/session-files.ts](../../src/api/mock/session-files.ts): the
  mock (see [Files in the mock](../mock/files.md)).
- [src/components/files/](../../src/components/files/): the tree
  (`files-tab.tsx`), its search (`files-search.tsx`, the searches' runs in
  `use-files-search.ts`, what a result shows in `search-text.ts`), a
  file's tab (`file-tab.tsx`), an entry's menu (`file-menu.tsx`), taking
  a file (`file-take.ts`: Download, Save as attachment, the saves running
  by device), the reads
  (`use-session-files.ts`), the words for failures (`files-text.ts`),
  what the session page tells the tabs (`files-context.tsx`: the session,
  its device, its directory's path, what keeps its files out of reach, and
  its turns' ends), and how a tool card opens its file (`open-file.ts`).
- [src/components/session/tool-file.tsx](../../src/components/session/tool-file.tsx):
  a file's name in a tool card, which opens it.

## The Files tab

- **Opening it**: the new tab's "Files" card, between "Terminal" and
  "Changes" (see [Changes](changes.md)). A session has one Files tab at most; the card selects it
  when it is there. The card is disabled while the session is archived,
  its folder isn't ready, or its device is offline; the line under the
  cards says why (see [Kinds of tab](tab-panel.md#kinds-of-tab)).
- **The top row**: the working directory's name (its last component), the
  whole path in its tooltip and only there, then two buttons: Search and,
  at the row's end, Collapse all. It is as high as a preview's header.
  While the top is first read, its icon is a spinner. There is no Refresh
  button: Refresh is in the tab's menu (see [Reading again](#reading-again)).
- **Search** ("Search files", a magnifier) turns the search row on and
  off, and is pressed (highlighted, `aria-pressed`) while it is on (see
  [Search](#search)).
- **Collapse all** collapses every expanded directory (the top's own
  listing stays), and what the tab keeps follows. It is always there, so
  Search never moves, and is disabled while nothing is expanded (so focus
  on it goes on to the tree's current row). The row that had the tree's
  focus goes to its top-level directory when it goes away; the tree scrolls only as far as it has to (to that row, or what
  the browser takes off past the shorter tree's end).
- **The tree**: the working directory's entries, directories first, then
  by name (the server sorts them), hidden entries included. A directory's
  children are read when it is first expanded; meanwhile the spinner
  stands in its row, in the chevron's place, so no row above it moves and
  no row is added until they are there. A link inside the working
  directory is listed as what it points to, with a link mark after its
  name. A link out of it shows as one not found out yet (see [Links out
  of the working directory](#links-out-of-the-working-directory)). An
  entry that is neither a file nor a directory (a socket, a device, a
  FIFO, a link inside the working directory that leads nowhere or loops)
  shows muted, says so in its tooltip (a link's with its target), and
  doesn't open.
- **Notes under a directory**, at its children's indentation: why it
  couldn't be read, by the server's reason, with "Try again"; "Empty"; and
  on its last row, when the server cut the listing, how many entries are
  listed and that the folder has more (the server lists at most 5,000, and
  stops looking after 20,000 entries). A note isn't a tree item: its directory's row is
  described by it (`aria-describedby`).
- **Rows** are 28px high, indented by 0.75rem per level, and truncate
  their names: a deep tree doesn't scroll sideways. The tooltip of a row
  has its path, and a link's where it points too (`current → src`).
- **Pressing** a directory expands or collapses it; pressing a file opens
  it in a tab of its own at the end of the row, or selects its tab.

### Links out of the working directory

The server lists a link whose target leaves the working directory without
looking at the target (kind "link"); everything listed under a directory
reached through one is outside too, and every link there is such a link.

- **The row** of a link not found out yet has a link icon in the icon's
  place and its name in the normal color: it can be pressed. It has no
  link mark (the icon says it is a link). Its tooltip has its path and
  where it points (`shared → /srv/shared`); the path alone when the
  listing doesn't carry the target (its text isn't valid UTF-8, or it
  didn't fit what was left of the listing's 2 MiB of targets). It is
  pressed and found out all the same.
- **Pressing it** (the pointer, Enter, Right) finds out what it is by
  listing its path. Meanwhile the spinner a directory shows while it is
  first read stands in its row, in the chevron's place: nothing moves.
  - A directory: the row becomes an expanded folder (the folder icon and
    the link mark), its children under it, and from then on it is a
    folder like any other (collapsed, expanded, refreshed). Under it the
    tree browses as anywhere; its links are links not found out yet, and
    are pressed the same way.
  - A file (the listing answers `FILES_NOT_DIRECTORY`): it opens in a
    file's tab, known by the tree's path through the link (one tab per
    file, as any file of the tree), and the row becomes a file's (the
    file icon and the link mark), which opens or selects that tab when
    pressed again. The server answers so for anything that isn't a
    directory: a socket or a device opens a tab that says it can't be
    previewed, and a target whose path runs through a file one that says
    the file isn't there.
  - Not there, looping, not allowed, timed out, busy: the reason on a row
    under it with "Try again", as a directory that fails says it.
    Pressed again, it collapses, the note going; "Try again" that finds a
    file opens it.
- **Collapse all** collapses link folders too; they stay found out.
- A link to an ancestor of the working directory makes the tree as deep
  as the user keeps pressing, no deeper: nothing looks for cycles. What
  the tab keeps stays bounded, and a path the server takes is at most
  4096 bytes (past it a listing fails with its reason).
- These reads are reads as any: the top row's line, at most 4 at once,
  the busy server tried again.

### The keyboard

The tree follows the WAI-ARIA tree pattern, with one tab stop: the row
that has the tree's focus (the first one until another has).

| Key | What it does |
| --- | --- |
| Down, Up | The next or the previous row |
| Right | Expands a collapsed directory, or presses a link not found out yet; on an expanded one, its first child |
| Left | Collapses an expanded directory (or a link whose failure is under it); otherwise its parent |
| Home, End | The first or the last row |
| Enter | Opens a file; expands or collapses a directory; presses a link not found out yet |

A note's "Try again" isn't in the Tab order; collapsing and expanding a
directory reads it again too.

### A row's menu

A right click on a row of the tree (a long press on a touch screen, the
context-menu key or Shift+F10 on the tree's current row) opens a menu
with the app's menu component, as a tab's menu does
(`components/files/file-menu.tsx`). Every kind of row has it: files,
directories, links and "other" entries; so do the top row's working
directory name and the search's results (by name and in the contents; from
the search's field, the keys open the marked result's).

- **Insert path in message**, first, with a separator under it: the
  relative path goes into the session's composer at the caret (a space before it unless whitespace, or nothing,
  is there; one after it unless whitespace is there: one on each side at
  most), in double quotes when it has a space in it, as typed text the
  draft keeps, and focus goes to the composer with the caret past the
  space after it. Disabled, with the composer's
  own words under it, where the composer can't be typed in: a read-only
  session, a broken one, one that is gone (`ComposerTargetProvider` of
  `session/composer-target.tsx`; the composer gives it the way to insert).
  An archived session's composer can be typed in, so it is enabled there.
- **Copy path**: the absolute path on the device (the working directory's
  path joined with the row's path in the tree; through a link out, the
  path the link's name gives).
- **Copy relative path**: relative to the working directory; for an entry
  reached outside it, its path in the tree. The working directory's is
  `.`.
- **Download** and **Save as attachment**, on a file (a link found to be
  one too), after the copy items: as the file tab's buttons, disabled for
  the same reasons with the reason under the item (see [Taking a
  file](#taking-a-file)). Download is a link the browser follows as it is
  chosen; Save runs once the menu has closed.
- **Open in terminal**, last, on a directory (a link found to be one too)
  and on the top row's working directory: a new tab at the end of the row
  starts a terminal whose shell starts there (`CreateTerminalRequest.directory`,
  the row's path in the tree; none for the working directory), exactly as
  the new tab's Terminal card starts one: the tab says "Starting", then
  becomes the terminal with focus in it; a start that failed says why with
  "Try again", which asks again in the same directory; the tab keeps its
  request's client id and the directory, so a reload finds the terminal.
  Disabled, with the reason under it, for the card's reasons (one list,
  `useTerminalBlocker`): archived, the folder not ready, the device
  offline, 8 terminals, the terminal service out of reach. A directory the
  shell can't enter fails to start with the device's words. See
  [Opening one from the Files tree](terminal.md#opening-one-from-the-files-tree).
- Copying says nothing when it works: the app's copies say so on their
  own buttons (a code block's, a message's), and a menu's item has none
  once the menu has gone. It copies as a terminal's copy does
  (`lib/clipboard.ts`): the browser's copy command on a hidden field first,
  which works on a page not served over https, then the Clipboard API;
  when both fail, a floating notice says so ("Couldn't copy to the
  clipboard").
- **Nothing changes in the tree**: a right click doesn't focus the row, so
  the tree's current row and expansion stay; the row looks pointed at
  while its menu is open. Nothing moves. The choice runs once the menu has
  closed, focus first back where it was before the menu opened: opened by
  the pointer, to whatever had it (the tree's current row, the search's
  field, the composer), so the tree's current row stays; opened by the
  keyboard (the context-menu key, Shift+F10), to its row. Insert moves it
  to the composer, Open in terminal into the new tab.
- One menu serves a container's entries (the tree, the top row, the
  results): the entry is the element under the pointer that has
  `data-file-menu` (and its kind, `data-kind`), so a directory's 5,000
  rows render no menu each. A link not found out yet has only the copy
  items and Insert.

### What is kept

This browser keeps, with the tab (see [State per
session](tab-panel.md#state-per-session)): the directories expanded (the
200 expanded last, paths of at most 1024 characters), what the links
pressed turned out to be, a folder or a file (bounded the same way: the
200 found out last), the row that has the tree's focus and the scroll.
They are kept a moment after they change, and when the tab stops
showing. The scroll comes back once there are rows enough to take it.
It also keeps the directories and links whose last read timed out (the
top too; bounded the same way), and a file's tab whether its file's did:
see [Reading again](#reading-again).

So a reload, Refresh and coming back to the tab show a link found out
as it was found, without asking again for a file; a link folder that is
expanded is read again as any expanded directory. If that read finds it
changed, the rows above it don't move: a link folder that is now a file
goes back to a link not found out (nothing opens), and one that is gone
says so under it, as a directory does. A link pressed but not found out
when the page goes isn't pressed again: a reload opens no file.

## Search

The Files tab searches the working directory, recursively, by name
(`SearchSessionFiles`) or in its files' contents
(`SearchSessionFileContents`). Both skip what ripgrep skips by default:
what `.gitignore`, `.ignore` and the user's global git excludes skip,
`.git` directories, symbolic links (not followed); hidden files are
searched, binary files aren't by the contents search. The device runs
one search per session at a time: a newer one, of either kind, stops the
one running (whose call fails with `FILES_SEARCH_SUPERSEDED`). A search
doesn't take one of the device reads (see [Reads](#reads)); searches have
an allowance of their own per user (a refusal is `FILES_BUSY` too). The
device stops a search after 30 seconds and answers what it found, cut
short.

### The row

- **Turning it on**: the top row's Search button. A row under the top row
  holds a one-line field (focused as search turns on), the "Files |
  Content" switch (a preview's "Rendered | Source" look,
  `SegmentedSwitch`), and for Content only three small toggles with the
  app's tooltip: Match case (`Aa`), Whole word (a word in a box) and
  Regular expression (`.*`), pressed while on; in Files their room is
  kept, unseen and out of reach, so the field and the switch never move
  as the mode changes. The row's height is the same in every state
  (40px); the top row and its buttons don't move as search turns on or
  off.
- **What shows under it**: while the field is empty, the tree, as it was
  (its expansion, its focus, its scroll); while something is typed, the
  results, in the tree's place, over the tree, which stays laid out
  underneath, unseen and out of reach, so it comes back as it was. A
  search by name of only spaces shows the tree.
- **A spinner** at one place at the field's right end says a newer search
  waits or runs; the results already there stay, dimmed, until it comes
  back, so nothing jumps.
- **An ×** takes the spinner's place (one 16px slot, so the field's text
  and width never change as they swap) while something is typed and no
  search waits or runs, whatever came back: results, none, a failure, a
  query too long to send. With the field empty, nothing shows there. It
  is a button after the field in the Tab order, named "Clear search" by
  the app's tooltip. Pressing it empties the field, as Escape does: the
  tree shows, search stays on with its mode and options, focus is in (or
  stays in) the field, and the results are forgotten (see [What is
  kept](#what-is-kept-1)). Typing again searches as usual.

### By name

`SearchSessionFiles`, sent 200 ms after typing stops; a newer query
aborts the older call. The query's terms are separated by whitespace, and
a file matches when each is a case-insensitive substring of its path. At
most 200 files come back, best first: more terms inside the file's name
first, then the terms in the order typed, then shorter paths.

- **A result** is a row like the tree's files (28px, the file's icon): its
  name, then its directory, muted, each term's case-insensitive
  occurrences highlighted in both (worked out in the browser). Pressing
  it opens the file's tab, or selects it, as the tree does.
- **More than 200**: one muted last row says more files match and to type
  more.

### In the contents

`SearchSessionFileContents`, sent 300 ms after typing stops, or at once
on Enter, with the three options; a newer search aborts the older call.
The pattern is a literal string unless Regular expression is on. At most
200 files and 2,000 lines come back, in the order ripgrep found them,
sorted by path.

- **A line above the results** says how many results in how many files
  ("38 results in 12 files.": a result is a match), and when the results
  are cut short (a limit, or the 30 seconds) that they are incomplete and
  to narrow the search. With none, "No results.", at the size and in the
  place of the files mode's "No files match." (not the count line's
  smaller size).
- **A file row**: a chevron that collapses and expands its lines (expanded
  at first), its name, its directory, muted, and the number of its
  matching lines. Pressing the name part opens the file.
- **A line row**: its line number, right-aligned in a column as wide as
  the file's largest number, and the line's text in the code font with
  its matches highlighted (UTF-16 offsets, as the server gives them),
  leading whitespace trimmed, cut with an ellipsis where it doesn't fit.
  When the first match stands further in than 24 characters, the text
  starts 16 before it, so it is in view. A leading ellipsis says what
  shows doesn't start the line: so dropped here, or a part of a long line
  the server cut (`cut`: 512 bytes centered on the first match; the
  response doesn't say where the part starts, so it is told from that
  rule: the part starts the line only when the match stands closer to the
  start than its share of the room). Pressing a line opens the file's tab
  at that line (see [Opening at a line](#opening-at-a-line)).

### Keys

The field keeps focus. Up and Down move through the results (files, and
in Content file rows and their lines, past a collapsed file's), the
marked row highlighted (in keyboard navigation with a focused row's ring
too, while the field has focus) and named as the field's active option
(`aria-activedescendant`); the list scrolls to keep it in view. Enter
opens the marked row; by name the first result is marked at first, in
Content none is, and Enter with none marked searches at once. While a
newer search runs, Enter searches rather than opening a result of the
earlier one. Escape empties the field, as the × does; Escape in the empty
field (or the Search button) turns search off and gives focus back to the tree's
current row.

### States

- **Nothing typed**: the tree; nothing at the field's end.
- **Searching**: the spinner; the results there stay, dimmed.
- **Come back** (any of the states below): the × at the spinner's place.
- **None found**: "No files match." / "No results."
- **A pattern the device can't compile** (`FILES_INVALID_QUERY` of a
  contents search): the server's message, ripgrep's own words meant for
  the user, under the field in the destructive color, to everyone.
  Another refusal of the query (by name): "This search isn't one the
  device takes." A query longer than the device takes (256 bytes by
  name, 1,024 in the contents) isn't sent: the results' place says so at
  once.
- **No search on the device** (`FILES_SEARCH_UNAVAILABLE`, no ripgrep):
  "This device can't search files."
- **Replaced** (`FILES_SEARCH_SUPERSEDED`, another page's search) or an
  aborted call: nothing; what shows stays.
- **Out of reach** (offline, archived, the folder not ready, the server):
  the top row's line, as the tree's reads.
- **Timed out or busy**: "The search took too long." / "Too many searches
  at once.", with "Try again".

### What is kept

With the tab (bounded, through `setTree`): whether search is on, the
query (at most 1024 characters, on one line), the mode and the three
options. After a reload the search runs again at once, and the field has
focus.

The results are a snapshot, kept in the page's memory while the tab isn't
shown (`search-kept.ts`, the last result of each of the 8 sessions
searched most recently): a tab shown again, as after opening a match and
coming back, shows them exactly as it left them (the results, which files
are collapsed, the marked row, how far the list is scrolled) and searches
nothing. They are replaced only when the search runs again: the query or
an option changed, Enter in the field, or Refresh in the tab's menu
(shown, it searches at once; not shown, its next showing searches).
Nothing searches again by itself, a turn's end included, so the list
never changes under the user; results may be older than the files. A
search that failed is not kept: it runs again when the tab shows.
Emptying the field (the ×, Escape, or by hand) forgets the session's
result at once, so it no longer takes one of the 8 places: the results
in view go, a call still out is aborted and its answer, should one come,
changes nothing, and a tab shown again shows the tree and searches
nothing.

## A file's tab

### What opens one

- **The tree**: pressing a file, or a link that turns out to lead to one.
- **A tool card**, on a main session's page: the file's name in the title
  row of Claude's Read, Edit, Write and NotebookEdit cards (`file_path`,
  `notebook_path`: in a card's own title the path as the title shows it,
  in a group's row of one call the name, "Read main.go", with the whole
  path on hover), and each path of a Codex file change (the title of a
  change of one file, each changed file's path in the card, and the file
  a move went to). Not a Windows path (`C:\x\y.ts`, `\\host\share`, a
  relative path with a backslash). In an agent's dialog there are no file
  tabs: its cards are as they were.
- **At a line**, when the call names one: a Read with an `offset` opens at
  that line; a Codex file change at its first changed line (an added
  file's first line; an update's first added or removed line, from its
  first hunk's start in the new file and the context lines before it), a
  deleted file without one. An Edit opens without a line: its card has the
  strings it replaced, not where they stand. A Write and a NotebookEdit
  open without a line. A group's row of one call does what its card would.
  See [Opening at a line](#opening-at-a-line).
- **A path in text** (a message, a Bash, Grep or Glob card, a terminal),
  ⌘/Ctrl+clicked: see [Paths in text](#paths-in-text).
- Pressing it opens the file's tab at the end of the row, or selects the
  tab it has, and shows the panel when it is hidden. Whether the files
  can be read now doesn't matter: while the session is archived, its
  device offline or its folder not ready, the name is still pressed and
  the tab says why, as a file's tab does. A file that doesn't exist (a
  Write not run yet, a deleted file) opens its tab, which says so.

In a card, the name is never inside the card's toggle, and pressing it
doesn't open or close the card. The title row is a row with the toggle
under it: the toggle covers the whole row (as the header's button did)
and is named by the title and the state, as before; what the row shows
lets the pointer through, but for the name, which lies above the toggle.
In a group's row the whole path is the row's own tooltip, so pointing
anywhere on it shows it, and the toggle is named by the row's text and
its badges.
The name is a button for the keyboard and screen readers (Enter, Space),
named "Open <name> in a tab", and comes after the toggle in the Tab
order. It is inline in the title's text, so a cut title still ends in an
ellipsis (the title clips what doesn't fit rather than hiding it, so
focusing a name cut short doesn't scroll the title's text), and looks like the rest of the title until it is pointed at or
focused (underlined then, with the focus ring when focused): the row
doesn't change height and nothing moves.

### One tab per file

A file has one tab however it was reached. A path lexically inside the
session's working directory (after `.`, `..` and repeated slashes are
taken out) is kept as its path relative to it, as the tree has it, so
the tree and a card select the same tab; any other is kept as its clean
absolute path. A Codex path that is relative is relative to the working
directory. Each is read through the same preview.

### What it shows

A preview with the [header](tab-panel.md#a-previews-header) of every
preview: the file's name, its size and its directory (relative to the
working directory for a file inside it, none at the top; the absolute
directory for a file outside it); Markdown's switch; Find and Wrap
lines; Save as attachment and Download (see [Taking a
file](#taking-a-file)); Show in Files at the row's end. No Refresh button
(Refresh is in the tab's menu) and no Library action. Its text can be
searched as every text preview's (see [Search](code.md#search)).

- **Text** shows colored through the code view, by the name's language,
  cut at the preview's limit (1 MiB), which the tip after the name says.
  Markdown renders, its source a switch away; Markdown too long to render
  shows its source, which the tip says too.
- **An image** shows as the Library's do, only through `<img>`.
- **Anything else** says its size and that it can't be previewed (or that
  the image is too large).
- **A file that isn't there** (gone, or not written yet) says so.
- **Another failure** says why by the server's reason, with "Try again".
- Until the file is read, the size is the one the tree listed. A
  preview is never taken from a cache (the server answers it
  `Cache-Control: no-store`, and the page reads it with `no-store`), so
  each read shows the file as it is. Linux's virtual files (`/proc`,
  `/sys`) preview too; their size is what the device read of them.
- A file's tab opens for any path the server takes (up to 4096 bytes),
  relative or absolute, and this browser keeps that path, bounded the
  same way, so a tab that opens is there after a reload; a longer one
  doesn't open (its name in a card isn't pressable).

### Opening at a line

`openFile` of a tab's content (and of the panel's control, `TabPanelControl`)
takes a 1-based line; a contents search's result asks for one. The line
asked for goes with the file's tab (`goTo`), not across a reload.

- **Shown and marked**: once the text shows, the tab scrolls that line to
  about a third from the top (and to the line's start sideways), and marks
  the whole line with a quiet background (GitHub's highlighted line,
  `--code-line-mark`), which stays until another line is asked for or the
  tab is closed: not a flash. The mark is an attribute on the line's own
  element: the lines aren't rendered again for it.
- **The tab already open**: asking for a line selects it and moves there;
  asking for the same line again moves there again.
- **Markdown** shows its source for a line.
- **A line not in what is shown** (past the first 1 MiB, or the file is
  shorter now): the tab opens as usual, and the tip after the name says
  so ("Line 5120 is past what is shown.").

### Paths in text

In a main session's page, a file's path written in the conversation opens
the file's tab, at its line when it has one. There are two kinds:

- **A path written as inline code** in an assistant's message
  (`` `src/a.ts:14` ``) is a link to the file: it opens on a plain click.
- **Any other path**: in a message's prose, in a code block, in inline
  code that holds more than the path (a command) or is a bare file name
  (`main.go`), in a Bash card's command
  and output, in a Grep or Glob card's output, and in the session's
  terminal tabs. It opens when it is clicked with ⌘ held on macOS, Ctrl
  elsewhere, as an editor's terminal does it.

An agent's dialog has neither (it opens no files).

#### Inline code

- **What counts**: an inline code span (not a code block, not code inside a
  link's text) whose whole text is one path (see "What counts as a path"
  below), its line suffix included, that has a `/` in it or is a dotfile
  alone, and whose last segment (the file's name, before the line suffix)
  looks like a file's name: a name with an extension (a stem, a dot, an
  extension of 1 to 8 letters and digits with a letter in it, as a bare
  file name's) or a dotfile. So `src/a.ts:14`, `./a/b.go:14`,
  `docs/design.md#L3`, `web/package.json`, `config/.env`, `.env` and
  `.gitignore` count, if the page opens the file (`fileTabPath`). Code with the path among other text (`cd web && npm
  test`, `rg foo src/a.ts`), quotes or punctuation around it, or a
  directory (`src/`) is any other code: its path keeps the ⌘/Ctrl+click.
  Whether the file exists isn't checked: the tab says when it isn't there.
- **A bare file name isn't marked** (`main.go`, `README.md`,
  `main.go:14`): as inline code it looks the same as the dotted API names
  coding answers are full of (`console.log`, `fmt.Println`, `process.env`,
  `JSON.parse`, `Node.js`, `github.com`), which a standing underline, a
  Tab stop and a tab saying the file isn't there would turn into noise.
- **Nor is a path whose last segment has no extension**: a `/` alone also
  stands in branch and remote names (`origin/main`, `feat/files-search`),
  media types (`application/json`, `text/html`), routes (`/api/sessions`,
  `/v1/users`), `owner/repo` and pairs of words (`TCP/IP`, `and/or`,
  `client/server`, `I/O`). Files without an extension go with them
  (`/etc/hosts`, `cmd/circus/Dockerfile`), and so does a directory
  (`src/lib`).
- Both keep the ⌘/Ctrl+click and its hint, as in prose. The rule is
  `linkPath` of `lib/text-paths.ts`.
- **How it looks**: the inline code as any other (the same font, size,
  background, padding and box), and a dotted underline 1px thick in the
  text's color at the offset of the ⌘/Ctrl one; pointed at, the underline
  is solid and the pointer a hand. No tooltip and no hint by the pointer,
  also while ⌘/Ctrl is held. Not an attachment's chip.
- **How it opens**: a plain click opens the tab at the line; so does a
  ⌘/Ctrl+click (the listeners below leave these to it). A press that
  selects text opens nothing: the pointer moved more than 4px between the
  press and the click (a drag), a selection the press made or changed
  (Shift), or a double click's second click. A click inside a selection
  that was there before the press does open: the browser collapses the
  selection only after the click.
- **The keyboard**: a link for the keyboard and screen readers: in the Tab
  order, opened by Enter, with the focus ring, named "Open <path> in a
  tab" ("Open <path> at line <line> in a tab" with a line). A press
  doesn't focus it, only the keyboard does: the element isn't focusable at
  the moment of the press (its `tabindex` comes back in the next task),
  because Chrome starts no selection dragged from the start of the text of
  a focusable element the press moved focus into.
- **Decided as it renders**: the Markdown renderer's inline code
  (`ai-elements/markdown-code.tsx`) asks `useCodePath`
  (`files/code-path-info.ts`) about its own text alone, `linkPath` of
  `lib/text-paths.ts`: nothing scans the conversation, and a long
  streaming message costs nothing more per chunk. Three contexts
  (`files/code-paths.tsx`) say where it applies: the page's opener around
  the conversation (`CodePathsProvider`), a message's content
  (`CodePathsHere`, in `MessageContent`) and a link's text, where it
  doesn't (`NoCodePaths`). The opener changes only with the working
  directory, so no message renders again when the panel changes. While a
  message streams, a span may become a path as its text completes (or
  stop being one): it is one element either way, kept as it is, and only
  the underline comes or goes, so nothing on the line moves or blinks.

#### ⌘/Ctrl+click

- **It looks like the text around it**: not a link, not an attachment's
  chip, nothing in the Tab order, no hover effect without the key. While
  the key is held and the pointer is over a path, the path is underlined,
  the pointer is a hand, and a hint by the pointer says "Ctrl+click to open
  the file" ("⌘+click" on macOS). A plain click and a text selection are
  the browser's, as always.
- **Nothing of the text changes**: one set of listeners on the
  conversation (`lib/text-path-links.ts`, put on by `TextPathLinks`) finds
  the path under the pointer from the text node and offset the browser
  gives for the point (`caretPositionFromPoint`), in the text of the block
  it stands in; the underline is a CSS Custom Highlight
  (`::highlight(text-path)`), the hint an element on the page's body. No
  element is added to the text, nothing renders again, nothing moves. Only
  text inside an element marked `data-text-paths` counts (a message's
  content; those cards' bodies, marked `data-text-paths="output"`); a
  Markdown link, an attachment's or a Library reference, a button and an
  inline code that is a path (marked `data-code-path`) keep their own
  ⌘/Ctrl+click.
- **What counts as a path** (`lib/text-paths.ts`), everywhere: a run
  without whitespace that has a `/` in it (`src/app/x.ts`, `./a/b`,
  `../x`, `/etc/hosts`, `config/.env`), with the quotes, brackets,
  backticks and punctuation around it left out, and what follows a `=`
  taken alone (`--out=dist/app.js`), or a Markdown link's `](`
  (`[the hooks](src/lib/hooks.ts)` in raw Markdown gives
  `src/lib/hooks.ts`). A line to open at is read from its end: `:line` or
  `:line:col`, `(line)`, `#Lline`; and grep's and compilers' form, a path
  with its line and more after a colon (`src/a.go:14:func x()`), the path
  and its line alone.
- **Only in a message's text**, a bare file name too (`main.go`,
  `README.md`): a stem with a letter or digit, a dot, and an extension of
  1 to 8 letters and digits with a letter among them; or a dotfile, a dot
  and a letter first (`.env`, `.gitignore`, `.eslintrc.json`: "add it to
  .env"). So `e.g` and `i.e` (every part one letter: `a.c` too), a
  sentence's last word before its period, `v1.2`, an ellipsis and `.5`
  aren't paths; `Node.js` and other words with a dot are (accepted).
- **In a tool's output** (Bash, Grep and Glob cards, Codex command cards)
  **and in a terminal**, only a run with a `/` is a path, a dotfile alone
  neither: what `ls src/lib` prints (`hooks.ts`, `.env`) is relative to the directory it listed, not the
  working directory, and opening `<cwd>/hooks.ts` would open another file
  without a word. On a diff's `--- ` and `+++ ` lines and its
  `diff --git a/x b/x` line, a leading `a/` or `b/` is left out
  (`+++ b/web/src/x.ts` opens `web/src/x.ts`).
- **Not a path**, anywhere: a URL (`scheme://…`, or any scheme such as
  `mailto:`), a Windows path, a home-relative one (`~/x`), an email
  address, what follows a shell prompt's `user@host:` (and scp's
  `git@github.com:org/repo`), a run with `<`, `>`, `|`, `*`, `?`, `"`,
  `$` (a variable) or a backslash inside, one without a letter
  (`2026/12/30`, `1/2`, `12/34/56.78`), and one ending in `/` (a
  directory: a file's tab can't open it).
- **Linear**: a run of any length is read in one pass (a long run of
  closing marks is cut at once, the `(line)` suffix checked once), so a
  megabyte of output doesn't hold the page while the key is held.
- **Where it opens**: a relative path is relative to the session's working
  directory, in a tool's output and in a terminal too: the page doesn't
  know the shell's own directory, so what a command prints after a `cd`
  in it (`cd web && grep -n x src/a.ts`) may be relative to another
  directory and name another file (accepted); an absolute one is the
  file's (`fileTabPath`). Whether the file exists isn't checked: the tab
  says when it isn't there.
- **In a terminal**: an xterm link provider beside the web links
  (`lib/terminal-paths.ts`), with the same key and hint. A line the
  terminal wrapped over rows (each row after the first `isWrapped`) is
  read as one, as xterm's web-links add-on does, so a long path broken
  over rows is one path, underlined on every row it spans, its cells
  mapped row by row (at most 32 rows on each side of the row pointed at).
  The underline, the hand and the hint follow the key as it goes down and
  up (and go when the window loses focus), without the pointer moving.
  URLs stay the web links' own. See [Links](terminal.md#the-terminal).

### Show in Files

An icon button at the far right of the header, after Wrap lines, with
the app's tooltip, "Show in Files". It is there from the start, in every
state of the file (loading, gone, failed): nothing in the header moves
for it.

- **Pressing it** selects the session's Files tab, or opens one at the
  end of the row when the session has none. Every directory on the way
  to the file is expanded (what the tab had expanded stays expanded), and
  read as the tree reads them: together, each once, a link on the way
  found out as pressing it would (a link out of the working directory, a
  link inside such a folder), a directory whose last read timed out read
  again. The file becomes the tree's current row, the row with the tree's
  focus.
- **Once the reads on the way have come**, its row scrolls into view, as
  little as it takes, and takes focus (focus goes into the Files tab as
  it does into any tab selected). Meanwhile no row takes focus, so the
  first row never does on the way.
- **Where it can't**: a directory on the way that can't be read (not
  allowed, gone, timed out) stops it at the deepest row it reached, which
  becomes the current row with focus, and the note under that row says
  why, as it does whenever the directory is expanded. So does a link on
  the way that turns out not to be a folder, and a file no longer listed.
- **Outside the working directory**: a file opened by an absolute path
  has no row in the tree. The button is disabled, in its place, and its
  tooltip says why ("This file is outside the working directory, so it
  isn't in Files").
- **Collapse all stands where Show in Files stood** (both at the row's
  end): a double click on Show in Files would land its second click there.
  So Collapse all ignores a pointer's click that is the second of a double
  click (`event.detail > 1`) or comes within 500 ms of a row shown, and
  gives focus back to the tree's current row; a key's press (Enter, Space)
  is never ignored.
- The request to show a row isn't kept: a reload doesn't scroll the tree
  again (`reveal` of the tree's state, which `boundTree` leaves out).

## Taking a file

A file's tab's header has two icon buttons between Wrap lines and Show
in Files, in this order: **Save as attachment** (a paperclip) and
**Download**; a file's menu in the Files tab has the same two
(`components/files/file-take.ts`). They are there from the start, for
every kind of file (text, Markdown, image, no preview, too large, cut):
their room is never taken or given back, so nothing in the header moves.

- **Download** is a plain `<a download>` to
  `GET /v1/sessions/<session id>/files/download?path=<path>`, the path as
  the file's tab keeps it; the browser downloads the whole file (up to
  2 GiB), named after it. The page reads nothing itself.
- **Save as attachment** calls `SaveSessionFileAsAttachment`, which stores
  the file as a new attachment of the session (a new one each time, even
  for the same name) and answers once it is stored. While it runs, a
  spinner takes the icon's place and the button is disabled (its tooltip
  "Saving as an attachment").
- **One per device**: a device sends one file at a time, so while a save
  from it runs, Save and Download of every file of that device are
  disabled ("This device is sending a file now. Try again once it's
  saved."). What runs is kept outside the components, by device: it goes
  on, and its spinner is there again, after its tab is switched away from
  or closed and opened again. A reload forgets it.
- **Disabled**, with the reason in the tooltip (and in the menu under the
  item): the files out of reach (the session archived, its folder not
  ready, the device offline: "This session is archived, so its files
  can't be read." and the like, one sentence per reason), the file not
  there, a save from the device running.
- **Done**: a floating notice, one sentence naming the session, since it
  may be read on another session's page ("Saved README.md to the
  attachments of Fix the login bug"; a title over 40 characters cut with
  an ellipsis), the notification center's row alike, with a check instead of the warning sign and a
  "Show attachments" button, which selects the attachments' tab back at
  its list (opened at the end when there is none; from another page, it
  goes to the session's page with it). The session's attachment queries
  are read again. See [Notifications](notifications.md).
- **Failed**: a notice ("Couldn't save README.md as an attachment") whose
  details say why in the UI's words (see [Words](#words)); the server's
  own message is a detail only developer mode shows.

## Reads

The control plane runs at most 8 device reads per user at once (the
listings, the previews, the folder picker's) and refuses the next one
(`FILES_BUSY`). The page runs at most 4 reads of session files at once
(`MAX_FILE_READS` in `use-session-files.ts`); the others wait their turn,
so Refresh on many expanded directories meets no busy server. A read
refused as busy anyway is tried again three times, a second, two and four
apart, before it settles as a failure. A failure to reach the server is
tried again twice; the device's own refusals aren't.

A read settles as what it came to, a failure as well as a value: the
directory's or file's query keeps its last value and, beside it, the
failure of its last read when that failed (`Read` in
`use-session-files.ts`). So a failure shown stays shown while it is read
again, as a value does: a directory's failure row doesn't go and come
back, the out-of-reach line doesn't blink, a gone file's message doesn't
turn back into the loading lines.

## Reading again

A tab reads again what it shows (the tree its expanded directories, a
file's tab its file), silently: nothing spins while it reads again (only
a first read shows a spinner, in the top row's icon or a directory's
row):

- when the tab is selected again (its content mounts and shows what it
  read before at once), but only if the files may have changed since it
  read them, as far as the page can tell (`files-freshness.ts`): a turn
  runs now or has ended since, or the session has a terminal (the user's
  own commands change files), or the page was opened since. With none of
  these it reads nothing: switching between tabs is frequent, and each
  read is a call to the device. What last failed is read again
  whichever (but for what timed out, below);
- when the user expands a directory, though it was read before;
- when a turn of the session ends;
- on Refresh, the first item of the tab's menu (see [A tab's
  menu](tab-panel.md#a-tabs-menu)), which reads everything the tab shows,
  what timed out included. It acts on the tab the menu was opened on,
  which need not be the selected one, and doesn't select it. On a tab not
  shown it makes everything read of the session's files count as old and
  lets go of what the tab keeps as timed out, so its next showing reads
  everything;
- when what the session page knows keeps the files out of reach goes (the
  device back online, the folder ready);
- every 10 seconds while a failed read says the device or the session
  can't be reached now (the device offline or the folder not ready as the
  server answered, the server out of reach): not while the page knows the
  reason itself, whose going away reads again, and not for an archived
  session.

After a busy server (its retries spent) nothing is read again every 10
seconds; the other occasions above read again as always.

A directory, a link or a file whose last read timed out (`FILES_TIMEOUT`)
takes part in no automatic read: not a turn's end, not the tab selected
again, not a reload, not the 10-second reads, not the browser coming back
online. A mount that hangs keeps one of the device's slots for each read
of it until it answers (and the device has three for reads outside the
working directory), so reading it again by itself would soon leave the
device answering every preview and listing outside the working directory
busy. It is read again only by Refresh in the tab's menu, by its own "Try again", or by the
user expanding it again (collapsed first), pressing the link, or pressing
the file (in the tree or a card). Meanwhile its row and its failure stay
as they are; the tab keeps that it timed out (see [What is
kept](#what-is-kept)), so after a reload it says so again without
reading: a directory whose re-read timed out while its listing stayed
shown then says it on its row, its listing not being kept. Whatever
answers otherwise (its listing, another failure) is read by itself again
from then on. Everything else in the tab reads again as before.

A read again keeps what is shown until it settles, and keeps expansion,
focus and scroll: rows are keyed by their paths, so only the entries that
appeared or went move what is under them. A read again that fails for a
passing reason (`FILES_TIMEOUT`, or `FILES_BUSY` after its retries) keeps
the listing or the file shown, with the row that has focus, and says so in
the top row's line ("The device didn't answer in time."); a directory or
file never read that fails so says it
where it is, with "Try again". A failure of its own (gone, no longer a
directory, not allowed) takes the place of what it showed.

## Out of reach

When the device goes offline, the session is archived, its folder stops
being ready, or the server can't be reached, while a Files or a file tab
is open, what was read stays readable and one line in the tab's top row
says the present state and nothing else ("The device is offline."): not
what will be read again or when. It stands
between the title and the buttons, which don't move, and takes all the
room there, its text starting at the title's side: beside it the title is as wide as its
own text, at most 45% of the row, so no room stands empty beside a short
title while the line is cut short; cut short, its whole
sentence is in its tooltip. The session page's own knowledge (the device
offline, archived, the folder) and a read refused for one of those
reasons both lead to it; so does a passing failure of a re-read while what
it read before stays shown (above). Expanding or Refresh then fails quietly into
that line, not into a note under each directory. With nothing read yet,
the tab's content says that the files (or the file) can't be read now.

## Words

| Reason | Said |
| --- | --- |
| `FILES_PATH_NOT_FOUND` | A folder: "It's no longer there." (a link that leads nowhere or loops too); a file: "This file isn't there." (also a preview's path through a file, such as `README.md/x`) |
| `FILES_NOT_DIRECTORY` | "It's no longer a folder." (a link's path: it is a file, and opens) |
| `FILES_INVALID_PATH` | "Its path is too long, or not one the server accepts." (a path over 4,096 bytes) |
| `FILES_NOT_REGULAR` | "It isn't a regular file." (the preview answers it as 415: no preview) |
| `FILES_PERMISSION_DENIED` | "The device's user isn't allowed to read it." |
| `FILES_TIMEOUT` | "The device didn't answer in time."; on a re-read with something shown, the top row's line |
| `FILES_BUSY` | "Too many files are being read at once. Try again in a moment."; on a re-read with something shown, the top row's line |
| `FILES_MAIN_SESSION_ONLY` | "Only a main session's files can be shown." |
| `NOT_FOUND` (the session) | "This session is gone." |
| `FILES_TOO_LARGE` (a save) | "It is larger than 2 GB." |
| `FILES_CHANGED` (a save) | "The file changed while it was read. Try again once it has stopped changing." |
| `FILES_BUSY` (a save) | "The device is already sending a file. Try again when it has finished." |
| `FILES_NOT_REGULAR` (a save) | "It isn't a regular file." |
| The attachment limits (a save): `STORAGE_FULL`, `TOO_MANY_ATTACHMENTS`, `DISK_FULL`, `FILE_TOO_LARGE`, `SERVER_BUSY` | An upload's words for them |
| Out of reach (a save; Download's and Save's tooltips too) | One sentence per reason, about the files alone: "This session is archived, so its files can't be read.", "The session's folder isn't ready, so its files can't be read.", "The session's device is offline, so its files can't be read." |
| `FILES_DEVICE_OFFLINE`, `FILES_SESSION_ARCHIVED`, `FILES_FOLDER_NOT_READY`; unavailable without a reason | The top row's line |
| `INTERNAL` (a device's I/O failure too), anything else | The general words |

The preview's HTTP refusals carry the same reasons in `Circus-Error-Reason`
(400, 403, 404, 409, 429, 503); the reason, not the status, decides what is
said.


Paths are content: the tree's names and a file's directory show to
everyone, the absolute directory of a file outside the working directory
too (the user asked for that file). The working directory's absolute path
shows only in the top row's tooltip. A failure is said by its reason in the UI's own words
(`files.reasons.*`); the server's message shows only in developer mode
(`DevOnly`).

## Checking it

- **Tests**: `src/components/files/files-tab.test.tsx` (the card and why
  it is disabled, the tree's names and marks, its keys and one tab stop,
  lazy reads and the spinner in a directory's own row, notes, reads again
  that keep the tree as it is, out of reach while open, what is kept,
  Collapse all, links out of the working directory pressed by pointer and
  keyboard with each outcome, a link listed without its target, what is
  kept of them, a change found by a re-read, Search turning the search row
  on,
  Refresh through the tab's menu, reading again by itself only
  while the device or the session can't be reached (not after a timeout or
  a busy server), a directory, a link or a file that timed out left out of
  a turn's end, the tab selected again and a reload, each kind of
  file's tab, a file's text searched, and Show in Files: with the Files
  tab open and not open, a deep path, a path through link folders, a
  directory that fails, and disabled for a file outside the working
  directory), `file-take.test.tsx` (Save as attachment and Download: their
  place in the header from the first render, every kind of file, each
  disabled reason, one save per device, a save across tab switches and
  its tab closed, the notice and its action, each failure's words with the
  server's only in developer mode; the menu's items by kind; Open in
  terminal: the directory asked for, a start that failed and tried again,
  disabled with the card's reason), `file-menu.test.tsx` (a row's menu by a right click and the
  keys, nothing changed in the tree, focus back, the top row's and a
  result's menu, copying, inserting in the composer at the caret, disabled
  with the composer's reason, focus back where it was for a menu the
  pointer opened, a failed copy's notice, one space on each side of an
  inserted path), `src/lib/clipboard.test.ts` (the copy command, then the
  Clipboard API), `src/lib/text-paths.test.ts` (what counts
  as a path in prose and in output, a diff's `a/` and `b/`, the line
  suffixes, what is refused, time linear in a run's length, a whole string
  as one path and commands that aren't, what inline code links by: dotted
  API names, bare file names and paths whose last segment has no
  extension (branches, media types, routes) not, those still found by the
  ⌘/Ctrl rule),
  `src/lib/terminal-paths.test.ts` (a terminal line's paths by its cells,
  a wrapped line's rows joined and its cells mapped row by row),
  `src/components/session/text-path-links.test.tsx` (a ⌘/Ctrl+click in
  prose, a Bash and a Grep card's output, a plain click and a press left
  alone, a link's own click, nothing added to the text),
  `src/components/files/code-paths.test.tsx` (which inline code is marked,
  dotted API names, a bare file name and paths without a file's name at
  their end not, the bare name keeping
  Ctrl+click and its hint, the same element kept as a streaming span
  becomes a path and stops being one, a plain click and Enter open at the line, a
  press that selects text opens nothing, a click inside a selection found
  there opens, a press doesn't focus it, Ctrl+click opens it once without
  the hint, prose, a command and a tool's output keep Ctrl+click, no
  message renders again when the panel changes),
  `src/components/session/tool-file.test.tsx` also for a card's file opened
  at a line,
  `src/components/files/files-search.test.tsx` (the search: on and off
  and focus, the wait and a newer search aborting the older call, a
  superseded answer, the highlight of terms and of UTF-16 ranges, the
  keys from the field, each state, what is kept, the × (when it shows,
  what pressing it and emptying the field by hand forget, a late answer
  of an aborted call), and a file's tab opened
  at a line: where it scrolls, the mark, a tab already open, a line past
  what is shown, Markdown's source),
  `src/components/session/tool-file.test.tsx` (a card's name opens or
  selects the tab without toggling the card, the keyboard, a group's row,
  Codex's paths), `src/api/session-files.test.ts`
  (one tab per file: inside relative, outside absolute, `..` and repeated
  slashes), `src/lib/tab-panel.test.ts` (the tabs and their storage,
  absolute paths, a file's path bound, the links found out), `src/components/files/files-text.test.ts` (each reason's
  words), `src/components/files/use-session-files.test.ts` (the queue of
  reads, a canceled one giving its place back), `src/api/connect/session-files.test.ts` (the listing over
  Connect, a link's kind and target), `src/api/mock/session-files.test.ts` (the mock, its searches against the interface's rules) and
  `src/api/library-http.test.ts` (the preview's size).
- **The states panel**: the entry `tabs.files`: the tree collapsed,
  expanded deep, a directory that fails, one cut short, an empty one, each
  kind of file's tab (Markdown, code, cut text, image, no preview, gone),
  the tab's menu with Refresh on top (`menu`),
  links out of the working directory not found out yet (`linkOut`), one
  opened as a folder with a link in it (`linkDirectory`), one opened as a
  file (`linkFile`), links that fail (`linkFailed`), the card disabled for
  each reason, the device going offline while open, a re-read timing out and the server going out of reach while open (`timeoutOpen`, `unreachableOpen`), a file opened from a
  tool card, a file outside the working directory, long names, a file's
  text searched with its matches marked (`find`), in the narrowest panel
  (`findNarrow`), a file's row shown from its tab by Show in Files
  (`showInFiles`), the search on (`search`), files by name (`searchFiles`,
  `docs claude`), more than shown (`searchFilesMore`), in the contents
  with options and a file collapsed (`searchContent`), incomplete with a
  cut line (`searchContentCut`), cleared by its × (`searchCleared`: the
  tree, the field empty and focused), none found (`searchNone`), an invalid
  pattern (`searchInvalid`), too long (`searchTooLong`), no search on the
  device (`searchUnavailable`), timed out (`searchTimeout`), a file opened
  at a line (`searchLine`) and a line past what is shown
  (`searchLinePast`), a file's menu (`rowMenu`), a folder's
  (`rowMenuDirectory`), a terminal opened in a folder (`openInTerminal`),
  Save as attachment and Download on a file without a preview (`take`), a
  save running (`saving`, the mock's `saveslow`), done with its notice
  (`saved`), failed as changed (`saveFailed`), paths in the conversation
  (a path as inline code, a command as inline code, paths in prose and in
  a code block) with one in prose opened by ⌘/Ctrl+click (`pathClick`,
  the mock's `file paths` word), the inline code's path opened by a plain
  click at its line (`pathCode`), and a phone (open it 390px wide); `tabs.terminal` has a path in
  the output opened the same way (`pathClick`).
- **Nothing jumps**: at 1280 and 390 wide, with the slow network switch,
  measure with `boundingBox()` a file's header row (its height, the
  buttons at its end, the top of the content) before and after the file
  loads, the top row's two buttons and its height before and after the top
  loads, while a re-read runs and while the out-of-reach line comes, the
  rows above a directory and its own row while it is first read, the rows
  above and below a link and its own row while it is found out (as a
  folder, and as a failure), the new tab's cards and the line under them
  with each reason and with none, a tool card's title row (and a
  group's row of one call) before and after its name is pointed at and
  focused, and a file's header (Show in Files among its buttons) before
  and after the file loads and its find box opens and closes, and while a
  save runs and after it ends (at 390 wide too, where the folder gives way
  first, then the size, then the name, and the five buttons never
  overlap). Show in
  Files with a long listing above the file: its row ends in view. The
  top row and its buttons with search off and on, the search row in every
  state, and the first result row while a newer search runs; the field,
  the mode switch and the options with the slot at the field's end empty,
  with the spinner and with the ×, and the first result row as they
  swap; the × is what a click at its centre hits. A tree row
  and the rows around it before and while its menu is open, a tool card's
  title row before and while its name is pointed at, and a paragraph with
  a path (its box and its neighbours') before and while ⌘/Ctrl is held
  over the path. An inline code that is a path (`pathClick`, at 1280 wide,
  English and Chinese): its box, the next word's and the following
  blocks' tops at rest, pointed at, and with its classes and attributes
  taken off (as any inline code), all the same; screenshots at a device
  scale of 2 of it at rest, pointed at and focused, light and dark.
