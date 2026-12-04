# Getting started

This page runs circus on one machine: a plaintext control plane on
loopback, one machine enrolled as a device and a worker, and the
`circus call` debug client. It ends with listen mode, where the control
plane connects to the machine instead.

For what the pieces are, read [architecture.md](architecture.md) first.
For running the daemon and the worker as services, see
[devices.md](devices.md); for a real deployment, see
[operations.md](operations.md).

## Build

Building from source needs the tools listed in
[development.md](development.md#requirements). The setup page and the rest
of the Web UI are embedded only by `task build:webui`; `task build` builds a
server that serves only the APIs.

```sh
npm ci
task build:webui   # bin/circus with the embedded Web UI
```

`circus` below is `./bin/circus`.

## Try it on loopback

Three terminals and one machine are enough: a plaintext control plane on
loopback, an enrolled device daemon, and `circus call`.

```sh
# Terminal 1: write a local server config (plaintext, loopback only).
mkdir -p .tmp
cat > .tmp/config.yaml <<'YAML'
listen: 127.0.0.1:9543
db: .tmp/circus.db
dev_insecure: true
public_url: http://127.0.0.1:9543
YAML
circus server --config .tmp/config.yaml

# Open the setup link logged by the server and create owner@example.com.
# Terminal 2: issue an enrollment link for that user's email.
circus server enroll-token create --user owner@example.com --role both \
  --url http://127.0.0.1:9543 --config .tmp/config.yaml
# -> http://127.0.0.1:9543/join#<daemonToken>.<workerToken>

# Enroll this machine as both roles (paste the link, or pipe it in).
circus join --name desk
```

The setup link is printed once per server start; see
[operations.md](operations.md#first-start-and-the-super-user). Signed-in
users can also issue enrollment links from the Web UI (**Add device** on
`/devices`).

### Machine names

Without `--name` a machine joins under its short host name. Names are 1–63
characters of `A–Z a–z 0–9 . _ -`, starting with a letter or digit, and are
unique per user among live devices, and separately among live workers,
ignoring ASCII case: `Desk` and `desk` are the same name, which keeps the
casing it was joined with, and every command or tool call that names a
device (`circus call --device`, `revoke`, the Web UI) finds it in any case.

### Rejoining

A join under a taken name is refused, whichever machine holds it: choose
another `--name`. To join a machine again as one of your devices or
workers (a reinstall, a lost credential, another `CIRCUS_HOME`), rejoin
instead:

- In the Web UI, **Rejoin…** in the row's menu of an offline device or
  worker opens the add dialog for that one role, with its name fixed. Its
  command runs `circus join --force` (the machine still holds the old
  credential of that role).
- An administrator can issue the same link with `circus server
  enroll-token create --user <email> --role daemon --replace <name>` (or
  `--role worker`; not `both`).

Joining with a rejoin link replaces that device or worker in one
transaction: it is revoked exactly as deleting it would (see
[devices.md](devices.md#deleting-and-revoking)), and the new identity takes
its name; `circus join` prints `Replaced this machine's earlier daemon
"desk" (<id>).` The join is refused while the old one is online (stop it,
or delete it, first), when it was deleted since the link was issued, and
when the join passes another `--name`. Nothing the machine reports (its
machine id, its host name) decides what is replaced: only the link does.

On a both-role link each role is enrolled on its own. When the daemon joins
and the worker does not, `circus join` says how to enroll the worker alone:
`circus join --role worker` with the same link (its worker token is still
unused unless the link itself was refused), or with a new worker link.

### Run a tool on the device

```sh
# Start the device daemon in the foreground. It reconnects after network
# and server failures. It exits if the server refuses its credential
# (HTTP 401/403) or rejects its handshake (such as an unsupported version).
# When the server proves it revoked the credential (the device was deleted
# or replaced), it also removes the credential file (see devices.md).
circus daemon

# Terminal 3: run a tool on the device. Tool text goes to stdout; JSON
# status lines go to stderr.
circus call --device desk --cwd /tmp --wait bash 'echo hello from circus'
circus call --device desk read /etc/hostname
echo "new content" | circus call --device desk write /path/to/other.txt
circus call --device desk edit /path/to/note.txt --old circus --new circus-user
```

`circus call` uses the worker credential from `circus join`: it needs a
worker credential that dials the control plane.

Query and cancel drive the exit codes. Cancel prints the server's single
reply, the call's state read after the cancellation was recorded: a query
of a call still running exits 4, cancel of a running call exits 0 with
`dispatched` and interrupts the tool (exit code 143, `Command was
interrupted`):

```sh
circus call --device desk --cwd /tmp --wait bash 'until [ -f /tmp/done ]; do sleep 2; done' &
sleep 1
circus call query <call-id>   # exit 4 while Accepted/Dispatched
circus call cancel <call-id>  # exit 0
```

The call IDs come from the first JSON line on stderr of each submit. Exit
codes:

- 0: a tool result (including `is_error` results), or a cancel answered
  Cancelled or Dispatched (intent recorded);
- 1: rejected (including an unknown device name, or a revoked credential),
  lost, offline, cancelled (also when `query` finds a cancelled call), an
  unknown call ID, usage, or another local error;
- 3: outcome unknown: an Unknown answer to a submit, `query` or `cancel`, or a
  transport failure or interrupt after the submit was sent (query the call ID
  after reconnecting);
- 4: `query` found the call still Accepted or Dispatched.

A cancel of a call that had already finished answers with that outcome and
exits as above: 0 for a result (the full tool output is printed to stdout,
fetched from the daemon) or for an earlier cancellation, 1 for lost,
offline or rejected.

### Check the credentials

`circus doctor` checks each role's stored credential against the server, one
line per check (`--role` checks one role only):

```sh
circus doctor
# [daemon] control plane http://127.0.0.1:9543, principal <id>
# [daemon] ok   reachable (healthz 200)
# [daemon] ok   ready
# [daemon] ok   credential accepted
# [worker] control plane http://127.0.0.1:9543, principal <id>
# [worker] ok   reachable (healthz 200)
# ...
```

### The daemon without a server

The daemon's local harness also works without a server, reading
one protojson `DeviceCall` per line from stdin:

```sh
circus daemon call <<'EOF'
{"callId":"read-1","sessionId":"demo","read":{"path":"/etc/hostname"}}
{"callId":"bash-1","sessionId":"demo","bash":{"command":"echo hello from circus","cwd":"/tmp"}}
EOF
```

## Run an agent session

`circus call` exercises the device path only. To run a Claude Code session
from the Web UI you also need, for the same Web user:

1. a worker on the machine that holds the project's files: the released
   worker installed with `circus worker install`
   ([devices.md](devices.md#worker-service)), or the worker from source
   ([worker/README.md](../worker/README.md));
2. Claude Code installed on that worker, from the worker's row on
   `/devices`;
3. a model provider (an API key or an OAuth token), added on `/devices` and
   chosen for the worker's Claude Code;
4. a project with a location on the device: **New project** in the
   sidebar.

Sending a message from the project page creates a session and opens it.
The worker runs only local-mode sessions: it runs Claude Code's
own tools on its own machine, so the worker and the project's device must
be the same machine (see [architecture.md](architecture.md#local-mode)).

## Listen mode

Use listen mode when the control plane can reach the machine. Prepare
the credentials on the machine, then start the roles you want to pair.

```sh
circus join --listen --role both
circus daemon install
circus worker install
```

`circus join --listen` defaults to the daemon role. The daemon listens on
port 28286 and the worker on 28287. Use `--daemon-listen` and
`--worker-listen` to choose the addresses. A bare port binds on all
interfaces. Use `circus daemon` to run a daemon listener in the foreground.

Enter the printed pairing token and the machine's URL for each requested
role in the Web UI. A both-role join uses one pairing token for both
roles. Set the name in the Web dialog. HTTP carries credentials in clear
text. Use a trusted network or put an HTTPS reverse proxy with WebSocket
support in front of the listener. The control plane honors its HTTP proxy
environment variables when pairing and dialing.

To change a machine's bind address, run `circus daemon install --listen ADDR`
or `circus worker install --listen ADDR`. For a pending credential, install
prints the pairing token again. Update the corresponding URL in the Web UI
to make the control plane disconnect and dial the new address.

`circus doctor` reports each listening role's bind address, pairing
state, and whether its port is bound. `circus call` and `circus ledger`
require a worker credential that dials the control plane. To rejoin a
listening role, use `circus join --listen --role ROLE --force` and pair
through **Rejoin…** on its offline identity.

Worker Library operations use the authenticated worker link in both
dialing and listening mode. Each operation names the session and current
lease epoch. The control plane checks the lease and charges the session
user's quota and concurrency limits. File transfers run on the session's
device over its daemon link in either connection mode
([wire protocol](wire.md#library-transfers-on-the-daemon-link)).

For Web development in listen mode, see
[development.md](development.md#web-ui-against-the-control-plane).
