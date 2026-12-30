# Devices and workers

English | [中文](devices.zh.md)

A user's machines run two roles, each enrolled with `circus join` and
holding its own credential:

- the **device daemon** (`circus daemon`), which executes tool calls,
  attachment transfers, workspace preparation and Ledger and memory snapshots on the
  machine;
- the **worker** (the TypeScript program in `worker/`), which runs the
  user's Claude Code sessions and Codex agents.

A remote Codex agent runs its app-server and stores its thread history
on the worker that holds its lease. The session's device runs the native exec-server
through a lease-authorized tunnel. Commands, file edits and project
instructions use the device's start directory. A brief connection loss
can be recovered within two minutes. If the execution environment is
lost during a turn, the worker reports the interrupted turn and the
session receives a disconnect note.

Remote Codex agents using different providers on the same device take
turns using its execution tunnel. A provider switch waits for the
current turn to finish, then starts the app-server for the next
provider and resumes its thread.

This page covers installing, running, updating and removing both as
per-user services, the files the CLI keeps, and what happens when a
machine is deleted. Enrollment itself is in
[getting-started.md](getting-started.md); the terms are in
[glossary.md](glossary.md).

## Local files

The CLI keeps its local files in the XDG directories: credentials in
`$XDG_CONFIG_HOME/circus` (`daemon.json`, `worker.json`), daemon state in
`$XDG_STATE_HOME/circus` and background command output in
`$XDG_CACHE_HOME/circus`. Set `CIRCUS_HOME` to move all three under one
directory instead (`$CIRCUS_HOME/config`, `$CIRCUS_HOME/state`,
`$CIRCUS_HOME/cache`; a relative value is relative to the working
directory). It changes only circus's own paths, so tools the daemon runs
still see the usual XDG defaults. Each enabled main-session snapshot lives
in the session's start directory, at `.circus/<session-name>/ledger/` or
`.circus/<session-name>/memory/`. The daemon keeps their locks, ownership
records, manifests and memory path bindings under `snapshots/` in its
state directory. It stages installs under `.circus/.snapshot-staging/`
and appends the wildcard `*` to `.circus/.gitignore` when needed,
preserving existing rules.
See the [wire protocol](wire/ledger-snapshots.md#session-ledger-snapshots).

A credential file holds the control plane URL, the principal ID, the
bearer token and an optional CA bundle (`circus join --ca-file`). It is
written with mode 0600 in a 0700 directory, and commands refuse to read
one that group or others can access.

The worker's data directory, `<data>`, is `$CIRCUS_HOME`, else
`$XDG_DATA_HOME/circus`, else `~/.local/share/circus`. Installed agents go
to `<data>/agents/` and the worker packages `circus worker install`
manages to `<data>/worker/`.

## Device daemon service

After `circus join`, use an installed `circus` executable to run the device
daemon as a per-user service. The service starts immediately and restarts
after failures. If the daemon cannot load its credentials or the control plane
rejects its credentials or handshake, the daemon logs the reason and stays
stopped. Each daemon state directory admits one daemon process at a time.
Daemons using the same credentials in different state directories displace
each other on the control plane. Stop a foreground daemon before installing
the service in the same state directory.

```sh
circus daemon install                   # optionally pass --credentials path
circus daemon status                    # includes the service file and log command
circus daemon stop                      # stop until the next boot/login or start
circus daemon start
circus daemon restart
circus daemon uninstall                 # stop and remove the service
```

- **Linux (systemd)** writes `${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user/circus-daemon.service`.
  Read logs with `journalctl --user -u circus-daemon.service -f`.
  The service starts when the user logs in and stops at logout. Run
  `sudo loginctl enable-linger <user>` to start it at boot and keep it running
  after logout. Use the same `XDG_CONFIG_HOME` for subsequent service commands.
- **macOS (launchd)** writes `~/Library/LaunchAgents/com.github.ericwvi.circus.daemon.plist`.
  The agent starts at login and writes stdout and stderr to
  `~/Library/Logs/circus/daemon.log`.

Installation records the daemon's environment from the current shell,
including `PATH`, proxy and TLS certificate settings, XDG directories,
`CIRCUS_HOME`, `CIRCUS_NPM_REGISTRY`, `HOME`, `SHELL`, `USER` and locale
settings. It resolves `CIRCUS_HOME` and any explicit credentials path to
absolute paths. Rerun
`circus daemon install` after changing the daemon's settings. The service file
is readable by the user only; proxy variables are stored in it as set,
credentials in their URLs included. Bash commands
rebuild their environment from login Bash startup files, using the daemon's
home, shell and `LANG`.

To let remote Claude Code read PDFs, install Poppler on the device:
`apt-get install poppler-utils` on Debian or Ubuntu,
`brew install poppler` on macOS. The daemon looks for `pdfinfo`,
`pdftoppm` and `pdftotext` on its recorded `PATH` at each read, so no
restart is needed. If they are in a directory that `PATH` lacks, rerun
`circus daemon install` from a shell that has it. See
[remote mode](features/remote-mode.md#pdfs).

The daemon runs the native Codex executor for remote Codex sessions. It
downloads the worker's pinned platform package and checks its SHA-512
integrity before installing the executable under `codex/` in the daemon state
directory. Versions unused for seven days are removed. The executor runs as
the daemon user, starts in that user's home, and communicates through stdio.

| Daemon environment variable | Default | Use |
| --- | --- | --- |
| `CIRCUS_NPM_REGISTRY` | `https://registry.npmjs.org` | HTTP(S) base URL for Codex packages, with an optional mirror path and no userinfo, query or fragment. Redirects stay on the same origin. |
| `HTTPS_PROXY`, `HTTP_PROXY`, `NO_PROXY` (or lowercase) | unset | Download proxy settings. HTTP proxies can tunnel HTTPS with CONNECT. Host, port, IP and CIDR exclusions apply, and localhost and loopback addresses connect directly. |

The device daemon copies a main session's attachments into its start
directory. A copy lands in `.circus/attachments/<id>/v<version>/<name>`
as a read-only file (mode 0400) once its size and SHA-256 are verified,
and a matching cached copy is reused. A model upload needs no approval.
The daemon rejects a final symlink and requires the resolved path to stay
inside the session's start directory at scan, reopen and commit. A scan covers at
most 10,000 files, 10,000 directories and 100,000 entries. The daemon
compares the scan's fingerprint before it sends content and checks the
files again before the commit. See
[features/library-attachment.md](features/library-attachment.md#in-a-session).

The browser can download a [session file](features/files.md) or save it
as a new attachment. The daemon accepts clean absolute paths and paths
relative to the working directory. It follows links, including a final
symlink, to readable regular files anywhere on the device. A connection
allows one browser transfer at a time. The device allows two browser
readers across connections. A blocked read keeps its place through
reconnects until the filesystem call returns.

When a main session creates an agent, the daemon checks the agent's
directory first. It resolves a relative `cwd` from the main session's
start directory, follows symlinks and confirms that the result is an
existing directory. The check needs no Git and creates nothing.

The project's optional setup script prepares new worktrees. Each time a
main session launches inside a Git repository, the daemon wraps the
script and writes it to `.circus/worktree-setup.sh` at the repository
root. If the setting is empty, it removes that file instead. circus never
runs the script itself. After creating a worktree, the model runs the
wrapper inside it, as the
[main session prompt](features/agent-issue.md#main-session) tells it to.
The wrapper exports `CIRCUS_PROJECT_DIR` (the repository root it was
installed in) and `CIRCUS_WORKTREE` (the directory it runs in), then runs
the script with `/bin/bash -c`. See
[workspace preparation](wire/daemon-link.md#workspace-preparation).

## Worker service

The worker runs the agent of each session (today Claude Code) on a machine
enrolled with `circus join --role worker`. Each release has a package per
platform, `circus-worker-<tag>-<os>-<arch>.tar.gz` (`linux-amd64`,
`linux-arm64`, `darwin-amd64`, `darwin-arm64`; listed with their SHA-256
digests in the release's `latest.json`, under `worker_assets`, and in
`SHA256SUMS`). It needs Node.js 24 or later and the `circus` CLI of the same
release (for its process guard). `circus worker` installs it as a per-user
service, as `circus daemon` does for the device daemon (the Web UI's **Add
device** command runs these steps):

```sh
circus join --role worker   # paste the enrollment link
circus worker install       # download the package, install and start the service
circus worker status        # version, Node.js, service file and log command
circus worker stop          # stop until the next boot/login or start
circus worker start
circus worker restart
circus worker uninstall     # stop and remove the service and the packages (the store keeps its lock file)
```

`circus worker uninstall` leaves the installed agents and the credential in
place.

Local-mode sessions run their built-in tools on this machine, in their
working directory. Remote Codex agents use a native execution server on
the selected device, reached through the worker and daemon links. The
control plane fixes the mode during agent creation. A local agent runs only
on this machine's worker and waits while it is offline; a Codex agent
prefers the worker and provider of its last lease, then that provider on
any worker. Remote agents wait for the device to come online.
See [architecture.md](architecture.md#local-mode).

### Installing

`circus worker install` refuses without a worker credential and in a
development build (run the worker from source there, see
[worker/README.md](../worker/README.md)). It finds
Node.js as the package's launcher does (`CIRCUS_NODE`, else `node` on
`PATH`), checks that it is 24 or later and records it in the service as
found: Homebrew's `/opt/homebrew/bin/node` and system paths are links that
follow upgrades. Only a path in a per-shell or temporary location (fnm's
`fnm_multishells` links, `$XDG_RUNTIME_DIR`, the temporary directory) is
resolved to the executable it links to. It never installs Node.js. A
version-pinned path (nvm's `~/.nvm/versions/node/<version>/bin/node`) stays
as found, so removing that version stops the worker; `circus worker status`
then says the recorded Node.js is gone, and rerunning `circus worker
install` records the current one.

It downloads the package of its own version and platform from that
release, checks it against the SHA-256 digest in the release's
`latest.json` (`worker_assets`, the manifest `circus update` trusts), and
unpacks it into a temporary directory renamed to
`<data>/worker/<version>/`. A
version already there is checked against the digest of its files recorded at
unpacking, and downloaded again only when they changed. Once the service runs
the new package, `install` removes other versions. Installs, updates and
uninstalls take a lock in that directory before they read or change the
service file or the packages. `circus update` and `circus worker
uninstall` work on the installation the service file records: its
`<data>` follows from the `CIRCUS_HOME`, `XDG_DATA_HOME` and `HOME` the
service file holds, whatever the calling shell (cron, ssh, a daemon's Bash
tool) sets, and they refuse, saying so, when the service file runs
anything but a package of that store (a program of your own). `circus
worker install` uses the shell's `<data>` and leaves another store alone, so
after changing `CIRCUS_HOME` or `XDG_DATA_HOME`, run `circus worker
uninstall` before reinstalling; a store left behind is not removed by
anything, and you can delete it yourself.

The service runs the package's launcher,
`<data>/worker/<version>/circus-worker`, with `CIRCUS_NODE` and `CIRCUS_BIN`
(the installing `circus`) set, plus the same shell settings the daemon
service records (`PATH`, `CIRCUS_HOME`, `HOME`, `USER`, `SHELL`, locale, XDG
directories, TLS certificate locations and the proxy variables
`HTTPS_PROXY`, `HTTP_PROXY`, `ALL_PROXY`, `NO_PROXY` and their lowercase
forms; the worker uses them for agent downloads, and Claude Code inherits
them) and the worker's own settings when set
(`CIRCUS_WORKER_MAX_SESSIONS`, `CIRCUS_WORKER_LOG_LEVEL`,
`CIRCUS_WORKER_IDLE_SECONDS`, `CIRCUS_NPM_REGISTRY`, `CLAUDE_CONFIG_DIR`, and
Node.js's own TLS settings `NODE_EXTRA_CA_CERTS` and `NODE_USE_SYSTEM_CA`;
`NODE_OPTIONS` is not recorded).
The proxy variables are stored in the service file as set, credentials in
their URLs included; the file is readable by the user only, and nothing else
secret is written. Rerun `circus worker install` to change any of it. It
restarts after failures (systemd `Restart=on-failure`, launchd `KeepAlive`),
and stopping it signals only the worker, which ends its Claude Code
processes and releases its leases; the manager kills what is left after 30
seconds.

- **Linux (systemd)** writes `${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user/circus-worker.service`
  (`KillMode=mixed`, `TimeoutStopSec=30`). Read logs with `journalctl --user -u circus-worker.service -f`.
  As for the daemon, `sudo loginctl enable-linger <user>` keeps it running
  after logout.
- **macOS (launchd)** writes `~/Library/LaunchAgents/com.github.ericwvi.circus.worker.plist`
  (`ExitTimeOut` 30) and logs to `~/Library/Logs/circus/worker.log`.

### Running a package by hand

To run a package without a service:

```sh
tar -xzf circus-worker-<tag>-<os>-<arch>.tar.gz   # unpacks circus-worker/
circus-worker/circus-worker
```

`circus-worker/circus-worker` finds Node.js (`$CIRCUS_NODE`, else `node` on
`PATH`) and fails with a clear message when it is missing or older than 24,
with the terminal status below, after writing the reason to the stop file
(only when `CIRCUS_WORKER_STOP_FILE` is set); it may be symlinked onto
`PATH`. The package holds the built worker and its production dependencies,
nothing platform specific: regular files and directories only, as `circus
worker install` accepts nothing else.

### Settings

The worker reads the credential written by `circus join` from
`$CIRCUS_HOME/config/worker.json`, or from
`$XDG_CONFIG_HOME/circus/worker.json` with a default of
`~/.config/circus/worker.json`.

| Environment variable | Default | Values |
| --- | --- | --- |
| `CIRCUS_WORKER_MAX_SESSIONS` | `16` | Integer from 1 to 64. Each held session uses a CLI process. |
| `CIRCUS_WORKER_LOG_LEVEL` | `info` | `debug`, `info`, `warn`, `error` |
| `CIRCUS_WORKER_IDLE_SECONDS` | `3600` | Integer from 1 to 86400. An idle session can release sooner when the control plane asks (`ReleaseIdle`) to free a worker or provider slot for a queued session. |
| `CIRCUS_BIN` | `circus` on `PATH` | The `circus` binary providing `internal exec-guard` |
| `CIRCUS_HOME` | unset | Moves the credential (`config/`), installed agents (`agents/`) and the packages `circus worker install` manages (`worker/`) under one directory |
| `XDG_DATA_HOME` | `~/.local/share` | Installed agents go to `$XDG_DATA_HOME/circus/agents`, and worker packages to `$XDG_DATA_HOME/circus/worker`, when `CIRCUS_HOME` is unset |
| `CIRCUS_NPM_REGISTRY` | `https://registry.npmjs.org` | The npm registry agent packages are downloaded from (a mirror with the same layout); the digest check is the same |
| `HTTPS_PROXY`, `HTTP_PROXY`, `NO_PROXY` (or lowercase) | unset | Proxy for agent downloads, chosen as Go's `http.ProxyFromEnvironment` does (see [worker/DESIGN.md](../worker/DESIGN.md#agents)) |
| `CIRCUS_NODE` | `node` on `PATH` | The Node.js the launcher runs (24 or later) |
| `CIRCUS_WORKER_STOP_FILE` | `<data>/worker-state/stop.json` | Absolute path of the file the worker and its launcher leave the reason of a terminal stop in; `circus worker install` records it |

A worker holds up to 16 sessions by default (`CIRCUS_WORKER_MAX_SESSIONS`,
1–64), with one CLI process per held session. An idle session keeps its
lease for up to 3600 seconds by default (`CIRCUS_WORKER_IDLE_SECONDS`,
1–86400). Real turns and user actions reset the idle timer; after a
control-plane restart, a re-sent input notification also starts a full
idle period, even if there is no input to take. Cache keepalive requests
leave the idle timer unchanged, and while keepalive is on the timer is
suspended, so the worker keeps the CLI (the exact rule is in
[wire/turns.md, "States"](wire/turns.md#states)). When a queued session needs a worker or provider slot,
the control plane can ask for an idle lease back sooner. It tries eligible
leases it has yet to ask before retrying unanswered requests, preferring
leases without a hold at each step. The released session can resume on its
next input.

Claude Code keeps the worker's `HOME` and uses `<data>/claude-config`
for `CLAUDE_CONFIG_DIR`. Every CLI gets credentials and endpoint variables
from the lease provider, independently of any login on this machine (see
[worker/DESIGN.md](../worker/DESIGN.md#providers-and-the-launch-environment)).

### Claude Code on the worker

The worker ships without any agent. Install Claude Code on it from the Web
UI, on the worker's row on `/devices` (`MachineService.SetWorkerAgent`):
the worker downloads the Claude Code version its release pins (the CLI
version of its Agent SDK) from the npm registry, verifies it against the
sha512 digest built into the worker from `package-lock.json`, and installs
it under `<data>/agents/claude-code/<version>/`; the Web UI shows the
progress. Until then its sessions wait as "agent not installed".
The control plane refuses an uninstall while the worker holds a lease of a
session that runs the agent, and the worker itself uninstalls only once no
session it holds runs Claude Code; it removes only
`<data>/agents/claude-code/`, never your own Claude Code configuration and
login (`~/.claude`, `CLAUDE_CONFIG_DIR`). A worker upgraded to a release that pins another
Claude Code version shows the old install as outdated and runs nothing
with it until you choose **Update**. An agent install interrupted by a stop
or crash leaves a temporary directory under `<data>/agents/`, removed at
the next start. `CIRCUS_NPM_REGISTRY` replaces the registry, and
`HTTPS_PROXY` / `NO_PROXY` apply to the download.

Each worker's Claude Code uses the model provider chosen for it on
`/devices`; a new choice applies to the next session the worker takes.

### Terminal stops and the stop file

A worker that cannot work until something is fixed stops for good with
the terminal status, as the daemon does: when the control plane itself
refuses its credential (a 401 or 403 the control plane marks as its own,
`Circus-Auth: rejected` or `revoked`, or a rejected Hello; the same status
from a proxy or WAF in front of it is retried), when the control plane does
not accept this worker build (an incompatible Welcome), when its credential
or a setting (`CIRCUS_NPM_REGISTRY` included) is missing or invalid, and,
from the launcher, when its Node.js is missing or older than 24. On Linux
that is exit status 78, which the unit does not restart
(`RestartPreventExitStatus=78`). launchd's `KeepAlive` can only restart on a
failed exit (`SuccessfulExit` false) or not at all; it cannot exempt one
status. So on macOS the terminal status is 0, as for the daemon, and every
other failure exits 1 and is restarted.

Before such a stop the worker (or its launcher)
writes the reason to its stop file, which it removes when it starts:
`circus worker install` records the file in the service as
`CIRCUS_WORKER_STOP_FILE` (`<data>/worker-state/stop.json` of the
installing shell), so the worker, its launcher and `circus worker status`
use the same file whatever the service manager's own environment adds. It
is written atomically with mode 0600, and only its own directory is
created (0700) when missing. `circus worker status` reads it, on both
systems, and says what to do. A worker stopped by a plain `kill` (which
also exits 0 on macOS) writes none and is not reported as refused.
`circus join --role worker` (which restarts the service) and `circus
update` start it again.

The worker logs to stderr as JSON lines and shuts down gracefully on
SIGTERM or SIGINT: it stops an install in progress, stops taking leases,
closes every query, releases every lease and closes the link, within 15
seconds.

## Deleting and revoking

`circus server device list --config config.yaml` and `circus server worker list
--config config.yaml` show each machine's owner email. Use `circus server device
revoke --user <email> <name> --config config.yaml` or the corresponding
`worker revoke` command to revoke an identity and free its name for that user;
the name matches ignoring ASCII case. Signed-in users do the same for their
own devices and workers with **Delete…** in the row's menu on the Web UI's
devices page (`MachineService.DeleteDevice` and `DeleteWorker`). Deleting,
like revoking, revokes the credential (a live link closes at its next
credential check, within seconds, and sessions running on it fail), frees
the name, makes project locations on a device read as removed, and drops a
worker's provider choices and its integrator grant; the other role on the
same machine is untouched.

When the control plane proves it revoked a credential that way (a 403
marked `Circus-Auth: revoked` that names the revoked identity in
`Circus-Principal`), a daemon or worker running as the installed user
service removes itself: it removes its systemd unit or launchd agent and
deletes its credential file, then stops with its terminal status. It does
so only when the named identity is its own, the installed service still
reads that credential file, and the file still holds the credential it ran
with: after another join wrote a new one there, the service
and the file are the new credential's and stay. The worker has `circus
internal worker-rejected` do this while it still holds that credential. The
worker packages and installed agents stay; `circus worker uninstall` removes
the packages, and the installed agents stay after that too. A daemon or worker run in the foreground removes only its credential
file, on the same proof and only while the file still holds the credential
it ran with, then stops; it never changes a service. When an installed
service of the same role reads that file, the foreground process leaves it
to that service, which cleans up when it gets the same proof; while that
service is stopped, the file stays and joining again replaces it (with
`--force` when it belongs to another control plane). A
credential the control plane does not know (401, `Circus-Auth: rejected`,
as when it runs on an empty, another or a restored database) only stops
the daemon or worker, which removes nothing: fix the control plane and
start it again.

A daemon newer than its control plane keeps retrying a revoked credential
until the server is updated to identify its authentication rejections.

## Updating

Run `circus update` to install the latest CLI release. It verifies the
download's SHA-256 before replacing the executable. Use `circus update --force`
to install an older release when GitHub's latest release is older than yours.
`circus update` restarts a running daemon service when it replaces the
executable that service uses. On Linux, `circus update` may start a service
that stopped itself with exit status 78, even after a subsequent `circus
daemon stop`.

`circus update`, when it replaces the `circus` the worker service runs
with (`CIRCUS_BIN`), first downloads, verifies and unpacks the new
release's worker package (under the store's lock, which it keeps until the
end); if that fails, nothing is updated. Then it replaces the binary and
points the worker's service file at the new package, keeping its recorded
settings. Only once every service file is in place does it ask for the
restarts, all at once and without waiting for them, so `circus update` run
by a Bash tool inside the worker or the daemon, which a restart kills,
still leaves both services on the new binary. On systemd that is one
`systemctl --user try-restart --no-block circus-worker.service
circus-daemon.service` (worker first; preceded by one `start --no-block`
for a unit that stopped itself): systemctl asks for each unit's job in turn
without waiting for any, so only one request separates them. On macOS, which has no queued restart, one helper in its
own session, started once for both, does it: it reloads the worker from its
new plist (bootout, a wait for the unload of up to 45 seconds, longer than
the worker's 30-second graceful stop, then bootstrap, also after a failed
unload) and restarts the daemon in place with `launchctl kickstart -k`, as
before (its plist does not change). The helper logs each outcome to
`~/Library/Logs/circus/reload.log`, since the process that started it may
be gone. A stopped service stays stopped. `circus update` does not wait for
the restarts: it says they were requested and to check them with `circus
worker status` and `circus daemon status`, where a worker that stopped for
good says why (its stop file). A request that fails is an error; one that
covered both services is reported once, naming both. Nothing is rolled
back, and the previous worker version stays installed until the next
switch or install (the old worker may use it until its restart is done). A failed switch restores the service file,
removes nothing and fails the command; when the CLI is already current but
the worker service runs another version, `circus update` finishes the
switch. A `circus join --role worker` restarts a worker service that reads
the replaced credential.

### Updates from the Web

The control plane reads the latest release manifest at start and every six
hours (`release_check` in the server configuration; see
[operations.md](operations.md#configuration)). It offers an update on the
card of a device or worker that is online as the installed service and
whose version is an older release, and keeps at most one update per
machine. Starting one sends `UpdateMachine` to one online role of the
machine (the daemon first), which runs `circus update`; the update
completes when a role of the machine connects with a version at least the
target, and fails when the executor reports an error or a deadline passes
first. See `internal/controlplane/updates` and
[wire/daemon-link.md, "Machine updates"](wire/daemon-link.md#machine-updates).
