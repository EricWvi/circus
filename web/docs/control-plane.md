# Running the Web UI against the control plane

English | [中文](control-plane.zh.md)

How to run the Web UI in server mode against a local control plane, with
the scripted worker and a device daemon. Back to [README.md](../README.md).

Run the control plane and the Web UI in separate terminals from the
repository root.

```sh
# Terminal 1: the control plane, with web/dev.server.yaml
# (127.0.0.1:8443, plaintext, database in .tmp/dev/circus.db).
task web:dev:server

# Terminal 2: the Web UI in server mode.
task web:dev BACKEND=server
```

On a database without a super user, the server logs a setup link (one JSON
line; the `url` field):

```
{"level":"INFO","msg":"*** Initial setup required: open the link to create the super user. ...","url":"http://localhost:5173/setup?token=...", ...}
```

The link already points at the Vite origin, because `public_url` in the dev
config is `http://localhost:5173`. Open it in the browser and create the super
user. The token is valid only for that server run. Restart the server for a
new one. Then, in a third terminal, enroll the scripted worker for the Web
account you will use to create sessions.

```sh
task web:dev:worker USER_EMAIL=dev@example.com
```

Replace `dev@example.com` with the email you used during setup. The worker
reuses its enrollment in `.tmp/dev/config/worker.json`. To enroll it for a
different Web account, stop the worker and remove that file before rerunning
the task with the new email. To start with a fresh server as well, stop the
dev processes and remove the database `.tmp/dev/circus.db` and the
development CLI files under `.tmp/dev/config`, `.tmp/dev/state` and
`.tmp/dev/cache`.

Sessions need a project location on an enrolled device. `task cli -- <args>`
runs the CLI from source with `CIRCUS_HOME=.tmp/dev`, so its credentials,
daemon state and command output stay under `.tmp/dev` and never touch an
installed circus (see [docs/development.md](../../docs/development.md#development-cli)). Enroll a
local device for the same Web user and run its daemon in another terminal:

```sh
go run ./cmd/circus server enroll-token create --config web/dev.server.yaml \
  --user dev@example.com --role daemon --url http://127.0.0.1:8443 |
  task cli -- join --role daemon --name web-dev-device
task cli -- daemon
```

Alternatively, sign in as that user and use **Add device** on `/devices`.
The dev server is a development build, so the dialog prints only the join
and daemon lines, already as `task cli --` commands; run them from the
repository root. A name typed in the dialog goes to `join --name`. Its link
points at `public_url`, the Vite origin, so the machine reaches the server
through the Vite proxy.

`task web:dev:daemon USER_EMAIL=dev@example.com` does the same in one step
(it enrolls `web-dev-daemon` the first time, under `.tmp/dev`), and
`LISTEN=1` on it and on `task web:dev:worker` exercises listen mode (see
[docs/development.md](../../docs/development.md#web-ui-against-the-control-plane)).
To run the real Node worker instead of the scripted one, see
[worker/README.md](../../worker/README.md#run-from-source).

Create a project with a location on `web-dev-device` and enter an existing
absolute directory on that device. Send a message from the project's new
session page: it creates a session and opens it. The worker streams a Markdown reply
quoting your input. The following inputs exercise specific session
behaviors.

| Input | Behavior |
| --- | --- |
| `/fake bash <command>` | Run Bash in the session's working directory. |
| `/fake read <path>` | Read a file on the device. Relative paths use the session's working directory. |
| `/fake approve <command>` | Request approval after denying Bash. An approval retries Bash in the active turn or starts a turn if idle. |
| `/fake ask` | Ask two questions (one multi-select) and end the turn. Answering them starts the next turn, which quotes the answers. |
| `/fake slow <seconds>` | Stretch the reply to exercise Interrupt and NOW input. |
| `/fake think` | Emit a thinking block before the reply. |
| `/fake crash` | Drop all local sessions mid-turn. After two seconds, start a new boot. The server records the interrupted turn. |
| `/fake blip` | Disconnect for two seconds, resume the same lease and finish the turn. |
| `/fake break` | Report failed transcript mirroring. Use RecoverSession to accept the gap. |
| `/fake job <command>` | Start a Bash job on the device and deliver its completion notice. |
| `/fake large <bytes>` | Answer a Bash use with that much output without running it (over 256 KiB, the view stores the result truncated). |
| `/fake parallel <command>` | Run Bash twice, as two tool uses of one model response. |
| `/fake error` | End the turn with an error. |
| `/fake context <percent>` | Set context usage to an integer percentage from 0 to 100. Use `80` and `95` to exercise the warning thresholds. |
| `/fake compact` | Show manual compaction, its summary and command output, then an empty result and reduced context usage. |
| `/fake compact auto` | Compact during a reply and continue answering with the reduced context. |
| `/fake retry [n]` | Emit 1–10 overload retries about one second apart, then reply normally. Defaults to 3. |
| `/fake ratelimit` | Reject the request on the five-hour limit and end the turn with an error. |
| `/fake ratelimit warning` | Show a seven-day usage warning at 90% and continue the reply. |
| `/fake refusal` | Show a partial response, an informational notice and a synthetic user note, then continue on the same model. |
| `/fake refusal fallback` | Retract the flagged partial and continue on another model for the rest of the session. |
| `/fake refusal none` | Show a refusal with no fallback model and end the turn with an error. |

Bash and Read use the real daemon and its filesystem. Stop the worker,
daemon, Vite and server with Ctrl-C in their terminals when finished.
The worker can take up to five seconds to exit when the control plane is
unreachable, while it tries to flush events and release session leases.

How the pieces fit:

- Vite proxies `/circus.v1.*` (Connect RPCs), `/auth/*` (OIDC redirects) and
  `/v1/*` (machine links, including WebSockets) to `VITE_CIRCUS_SERVER`
  (default `http://127.0.0.1:8443`). The proxy keeps
  the browser's `Host` and `Origin`, so the server's Origin check compares
  against `public_url`, the Vite origin.
- The session cookie has no `Domain` and the server redirects to relative
  paths, so both stay on the Vite origin.
- Open the UI as `http://localhost:5173`, not `127.0.0.1:5173`: another
  origin fails the server's Origin check.
- OIDC needs a provider that redirects to
  `http://localhost:5173/auth/oidc/callback`; see the commented `oidc` block in
  `web/dev.server.yaml`.

To point Vite at another control plane, set `VITE_CIRCUS_SERVER`, and make
sure that server's `public_url` is the Vite origin.
