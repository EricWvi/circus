# Live output of a running Bash command

English | [中文](live-output.zh.md)

While a Bash command runs in the foreground, its tool card shows what the
command has written so far. A foreground command is one the agent waits
for, as opposed to one it starts in the background. In a Claude Code
session, the card shows the last 8 KiB of the command's output, standard
output and standard error together, and refreshes it at most twice a
second. When the command finishes, its result replaces this live output.

Where the live output comes from depends on the session:

- **Codex sessions** already had it. Codex sends a command's output while
  the command writes it, and the card shows it.
- **Remote Claude Code sessions** run Claude Code on a worker and run its
  commands on the session's device, through the device daemon (see
  [remote-mode.md](remote-mode.md)). The daemon reads the command's output
  and sends it, but only while a page has the session open. A page that
  opens the session mid-command gets the current output at once.
- **Local Claude Code sessions** run Claude Code on the session's device,
  where it runs its commands itself. The worker reads the output from the
  Claude Code CLI, which offers it only from about 3 seconds into a
  command. A shorter command shows only its result.

Live output is only for display. circus never stores it, and it never
reaches the model, which gets the command's result as usual.

In a local session, the worker sends only changes in the output. So a page
that opens the session while a command runs shows no live output until the
command writes something more.
