# Interactive terminals

English | [中文](terminal.zh.md)

A terminal is an interactive shell on a session's device that you use from
the browser. It lives in the session's tab panel: the panel of tabs on the
right of a session's page, beside the conversation, which also shows
attachments, Library files and [the session's working directory](files.md) (see
[the tab panel](../../web/docs/design/tab-panel.md)). Only you use a
terminal. The model never sees one.

## Opening a terminal

Show the tab panel with the button at the right end of the session's title
row, or with Ctrl+`. Press "+" to open a new tab, and choose the
"Terminal" card. The tab shows "Starting" until the shell runs, then
becomes the terminal. A terminal opened this way starts in the session's
working directory.

In the [Files tree](files.md), choose "Open in terminal" on a directory
to start a new shell there. The device follows symbolic links, including
links outside the working directory. If the directory has disappeared or
the daemon user can't enter it, the tab shows the startup error.

The shell is your login shell: the one your user account names in the
system's user database (`/etc/passwd` or its equivalent on Linux, the
directory service on macOS). When the account names none, it is `$SHELL`,
and failing that `/bin/sh`. It starts as a login shell, so it reads your
login profile. It runs on the session's device as the operating system
user that runs circus there.

The device daemon, the circus program that runs on each device, starts the
shell. This is the same for local and remote sessions: a terminal never
runs through the worker that runs the session's agent. The shell gets the
daemon's environment, plus `TERM=xterm-256color` and
`COLORTERM=truecolor`. When the environment sets no locale (`LANG`,
`LC_ALL` or `LC_CTYPE`), it also gets `LANG=en_US.UTF-8`.

From then on the shell is independent. Changing its directory affects
neither the agent nor the session's other terminals.

A main session can have up to 8 terminals. This includes a draft, the main
session that holds tabs before the first message. Its terminals keep running
when it becomes an ordinary session.

Agent sessions have no terminals. An agent appears in a dialog over its
main session's page, without tabs.

The "Terminal" card is disabled, with one line under the cards saying why,
when:

- the session is archived;
- the session's directory isn't ready yet (for example, the project's
  default directory is still being prepared on the device);
- the session's device is offline;
- the session already has 8 terminals;
- the page can't reach the terminal service (its connection never opened;
  a proxy may be blocking WebSockets).

If the shell doesn't start, the tab says why, in the device's own words
when it gave any, and offers "Try again". The device gives up on a shell
that hasn't started within 10 seconds.

The tab's title is the title the shell or a program sets, with the
standard terminal escape sequences for a window title (OSC 0 or OSC 2).
Until one is set, the tab shows the shell's name, such as `zsh`.

Almost every key goes to the program, Escape and Tab included. Two
exceptions matter most:

- On Windows and Linux, Ctrl+C with text selected copies the text and sends
  nothing. Without a selection it interrupts the program as usual. On
  macOS, ⌘C copies and Ctrl+C always interrupts.
- Ctrl+` shows and hides the tab panel from anywhere, the terminal
  included. Because Tab and Escape belong to the program, this is also how
  you leave the terminal with the keyboard. In the full view (the panel
  across the whole page) Ctrl+` does nothing; there Ctrl+Shift+` moves you
  to the terminal's tab, and a click on the floating composer lets you write
  to the agent, with Escape bringing you back to the terminal.

The other keys (paste, find, moving to the terminal's tab), links, fonts
and colors are described in
[the Web UI's terminal design](../../web/docs/design/terminal.md).

## A terminal's life

A terminal belongs to its session, not to the page that opened it. Hiding
the panel, switching to another session, closing the page or losing the
connection leaves it running. It has no idle timeout. Every page you have
open lists the same terminals, in any browser.

A terminal ends when:

- you close its tab;
- its shell exits, for example after `exit`;
- its draft moves to another location (`REASON_SESSION_MOVED`). Choosing the
  current location leaves every terminal running.
- its session is archived or deleted (deleting a project deletes its
  sessions);
- the device daemon that runs it stops, for a restart or an update;
- its device is deleted.

When a draft moves, the control plane removes its terminals from the
list and tells the daemon to stop them. The move can finish before the
shell processes exit.

Opening a terminal updates the draft's last activity time, as do creating
the draft, changing its location and adding an attachment. The daily job
skips sessions with live terminals when it archives idle sessions. It
deletes a draft only if the last activity was more than seven days ago
and the connected device has reported that the draft has no live terminal.

When a program is still running in the terminal, that is, anything but the
shell waiting at its prompt, closing the tab asks first: "A program is
still running in this terminal. Close it anyway?" "Close" ends it anyway.
To tell, the device compares the terminal's foreground process group with
the shell's own.

When you close several tabs together, the page first checks all their
terminals without closing any of them. It asks once about the ones with
a program running and any it couldn't check because the device is offline.
Canceling leaves every tab open, even one with an idle shell. If a program
starts after the check, closing its terminal can still ask for confirmation.

While the session's device is offline, its terminals keep running there.
Each one keeps what it shows, dimmed, with the line "The device is offline.
The terminal continues when it reconnects." Anything typed meanwhile is
discarded. Closing a terminal while its device is offline removes its tab
at once, and the device ends the shell when it reconnects.

A daemon that stops takes its shells with it. Until it comes back, their
tabs show the device as offline. When it reconnects, the control plane sees
a new daemon process, ends the old process's terminals and their tabs go.
You get one notification per device, such as "The daemon on desk
restarted, so 2 terminals ended".

Deleting a device removes its terminals' tabs at once. Its credential is
revoked, so its daemon's connection closes within seconds and the daemon
stops, ending the shells.

## What a page shows

Only the terminal you are looking at receives output: its session is on
screen, the panel is shown, its tab is selected and the browser tab is
visible. Other terminals receive nothing, so terminals printing out of
sight cost the page nothing.

A terminal that isn't being looked at keeps the picture it last had. When
you show it again, it shows that picture at once and then catches up from
where it stopped.

The device keeps the last 1 MiB of each terminal's output, in memory. When
a terminal printed more than that since the page last saw it, the
terminal clears and starts over from the oldest output the device still
holds, the latest 1 MiB. The same happens the first time a page shows a
terminal, for example after a reload: it replays up to the last 1 MiB, then
goes on live. A page keeps the pictures of at most 16 terminals. Past
that, the terminals of the sessions you showed least recently give theirs
up and replay when shown again.

Replayed output can't rebuild the screen of a full-screen program, such as
an editor or `top`. So when a replay catches up, the device briefly
changes the terminal's height by one row and then restores it. The program
sees the size change and repaints its screen.

Several pages can show one terminal at once. They share the shell, and its
size is set by the page that changed it last. A page sends its size only
while it shows the terminal.

The program never waits for a slow page. When a page falls more than
1 MiB behind, it starts over from the latest output as above.

## Limits

Each page opens one connection to the server for all its terminals (a
WebSocket), the first time it shows a main session, and keeps it open.

| What | Limit | Past it |
| --- | --- | --- |
| Terminals per main session | 8 | The "Terminal" card is disabled. |
| Output the device keeps per terminal | The last 1 MiB, in memory | A terminal shown after more output starts over from the latest 1 MiB. |
| Size | 2 to 1000 columns, 1 to 500 rows | The server refuses a terminal or a resize outside this range. |
| Input waiting for the program | 1 MiB per terminal, both in the server's queue to the device and on the device | Further input is dropped, so a huge paste into a program that isn't reading is cut short. |
| One input message | 64 KiB | The page sends a long paste as several messages, in order. |
| Starting a shell | 10 seconds | The start fails and the tab offers "Try again". |
| Shells starting at once on one device | 4 | The start fails and the tab offers "Try again". |
| Title | 256 Unicode code points, control characters and surrounding whitespace removed, at most one change a second | The rest of the title is dropped. |
| Scrollback in the page | 5000 lines | The oldest lines go. |
| Pages per user with terminals open | 16 | A seventeenth page closes the oldest page's terminal connection. |
| Subscriptions per page | 16 terminals receiving output at once | The server closes the page's terminal connection. The Web UI subscribes to one terminal at a time, so it doesn't reach this. |
| Terminal connection | About one hour (within 10 percent) | The server closes it and the page reconnects and catches up. A drop shorter than two seconds shows nothing. |

The server also closes a page's terminal connection when its browser
session ends, for example after signing out elsewhere. It checks every
30 seconds.

## What is stored, and who can open one

circus never writes terminal input or output to its database, its logs or
the session's conversation. Output exists only in the device daemon's
memory, the last 1 MiB of each terminal, and in transit to the page. The
control plane keeps its list of terminals in memory only. The model receives
nothing from a terminal, and the agent can't use one.

What the shell and its programs do still has effects. A shell can keep
its own history file, and programs can change files that the agent reads
later. The browser keeps the order of the tabs and which one is selected,
not what a terminal shows. A notification about terminals ended by a
daemon restart is stored like other notifications.

Only the session's owner, signed in to the Web UI, can open, use or close
its terminals. The shell has the permissions of the operating system user
that runs the device daemon. That is the same power an agent already has
to run commands there, so opening a terminal asks for no extra
confirmation. [security.md](../security.md#interactive-terminals)
describes the checks on the terminal connection.

## Known limits after a control plane restart

The daemon keeps the shells alive while the control plane restarts. The
control plane's list of terminals is in memory, so it rebuilds the list
from what each daemon reports when it reconnects.

- If you closed a terminal while its device was offline, and the control
  plane restarted before the device returned, the pending close is lost.
  The terminal can reappear. Close it again.
- Until a device reconnects for the first time, its terminals are missing
  from the list a page gets (`TerminalList`). Each terminal that survived
  appears (`TerminalOpened`) when the daemon reports it.
- During that gap the daily job cannot see the session's terminals. It
  can archive an idle session. Draft cleanup waits until the device is
  connected and has reported its terminals on the current connection.
  A draft on a device that stays offline stays in storage. On reconnect
  the control plane closes terminals belonging to an archived or deleted
  session. It also closes a draft terminal reported from an old location,
  even if the new directory is on the same device.

## How a terminal's processes end

This section is for readers who need to know what happens to processes
started in a terminal.

The shell runs on a pseudo-terminal: the operating system's stand-in for a
keyboard and screen. A small supervisor process, which the daemon starts
for each shell, makes sure the shell's processes end with the terminal.
When a terminal ends, the daemon hangs up the pseudo-terminal. The
supervisor sends SIGHUP to the shell's processes, gives them two seconds to
exit, and then kills those that remain.

- On Linux the supervisor adopts processes whose parent exits and reaps
  them, so it reaches processes that left the shell's process group or
  session.
- On macOS it can't adopt them. A process that leaves the shell's session,
  for example with `setsid`, can survive.

Cleanup can also be incomplete when the supervisor itself is killed with
SIGKILL, when a process changes its privileges, or when a process is stuck
in the kernel.

## Where it is in the code

- `proto/circus/v1/terminal.proto`: the API the Web UI uses.
  [web-api.md](../web-api.md#interactive-terminals) summarizes it.
- `internal/controlplane/terminal`: the control plane's list of terminals
  and its relay to pages.
- `internal/daemon/terminal`: the shells, the pseudo-terminals and the
  output kept on the device.
  [wire/daemon-link.md](../wire/daemon-link.md#interactive-terminals)
  describes its messages.
- [web/docs/design/terminal.md](../../web/docs/design/terminal.md): the
  Web UI.
