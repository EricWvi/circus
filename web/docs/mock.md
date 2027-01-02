# The Web UI's API mock

English | [中文](mock.zh.md)

By default (`VITE_CIRCUS_BACKEND=mock`, see
[README.md](../README.md#backends)) the Web UI runs against an in-browser
mock of the control plane (`src/api/mock/`, demo data in `src/mock/`). It
refuses what the server refuses and emits the same raw session events, so
the pages run the same code as against a server. The mock is development
tooling: a server build (`VITE_CIRCUS_BACKEND=server`) has none of it (see
[Kept out of the production build](mock/states-panel.md#kept-out-of-the-production-build)).

The states panel is the way to every screen and state the mock can show;
the rest of this page is the reference of the mock's demo data, its URL
parameters and the words in messages, names and URLs that make it play
specific behavior.

## Contents

- [The states panel](mock/states-panel.md)
- [Demo accounts and storage, URL parameters, Folder picker, Listen mode](mock/setup.md)
- [Workers and agents](mock/devices.md)
- [Sessions, Projects demos, Notifications](mock/sessions.md)
- [Agents, Codex main sessions, Main sessions](mock/agent-sessions.md)
- [Issues, Remote mode, Ledgers, Memory, Library, Session attachments](mock/project-features.md)
- [Terminals: the fake shell, presets and switches](mock/terminals.md)
- [Files: a session's working directory and taking it offline](mock/files.md)
- [Git: a session's repository, its changes and presets](mock/git.md)
