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
wherever they lead, as opening the file in a shell would. A listing stays
confined: a link out of the working directory is listed as "other", and
listing through it is refused (`FILES_OUTSIDE_ROOT`). In the Web UI:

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
  whole path in its tooltip and only there, Collapse all and Refresh. It
  is as high as a preview's header. While the top is first read, its icon
  is a spinner.
- **Collapse all** collapses every expanded directory (the top's own
  listing stays), and what the tab keeps follows. It is always there, so
  Refresh never moves, and is disabled while nothing is expanded (so focus
  on it goes on to the tree's current row). The row that had the tree's
  focus goes to its top-level directory when it goes away; the tree scrolls only as far as it has to (to that row, or what
  the browser takes off past the shorter tree's end).
- **The tree**: the working directory's entries, directories first, then
  by name (the server sorts them), hidden entries included. A directory's
  children are read when it is first expanded; meanwhile the spinner
  stands in its row, in the chevron's place, so no row above it moves and
  no row is added until they are there. A link inside the working
  directory is listed as what it points to, with a link mark after its
  name. An entry that is neither a file nor a directory (a socket, a
  device, a link out of the working directory or to nothing) shows muted,
  says so in its tooltip, and doesn't open.
- **Notes under a directory**, at its children's indentation: why it
  couldn't be read, by the server's reason, with "Try again"; "Empty"; and
  on its last row, when the server cut the listing, how many entries are
  listed and that the folder has more (the server lists at most 5,000, and
  stops looking after 20,000 entries). A note isn't a tree item: its directory's row is
  described by it (`aria-describedby`).
- **Rows** are 28px high, indented by 0.75rem per level, and truncate
  their names: a deep tree doesn't scroll sideways. The tooltip of a row
  has its path.
- **Pressing** a directory expands or collapses it; pressing a file opens
  it in a tab of its own at the end of the row, or selects its tab.

### The keyboard

The tree follows the WAI-ARIA tree pattern, with one tab stop: the row
that has the tree's focus (the first one until another has).

| Key | What it does |
| --- | --- |
| Down, Up | The next or the previous row |
| Right | Expands a collapsed directory; on an expanded one, its first child |
| Left | Collapses an expanded directory; otherwise its parent |
| Home, End | The first or the last row |
| Enter | Opens a file; expands or collapses a directory |

A note's "Try again" isn't in the Tab order; collapsing and expanding a
directory reads it again too.

### What is kept

This browser keeps, with the tab (see [State per
session](tab-panel.md#state-per-session)): the directories expanded (the
200 expanded last, paths of at most 1024 characters), the row that has
the tree's focus and the scroll. They are kept a moment after they
change, and when the tab stops showing. The scroll comes back once there
are rows enough to take it.

## A file's tab

### What opens one

- **The tree**: pressing a file.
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
directory for a file outside it); Markdown's switch; Refresh. No Download
and no Library action.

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
so a Refresh of many expanded directories meets no busy server. A read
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
file's tab its file):

- when the tab is selected again (its content mounts and shows what it
  read before at once);
- when a turn of the session ends;
- on Refresh;
- when what the session page knows keeps the files out of reach goes (the
  device back online, the folder ready);
- every 10 seconds while a failed read is what says why they can't be read
  (the device offline as the server answered, the server out of reach, a
  passing failure): not while the page knows the reason itself, whose
  going away reads again, and not for an archived session.

A read again keeps what is shown until it settles, and keeps expansion,
focus and scroll: rows are keyed by their paths, so only the entries that
appeared or went move what is under them. A read again that fails for a
passing reason (`FILES_TIMEOUT`, or `FILES_BUSY` after its retries) keeps
the listing or the file shown, with the row that has focus, and says so in
the top row's line ("The device didn't answer in time. What's shown is as
it was last read."); a directory or file never read that fails so says it
where it is, with "Try again". A failure of its own (gone, no longer a
directory, not allowed) takes the place of what it showed.

## Out of reach

When the device goes offline, the session is archived, its folder stops
being ready, or the server can't be reached, while a Files or a file tab
is open, what was read stays readable and one line in the tab's top row
says the present state, in the terminal's pattern ("The device is
offline. What's shown is read again when it reconnects."). It stands
between the title and Refresh, which don't move; cut short, its whole
sentence is in its tooltip. The session page's own knowledge (the device
offline, archived, the folder) and a read refused for one of those
reasons both lead to it; so does a passing failure of a re-read while what
it read before stays shown (above). Expanding or refreshing then fails quietly into
that line, not into a note under each directory. With nothing read yet,
the tab's content says that the files (or the file) can't be read now.

## Words

| Reason | Said |
| --- | --- |
| `FILES_PATH_NOT_FOUND` | A folder: "It's no longer there."; a file: "This file isn't there." (also a preview's path through a file, such as `README.md/x`) |
| `FILES_NOT_DIRECTORY` | "It's no longer a folder." |
| `FILES_OUTSIDE_ROOT` | A listing only: "It leads out of the session's folder." |
| `FILES_INVALID_PATH` | "Its path is too long, or not one the server accepts." (a path over 4,096 bytes) |
| `FILES_NOT_REGULAR` | "It isn't a regular file." (the preview answers it as 415: no preview) |
| `FILES_PERMISSION_DENIED` | "The device's user isn't allowed to read it." |
| `FILES_TIMEOUT` | "The device didn't answer in time."; on a re-read with something shown, the top row's line |
| `FILES_BUSY` | "Too many files are being read at once. Try again in a moment."; on a re-read with something shown, the top row's line |
| `FILES_MAIN_SESSION_ONLY` | "Only a main session's files can be shown." |
| `NOT_FOUND` (the session) | "This session is gone." |
| `FILES_DEVICE_OFFLINE`, `FILES_SESSION_ARCHIVED`, `FILES_FOLDER_NOT_READY`; unavailable without a reason | The top row's line |
| `INTERNAL`, anything else | The general words |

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
  Collapse all, and each kind of file's tab),
  `src/components/session/tool-file.test.tsx` (a card's name opens or
  selects the tab without toggling the card, the keyboard, a group's row,
  Codex's paths, an agent's page unchanged), `src/api/session-files.test.ts`
  (one tab per file: inside relative, outside absolute, `..` and repeated
  slashes), `src/lib/tab-panel.test.ts` (the tabs and their storage,
  absolute paths, a file's path bound), `src/components/files/files-text.test.ts` (each reason's
  words), `src/components/files/use-session-files.test.ts` (the queue of
  reads, a canceled one giving its place back), `src/api/connect/session-files.test.ts` (the listing over
  Connect), `src/api/mock/session-files.test.ts` (the mock) and
  `src/api/library-http.test.ts` (the preview's size).
- **The states panel**: the entry `tabs.files`: the tree collapsed,
  expanded deep, a directory that fails, one cut short, an empty one, each
  kind of file's tab (Markdown, code, cut text, image, no preview, gone),
  the card disabled for each reason, the device going offline while open,
  a file opened from a tool card, a file outside the working directory,
  long names, and a phone (open it 390px wide).
- **Nothing jumps**: at 1280 and 390 wide, with the slow network switch,
  measure with `boundingBox()` a file's header row (its height, Refresh,
  the top of the content) before and after the file loads, the rows above
  a directory and its own row while it is first read, Refresh while the
  out-of-reach line comes, the new tab's cards and the line under them
  with each reason and with none, and a tool card's title row (and a
  group's row of one call) before and after its name is pointed at and
  focused.
