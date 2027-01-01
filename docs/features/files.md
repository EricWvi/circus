# Session files

English | [中文](files.zh.md)

The Files tab lets you browse a session's working directory on its device
and read its files, from the browser. It lives in the session's tab panel:
the panel of tabs on the right of a session's page, beside the conversation
(see [the tab panel](../../web/docs/design/tab-panel.md) and
[the Files tab's design](../../web/docs/design/files.md)). Browsing, previewing
and downloading leave the device files unchanged. The model can see
files you save as session attachments.

## Opening it

Show the tab panel, press "+" and choose the "Files" card. The tab shows
the working directory as a tree. Expanding a directory reads that one
level, hidden entries included. Pressing a file opens it in a tab of its
own: text is shown colored, Markdown can be shown rendered, images are
shown, and any other type says its size and that it has no preview.

Nothing watches the device. What you see is what was there when it was
read, and a file can change between the listing and opening it. The page
reads again when a turn ends and when you choose Refresh in the tab's menu
(right-click the tab); when you come back to the tab, only if a turn ran
while you were away or the session has a terminal open. Search results
are what was found when the search ran: they stay as they are when you
come back to the tab, and Enter in the field or Refresh searches again.

A main session has one Files tab. Agent sessions have none.

A file also opens in a tab of its own from the conversation:

- The file's name on a tool card (Read, Edit, Write, NotebookEdit, a Codex
  file change) opens it. A Read with a starting line, and a Codex change,
  open it at that line.
- A path written as inline code in a message (`` `src/a.ts:14` ``, or a
  dotfile such as `` `.env` ``) has a dotted underline and opens with a
  plain click. A bare file name such as `` `main.go` `` doesn't (it reads
  like a dotted API name, `` `console.log` ``), nor does a path whose file
  has no extension (`` `origin/main` `` reads like a branch).
- Any other path written in a message, in a command's output or in a
  terminal opens when you click it while holding ⌘ (macOS) or Ctrl. It
  looks like the text around it until the key is held. In a message a bare file name
  such as `main.go` counts as a path; in output and terminals only text
  with a `/` in it does. A relative path is taken from the session's
  working directory, also after a `cd` in a command or a shell, and
  `path:12` opens at line 12.

In a file's tab, "Show in Files" selects the Files tab and reveals the file
in the tree. ⌘F or Ctrl+F (or "Find" in the tab's header) searches the
text the tab shows.

Right-click a row of the tree (or long-press it) for its menu: insert its
path into the message you are writing, copy the path, download a file or
save it as an attachment, and open a terminal in a directory.

## What can be read

A draft is a main session that holds tabs before the first message.
You can read files on a draft under the same conditions as on an ordinary
session. After a move, new requests use the new device and directory.

The tree starts at the session's working directory, the directory a new
[terminal](terminal.md) starts in. Changing directory in a shell doesn't
change it. You can follow a symbolic link in the tree to a directory or
file outside that root.

The device daemon, the circus program that runs on each device, does the
reading. You can preview any regular file on the device that the operating
system user running the daemon can read. A preview follows symbolic links
wherever they lead, just as a shell would.

This is the same for local and remote sessions. The control plane looks up
the session's device and directory for each request, holds a preview in
memory only while it answers, and keeps no copy of the preview.

Files can be read when:

- you own the session, and it is a main session that isn't archived;
- the session's directory is ready (a project's default directory may
  still be being prepared on the device);
- the device is online, and its daemon is recent enough to answer.

A link that leads outside the working directory shows up as a link.
Press it to expand the directory or open the file it points to. The
daemon can tell from the link's text when it leads outside. It waits
until you press the link to look there, so a network drive that stops
responding won't keep you from seeing the rest of the directory.

- In a directory outside the working directory, every symbolic link
  waits for you to press it.
- A link that stays inside shows as a directory or file, marked as a
  link. If the working directory itself is reached through a link (as
  `/tmp` is on macOS), an absolute link can use either the session's
  path to the root or its resolved path.
- Broken or looping links inside the working directory show as another
  kind, as do sockets, devices and FIFOs. Only regular files have previews.

## Downloading or saving a file

You can download a whole file in the browser or save it as a
[session attachment](library-attachment.md), from the buttons in the
file's tab or from its row's menu in the tree. A save tells you when it
has finished, with a link to the session's attachments. Both follow the same paths
and links as previews, including links outside the working directory.
You can take readable regular files up to 2 GiB, including binary files
and images too large to preview. Linux procfs and sysfs files have a
64 MiB limit because the daemon first makes a temporary copy to measure
their size. Directories and special files are refused.

A download keeps no copy on the control plane. Every save creates a new
user attachment, even if the session already has one with the same name.
The name comes from the end of the selected path and can contain up to
255 UTF-8 bytes and no control characters. Each save counts against your
storage quota and the session's limit of 1,000 attachments.

Each device connection has two attachment transfer slots. The browser
can use one at a time for a download or save. The worker can use both.
When a browser transfer is running or both slots are in use, another
browser request returns `FILES_BUSY` immediately. Worker transfers wait
in order when both slots are in use.

Files travel in chunks of up to 192 KiB. A transfer stops after 60 seconds
without progress. If the open file changes size or modification time
during the read, the save fails with `FILES_CHANGED` and creates no
attachment. A download already in progress breaks off. Retry once the
file has stopped changing.

## Searching

Search by name or content from the Files tab: press the magnifier in its
top row, type, and switch between "Files" and "Content". Pressing a
content result opens the file at that line. The × at the end of the field
clears the search and its results, and shows the tree again. Both searches start at the
session's working directory and include hidden files in all subdirectories.
They skip symbolic links and `.git` directories. Both respect `.ignore`,
`.gitignore` and global Git excludes, even outside Git repositories.
Content search skips binary files. Results use relative paths of up to
4096 UTF-8 bytes. Search text cannot contain line breaks or NUL.

- **Names.** Enter one or more terms separated by whitespace, up to 256
  UTF-8 bytes in all. Each term must occur somewhere in the path, ignoring
  case. For example, `docs claude` finds `docs/agents/claude-code.md`.
  The first 200 results favor more terms in the file name, then terms in
  the order typed, then shorter paths in bytes, then path byte order.
  The daemon stops listing at 100,000 files or 8 MiB of paths per root.
  It reuses listings for five seconds and keeps up to four roots.
- **Contents.** Enter 1–1024 UTF-8 bytes. The default is literal and
  case-insensitive. You can match case, match whole words or use a regular
  expression. Results are sorted by path, up to 200 files and 2,000
  matching lines in all. Each line shows up to 512 UTF-8 bytes around
  the first match. A very long match can itself be cut. The link allows
  up to 8,189 files, lines and highlight ranges combined. The daemon
  skips individual ripgrep JSON records over 8 MiB, marks the result as
  truncated and continues searching.

Starting either search stops the previous search in that session. The
daemon returns partial results when a limit cuts the search short or
after 30 seconds. An unreadable subdirectory alone does not mark the
result as truncated. The control plane waits up to 35 seconds.

CLI releases include ripgrep 16.0.0. On first use the daemon installs it
in its state directory. Development builds look for `circus-rg` beside
`circus`, then `rg` on `PATH`. Without either, search is unavailable.

## Limits

- **Paths** are relative to the root. The empty path is the root. Previews,
  downloads and saves also accept absolute paths starting with `/`. Either form
  takes at most 4096 bytes of UTF-8. Names are separated by `/`, with no
  repeated or trailing slash, no NUL and no `.` or `..` component.
- **Listings**: the daemon reads at most 20,000 entries of a directory and
  skips names that aren't valid UTF-8. It sorts directories first, then
  the rest, each by name in byte order, and returns the first 5,000. When
  it stopped reading at 20,000 or left entries out, the listing says it is
  cut.
- **Link text** takes up to 4096 bytes per link and 2 MiB per listing.
  In the order shown, the daemon skips text that isn't valid UTF-8 or
  won't fit in the space left. You can still open the link.
- **Previews** follow the [Library](library-attachment.md)'s rules. PNG,
  JPEG, GIF and WebP images are shown up to 20 MiB and SVG up to 5 MiB; a
  larger image answers HTTP 413. Any other file is shown as text, its
  first 1 MiB at most, without a character cut in half at the end. Text
  that isn't valid UTF-8 or holds a NUL answers HTTP 415.
- **How much is read**: the daemon checks a file's kind and size before
  reading it. It reads up to 12 bytes to recognize a bitmap format, and up
  to the first 1 MiB of anything else to look for an SVG root; the rest is
  sent only for an image within its limit. The control plane checks that
  text is valid. If the file gets shorter while it is read (an editor
  saving it, for example), the daemon checks its size again and reads once
  more from the start. For Linux virtual files in `/proc` and `/sys`, the
  daemon counts the bytes it reads, up to one byte past the preview limit
  so it can tell when the file is too large.
- **Listings and previews** share four slots on the device. Previews and
  listings that follow a link outside the working directory can use at
  most three between them. If a file system stops responding, a timed-out
  request keeps its slot until the operation returns.
- **Listing and preview times.** The device has five seconds for its file system work. A
  preview travels in chunks of up to 192 KiB, and the device has five
  seconds to write each one to its link. The control plane waits ten
  seconds for a listing or for a preview's first chunk; after that, each
  valid chunk gives the next one ten seconds, up to five minutes for the
  whole preview. A request fails if the device disconnects, and isn't
  repeated when it reconnects.

## Where it is in the documents

The messages are in the [Web API](../web-api.md#session-files) and the
[daemon link](../wire/daemon-link.md#session-files).
