# circus worker

The worker runs the agent of each session (today Claude Code) for the
control plane. It is a Node.js program that holds one link to the control
plane (`/v1/link/worker`), leases the sessions the control plane offers
it, and drives Claude Code sessions through the Claude Agent SDK and Codex
agents through the Codex app-server. Local agents execute tools on the
worker's machine. A remote Codex lease identifies the device on which the
daemon hosts the native execution server and the control plane relays its
tunnel. The worker keeps app-server credentials and thread history in either
mode.

- Installing, updating and configuring the released worker as a service:
  [docs/devices.md](../docs/devices.md#worker-service).
- Where the worker sits among the components:
  [docs/architecture.md](../docs/architecture.md).
- How it behaves (agents, SDK, providers, transcripts, approvals, Library,
  processes): [DESIGN.md](DESIGN.md).
- Its contract with the control plane:
  [docs/wire/worker-link.md](../docs/wire/worker-link.md#worker-link-operations).

## Run from source

From the repository root:

```sh
npm ci
task worker:build          # builds worker/dist
node worker/dist/main.js
```

The worker needs a worker credential from `circus join --role worker` (it
reads `worker.json` as described in
[docs/devices.md](../docs/devices.md#settings)) and a `circus` binary for
its process guard: `CIRCUS_BIN`, else `circus` on `PATH`. A development
build of `circus` refuses `circus worker install`, so run the worker this
way with it. To run it against the Web UI's development server with its
own credential, Claude Code installs and config under
`.tmp/dev-real-worker`:

```sh
task web:dev:real-worker USER_EMAIL=<email>
```

Only one worker runs per OS user and control plane (it holds a lock under
the OS user's home, see [docs/getting-started.md](../docs/getting-started.md#one-daemon-and-one-worker-per-os-user)).
`task web:dev:real-worker-2 USER_EMAIL=<email>` runs a second one beside it,
under `.tmp/dev-real-worker-2` with `CIRCUS_INSTANCE=dev2`, which makes it a
machine of its own.

For Web UI work without a model, the scripted worker
(`task web:dev:worker`, `cmd/circus-fakeworker`) stands in for this one;
see [web/docs/control-plane.md](../web/docs/control-plane.md).

## Package

`task worker:package` builds the linux-amd64 release package into
`.tmp/worker-package/`. `node worker/scripts/package.mjs <tag> <out-dir>
<target>...` builds packages for other targets (usage at the top of the
script). A package holds the built worker, its production dependencies and
the launcher `circus-worker` (from `scripts/circus-worker.sh`); see
[docs/devices.md](../docs/devices.md#running-a-package-by-hand).

## Test

```sh
task worker:test                       # vitest, from the repository root
npm -w @circus/worker run typecheck    # also part of task lint
```

Both regenerate `src/agents/claude-code.generated.ts` first. The process
end-to-end tests run the built worker against a real control plane and a
fake Messages API ([tests/e2e/README.md](../tests/e2e/README.md#real-worker-against-a-fake-model)).
`test/fixtures/sdk/` holds recorded SDK sequences the tests replay
([its README](test/fixtures/sdk/README.md)).

### Wire fixtures

Go generates the downlink frames in `test/vectors/go.json` and validates the
malformed frames there. Vitest decodes them and generates the uplink fragments
in `test/vectors/ts.json`. The Go wire decoder and reassembler read those
fragments and compare the complete message against the expected protobuf
message. Each suite compares its generated file against the checked-in bytes.

```sh
UPDATE_WORKER_WIRE_VECTORS=1 go test ./internal/wire -run '^TestWorkerWireVectors$' -count=1
UPDATE_WORKER_WIRE_VECTORS=1 npm -w @circus/worker run test -- test/vectors.test.ts
```

### Proxy cases

`test/testdata/proxy-cases.json` holds the proxy choices Go makes for agent
downloads, which the worker's proxy selection must match. Regenerate it
with `go run ./tools/proxycases > worker/test/testdata/proxy-cases.json`.

## Layout

| Path | What it holds |
| --- | --- |
| `src/main.ts`, `src/run.ts` | Entry point; startup, the session pool and graceful shutdown |
| `src/config.ts` | Environment settings and the credential file |
| `src/wire/` | The binary WebSocket transport: framing, codec, connection |
| `src/link/` | `WorkerLink`: operations, admission, hints |
| `src/pool.ts` | Offers, leases and the held sessions |
| `src/runner/` | One session: the SDK query, inputs and turns, transcript store, events, approvals, background tasks, keepalive, provider reports, the launch environment |
| `src/agents/` | Installing and uninstalling Claude Code: download, verify, unpack, lock, proxy |
| `src/library/` | The in-process `circus` MCP server: Library list, read and upload tools |
| `src/process.ts` | Launching the CLI under `circus internal exec-guard` and cleaning up after it |
| `src/listener.ts` | Listen mode: the machine side of the link |
| `src/stop.ts`, `src/exit.ts`, `src/rejected.ts` | Terminal stops, the stop file and revoked credentials |
| `src/update.ts` | Machine updates sent by the control plane |
| `src/machine.ts` | The machine id reported in Hello, matching `internal/machineid` |
| `src/versions.ts` | The Agent SDK's version, reported at Attach |
| `src/log.ts` | JSON-line logging to stderr |
| `scripts/` | Agent manifest, SDK surface snapshot, packaging and the launcher |
| `test/` | Vitest suites, recorded SDK sequences, wire vectors |

## Claude Agent SDK

The worker pins `@anthropic-ai/claude-agent-sdk` **0.3.348**, released with
Claude Code **2.1.348** (the version the worker installs), and its peers
`@anthropic-ai/sdk` 1.12.0, `@modelcontextprotocol/sdk` 1.32.2 and `zod`
4.6.7. Attach reports the SDK version; the agent status carries Claude
Code's.

Upgrading it follows [docs/agents/sdk-upgrade.md](../docs/agents/sdk-upgrade.md):
the committed API surface snapshot `sdk-surface.generated.md`
(`npm run sdk-surface`) and the table of what the worker does with each SDK
message (`SDK_MESSAGES` in `src/runner/triage.ts`) both fail the worker's
checks until reviewed. The pinned Claude Code version and its per-platform
digests come from `package-lock.json` at build time
(`scripts/agent-manifest.mjs` writes `src/agents/claude-code.generated.ts`).

What the worker relies on in the SDK and Claude Code, measured with these
versions, is in [DESIGN.md](DESIGN.md#claude-agent-sdk).
