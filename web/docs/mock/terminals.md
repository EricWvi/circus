# Terminals

English | [中文](terminals.zh.md)

Part of [The Web UI's API mock](../mock.md).

The mock serves `TerminalService` and the terminal channel (the one
WebSocket per page that carries the terminal list and the terminals'
bytes) behind the same client interface as the server
(`src/api/mock/terminals.ts`), with a small
fake shell in each terminal (`src/api/mock/terminal-shell.ts`). What the
Web UI does with them is in [Terminals](../design/terminal.md).

## What it does as the server would

- Each terminal's output is a byte stream numbered from 0, of which the
  last 1 MiB is kept. A subscription starts at its resume offset (the
  offset the page asks to continue from) when that is still kept, and
  otherwise at the oldest byte kept, with `reset`; a reader left more than
  1 MiB behind starts over the same way.
- At most 256 KiB go out past the last acknowledged offset of a
  subscription; the shell is never paused for a slow reader.
- A channel may be subscribed to 16 terminals at once; a seventeenth
  subscription closes it.
- A session has at most 8 terminals. A repeated `clientRequestId` returns
  the terminal the first request created while it lives, whatever
  `directory` it names.
- `directory` is resolved on the session's device as a preview's path is
  (see [Files](files.md)): the shell starts there, so its prompt and `pwd`
  show it (`eric@devbox:~/src/circus/src/lib$`). A malformed one is
  refused (`FILES_INVALID_PATH`); one that isn't a directory the shell
  can enter fails to start with the shell's words (`TERMINAL_START_FAILED`,
  `cd: not a directory: README.md`). Empty: the session's directory.
- CreateTerminal refuses an agent's session, an archived one, one whose
  folder isn't ready, one with 8 terminals and one whose device is offline,
  with the server's reasons. CloseTerminal refuses a terminal with a program
  running in the foreground unless `force` is set.
- A terminal on a device that is offline in the mock is unreachable: input
  is dropped and no output goes out; it keeps running. The mock looks at
  the devices and the sessions twice a second: a terminal whose session was
  archived or deleted ends with that reason.
- Terminals live in the tab's memory, like sessions: a reload starts
  without them (the presets below seed some). The seeded ones have the same
  ids on every load with the same presets (`term_demo1`, `term_demo2`, …),
  so a page reloaded with the preset finds the tabs it kept, and one
  reloaded without it sees them gone.

## The fake shell

A prompt (`eric@devbox:~/src/circus$`), line editing with echo (the arrows,
Home and End, Backspace and Delete, Ctrl+A, Ctrl+E, Ctrl+U, Ctrl+K, Ctrl+L,
the history on Up and Down), bracketed paste (pasted line breaks run the
line), and these commands:

| Command | What it does |
| --- | --- |
| `help` | Lists the commands, with a link to try Ctrl+click on |
| `echo TEXT` | Prints TEXT |
| `ls` | Lists a folder, with colors |
| `seq N` | Prints the numbers 1 to N (`seq A B`: A to B), to scroll and fill the scrollback |
| `flood` | Prints colored lines as fast as it can until Ctrl+C |
| `title TEXT` | Sets the terminal's title (OSC 0) |
| `sleep N` | Runs for N seconds: a program in the foreground, so closing the terminal asks first; Ctrl+C ends it |
| `clear`, `pwd` | As in a shell |
| `exit [CODE]` | Ends the shell; its tab goes |

## Presets and switches

| Preset | What it adds |
| --- | --- |
| `terminal` | One terminal with some output in circus's `web-vite` (`ls`, a compiler's warning naming `src/lib/deep/…/innermost_module_with_a_long_name.rs:4:13`, long enough to wrap in a narrow panel, and `seq 40`), and one in toolbox's `dotfiles-go`, whose device (eric-win) is offline |
| `terminals` | Three terminals in `web-vite`, one with a long title |
| `terminalsfull` | Eight terminals in `web-vite`: the most a session may have |
| `terminalbusy` | One terminal in `web-vite` running `sleep`: closing it asks first |
| `terminalfail` | CreateTerminal fails as a device that couldn't start the shell (`TERMINAL_START_FAILED`, "fork/exec /bin/zsh: no such file or directory") |
| `terminalhang` | CreateTerminal never answers: the tab stays "Starting" |
| `draft` | circus's draft session at devbox with one terminal: the new session page finds it (see [Drafts](sessions.md#drafts)) |
| `draftbusy` | The same draft, its terminal running `sleep`: switching the location names it |
| `draftfull` | The same draft with eight terminals: the Terminal card is disabled |
| `draftoffline` | toolbox's draft session at eric-win (offline) with one terminal: switching the location says it couldn't be checked |

The states panel's API failure switch takes the terminal calls too
(`mockFail=terminals.createTerminal:unavailable`,
`mockFail=terminals.closeTerminal:internal`), and its session stream switch
drops the terminal channel as it drops session streams (`mockStream=flaky`:
four seconds after it opens, then three failed reconnects; `mockStream=down`:
for good), for the reconnecting line of an unreachable terminal.

Scripts can read what the mock's channels are subscribed to and every
terminal's size from `window.__circus_mock_terminals__` (`subscriptions()`,
one list of terminal ids per open channel, and `terminals()`). A page is
subscribed only to the terminal it watches, so each list holds that one,
or none.
