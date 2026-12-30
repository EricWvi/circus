# Operating the server

English | [中文](operations.zh.md)

This page is for whoever runs the control plane (`circus server`): its
configuration, sign-in, the limits of the Web API, storage, backups and
deployment. The Ledger has its own page, [ledger.md](features/ledger.md). The
security model behind these settings is in [security.md](security.md).

## Configuration

`circus server --config config.yaml` reads a required YAML file (default:
`config.yaml` in the working directory). Unknown keys are errors. Copy
[config.example.yaml](../config.example.yaml) and choose exactly one transport
mode: `tls_cert` plus `tls_key`, `behind_proxy` for a TLS reverse proxy, or
`dev_insecure` for plaintext on loopback only. The only other server flag is
`--debug`; when supplied it overrides the `debug` key, including `--debug=false`.
`listen` defaults to `:8443`. `public_url` is the browser origin and the base
URL handed to joining machines; without it enrollment uses the request URL.
`public_url` must be an origin: URLs with a path (other than `/`), query or
fragment are rejected. Behind a proxy without `public_url`, the setup banner
prints a relative path and a hint to configure the browser origin.

`release_check` (default on) makes the server read the latest circus
release from GitHub, through `HTTPS_PROXY` when set, at start and every six
hours, to offer machine updates in the Web UI
([devices.md](devices.md#updates-from-the-web)); `false` offers none and
makes no request. `config.example.yaml` lists the remaining keys (timeouts,
heartbeats, message and pool sizes) with their defaults.

Admin subcommands (`enroll-token`, `device`, `worker`) also accept
`--config` and read its `db` key; they open only an existing database:

```sh
circus server enroll-token create --user <email> --role daemon|worker|both [--replace <name>] [--ttl 1h] [--url https://host:port] [--config config.yaml]
circus server device|worker list [--config config.yaml]
circus server device|worker revoke --user <email> <name> [--config config.yaml]
```

## First start and the super user

On each start without a super user, the JSON log prints one setup banner
with a `/setup?token=...` link. This is the only logged secret: treat the log
as sensitive until setup is complete. The token exists only as a hash in
memory, changes on restart, and becomes unusable after setup. `AuthService.Setup`
creates the super user using email and an 8–72 byte password; `Login`,
`Logout` and `WhoAmI` serve browser sessions. The setup page is part of the
Web UI, so the server must embed it (`task build:webui` or the release
image).

## Sign-in and browser sessions

Signed-in users can call
`UpdateSettings` to change developer mode, auto-archive days, their name
and their appearance settings (theme, language, code font and size,
interface and content sizes), which follow them to every browser.
Developer mode defaults to off. Auto-archive defaults to 14 days and
accepts 0 (off), 7, 14, 30 or 90 days. Password hashes use bcrypt cost
12. Session cookies are HttpOnly, SameSite=Lax and Secure unless `dev_insecure`
is enabled. Idle sessions expire after 7 days; all sessions expire after
30 days. Expired sessions are deleted by the periodic cleanup. Only the
session token's SHA-256 is stored.

Failed password attempts reserve both an email/IP bucket and an independent
IP bucket before bcrypt. The email/IP bucket blocks for 3 minutes after 5
failures within 10 minutes. The IP bucket allows 50 failures, even when
emails change, then blocks for 10 minutes. Setup attempts are limited per
IP like the email/IP bucket (5 failures, then 3 minutes). Four password
comparisons run concurrently; requests queue for at most 3 seconds or until
their context ends. Queue timeout returns `RESOURCE_EXHAUSTED`.
With `behind_proxy`, limiters use the
rightmost `X-Forwarded-For` entry when it is a valid IP, falling back to the
peer address otherwise. The proxy must append or replace that header. The
first request without this header logs one warning per server run.

When `public_url` is set, Connect requests with an Origin other
than `public_url` are refused; requests without Origin (non-browser
clients) are accepted. Without `public_url` the Connect API skips this check,
and only the SameSite=Lax cookie stands against cross-site requests. Set
`public_url` for any deployment beyond loopback.

### OIDC

OIDC is optional. Configure `oidc.issuer`, `oidc.client_id`, and optionally
`oidc.client_secret` (prefer `CIRCUS_OIDC_CLIENT_SECRET`, which overrides the file value only when
non-empty), plus `oidc.display_name`. OIDC requires `public_url`; register
`<public_url>/auth/oidc/callback` with the provider. Login starts at
`/auth/oidc/login?next=/`; setup via OIDC also supplies `setup_token`.
Discovery is lazy so the server starts while the provider is offline.
PKCE, state and nonce protect the flow. Normal OIDC login is disabled until
the super user has been created. Verified UserInfo email can bind an existing
account only if it has no identity at that issuer yet; a different subject at
the same issuer is rejected as `account_conflict`. A password-created super
user can therefore bind its first OIDC identity. This trusts the configured
IdP to mark an email verified only when that account owns the address.
Existing issuer/subject identities continue to identify their original user.
A verified email that matches no user creates a new ordinary user, so
everyone the IdP lets sign in to the configured client gets an account.

## Machines and enrollment

`ProjectService` and `MachineService` (`proto/circus/v1/project.proto`,
`machine.proto`) use the same cookie and Origin rules. Any signed-in user
can call `MachineService.CreateEnrollLink` to enroll devices, workers, or both
for their account. The link uses `public_url`, expires after one hour, and
carries one token per role. Web issuance allows up to 16 unused, unexpired
tokens per user. CLI-issued tokens count toward this allowance, and the CLI
can issue tokens regardless of that count. A user can enroll up to 32 live
devices and 4 live workers. `ListDevices` lists only the caller's devices,
including when the caller is the super user. `SetWorkerGrant` turns the
integrator grant of one of the caller's workers on or off (see
[ledger.md](features/ledger.md#changesets)); `ListWorkers` shows it. The grant ends
when the worker is revoked.

The Web UI's **Add device** dialog takes an optional name, checked as it is
typed with the server's rules; the command it prints then joins with
`--name <name>`, and without one under the machine's host name.
`CreateEnrollLink` with `replace_id` issues a rejoin link for one of the
caller's devices (role daemon) or workers (role worker); `ListDevices`
reports each device's id.

## Projects

A project belongs to one Web user and has a name (trimmed, 1–64 characters,
unique per user ignoring case), an optional git repository URL and 0–16
locations. A location is a device and, optionally, an absolute path
normalized for that device's OS; without a path it stands for the device's
default directory `~/circus/projects/<project_id>` (at most one per device),
reported as `effective_path`. A user's projects hold at most 1000 entries and
4 MiB of names, repository URLs and paths together. `UpdateProject` with
`expected_updated_at_unix_ms` applies only to the version the caller read
and otherwise answers `ABORTED`. Projects bind devices owned by their
Web user. A device's `online` comes from the live daemon links of this process.

## Sessions

`SessionService` (`proto/circus/v1/session.proto`) serves sessions to the
Web UI with the same cookie and Origin rules. A session belongs to the Web
user who owns its project. Only workers of that user serve its sessions,
and session quotas apply per user. Every call resolves the session through a
project of the caller and answers `NOT_FOUND` for anything else, and
`ListSessions` without a project spans the caller's projects. It lists
unarchived sessions by default and archived sessions with `archived=true`.
`SetSessionsArchived` archives or unarchives up to 1,000 sessions at once.
Archived sessions can still run, be opened, renamed, and deleted.
`SetSessionsRead` marks up to 1,000 sessions read or unread in one request.
The `sessions` table stores the unread flag and the durable event position
used to find the first unread message. Ending a turn, creating an approval
or question, or entering the broken state sets the flag. Marking read
advances the position to the latest durable event. Marking a read session
unread moves it to just before the last turn, or to zero if there is no turn.

`CreateSession` starts in a project location (`location_index`,
or the project's last used one, which it then records) on a device of the
caller that is not revoked (`FAILED_PRECONDITION` otherwise); the server
fills `device` and the working directory (the location's path, or
its default directory, not created yet). The server also decides local
mode (`config.local`, which clients may not set). A requested worker makes
the session local when it is local to the device. Without a requested
worker, the session is not pinned and the server decides the mode by the
shared placement rule ([wire/sessions.md, "Local mode"](wire/sessions.md#local-mode)): local
when the worker local to the device can run the model with healthy quota,
otherwise by ranking every candidate together.
In local mode, Claude Code runs its built-in tools directly on the machine.
`SendMessage` records the message as a durable `KIND_INPUT_ACCEPTED` view
event and returns its seq. A repeated `client_msg_id` returns the same input
and seq. A new message or an approval resolution that takes effect also
unarchives the session. `WatchSession` replays the durable events after
`after_seq`, then follows live events, ephemeral ones
included; idle streams get a keepalive every 25 s (an ephemeral event of
kind `KIND_UNSPECIFIED`). A stream ends after about an hour (±10 %), and within 30 s of
its browser session being signed out or expiring. At most 32 streams per
Web user and 256 in all.

A user can have up to 10,000 sessions, including idle and archived sessions.
See [web-api.md, "User-side API"](web-api.md#user-side-api).

Deleting a session hides it immediately, even during a turn. The worker
interrupts the turn and gives back its lease. The control plane asks online
devices to stop background jobs and removes the session after all calls
are terminal and its lease ends. A device that reconnects with a running
job for a deleted session is asked to stop it. Project deletion hides all
its sessions, requests their job stops before removing workspace
directories, and returns the outcome per device. Project names can be
reused as soon as deletion is accepted. Session transcripts become
read-only at the entry or session storage limit. Users whose transcripts
reach the user-wide limit can finish running turns and queue more input.
Queued turns start once deletion frees enough transcript storage. Deleting
a session with Ledger changes is described in
[ledger.md](features/ledger.md#deleting-sessions-and-projects).

### Prompt-cache keepalive

The composer shows the main thread's cache
expiry whenever the worker has reported it. Enable **Keep the cache alive**
in the cache details for an individual session. The switch starts off and
archiving clears it. If the prefix is unstable or the cache already expired,
keepalive waits for another turn. A session with a stable prefix can be kept
alive while idle or waiting for an approval or an answer.

Keepalive refreshes the cache before expiry with a short, separate model
request under the same provider. The five-minute tier tries with two minutes
remaining and runs for up to two hours after the last turn ended or the
switch was enabled, whichever is later. The one-hour tier tries with ten
minutes remaining and runs for up to twenty hours, counted the same way.
A mismatch or missed refresh stops the attempts and the composer shows the
reason. A new turn or switching off and back on resets the time limit.
Failed attempts back off (at least 10 seconds on the five-minute tier and
30 seconds on the one-hour tier), with up to three attempts per cache
lifetime. Keepalive requests can
incur cache-read token charges. They appear in developer mode and leave
conversation history, unread status and session activity unchanged.
See [wire/leases.md, "Prompt-cache keepalive"](wire/leases.md#prompt-cache-keepalive).

## Database

The SQLite database defaults to `$XDG_DATA_HOME/circus/circus.db`
(`~/.local/share/circus/circus.db`); the `db` key moves it. It runs in WAL
mode with `synchronous=FULL` (`internal/store/sqlite`).

## Model provider secrets

Model provider secrets (API keys, OAuth tokens and custom variable values) are stored
encrypted with AES-256-GCM. The key is `provider.key` beside the database
(`provider_key_file` overrides the path): 32 random bytes created with mode
0600 on first start. The server refuses a key file of another size or one
readable by group or others. Back it up with the database; if it is lost or
replaced the server still starts, but every provider reports its secrets
unreadable and its sessions wait until the user enters the key (or token)
and the variable values again. The same key seals the long-term tokens the
control plane presents when it dials listen-mode machines.

## Library storage

The Library holds each user's uploaded files and folder snapshots. Each
main session also has its own attachments: the files the user attaches to
messages and the files the model publishes, in numbered versions. Choosing
a Library item for a message copies it into the session, and saving an
attachment version copies it into the Library. A saved item keeps the
source session's ID even after that session is deleted. Deleting a session
deletes its attachments. See
[features/library-attachment.md](features/library-attachment.md).

Files added to a new session's composer before the session exists are
pending attachments. They count toward the quota at once and expire after
24 hours unless the session's first message binds them. A user may hold up
to 100 pending attachments, with at most 100,000 folder entries in total,
empty files included. Cold storage removes attachment contents after 30
days by default (see [Session cold storage](#session-cold-storage)).

The `user_storage_quota_bytes` setting defaults to 20 GiB per user. The quota
combines logical session transcript bytes, the original sizes of Library
items and of every attachment version (pending attachments included), and
reservations for unfinished folder uploads. Session Web views are
excluded. Identical bytes from the same user share one stored object, and
each item or version still contributes its full size to usage. At the
quota, sessions queue before starting another turn. Uploads beyond the
quota are refused. Deleting a Library item or session, aborting or
expiring a folder upload, or clearing attachment contents triggers another
evaluation of queued sessions.

By default, the server stores Library objects in `library/` beside the
SQLite database. Set `storage.backend: local` and optionally set
`storage.local_dir` to choose another directory. To use S3-compatible
storage, set `storage.backend: s3` and configure `storage.s3.endpoint` as an
HTTP or HTTPS origin, an existing `bucket`, optional `region` and key
`prefix`, and `path_style: true` if the endpoint needs path-style addressing.
An unreachable bucket leaves the control plane running. The server logs
the startup failure and Library requests return unavailable until a
bucket probe succeeds. Put the access key in a separate private regular
JSON file (mode 0600 or stricter) at `storage.s3.credentials_file` with
string fields `access_key_id` and `secret_access_key`. Use a dedicated
directory or S3 bucket prefix for each database. Configure S3 to expire
incomplete multipart uploads so it can reclaim parts if the server stops
during an upload. With bucket versioning, deleted versions remain until the
bucket expires them.

## Session cold storage

The control plane runs session maintenance daily at 01:45 in its local time
zone (`TZ`, UTC by default in the container), with a catch-up run at startup if
the scheduled run was missed. Each run auto-archives sessions before checking
for cold storage. A session is eligible for auto-archive once both its last
activity and last unarchive are older than the user's setting. Sessions that
are archived, deleting, running, queued, unread, watched, or waiting for an
approval or answer are excluded. Auto-archive affects list visibility and
takes effect on the next list refresh.

```yaml
cold_storage:
  pack_after: 336h
  clear_after: 720h
```

Both ages are measured from the last activity. After 14 days by default,
the control plane packs the transcript, including subagent records, into
a reference-counted zstd object in the same backend as Library uploads.
The Web view stays in SQLite, and packing preserves the transcript charge.
After 30 days by default, the job replaces tool output and the images sent
inline with user messages with `[Tool result removed after 30 days]` in
the packed transcript and stored view, and recalculates usage. Until then
those images count toward the transcript cap. The Library reports the
active, packed, or cleared stage.

Once a session is cleared, the same daily job also clears each of its
attachments whose latest version is older than `clear_after`. It checks
cleared sessions again on every run, so an attachment that was too recent
is cleared later. Clearing removes the content of every version and
releases its charge in one transaction. The name and the versions' sizes
and times remain. Large folders release their stored files in batches,
and an interrupted run resumes where it stopped.

Sending work to a cold session queues it for restoration. The control plane
restores up to four sessions at a time and retries temporary storage failures.
Opening a session reads its Web view directly. If a pack is corrupt, the
session becomes broken. Accepting the history gap continues with an empty
transcript, and deleting the session releases the pack for collection.

## Upload and download limits

Uploads require Content-Length and allow up to 2 GiB per file, four concurrent
requests per user and 32 server-wide. Each pending folder upload expires
after one hour of inactivity or 24 hours from creation, whichever comes first.
A file PUT keeps its reservation active while the request runs, up to the
hard deadline. Starting or finishing a file PUT or attempting a commit on
an active upload renews its idle deadline. A user can hold four pending folder uploads. The RPC that declares
a folder authenticates before decoding, allows one manifest per user and
two server-wide, and limits each message to 62,081,658 bytes and 10,000
entries. The other Library RPCs accept requests up to 4 KiB.

Each upload uses bounded streaming buffers, including a 32 KiB input buffer
and, when needed, a single zstd encoder with a 256 KiB window. S3 buffers one
8 MiB part at a time. The server writes the stored form to one temporary file.
For local storage, it stages under the object root and publishes by rename.
For S3, it spools beside the database. With all 32 slots full, staged data
can reach about 64 GiB plus compression framing. Admission accounts for
in-flight spool bytes and leaves at least `storage.disk_reserve_bytes`
available on the staging filesystem. Zero selects the default of 1 GiB.
An upload that runs out of disk space returns HTTP 507. Published objects
awaiting garbage collection use additional space.

Each download uses a 32 KiB copy buffer and at most one zstd decoder with
a 256 KiB window. It opens one local object file or S3 response at a time.
ZIP downloads also keep a manifest and central directory for up to 10,000
paths. Budget roughly 4 MiB of active working memory for a single-file
download or 24 MiB for a ZIP. With eight concurrent downloads per user and
64 server-wide, the ZIP working sets can add up to about 1.5 GiB. All
downloads are attachments.

Browser upload reads, browser download writes and S3 transfers time out
after 60 seconds without progress. S3 upload requests retry transient
errors with backoff, and failed multipart uploads are aborted.
The cleanup timer drains batches for up to 45 seconds per minute. An
unreferenced object becomes eligible ten minutes after its last reference
is released, and a download already in progress keeps its objects pinned.

## Connection limits

`worker_connections` (default 32, at least 1; zero selects the default) bounds
authenticated worker connections. Each Web user can hold up to 16 links,
with up to 4 per credential. `circus call` links count toward these caps.
Two users can fill the default global worker connection cap. Increase `worker_connections` as the number of users grows.
A full cap answers HTTP 503. Each connection may have 64 operations open.
The daemon connection limit is fixed at 100.

Each user gets half of each global router budget for subscription slots,
pending call count and bytes, and buffered update bytes. This keeps one
user from exhausting those budgets alone. Two users together can still
fill them.

### Terminal limits

Each main session allows eight [terminals](features/terminal.md). Budget
1 MiB of daemon memory per terminal for output history, plus the processes
it runs. Each browser page opens one WebSocket for its terminals. A page
can subscribe to 16 terminals on it; a seventeenth subscription closes the
page's WebSocket. Each subscription allows 256 KiB of output in flight
before the page acknowledges it. Other messages queued for one page are
limited to 512 messages and 1 MiB; past that the server closes the page's
WebSocket too. Opening a seventeenth WebSocket for a user closes the
oldest one. Each terminal can queue up to 1 MiB of input at each hop (the
server's queue to the device, and the daemon). Input that does not fit is
dropped for that terminal only.

The terminal WebSocket always requires Origin. Set `public_url` to the
exact browser origin. If it is unset, forward the original Host header
including the port. The server compares it with the host and port in
Origin and allows different schemes so the proxy can terminate TLS.

## Memory

All daemon links share one `wire.Budget`, sized by
`send_pool_bytes` and `receive_pool_bytes` (0 = the default, twice
`wire.MinBudget`; the server refuses smaller pools and names the key and
minimum). Sizing rule: with the default 64 MiB message limit,
one link's minimum is about 262 MiB receive (4·M + 6 MiB + 4 KiB), so the
pools start at twice that. Let K be the number of devices that may stream
large (8–64 MiB) results at the same time; size receive at
max(2·Rmin, K·Rmin) plus headroom — large links measured about 250–300 MiB
each, and the conservative K × 462 MiB (one link's peak receive phase)
showed no starvation at 4/16/64 devices. `ErrBudgetExhausted` errors or
forced reconnects on large-result links mean K exceeds what the pool was
sized for. There is no per-link share yet: a few large transfers can delay
or starve other devices' results when K is not bounded; a per-link cap
(Rmin) plus a small-message reserve is planned before multi-user support.

The daemon-link pools are not the whole process budget. At the default
64 MiB message limit (M), live ownership bounds are:

| Part | Bound | Arithmetic |
| --- | --- | --- |
| Daemon links, wire | about 1,286 MiB | pools 256 + 524 MiB (2·Smin, 2·Rmin) plus 100 sockets × (5 MiB + 64 KiB) = 506 MiB; one borrowed inbound message per socket comes on top |
| Worker links (own fixed pools, default 32 sockets) | about 6.1 GiB (6,278 MiB) | 780 MiB of pools + about 4,450 MiB for 32 × (5 MiB + 64 KiB + one borrowed inbound message of 2·M + 6 MiB + 4 KiB) + about 536 MiB for 4 shared push permits covering one large outbound message each (2·M + 6 MiB + 4 KiB) + 512 MiB for small outbound updates (32 × 64 × 256 KiB) |
| Call router | 512 MiB | pending requests 256 MiB plus distinct buffered updates 256 MiB (one global charge per shared immutable clone) |
| Session service (worker-link side) | about 4,649 MiB | 8 read replies × 2·M = 1,024 MiB; 32 × 96 MiB = 3,072 MiB for converted inline requests and queued replies; session table, hint queues, reclaim and other scheduler bookkeeping about 145 MiB; log batches (32 + 1) × 5.4 MiB ≈ 178 MiB; provider reports about 230 MiB. Boot changes can also hold lease-loss log records until their links register. See `internal/controlplane/sessions/doc.go`. |
| Session watch streams | about 888 MiB | 256 streams × about 3.47 MiB each: the bus queue and the batch being delivered (2 × 272 KiB), one replay page (about 294 KiB), the stored event being converted (256 KiB, plus 512 KiB when its UTF-8 must be repaired) and its JSON encoding (up to 1.5 MiB, in a pooled buffer of up to about 1.9 MiB; SessionService does not compress responses); see `internal/controlplane/sessions/bus.go` |
| Ledger | about 2,095 MiB | `LedgerService`: 4 requests, of which at most 2 read a session's ledger (about 95 MiB each) and the others about 45 MiB = 280 MiB; the 3 ledger write slots (checks, merges and conflict reads, sessions' collections and rebases included) of up to about 199 MiB each plus 4 lighter changeset requests of up to about 36 MiB = 741 MiB; session snapshot operations, 16 at once, each holding up to about 67 MiB of device results and requests = 1,072 MiB; snapshot queues under 2 MiB; see [ledger.md](features/ledger.md#memory-use) |

The table totals about 15.34 GiB (15,708 MiB) as a worst-case live ownership
bound. RSS measures resident memory and varies with workload and allocator
behavior. The table excludes SQLite, TLS and kernel buffers, operation
scratch, and runtime overhead. Set `GOMEMLIMIT` to the Go memory budget
you can allocate to the server, leaving room for memory outside the Go
runtime. On a small machine,
lower `worker_connections` to reduce the worst-case memory budget.
Each additional worker socket adds about 155 MiB to the worker link
budget (including small updates) and about 104 MiB to the session service
(inline operations, hints and log records) at the default message limit.
Live-only session events handed to the bus are charged to each watcher's queue (at most 256 KiB of
payload each) and counted in the watch streams' figure. See
`internal/controlplane/gateway`, `internal/controlplane/workerlink`,
`internal/controlplane/sessions` (doc.go and bus.go) and
[`internal/controlplane/calls/DESIGN.md`](../internal/controlplane/calls/DESIGN.md).

## Backups

The control plane's state is:

- the SQLite database (`db`);
- `provider.key` beside it (or `provider_key_file`), without which stored
  provider secrets cannot be decrypted;
- the Library object store: the local object directory (`library/` beside
  the database, or `storage.local_dir`) or the S3 prefix;
- the Ledger repositories, `ledger/<project_id>.git` beside the database.

Back up the database and the matching local object directory or S3 prefix
together. For a consistent backup, stop the control plane before copying
them, and restore both from the same backup. Include the provider key and
Ledger repositories. In the container (`XDG_DATA_HOME=/data`) the
database, the key, local Library objects and the Ledger repositories live
under `/data/circus/` on the data volume.

A control plane restored from an older backup does not know credentials
issued after it: machines enrolled since then are refused (401) and stop
until they join again (see [devices.md](devices.md#deleting-and-revoking)).

## Releases and deployment

Pushing a `v*` tag publishes the Linux amd64 image to GitHub Container
Registry, and CLI archives and worker packages (see
[devices.md](devices.md#worker-service)) for Linux and
macOS on amd64 and arm64 to
[GitHub Releases](https://github.com/EricWvi/circus/releases). The release's
`SHA256SUMS` and `latest.json` list both: `circus update` installs the CLI
from `assets`, and `circus worker install` (also run by `circus update` for
an installed worker service) the worker package from `worker_assets` of the
release matching the CLI's version.

The image serves the embedded Web UI, APIs, and links from one origin. Copy
`config.example.yaml` to `config.yaml`, set `listen: "0.0.0.0:8443"` inside the
container, and set `public_url` to the browser-facing origin. Set
`behind_proxy: true` when a TLS reverse proxy terminates HTTPS. The port
mapping below is for a proxy running on the Docker host. Make the mounted
configuration readable by UID 65532. For OIDC, you can pass the client secret
in the container environment as `CIRCUS_OIDC_CLIENT_SECRET`.

```sh
docker run --rm --name circus -p 127.0.0.1:8443:8443 \
  --mount "type=bind,source=$PWD/config.yaml,target=/etc/circus/config.yaml,readonly" \
  --mount type=volume,source=circus-data,target=/data \
  ghcr.io/ericwvi/circus:latest
```

Open the setup link logged by the container and create the Web user before
issuing an enrollment link for that account.

```sh
docker exec circus /usr/local/bin/circus server enroll-token create \
  --config /etc/circus/config.yaml --user owner@example.com --role both \
  --url https://circus.example.com
```

Each CLI archive contains only `circus`, including the target's embedded
[ripgrep 16.0.0](../third_party/ripgrep/COPYING). On the first file search
the daemon writes `ripgrep/16.0.0/rg` under its state directory with mode
0755 by atomic rename. It checks the SHA-256 of an existing copy once
per process and again if the device, inode, size or modification time
changes. After installing a copy, the daemon tries to remove other
version directories. It needs write and execute access there. The server
image runs no daemon and includes no ripgrep.

To install the CLI, download the archive for your OS and architecture and
extract its `circus` binary into a directory on your `PATH`. The CLI archives
omit the Web UI, so `circus server` from an archive serves only the APIs.

```sh
tar -xzf circus-vX.Y.Z-linux-amd64.tar.gz
mkdir -p ~/.local/bin
install -m 0755 circus ~/.local/bin/circus
```

### Serving the Web UI

`task build:webui` builds `bin/circus` with the Web UI embedded, as the
release image does. Set `public_url` to the server's browser-facing origin
for Origin checks and setup links. The API prefixes `/circus.v1.`, `/auth/`
and `/v1/` are reserved for API routes. Missing files under `/assets/` and
missing paths with a file extension return 404. Other missing paths serve
`index.html` for client-side routing.
