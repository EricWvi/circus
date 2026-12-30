# Files

English | [中文](files.zh.md)

Part of [Design rules](../design.md).

A main session's page can show the session's working directory on its
device as a tree, and its files read only, as tabs of the session's
[tab panel](tab-panel.md): the Files tab and a tab per file, opened from
it or from a tool card that names the file. Nothing watches the device:
what a tab shows is read when it is shown, and again on the occasions
below. An agent's page has no Files tab and no file tabs. Editing,
searching by name, opening paths written in prose, git status and
downloading a device's file are not part of it.

The interface is `SessionFileService.ListSessionFiles` of
`proto/circus/v1/session_file.proto` for a directory's listing, and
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
  against the server: the listing over Connect (a kind this client doesn't
  know reads as "other"), the preview over HTTP (`fetchSessionFilePreview`
  in [src/api/library-http.ts](../../src/api/library-http.ts)).
- [src/api/mock/session-files.ts](../../src/api/mock/session-files.ts): the
  mock (see [Files in the mock](../mock/files.md)).
- [src/components/files/](../../src/components/files/): the tree
  (`files-tab.tsx`), a file's tab (`file-tab.tsx`), the reads
  (`use-session-files.ts`), the words for failures (`files-text.ts`),
  what the session page tells the tabs (`files-context.tsx`: the session,
  its directory's path, what keeps its files out of reach, and its turns'
  ends), and how a tool card opens its file (`open-file.ts`).
- [src/components/session/tool-file.tsx](../../src/components/session/tool-file.tsx):
  a file's name in a tool card, which opens it.

## The Files tab

- **Opening it**: the new tab's "Files" card, between "Terminal" and
  "Attachments". A session has one Files tab at most; the card selects it
  when it is there. The card is disabled while the session is archived,
  its folder isn't ready, or its device is offline; the line under the
  cards says why (see [Kinds of tab](tab-panel.md#kinds-of-tab)).
- **The top row**: the working directory's name (its last component), the
  whole path in its tooltip and only there, then two buttons: Search and,
  at the row's end, Collapse all. It is as high as a preview's header.
  While the top is first read, its icon is a spinner. There is no Refresh
  button: Refresh is in the tab's menu (see [Reading again](#reading-again)).
- **Search** ("Search files", a magnifier) is not built yet: it looks like
  any button, and pressing it does nothing.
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

## A file's tab

### What opens one

- **The tree**: pressing a file, or a link that turns out to lead to one.
- **A tool card**, on a main session's page: the file's name in the title
  row of Claude's Read, Edit, Write and NotebookEdit cards (`file_path`,
  `notebook_path`: in a card's own title the path as the title shows it,
  in a group's row of one call the name, "Read main.go", with the whole
  path on hover), and each path of a Codex file change (the title of a
  change of one file, each changed file's path in the card, and the file
  a move went to). Not Grep, Glob or Bash, not paths in prose, and not a
  Windows path (`C:\x\y.ts`, `\\host\share`, a relative path with a
  backslash). An agent's page has no file tabs: its cards are as they were.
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
directory for a file outside it); Markdown's switch; Wrap lines. No
Refresh button (Refresh is in the tab's menu), no Download and no
Library action.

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
  read before at once);
- when a turn of the session ends;
- on Refresh, the first item of the tab's menu (see [A tab's
  menu](tab-panel.md#a-tabs-menu)), which reads everything the tab shows,
  what timed out included. It acts on the tab the menu was opened on,
  which need not be the selected one, and doesn't select it. A tab not
  shown reads again when it is next selected anyway; Refresh on it lets go
  of what it keeps as timed out, so that showing reads everything;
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
the top row's line ("The device didn't answer in time. What's shown is as
it was last read.", which promises no read of its own); a directory or
file never read that fails so says it
where it is, with "Try again". A failure of its own (gone, no longer a
directory, not allowed) takes the place of what it showed.

## Out of reach

When the device goes offline, the session is archived, its folder stops
being ready, or the server can't be reached, while a Files or a file tab
is open, what was read stays readable and one line in the tab's top row
says the present state, in the terminal's pattern ("The device is
offline. What's shown is read again when it reconnects."). It stands
between the title and the buttons, which don't move; cut short, its whole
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
  kept of them, a change found by a re-read, Search doing nothing,
  Refresh through the tab's menu, reading again by itself only
  while the device or the session can't be reached (not after a timeout or
  a busy server), a directory, a link or a file that timed out left out of
  a turn's end, the tab selected again and a reload, and each kind of
  file's tab),
  `src/components/session/tool-file.test.tsx` (a card's name opens or
  selects the tab without toggling the card, the keyboard, a group's row,
  Codex's paths, an agent's page unchanged), `src/api/session-files.test.ts`
  (one tab per file: inside relative, outside absolute, `..` and repeated
  slashes), `src/lib/tab-panel.test.ts` (the tabs and their storage,
  absolute paths, a file's path bound, the links found out), `src/components/files/files-text.test.ts` (each reason's
  words), `src/components/files/use-session-files.test.ts` (the queue of
  reads, a canceled one giving its place back), `src/api/connect/session-files.test.ts` (the listing over
  Connect, a link's kind and target), `src/api/mock/session-files.test.ts` (the mock) and
  `src/api/library-http.test.ts` (the preview's size).
- **The states panel**: the entry `tabs.files`: the tree collapsed,
  expanded deep, a directory that fails, one cut short, an empty one, each
  kind of file's tab (Markdown, code, cut text, image, no preview, gone),
  the tab's menu with Refresh on top (`menu`),
  links out of the working directory not found out yet (`linkOut`), one
  opened as a folder with a link in it (`linkDirectory`), one opened as a
  file (`linkFile`), links that fail (`linkFailed`), the card disabled for
  each reason, the device going offline while open, a file opened from a
  tool card, a file outside the working directory, long names, and a phone
  (open it 390px wide).
- **Nothing jumps**: at 1280 and 390 wide, with the slow network switch,
  measure with `boundingBox()` a file's header row (its height, the
  buttons at its end, the top of the content) before and after the file
  loads, the top row's two buttons and its height before and after the top
  loads, while a re-read runs and while the out-of-reach line comes, the
  rows above a directory and its own row while it is first read, the rows
  above and below a link and its own row while it is found out (as a
  folder, and as a failure), the new tab's cards and the line under them
  with each reason and with none, and a tool card's title row (and a
  group's row of one call) before and after its name is pointed at and
  focused.
