# circus

circus runs a coding agent for you from a browser while the agent's work
happens on your own machines. A Go control plane serves the Web UI, keeps
sessions, transcripts and files, and schedules each session onto a
worker; the worker (TypeScript) runs Claude Code through the Claude Agent
SDK; a small Go daemon on each of your machines prepares project folders,
moves files and executes tool calls. You can close the browser and come
back: sessions, approvals and their history live on the control plane, and
any of your workers can resume a session from its stored transcript.

```mermaid
flowchart LR
  B[Browser: Web UI] --> CP[Control plane]
  CP <--> WK[Worker + Claude Code]
  CP <--> D[Device daemon]
  WK -. same machine .- D
```

[docs/architecture.md](docs/architecture.md) explains the components, the
trust boundaries and how a session flows through them.

## Status

Early and in active development, built for a single user. Expect breaking
changes between versions and no migration paths.

- Claude Code is the only agent.
- The worker runs only local-mode sessions: it runs Claude Code
  on the machine that holds the project's files, so each machine you work
  on runs both a daemon and a worker. The protocol already carries tool
  calls from a worker to a remote device (`circus call` uses that path).
- Linux and macOS, amd64 and arm64.

## Features

- **Sessions in the browser**: projects with locations on your devices;
  Claude Code sessions with a choice of model, effort and permission mode;
  streamed replies, thinking and tool calls; interrupting a turn; queued
  messages; background tasks you can watch and stop; unread markers,
  archiving and automatic archiving.
- **Approvals and questions**. Answer the model's questions and review
  tool requests in the Web UI. Approval allows one matching retry.
  Calls Claude Code blocks before asking for permission stay blocked.
- **Devices and workers**: enroll a machine with `circus join` (it dials
  the server, or the server dials it in listen mode); run the daemon and
  the worker as per-user systemd or launchd services; install Claude Code
  on a worker and update machines from the Web UI.
- **Model providers**: API keys (with an optional base URL and model
  aliases) or OAuth tokens, encrypted at rest, chosen per worker, with
  reported usage and per-worker model lists.
- **Prompt-cache keepalive**: an optional per-session switch that keeps the
  model's prompt cache warm while a session waits.
- **Library**: upload files and folders, attach them to messages, preview
  them beside the conversation; the agent can list, read and (with your
  approval) upload Library files.
- **Ledger**: a project's decisions in a Git repository, edited by agents
  through per-session snapshots and merged as changesets from the Web UI
  or with `circus ledger`.
- **Workspaces**: a project location can use a default folder that circus
  creates and clones the project's repository into.
- **Storage management**: per-user quota, cold storage of idle transcripts
  (local disk or S3).
- **Interface languages**: English and Simplified Chinese.

## Quick start

The shortest path runs everything on one machine with a plaintext control
plane on loopback. It needs the [development tools](docs/development.md#requirements).

```sh
npm ci
task build:webui
mkdir -p .tmp
cat > .tmp/config.yaml <<'YAML'
listen: 127.0.0.1:9543
db: .tmp/circus.db
dev_insecure: true
public_url: http://127.0.0.1:9543
YAML
./bin/circus server --config .tmp/config.yaml
```

Open the setup link the server logs and create your user (here
`you@example.com`), then in a second terminal enroll this machine and start
its daemon:

```sh
./bin/circus server enroll-token create --user you@example.com --role both \
  --url http://127.0.0.1:9543 --config .tmp/config.yaml | ./bin/circus join --name desk
./bin/circus daemon
```

A third terminal can now run a tool on the device:

```sh
./bin/circus call --device desk --cwd /tmp --wait bash 'echo hello from circus'
```

[docs/getting-started.md](docs/getting-started.md) continues from here:
the worker, Claude Code, a model provider and your first session, plus
listen mode. To deploy the release image instead, see
[docs/operations.md](docs/operations.md#releases-and-deployment).

## Documentation

| Document | What it covers |
| --- | --- |
| [docs/architecture.md](docs/architecture.md) | Components, trust boundaries, a session end to end, subsystems, repository layout. Read first. |
| [docs/glossary.md](docs/glossary.md) | Domain terms and where they live in the code |
| [docs/getting-started.md](docs/getting-started.md) | Loopback walkthrough, enrollment and rejoining, `circus call`, listen mode |
| [docs/devices.md](docs/devices.md) | The daemon and worker services: install, settings, update, uninstall, revocation |
| [docs/operations.md](docs/operations.md) | Running the server: configuration, sign-in, limits, storage, cold storage, backups, deployment |
| [docs/security.md](docs/security.md) | Credentials, trust boundaries, tool authorization, transport, secrets at rest |
| [docs/features/](docs/features/README.md) | Features the model works with (agents and issues, the Ledger and project memory, the Library): behavior, limits and the prompts circus injects |
| [docs/development.md](docs/development.md) | Toolchain, `task` commands, code generation, testing tiers, CI |
| [docs/wire/](docs/wire/README.md) | The normative link protocol between control plane, daemon and worker |
| [docs/agents/sdk-upgrade.md](docs/agents/sdk-upgrade.md) | Upgrading the Claude Agent SDK |
| [worker/README.md](worker/README.md), [worker/DESIGN.md](worker/DESIGN.md) | The worker: running, testing, layout; its behavior in detail |
| [web/README.md](web/README.md), [web/DESIGN.md](web/DESIGN.md) | The Web UI: running, layout, translations; session following and the Ledger views |
| [web/docs/mock.md](web/docs/mock.md), [web/docs/control-plane.md](web/docs/control-plane.md) | The Web UI's API mock reference; running the Web UI against a control plane |
| [tests/e2e/README.md](tests/e2e/README.md) | Process end-to-end tests |
| [internal/controlplane/calls/DESIGN.md](internal/controlplane/calls/DESIGN.md) | Call routing and at-most-once dispatch |

## Development

Development needs Go 1.26, Node 24 with npm, Buf 1.73.0 and Task 3:

```sh
npm ci
task gen lint test build
```

See [docs/development.md](docs/development.md) for the rest, and
[docs/architecture.md](docs/architecture.md#repository-layout) for where
the code lives.

## License

To be decided. There is no license file yet.

CLI releases include [ripgrep](https://github.com/BurntSushi/ripgrep).
Its [license terms](third_party/ripgrep/COPYING) are the
[MIT license](third_party/ripgrep/LICENSE-MIT) or the
[Unlicense](third_party/ripgrep/UNLICENSE).
