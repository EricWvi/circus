# Changes

English | [中文](changes.zh.md)

Part of [Design rules](../design.md).

A main session's page (and the new session page, for its draft) can show
what changed in the Git repository that holds the session's working
directory, modelled on VS Code's source control panel: the Changes tab,
and a tab per changed file and side with its diff. This first step only
reads: nothing stages, unstages, discards, commits, fetches, pulls, pushes
or makes a branch, and no control for them is there, disabled or not. The
components leave room for them (see [Room for the writes](#room-for-the-writes)).
Nothing watches the device: what a tab shows is read when it is shown, and
again on the Files tab's occasions (see [Reading again](#reading-again)).
An agent's dialog has neither tab.

The interface is `SessionGitService` of
`proto/circus/v1/session_git.proto`: `GetSessionGitStatus` (with
`summary_only` for the card) and `GetSessionGitDiff`. Its comments are the
contract; the backend's side is in
[docs/features/git.md](../../../docs/features/git.md). Paths are relative
to the repository's root; the status says where the session's working
directory is inside it (`working_directory`). In the Web UI:

- [src/api/session-git.ts](../../src/api/session-git.ts): the refusals'
  reasons (`GIT_*`), the groups and sides, and the paths a file is given as;
  `SessionGitService` and the types in
  [src/api/types.ts](../../src/api/types.ts).
- [src/api/connect/session-git.ts](../../src/api/connect/session-git.ts):
  the client over Connect (an enum value it doesn't know reads as "other").
- [src/api/mock/session-git.ts](../../src/api/mock/session-git.ts) and
  `session-git-demo.ts`: the mock (see [Git in the mock](../mock/git.md)).
- [src/components/changes/](../../src/components/changes/): the tab
  (`changes-tab.tsx`), what it lists (`changes-model.ts`), a row's menu
  (`changes-menu.tsx`) and the paths it gives (`changes-paths.ts`), the card
  (`changes-card.tsx`, `changes-card-state.ts`), the reads
  (`use-session-git.ts`), the words (`changes-text.ts`) and what is said of
  a refused repository (`unsafe-repository.tsx`), a diff's tab
  (`diff-tab.tsx`) and its editors (`diff-view.tsx`, loaded on demand, with
  `hunk-changes.ts`; the two sides sideways in `side-scroll.ts`).

## The card

- **Where**: the new tab's "Changes" card, right after "Files", wherever
  the new tab's group shows (a session's panel in split and full view, the
  new session page above its composer, its "+" tabs, the phone's sheet).
  A panel has one Changes tab at most; the card selects it when it is there.
- **The count**: while the cards are on screen, the card reads the
  repository's counts (`summary_only`: no file listed). The number of
  changed files (conflicts, staged and unstaged together) stands at its top
  right, drawn as the issues card's count, nothing at zero. It takes none
  of the card's room: nothing moves when it comes. The Changes tab's own
  read of the status updates it too.
- **Disabled** for the Files card's reasons (the session archived, its
  folder not ready, its device offline, and on the new session page no
  location or no model), in the same words on the line under the cards, and
  for its own: the folder in no repository ("The session's folder isn't in
  a Git repository."), no git on the device, or Git refusing the
  repository because it belongs to another user on the device, a sentence
  that gives the command that trusts it in the code font, to select whole
  (see [When it can't be read](#when-it-cant-be-read)). Its own reason
  follows the Terminal card's own, as a sentence of its own. On the new session page
  before its draft there is no session to read: the card is there, with no
  count, and makes the draft as Files does.

## The Changes tab

From the top:

- **The branch line**, as high as a preview's header: the branch's name, or
  a detached head's commit (its first 7 characters, "(detached)"); with an
  upstream, the commits ahead (↑) and behind (↓) in the code font, nothing
  for zero, said in words with the upstream's name in the tooltip. While the
  status is first read its icon is a spinner. At its end, the "List | Tree"
  switch (`SegmentedSwitch`), there while files are listed, its choice kept
  with the tab, and then Refresh: the switch has no row of its own. Fetch,
  pull, push and a new branch aren't here: they are the History tab's. When the repository can't be read, the Files tab's
  line takes the room after the branch (see [When it can't be read](#when-it-cant-be-read)).
- **The state line**, only while a merge, rebase, cherry-pick, revert,
  bisect or patches are under way, or files are in conflict: one plain
  sentence each for what is under way, how many files are in conflict, and
  that it is finished in a terminal or by the agent.
- **The groups**: "Merge Changes", "Staged Changes", "Changes", in that
  order, absent when empty; each header has a chevron, its title and its
  count (the status's counts, also when the list is cut), and collapses.
- **Rows**, 28px as the Files tree's, one line each: the file's icon (the
  Files tree's), its name, and in the list its directory muted after it; at
  its end the letter, VS Code's (M, A, D, R, C, T, U untracked, ! in
  conflict), in a color per kind (`--git-*` in `index.css`, VS Code's light
  and dark colors), its kind in words in its tooltip (a conflict's kind too).
  A renamed or copied file shows where it came from (`← old/path`); a
  deleted file's name is struck through. Name and directory share the row's
  middle, the directory giving way first; nothing wraps.
- **The tree** groups each group's files by directory, directories first,
  then files, each by name; a directory whose only child is a directory is
  one row with both names (VS Code's compact folders). Directories collapse.
- **The whole repository** is listed, not only what is under the working
  directory.
- **Cut at 5000**: when the device listed fewer files than changed, a line
  under the groups says how many are shown of how many.
- **Only the rows near what is in view are in the page**: each row stands
  at its place (its index times 1.75rem, 28px at the Medium interface size,
  and 0.25rem above each group's header), in a list as tall as all its rows,
  and only those within 20 rows of what is in view are drawn, with the row
  that has focus wherever it is. So no row moves as others come and go, and
  5000 rows cost what 60 do. The rows for where the list has scrolled to
  are drawn in the scroll event itself (`flushSync`), before the frame is
  painted, so a fast drag of the thumb never shows an empty list. What the
  rows are depends only on the status, the layout and what is collapsed;
  which row has focus is worked out apart, so moving it redraws two rows.
  Each row tells screen readers its place among its siblings
  (`aria-posinset`, `aria-setsize`). The browser's find in page finds only
  the rows drawn.
- **Nothing changed**: the branch line and one sentence, "No changes".

### Rows, keys and the menu

- **Pressing a row** opens its diff in a tab of its own: a staged file's
  staged change, any other's working tree's (a conflict's too). Pressing it
  again selects that tab.
- **The keyboard**: the rows (group headers, directories, files) are one
  WAI-ARIA tree with one tab stop, as the Files tree: Up and Down, Home and
  End, Page Up and Page Down (as many rows as show, less one), Right opens a
  collapsed group or directory (then goes to its first child), Left
  collapses it (or goes to its parent), Enter opens a file or toggles a
  group or directory. A row a key moves to that isn't drawn is scrolled into
  view, as little as it takes, and takes focus once drawn. The context-menu
  key or Shift+F10 opens a file's menu.
- **A file's menu** (a right click, a long press, the keys above), the app's
  menu component, one for all rows as the Files tab's: "Insert path into
  message" (disabled with the composer's words where it can't be typed in),
  "Copy path" (the absolute path on the device), "Open changes", and "Open
  file" (the single-file tab; absent for a file gone from the working tree
  or a submodule). Opening it moves nothing; the choice runs once it has
  closed.
- **The paths** given to the composer and to a file's tab are as the Files
  tab gives them: relative to the session's working directory for a file
  inside it, the absolute path (the repository's root joined with it) for a
  file outside it, as a preview takes a path outside the root.

### What is kept

With the tab (`ChangesViewState` in `lib/tab-panel.ts`, bounded): the
layout, what is collapsed (groups and directories), the row that has the
list's focus and the scroll, kept a moment after they change and when the
tab goes. A diff's tab keeps its file, side, the layout the user chose and
whether it wraps long lines (inline).

## Reading again

As the Files tab (`files-freshness.ts`): when a turn of the session ends,
when the tab is shown again if a turn ran meanwhile or the session has a
terminal, when what keeps the files out of reach goes, every 10 seconds
while the device or the server can't be reached, and on Refresh (the
button, and the tab's menu, which on a tab not shown makes its next
showing read again). Refresh marks everything read of the repository
(diffs too) as old: what is shown reads at once, the rest when shown.
While it reads again the list stays as it is: no spinner, no flash; the
selection, the scroll and what is collapsed stay. A row whose change went
just goes, and the row now in its place takes the focus it had. The
repository's reads take the page's device read slots, as the Files
tab's do (`limited`), and a busy server is tried again the same way.

## When it can't be read

The whole-block lines the Files tab uses: the line in the branch line's
row (`UnavailableLine`) says why, and the body says it can't be read now.
The Files tab's words for the same causes (archived, the folder, offline,
the server out of reach, a re-read timed out or busy), and Git's own: "Not
in a Git repository.", "The device doesn't have Git." and "Git refuses to
read this repository."; outside a repository the body says so in a
sentence of its own.

Git refuses a repository that belongs to another user on the device
(`GIT_UNSAFE_REPOSITORY`, on either read). Then the body, in place of
anything read before, says so and gives the command that trusts it, to run
on the device as the user the daemon runs as, in a block to select or copy
(`CommandBlock`, the command broken between words where it is too long,
never inside an option): `git config --global --add safe.directory` and
the session's working directory, quoted for a shell where it has to be.
That is the repository's top folder unless the session starts below it,
where Git wants the top folder instead, and the server doesn't say which
for a refused repository: a sentence after the command says to use the
larger repository's top folder then, which Git's own message names when
a Git command is run in a terminal there. It is shown to everyone. Nothing
reads it again by itself; Refresh does. Any other failure:
"Couldn't read the changes.", the reason in the UI's words (the server's
own only in developer mode), and "Try again".

## A diff's tab

One per file and side; its title is the file's name and the side in words
("main.ts (staged)", "main.ts (working tree)"), its icon the file's.

- **The header**, a preview's (`PreviewHeader`): the name, its directory in
  the repository, where a renamed or copied file came from, then, inline
  only, Wrap lines, then Find (their room kept while the diff is first
  read), the "Side by side | Inline" switch, previous and next change, and
  "Open file" (disabled where there is no file to open). They are there
  from the start: nothing moves as the diff comes. Wrap lines comes and
  goes with the layout as the first of the row's controls, which stand at
  its end, so none of the others moves when it does.
- **The comparison** is CodeMirror's merge package (`@codemirror/merge`):
  `MergeView` side by side, `unifiedMergeView` inline, with the code views'
  theme, fonts, line numbers, drawn scrollbars and find box, read only. The
  changed lines and text take their colors from `--code-deleted` and
  `--code-inserted`. Unchanged stretches are collapsed as the package does
  it ("25 unchanged lines", in the interface's language), and open when
  pressed. Both sides' line numbers are as wide as the longer file's, so
  their text is as wide too.
- **Scrolling**: up and down, the two sides move together in the preview's
  body (the editors grow to their text). Sideways, long lines don't wrap
  by default, and the two sides move together too: one bar over the bottom
  of what is in view (`position: sticky` with a negative margin, so it
  takes no room: the last line ends above it), as wide as both sides,
  reaches as far as the wider side scrolls, and is there only while a side
  is wider than its view. Its thumb is drawn as every other box's
  ([Scrollbars](scrollbars.md)): shown while it scrolls, staying while
  pointed at. A wheel or a trackpad sideways over either side (or Shift and
  a wheel) moves it, and each side follows as far as its own text goes.
  The editors still scroll sideways by themselves, without thumbs of their
  own (`data-scrollbar-x="none"`): the cursor, a find match, previous and
  next change to where a change first differs when that is off to a side,
  a selection dragged past the edge, a finger; each takes the bar and the
  other side along. A collapsed stretch's words stay in view while the
  text is scrolled sideways: the stretch spans what shows, right of the
  gutter.
- **Wrap lines**, the file tab's toggle, inline only (on a phone too): off
  at first, kept with the tab. On, long lines wrap and the sideways bar
  goes; the switch is made in place, the first line in view staying first.
  Side by side never wraps, and has no Wrap lines: lines that belong
  together must stay on one row, and the package's spacers can't keep
  them there once they wrap to different numbers of rows on the two sides.
  Switching to side by side and back to inline finds the choice as it was.
- **Side by side or inline**: side by side when the tab is at least 720px
  wide, inline when narrower, following the tab's own width as it changes,
  until the user chooses with the switch; that choice stays with the tab.
  On a phone it is always inline and there is no switch.
- **The hunks** are the server's: previous and next change move between
  them (the new side's first line of each), around the ends. What the
  package marks is worked out inside them (`hunkChanges`, the package's
  diff of each hunk's lines through its `diffConfig.override`), so no mark
  stands outside a hunk; on the demo's files the package's own diff marks
  the same lines. A side with no lines starts at the line before, as git
  writes it (`@@ -2,0 +3 @@`: after line 2).
- **Line endings**: CodeMirror reads `\r\n` and `\n` alike, so two sides
  that differ only in their line endings show as one unchanged text. The
  note over the diff says so, with the two styles ("Only the line endings
  changed: CRLF → LF."; "mixed" for a text with both), and there is nothing
  to step through: previous and next change are disabled. Whenever the two
  texts are the same once their line endings are read alike and differ as
  stored, it is "only the line endings"; two mixed texts, some lines moving
  from one style to the other, name no style ("Only the line endings
  changed."). When more
  changed too, the note says "The line endings changed too: CRLF → LF.",
  and as the server's hunks then hold every line, previous and next change
  step through the package's own changes instead. A lone `\r` inside a
  line is left as CodeMirror reads it.
- **Find**: the find box of the code views, over the body; it searches both
  sides (inline, the new side only: the old lines are widgets there),
  marks the matches in the editors, and opens a collapsed stretch a match is
  in, on both sides.
- **The note** over the diff says what kind of change it is where the two
  sides don't: a new file, a deleted one, an untracked one, renamed or
  copied from where, a file in conflict (the working tree's, markers and
  all, against the head's commit).
- **States**, each with its own plain sentence and no diff where there is
  none: a binary file, a file larger than 1 MB, a submodule or a link (the
  two references as text), a file with no differences left, the change gone
  (`GIT_PATH_NOT_CHANGED`, with "Close tab"), the read failing ("Try
  again"), the repository out of reach (the header's line), and the
  repository refused, with the command that trusts it as in the Changes
  tab.
- **Reading again** as the Changes tab. A new text of the same file makes
  the editors again, so what is drawn (the marks, the collapsed stretches,
  the order previous and next go in) is what a fresh open of it draws.
  What the reader had is carried across the changes between the two texts
  (the package's diff, given up for a coarser one after 100 ms): the first
  line in view stays first at the same offset where it is still there,
  with changes above it, below it or both, and the stretches they opened
  stay open where they still are. While the new editors are measured the
  body keeps its height, so the scroll isn't cut short. A switch between
  side by side and inline (the switch, or the tab crossing 720px) does the
  same. A diff that stops being one (a binary file, one too large) and
  comes back starts at the top. A tab shown again with the same texts
  finds its scroll where it was (kept in the page's memory).

### Alignment

Side by side, the package aligns the two sides with spacers: matching lines
sit on the same baseline at every scroll position, and the gutters' marks
on their lines. Measured with Playwright at browser zoom 100%, 110% and
125% and the three interface sizes, over seven scroll positions each (with a
collapsed stretch opened): every pair of matching lines in view had the
same top, bottom and first glyph's baseline (difference 0px), and every
gutter mark the same top and bottom as its line. Until the gutters were
made one width, a file of 121 lines beside one of 94 put their text 8px
apart in width; one width, a column stands at the same place on both sides
and both reach the same end when scrolled sideways.

A collapsed stretch's bar is exactly 27px tall, at every zoom and interface
size: the package sets its spacers while it still guesses a bar's height
(27px) and doesn't always measure again once it is drawn, so a bar of
another height (21.14px at 125%) left matching lines below it 5.86px apart
per bar above them at 110% and 125%. With it, over 17 cases (deletions,
insertions, 3 lines replaced by 30 and 30 by 3, CJK and emoji, long lines,
tabs, small changes, long lines of prose on one side or both) at zoom 100%,
110% and 125%, six scroll positions each, collapsed and opened, 15,291
pairs of matching lines were all on the same top (0px); and 9 of them at
the three zooms and the three interface sizes had every baseline and
gutter mark on its line.

Side by side never wraps (see Wrap lines above). Inline, nothing needs
aligning, and with Wrap lines on nothing is measured again at rest: 1 ms
of CPU in 5 s on the 1.2 MB file, and 0 to 2 ms, in 6 runs, a quarter of
the way down the small changes, where side by side used to go on
measuring its spacers by itself.

## The new session page

The Changes tab and a diff's tab use the location's folder: on the new
session page the card makes the draft first, and switching the location
names them in its question and closes them, as the Files tab and files'
tabs.

## Room for the writes

The later step adds, without a rewrite: a row's actions (`data-row-actions`
before the letter) and items of its menu, a group header's actions
(`data-group-actions`), a commit box above the groups, and a hunk's
action in the diff (the
`DiffHandle` the view gives its tab knows the editors and the hunks).

## Checking it

- Tests: `src/components/changes/changes-model.test.ts` (the groups, the
  tree's folding, the letters, the row that keeps focus, the paths inside
  and outside the working directory), `changes-tab.test.tsx` (the card's
  count and reasons, the command under the cards for a refused repository,
  the branch and state lines, list and tree, a row's diff one per file and
  side, the keys, the menu's paths, reading again keeping the rows, 5000
  rows of which only those near the view are drawn, 20 past it, the room
  above each group's header, walked with End, Home and the Page keys),
  `diff-tab.test.tsx` (the width rule from exactly 720px and the kept
  choice, the phone, Wrap lines inline only, kept and switched in place and
  kept across side by side, each state, the
  refused repository, the line-ending cases in English and Chinese, mixed
  to mixed, Close tab, Open file, the editors kept for the same text, a
  changed text drawn as a fresh open of it, the first line in view kept
  with lines added above it, the two sides sideways: the bar, a wheel,
  Shift and a wheel, a side scrolling by itself), `side-scroll.test.ts`
  (each side as far as its own text goes), `hunk-changes.test.ts` (a side
  with no lines after the line before, the place and opened stretches
  carried across changes above and below), `changes-text.test.ts` (the
  refused repository's cause and its command, quoted), `line-endings.test.ts`,
  the side a conflict opens in
  `changes-model.test.ts`, `src/lib/tab-panel-changes.test.ts` (one tab per
  kind and per file and side, what they keep),
  `src/api/mock/session-git.test.ts` (every preset's groups in byte order), and in
  `src/routes/new-session-tabs.test.tsx` the card making the draft and the
  location switch naming and closing both tabs.
- The states panel's entries `tabs.changes` (the card with its count,
  without one and disabled; list, tree, a row's menu, nothing changed, no
  repository, no git, the repository refused (`unsafe`, `cardUnsafe`), a
  failing and a slow read, a merge, a rebase, a detached head, no
  upstream, ahead and behind, cut at 5000, a working directory in a
  subdirectory) and `tabs.diff` (side by side, inline, narrow, the next
  change, the find box, long lines scrolled sideways (`longLines`), wrapped
  inline (`wrap`), only the line endings changed (`lineEndings`) and them too
  (`lineEndingsToo`), and each state, `unsafe` among them). Both work
  390px wide.
- Nothing jumps: with `boundingBox()`, the card, its icon and name, the
  other cards and the line under them before and after the count comes
  (with `?mock=gitslow`); the Changes tab's rows and header before and
  after Refresh, and the switch as the layout changes; a diff's header and
  its buttons before and after the diff comes (`gitslow`) and between
  side by side and inline (Wrap lines only inline, none of the others
  moving), at 1280 and 390
  wide. With 5000 rows (`tabs.changes/many`), a key press, list ↔ tree and
  collapsing a group, from the event to the next frame painted, whether
  every drawn row stands on its place as the list scrolls, and whether the
  frame after a scroll (set in big steps, and a drag of the drawn thumb)
  has rows over all of the list's view. A list of 20 rows, at 1280 and 390
  wide, against the same rows before they were drawn only near the view:
  every row's box the same. Sideways,
  launched with classic scrollbars (`ignoreDefaultArgs:
  ["--hide-scrollbars"]`): a wheel over each side, both sides' `scrollLeft`,
  the bar's thumb over the bottom of what is in view and the last line
  ending above the bar, the collapsed stretch's words beside the gutter;
  the End key, a find match, previous and next change and a dragged
  selection far to the right, each in view. The reader's place: open every
  stretch, scroll down, then a line appended, lines inserted above, changes
  above and below at once, a switch of layout and of Wrap lines: the first
  line in view and its offset, and no stretch collapsed again. A new text
  against a fresh open of it: the collapsed stretches, the heights and the
  marks.
