# Interactive terminals

English | [中文](terminal.zh.md)

A terminal connects your keyboard and screen to an interactive login shell on
the session's device. Open it from a main session after its directory is
ready. The device daemon starts the shell in that directory for both local
and remote sessions. Each shell has its own working directory from then on.
An agent session cannot have terminals.

A main session can have eight terminals. A terminal can be 2 to 1000 columns
wide and 1 to 500 rows high. Multiple pages share the shell and the last
resize wins. A program can set the title with the OSC 0 or OSC 2 terminal
escape sequence. Circus removes control characters and surrounding whitespace,
keeps up to 256 Unicode code points and reports changes at most once a second.

## Lifetime and output

Closing a page or losing the connection leaves the shell running. There is
no idle timeout. While the device is offline, input is discarded. The daemon
continues reading output into a circular buffer in memory that holds the
latest 1 MiB. Each page requests the output it needs. A page that falls
behind the buffer clears its display and starts again at the oldest byte
still available. The daemon briefly changes the row count to ask the
foreground program to redraw once the replay catches up.

The control plane keeps a list of terminals in memory and relays bytes only
while in flight. Circus never records terminal input or output in its
database, logs or conversations. The shell and programs can still write
history and files of their own. The model receives no terminal stream.

The shell exiting, closing the terminal, archiving or deleting its session,
deleting its project or stopping the daemon ends the terminal. Automatic
archiving skips sessions with known terminals. Closing a busy terminal
requires confirmation when the foreground process group differs from the
shell's. Closing offline removes the terminal from the list immediately and
requests termination on reconnect.

On shutdown the daemon hangs up the pseudo-terminal, the operating system
interface that acts as the shell's keyboard and screen. The process supervisor
sends SIGHUP and allows two seconds before killing survivors. On Linux it
adopts orphaned descendants and reaps them. On macOS processes that leave
the session can survive. Killing the supervisor itself, changing privileges
or processes stuck in the kernel can also prevent complete cleanup.

## Known limits after a control plane restart

The daemon keeps the shells alive. The control plane rebuilds its list only
from reports that arrive after restart.

- If you closed a terminal while its device was offline and the control plane
  restarted before the device returned, the pending close is lost. The
  terminal can reappear. Close it again.
- Until a device first reconnects, its terminals are missing from
  `TerminalList`. Each surviving terminal appears via `TerminalOpened` when
  the daemon reports it.
- During that gap the daily job can archive a session because it cannot see
  its terminals. On reconnect the control plane closes them because the
  session is archived (`REASON_SESSION_ARCHIVED`).
