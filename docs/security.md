# Security model

English | [中文](security.zh.md)

This page describes the security model as the code implements it today.
circus is early, single-user software: read "Limits" at the end before
exposing a control plane to anyone else. Statements that could not be
confirmed in the code are marked **unverified**.

## Identities and credentials

| Who | Credential | Where it is checked | Stored as |
| --- | --- | --- | --- |
| Web user (human) | password, or an OIDC login | `internal/auth` (`WebService`) | bcrypt hash; OIDC issuer/subject bindings |
| Browser | session cookie | every Connect call and Web HTTP handler | SHA-256 of the cookie token |
| First user (setup) | setup token in the startup log | `AuthService.Setup` | hash in memory only, per server run |
| Device (daemon role) | long-term bearer token | link upgrade at `/v1/link/daemon` | SHA-256 in SQLite; plaintext in the machine's `daemon.json` |
| Worker (worker role) | long-term bearer token | link upgrade at `/v1/link/worker`, Ledger and call RPCs | SHA-256 in SQLite; plaintext in the machine's `worker.json` |
| A machine joining | one-time enrollment token | `Enroll` | SHA-256 in SQLite |

### Web users

The numbers and configuration for everything in this section are in
[operations.md](operations.md#first-start-and-the-super-user) and the
sections after it.

- **Setup.** The first user is created through a setup link that the
  server logs on a start without a super user. The token lives only as a
  hash in memory, changes on every restart and is unusable once the super
  user exists. It is the only secret circus logs: treat the log as
  sensitive until setup is done.
- **Passwords** are bcrypt hashes. Failed attempts are rate limited per
  email and IP and per IP alone, and bcrypt work is bounded.
- **OIDC** (optional) uses PKCE, state and nonce, and accepts only a
  verified email. An OIDC login with a verified email that matches no user
  creates a new ordinary user, so everyone the identity provider lets sign
  in to the configured client gets an account. circus trusts the identity
  provider to mark an email verified only when the account owns it.
- **Browser sessions** are random tokens in an HttpOnly, SameSite=Lax
  cookie (Secure unless `dev_insecure`) with an idle and a maximum
  lifetime; only their hash is stored.
- **Cross-origin requests.** The Connect API checks a supplied Origin
  against `public_url` when configured. Otherwise the SameSite=Lax cookie is the only
  protection against cross-site requests. Set `public_url` for any
  deployment beyond loopback. The terminal WebSocket always checks Origin
  (see [Interactive terminals](#interactive-terminals)).

### Machine credentials

- **Enrollment.** A signed-in user (`MachineService.CreateEnrollLink`) or an
  administrator with database access (`circus server enroll-token create`)
  issues a short-lived link holding one one-time token per role.
  `circus join` exchanges it in one transaction for an identity and a
  long-term token. Every token failure (unknown, used, expired, wrong role)
  is the same error. The token lifetime and the per-user limits on unused
  tokens and live machines are in
  [operations.md](operations.md#machines-and-enrollment).
- **Rejoin.** Any join replaces the user's offline device or worker of
  the same role and reported machine id (one per machine); it is refused
  while that one is online. Replacing it only frees a slot and a name for
  the identity the token could enroll anyway; a machine id copied to
  another machine shows as a duplicated machine while both are online. A
  rejoin link also names a device or worker it replaces wherever it ran;
  that decision is made when the link is issued, never from what the
  joining machine reports.
- **Long-term tokens** are random, base64url-encoded, stored only as
  SHA-256 hashes and compared in constant time. They never appear in logs
  or error strings. On the machine they sit in a credential file written
  with mode 0600 in a 0700 directory; the CLI refuses a file that group or
  others can read. Without a link argument `circus join` reads the link
  from stdin (a prompt without echo on a terminal), which keeps it out of
  the process list and the shell history.
- **Machine-reported facts** (machine id, host boot id, host name, OS
  user, OS, version) are recorded for display, for linking the two roles
  of a machine and for choosing which of the user's own identities a join
  replaces, and are never an input to an authorization decision.
- **Listen mode.** `circus join --listen` writes a pending credential with
  a pairing token it generates. The control plane pairs by calling the
  machine's `ListenerService.Pair` with that token and hands it the new
  identity's long-term token; the pairing token is dropped at the first
  link authenticated with the long-term token. The control plane keeps
  that long-term token sealed with the provider key (AES-256-GCM, bound
  to the principal) to present on every dial. Tokens are compared in
  constant time. See `proto/circus/v1/listen.proto`.

There are no per-machine key pairs yet; the auth package notes them as a
planned replacement of the bearer-token layer.

### Revocation

Deleting a device or worker in the Web UI (or `circus server device|worker
revoke`) revokes its credential and soft-deletes the identity in one
transaction; its live link closes within seconds. A daemon or worker that
the control plane proves revoked (a `403` marked `Circus-Auth: revoked`
that names its own identity) removes its credential file, and its service
when it runs as one; a credential the control plane merely does not know
stops it without removing anything. The full rules are in
[devices.md](devices.md#deleting-and-revoking).

## Trust boundaries

**The control plane** is trusted by every other part. It can:

- read every user's projects, transcripts, view events and Library items;
- decrypt every model provider's secrets (it holds `provider.key`);
- send any device call to any connected device, and so run commands on
  every enrolled machine as the user that runs its daemon.

Whoever operates the control plane, and anyone who can read its data
directory and `provider.key`, has that power too.

**A device daemon** can:

- run every device call the control plane sends it, with the local
  permissions of the user running it; it does not authorize calls itself;
- read and write attachment content for transfers the control plane orders
  for its sessions.

It cannot see other devices, other users' data, sessions' transcripts or
provider secrets. Its link carries device calls and results, job
events, file transfers, Codex tunnel traffic, and terminal commands,
state and subscribed output for that device.

**A worker credential** can:

- acquire leases of its user's sessions that the control plane offers it,
  and run every session operation under the lease's epoch;
- receive, at each CLI start of a leased session, the launch environment
  of the lease's provider, including its key or token;
- submit device calls to any device of its user, with or without a
  session (`circus call` uses exactly this);
- list, read and upload the attachments of a main session it leases;
- open, check, merge and discard Ledger changesets of its user's projects
  (`circus ledger`); merging changesets it did not open, and sessions'
  changesets, needs the integrator grant.

It cannot reach another user's devices, sessions, providers or Library.
Every session operation checks the fence (session, epoch, worker, boot,
connection) in the same transaction as its effect.

**A Web user** sees and changes only their own projects, sessions,
machines, providers and Library items; every request resolves its objects
through the caller and answers `NOT_FOUND` otherwise. The super user is no
exception: `ListDevices`, for one, lists only the caller's own devices.

## Tool execution

### Where tools run

Local sessions execute built-in tools on the worker's machine, which is
also the session's device. Remote Claude Code sessions use device calls.
Remote Codex agents use the device daemon's native execution server over a
tunnel authorized by the control plane for the lifetime of the worker's
remote Codex leases on that device. See [architecture.md](architecture.md#local-mode).

### Permission modes, approvals and grants

Each session starts with a Claude Code permission mode chosen at creation
(`auto` when none): `auto`, `default`, `acceptEdits`, `dontAsk` or
`bypassPermissions`. Claude Code applies the session mode alongside
machine-managed policy and the worker's explicit SDK options, including
tool permissions, permission callbacks and hooks. Both local and remote
sessions use `settingSources: []`. Deny rules, ask rules and hooks from
user, project and local settings do not apply. In `auto`, Claude Code's own classifier decides which calls run
without asking (the Web UI: "Runs what it judges lower-risk, blocks the
rest, rarely asks"); the classifier is part of Claude Code, not
circus. `bypassPermissions` runs every call that deny rules and hooks do
not stop. Plan mode is not available: the worker removes the
`EnterPlanMode` and `ExitPlanMode` tools and does not accept `plan` as a
mode. The worker always sets `allowDangerouslySkipPermissions` so the
main session can enter bypass later. This flag alone grants no permissions.
A change applies to subsequent checks, leaving pending approvals intact.

If the Auto classifier, `dontAsk`, a deny rule or a hook blocks a call
before `canUseTool`, circus requests no approval. The model receives
Claude Code's original tool result.

When Claude Code asks the worker through `canUseTool` about a tool call
that needs **approval**, the worker requests it from the control plane.
It denies the call immediately and tells the model to wait for approval
before retrying. The user approves or denies in the Web UI. Approving creates one
**grant** and one input that retries the call. The worker lets a call run
on a grant only when `ConsumeGrant` atomically consumes a matching grant in the turn
that receives the retry. Pending requests have no timer. Each session
allows up to 32 pending requests and 32 unused grants.

A grant is for one use and matches the next call of that tool with the same
match key, which is not always the whole input. The key is a SHA-256 of:
the Bash or PowerShell command verbatim; the absolute path for Write, Edit,
MultiEdit and NotebookEdit (any content at that path); the URL for
WebFetch and the query for WebSearch; `pattern` and `path` for Glob;
`pattern`, `path`, `glob` and `type` for Grep; `subagent_type` for Agent
(any prompt to that subagent type). MCP tools
and the remaining tools hash canonical JSON of the whole input. The full table is in
[worker/DESIGN.md](../worker/DESIGN.md#approvals).

### Session attachments

The signed-in owner of an unarchived main session can preview, download
or save any regular file readable by the device daemon's OS user when
the working directory is ready and the device is online. Absolute paths
and symbolic links can reach outside the working directory. A download
goes to the browser. Saving makes a user attachment available to the
session's model. These requests do not use a worker lease.

`attachment_upload`, the main session's tool that publishes a local file
or folder as an attachment, needs no approval in any permission mode,
`bypassPermissions` included. The daemon on the session's device confines
it instead: the path must resolve inside the session's start directory
when the daemon scans it, when it reopens each file and before the commit,
so a symbolic link cannot carry an upload out of that directory. Files from
elsewhere must be copied in first, and the Bash command that copies them
goes through Bash's usual approval. A scan covers at most 10,000 files,
10,000 directories and 100,000 entries and accepts only regular files and
directories. The daemon checks the scan's fingerprint before it sends
content, and checks the files again before the commit. Agents have no
attachment tools. Downloads land as read-only copies (mode 0400) under
`<cwd>/.circus/attachments/` after their size and SHA-256 are verified.

### Model credentials inside the CLI

Every Claude Code CLI starts with the lease provider's variables in its
environment, with `CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST=1`, after the
worker removes every credential, endpoint and model variable it inherited.
Claude Code hides the API key and auth token from the tools the model
runs; the provider's custom variables, base URL and model alias variables
stay visible to them, so a tool such as `env` can print them into the
transcript and the session's events. The worker logs only the provider id and the number of
variables. See
[worker/DESIGN.md](../worker/DESIGN.md#providers-and-the-launch-environment).

## Interactive terminals

A [terminal](features/terminal.md) runs a shell with the daemon's OS user
permissions. Anyone signed in to the account can already have an agent
run commands there, so opening a terminal requires no extra confirmation.
The terminal WebSocket always requires a browser session cookie and an
Origin. With `public_url` set, Origin must match it exactly. Otherwise the
host and port in Origin must match the request's Host header. The scheme
can differ when a proxy terminates TLS. The server checks ownership on
every operation and rechecks the browser session every 30 seconds. When
the browser session has expired or was revoked, it closes the WebSocket
with status 1008. Like a `WatchSession` stream, the WebSocket also closes
after about one hour (within 10 percent), and the page reconnects.
circus neither persists nor logs terminal input or output. The model never
sees the terminal. Programs can still modify files the model can later read.

## Transport

The server runs in exactly one of three modes: TLS with `tls_cert` and
`tls_key`; plaintext behind a TLS reverse proxy (`behind_proxy`); or
plaintext for development (`dev_insecure`).

Plaintext is allowed only when both ends are on the same machine
(`internal/loopback`): a `dev_insecure` server must listen on a loopback
address, and clients accept an `http://` control plane URL only for
loopback hosts, checking both the name and the address actually bound or
dialed. `dev_insecure` also drops the Secure flag from browser cookies.
Clients verify the control plane with the system roots or the CA bundle
given to `circus join --ca-file`.

Listen mode is the exception: the machine's listener serves plain HTTP,
and the control plane dials it over `http://` or `https://`. Over HTTP
the long-term token travels in clear text; use a trusted network or an
HTTPS reverse proxy with WebSocket support in front of the listener.

Both machine links run over WebSocket with the bearer token in the
`Authorization` header of the upgrade request, checked before the upgrade.
The worker's link to the control plane never uses a proxy (agent downloads
do). Machine updates and the CLI's own update verify the SHA-256 of what
they download against the release's `latest.json`; the worker verifies
Claude Code against the sha512 digest pinned at build time.

## Secrets at rest

- **Provider secrets** (API keys, OAuth tokens and custom variable values)
  are sealed with AES-256-GCM: a random nonce per write and the provider id
  as additional data, so a sealed blob moved to another provider does not
  open. The key lives in its own file, `provider.key`, never in the
  database, and also seals listen-mode machines' long-term tokens. Its
  size and mode rules, and why it must be backed up with the database, are
  in [operations.md](operations.md#model-provider-secrets). The Web UI
  shows only the last four characters of a key or variable value.
- **Tokens** (enrollment, long-term, browser session) are stored as
  SHA-256 hashes.
- **S3 credentials** live in a separate JSON file that must be a private
  regular file (mode 0600 or stricter).
- **The OIDC client secret** can come from `CIRCUS_OIDC_CLIENT_SECRET`
  instead of the configuration file.
- **Service files** of the daemon and worker are readable by the user
  only. They hold the proxy variables as set, credentials in proxy URLs
  included, and nothing else secret.
- **Logs.** The session service never logs message or input text,
  transcript entries, tool inputs or outputs, approval text, event
  payloads, provider secrets, base URLs or custom variable names
  (`internal/controlplane/sessions/doc.go`, "Logging").

## Library and attachment previews

The Web UI previews Library files through
`GET /v1/library/items/{item}/preview` and attachments through
`GET /v1/sessions/{session}/attachments/{attachment}/preview`. Both take
an optional `path` for a file inside a folder, and the attachment endpoint
also takes `v` for a version. Each endpoint:

- requires a signed-in browser session;
- types content by sniffing it, never by name: PNG, JPEG, GIF and WebP by
  their signatures, SVG by its root element, and otherwise only valid
  UTF-8 without NUL bytes as `text/plain`; anything else is refused (415);
- caps images at 20 MiB and SVG at 5 MiB, and cuts text at 1 MiB;
- sends `Content-Security-Policy: sandbox; default-src 'none'` (plus
  `style-src 'unsafe-inline'` for SVG), `X-Content-Type-Options: nosniff`
  and `Cache-Control: private`.

The Web UI shows images, SVG included, only through `<img>` from a `blob:`
URL, never as markup in the page. It renders Markdown as untrusted: raw
HTML shows as text, images are not loaded (their alt text and URL show),
links open in a new tab, and diagrams stay code. Downloads are served as
attachments with `nosniff`. Ledger decision bodies are rendered with the
same untrusted rules ([web/DESIGN.md](../web/DESIGN.md#ledger-page)).

## Limits

- circus is built for one user and fast iteration. Several users on one
  control plane share global budgets (each user gets at most half of the
  router's budgets; two users can fill the default worker connection cap).
- The control plane and its operator are fully trusted; there is no
  end-to-end protection of transcripts or tool output from the server.
- A worker credential can run commands on every device of its user. Keep
  worker credentials, and machines that hold one, as protected as the
  devices themselves.
- Approvals guard tool use only as far as the permission mode and Claude
  Code's hooks route calls through them; `bypassPermissions` skips them.
- **Unverified:** whether the auto-mode classifier's decisions can be
  influenced by content the model reads (prompt injection) is a property
  of Claude Code and was not assessed here.
