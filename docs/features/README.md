# Features

English | [中文](README.zh.md)

One page per circus feature that the model works with: what it does in a
session, its limits, and, in a "Prompts" section, everything circus tells
the model about it, for Claude Code and Codex, main sessions and agents.

The "Prompts" sections cover main sessions and agents. Claude Code's CLI
subagents (Explore, Plan, general-purpose and the like) get a separate,
smaller context through the `SubagentStart` hook: the project instructions and, in
remote mode, the fixed device rule and current lease’s device snapshot. The other
sections (Ledger, attachments, memory, identity) are omitted. When the main
session's memory is writable, a general-purpose subagent's first message
still carries Claude Code's natively loaded `MEMORY.md` index, with the
memory directory's path, but not the native `# Memory` instructions;
Explore gets neither (confirmed on 2.1.358). They can call
the main thread's circus tools, except issue and agent writes. See
[agents/claude-code.md, "What circus adds"](../agents/claude-code.md#what-circus-adds).

| Page | What it covers |
| --- | --- |
| [files.md](files.md) | Browsing a main session's working directory, access rules and file preview limits |
| [git.md](git.md) | Git status and single-file diffs for a main session or draft |
| [terminal.md](terminal.md) | Interactive shells in a session's tab panel: opening one, its life, what a page shows, limits and what is stored. The model has no access to terminals. |
| [live-output.md](live-output.md) | The output of a running Bash command shown in its tool card: where it comes from in each kind of session, its limits, and that it is display only |
| [agent-issue.md](agent-issue.md) | Agents, collaboration between main sessions and issues: the orchestrator flag, the Ledger and Issues switch, tools, identity prompts |
| [tools.md](tools.md) | Generated reference for circus MCP tools, session availability and parameters |
| [notifications.md](notifications.md) | Runtime notifications, recipients, exact wording and background event warnings |
| [approvals.md](approvals.md) | Approvals, questions, one-time grants, async replies and permission changes |
| [ledger.md](ledger.md) | The Ledger: storage, changesets, session snapshots, notes, limits |
| [library-attachment.md](library-attachment.md) | The Library and session attachments: limits, delivery to the model, attachment tools |
| [memory.md](memory.md) | Project memory: storage, snapshots, publication, import, and the prompts of both CLIs |
| [project-instructions.md](project-instructions.md) | Project files by session type, import limits, prompt format and replay |
| [remote-mode.md](remote-mode.md) | Remote Claude Code device environment, Git snapshot, time zone and CLI subagents |
