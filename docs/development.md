# Development

English | [中文](development.zh.md)

This page is for contributors: the toolchain, the `task` commands, running
the pieces from source and the test tiers. Read
[architecture.md](architecture.md) first for what the components are and
where their code lives; the package table is there.

## Requirements

Development requires Go 1.26, Node 24 with npm, Buf 1.73.0 and Task 3 on
`PATH`. Run commands from the repository root after `npm ci` (one npm
workspace holds `gen/ts`, `web` and `worker`).

```sh
npm ci
task gen lint test build
npx tsc --noEmit -p gen/ts
task check-gen
./bin/circus version
```

Set the CLI version at build time with
`go build -ldflags "-X main.version=v1.0.0" -o bin/circus ./cmd/circus`.
A build whose version is not a release tag (`vX.Y.Z`, optionally with a
pre-release; the default is `dev`) is a development build: `circus worker
install` refuses to run in one (run the worker from source instead), and
the **Add device** dialog of a development-build server prints only the
join and daemon lines, as `task cli --` commands.

## File search

A plain build needs no download. For search it looks for `circus-rg`
beside the CLI, then `rg` on `PATH`. To use the release version for local
development and tests, run the following from the repository root.

```sh
rgdir=$(scripts/fetch-ripgrep.sh)
export PATH="$rgdir:$PATH"
go test ./internal/daemon/ripgrep
go build -tags embed_rg -o bin/circus ./cmd/circus
```

The script uses Bash, curl, shasum and tar. It verifies the official
archive against the pinned SHA-256 and extracts `rg` under
`internal/daemon/ripgrep/.tmp/<target>/`. The default target comes from
Go. For a cross-build, pass the target explicitly, for example
`scripts/fetch-ripgrep.sh darwin-arm64`, before building with the matching
`GOOS`, `GOARCH` and `-tags embed_rg`. CI, `task e2e` and `task e2e-race`
fetch ripgrep automatically.

## Task commands

`task --list` prints every task with its description
([Taskfile.yml](../Taskfile.yml)). The main ones:

| Task | What it does |
| --- | --- |
| `task gen` | Generate Go and TypeScript code from `proto/` (`buf generate`) |
| `task check-gen` | Fail if generation changed tracked files or produced untracked ones under `gen/` |
| `task lint` | `buf lint`, `go vet` (also of `cmd/circus-fakeworker` with `-tags dev`), a gofmt check and the worker's typecheck |
| `task test` | Go tests and the worker's tests |
| `task race` | Go tests with the race detector |
| `task e2e` | Process end-to-end tests once |
| `task e2e-race` | End-to-end tests with the race detector (`E2E_COUNT`, default 3; `E2E_RUN` limits them to a `-run` pattern) |
| `task build` | `bin/circus` without the Web UI |
| `task build:webui` | `bin/circus` with the Web UI embedded |
| `task worker:build`, `task worker:test` | Build `worker/dist`, run the worker's tests |
| `task worker:package` | Build the linux-amd64 worker package into `.tmp/worker-package/` (`TAG`, default `v0.0.0-dev`) |
| `task web:dev`, `task web:check`, `task web:build` | The Web UI's dev server, checks and production build (see [web/README.md](../web/README.md)) |
| `task fuzz` | Every fuzz target for `FUZZTIME` (default 30s) |
| `task seeds` | The router's random-sequence sweep (`CIRCUS_ROUTER_SEEDS`, default 500, from `CIRCUS_ROUTER_FIRST_SEED`) |
| `task mutate PKG=<package>` | Sandboxed syntax mutations against one Go package ([tools/mutate/README.md](../tools/mutate/README.md)) |
| `task parity-diff`, `task parity-diff-sessions` | Differential tool parity inside bubblewrap ([tests/parity/diff/README.md](../tests/parity/diff/README.md)) |
| `task cli -- <args>` | The CLI from source with its files under `.tmp/dev` (below) |

## Generated code

The protocol lives in `proto/circus/v1/`. Generated files are checked in:
Go in `gen/go/circus/v1/`, TypeScript in `gen/ts/` (the workspace package
`@circus/proto`). `task check-gen` requires a clean `gen/` tree after
generation. Breaking checks are configured but will enter CI after there
is a release to compare against. The wire protocol the messages travel in
is [wire/](wire/README.md).

The Web UI and the worker import the TypeScript sources directly; see
[web/README.md](../web/README.md#generated-protocol-code).

## Development CLI

`task cli -- <args>` runs the CLI from source with `CIRCUS_HOME=.tmp/dev`,
next to an installed circus without sharing its credentials (see
[devices.md](devices.md#local-files) for what `CIRCUS_HOME` moves):

```sh
task cli -- join --name dev-box     # paste a link from the Web UI
task cli -- daemon
task cli -- doctor
```

Run the development daemon in the foreground with `task cli -- daemon`.
Service installation requires an installed executable.

## Running the worker from source

```sh
npm ci
task worker:build
node worker/dist/main.js
```

The worker needs a worker credential (`circus join --role worker`) and a
`circus` binary for its process guard (`CIRCUS_BIN`, else `circus` on
`PATH`). `task web:dev:real-worker USER_EMAIL=<email>` builds, enrolls and
runs it against the Web development server with its files under
`.tmp/dev-real-worker`. See [worker/README.md](../worker/README.md).

One daemon and one worker run per OS user and control plane: a second one
refuses to start, naming the running one. For a second development worker
against the same control plane, `task web:dev:real-worker-2
USER_EMAIL=<email>` runs one with `CIRCUS_INSTANCE=dev2` and its files under
`.tmp/dev-real-worker-2`. `CIRCUS_INSTANCE` (letters, digits, `-` and `_`,
at most 32 bytes) makes the process a machine of its own, with its own
machine id and single-instance lock; a daemon is local to that worker only
when it runs with the same value. The Go and worker tests set `CIRCUS_TEST_LOCK_HOME`
(read only when set) so the daemons and workers they start lock under a
temporary home, never under `~/.local/state/circus/locks`.

## Web UI against the control plane

[web/docs/control-plane.md](../web/docs/control-plane.md) runs the
Web UI against a local control plane (`task web:dev:server` and
`task web:dev BACKEND=server`) with the scripted worker
(`task web:dev:worker`), which answers `/fake` commands, and a device daemon
(`task web:dev:daemon`). The scripted worker joins with `CIRCUS_INSTANCE=fake`,
so it is a machine of its own and never the dev daemon's local worker; the
real Node worker (`task web:dev:real-worker`) is.

For listen mode, use `task web:dev:daemon LISTEN=1` and
`task web:dev:worker LISTEN=1` in separate terminals. Both use
`.tmp/dev-listen` and print the pairing token while it remains available.
On a fresh setup, either task prepares both credentials with one shared
pairing token for the Web dialog.

## Testing tiers

| Tier | Command | Where |
| --- | --- | --- |
| Unit | `task test` | every push/PR (CI `check` job) |
| Lint and generation | `task lint`, `task check-gen`, `npx tsc --noEmit -p gen/ts` | every push/PR (CI `check` job) |
| Web UI | `npm -w @circus/web run typecheck`, `lint`, `test`, `build` | every push/PR (CI `check` job) |
| Scripts | `node --test scripts/` | every push/PR (CI `check` job) |
| Race | `task race` | every push/PR (parallel CI `race` job) |
| Process e2e | `task e2e` (`-count=1`) | every push/PR (CI `check` job) |
| Worker package e2e | `task worker:package`, unpacked outside the repository, then `CIRCUS_E2E_WORKER_PACKAGE=<dir>/circus-worker go test -tags e2e -run '^TestWorkerPackage$' ./tests/e2e/` | every push/PR (CI `worker-package` job) |
| macOS | `go test -race` of the packages with macOS-specific code, the worker's tests, and `TestRealLaunchdServices` with `CIRCUS_REAL_LAUNCHD=1` | every push/PR (CI `macos` job) |
| E2e race | `task e2e-race`; in CI five groups from `scripts/e2e-race-groups.mjs`, each run three times with `E2E_COUNT=1` | nightly |
| Race on one CPU | `go test -race -gcflags='modernc.org/...=-d=checkptr=0' -cpu=1 -count=1 ./internal/...` | nightly |
| Router seed sweep | `task seeds` (500 seeds) | nightly, 5 × 100-seed segments |
| Fuzz targets | `task fuzz` (FUZZTIME, default 30s) | local, on demand |

Every race run builds `modernc.org/...` with `-d=checkptr=0`. `-race`
turns on the compiler's checkptr instrumentation, which costs the
SQLite library (C translated to Go) about half its CPU time under the
race detector and checks nothing of ours; our packages keep checkptr.
`task e2e-race` sets the flag through `GOFLAGS`, so the `bin/circus` the
e2e harness builds gets it too. Use the same flag when running race
tests by hand.

The fuzz targets today are `FuzzDecode` and `FuzzReassembly` in
`internal/wire/`. Measurements (`CIRCUS_MEASURE=1`, e.g.
`TestMeasureReceivePoolShare` in `internal/controlplane/gateway`, see
[`internal/controlplane/calls/DESIGN.md`](../internal/controlplane/calls/DESIGN.md))
and mutation testing are local only and never run in CI.

The nightly workflow splits the 500-seed sweep into five segments so
a hang is attributed to one segment (`CIRCUS_ROUTER_FIRST_SEED`); replay
one failing seed with `CIRCUS_ROUTER_SEED=<n> go test -run TestRandomSequences ./internal/controlplane/calls/`.
The nightly sweep runs with `CIRCUS_ROUTER_TIMEOUT_SCALE=2` (it multiplies the
sequence test's waits for slow runners); set it as well when a replayed
failure looks timing related.

The nightly e2e race groups are balanced by measured race time to fit
`go test`'s 10-minute timeout; `node scripts/e2e-race-groups.mjs --check`
checks that every e2e test is in exactly one group, and
`task e2e-race E2E_COUNT=1 E2E_RUN="$(node scripts/e2e-race-groups.mjs part-1)"`
runs one group locally.

## Local gate

Before pushing a change for CI, run the local gate from the root of the
worktree under test: `scripts/gate/standard.sh` runs the CI checks that are
quick on one machine (generation, lint, build, race, e2e, worker, Web,
scripts, the worker package, the fake worker) one after another, and
`scripts/gate/web.sh` is the short version for a change that touches only
`web/`. Each writes one log per step and a `summary.tsv` (step, exit code,
seconds) to `.tmp/gate/<branch>` or the directory given as its argument.
The gate leaves the e2e race groups and the one-CPU race run to the nightly
workflow. Keep other heavy work off the machine while it runs: steps wait
for the load average to drop below 16 before starting, but a step that is
already running slows down and its timing-sensitive tests get flakier.

## Further test documentation

- [tests/e2e/README.md](../tests/e2e/README.md): the process end-to-end
  tests, including the real worker against a fake model.
- [tests/parity/NATIVE-BEHAVIOR.md](../tests/parity/NATIVE-BEHAVIOR.md),
  [tests/parity/native-capture/README.md](../tests/parity/native-capture/README.md)
  and [tests/parity/diff/README.md](../tests/parity/diff/README.md): how
  the daemon's tools are held to Claude Code's native behavior.
- [internal/daemon/bashtool/TESTING.md](../internal/daemon/bashtool/TESTING.md):
  capture and store verification of the Bash tool.
- [internal/controlplane/calls/DESIGN.md](../internal/controlplane/calls/DESIGN.md):
  call routing invariants, backpressure and capacity planning.
- [docs/agents/sdk-upgrade.md](agents/sdk-upgrade.md): upgrading the Claude
  Agent SDK and Codex.
- [docs/agents/new-agent-checklist.md](agents/new-agent-checklist.md): what a
  new agent kind has to support.
- [tools/mutate/README.md](../tools/mutate/README.md): the mutation driver.
