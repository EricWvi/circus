# circus link wire protocol

This is the wire protocol between the control plane and its two kinds of
link clients: the device daemon (`/v1/link/daemon`) and workers
(`/v1/link/worker`). It is written so that a peer can be implemented without
reading Go. Transport behaviour is implemented in Go; numeric transport
limits name their Go symbols (package `wire` unless qualified). Session
processing rules define the contract the control plane's session service
(`internal/controlplane/sessions`) implements.

Protocol version: **1** (`ProtocolVersion`). Messages are the proto3 messages
in `proto/circus/v1/` (`link.proto`, `daemon_link.proto`,
`worker_link.proto`, `device.proto`, `session.proto`); TypeScript bindings are generated into
`gen/ts` (`@circus/proto`). Run `npm run build --prefix gen/ts` to produce
the exported JavaScript and declarations in ignored `gen/ts/dist`;
`npx tsc --noEmit -p gen/ts` remains the type-check gate. "MUST" marks what the Go peer enforces (breaking
it closes the link) or what Go peers rely on; "SHOULD" marks the reference
behaviour of the Go clients.

Notation: F = negotiated `max_fragment_bytes`, M = negotiated
`max_message_bytes`. KiB/MiB are powers of two.

## 1. Transport

| | Daemon link | Worker link |
| --- | --- | --- |
| Path | `/v1/link/daemon` | `/v1/link/worker` |
| Credential role | device (daemon) | worker |
| Client sends | `DaemonUplink` | `WorkerUplink` |
| Server sends | `DaemonDownlink` | `WorkerDownlink` |
| Server connection cap (HTTP 503 when full) | 100 (`gateway.Config.MaxConnections`, max 256) | 32 by default (`worker_connections` in the server config, `workerlink.Config.MaxConnections`), with at most 16 per Web user and 4 per credential (`workerlink.maxPerCredential`) |

**URL.** The credential file holds a base `control_plane_url` (no userinfo,
query or fragment). The link URL is the base with its path's trailing `/`
removed and the link path appended; `https` becomes `wss`, `http` becomes
`ws` (`loopback.linkURL`). Example: `https://cp.example/base` →
`wss://cp.example/base/v1/link/worker`.

**TLS vs plaintext (client rule, `loopback.CheckScheme`, `loopback.Client`).**
- `https`/`wss`: TLS 1.2 or later. Server certificates are verified against
  the system roots, or only against the certificates in the credential's CA
  file when one is set.
- `http`/`ws`: allowed only when the URL host is literally `localhost` or a
  loopback IP literal (`loopback.Host`), **and** the address actually dialed
  is a loopback address (`loopback.Addr`); otherwise the connection is closed
  before anything is written. No HTTP proxy is used for plaintext.
- Any other scheme is refused. Redirects are never followed.

**Upgrade request.** `GET` on the exact path (other methods: 405, other
paths: 404). Plain RFC 6455 upgrade:
- No WebSocket subprotocol is defined. The server selects none, so a client
  MUST NOT offer one (many client libraries fail the handshake when an
  offered subprotocol is not selected).
- No extensions: the server does not negotiate `permessage-deflate`.
- If an `Origin` header is sent, it must match the request `Host`, otherwise
  the WebSocket library answers 403. Non-browser clients should omit it.

**Authentication** happens before the upgrade (`auth.Admit`):
`Authorization: Bearer <token>` (scheme case-insensitive). A token is 43
characters of unpadded base64url encoding 32 bytes (`auth.TokenLen`,
`auth.TokenBytes`).

| HTTP status | Meaning |
| --- | --- |
| 401 (`WWW-Authenticate: Bearer`) | Missing, malformed or unknown token. Also on the daemon link for an unusable principal. |
| 403 | Credential revoked or identity deleted; or a credential of the other role (e.g. a daemon token on the worker link). |
| 503 | Authentication store failure; connection cap full (worker link: the total or the per-credential cap); server shutting down. |

The worker link authenticates first and then checks its cap; the daemon link
checks its cap first. After the upgrade the server re-validates the
credential about once per second (`auth.RecheckPolicy`: interval 1 s, check
timeout 5 s, max stale 30 s). A definitive revocation aborts the connection
within about one interval plus one timeout; if checks keep failing (without
a definitive answer) for 30 s, the connection is aborted too. There is no
in-band notice; the reconnect then gets 403.

**Frames.** Every WebSocket message is **binary** and carries exactly one
serialized envelope (one of the four messages above). A text message closes
the link (`WebSocket.ReadMessage`). The receiver's per-message size limit is
64 KiB during the handshake (`MaxMetadataBytes`, set in `newWebSocket`) and
F + 128 bytes after Welcome (`FrameOverhead`, set in `New`); a larger
WebSocket message fails the read and closes the link. WebSocket ping/pong
are handled by the WebSocket layer and are invisible to this protocol.

## 2. Handshake

```
client                                   server
  | -- HTTP GET + Bearer, upgrade -------> |   401/403/503 here, no upgrade
  | -- Uplink{hello} --------------------> |   first and only frame before Welcome
  | <------------- Downlink{welcome} ----- |   or Downlink{reject}, then close
  |  ... link (sections 3-6) ...           |
```

The client sends exactly one Hello and nothing else until it has read the
answer. The server reads exactly one frame as Hello. Neither side sends a
business message before Welcome. Both sides start the link (heartbeats,
fragmentation, the limits from Welcome) immediately after Welcome is
written/read.

**Timeouts.** The server bounds reading Hello and writing its answer by
10 s from the upgrade (`HelloTimeout`); on expiry it closes without a
Reject. The Go clients bound dial + upgrade + Hello/Welcome by 10 s
(`HelloTimeout` in `workerclient.Dial`; `link.Options.HandshakeTimeout`,
default 10 s, on the daemon).

### Hello (client → server)

| Field | Daemon link | Worker link |
| --- | --- | --- |
| `protocol_version` | MUST be 1 | MUST be 1 |
| `boot_id` | MUST be 1-128 bytes; a fresh UUIDv7 per process start, kept across reconnects | A worker process MUST send a fresh UUIDv7 (canonical lowercase form) per process, kept across reconnects; it is required to Attach or drive sessions. A client that only submits calls without a session (the call CLI) sends none. Anything else, or a UUIDv7 older than the worker's current boot while that boot is alive (below), is `CODE_BAD_HELLO` |
| `client_version` | informational | informational |
| `os`, `arch`, `hostname`, `machine_id`, `os_user` | sent; the identity's stored values follow each Hello | the same |
| `host_boot_id` | sent; kept with the live link | the same |
| `features` | optional capabilities for this connection | optional capabilities for this connection |

Both roles send the machine facts the enrollment reported (`circus join`,
or the listener's PairResponse): `machine_id` is the hex SHA-256 of
`circus-machine-id:` and, joined by NUL bytes, the OS machine id (or
`CIRCUS_MACHINE_ID`), `uid=<uid>`, `container=<hostname>` inside a
container and `instance=<CIRCUS_INSTANCE>` when set
(`internal/machineid`, `worker/src/machine.ts`, with shared test vectors);
`host_boot_id` is the hex SHA-256 of `circus-boot-id:` and the OS boot id,
empty when unreadable; `os_user` is the OS user's name, display only. A
value over its bound (`machine_id` 255 bytes, `os_user` 256,
`host_boot_id` 128) is ignored. None of them is used for authorization. A
link without a `machine_id` runs on the machine its identity enrolled on.
The control plane keeps each live link's machine id and host boot id: a
machine is *duplicated* while two of the user's live links (daemon or
worker) on it report different non-empty host boot ids, and a worker is
local to a device only when the worker is connected on the device's
machine id (that of the device's live link while it is online, else the
one its identity stores), the machine is not duplicated and, with the
device online, both report the same host boot (an empty one is unknown
and does not block the match). See [Local mode](#local-mode). ListDevices and ListWorkers
carry `os_user` and `machine_duplicate`.

The control plane considers the first 32 feature names and drops entries
outside 1–64 bytes of `[a-z0-9_.]`. Unknown names have no effect. The
daemon advertises `device_query.list_directory` when it accepts directory
queries, `device_query.git_remote` when it accepts git remote queries,
and `device_call.prepare_workspace` and `device_call.remove_workspace`
when it runs the `prepare_workspace` and `remove_workspace` device calls
(see "Workspace preparation").
Either role advertises `machine_update` when it runs as the installed user
service (the daemon started with `circus daemon --service`, the worker by
its launcher with `--service`) and accepts UpdateMachine (see "Machine
updates"). Both links read features the same way.
The control plane sends a feature-dependent message only when the peer
advertised the feature in its current Hello.

The control plane records each worker connection's nonempty `boot_id` as
the worker's current boot, and every connection of a boot that is still
current releases every lease the worker holds under another boot before it
is served (an
open turn becomes interrupted, the old connections get `LeaseRevoked`);
connections of any boot but the current one get no Offers. Boots are
ordered by their UUIDv7 timestamp, then by their remaining bytes. A Hello
with a boot older than the current one (a replaced process still
reconnecting) is refused with `CODE_BAD_HELLO`, releasing nothing, while
the current boot is alive: it has a connection to this control plane, it
connected or its last connection closed within the last 60 seconds, or it
holds a lease that has not expired. Otherwise the older-looking boot is accepted and becomes current
(the timestamps come from the workers' clocks, so a boot minted on a clock
that was ahead cannot lock later boots out once it is gone). Reject is
terminal for the refused process. Workers MUST ensure their old
CLI processes have exited before a new process connects. The Go call client (`internal/workerclient`, used by `circus
call`) sends no boot_id. The whole Hello envelope must decode within 64 KiB
(`MaxMetadataBytes`).

**Server decision (`AcceptHello`)**, in this order:
1. Frame does not decode, or its payload is not `hello` → Reject `CODE_BAD_HELLO`.
2. Link-specific check fails (daemon: `boot_id` empty or longer than 128 bytes; worker: `boot_id` nonempty and not a canonical UUIDv7, or older than the worker's current boot while that boot is alive) → `CODE_BAD_HELLO`.
3. `protocol_version != 1` → `CODE_VERSION_UNSUPPORTED`.
4. Otherwise → Welcome.

A Reject always carries `min_version = max_version = 1` and an empty
`message`; the server then performs a normal WebSocket close (1000).
`CODE_UNAUTHENTICATED` and `CODE_REVOKED` exist in the schema but are never
sent: authentication failures are HTTP statuses (section 1).

### Welcome (server → client)

`FillWelcome` always writes explicit nonzero limits. Defaults below are those
of `Options.defaults`; the control plane uses the same options for both links
except `max_in_flight_messages` (`controlplane/links.go`; M and the
heartbeat values are configurable, F is not).

| Field | Default | Meaning |
| --- | --- | --- |
| `principal_id` | | Device or worker id of the authenticated credential. |
| `instance_id` | | Control-plane instance; informational. |
| `heartbeat_interval_ms` | 5000 | Send period for Heartbeat, both directions. |
| `heartbeat_timeout_ms` | 15000 | Inactivity limit, both directions. Must exceed the interval. |
| `max_message_bytes` (M) | 67108864 = 64 MiB (`DefaultMaxMessageBytes`) | Largest serialized logical envelope, both directions. |
| `max_fragment_bytes` (F) | 262144 = 256 KiB (`DefaultMaxFragmentBytes`) | Largest unfragmented envelope and largest `Fragment.data`. F ≤ M. |
| `negotiated_version` | 1 | |
| `server_time_unix_ms` | server clock | See below. |
| `max_in_flight_messages` | 2 on the daemon link, 1 on the worker link (`workerlink.New`); allowed 1..2 | Max partially transferred fragmented messages per direction. |
| `max_in_flight_bytes` | 2 × M | Max sum of `total_size` of partially transferred fragmented messages per direction. |

A zero limit field is read as its default (`OptionsFromWelcome`), for
compatibility; the Go server never sends zero.

`server_time_unix_ms` is **normative on the daemon link**: it is the
control plane's clock when it wrote Welcome, on the same clock as
`DispatchCall.dispatched_at_unix_ms`. The daemon anchors it to its monotonic
clock at Welcome receipt and computes a dispatch's age as
`(now_mono − welcome_mono) + (server_time_unix_ms − dispatched_at_unix_ms)`
(`link.dispatchAge`); a Welcome with `server_time_unix_ms <= 0` is unusable
(the daemon drops the connection and retries). On the worker link the field
is set but **informational**; clients must not depend on it.

**Client checks** (`DialHello`, `OptionsFromWelcome`):
- The answer is a Welcome or a Reject; anything else is an error.
- `negotiated_version == 1`.
- `principal_id` equals the principal id stored with the credential.
- `max_message_bytes` ≤ the client's own message cap (default 64 MiB).
- The limits form a valid set: F > 0, F ≤ M, `max_in_flight_bytes` > 0,
  `max_in_flight_messages` in 1..2, interval > 0, timeout > interval.
- Daemon only: `server_time_unix_ms > 0`.

There is no version range negotiation in practice: the only version is 1 on
both sides.

**Failure classes** (reference behaviour of the Go daemon client,
`link.Client.connect`/`Run`; the Go worker client never reconnects and
returns every failure to its caller):

| Failure | Class |
| --- | --- |
| HTTP 401 or 403 | terminal: fix or replace the credential |
| Any Reject | terminal |
| Version, principal or message-limit mismatch in Welcome (`ErrIncompatible`) | terminal |
| HTTP 503, other HTTP status, network/TLS error, timeout, invalid limit set, missing server time, any later link error | retryable |

Retry backoff (daemon): equal jitter in [base/2, base], base doubling from
500 ms to 30 s, reset after a connection that lasted 60 s. A GoAway's
`reconnect_after_ms`, when nonzero, replaces the jittered delay but is raised
to at least base/2.

## 3. Framing

### 3.1 Envelopes

Each envelope has a single `oneof payload`.

| Envelope | Payload fields (number) |
| --- | --- |
| `DaemonUplink` | hello 1, heartbeat 2, fragment 3, call_ack 10, result 11, call_status 12, job_event 13, job_snapshot 14, device_query_result 15, update_failed 16, codex_tunnel_open_result 21, codex_tunnel_data 22, codex_tunnel_ack 23, codex_tunnel_close 24 |
| `DaemonDownlink` | welcome 1, reject 2, heartbeat 3, fragment 4, go_away 5, dispatch_call 10, cancel_call 11, call_query 12, list_jobs 13, stop_session_jobs 14, device_query 15, update_machine 16, open_codex_tunnel 22, codex_tunnel_data 23, codex_tunnel_ack 24, codex_tunnel_close 25, codex_tunnel_suspended 26, codex_tunnel_credit 27 |
| `WorkerUplink` | hello 1, heartbeat 2, fragment 3, submit_call 10, cancel_call 11, call_query 12, unwatch 13, attach 14, session 15, resume_leases 16, list_devices 17, report_agents 18, update_failed 19, provider_report 21, library 22, agent 23, codex_provider_report 25, get_launch_env 26, codex_account_update 27, codex_tunnel_open 28, codex_tunnel_data 29, codex_tunnel_ack 30, codex_tunnel_close 31, models_report 32 |
| `WorkerDownlink` | welcome 1, reject 2, heartbeat 3, fragment 4, call_update 10, session_reply 12, worker_event 13, library_reply 14, agent_reply 15, codex_account_command 17, codex_tunnel_open_result 18, codex_tunnel_data 19, codex_tunnel_ack 21, codex_tunnel_close 22, codex_tunnel_suspended 23, codex_tunnel_credit 24 (11 and `job_event` reserved) |

Both worker envelopes also have `uint64 request_id = 20` beside the oneof
(section 7). It is 0 (absent) on hello, welcome, reject, heartbeat and
fragment frames. The one-way provider_report, models_report, codex_provider_report and
codex_account_update uplinks and the unsolicited codex_account_command
downlink also carry 0. Worker-level get_launch_env opens an operation with
a nonzero request_id. `CodexTunnelOpen` and its matching
`CodexTunnelOpenResult` use a nonzero request ID. Later tunnel messages
carry request ID 0 and identify the tunnel by its UUID.

A received envelope MUST contain exactly one field of its `payload` oneof,
encoded as a length-delimited field (`scan`). Other known fields
(`request_id`) and unknown fields next to it are ignored by this check, but
an envelope whose only payload is a field number the receiver does not know
is rejected ("missing envelope payload"), so adding a payload type is a
breaking change for older peers.

`hello`/`welcome`/`reject` are only valid in the handshake. After Welcome
they are unexpected business messages: the worker-link server and the Go
daemon client close the link; the daemon-link server ignores them.
`heartbeat` and `fragment` belong to the transport and are never delivered
to the application.

### 3.2 Classes and ordering keys

The sender classifies every message (`classify`). Class and key are local
scheduling metadata; nothing about them is on the wire.

| Payload | Class | Ordering key |
| --- | --- | --- |
| heartbeat, go_away, call_ack | Control | none |
| list_jobs, stop_session_jobs, unwatch, attach, resume_leases | Barrier | none |
| dispatch_call, submit_call, cancel_call, call_query, call_update | Data | `call/<call_id>` |
| device_query, device_query_result | Data | `device_query/<request_id>` for valid IDs |
| job_event (daemon uplink) | Data | one key for the whole boot |
| session (worker uplink) | Data | `session/<session_id>` |
| agent (worker uplink) | Data | `agent/<session_id>` |
| library (worker uplink) | Data | `library/<session_id>` |
| library_transfer, cancel_library_transfer, library_transfer_request, library_transfer_result | Data | `library/<transfer_id>` |
| library_transfer_reply | Data | `library/<transfer_id>` resolved from its request |
| models_report, codex_provider_report, codex_account_update, codex_account_command | Data | `provider/<provider_id>` for valid IDs |
| open_codex_tunnel, codex_tunnel_* | Tunnel | `codex_tunnel/<tunnel_id>` |
| list_devices, report_agents, get_launch_env, session_reply, library_reply, agent_reply, worker_event, update_machine, update_failed, provider_report | Data | none |
| result, call_status, job_snapshot (and hello, welcome, reject) | Data | none |

Independently of the class, a message is **small** if its serialized
envelope is ≤ F bytes (sent as one frame) and **large** otherwise (sent as
fragments). Ordinary and control messages have three service categories: control, small business
(Data/Barrier ≤ F), large (anything > F, including a large control such as
an oversized `call_ack`).

Tunnel envelopes use one physical frame and bypass ordinary barriers.
The sender rotates among ready tunnel keys and gives tunnel traffic one
frame after eight ordinary frames when both have work. Fragments of a large
control count toward that share. Heartbeats and short urgent controls keep priority. An Ack or Credit may pass queued
Data on the same key within a binding.

Rules the sender enforces (`blocked`):
- Messages with the same nonempty key are written in enqueue order, and a
  later one is not started until the earlier one is completely written.
- A Barrier waits for earlier ordinary Data/Barrier messages to finish.
  Later Data/Barrier messages wait for the barrier. A queued Library frame
  can yield its place to a barrier for ordinary business traffic.
- Control messages are never held back by keys or barriers.
- Messages without a key have no order relative to anything else.

### 3.3 Fragmentation

A logical envelope larger than F is serialized once and cut into chunks of
exactly F bytes (the last one shorter). Each chunk travels as its own frame:
an envelope of the same direction whose payload is `fragment`:

| `Fragment` field | Rule |
| --- | --- |
| `message_id` (1) | Nonzero. Assigned when the message's first fragment is written; strictly greater than every earlier `message_id` in this direction. The Go sender uses 1, 2, 3, …; receivers only require "greater than all previous". |
| `index` (2) | 0 for the first fragment, then +1 without gaps. |
| `last` (3) | True exactly on the fragment that completes `total_size`. |
| `total_size` (4) | On index 0: the full envelope size, 1..M. On every later fragment: 0. |
| `data` (5) | 1..F bytes, and never past `total_size`. |

The reassembled bytes are decoded as an envelope of the same type; it MUST
NOT itself be a `fragment`. proto3 omits zero values, so `index` 0,
`last` false and `total_size` 0 are absent on the wire. Observed Go frames
for a 614426-byte `WorkerUplink` with F = 256 KiB (`1a` = field 3, LEN):

```
index 0: 1a 8a8010 | 08 01 | 20 9ac025 | 2a 808010 <262144 bytes>   (no index, no last)
index 1: 1a 888010 | 08 01 | 10 01     | 2a 808010 <262144 bytes>
index 2: 1a a4c005 | 08 01 | 10 02 | 18 01 | 2a 9ac005 <90138 bytes>
```

`WorkerDownlink`/`DaemonDownlink` use field 4 (`22`). Fragment framing costs
at most 38 bytes with maximal varints, well inside the 128-byte allowance
(`FrameOverhead`).

**Sender rules** (`Link.send`, `canStart`):
- Envelope ≤ F → one frame; > F → fragments; > M → not sendable.
- A fragmented message larger than `max_in_flight_bytes` is not sendable.
- A new fragmented message may start only while fewer than
  `min(2, max_in_flight_messages)` fragmented messages are partially written
  and the sum of their `total_size` plus the new one is ≤
  `max_in_flight_bytes`. A message stops counting once its `last` fragment
  is written.

**Receiver rules** (`reassembler.add`; every violation closes the link):
- `message_id` 0, empty `data` or `data` > F.
- A fragment for an unknown `message_id` must have index 0, a `message_id`
  greater than every earlier one, and `total_size` in 1..M.
- Starting a message when `max_in_flight_messages` messages are already
  partial, or when the sum of partial `total_size` values would exceed
  `max_in_flight_bytes`.
- `total_size` on a continuation; wrong `index`; data beyond `total_size`;
  `last` not set exactly on the completing fragment.
- An unfragmented (non-`fragment`) frame larger than F.
- A reassembled envelope that is a `fragment`, or that fails section 5.
- Reassembly idle timeout: a partial message that receives no fragment for
  the receiver's fragment timeout. This is a local setting, not negotiated
  (`Options.FragmentTimeout`, default = heartbeat timeout, 15 s). The timer
  restarts with each fragment of that message, so other traffic does not
  keep a stalled message alive.
- End of stream (even a clean close) while any message is partial.

A message smaller than F that arrives fragmented is accepted. Frames of
different messages, unfragmented messages and heartbeats may arrive between
the fragments of a message.

### 3.4 GoAway and orderly close

**GoAway** exists only in `DaemonDownlink`. The daemon-link server sends it
with `REASON_SUPERSEDED` (a newer connection of the same device registered)
or `REASON_SHUTTING_DOWN`, always with `reconnect_after_ms = 0` today
(`gateway.requestClose`). It is a Control message, so it can arrive before
business messages queued earlier. The server then stops accepting new
sends, flushes what is already queued (including the rest of any partial
fragmented message), and closes the WebSocket with 1000, all bounded by the
heartbeat timeout; past that it aborts. The Go daemon, on GoAway, stops
processing received messages, flushes its own queue, closes with 1000 and
reconnects after the delay from section 2. The worker link has no GoAway:
worker-link shutdown and revocation abort the connection.

**Orderly close** (`Link.Shutdown`): stop accepting sends, stop sending
heartbeats, write every queued frame, then a WebSocket close with status
1000. The receiver treats a 1000 close (or EOF) that arrives after a
complete frame with no partial message as graceful and still delivers
everything already received. Any other close status, a TCP reset, or a
close with a partial message is an error. On every error the Go side aborts
the TCP connection without a close frame, so the peer sees an abnormal
closure (1006).

## 4. Liveness

- **Heartbeats.** Each side sends `Heartbeat{seq, sent_unix_ms}` every
  `heartbeat_interval_ms`, whether or not other traffic flows. `seq` starts
  at 1 and increases by 1; both fields are diagnostic and ignored by the
  receiver. Heartbeats are Control; the Go sender keeps at most one unsent
  heartbeat queued and sends none once shutdown has started.
- **Activity.** Any received frame counts: heartbeat, fragment or other
  envelope. WebSocket pings do not.
- **Timeout.** No frame for `heartbeat_timeout_ms` closes the link. The Go
  timer runs every `min(heartbeat interval, fragment timeout)` (5 s by
  default), so detection takes 15-20 s at the defaults.
- **Throughput.** Liveness is per complete frame: one fragment frame must
  arrive within the heartbeat timeout even when two large messages share the
  link. Plan for more than 2 × F / timeout of usable bandwidth (about
  35 KiB/s at the defaults), plus control and small traffic; use a smaller F
  on slower links.
- **Consumer stall (local).** When a Go reader has a frame but no room to
  accept it (its consumer is not draining, or a shared memory pool is
  full), it stops reading. The inactivity and fragment deadlines pause while
  it waits and resume (shifted by the pause) afterwards; the wait is capped
  at `MaxConsumerStall` (default = heartbeat timeout, 15 s), after which the
  link closes (`ErrConsumerStalled`/`ErrBudgetExhausted`). From the peer's
  side the Go endpoint may stop reading for up to that long while its
  writer keeps sending heartbeats. A peer must therefore judge liveness only
  by frames it receives, not by its own writes making progress. A peer MAY
  apply the same pause rule to its own reader.

The link closes on: heartbeat timeout, reassembly timeout, any protocol
violation (sections 3 and 5), consumer stall, the sender's own queue
overflowing (`ErrQueueFull`; Go defaults 256 messages or 2 × M bytes,
local), credential revalidation failure, GoAway/shutdown, or
application-level failures listed in section 7. A full ordinary send queue
returns `ErrBusy` for a `session_reply`. The worker link retries the reply
within `sendBusyLimit` (10 s) and closes the link if the deadline expires.

## 5. Decode limits

A receiver checks the protobuf wire structure before decoding (`scan`,
`scanMessage`). Every violation is a protocol error that **closes the link**;
no frame is dropped silently. The Go sender runs the same scan on its own
message before queueing it and refuses it locally (`ErrTooLarge`) without
closing; other senders MUST NOT send what the scan would reject.

**Size limits by payload** (`payloadLimit`; measured on the whole envelope):

| Payload | Max envelope bytes |
| --- | --- |
| dispatch_call, submit_call, result, call_status, call_ack, call_update, session, session_reply, agent, agent_reply, issue, issue_reply, raw_file, raw_file_result, scan_native_memory, scan_native_memory_result | M |
| library, library_reply, library_transfer, cancel_library_transfer, library_transfer_request, library_transfer_reply, library_transfer_result | min(F, 256 KiB), always unfragmented |
| job_snapshot | 8 MiB (`MaxSnapshotBytes`) |
| device_query_result | 4 MiB (`MaxDirectoryResultBytes`) |
| fragment | F + 128 (`FrameOverhead`) |
| everything else (hello, welcome, reject, heartbeat, go_away, cancel_call, call_query, device_query, unwatch, list_jobs, stop_session_jobs, job_event, attach, resume_leases, list_devices, report_agents, worker_event, update_machine, update_failed) | 64 KiB (`MaxMetadataBytes`) |

Further size rules:
- call_status, call_ack, call_update: envelope size minus the encoded size of
  all embedded `DeviceResult` messages ≤ 64 KiB; only result output may be
  large.
- Every `JobEvent` message anywhere in the tree (including
  `JobSnapshot.jobs`) ≤ 64 KiB encoded.
- `session` envelopes other than AppendTranscript and PublishEvents ≤ 64 KiB
  (`MaxMetadataBytes`). This limit binds before the repeated-field caps
  below: those are upper bounds that are never all reachable together in one
  request, so a worker splits large mark sets across several requests
  (section 7).
- AppendTranscript batches contain ≤ 8 MiB of encoded `entries` fields
  (`MaxTranscriptBatchBytes`), or exactly one larger entry fitting M together
  with its envelope.
- The TypeScript worker applies a local send budget of `min(M, 32 MiB)` to
  a single uplink request, including 16 bytes reserved for a possible
  Unwatch. Requests exceeding this budget, including oversized individual
  records, fail locally.
- Unfragmented frames ≤ F; reassembled envelopes ≤ M (section 3.3).

**Structure limits** (per envelope, counted over the whole tree):

| Limit | Value |
| --- | --- |
| Message nesting depth, envelope included | 32 (`scanMessage`, `RecursionLimit`) |
| Message nodes (envelope counts as one) | 8192 (`MaxDecodeNodes`) |
| Field occurrences: every tag at every level, unknown fields included; every packed element counts separately | 65536 (`MaxDecodeFields`) |
| `JobSnapshot.jobs` elements | 4096 (`MaxSnapshotJobs`) |
| `ListDirectoryResult.entries` elements | 1000 (`MaxDirectoryEntries`) |
| `ScanNativeMemoryResult.Scan.files`, `ScanNativeMemoryResult.Scan.skipped` | 200 each, with 200 combined at the application layer |
| `LibraryTransferRequest.DeclareFiles.files` | 1000 |
| `IssueRequest.Create.depends_on`, `IssueRequest.Update.add_depends_on`, `IssueRequest.Update.remove_depends_on`, `IssueRequest.Comments.comment_ids` | 65534 each, subject to the envelope field budget. The issue handler enforces the smaller operation limits and returns a rejection. |
| `Issue.depends_on`, `IssueReply.ReadResult.dependencies`, `IssueReply.BriefResult.Entry.open_dependencies` | 64 each, per issue |
| `IssueReply.ReadResult.children` | 1000 |
| `IssueReply.ReadResult.participants` | 8189, subject to the envelope node budget |
| `IssueReply.ReadResult.comments`, `IssueReply.UpdatesResult.Entry.comments` | 8188 each, per issue, subject to the envelope node budget |
| `IssueReply.CommentsResult.comments`, `IssueReply.SearchResult.hits` | 50 each |
| `IssueReply.UpdatesResult.issues`, `IssueReply.BriefResult.issues` | 8189 each, subject to the envelope node budget |
| `IssueReply.BriefResult.Entry.participants` | 8188 per entry, subject to the envelope node budget |
| `AgentReply.Agents.agents` | 1000 |
| `AgentReply.Team.sessions` | 100 |
| `AgentReply.Team.Entry.busy_agents` | 8 per session |
| `AgentReply.Team.BusyAgent.issue_numbers` | 16 per agent |
| `IssueReply.BriefResult.unowned_issues` | 50 |
| `AgentRequest.Usage.agents` | 65534 packed enums, subject to the envelope field budget; the handler rejects duplicates or unsupported kinds |
| `AgentReply.Usage.entries` | 128 |
| `AgentReply.Usage.Entry.windows`, `AgentReply.Usage.Entry.efforts` | 16 windows and 8 efforts per model |
| `LibraryReply.Items.items`, `LibraryReply.Entries.entries`, `ListFolderEntriesResponse.entries` | 100, 200 and 200 respectively |
| `ToolOutput.content` elements | 128 |
| `ProjectContextResult.files` | 8185 (8192 nodes minus the seven nodes in a replay acknowledgment with environment and output) |
| `BashRequest.working_dirs` elements | 256 |
| `CallUpdate.DeviceOffline.online_devices` elements | 256 |
| `WorkerEvent.Nudge.reasons` | 6, unpacked enums |
| `GetSessionState.sections` | 5, unpacked enums |
| `Attach.agents`, `ReportAgents.agents`, `WorkerEvent.AgentsWanted.agents` | 16 each |
| `SessionConfig.cwds`, `PatchSessionState.cwds`, `SessionState.cwds` | 256 each |
| `PatchSessionState.files`, `SessionState.files` | 4096 each |
| `AppendTranscript.entries`, `SessionReply.TranscriptPage.entries` | 8189 each (8192 nodes minus the three containing messages); primarily byte-bounded |
| `ReportTurn.Persisted.input_ids`, `SessionReply.Inputs.inputs` | 32 each |
| `ReportTurn.Persisted.call_ids`, `ReportTurn.Persisted.jobs` | 1024 each |
| `ReportTurn.Persisted.late_call_ids`, `PatchSessionState.awaiting_call_ids` | 16 each |
| `PatchSessionState.returned_call_ids`, `PatchSessionState.handed_jobs` | 1024 each |
| `PatchSessionState.bgtasks_started`, `PatchSessionState.bgtasks_ended` | 64 each |
| `SessionState.jobs` | 1024 |
| `SessionState.calls`, `Recovery.calls` | 1040 each (1024 unpersisted plus 16 with a notice owed) |
| `SessionState.grants` | 32 |
| `Recovery.lost_bgtasks`, `SessionState.bgtask_stop_ids` | 64 each |
| `PublishEvents.events` | 128 |
| `ResumeLeases.leases`, `SessionReply.Resumed.leases` | 64 each |
| `SessionReply.TranscriptKeys.subpaths` | 1024 |
| `SessionReply.Devices.devices` | 256 |
| `SessionReply.LaunchEnv.env` | 72 |
| `ProviderUsage.windows` | 16 per report or provider entry |
| `CodexTunnelOpen.artifacts` | 64 at the structural decoder, 4 at open validation |
| `WorkerEvent.ProvidersWanted.providers` | 33 |
| `ModelsReport.models` | 32, checked by the report handler |
| `OfferedModel.supported_efforts`, `OfferedModel.service_tiers` | 8 each per model |
| `PrepareLedgerRequest.files`, `CollectLedgerRequest.known`, `CollectLedgerResult.changes`, `CollectLedgerResult.reverted`, `RebaseLedgerRequest.edits`, `RebaseLedgerRequest.known` | 4096 each (`MaxLedgerSnapshotFiles`) |
| `CollectLedgerResult.problems` | 1024 |

The default-device entry in `SessionConfig.cwds` is the frozen session start
directory. Later worker working-directory records do not change that entry
or the directory sent to the device when preparing an agent worktree.

User-side RPC response caps are registered in the same table:
`ListSessionsResponse.sessions` ≤ 1000, `ListApprovalsResponse.approvals` ≤ 32.
These RPCs do not run through the link decoder. The structural limits above
still apply to any combination of fields in one link envelope, even when
individual repeated fields remain below their caps.

The repeated-field caps (`repeatedLimits`) generally count all elements of
that field in the envelope. Agent usage replies count windows and efforts
separately for each model entry. Issue feeds count comments,
open dependencies and participants separately for each entry. A field reused as a message type keeps its
cap wherever it appears: `PatchSessionState.persisted` uses the
`ReportTurn.Persisted.*` caps. Also rejected: groups (wire types 3/4)
anywhere, packed encoding of repeated enums other than the
`AgentRequest.Usage.agents` filter, field number 0,
truncated or malformed fields, a known message-typed field not encoded as length-delimited, more than one payload
in the envelope, more than one `op` field in a `SessionRequest` (even the same op repeated), and anything the protobuf decoder refuses, notably
**invalid UTF-8 in a `string` field**.

**Decoded cost** (`decodedCost`):
`2 × encoded_bytes + 256 × nodes + 64 × fields + 4096`. The Go receiver
charges this estimate against its local receive memory before decoding; on
a link with a shared budget, an unfragmented frame whose cost plus its
length fits 64 KiB (`LinkReserveBytes`) uses a per-link reserve instead of
the shared pool. Codex tunnel traffic uses the shared pools outside the
liveness reserve. Library requests try the shared pool without waiting and
receive LIMIT when it has no space. This accounting is local to Go. Other
implementations can bound their memory differently.

## 6. Ordering as observed by the peer

The receiver delivers a message when its last frame arrives, so the
delivery order is the order in which messages *complete* on the wire.
WebSocket keeps frames FIFO per direction.

A peer can rely on:
- **Per-key FIFO:** messages with the same ordering key arrive in send
  order (e.g. all `CallUpdate`s of one call; `SubmitCall` before a later
  `CancelCall`/`CallQuery` of the same call; job events of one boot, which
  also carry increasing `seq`).
- **Barriers:** `ListJobs`/`StopSessionJobs`/`Unwatch`/`Attach`/`ResumeLeases` arrive after every
  ordinary Data/Barrier message sent before them. Later Data/Barrier messages
  wait for them. Earlier Library frames can yield to a daemon-link barrier.
  Codex tunnel envelopes bypass ordinary barriers in either direction.
- **Interleaving:** small messages and other messages' fragments can arrive
  between the fragments of a large message.

A peer must not assume:
- any order between messages with different keys or without a key (a
  `DeviceResult` may arrive before its `CallAck`; a small `CallUpdate` for
  call B may arrive before a large one for call A that was sent first);
- that Control messages (heartbeat, GoAway, `CallAck`) keep their position
  relative to business messages. They are sent ahead of queued business;
- that heartbeats arrive exactly every interval (one can wait behind a
  fragment being written);
- contiguous `message_id`s, or that only messages larger than F are
  fragmented.

### Native Codex tunnels on daemon links

The control plane orders `OpenCodexTunnel` for its authenticated device and
identifies the worker and boot. The daemon checks the device ID, tunnel ID and
manifest and returns one typed `CodexTunnelOpenResult`. It shares a verified
install between opens for the same version and artifact, with at most two
downloads in flight. The registry URL is set by the daemon. Downloads are
limited to 512 MiB compressed, 1 GiB decompressed and 4096 tar entries. The
daemon checks SRI before atomically publishing the executable and artifact
identity. The download idle timeout is 60 seconds and the absolute open
deadline is 30 minutes. Daemon startup clears staging left by interrupted
installs. A cache hit checks that the executable is still a regular
executable file. Expired versions are renamed out of the cache before
their files are deleted.

One `codex exec-server --listen stdio` runs per worker and device. The daemon
holds the process slot through cleanup and caps pending, live and retained
slots at 64 per device, with at most 16 bound or opening on one link. The
executor inherits the daemon environment and runs in its own session in the
user's home. The daemon logs stderr and retains its last 64 KiB. A terminal
close closes stdin and allows two seconds for exit. On Linux the daemon's
exec-guard adopts orphaned descendants, including commands in separate
sessions. The guard sends TERM, allows two seconds for exit, then kills
and reaps remaining descendants. On macOS the daemon signals the process
group, session groups, and descendants it finds at close. A process that
daemonizes itself and leaves the session and parent tree can escape on
macOS. The process exit close carries the native signal or exit code,
including zero.

The daemon removes LF and an optional CR from stdout lines and adds one LF
on stdin. Each UTF-8 JSON object can occupy up to 64 MiB and is split into
nonempty data fragments of up to 192 KiB. `end_of_message` marks the last
fragment. End-to-end sequence numbers are contiguous, and cumulative Acks
cover retained partial input or complete messages written to stdin. The daemon
keeps at most 8 MiB or 64 unacknowledged frames, stops reading stdout at the
window limit, and needs one control-plane credit per outgoing data frame.

The daemon reserves space for credited frames when it admits the binding.
If it cannot decode an Open within the receive budget, it returns a compact
refusal through the tunnel control allowance outside the liveness reserve.
The worker link preserves the operation's request ID for the same refusal.

A lost link or `CodexTunnelSuspended` fences the binding and resets its credit.
The daemon retains a running process and its stream for two minutes.
Opening while an install is pending keeps the original open deadline.
A cursor-bearing reopen from the original worker boot reclaims confirmed
frames and wakes a stdout reader blocked on the full window. It replays
the remaining frames before newly staged output. A successful Opened write
or a subsequent frame from that binding clears the suspension deadline. Already accepted input
survives the rebind, including partial messages. `NO_LEASES` or `LEASE_ENDED`
retains the process idle for ten minutes, with the earlier suspension
deadline taking precedence if already suspended. Terminal closes end the
stream, and a later cursor-bearing reopen returns `STATE_LOST`.

### Device queries on daemon links

`DaemonDownlink.device_query` asks the daemon for read-only information
outside a session. The control plane gives each query a fresh
`request_id` and tracks at most 16 on the current connection. It drops
unmatched results, removes requests on cancellation or after 10 seconds,
and fails pending requests as soon as the link closes or is superseded.
Queries have no persistent state, boot ID, resend or deduplication.

`DaemonUplink.device_query_result` echoes the ID and carries either a
query error or the result for the requested query kind. An ID outside
1–128 bytes of `[A-Za-z0-9_-]` gets `CODE_INVALID` with an empty ID. A
missing or unknown query type gets `CODE_UNSUPPORTED`. The daemon runs
up to four device queries concurrently across both kinds and answers
additional queries with `CODE_BUSY`. During shutdown it uses `CODE_SHUTTING_DOWN`
while the link can still send. An empty or mismatched outcome fails the
pending request. The Web API limits `MachineService.ListDirectory` and
`MachineService.GetGitRemote` to eight combined in-flight requests per user.

Directory listings resolve empty paths, `~`, and `~/...` using the
daemon user's home. Other paths must be absolute. Paths must be valid
UTF-8, with up to 4096 bytes and no NUL. Results carry the lexically
cleaned path and parent, preserving symlinks in the path. At the root,
the parent is empty. The home is also lexically cleaned. An unknown, relative or
non-UTF-8 home is empty, and paths that need it return
`DIRECTORY_ERROR_INVALID_PATH`.

Listings include subdirectories and symbolic links whose targets are
directories or could not be checked within the probe budget. Dot-prefixed
names are included on request. Names that are not valid UTF-8 count toward
the 20000 raw entries but are omitted from the result. The daemon sorts
directories by name in byte order and returns up to 1000. It uses a
one-entry lookahead to set `truncated` only if more raw entries exist or
it omits entries at the result cap.

Path and filesystem failures are carried in `ListDirectoryResult.error`.
If reading the listed directory has not returned after five seconds, the
daemon replies with `DIRECTORY_ERROR_TIMEOUT`. The blocked directory read
holds its query slot until it returns, including across reconnects.

After reading the directory, the daemon checks symlink targets and
`.git` markers on a best-effort basis using a separate pool of 16
probe slots. Each query can probe until two seconds from its start or
one second before its query deadline, whichever is earlier. If time
runs out or no probe slot is free, it returns the listing with the
markers it has. Unchecked entries get `git_repository = false` and
unchecked symlinks keep `symlink = true`, so a listed symlink may point
to a file and listing it yields `DIRECTORY_ERROR_NOT_DIRECTORY`. Blocked
probes hold only their probe slots until the syscall returns; the daemon
logs a warning when a listing finds every probe slot busy. On
filesystems that do not report entry types (some FUSE filesystems, XFS
without ftype), reading the directory itself stats each entry, so a hung
mount below the listed directory can still make the listing time out.

If a listing exceeds the link's size limits, the daemon reports
`DIRECTORY_ERROR_IO`. Listings larger than a frame use regular fragmentation.

Git remote queries use the same path resolution as directory listings,
with `GIT_REMOTE_ERROR_INVALID_PATH` for an invalid path. The daemon
stats the path and reports `GIT_REMOTE_ERROR_NOT_FOUND` if the path is
missing or points to a non-directory. It runs
`git -C <path> rev-parse --git-dir` to locate a repository, including a
bare repository, then `git -C <path> remote get-url origin` to obtain the
fetch URL with Git's `url.*.insteadOf` rules applied. A missing repository
or origin reports `GIT_REMOTE_ERROR_NOT_REPOSITORY` or
`GIT_REMOTE_ERROR_NO_ORIGIN`, respectively. A missing executable reports
`GIT_REMOTE_ERROR_GIT_UNAVAILABLE`.

Both commands run without a shell or prompts. They share a five-second
budget with path resolution and stat, with independent 64 KiB caps on
stdout and stderr. The daemon reports `GIT_REMOTE_ERROR_TIMEOUT` if the
budget expires and kills the subprocess group on timeout or cancellation.
The query holds its slot until stat returns and the daemon reaps its
subprocesses. The daemon waits up to one more second for an external
adopter to reap any remaining killed group members. The result carries
the trimmed URL, up to 2048 UTF-8 bytes. Scheme URLs have passwords
removed, and HTTP(S) and FTP(S) URLs have all userinfo removed.
SCP-style URLs keep their user. An empty trimmed URL or the literal `origin` is
`GIT_REMOTE_ERROR_NO_ORIGIN`. A dubious-ownership refusal, invalid URL
output or another unexpected failure is `GIT_REMOTE_ERROR_FAILED`, with
details in the daemon log.

Go sender detail, for reference only (`Link.next`): each scheduling round
writes at most one eligible control frame, then one small business frame,
then up to `min(2, max_in_flight_messages)` fragments, rotating between
started large messages. A started fragmented control message rotates like
any large message. A sender is conforming as long as it keeps the rules of
sections 3.2 and 3.3; this round structure is not required.

### Direct file orders on daemon links

`raw_file` reads or writes one absolute path under an allowed root.
`scan_native_memory` reads the selected project location's native memory.
Both use a fresh request ID and one result on the same connection. The
control plane ignores late results, fails pending orders on disconnect
or after 60 seconds, and sends no replay. The daemon runs filesystem
work off the link reader.

The scan resolves the stored absolute location path on the device. Git
finds its checkout and main working tree, including from a subdirectory
or a linked worktree. The daemon maps every UTF-16 code unit outside
ASCII alphanumerics to a hyphen. Keys over 200 characters keep the first
200 and append a hyphen and Claude Code's base-36 hash of the original
path. The daemon follows symlinks in the path to
`$HOME/.claude/projects/<key>/memory/` and opens its entries relative to
the directory descriptor. It ignores subdirectories, skips symlink
entries and checks the opened file descriptor before reading. The first
applicable skip reason is non-regular, invalid name, ASCII case-folding
collision, more than 64 KiB, or invalid UTF-8. Skipped names escape invalid
bytes as `\xNN`. Both lists are in original byte order.

Entries that vanish during inspection or open are excluded. Unreadable
directories and other file I/O failures refuse the whole scan. The
daemon stops enumerating at the first count above 200 non-directory
entries and returns `OVER_LIMIT` with that count, a zero byte count and
no lists. More than 2 MiB of accepted bytes also returns `OVER_LIMIT`,
with the entry and accepted byte counts. Two scans can run concurrently
on a daemon. Excess orders receive `BUSY` and can be retried with a fresh ID.

### Library transfers on the daemon link

The control plane resolves the session's default device and its working
directory, then sends `LibraryTransfer{transfer_id, session_id, cwd, op}` on
that user's current device connection. That exact connection owns its
transfer IDs. Downloads and uploads share two active slots. Device checks
(`Scan` and `Prepare`) share four active slots. Each class has its own FIFO.
A scan reads metadata and returns an approval fingerprint. `Prepare`
makes `.circus/` ready before the first turn, including its Git ignore
and local output directory.

A download uses `ListFolder` for a folder's layout, file sizes and SHA-256
digests. It requests missing content with `ReadChunk`. A file item supplies
its metadata with the first chunk reply. The daemon stages writes outside
the destination tree, verifies size and SHA-256 and installs files with
mode 0400 under `<cwd>/.circus/library/`. The daemon reuses copies whose
recorded digest, size, modification time, change time and inode match. A
cached folder file needs only its listing entry. The daemon
reserves the remaining write bytes before staging content. It leaves at
least 1 GiB and 5% of the destination volume free. It checks names on that
volume before writing and prunes unlisted entries in the requested folder
or subtree.

For an upload, the daemon verifies the approved fingerprint, then sends
`BeginUpload`, batches of at most 1000 `DeclareFiles` entries for a folder,
and sequential `WriteChunk` requests. It checks file identity during a
read and repeats the walk before each `CommitUpload` attempt. After a
commit returns `LIMIT`, the daemon backs off from 250 ms to at most
5 seconds before the next walk. Scan and upload skip the session's own
`<cwd>/.circus` only when it is below the chosen path. The caller may
select `.circus` itself or a path under it, such as `.circus/local/report.pdf`.
The control plane reserves bytes against the user's Library quota, validates
the manifest and offsets, publishes the objects, and commits the item with
`source_session_id`. Repeating a successful commit of an active transfer
returns the same item. Too many unfinished uploads returns `USER_LIMIT`.
The storage and item count limits return `QUOTA`.

Every order, request, reply, cancel and result fits one frame. A chunk
carries up to 192 KiB of content. The daemon keeps one request in flight
per transfer and retries `LIMIT` with a bounded backoff. The daemon sends
`Progress` within 20 seconds when local work has advanced between
requests. While a download waits for another transfer to write the same
copy, the writing transfer's progress also counts. Any request counts
toward the control plane's 60-second progress deadline. The control plane
handles requests off the receive loop with four slots per daemon link. A
slot stays occupied through the socket write of its reply. Slot or upload
receive-budget exhaustion returns `LIMIT` without waiting. The transfer
ordering key is `library/<transfer_id>`, including replies paired with a
request by request ID. Both writers serve eight ordinary business frames
per Library frame while both have eligible work. Heartbeats and small call
acknowledgements have first service.

The daemon sends one terminal `LibraryTransferResult` per accepted order
on a live connection. `CancelLibraryTransfer` interrupts the work and
releases temporary files, and later requests for that transfer receive
`Ended`. The control plane cancels on lease loss, worker disconnect or
explicit cancellation. A daemon disconnect or 60 seconds without progress
ends the transfer with `DEVICE_UNAVAILABLE`. Explicit worker cancellation
returns `CANCELED`. Transfers are connection-local and start afresh after
a disconnect. Uploads that end before commit release their reservation.

### Machine updates

UpdateMachine{update_id = 1, version = 2} asks a role that advertised
`machine_update` to run `circus update` for its whole machine: the daemon
its own executable, the worker `CIRCUS_BIN` (or `circus` on PATH), as a
child process in its own process group with the service's environment.
`update_id` is 1-128 bytes of `[A-Za-z0-9_-]` and names the attempt;
`version` is the expected release, informational. It is
`DaemonDownlink.update_machine` (16) on the daemon link and
`WorkerEvent.update_machine` (6) on the worker link's Attach stream; the
other WorkerEvent fields are offer 1, nudge 2, lease_revoked 3,
release_idle 4 and agents_wanted 5. It is a one-shot command, unlike the
WorkerEvent hints: not persisted, acknowledged, coalesced, repeated or
resent after a reconnect. A role runs at most
one such child: a command that arrives while one runs is ignored, and the
next one is taken as soon as the child has ended. The role kills the
child's process group after 4 minutes 30 seconds, and once the child has
exited, whatever it left in its group; it does not stop the child when it
shuts down itself (that shutdown is normally the restart the command asked
for). On success the role reports nothing: the service manager restarts
the services, and a role of the machine connecting with a version at least
the target completes the update. On a non-zero exit, a failure to start or
the deadline, it sends UpdateFailed{update_id, error}
(`DaemonUplink.update_failed`, or `WorkerUplink.update_failed`, answered
as in section 7) with the tail of the command's output, at most 2048
bytes. On both links the control plane keeps the last 2048 bytes of a
longer error and removes control characters other than newlines and tabs;
it ignores a report that does not name the reporter's machine's running
attempt (UpdateFailed{update_id = 1, error = 2}). A failure report, or the
deadline 5 minutes after the start, finds the update done instead when
every role of the machine already reports a version at least the target;
otherwise the report fails it, and the deadline fails it as timed out.

### Workspace preparation

A project location without a path uses the device's default directory
`~/circus/projects/<project_id>`, the project's **workspace**. Two device
calls manage it: `PrepareWorkspaceRequest` (`DeviceCall.prepare_workspace`)
creates it, clones the project's repository into it, or accepts what is
there; `RemoveWorkspaceRequest` (`DeviceCall.remove_workspace`) deletes it.
Only the control plane sends the default-workspace calls, with a `session_id` of the form
`workspace-<workspace_id>` that no session has, and only to daemons that
advertised `device_call.prepare_workspace` or `device_call.remove_workspace`
in their current Hello. Results carry `DeviceResult.prepare_workspace` or
`DeviceResult.remove_workspace`; `output` holds one human-readable line and
`is_error` matches `OUTCOME_FAILED`. Daemon failures remain `DaemonFault`s.

For an agent, the control plane sends `PrepareWorkspaceRequest.worktree`
under `worktree-<agent session id>` to the main session's connected
default device. The daemon uses the main session's starting directory.
In a repository it creates `agent/<name>` at
`<git top>/.circus/worktrees/<name>` and runs the project's setup script
there. Outside a repository it returns the shared directory. A background
result supplies the job ID for a follow-up call's `resume_job_id`.
A failed setup removes the worktree and branch before the daemon answers.

#### Daemon

**Paths.** Both calls resolve `path` like `ListDirectoryQuery.path`
(`~/` and absolute paths, valid UTF-8, at most 4096 bytes, no NUL);
`""`, `~` alone, the root and anything else are
`WORKSPACE_ERROR_INVALID_REQUEST`. A `~/` path while the home is unset,
relative or not UTF-8 is `WORKSPACE_ERROR_HOME_UNKNOWN`. Results carry the
lexically cleaned absolute path with symlinks unresolved, once it could be
resolved. A Windows daemon answers `WORKSPACE_ERROR_UNSUPPORTED_OS`.

**Preparation.** `repo_url` is at most 2048 bytes of UTF-8 without control
characters, not starting with `-`, and must be a URL whose credentials can
be located (otherwise `INVALID_REQUEST`). The daemon:

1. creates the parent directories (mode 0755). A non-directory in the way
   is `PATH_CONFLICT`; `EACCES`/`EPERM` is `PERMISSION_DENIED`;
2. takes a non-blocking `flock` on `<parent>/.<name>.circus-lock`. If it is
   held (another preparation or removal, in this daemon or another one on
   the device) the answer is `BUSY`. The kernel releases the lock when the
   daemon dies; releasing it normally also deletes the file;
3. while holding the lock, deletes `<parent>/.<name>.circus-partial-<hex>`
   (exactly 16 lowercase hex digits, the suffix clones get), the hidden
   clones of attempts that died, with the removal walk described under
   **Removal**. No other name matches, so neither lock files nor the
   clones of a workspace whose name starts with `<name>.circus-partial-`.
   If that does not finish before the call's deadline the answer is
   `BUSY`; the next attempt continues;
4. acts on the target. A symlink to a directory is resolved first; the
   clone and rename then happen beside the real directory, under its lock
   as well, and the symlink stays:

| Target | `repo_url` empty | `repo_url` set |
| --- | --- | --- |
| absent | create it → `READY`/`CREATED` | clone → `READY`/`CLONED` |
| file, special file, dangling symlink | `PATH_CONFLICT` | `PATH_CONFLICT` |
| empty directory | `READY`/`USED_EMPTY` | clone, replacing the empty directory → `READY`/`CLONED` |
| non-empty; `git rev-parse --show-toplevel` is the target itself; origin is the same remote | `NOT_EMPTY` | `READY`/`USED_REPOSITORY` |
| non-empty repository root with another origin or none | `NOT_EMPTY` | `REMOTE_MISMATCH`, `error_detail` = the existing origin (sanitized; empty without one) |
| anything else non-empty, including a subdirectory of an enclosing repository | `NOT_EMPTY` | `NOT_EMPTY` |

The daemon never modifies the target's existing contents. A clone runs
`git clone --progress -- <repo_url> <parent>/.<name>.circus-partial-<hex>`
(a full clone) and renames the result onto the target only once complete,
so a repository of the same remote at the target is always a finished
clone. If the rename finds the target no longer empty the answer is
`NOT_EMPTY`; a non-directory there is `PATH_CONFLICT`. Repeating a
successful preparation reports `READY` without changing anything.

**Agent worktrees.** The control plane sends `PrepareWorkspaceRequest.worktree`
with `session_id` `worktree-<agent_session_id>` and empty `path` and
`repo_url`. `dir` is an existing absolute start directory. If Git is
unavailable or `dir` lies outside a Git work tree, the daemon returns
`READY`/`NOT_REPOSITORY` with the resolved `dir`. Otherwise the daemon
uses Git's top level, prepares the Library's ignored `.circus/` directory,
and locks and creates `.circus/worktrees/<name>` on branch `agent/<name>`
from the specified commit-ish (default `HEAD`). Git applies its usual
upstream tracking rules. A base that cannot resolve to a commit returns
`BASE_NOT_FOUND`. Git failures return `IO` with a sanitized stderr tail.

The optional setup script runs in the new worktree under Bash with the
Bash tool's exported environment plus `CIRCUS_AGENT_NAME`, `CIRCUS_WORKTREE`
and `CIRCUS_PROJECT_DIR`. A nonzero exit or signal returns `SETUP_FAILED`.
The daemon kills processes left in the script's group when the script
exits. A service that must outlive setup must detach itself with `setsid`.
At one hour the daemon stops the script's process group and returns `TIMEOUT`.
These results and `READY` carry up to 8 KiB of combined setup output.
Once `git worktree add` starts, failure or cancellation triggers cleanup
of its registration, directory and branch before the result is returned.
The daemon deletes the branch if its tip still matches the resolved base.
Cleanup failures appear in `error_detail`.

Success returns `READY`/`WORKTREE_CREATED` with the target path, branch and
full starting commit hash. The preparation lock and record live in the
repository's common Git directory under `circus/worktrees/`. Under the lock,
the daemon atomically records the base commit before `git worktree add`
and marks the record complete after setup succeeds.

A completed record and its registered checkout return `READY` with the
recorded base, regardless of the worktree's HEAD or lock state. The daemon
prepares `.circus/` again, including restoring its `.gitignore`, and skips
setup. A registration whose checkout is gone returns `WORKTREE_EXISTS`
and leaves the repository untouched. An in-progress record permits cleanup
before trying again. An existing branch, registration or target without an
applicable record returns `WORKTREE_EXISTS`. A symlink at the target or in
its parent path returns `PATH_CONFLICT` without cleanup. Git 2.25 and later
are supported.

The call can continue as a job at its deadline, and `resume_job_id` works
as for a clone, matched by session, start directory and agent name. The
two-hour background lifetime covers Git and setup. Either time limit
returns `TIMEOUT` and ends a background job as `KILLED`.

**Same remote.** Both the origin and `repo_url` pass
`git -C <target> ls-remote --get-url`, which applies `url.*.insteadOf`
without network access. The results are compared after trimming
whitespace, trailing `/` and one `.git` suffix, lower-casing scheme and
host, dropping passwords (all userinfo for HTTP(S) and FTP(S)) and
default ports, reading `[user@]host:path` as `ssh://[user@]host/path` and
`file:///path` as `/path`.

**git.** git is found on the `PATH` of the environment Bash commands get
(the captured login-shell exports, so credential helpers and
`SSH_AUTH_SOCK` work as in Bash); none, or a file that is not executable,
is `GIT_UNAVAILABLE` (other start failures, such as a parent directory
removed meanwhile, are `IO`). It runs without a shell, in its own session
and process group, with stdin on the null device, without the
repository-locating variables of `git rev-parse --local-env-vars`, without
tracing (`GIT_TRACE*`, `GIT_CURL_VERBOSE`, `GIT_REDACT_COOKIES`), without
anything that could open a graphical prompt (`SSH_ASKPASS`, `DISPLAY`,
`WAYLAND_DISPLAY`), and with `GIT_TERMINAL_PROMPT=0`, `GIT_EDITOR=true`,
`LC_ALL=C`, `GCM_INTERACTIVE=never`, an empty `GIT_ASKPASS` (which also
stops git from using `core.askPass` or `SSH_ASKPASS`) and
`SSH_ASKPASS_REQUIRE=never`. A prompt for credentials therefore fails the
clone (`CLONE_FAILED`) instead of waiting. On Linux git gets `SIGKILL`
when the daemon dies (`PR_SET_PDEATHSIG`); on macOS, which has no such
signal, git outlives a crashed daemon until it ends on its own, and the
next attempt deletes its hidden directory under the lock. Collecting that
environment counts as tool preparation (the Bash preparation budget), not
against `timeout_ms`. When git exits, its group is killed and reaped. A
non-zero clone exit is `CLONE_FAILED`, or `NO_SPACE` if git reported
`No space left on device` or `Disk quota exceeded` (`ENOSPC`/`EDQUOT`
from the daemon's own file operations is `NO_SPACE` too); `error_detail`
carries the end of git's stderr: progress lines folded to their last
state, the last 16 lines, at most 1024 bytes of valid UTF-8. Other
filesystem failures are `IO`, with details only in the daemon log.

**Background.** The control plane sends `timeout_ms` = 120000. If the
clone is still running at the deadline, the daemon turns it into a job of
the call's session (`JobEvent`, command `git clone <sanitized URL>`; its
`output_path` is empty, since git's stderr is not kept in a file) and
answers `OUTCOME_IN_BACKGROUND` with `job_id`. The job
may run for two hours more; then its group is killed (TERM, KILL two
seconds later) and its outcome is `TIMEOUT`. It ends `EXITED` with exit
code 0 when the workspace is ready and 1 when it failed, and `KILLED`
when stopped or expired. `StopSessionJobs` of the session (and daemon
shutdown) stops it with outcome `CANCELLED`.

The daemon keeps a finished job's structured outcome for 30 minutes. A
call with `resume_job_id` naming a job of the same session and path:

- running: waits for it until this call's deadline, then answers its
  outcome, or `IN_BACKGROUND` with the same `job_id` if it still runs;
  cancelling this call stops the job (`CANCELLED`);
- finished and retained: answers the retained outcome at once;
- unknown (another session or path, restart, retention expired): prepares
  as if `resume_job_id` were empty.

`CancelCall` of a foreground preparation kills the clone's group and
answers `CANCELLED`. A stopped clone's hidden directory is deleted after
the answer, still under the lock, so a quick retry may see `BUSY`.

**Limits.** At most two preparations run per daemon, foreground and
background together; more are `BUSY` (retryable, like a held lock). Each
git output stream is captured up to 64 KiB (stderr keeps its end).

**Credentials.** `repo_url` is passed to git as given, since it may carry
the credentials the clone needs; as with a manual clone it is stored in
the clone's `.git/config` and visible in the device's process list. It
never leaves the device otherwise: results, job commands and daemon logs
carry it only with passwords removed (all userinfo for HTTP(S) and
FTP(S)) and its query string replaced by `?[redacted]`. git's stderr has
every occurrence of `repo_url` replaced by the sanitized form, then every
remaining `scheme://user:password@` (quotes in the password included)
and every scheme URL's query string redacted the same way, before it is
cut to size; if the capture lost its beginning, the first, possibly
partial, line is dropped first. The same applies to the existing origin
in a `REMOTE_MISMATCH` detail.

**Removal.** `RemoveWorkspaceRequest` is foreground only and stops at the
call's deadline (the control plane sends 30 seconds). The daemon refuses
(`REFUSED`) anything but a real directory, not a symlink, whose path is
exactly `<home>/circus/projects/<name>` for a single, non-hidden path
element `<name>`, where neither `circus` nor `projects` is a symlink and
the directory is not a mount point. A symlinked home is resolved first. It
takes the preparation's lock (`BUSY` if held), answers `OUTCOME_ABSENT`
when nothing is there, and refuses before deleting anything when
`/proc/self/mountinfo` lists a mount point below the directory (Linux).
It then removes leftover hidden clones of that workspace and deletes the
tree through directory descriptors: each directory is opened relative to
its open parent, and the descriptor that is read is the one that was
checked, so no check can be raced. On Linux the open is
`openat2(RESOLVE_NO_SYMLINKS | RESOLVE_NO_XDEV)`, which rejects a symlink
and stepping onto any mount, same-filesystem bind mounts included; a
kernel without `openat2` (before 5.6) gets `REFUSED` rather than a weaker
check (hidden clones, which the daemon made itself, fall back to the
macOS rule there). On macOS the open uses `O_NOFOLLOW` and the directory
must have its parent's `st_dev`; that covers macOS's mounts (volumes, disk
images, network and FUSE filesystems), as it has no bind mounts. Symlinks
and other non-directories inside are unlinked, never followed. A mount
found by the walk itself stops it: `REFUSED` if nothing was removed yet,
otherwise `IO`. Read-only directories the daemon user owns are made
writable before being emptied; if the removal stops, the directories it
leaves keep their original modes. A directory that writers refill while
it is being emptied is emptied again up to three times, then the removal
fails with `IO`. `EACCES`/`EPERM` is `PERMISSION_DENIED`, anything else
`IO`; if the deadline or a cancellation stops it, the outcome is
`FAILED`/`IO`. Removal fails safe: it stops at the first error, and
`error_detail` (at most 1024 bytes) says what failed, how many entries
were removed before and that the rest remains in the directory.

#### Control plane

Each project and device has at most one default workspace. A session at a
default location creates that row if needed. Sessions at explicit paths use
the existing scheduling path. Removing a location from a project leaves its
workspace and sessions in place.

| State | Control plane behavior |
| --- | --- |
| PENDING | Waits for a device connection, the preparation feature, a free preparation slot, or the end of retry backoff. |
| PREPARING | Runs a device call or follows a background job on that device. |
| READY | Holds the absolute directory and the action taken. The row is final, including after a project repository URL change. |
| FAILED | Holds a structured error. RetryWorkspace or another session created in that default location starts preparation again. |

A workspace session can accept input immediately. It stays IDLE or QUEUED
according to the ordinary session rules. Until its workspace is READY, a
queued session receives no Offer and AcquireLease refuses it. The READY
transaction stores the absolute main-thread cwd for existing sessions and
appends their workspace events. The daemon's READY path must be absolute,
lexically clean, and end in `/circus/projects/<project_id>`. An invalid
path fails preparation with DAEMON_FAULT. After commit, the scheduler
wakes each writable session. New sessions use the stored absolute path directly.

The project owner makes the unleased device call, under a synthetic
`session_id` of `workspace-<workspace_id>`. Workspace operations are
control-plane-only. Preparation uses `PrepareWorkspaceRequest` with the
default path and `timeout_ms = 120000`. The control plane checks
`device_call.prepare_workspace` on the current daemon connection.
Windows devices fail with UNSUPPORTED_OS without a call. Revoked devices
fail with DEVICE_REVOKED.

The control plane commits each call ID and its request snapshot before
submitting. Recovery can resubmit the identical request to attach to the
call or fetch its retained result. After a foreground call transfers to a
job, the control plane keeps the job ID, dispatch boot and registration
time. The job's terminal notification or a scan starts a follow-up call
with a new call ID and `resume_job_id`. A missing job record is given 2 hours and 32 minutes
from when its ID was recorded, covering execution and result retention.
Each attempt sends at most one follow-up due to an expired missing record.
A second missing record gets its own full window, then fails with TIMEOUT.
This bound survives control-plane restarts.

A lost call, missing retained result or lost job starts a fresh attempt.
The third loss in the streak fails with INTERRUPTED. Consecutive retryable
failures back off for 5 seconds times two for each preceding failure in the
streak, capped at 5 minutes. READY, manual retry, and successful preparation
admission after a wait other than backoff reset the counter. Moving into a
background job also resets it. TOOL_UNAVAILABLE waits for a fresh daemon
connection. Background work survives deletion of a session, because
the real session and the synthetic call session have different IDs.

At most two workspaces per device, four per user, and 64 globally prepare
at once, including preparations in background jobs. Each preparing
workspace has one runner and at most one subscription. Releasing a slot
prompts another attempt for workspaces queued on the concurrency limits.
Device connections and job-end notifications trigger recovery. A scan runs every 30 seconds
and reads at most 1,000 active rows. Terminal calls are pruned in chunks
once their current write-ahead reference is gone, including after project
deletion.

KIND_WORKSPACE records state changes for each writable workspace session.
When the state stays the same, changes to the waiting reason or
`WorkspaceStatus.background` are ephemeral with seq 0. Each workspace
change advances `updated_at` in Unix milliseconds.
`WorkspaceStatus.updated_at_unix_ms` reports that value. If the clock has not advanced past it, the value
increases by 1 ms. Every durable or ephemeral KIND_WORKSPACE event's
`ts_unix_ms` equals the value for the change it reports. Workspace events
do not move session activity. Payloads are JSON of at most 4 KiB and use
lower-case workspace enum names. Workspace status and events redact
repository credentials. RetryWorkspace resets a failed workspace and both
retry counters. It returns the current state for PENDING,
PREPARING and READY, and also accepts read-only workspace sessions.

Project deletion asks the router to cancel active preparations and stop
the synthetic session's jobs. For the requested devices with READY
workspaces, the control plane sends one unleased `RemoveWorkspaceRequest`
per online device that advertises `device_call.remove_workspace`. Calls
run in parallel with a shared 30-second budget and
`timeout_ms = 30000` on each call. The project cascade proceeds after the
responses or the deadline. A timed-out removal is reported as KEPT,
which means the control plane received no confirmation. No removal is
retried. Workspace records cascade with the project.

### Session ledger snapshots

A main session has a plain directory on its default device for each
repository enabled at creation. Ledger uses
`<work_root>/.circus/<session_name>/ledger/` and memory uses
`<work_root>/.circus/<session_name>/memory/`. The control plane persists
the device and the `SnapshotLocator` before preparing the snapshot.
Its work root is the absolute start directory, including a project
workspace when applicable. Its session name is immutable. The
control plane sends four device calls using that locator and the outer
session id `ledger-<session_id>` for both kinds.
The worker includes the ready Ledger path in its Ledger prompt. Agents
get their main session's ready paths with read-only access for file tools.

| Call | Operation |
| --- | --- |
| `prepare_ledger` | Install a snapshot in ordered chunks from the recorded base. A retry of an existing owned snapshot on that base can return READY immediately. Reset replaces the owned snapshot. |
| `collect_ledger` | Compare the tree with its manifest and return changed contents, deletions, reversions and problems. Omit bytes when the control plane supplied the same hash. Oversized collections leave the changeset unchanged. |
| `rebase_ledger` | Verify the known changes and expected file hashes, apply edits, then record the new base. A stale result causes a fresh collection and also reports the current manifest base when it exists. |
| `remove_ledger` | Remove the owned snapshot and its metadata using the stored binding, including after session deletion. |

A prepare chunk holds up to 4096 files and 8 MiB of content, excluding
Ledger's generated `INDEX.md`. With no main-line commit, the base is the
Git empty tree id. An empty Ledger preparation carries its generated
index. An empty memory preparation is one final chunk with zero files.
The control plane checks the device and locator binding on every call and
requires the READY path to match it.

The view is a main-line commit. After a session merge, the control plane
installs its complete main-line tree with whole-file edits made after
collection on top. The manifest's base names the exact installed tree,
which can differ from the view. A discard restores the changeset's base.
A clean ready snapshot syncs to the pinned head after a turn, when main
advances while the session is idle, or before an input-driven turn. An
open changeset freezes sync for its kind. The control plane collects
before syncing when the current view has not been collected or a turn
ended since its last collection.

The control plane checks both views and holds turn-starting inputs in
the `TakeInputs` transaction using the heads recorded in SQLite. A
publication after the check can leave the turn on its current view, as
when a publication lands just after turn start. With the device online
the turn waits for sync or for a collection to establish whether the
snapshot is clean. Already-delivered inputs can start a turn on the
previous view. An offline device allows the turn until a step has been
dispatched. A dispatched installation holds through backoff. Other sync
failures release the hold and retry at a later idle boundary. The status
reports an active sync as `APPLYING_SYNC`.

The control plane persists expected and target states, the bounded list
of note entries and the omitted count before dispatch. Large Ledger
installs use ordered requests of at most 4,096 edits and 8 MiB of content
per request, with
`INDEX.md` excluded from the content limit. Each checkpoint records the
exact manifest base and a write receipt for the edits the daemon applied.
Lost replies and stale installs are reconciled using `current_base_commit`,
the write receipt and a collection. Only the final install advances
the view. Held merge and sync notes coalesce by repository kind and
remain held after lease loss. They accompany the next turn starter.

Claude Code's worker denies file-writing tools from Explore and Plan
subagents. For agent sessions, it checks writes against the Ledger and
memory snapshots before granting permission. The remote check uses the
cleaned device path, while the local check also resolves symlinks for
existing paths. Remote agent reads within a snapshot available to the
current launch carry that snapshot as
`ReadRequest.allowed_root`, so the daemon verifies that the resolved
file stays within it. Bash retains its normal access.

#### Daemon

**Layout.** Snapshot data lives at
`<work_root>/.circus/<session_name>/<ledger|memory>/`. The daemon creates
the layout below an existing work root and appends a wildcard `*` to
`.circus/.gitignore` when needed, preserving existing contents. Under the reserved `.circus/.snapshot-staging/`,
each snapshot key has its own directory for chunks, rebase recovery
files and the manifest's clock probe. In the daemon state directory
(`$XDG_STATE_HOME/circus/snapshots` or `$CIRCUS_HOME/state/snapshots`),
the key derived from the session ID and kind identifies the lock, durable
ownership record and manifest. The daemon resolves symlinked ancestors
of the state directory before opening the directory and its contents
without following symlinks.

The first prepare resolves the work root and records its real path.
Later calls refuse with `NOT_OWNED` if the locator now resolves to a
different path. The daemon opens the recorded path and layout through
pinned directory descriptors without following symlinks. It rechecks
device and inode before returning a snapshot path or removing data.
READY returns the path in the locator's original form. Durable directory
identity uses the inode and, on Linux ext4 and ZFS, the filesystem ID.
Other filesystems and macOS use the inode because their statfs IDs may be
absent or depend on the mount.
`PATH_CONFLICT` indicates a symlink or unexpected file in the layout.
`CROSS_DEVICE` indicates a mount crossing below the work root.
`WORK_ROOT_MISSING` indicates a missing work root. An existing target
without matching durable ownership is `NOT_OWNED`, even on reset or
removal. A locator that differs from the stored binding for the key is
`INVALID_REQUEST`. An unresolved state directory is
`STATE_DIR_UNKNOWN`. Windows snapshot calls are unsupported.

**Manifest.** JSON: for each base file its path, size, modification time
and inode change time in nanoseconds, inode and lowercase hex SHA-256, in
path order, plus the base commit and `written_at_ns`, a timestamp of the
snapshot's own file system taken from a probe file in staging, outside the snapshot. The daemon replaces
the manifest atomically with a synced temporary file and syncs its
directory. Collect and rebase require both the owned directory and its
manifest. An owned directory without a manifest is `ABSENT` for those
calls. A temporarily missing target leaves its manifest in state.
Explicit removal or a committed replacement clears the old manifest.
Directory syncs use `F_FULLFSYNC` where supported
on macOS.

**Ledger paths and content.** A path is relative, `/`-separated, valid UTF-8
without control characters, at most 4096 bytes, with no empty, `.` or `..`
segment and no segment over 255 bytes. Content is valid UTF-8 of at most
256 KiB, except the ledger's generated index, `INDEX.md` at the top (every
snapshot holds it; that of the empty ledger, base commit Git's empty tree,
is an empty table saying there are no decisions yet), which
may hold up to `MaxIndexBytes` (64 + 4096 × 2848 bytes, about 11 MiB: a
row per decision whose title's `<`, `>` and `&` take five bytes each) and
does not count toward a chunk's or a rebase's 8 MiB of content. Anything else, duplicate paths in one request, or a base commit
that is not 40 or 64 lowercase hex digits is `INVALID_REQUEST`. On macOS,
whose file systems usually take names differing in case or Unicode
normalization for one, two requested paths (or their directories) that
would be one name (canonical caseless matching) are `INVALID_REQUEST`
naming them, within a request, across a preparation's chunks, and for a
rebase's written paths against those already in the snapshot (a file an
edit deletes does not count, so a case-only rename works). Elsewhere such
names are prepared like any others, and the last chunk's check that the
file system holds exactly the requested paths catches a file system that
folds them anyway. The ledger's validation refuses such names in
changesets (a problem naming both paths), so a ledger written through
changesets holds none.

**Memory paths and content.** Memory has a flat directory of at most
200 regular UTF-8 files. Names match `[A-Za-z0-9._-]+\.md` and are unique
under ASCII case folding on every device. Each file can hold 64 KiB and
the whole tree can hold 2 MiB. `MEMORY.md` is an ordinary file. An empty
repository has zero files and uses Git's empty tree ID as its base.

**Preparation.** Chunks hold up to 4096 files and 8 MiB of content,
excluding the generated Ledger index. Chunk numbers advance from zero in
order. The last accepted chunk can be repeated. Other indices are
`INVALID_REQUEST` while a preparation is in progress. Staged files are
synced and installed without replacing an existing file. The last
chunk checks the combined tree, content and `total_files`. If valid,
the daemon durably records the staged directory identity and candidate
manifest, moves an owned target aside if resetting, and installs the
staged directory with an exclusive rename. It records an intent with a
random name before creating each staging directory. It publishes the
manifest after the install. If interrupted after the rename, a retry can publish
the recorded base while preserving subsequent edits as changes against
it. An owned snapshot with the requested base and no reset returns
`READY` after checking `.circus/.gitignore`. Replacing an owned snapshot
requires reset. Background maintenance processes stale owned staging at
most once an hour. It limits entries and time per run and resumes from its
directory cursor. It keeps rebase files that may contain uncollected edits.

**Collection.** The daemon compares the directory with the manifest as
git compares a work tree with its index (with `core.trustctime`, git's
default): a regular file whose size, modification time, inode change time
and inode equal its entry is unchanged and is not opened; any other file
is read and hashed, and so is every file whose modification time is not
earlier than `written_at_ns` (racy). The inode change time, which no one
can set, catches a same-size rewrite whose modification time was set back. Manifests
are taken once the file system clock has moved past the files written
(waiting at most 50 ms), so a fresh snapshot has no racy file. Dot files
are ordinary files. Directories are opened with `O_NOFOLLOW`; other
entries are examined without following them and regular files are opened
with `O_NOFOLLOW|O_NONBLOCK` and checked again on the descriptor, so a
symlink, FIFO, socket or device is a problem and is never opened. The
table gives the Ledger bounds. Collection of memory enforces the
memory file and tree limits.

| Bound | Beyond it |
| --- | --- |
| 8192 directory entries scanned | a problem of the whole snapshot (empty path), `too_large`, no changes, nothing reverted |
| 128 directory levels, 4096-byte paths | a problem at that path |
| 256 KiB per file, `MaxIndexBytes` for `INDEX.md` (reads stop one byte beyond) | a problem with the file's size |
| 4096 changes, deletions included | a problem of the whole snapshot, `too_large`, no changes |
| 8 MiB of changed content | `too_large`; every change has path, hash and size, `known` set, no content |
| 1024 problems | the first 1024 in path order |

Memory reports invalid names, case-fold collisions, non-regular entries,
subdirectories, files over 64 KiB and invalid UTF-8 as problems.
A tree over 200 files or 2 MiB yields a whole-snapshot problem and
`too_large`, with no changes or reversions.

Invalid UTF-8 content or names, and names with control characters, are
problems too. A base file at or below a problem path is not reported as
deleted. A change equal to its `known` entry (same SHA-256, or both
deleted) comes with `known` set and no content; `reverted` lists the known
paths that are no longer changed and are not problems. Every result made
while a manifest exists names its base commit in `current_base_commit`,
so the control plane reads the changes against the base they are relative
to.

**Rebase.** A rebase whose `base_commit` the manifest already records was
done by an earlier attempt whose answer was lost: it is `REBASED` when the
snapshot shows no change, and otherwise `STALE`; its edits are never
applied again, since any change since then (even one back to a file's
collected content) is the agent's. The result's `current_base_commit`
names the base the manifest records when the call ends, on every outcome
where a manifest exists: the request's `base_commit` when the snapshot is
on it, the kept base otherwise.

Otherwise `known` is the complete set of changes against the current
base that the control plane collected and merged. Before anything changes,
the daemon compares the snapshot with its manifest as a collection does
(hashes only) and requires, for every path, its collected state (its
`known` change, or the base's content for a path without one) or, on a
path with an edit, the edit's target (its content, or nothing for a
deletion); and every edit must find `expected_sha256` (empty: nothing at
the path) or its target. Any other state, and any problem a collection
would report (a symlink or other non-regular file, a file over its size limit,
invalid UTF-8, too many entries), is `STALE` and nothing changes: the
agent changed the snapshot after the collection the merge used, and
**a STALE rebase means "collect again"**, merge what is new and send the
rebase with the new `known`. Accepting an edit's target is what lets the
same request finish a rebase that stopped after some edits.

The daemon checks each file again immediately before applying its edit.
For memory, it runs deletions and size reductions before additions and
size increases. This keeps a partially applied rebase within the memory
limits. A file to replace or delete is first renamed into the snapshot's staging
directory. Its journal records the path and expected hash first. The daemon
hashes the moved file and restores it when the hash does not match. A new
file is written and synced in staging, then installed only where nothing
exists: `renameat2(RENAME_NOREPLACE)` on Linux, `renameatx_np(RENAME_EXCL)`
on macOS, else a hard link (which fails on an existing name) and an
unlink, else a check followed by a plain rename. So a file the agent
rewrote, deleted or created on an edit's path is never replaced or
removed: the rebase stops there with `STALE`, the edits before it stay
applied and the old manifest stays. The next collection reports the
agent's write (and the applied edits, as changes against the old base);
the same request sent again is `STALE`, as that path holds neither its
collected state nor its target; a rebase built from the new collection
finishes. What remains is a write through a descriptor the agent opened
before the file was renamed aside, landing in the moved file: before the
moved file is hashed, it is hashed with it and renamed back; after (within
microseconds of the moved file being discarded or replaced), it is lost,
as with any rename of a file someone holds open. Directories are synced
once, after all renames.

A daemon killed with a file aside leaves the journal, and the next
collection or rebase recovers it before anything else, never recreating
a directory the agent removed:

- the path is free: the file goes back;
- the path is taken (by the edit's target, or by the agent's newer file
  or directory): a file holding the expected content, which the control
  plane already has, is dropped; anything else is renamed beside it to
  `<name>.conflict-<first 12 hex digits of its SHA-256>`;
- a directory on the way is gone or is no longer a directory: the same,
  but the conflict file goes into the nearest directory that is still
  there;
- the journal cannot be read or parsed: the file goes to the snapshot's
  top as `recovered.conflict-<…>`.

A conflict file is an ordinary file of the snapshot: the agent sees it,
and the next collection reports it as an added file, which ledger
validation reports as a file that is not a decision, for the agent to
resolve. Nothing of the agent's is dropped, and memory uses a `.md` suffix for recovered conflict files.

Finally the daemon reads the whole directory into a new manifest with the
request's `base_commit`. That manifest must be exactly the merged view
(the base, then `known`, then the edits), else the answer is `STALE` with
the edits applied and the old manifest kept, so a file the agent wrote
while the rebase ran is collected next rather than made part of the base.
The manifest is written last: a crash before it leaves the old one, the
next collection reports the applied edits as changes against the old
base, and the same rebase sent again completes it.

**Removal.** The daemon removes the owned snapshot, its owned staging
and state records. The removal walk rechecks directory identities,
unlinks symlinks without following them and refuses mount crossings.
The result is `OUTCOME_REMOVED`, or `OUTCOME_ABSENT` when there was no
snapshot, staging or manifest. A missing work root returns
`OUTCOME_ABSENT` after clearing snapshot state under its lock.

**Concurrency and resources.** A non-blocking `flock` on
the per-key state lock serializes the calls on one snapshot (`BUSY` when
held). At most two calls across both kinds run at once per daemon.
`EACCES`/`EPERM` is `PERMISSION_DENIED`, `ENOSPC`/`EDQUOT` `NO_SPACE`, a
symlink or file in the way `PATH_CONFLICT`, anything else `IO`. One
collection holds at most 8 MiB of changed content plus one read buffer
(256 KiB, or about 11 MiB while the generated index is read), the manifest and the change and problem lists (a few megabytes for
a real ledger; with every path at 4096 bytes the bound is about 100 MiB).
A chunk holds its request (at most 8 MiB of content, plus the generated
index of up to about 11 MiB) and the last chunk
reads the staged files back one at a time. Disk holds one copy of the
repository per enabled main session and kind, with its manifest and a
staged copy during preparation or reset.

**Remote reads and memory index.** For a remote file read, the main
session's snapshot path can be used as `ReadRequest.allowed_root`. The
daemon applies the existing real-path containment check. Write and edit
calls use their own request's confinement. When `project_context`
supplies `memory_dir`, the daemon reads only the regular file
`MEMORY.md` through descriptors without following symlinks or imports.
For an owned snapshot path in locator form, the daemon validates the
binding and opens the snapshot through its recorded real work root.
A durable index maps the hash of the locator path to its owner record.
The daemon records the index before creating ownership and removes it
after deleting ownership. An unverifiable binding produces `FAILED`.
Index readers share the snapshot lock and wait up to five seconds for
an exclusive snapshot operation, within the call deadline.
It returns `READ` with up to 64 KiB of original UTF-8 bytes and a
truncation flag, `ABSENT` for a missing index in an existing directory,
or `FAILED` for an invalid directory or unreadable index. The exact-name
check examines at most 4096 directory entries and reports `FAILED` if
the directory exceeds that bound. The environment and instruction files
are returned independently of the index outcome.

#### Control plane

Preparation waits for a project's workspace to become ready. A workspace
readiness notification queues the session, and the periodic scan picks up
ready workspaces whose notification was missed.

The control plane collects ready snapshots after each main-session turn.
A successful problem-free memory collection publishes the entire
changeset automatically when its base still fast-forwards under the
repository lock. The normal rebase then updates the session's snapshot.
A non-fast-forward memory changeset waits for an integrator.

`Lease.ledger_path` and `Lease.memory_path` identify ready snapshots on the
lease's default device. An agent receives its main session's paths with
`snapshot_paths_read_only`. `GetLaunchEnv` supplies the effective memory
path at each Claude Code CLI start using the current setting and snapshot
readiness. A worker that submits `ProjectContextRequest.memory_dir` must
use the latest assigned path on the addressed device with a current
fenced lease. Remote agents may use an assigned snapshot as
`ReadRequest.allowed_root` on that device. The daemon checks real-path
containment for scoped reads.

## 7. Worker link operations

Every `SubmitCall`, `CallQuery`, `CancelCall`, `Attach`, `SessionRequest`,
`ResumeLeases`, `ListDevices` and `LibraryRequest` opens one **operation** named by the
worker envelope's `request_id`; `Unwatch` names an open operation.
Among the new session operations, only Attach is a stream; each of the
others gets exactly one SessionReply. LibraryRequest gets one LibraryReply.
SubmitCall retains its existing stream.
`CancelCall` and `CallQuery` are the messages the daemon link uses too, so
the ID lives only on the worker envelope.

**Request IDs** (`workerlink.operations`):
- Chosen by the client: nonzero, and a client MUST NOT reuse a request id
  on a connection. A per-connection counter starting at 1 satisfies this;
  the Go client does exactly that.
- Why never reuse: after `Unwatch`, an update of the old operation may
  already be on its way (the server may have released the slot and be
  sending the last reply, or have a Submit update past its last check).
  Under a reused id that update would be routed to the new operation: the
  client would treat it as the new operation's reply or terminal update and
  end it locally while the server still holds its slot, so the client's
  count of open operations would fall below the server's and a later
  operation would trip the cap and close the link.
- An opening business uplink with `request_id = 0` closes the link. ProviderReport, ModelsReport, CodexProviderReport and CodexAccountUpdate are one-way and carry 0;
  so does an opening payload whose ID names an operation that is
  still open (the server can only detect reuse of an open id).
- Every `CallUpdate`, `SessionReply`, `LibraryReply` and `WorkerEvent` carries the `request_id` of the
  operation it answers (two operations on the same call get separate
  updates). WorkerEvent uses the Attach request_id. Hello, Welcome, Reject,
  Heartbeat, Fragment and CodexAccountCommand frames carry 0.
- Except for unsolicited CodexAccountCommand, a client drops any business downlink whose `request_id` is not an operation it
  has open (unwatched, already answered, or never opened).

| Uplink payload | Effect | Replies (each with the operation's `request_id`) | Operation ends |
| --- | --- | --- | --- |
| `SubmitCall{device, call, session_epoch, tool_use_id}` | Submit a `DeviceCall` to the user's device named `device` (1-128 bytes). `call.call_id` and `call.session_id`: 1-128 bytes of `[A-Za-z0-9_-]`; `agent_id`: empty or the same grammar; exactly one tool. | A stream of `CallUpdate`s: zero or more nonterminal updates, then one terminal update (unless the link closes or the operation is unwatched first). | At its terminal update, or at Unwatch. |
| `CallQuery{call_id}` | Read the call's current state. | Exactly one `CallUpdate` (may be nonterminal, e.g. `unknown`, or `rejected NOT_FOUND`). | At that reply (or Unwatch). |
| `CancelCall{call_id}` | Cancel before dispatch; after dispatch record the intent (the daemon's result wins). The intent is recorded in receive order, so it cannot overtake an earlier Submit of the same call. | Exactly one `CallUpdate`: the call's state read after the intent was recorded (the call may have finished in between). `cancelled`: cancelled before dispatch. `dispatched` or `unknown`: intent recorded, the daemon's result decides. A terminal outcome (`result`, `lost`, ...): the call had already finished; `unknown` with reason `DEVICE_OFFLINE` when it finished but its result cannot be read now. `rejected NOT_FOUND`: no such call for this user; `rejected INVALID`: invalid id. | At that reply (or Unwatch). The intent stays recorded either way. |
| `Attach` | Advertise 1..64 session capacity, SDK/account/check metadata and the state of every agent the worker supports (`agents`, at most 16, one per kind); at most once per connection, even after Unwatch. | WorkerEvent stream: first AgentsWanted (the user's wishes for the worker's agents, complete, each with the count of the user's install requests, `attempt`; sent again whenever they change; a worker retries a FAILED install only for a greater attempt), then ProvidersWanted, Offer, Nudge, LeaseRevoked, ReleaseIdle and UpdateMachine (only on a connection whose Hello listed `machine_update`; see "Machine updates"), starting with every Offer still pending for this worker. Hints (every event except UpdateMachine) are level-triggered, may repeat or coalesce, and carry no authoritative state; UpdateMachine is a one-shot command, sent once and never repeated. Account is recorded only. | Unwatch or disconnect. |
| `SessionRequest{session_id, epoch, op}` | One of the session operations below; Data with key `session/<session_id>`. | Exactly one SessionReply, success, Fenced or Rejected. | At that reply (or Unwatch). |
| `LibraryRequest{session_id, epoch, op}` | A Library operation for the leased session with key `library/<session_id>`. | Exactly one LibraryReply. | At that reply or Unwatch. |
| `ResumeLeases{leases}` | Reattach up to 64 (session_id, epoch) leases on the same worker boot before expiry, rebinding each to this connection. | One SessionReply.resumed, one outcome per requested lease, with retained epoch (and `read_only` or `deleting`) on success or current epoch when fenced. | At that reply (or Unwatch). |
| `ListDevices{}` | List the user's devices. | One SessionReply.devices, at most 256 devices with name, online, os, arch, hostname, last_seen_unix_ms. | At that reply (or Unwatch). |
| `ReportAgents{agents}` | Replace the worker's reported agent states (same rules as `Attach.agents`); sent on every change, at most once a second for install progress. A session is offered to a worker only while it reports the session's agent INSTALLED at its target version and the user still wants it. | One SessionReply: ok, or `rejected INVALID` for a field rule, a replaced boot, or a connection older than the worker's latest attached one (a late report there is older than that Attach's). An Attach of a replaced boot closes the link. | At that reply (or Unwatch). |
| `UpdateFailed{update_id, error}` | Report that `circus update` run for the UpdateMachine `update_id` failed (see "Machine updates"). | One SessionReply: ok once recorded, or ignored as not the machine's running attempt; `rejected INVALID` for an `update_id` that is not 1-128 bytes of `[A-Za-z0-9_-]`; `rejected STORE_UNAVAILABLE` when it could not be recorded. | At that reply (or Unwatch). |
| `ProviderReport{session_id, epoch, usage}` | One-way telemetry about the lease's provider ("What the CLI reports" under "Providers and the launch environment"): `request_id` 0, opens no operation and does not count toward the cap. A report the control plane cannot use is dropped (logged at debug); one that fits the transport limits never closes the link. | **None.** | Not an operation. |
| `ModelsReport` | Worker-level model snapshot for a provider configuration. Carries request_id 0. Invalid or unauthorized reports are dropped. | **None.** | Not an operation. |
| `GetLaunchEnv{provider_id}` | Read an installed agent's provider configuration without a lease. Requires a current worker attachment. | One SessionReply with launch_env or a rejection. | At that reply (or Unwatch). |
| `CodexProviderReport` | Worker-level Codex account and rate-limit observations. Carries request_id 0. | **None.** | Not an operation. |
| `CodexAccountUpdate` | Challenge or result for the current Codex account operation on the bound worker's attachment. Carries request_id 0. | **None.** | Not an operation. |
| `Unwatch{}` | Stop delivery for the open operation named by `request_id` (normally a Submit; on a Query or Cancel it abandons the reply). Never cancels the call. Unknown or finished ids: no-op. | **None.** Updates already in flight may still arrive and are dropped. | Immediately. |

`CallUpdate` variants:

| Variant | Terminal (`wire.Terminal`) |
| --- | --- |
| `accepted`, `dispatched` (also used for "running") | no |
| `unknown` (dispatched, outcome open; e.g. reason `DEVICE_OFFLINE` from Query) | **no**: a Submit stream continues; a result can still arrive |
| `result` (a `DeviceResult`) | yes |
| `offline` (device offline, with the user's online device names) | yes |
| `lost` (e.g. reason `RESULT_UNAVAILABLE`) | yes |
| `rejected` with `INVALID`, `OVERLOADED`, `CALL_MISMATCH`, `UNKNOWN_DEVICE`, `STORE_UNAVAILABLE`, `DEVICE_SHUTTING_DOWN`, `SESSION_FENCED`, `SESSION_READ_ONLY`, `SESSION_DELETING` | yes |
| `rejected` with `NOT_FOUND` | **no**: it ends only the Query or Cancel it answers (no call with this id is visible to this user) and is not a call outcome |
| `cancelled` | yes |

"Terminal" is a property of the call. An operation ends at its last reply:
for a Submit the terminal update, for a Query or Cancel its one reply,
whatever its variant.

Semantics:
- Re-submitting the same `call_id` with identical content for the same
  device attaches to the existing call; different content or device yields
  `CALL_MISMATCH`. On the worker link `tool_use_id` is part of that
  identity; `session_epoch` is not, because every submission passes the
  lease check on its own (session contract below).
- **Per-session call caps:** a session has at most 16 non-terminal calls and
  at most 1024 model calls not yet persisted. A submission beyond either gets
  `rejected OVERLOADED`: terminal for this submission, nothing is recorded,
  and the same `call_id` may be submitted again later.
- **Per-connection operation cap: 64** (`workerlink.maxOperations`). Every
  open Submit, Query, Cancel, Attach, SessionRequest, ResumeLeases, ListDevices and LibraryRequest
  holds a slot. Attach occupies one slot for its entire stream; even with
  `max_sessions = 64`, a worker has only 63 other operation slots while
  attached. The server releases a slot
  *before* sending the operation's last reply, so a client may start a new
  operation as soon as that reply arrives. `Unwatch` releases the slot while
  the server reads it, before it reads the next message, so an operation
  sent after an `Unwatch` always finds that slot free. An operation beyond
  the cap **closes the link** (it is not rejected); a client must count its
  open operations and stay within the cap. Because the receiver processes
  messages in arrival order, the client must make sure `Unwatch` arrives
  before the operation that reuses its slot: it is a Barrier (section 3.2),
  and a single FIFO send queue satisfies this.
- **Slot reservation (worker rule):** a Submit holds its slot until its
  terminal update, which can take minutes. A worker keeps at most **48**
  call operations (Submit, Query and Cancel together, including the
  CallQuery polls for owed notices) open per connection and queues further
  ones locally (it MAY also Unwatch a long-running Submit and poll it with
  `CallQuery`). The remaining 16 slots stay free for Attach and 15 session
  operations (SessionRequest, ResumeLeases, ListDevices); otherwise
  long tool calls can hold every slot, transcript appends wait past the SDK's
  retry budget, and the session becomes BROKEN.
- **Connections:** at most 32 authenticated worker-link connections per
  control plane by default (`worker_connections` in the server config),
  with at most 16 per Web user and 4 per credential. Workers and
  `circus call` both count toward these limits. A full cap returns HTTP 503.
  A worker that restarts while its old connection is still half-open (until the server's heartbeat
  timeout) therefore still gets in, and one busy credential cannot lock
  out another.
- **Server-side flow control (informational):** updates (including Query
  and Cancel answers) wait in the server until they can be sent. Updates
  whose decoded cost (section 5) is at most 256 KiB go out at once; larger
  ones wait for one of 4 send permits shared by all worker connections
  (`workerlink.pushPermits`). Waiting holds the operation's slot, and
  `Unwatch` still frees it at once. Normally this is only latency, but if
  the server's shared send pool stays saturated (slow readers holding it),
  a large update can wait long enough to exceed the 15 s update-buffer
  stall below, and its connection is closed even though this worker reads
  promptly. Every router-side holder of one settled or published update,
  including subscribers and query waiters, shares one immutable clone and
  one charge toward the router's global 256 MiB buffered-update budget.
  Each subscription still has its own limits.
  Recovery is the usual reconnect and `CallQuery`.
- The server **closes the link** (abort, no notice, reason logged) when: a
  request id is zero or names an open operation; the operation cap is
  exceeded; a rejection would carry an empty `call_id` (a Submit whose
  `call_id` is invalid, or a Query or Cancel with an empty one; a nonempty
  invalid id gets `rejected INVALID`); the router reports overload or an
  ambiguous store failure; a Submit names a `call_id` owned by another
  user; the server's ordinary send queue overflows (256 messages or
  2 × M bytes, `Options.defaults`), except that a `session_reply` returns
  `ErrBusy` and the worker link retries it within `sendBusyLimit` before
  closing on expiry; a call's update buffer overflows (16 updates, 144 MiB,
  or a 15 s stall: `calls.Config`
  defaults), because the worker reads too slowly or because a large update
  waited too long for a send permit (above); a send stays refused by the shared memory pool for 10 s
  (`workerlink.sendBusyLimit`); an unexpected payload arrives; or the
  credential is revoked. Recovery is always: reconnect, then `CallQuery`.
  Closing a connection never cancels a call.
- WorkerDownlink field 11 and name `job_event` are reserved; WorkerJobEvent
  is removed. The server sends no GoAway on this link.

### Session processing contract

The control plane implements this contract in `internal/controlplane/sessions`
(scheduling, leases, every session operation) with `workerlink` dispatching
to it and the call router admitting session calls. Writes, Attach and
ResumeLeases run inline in the connection's receive loop, in receive order,
each in one store transaction bounded by 5 s (`STORE_UNAVAILABLE` past it);
reads (LoadTranscript, ListTranscriptKeys, GetSessionState, ListDevices and
AcquireLease's Lease reply) run off the loop, at most two at once across all
connections.
The user-facing Connect SessionService (the user-side API below) is served
by `internal/controlplane/webapi`.

#### Local mode

A worker runs a local session's native tools on the default device's
machine, in that device's `cwds` entry. Only the worker local to the
device may: the worker is connected, its machine id equals the device's
(that of the device's live link while it is online, else the one the
device's identity stores), the machine is not duplicated and, with the
device online, their host boot ids are equal or one is unknown. Each OS
user, container and `CIRCUS_INSTANCE` is a machine of its own, so a device
has at most one local worker. A local session does not need its device
online. A remote session can run on any
eligible worker when the default device is online. The control plane
chooses the mode once at creation and sends it in `Lease.config.local`.
Agents use their main session's default device.

Claude Code and Codex main sessions and agents share the same unpinned
placement rule. Candidates are connected workers running the agent kind
whose current provider offers the model and effort and whose credentials
are readable. A ChatGPT provider requires its bound worker to be logged in.
Worker or provider capacity does not affect candidacy.

A candidate is healthy when its provider is not quota-excluded and
its highest applicable utilization is at most 80%. The health measure
ignores windows that reset in less than 30 minutes, counts past resets as
zero and includes windows with unknown reset times. If the local worker
is a healthy candidate, the session is local. Otherwise the preview ranks
all candidates with quota together by quota score, window availability and
load, and takes the chosen worker's location as the session's mode. Remote
candidates require the device to be online. If every candidate is
quota-excluded, a session whose local worker is a candidate waits in local
mode. Otherwise it waits in remote mode. The preview reports the earliest quota reset among the candidates.

A local session runs only on the worker local to its device. While that
worker is offline or not local (another host boot, a duplicated machine)
the session queues with `worker_offline`; no other worker takes it.
A Claude Code main session with an explicit pin runs only on that worker
and is local exactly when that worker is local to its device. A SubmitCall
from a local session goes through the same fence and admission as any
session call. The daemon still prepares the working directory before
leasing and serves the path picker.

#### Providers and the launch environment

Each provider belongs to a Web user. A worker selects one provider per agent kind.
Main and agent session creation derive the kind from the requested model.

##### Claude Code providers

A Claude Code provider belongs to a Web user and carries one credential plus custom
variables: an API endpoint (`ANTHROPIC_BASE_URL`, `ANTHROPIC_API_KEY` or
`ANTHROPIC_AUTH_TOKEN`, and the
`ANTHROPIC_DEFAULT_{FABLE,OPUS,SONNET,HAIKU}_MODEL` aliases), or a Claude
subscription's long-lived OAuth token (`claude setup-token`), which sets
`CLAUDE_CODE_OAUTH_TOKEN` alone and no `ANTHROPIC_*` variable, so the CLI
uses Anthropic's endpoint. Its custom variables may not be named
`ANTHROPIC_*` (`env[i].name`; one stored before is left out of the launch
environment). An update may switch between them; the other credential's
secret is then required. An expired or revoked token is not
detected: the CLI's authentication error ends the turn. The control plane stores its secrets encrypted and never returns
them on the user-side API. A provider is plain configuration: a worker's
agent uses one provider at a time, chosen by the user
(`MachineService.SetWorkerAgentProvider`), and a session chooses a model
(`SessionConfig.model`, required) and an effort, not a provider. There is no
local login: a worker whose Claude Code has no provider runs no session.
Every session selects a real model ID. Each worker reports the models its
installed agent offers with a provider. The control plane accepts a
`ModelsReport` for the worker's current provider configuration and
replaces that worker's previous list for the provider. Different workers
can offer different models. `Provider.worker_models` shows the reports of
attached workers using the provider, in worker ID order. CreateSession
can also use stored reports from disconnected workers.
Agent creation uses reports from attached workers. If both kinds offer
the model, Claude Code wins. CreateSession returns INVALID_ARGUMENT on
`config.model` for an unavailable model and on `config.agent` when a
supplied kind disagrees. Agent creation returns `MODEL_UNAVAILABLE` and
directs the caller to the usage tool. Explicit Codex reasoning effort
must be listed for the selected model.

The usage tool accepts an optional list of agent kinds and returns one
`AgentReply.Usage` entry per kind and model, up to 128. Entries follow
agent kind, then first offering in provider ID and worker ID order. Each
entry reports the applying quota windows and, for Codex, efforts from
the worker the scheduler would pick for a new agent using the main
session's default device. The preview chooses local or remote placement
like creation, skips capacity gates, and has no cache affinity or worker
pin. If quota blocks all otherwise usable providers, the entry reports the
earliest reset across local and remote candidates and that provider's
applying windows, plus the union of offered Codex efforts. If the link's
reply byte limit is reached, the reply ends with the last whole entry that
fits. The scheduler selects the provider for each lease. The agent list
shows the lease provider's name while the lease is live.

`ProvidersWanted` follows `AgentsWanted` on Attach and repeats after
assignment, binding and configuration changes and when a worker
reports a different agent version or model list. It lists the selected providers of installed agents and
ChatGPT providers bound to a Codex-capable worker. Each
entry carries the current configuration version and any agent version
already reported for that configuration. Worker-level `GetLaunchEnv`
returns the provider configuration and its version, including for a
Claude Code probe. A configuration change hides previous model reports
until workers report again.

- **Scheduling.** A worker is online when it has a live, attached
  connection of its current boot. A session is offered only to an online
  worker whose agent is installed and has reported the session's model for
  its chosen provider. The provider must decrypt successfully and have fewer than its `max_sessions` sessions holding leases
  across the control plane. A local session runs only on the worker local
  to its device. An unpinned Claude Code session with unexpired cache
  prefers the cached provider while it has room, its quota allows the model and
  its highest applicable utilization is at most 90%. Otherwise the
  scheduler prefers providers with scored windows, then providers with
  applying but unscorable windows, then providers without applying
  windows. Each score is the lowest remaining fraction per hour until reset
  across scored windows. Connection load and then connection order break
  ties. An idle release is requested only when no worker can take the session.
  AcquireLease checks the worker's provider, model, quota and cap again in
  its transaction (`PROVIDER_UNAVAILABLE`, `PROVIDER_EXHAUSTED`,
  `PROVIDER_FULL`), and for a new holder of a local session that the
  worker is local to the device as the scheduler's live view of the links
  has it (`PROVIDER_UNAVAILABLE`). A quota refusal leaves held leases intact. The lease
  records that provider and counts toward its cap until it ends. A session
  that cannot be leased stays QUEUED with a `queue_reason`, announced by
  ephemeral `KIND_QUEUE` events (`{"queue_reason":"<name>"}`):
  `worker_offline` when no live worker may run it, else what the online
  worker that got furthest lacks, in this order: `agent_not_installed`,
  `no_provider`, `model_unavailable`, `provider_secrets_unreadable`,
  `quota_exhausted`, `provider_full`. A rejected or fully utilized
  applying window excludes the provider while its reset time is in the
  future. A provider reopens once all its blocking windows reset. The
  earliest such provider reset appears as `Session.queue_resets_at_unix_ms`
  and as the decimal string `resets_at_unix_ms` in the quota queue event.
  Changes to either the reason or the reset time produce an event. The
  scheduler checks elapsed resets in its fallback scan, about every
  30 seconds. If every eligible worker already holds its Attach
  `max_sessions`, the reason is `workers_full` while there is no idle lease
  to ask back and no relevant request outstanding. A provider change or a
  worker's new provider choice re-evaluates the user's queued sessions. After a
  `PROVIDER_UNAVAILABLE` refusal of AcquireLease the control plane offers
  the session to that worker again only once the providers, the worker's
  provider choice or the session's model change, and the session waits
  with the refusal's reason meanwhile; the worker makes the session's
  Offers wait about 2 seconds after such a refusal (an Offer arriving
  meanwhile is taken when the wait ends). When a session waits for a full
  provider or all its eligible workers hold their Attach `max_sessions`,
  the control plane can ask for an idle lease (`WorkerEvent.ReleaseIdle`).
  A provider wait can reclaim a lease acquired under that provider if a
  live attached worker has room to run the waiting session with it. A worker
  capacity wait can reclaim a lease on an eligible worker connection.
  The control plane asks for one idle lease per waiting session across
  both limits. It tries leases it has yet to ask before retrying leases
  whose request timed out. Within each of those groups it prefers leases
  without `keepalive_hold`. Within the same priority it prefers leases
  that free both slots, then least recent activity. If all workers using
  the full provider already hold all their slots, the session waits for a
  lease that frees both.
  Requests count for up to 30 seconds. A closed or detached connection,
  a resumed lease on another connection or a new turn ends the request.
  The lease must be bound to a live attached connection of the current
  boot with no Nudge reason pending. Idle there means
  state IDLE, no input pending or taken, no pending TOOL approval (a pending question does not count), no ended
  job whose notice is not yet persisted, no background task recorded at
  the lease's epoch and no ledger merge or discard still to apply. It asks
  when a session is found waiting, when a held session's turn or
  background task ends, and on every fallback pass while one waits; a
  turn's start voids the request outstanding for its lease. Like
  `worker_disconnected_at_unix_ms` and its `KIND_WORKER` events
  (**Disconnected holder** under "Fencing and leases"), it is kept in
  memory and filled on every
  Session that GetSession, ListSessions and the writes return. This
  scheduling state is rebuilt from leases after restart.
- **Launch.** Before every CLI start (new session, resume, replacement
  query) the holder calls `GetLaunchEnv`, which returns the variables of
  the lease's provider. The holder removes the inherited authentication
  and endpoint variables, then sets the returned ones. The reply holds
  secrets and is never logged or published. `PROVIDER_UNAVAILABLE` (the
  provider's secrets cannot be decrypted, or it no longer offers the
  session's model) means start no CLI and release with `REASON_PROVIDER`.
- **Model and effort.** The CLI starts with `SessionConfig.model` as its
  model and, when set, `SessionConfig.effort` as its effort.
- **Model reports.** Claude Code probes when `ProvidersWanted` shows a
  different reported version from the installed CLI's. The worker gets
  the launch environment, starts a CLI with no prompt, calls
  `supportedModels()` and closes it. It also reports after a leased CLI
  start. It looks up the SDK row whose value is each of the aliases fable,
  opus, sonnet and haiku. It reports the row's resolved model ID as returned,
  including any context suffix, and its display name. The first entry per
  full ID is kept. An alias with no matching row contributes no model.
  The report includes the agent version and the configuration version
  from `GetLaunchEnv`. At receipt the control plane stamps the report
  and checks that the connection can use the provider. The writer keeps
  one pending report per worker and provider, preferring the latest
  configuration and then the latest receipt. It rechecks access and
  the configuration before storing the report. Queued sessions are
  re-evaluated when the offered model list changes.
- **Usage reports.** Claude Code sends a one-way `ProviderReport` for
  the session ID and epoch from `rate_limit_event` with unified windows.
  Each window includes utilization as a fraction, reset time in Unix
  milliseconds, and status. Account windows apply to every model.
  The `seven_day_overage_included` window is reported under a model-specific
  name with `model_scoped` set and `model_match` derived from the running
  model's ID. It applies when that nonempty match occurs in the lowercased
  ID of the model being scheduled. Model discovery reports only models.
  Each report carries the event's account windows and at most one scoped
  window. The writer replaces the account set and merges scoped windows
  by name across workers, so an account-only report preserves stored scoped
  windows within the cap. The 16-window cap keeps the account windows first,
  followed by scoped windows in most recent receipt order.
  A past reset clears utilization for scheduling and advances the estimated
  reset using the reported duration or the standard duration inferred from
  the window name. Windows with unknown reset times and expired windows
  with unknown durations have no score.
  The control plane checks the lease on receipt and again when it applies
  the report. It stamps usage on receipt with its own clock and bounds
  utilization at 1. Changes to credentials, secrets, base URL, scheme or
  environment clear stored usage and advance the account's credential
  version. Each lease records that version at acquisition, and reports
  under a superseded version are dropped. Edits to the name, capacity or
  model aliases preserve usage and the credential version. Usage persists
  across restarts.
  Model and usage reports are best effort and need no operation slot or
  read permit. An older model report cannot overwrite a newer report of
  the same configuration. Quota changes that can affect exclusion, reset
  time, or cache affinity re-evaluate queued sessions.

- **The session's lease.** `Session.lease_provider_id` and
  `Session.lease_worker_id` identify the live lease's provider and worker
  at the time of the read, including after a control-plane restart. Both
  are empty without a live lease. GetSession, ListSessions and the writes fill them, judging the
  lease on the scheduler's clock, so they agree with the scheduler on
  which lease is live (a new session has none). These fields are read on demand.
  The Web API's other lease checks (a provider's `leased_sessions`, its
  deletion while a lease is live) use the Web API's clock, which is the
  same real time in production.
- **Changes.** Provider edits reach the next CLI start; running CLIs keep
  their environment, and lowering `max_sessions` revokes no lease.
  Choosing another provider for a worker's agent leaves held leases alone.
  It applies from the next acquisition. Each user message can select a
  model of the session's kind and an effort.
  SendMessage checks changes against the live lease's provider and worker,
  including after the worker changes its provider assignment. A missing model
  returns FAILED_PRECONDITION on `model`. An unsupported Codex effort returns
  INVALID_ARGUMENT on `effort`. Without a lease, Codex uses stored model reports
  to check effort and the scheduler evaluates the latest model. Codex accepts
  its current model and effort even when the catalog changes. In the same transaction, each field
  present on a new user message updates the session config and the delivery
  selections of earlier user inputs awaiting their first take. An omitted
  field leaves that field on earlier inputs untouched. Taken inputs keep
  their selections through redelivery. Retries compare the original request
  and do not reapply selections. TakeInputs returns the delivery selections. An omitted field
  keeps the running CLI's value and an explicit empty effort selects its default.
  Selection changes preserve the lease and epoch. Creation retries compare the
  original model, effort, permission mode and fast setting. When an unleased queue has 31 open inputs, the
  next user message must select or retain a model offered by a provider
  assigned to a worker permitted by the session pin. For an unavailable model,
  approval and answer inputs also leave the last ordinary slot available.
  Non-deferred notes can use their eight overflow slots while a user message
  selecting an offered model can still fill the reserved slot.

##### Codex providers

The credential variant and the worker binding are fixed. An API-key
provider stores the encrypted OpenAI Platform key and exposes its last
four characters to the browser. A ChatGPT provider is bound to a worker
of the same user that reports Codex support. ChatGPT credentials and
refresh stay in that provider's worker-side `CODEX_HOME`. Codex providers
have an empty `env`. A ChatGPT provider may only be assigned on its bound
worker, including while signed out. Deletion is refused during an
assignment, a lease or a login or logout operation.

Worker-level `GetLaunchEnv` also allows the provider of the current Codex
lease. The reply includes `codex_api_key` for an API-key provider. A
leased `GetLaunchEnv` leaves the request's `provider_id` empty and checks
the session's model and effort and the ChatGPT account's current login.
The worker starts or resumes no thread after a provider refusal and
releases with `REASON_PROVIDER`.

Codex reads `model/list` on app-server startup and every 30 minutes while
it runs. It sends a `ModelsReport` when the list changes, with up to 32
models in app-server order, including display names, supported and default
reasoning efforts, the default model and service tiers. Separate
`CodexProviderReport` messages carry account observations and up to 16
usage windows by `(codex_limit_id, name)`. Signing out or reporting that
the account needs login clears usage. Observations leave the provider
configuration version intact. Each Codex usage snapshot replaces the
whole previous snapshot. Codex buckets currently apply to every model on
the provider. A bucket at 100% can therefore block leases for other models.

A Codex lease requires an installed agent and an assigned provider on the
worker. In local mode the worker must be local to the default
device. In remote mode the daemon must be online for a new lease,
otherwise the session queues with `DEVICE_OFFLINE`. Model and effort must be
available in the worker's model report. ChatGPT also requires a `LOGGED_IN`
confirmation from the bound worker's current attachment. Initial placement
follows [Local mode](#local-mode). Codex sessions carry no worker pin and
prefer, without an expiry, first the exact worker and provider of their
latest lease, then that provider on any worker, then ordinary quota and
load ranking. The preferences apply among candidates that can take an
offer immediately, so a full last worker gives way at once. Both are off
while the provider is excluded by quota or its highest applicable
utilization exceeds 90%, including windows without a known reset time.

##### Remote Codex tunnel

A remote Codex lease includes `Lease.default_device_id`, the authenticated
device id. The worker opens a tunnel on its newest attached connection after
resuming leases. The control plane requires an unexpired lease for a
remote Codex session of the same user and default device. It forwards
`OpenCodexTunnel` to that device's daemon with the authenticated worker and
boot ids. The relay forwards JSON-RPC bytes unchanged and checks the binding,
frame sequence, acknowledgement and reattach cursors.

Tunnel frames are unfragmented envelopes. Data carries up to 192 KiB per frame
with an envelope cap of 192 KiB + 128 bytes. Other tunnel envelopes have an
8 KiB cap. Each direction gets one credit only after `Opened` and gets its
next credit after the current frame finishes writing to the destination.
End-to-end acknowledgements advance independently of credit. A destination
that stops reading holds just the current frame. The relay reserves memory
before granting credit and releases it when the frame is written or discarded.
It permits up to 16 bound or opening tunnels per physical link, 1 MiB of data
ownership per direction, 32 MiB of data ownership per link, and 64 KiB of
control storage per tunnel and 1 MiB per link. Tunnel reservations may use up
to one quarter of each shared wire pool and leave its `MinBudget` capacity
available for ordinary traffic.

The writer gives heartbeats and urgent controls priority, rotates among ready
tunnel keys, and schedules one tunnel frame per eight ordinary frames
when both classes are ready. Fragments of large controls count toward those eight frames. Either class can write when the other has no work.
Within a key, acknowledgements and credits can pass data from the same
binding. Open orders and results, data and lifecycle messages otherwise
retain their order.

On link loss, the relay suspends the surviving endpoint, discards queued data
and returns the credits. Reattachment is explicit and carries the last
accepted sequence in each direction. A newer physical connection fences the
old binding. Endpoint replay windows retain unacknowledged frames and the
daemon keeps a suspended process for up to two minutes. The control plane
bounds retained or opening ids to 64 per worker and per device.

The last authorizing lease ending sends `LEASE_ENDED`. The daemon can reuse
the idle stream for ten minutes, subject to any earlier suspension deadline.
Device revocation, worker boot replacement, and loss of authorization checks
are terminal. The relay delivers the known close to surviving endpoints,
checks authority before `Opened` and caches it during relay. Lease release,
lease migration and a transition to read-only invalidate affected routes
after commit, before the reply. Cancelling Attach fences that tunnel link
even if the physical connection stays open. Identity events invalidate
the cache immediately. A background batch reads
worker and device authority with the five-second session store timeout.
An established route closes with `AUTHORITY_UNAVAILABLE` after continuing
failures over five seconds. In-flight data from before reattachment is
discarded until the new daemon `Opened`. Freed credits serve waiting
directions in rotation.

An allowance within the shared pools admits unbound tunnel controls and
replies when ordinary traffic occupies its capacity. If the receive
allowance itself is full, an Open leaves only a bounded refusal notice.
Pending refusals and closes retry without waiting in either reader.

For a remote Codex turn ended as interrupted, `ReportTurn` can set
`codex_environment_disconnected`. The control plane inserts the deferred
`codex_environment_disconnected` note in the transaction ending that turn.
Lease fencing also inserts it when the control plane has recorded a terminal
tunnel loss for the turn. One pending note is kept for the next input that
starts a turn. It leaves the session's archive and scheduling state alone.

##### Codex account operations

The browser starts a device-code attempt with `StartCodexLogin` and can
read or stream snapshots with `GetCodexLogin` or `WatchCodexLogin`. The
control plane retains the latest attempt per provider in memory. The
bound worker must be attached with Codex installed and the account must
be signed out. Only one account operation may be active per provider.
The control plane sends `CodexAccountCommand` with request_id 0 to that
connection. It accepts `CodexAccountUpdate` for the same operation id
and attachment in receive order with provider reports.

The worker has two minutes to issue the challenge. The attempt expires
at the earlier of the device-code expiry or 15 minutes from its start.
The verification URL and code appear only in awaiting-user snapshots
and are never persisted or logged. `CancelCodexLogin` requests cancellation
and returns the current snapshot. A confirmed login may succeed during
cancellation. A missing cancellation acknowledgment after two minutes
expires the attempt. Expiry asks the worker to cancel, and disconnect
ends the attempt as failed. Closing a watch leaves the attempt running.

`LogoutCodex` waits for the account command's reply for up to two minutes.
It refuses a provider in use by a lease or login. Acquisitions cannot use
the provider during logout. On success the control plane clears the
account details, catalog and usage. After timeout or disconnect, a new
account report is required to confirm the account state.

##### Remote Codex execution

The worker opens a native exec-server tunnel when a remote Codex lease
takes actionable input. It uses `Lease.default_device_id` and the
worker's pinned Codex artifact manifest. A disconnect note by itself
keeps the input pending without opening a tunnel. If the device is
offline or the tunnel expires during setup, the worker reports the
unavailability and releases the lease idle so the control plane can
queue the pending input. Other leases on that device share the stream. After
the last lease ends, the worker sends `NO_LEASES` and retains the stream
state for up to ten minutes. This lets a later lease reuse the device
process and its initialize exchange.

Each direction caps a UTF-8 JSON-RPC object at 64 MiB and splits it into
data chunks of at most 192 KiB. The data envelope cap is 192 KiB plus
128 bytes and the control envelope cap is 8 KiB. One relay credit admits
one data frame. Each endpoint retains up to 8 MiB of serialized Data and
64 unacknowledged frames. An endpoint acknowledges a partial message once
retained and a completing frame once handed to the local sink. After a
physical reconnect, the worker finishes `ResumeLeases` before reopening
with the same tunnel ID and its receive cursor. Each endpoint replays its
unacknowledged frames before generating new ones. The worker retains
partial messages and keeps the loopback WebSocket open for the two-minute
suspension window.

The app-server connects to the worker's token-authenticated loopback
WebSocket. The worker caches the first successful exec-server initialize
result and reuses it with each new request ID. Every remote app-server
has a worker-owned environment configuration with `include_local=false`
and its device as the sole default. The worker rotates the endpoint token
when registering the device, fences the bootstrap socket, and checks
readiness through `environment/info`. Every thread start and turn
start explicitly select that device and its start directory. A resume
supplies the device cwd and reapplies the binding with
`thread/settings/update` before sending input to the app-server.

On terminal tunnel loss or an app-server environment disconnect for a
running turn, the worker requests a native interruption. If the loss
decides the outcome, the worker reports `INTERRUPTED` with
`codex_environment_disconnected`. The control plane records the
disconnect note with that turn end.

##### Codex session settings and approvals

A Codex main session accepts `full-access` (also the empty default),
`ask`, or `auto-review` for its permission mode. Session config returns
the empty string for full access. The sandbox is always
`danger-full-access`. Full access uses approval policy `never` with
reviewer `user`. Ask uses `on-request` with reviewer `user`.
Auto-review uses `on-request` with reviewer `auto_review` (Guardian).
Codex agents use full access.

Codex main sessions can set fast at creation and change permission mode
and fast in SendMessage. An explicit false disables fast and an explicit
empty mode restores full access. These fields follow the model and effort
delivery rules, including updates on pending, untaken user inputs. The
worker applies the latest selections before the next `turn/start` and
carries them on that call. A steer affects future turns. Fast requests
service tier `priority`. Claude Code main sessions keep their creation
permission mode, and CreateSession refuses fast for them.

In ask mode the worker immediately declines Codex's approval request and
records a TOOL approval. A user's approval queues a retry and adds a
one-off grant. The retried request uses its new item ID and consumes the
grant with the same tool, device and key. Local Codex uses an empty
device, and remote Codex uses the default device. The tools and SHA-256
match keys are defined on `RequestApproval` in the worker-link proto.
Guardian reviews reach the view as `CODEX_REVIEW` events. Circus MCP
tools use approval mode `approve`, and `library_upload` requests its
own approval.

The worker enables `features.default_mode_request_user_input` for Codex
main sessions. An `item/tool/requestUserInput` request becomes a QUESTION
approval for `request_user_input`. The worker immediately tells Codex that the user
will answer later and asks it to end the turn. The pending event carries
the original JSON questions, including IDs, header, text and options.
The Web answers with one entry per question in order, naming its text
verbatim. Each answer can select one offered label and include free text.
A question without options accepts free text alone. The control plane
writes one ANSWER input with each quoted question text and ID followed
by its quoted answer. Questions use the ordinary supersession and
resolution rules.

##### Codex thread state and events

`PatchSessionState.codex_thread_id` records the local app-server thread
id before the first input. Repeating the id is idempotent. An explicit
empty value, a different id or a write for another agent kind is invalid.
`SessionState` returns it with the scalar fields, including on a lease.
Codex mirrors its rollout under the `codex-rollout` transcript subpath, one
rollout line per `TranscriptEntry.json` with an empty `uuid`. A worker can
rebuild the local file using `LoadTranscript` before resuming the thread.
If neither the worker nor the transcript store has the recorded rollout,
a fenced `REASON_CODEX_THREAD_LOST` release sets the session read-only
and publishes `KIND_SESSION_STATE` with reason `codex_thread_lost`.
Agents also expose `AgentInfo.codex_thread_lost`.

`CODEX_ITEM`, `CODEX_ERROR` and `CODEX_REVIEW` are durable.
`CODEX_DELTA` is ephemeral.
A mismatched flag or use on a different agent kind consumes and rejects
the batch. Items carry the raw app-server item object and errors carry
the raw notification parameters. Reviews carry `{method,params}` for
`item/autoApprovalReview/started` and `item/autoApprovalReview/completed`.
Codex publishes `CONTEXT` with `last.totalTokens` and `modelContextWindow`
from `thread/tokenUsage/updated`. It omits the compaction point and stores
the latest context at turn end. The worker publishes a durable `RESULT`
before ending the turn, with its final reply, error strings, duration,
usage counters and any known cost. If a lease ends an open turn before
its result arrives, the control plane records an interrupted result
before the turn boundary. `session_read` renders durable Codex items
and errors within the existing transcript page limits.

#### Fencing and leases

Session ids are 1-128 bytes of `[A-Za-z0-9_-]`. Every SessionRequest has
exactly one op; a second `op` field closes the link (section 5).
AcquireLease uses epoch 0; every other op requires a nonzero epoch.

The **fence** is (session, epoch, worker, boot, connection): an unexpired
lease at that epoch, held by this connection's worker and boot, and bound to
this connection. The check and any mutation MUST occur atomically. A
mismatch returns `Fenced{epoch}` with the current epoch and no mutation.
A session SubmitCall MUST carry a nonzero `session_epoch` and an opaque
`tool_use_id` (1-128 UTF-8 bytes), and passes the same fence for
`call.session_id`. Otherwise `rejected SESSION_FENCED` is terminal: this
submission was neither recorded nor executed (a call recorded by an earlier
submission of the same `call_id` is unaffected). A read-only or broken session is rejected with
`SESSION_READ_ONLY`, and a deleting session with `SESSION_DELETING`. Both
are terminal and unrecorded. A
`tool_use_id` over 128 bytes is `rejected INVALID`. A SubmitCall with
neither field (the call CLI's) is not a session call: it is routed as
before, unless `call.session_id` names an existing session, which gives
`SESSION_FENCED`.

`project_context` uses the same session admission as `read`. The worker
supplies an opaque correlation ID as `tool_use_id`. The call needs no approval
and produces no session-view event or model-visible output blocks. It counts
toward the active call limit and is excluded from model recovery and the
unpersisted call limit.

At lease start, a remote Claude worker supplies the lease's `memory_path`
as `ProjectContextRequest.memory_dir`. Before each Claude CLI launch,
`LaunchEnv.memory_path` supplies the current path. An empty path sets
`autoMemoryEnabled` to false in the CLI flag settings and sets
`CLAUDE_CODE_DISABLE_AUTO_MEMORY=1`. With a path, the flag settings enable
auto memory and set `autoMemoryDirectory` so local Claude Code can load
the index directly. The flag settings override the user's native memory
toggle. Environment entries in the user's `settings.json` can still
override this behavior, including `CLAUDE_CODE_DISABLE_AUTO_MEMORY=0`
and `CLAUDE_COWORK_MEMORY_PATH_OVERRIDE`.

In remote mode, the worker passes the device's typed index in
`CLAUDE_COWORK_MEMORY_INDEX_CONTENT`. Absent or failed index reads
yield an empty value. The worker also logs and discards a returned index
that exceeds 64 KiB, contains NUL, or is invalid UTF-8. If a later
launch enables memory or changes its path, the worker refreshes the
index. A failure of the context call itself is handled as at lease start.
A keepalive fork using the same path reuses the original launch's index.

**Connection binding.** A lease is bound to the connection that acquired or
last resumed it. ResumeLeases and an idempotent AcquireLease rebind it to the
calling connection; from then on, session operations and SubmitCalls for it
on any other connection of the same boot are fenced. This orders a reconnect
against a half-open old connection whose handler may still be applying an
older write: once the new connection has resumed, nothing more from the old
one commits. A worker therefore sends session operations only on its newest
connection and ignores replies on a connection it has abandoned. Connection
ids are internal to the control plane and never appear on the wire.

**Reconnect order.** Attach and ResumeLeases are barriers (section 3.2), and
the control plane processes both inline, in receive order. After a
reconnect the worker sends Attach, then ResumeLeases, and only then queues
the session operations and SubmitCalls it resends; the barriers keep them
behind the rebinding, so none of them is fenced. The control plane defers
re-sent Nudges until the connection has an Attach stream.

**Lifetime.** A lease lives 60 seconds. The control plane extends every lease
bound to a live connection every 20 seconds, without a renewal message; a
lease bound to a closed connection expires naturally (expired leases are
released within 5 seconds). After a control-plane
start, ordinary leases are extended to let holders reconnect and resume
even after a longer outage. Marking a session deleting caps its lease at
two minutes from the mark, including during extension, reattachment,
resumption and restart. The expiry sweep sends LeaseRevoked and logs the
grace-period expiry once. Workers reconnect with
backoff capped at 10 seconds. A new worker process uses a new `boot_id`; the
control plane then releases every lease of the previous boot.

**Disconnected holder.** The control plane cannot tell a dead worker process
from a broken network, so a lease outlives its holder's connection for the
rest of its lifetime: it is no longer extended, so it expires 40 to 60
seconds after the disconnect (its last extension was at most 20 seconds
before), and is released within 5 seconds more. A worker that reconnects
and resumes it within that window keeps its turn. When the last connection
of a worker boot closes, each session whose lease it holds without a live
connection gets `Session.worker_disconnected_at_unix_ms` set to the close
time. An ephemeral `KIND_WORKER` event announces the change with
`{"disconnected_at_unix_ms":"<int64>"}`.

The mark clears when the lease is bound to an attached connection again
or ends. A lease resumed before Attach stays marked until Attach. When a
new boot releases the lease at handshake, the turn interruption is announced
then and the mark stays until the current boot attaches or another attached
worker takes over. If the current boot already attached while the release
was in flight, the mark clears as the release is applied. The control plane
also clears the mark when the worker identity is revoked, deleted or
replaced. For a mark kept across a boot change, the fallback clears it once
at least `LeaseLifetime + ScheduleInterval` has elapsed since the disconnect
and the worker has no registered link. Each clear announces `"0"`. The value
is kept in memory and reads 0 after a control-plane restart until another
holder disconnects.

**AcquireLease is idempotent for the holder.**
- If this worker and boot already hold the unexpired lease and `fresh` is
  false, it skips the Offer check, keeps the epoch, rebinds the lease to
  this connection and returns the same lease with `reattached = true`, even
  for a read-only or deleting session, with the corresponding state flag set.
- Otherwise it requires a current Offer to this connection unless this
  worker and boot already hold the lease. It refuses a read-only session
  with `READ_ONLY` and a deleting one with `DELETING`. A fresh acquisition
  by the holder of either also releases the lease atomically. For a new
  holder the user storage quota is rechecked (`STORAGE_FULL`). A successful
  fresh acquisition increments the epoch, binds worker,
  boot and connection, and applies the recovery requeueing below.

A worker sets `fresh` whenever it holds no local state for the session (no
epoch, `local_seq` or `batch_seq` counters, no pushed-input set), for
example after it discarded the session or never learned the epoch. Its
counters then start at 1 in a new epoch instead of colliding with the old
epoch's deduplication (a reattached `batch_seq` 1 would be acknowledged
without being written). A lost AcquireLease reply is therefore retried with
AcquireLease, also after a reconnect: the retry finds the lease held by this
boot, and with `fresh` advances the epoch once more.

After a successful AcquireLease (fresh or reattached) the worker calls
TakeInputs: the Lease reply carries the state, read-only and deleting flags and interrupt
level, but not the inputs, and a pending INPUT or APPROVAL reason is not
cleared by the acquisition. Reasons still pending when the Lease reply has
been handed to the link are nudged right after it. A lease is extended
while its AcquireLease operation is open, however long its reply waits;
once the operation has ended without the reply reaching the link (the send
failed, the link closed) or was unwatched, the lease is no longer extended
and expires, unless the worker resumes or acquires it again.

A worker that unwatched an AcquireLease MUST treat the session as possibly
held by it (the reply may have been on its way when the Unwatch was sent;
the client drops it): before it gives the session up, it retries
AcquireLease with `fresh` and then releases what it got. The control
plane's marking of unwatched acquisitions is best effort (it remembers
only each connection's last 16 AcquireLease operations), so a lease the
worker never learned of may stay held until it expires or the connection
closes.

A worker sends at most one AcquireLease per session at a time. A session
with an AcquireLease in flight counts as held: hints for it are ignored
until the reply arrives. A Lease reply can be large and fragmented, so a
Nudge sent after it often arrives first; answering that Nudge with a second
`fresh` acquisition would advance the epoch again and fence the first.

**ResumeLeases** takes up to 64 (session_id, epoch) pairs held by this boot,
before expiry. Each outcome is independent: `ok` with the retained epoch
(with `read_only` or `deleting` set when the holder needs to release), or not ok with the current epoch. Each resumed lease is rebound to
this connection.

**ReleaseLease**: close the SDK query and confirm its CLI has exited first.
Repeating it at the released epoch returns `ok.deduplicated = true` until
another epoch is acquired, `Fenced` afterwards; both mean the lease is gone.

On `Fenced` (on the current connection), a failed resume, or `LeaseRevoked`
for the held epoch, the worker MUST close the SDK query, confirm the CLI
process has exited, Unwatch outstanding call operations without Cancel, and
discard local session state.

**CancelCall is not fenced by a session lease.** Closing an SDK query fires
the abort signal of every in-flight tool handler. A handler MUST NOT turn
that into a CancelCall when the query is closing because of fencing, lease
loss, stop or release: the next holder recovers those calls. It Unwatches
them instead. CancelCall is only for a cancellation the user caused (an
interrupt) while the lease is held.

#### Hints

WorkerEvent hints are level-triggered. UpdateMachine, Keepalive and
KeepaliveCancel are one-shot commands. Level-triggered hints may be coalesced
or repeated, carry no authoritative state, and never replace the fence. The control plane
keeps each session's pending reasons until the holder acts on them
(TakeInputs clears INPUT and APPROVAL; GetSessionState including jobs clears
JOB; every GetSessionState clears KEEPALIVE; ReportTurn ENDED clears INTERRUPT;
a delivered Lease reply clears JOB, INTERRUPT, RELEASE and KEEPALIVE, whose
state it carries. Otherwise RELEASE stays pending until the lease ends).
A lease's first resumption after a control-plane restart adds INPUT, JOB
and KEEPALIVE, plus INTERRUPT when the running turn is at or below the
stored interrupt level. Each Nudge carries the session's stored interrupt
level and up to six reasons. The control plane splits a longer list across
multiple Nudges. It re-sends:
- after `Attach`, every Offer still pending for this worker on the
  attaching connection: an Offer held by another connection of the same
  worker and boot moves to it;
- after each successful ResumeLeases outcome, that session's pending Nudge
  reasons.

**Scheduling.** A session with pending work and no live lease gets an
Offer on an eligible attached connection with room under `max_sessions`
for leases and Offers. The scheduler ranks workers as described in
[Providers and the launch environment](#providers-and-the-launch-environment).
With no candidate it stays queued. The store checks the machine for a
local session and enforces any explicit worker pin. An Offer stays
reserved for its connection for 30 seconds; then the fallback scan (every 30
seconds) offers it again, possibly elsewhere. An AcquireLease refused for any
reason withdraws an Offer the session no longer needs.

| Hint | Worker action |
| --- | --- |
| Offer, session not held | AcquireLease, with `fresh` when the worker has no local state for the session. If the session is being released, remember the Offer and act on it after the ReleaseLease reply. |
| Nudge, session not held | AcquireLease with `fresh` (NOT_OFFERED unless this boot still holds the lease). |
| Any hint, AcquireLease in flight | Ignore it until the reply arrives; the session counts as held. |
| Nudge INPUT or APPROVAL | TakeInputs (an approved request arrives as a `KIND_APPROVAL` input, an answered question as a `KIND_ANSWER` input after a Nudge INPUT). |
| Nudge JOB | GetSessionState with `SECTION_JOBS`. The control plane registers a session call's background job with the session (`SessionState.jobs`) when the call's result reports it (`BashResult.job_id`), or, for a call settled lost without its result, when it is settled lost (from the job already stored for the call's device and boot), when a late result arrives, or when a JobEvent or snapshot entry of the job from that device and boot names the call; only calls admitted under the session's lease (`tool_use_id`) of the session's own user register. Its end, by event or snapshot, sends Nudge JOB (only when the session is one of the reporting daemon's user) to the holder, or offers the session when no lease is held (an ended job whose notice was not handed is pending work). The job's description is filled only when the call's request is still held at the result. |
| Nudge INTERRUPT | Interrupt the current turn only if its `turn_no` ≤ `Nudge.interrupt_turn_no`. If STARTED has not been answered yet, wait for its `turn_no`, then compare. |
| Nudge RELEASE | Interrupt the running turn, close the query, flush what is needed, and send ReleaseLease with `REASON_RELEASED`. |
| Nudge BGTASK_STOP | GetSessionState with `SECTION_BGTASK_STOPS` (Stopping a background task, below). |
| Nudge KEEPALIVE | GetSessionState for `keepalive_hold`. `SECTION_NONE` suffices. |
| LeaseRevoked for the held epoch | The fencing procedure above. |
| ReleaseIdle for the held epoch | If the session is idle (no turn running or starting, no turn end being reported, no input being taken or pushed and not yet answered, no background task running or ended and not yet told to the model, in the CLI or only in the worker's notes, no transcript repair, no transcript append unacknowledged), release even with `keepalive_hold` set. End the CLI's input and let it exit by itself (closed after a grace; meanwhile no turn starts and every tool use is denied), confirm its exit, store what it wrote as it exited (within the same grace), flush, ReleaseLease with `REASON_IDLE`. A session busy only for a moment (a turn end being reported, an append in flight) is released once that is over, unless a turn starts first or 30 seconds pass. Otherwise keep it: no answer. A Nudge for pending work queued before the request is consumed drops it. A KEEPALIVE-only Nudge can be handled alongside the request. |
| ReleaseIdle for another epoch, a session being acquired or released, or one not held | Ignore it. |

**Interrupt is a level keyed to a turn.** `Interrupt` raises the session's
`interrupt_turn_no` to the running turn's `turn_no`; with no running turn it
changes nothing. The value is in every Nudge and in every SessionState,
whatever sections were requested, including `SECTION_NONE`.
A repeated or late hint never interrupts a later turn, and a lost one is
re-sent after ResumeLeases.

#### Read-only, deletion and storage pressure

An append that would exceed the entry cap or reach the session cap commits
the read-only state, expires the pending question, and returns
`TRANSCRIPT_FULL`. The same transaction records the question expiry and
`KIND_SESSION_STATE` with `{"state":"read_only","reason":"transcript_full"}`.
A read-only session can be read, renamed and deleted.

Deletion marks the session before returning and removes it from the user
API. The worker link carries `read_only` and `deleting` on every
`SessionState` (including the lease) and each successful resume outcome.
The holder also receives Nudge RELEASE.

| Operations | Read-only session | Deleting session |
| --- | --- | --- |
| TakeInputs, RequestApproval, ConsumeGrant, GetLaunchEnv, fresh AcquireLease | `READ_ONLY` | `DELETING` |
| SubmitCall | `SESSION_READ_ONLY` | `SESSION_DELETING` |
| AppendTranscript | Accepted within the transcript caps | Accepted and discarded |
| ReportTurn, PatchSessionState, PublishEvents, TranscriptRepaired, reads, ReleaseLease, ResumeLeases, reattaching AcquireLease | Accepted | Accepted |

On RELEASE or any `READ_ONLY`, `DELETING` or `TRANSCRIPT_FULL` refusal,
the holder interrupts a running turn, closes the query, and sends ReleaseLease
with `REASON_RELEASED`. It reads SessionState on a RELEASE hint to know
whether it should skip flushing a deleting session.

The user storage quota gates offers and input delivery. It includes logical
transcript bytes, original Library item sizes and active upload reservations. A holder checks
TakeInputs again before reporting a later or autonomous turn. At the cap a
session with pending work queues with `STORAGE_FULL`. TakeInputs returns
`STORAGE_FULL` without taking inputs, including during a running turn.

The holder stops taking inputs, reports the running turn's end if any,
then closes the query and releases with `REASON_RELEASED`. The scheduler
re-evaluates the user's queued sessions when a session or Library item is deleted
or an upload reservation is released.

A session with pending work and a packed or cleared transcript queues with
`QUEUE_REASON_RESTORING`. The control plane restores the transcript in the
background before offering the session or granting a lease. Session reads
and watches use the stored view. A corrupt pack puts the session in
`BROKEN`, where accepting the transcript gap starts with empty history.

#### Stopping a background task

`SessionService.StopBackgroundTask(session_id, task_id)` records the user's
request to stop one running background task on its `session_bgtasks` row:
`stop_requested_at`, set once. A task runs when its row was recorded (by
`bgtasks_started`, not ended since) under the epoch of the session's live
lease of a writable session. The call is idempotent while the
task runs and NOT_FOUND otherwise: no such session (of another user, or
deleted) or row, a read-only session, or a released or lost lease (the CLI
that ran the task is gone; the view shows the task ended, or will at the
next holder's loss notice, while its row waits for that notice). Every
successful call wakes the scheduler with `BGTASK_STOP`, which stays
pending, and is re-sent after ResumeLeases, until the holder reads
`SECTION_BGTASK_STOPS`. `SessionState.bgtask_stop_ids` lists the requested
tasks (at most 64, the cap of recorded tasks) until they end:
`bgtasks_ended`, or the persisted loss notice of a lost task, deletes the
row and its request. A successful ResumeLeases of a session with requests
listed raises `BGTASK_STOP` again, so a holder that read the section before
a control-plane restart looks again. `AcquireLease`'s `state` does not list
the requests.

On `BGTASK_STOP` the holder reads the section. For each listed task it
runs and has not been asked to stop yet, it first pushes a note to the SDK,
then stops the task (the SDK's `stopTask`): the CLI ends it and starts a
turn by itself to tell the model, and the note, already queued, is read in
that turn (measured with Claude Code 2.1.330: a message pushed just before
or after `stopTask` folds into that turn). The note is a user message (a
`<system-reminder>`, not `isSynthetic`, which would mark it as not from the
user), published as a `USER` view event with `circus_note` `bgtask_stopped`
and `isSynthetic` when the turn takes it, text "The user asked to stop
background task `<task_id>` ("`<description>`") from the circus UI. Do not
start it again unless the user asks." It says what the user asked, so it
stays true when `stopTask` fails, which is only logged (a later request may
retry). The message is in the transcript, so a resumed CLI reads it again;
its id is never marked persisted (it is not an input), and a turn that
starts with it alone is still reported with origin `cli`. A note pushed
right before the worker shuts down (or the query otherwise closes) can be
lost when no turn took it: it goes back to the worker's memory for the
next input, which a shutdown discards; the task's loss notice still
reaches the model with the next lease, since a task's record stays until
the turn that tells the model of its end is persisted (below). A listed task the holder does not
run (it ended, or it was never this CLI's) is ended with `bgtasks_ended` so
it leaves the list, and the model is told nothing; one whose loss notice is
still owed (waiting, pushed, or in the turn that is settling) is left to
that notice, whose persistence ends it. A stop requested while a turn runs
works the same way: the note and the stopped notice reach that turn or the
next.

#### Operations

| Session op | Successful SessionReply | Rules |
| --- | --- | --- |
| AcquireLease | lease | `fresh` as above. epoch, stable claude_session_id, has_transcript, `state` (cwds, files, jobs and grants), `recovery`, shared SessionConfig, `reattached` and `transcript_gap_turn_no` (broken transcripts below). NOT_OFFERED, READ_ONLY, DELETING and STORAGE_FULL as above. A new holder is gated by this worker's provider for the session's agent: none chosen, or one not offering the session's model, is PROVIDER_UNAVAILABLE, one with exhausted quota for the model is PROVIDER_EXHAUSTED, and one at its cap is PROVIDER_FULL (nothing written) (Providers and the launch environment); a reattaching one is not gated. |
| ReleaseLease | ok | Reason IDLE, RELEASED, ERROR, FENCED, PROVIDER or CODEX_THREAD_LOST (Codex only); relinquishes ownership; repeats as above. |
| GetLaunchEnv | launch_env | Before every CLI start. The variables of the lease's provider, at most 72: the credential's (`ANTHROPIC_*` for an API endpoint, `CLAUDE_CODE_OAUTH_TOKEN` for an OAuth token), then the custom ones. PROVIDER_UNAVAILABLE when its secrets cannot be decrypted or it no longer offers the session's model. Never logged. |
| LoadTranscript | transcript_page | Opaque subpath (empty = main), exclusive after_seq, max_bytes 1..8 MiB. Return at least one entry if available, even if it alone exceeds max_bytes; it must fit M with its envelope. Continue at next_seq until done. |
| ListTranscriptKeys | transcript_keys | At most 1024 subpaths. |
| AppendTranscript | ok | Atomic append; at most 8 MiB encoded entries, or one larger entry fitting M. JSON is opaque and never parsed. Retry rules below. |
| TakeInputs | inputs | Atomically take pending input and return all unpersisted inputs taken in this epoch in delivery order. Allow at most 32 inputs and 2 MiB of text per reply. Each input has at most 256 KiB of text, or 257 KiB for a peer note. |
| ReportTurn | turn | STARTED and ENDED return the same assigned turn_no. Rules below. |
| PatchSessionState | ok | Idempotent upserts/marks. Cwd by (agent_id, device), files by (device, path), CLI tasks by task_id. Empty sha256 forgets a file. Mark returned calls as soon as MCP returns, handed jobs when delivered to the SDK; `persisted` and `awaiting_call_ids` below. |
| GetSessionState | state | Empty sections = all; otherwise at most five distinct sections (cwds, files, jobs, calls, grants, bgtask stops), or `SECTION_NONE` alone for only `read_only`, `deleting`, `interrupt_turn_no` and `keepalive_hold`. These four fields are always returned. Every read acknowledges Nudge KEEPALIVE. `SECTION_JOBS` acknowledges Nudge JOB, `SECTION_BGTASK_STOPS` (`bgtask_stop_ids`) Nudge BGTASK_STOP. Metadata only; use CallQuery for call output. |
| PublishEvents | ok | At most 128 per batch, normally every 100 ms; shared SessionEvent.Kind with json and ephemeral. `batch_seq` per epoch, retry rules as AppendTranscript. |
| RequestApproval | approval | TOOL: merge pending requests by (session, tool, device, match_key); reply includes approval_id and deduplicated. `match_key` is a SHA-256 in 64 lowercase hex digits. For Claude Code it hashes the Bash command or Write/Edit path. For Codex see its approval rules above. Display, reason and tool_use_id do not change it. QUESTION: merge by tool_use_id; a new one supersedes the session's pending question (an `APPROVAL_RESOLVED` `superseded` event each). |
| ConsumeGrant | grant | Atomically find and consume one matching unexpired grant for `tool_use_id`. Repeating with the same tool_use_id and the same (tool, device, match_key) while that grant would still be unexpired replays `allowed = true` without consuming another; the same tool_use_id with another key gets `allowed = false`. Only allowed=true permits a hook to allow. |
| TranscriptRepaired | ok | BROKEN → IDLE, or QUEUED with pending work; never touches the gap mark `transcript_gap_turn_no`. Idempotent; ok without change in any other state. |

#### Prompt-cache keepalive

Claude Code main sessions can enable keepalive. Turning it on for a Codex
session returns FAILED_PRECONDITION.

`ReportCache` and `ReportKeepalive` are fenced SessionRequest operations
with `ok` replies. The control plane subtracts the reported ages from
its receipt time. A cache report records the main thread's request start,
context tokens, TTL tier, prefix stability, model and the lease provider.
An unknown TTL retains the last known tier, or uses five-minute scheduling
until there is a known tier. An older report leaves a newer cache sample
or refresh in place. The cache is tracked with the switch on
or off.

The scheduler uses the stored expiry and switch. With a stable prefix,
an idle session or a session waiting for an approval or answer can get a
`WorkerEvent.Keepalive` at the current epoch. An unleased session gets an
`Offer{keepalive: true}` only on a worker whose chosen provider matches the
cache report and offers the cache's model (not necessarily the session's
current one), and for a local session only on the worker local to its
device. AcquireLease checks the cache's provider and model for a
keepalive-only lease. The offer and the resulting lease are exempt from worker and provider slot
counts until `TakeInputs` delivers work, including across a fresh acquisition.
The worker checks its local capacity before taking inputs. The store checks
provider capacity atomically with taking them. On refusal the worker releases
the lease with `REASON_IDLE` and the pending input returns to normal
scheduling. `GetLaunchEnv` does not change the lease kind. The worker releases
a keepalive-only lease with `REASON_IDLE` when no real work follows the fork.

A `Keepalive` contains a per-session attempt ID, epoch, latest start age,
timeout, cached model and main-thread context size. Workers run the fork
as specified in `worker_link.proto` and cancel it for new input, a lost
binding or a matching `KeepaliveCancel`. Switching off, archiving and
deletion send this cancellation. The worker retries the report after
process exit and cleanup until the link answers or ends. The control plane
reserves one attempt until its report commits or its start budget, timeout
and 30-second exit grace pass. Lease changes and restarts preserve the
reservation. Unknown or already-reported IDs are acknowledged without
applying an outcome. A successful attempt resets the expiry from the
fork's start. Attempts are capped at three per expiry, with at least 10
seconds after a failure on the five-minute tier and 30 seconds on the
one-hour tier. Retries must fit their full timeout before expiry. An explicit enable late in the window can try
immediately while the cache is still valid. A new turn resets the limit.

`UpdateSession.keepalive` changes the per-session switch and returns
`FAILED_PRECONDITION` on archived sessions. Manual and automatic archiving
clear the switch. `KIND_CACHE` is a sequence-zero, ephemeral snapshot of
the switch and cache, including the latest prefix stability flag. Integer times are decimal strings and enum values
are lower-case names without their prefix. `KIND_KEEPALIVE` is a durable
control-plane record per attempt report, with outcome, TTL, token counts
when available, expected context size, duration and diagnostic message.
Neither event changes activity or unread state.

#### Transcript append and event retries

- `batch_seq` starts at 1 per (epoch, subpath) and increments by one. Only
  an `ok` reply (deduplicated or not) consumes it; Fenced, Rejected or a
  lost reply leave it unconsumed.
- A sequence at or below the last committed one returns
  `ok.deduplicated = true` without writing, including entries without uuid.
  A sequence beyond the last committed one plus one returns
  `rejected INVALID` and writes nothing.
- The adapter keeps the unacknowledged batch. Every later append call on
  that subpath, whether the SDK's retry of the same append or the next
  append, first resends that batch with the same `batch_seq` and identical
  content until it is acknowledged, and only then sends new entries under
  the next `batch_seq`. Never give entries already sent a fresh
  `batch_seq`: entries without uuid would be written twice.
- An SDK append that does not fit one wire batch (for example one entry over
  8 MiB beside small ones) is split into consecutive `batch_seq` values.
  Atomicity then holds per wire batch only; after a partial failure the
  retry resumes at the first unacknowledged `batch_seq`.
- A nonempty entry uuid independently deduplicates by (session, subpath,
  uuid), including across epochs.
- `STORE_UNAVAILABLE`: retry the same batch. `TRANSCRIPT_FULL`: not
  retryable; the session has become read-only. `INVALID` (for example an over-cap
  uuid or subpath) and `LIMIT` (a subpath beyond 1024 per session) are not
  retryable: the adapter reports a failed append to the SDK, drops that
  batch, and gives the next content (for example the repair appends) its
  unconsumed `batch_seq`; the turn follows the `mirror_error` path to
  BROKEN. The resend-first rule above therefore never resends a rejected
  batch.
- Quotas default to 256 MiB per session and 20 GiB per user. Each entry
  counts as `len(json) + len(uuid) + 64` bytes in both totals.

PublishEvents `batch_seq` starts at 1 per epoch: a repeat is
`ok.deduplicated` without writing, a gap is `INVALID` and consumes nothing,
and a retry carries identical content. Unlike appends, a batch at the next
sequence that fails validation (an over-cap field, or a kind only the
control plane records: `APPROVAL_RESOLVED` (8), `TURN_INTERRUPTED` (9),
`SESSION_STATE` (10), `TRANSCRIPT_GAP_ACCEPTED` (15), `TURN_STOPPED` (17) or
`INPUT_ACCEPTED` (18)) consumes its
`batch_seq`: the control plane records it as dropped and answers `INVALID`,
and the worker continues with the next sequence, so one bad event cannot
freeze the view. A worker treats every PublishEvents `INVALID` as consumed:
the two cases share the code, and a gap only follows from a worker bug. `STORE_UNAVAILABLE` and Fenced consume nothing.

#### Inputs and turns

TakeInputs retries return everything taken in this epoch and not yet
persisted, in the order it was first delivered. Taken inputs still use
slots and text budget. A deferred note can accompany a starter selected
in the same batch. A held peer note requires a user input selected in
that batch. While a session's turns are held (its workspace or an enabled snapshot is awaiting preparation, or a
snapshot owes a merge's rebase or a discard's reset) TakeInputs takes and returns nothing, and Nudges leave out
`REASON_INPUT`, `REASON_JOB` and `REASON_APPROVAL`; they stay pending and
are sent when the hold ends. A turn the CLI starts on its own still runs. Push to the SDK with uuid=input_id, avoiding duplicate pushes
within the epoch. NORMAL (and unspecified priority) merges into a running
turn or starts one when idle; NOW interrupts the current turn first.
Approval inputs use NORMAL.

A note (`KIND_NOTE`) followed by another input of the same TakeInputs batch
(which puts notes first) is pushed with `shouldQuery: false`, and with
NOW priority when an input after it in the reply has it, so it keeps its
place. Claude Code records such a message as a transcript entry of its own
(its uuid, `queueTranscriptOnly`) without a model call and merges it into
the next message that queries, the note first: the note and that input
run one turn. While idle the CLI still wraps each such note in a
`system/init` and a `result` (no model call, `num_turns` 0) that name only
it: the worker reports no turn for them and publishes nothing of them; the
note is credited to the next turn, which publishes its view event before
the input's; a turn's `system/init` also claims the inputs its
`user_message_uuids` name. A model call between such an init and its
result starts a real turn after all; another system message does not. A
failed result of such a note credits nothing: the note is pushed again,
silent and at normal priority (never NOW, which would stop the turn of the
input it goes with if that turn already started): a running turn absorbs
it, else it is recorded before or after that input, whichever the CLI
reaches first. When recorded notes are not followed by a turn within the
worker's abort grace (10 s) and no input pushed with them has been
announced by the CLI (`command_lifecycle` queued or started, and not
cancelled since: a turn for it is coming, however long its
UserPromptSubmit hooks take; a cancel starts the bound again), or when the query closes
first, they are marked persisted (PatchSessionState) and their view events
published by themselves, and the inputs pushed with them no longer keep
the session busy. A `mirror_error` between turns keeps the recorded notes
as a broken turn's items, marked after the repair and never pushed again;
notes announced but not yet recorded are pushed again.
Mid-turn the note is absorbed like any message (a `queued_command`
attachment naming it). A lost lease finds each note by its own id, like
any input. The last input of a reply always queries.

ReportTurn is idempotent by (epoch, local_seq, phase). Repeats retain the
turn_no, do not increment turn_count twice and do not duplicate persistence
marks. STARTED is the first SDK message belonging to a new turn and must use
the next local_seq (1 for the epoch's first turn); a STARTED whose
predecessor never ENDED closes that turn as INTERRUPTED, and a late ENDED
for it still applies its persisted marks and `transcript_incomplete`
without changing its outcome. ENDED for a local_seq never STARTED is
`INVALID`. ENDED follows the SDK result, including an interrupted empty
result, and carries outcome COMPLETED, INTERRUPTED, ERROR or STOPPED, opaque
usage_json, optional `persisted` and `transcript_incomplete`. Origin
describes what started the turn: input pushed while idle, a notification
pushed while idle, or the CLI itself (for example subagent completion).
Report turns of all origins.

For an agent with `SessionConfig.fast` enabled, ENDED may carry
`ReportTurn.fast` with the CLI's fast state and optional reason. The state
must be ON, OFF or COOLDOWN, and the reason must be valid UTF-8 of at most
64 bytes. A report carrying it replaces `AgentInfo.fast` when it closes a
still-open turn. Late reports, repeats and reports from sessions with fast
mode disabled leave the stored state alone.

Before sending a turn's ReportTurn ENDED, and before sending its successor's
STARTED, the worker MUST flush every queued PublishEvents batch belonging
to the preceding turn and wait for each batch to be acknowledged (or consumed
as INVALID under the event retry rules). This includes its final SDK RESULT
and assistant events. The control plane assigns boundary event sequences
when the turn closes, so flushing first ensures TURN_STOPPED or
TURN_INTERRUPTED follows the events queued before the flush in durable seq order.
A context summary may arrive after the turn closes.

STOPPED requires the worker to observe an abort attributable to a user
Interrupt or NOW input applied to that turn. Track attribution by epoch
and local sequence / assigned turn number, not by a session-wide flag.
For Interrupt, wait for STARTED's assigned turn number before comparing
the interrupt level; duplicate or stale hints must not affect a later
turn. For NOW, attribute the abort to the turn active at actual delivery,
deduplicate pushes by input_id, and do not tag the replacement turn.
An idle interrupt changes nothing, and an idle NOW input starts normal work.
Natural completion or error is not STOPPED merely because a stop request
was pending. Ambiguous termination is reported ERROR. STOPPED is a turn outcome.
Transcript records determine which partial assistant text was saved.

INTERRUPTED means an unfinished turn was closed without a confirmed
user-stop report, including lease loss or a successor starting before
ENDED arrived; it is not proof of worker death or transcript loss. The
first committed closure wins. If STOPPED ENDED commits first, later lease
loss preserves it. If loss or forced closure commits first, late or fenced
ENDED cannot relabel it even when an interrupt request preceded the loss.
Reported mirror failure still makes the session BROKEN, including with a
confirmed STOPPED outcome. A read-only session keeps its state.

The store records exactly one durable `TURN_STOPPED` (kind 17) or
`TURN_INTERRUPTED` (kind 9) boundary per turn first closed with that
outcome, in the same transaction as the outcome; fan-out follows commit.
Their payloads are respectively
`{"turn_no":"<decimal uint64>","outcome":"stopped"}` and
`{"turn_no":"<decimal uint64>","outcome":"interrupted"}`.
The decimal string preserves JavaScript uint64 precision. Workers publish
SDK results and assistant messages, but cannot publish either boundary.
Both kinds survive view truncation without their payloads; replay then
identifies the category without asserting a turn correlation.

Every lease-loss entry point closes an open turn as INTERRUPTED:
ReleaseLease (including shutdown, deletion or read-only cleanup),
ReleaseWorkerLeases on a new boot, ExpireLeases, SettleSession of an expired
lease, AcquireLease takeover or fresh replacement, and RecoverSession
revocation. A successor STARTED without ENDED uses the same closure rule.
Deletion and the read-only transition retain the lease while the holder
winds down. An accepted ENDED retains its outcome. Release otherwise
closes the turn as INTERRUPTED. A control-plane restart and successful
resume preserve an open turn.

#### Persistence marks

Track the items delivered in a turn and not yet persisted: inputs pushed,
calls returned to the SDK, job notices handed over and a delivered
missing-history reminder (`gap_notice_turn_no`, broken transcripts below). Once the SDK result
has arrived (it follows the turn's last append), mark them persisted, in
`ReportTurn.persisted` of ENDED or, when they do not fit the 64 KiB limit
together, partly in `PatchSessionState.persisted`. That field is allowed
only for items delivered before the SDK result of a turn already reported
ENDED or about to be; marks are idempotent and ENDED carries the remainder.
Never mark items of a turn whose transcript is incomplete before it has been
repaired. An SDK result with an ERROR outcome still acknowledges the delivered
items. A CLI failure before any result has arrived supplies no such evidence.

**Owed call notices.** When MCP returns a call to the model with a
nonterminal outcome (unknown, or "still running, you will be notified"), add
it to `PatchSessionState.awaiting_call_ids` (at most 16 per session, else
`LIMIT`) before returning it. After `LIMIT`, return the call with a final
"result unavailable" text instead of promising a notice, so no promise
exists without its mark. Such a call stays in `SessionState.calls` and `Recovery.calls`
with `notice_owed`, also after it is persisted. The holder polls it with
CallQuery, delivers the completion notice and, once that notice is
persisted, lists the call in `Persisted.late_call_ids`, which clears the
mark.

Caps of the stored state: 256 cwds, 4096 file records (the oldest evicted),
1024 job notices, 1024 model calls not yet persisted plus 16 with a notice owed,
64 live CLI background tasks, 32 grants. Full call results remain available
through CallQuery; SessionState never embeds their output.

#### Worker event payloads

The following fields are in `payload_json`. Fields are required unless
marked optional. The worker publishes `TURN_STARTED` with
`{"turn_no":"<decimal uint64>","origin":"input"|"notification"|"cli"}`.
`ASSISTANT`, `USER` and `RESULT` carry Claude Agent SDK message JSON.
An ephemeral `ASSISTANT` carries an SDK `stream_event`. A completed block
is published as a durable SDK assistant message, one per block, after the
block's last `content_block_delta` and before its `content_block_stop`.
Blocks from the same response share the API `message.id`, which every
`stream_event` of the response also carries as `api_message_id`. Text,
thinking and `tool_use` blocks all stream: a `tool_use` block starts with
`input: {}` and its input arrives as `input_json_delta` deltas
(`partial_json`); the response then ends with `message_delta`
(`stop_reason: "tool_use"`) and `message_stop`.

The durable message of a streamed thinking block may carry Claude Code's
own timing of it, `thinking_duration_ms`, beside `message` (never inside
`message.content`, so it is not replayed to the model). It is an internal,
undocumented field of the SDK (Claude Code 2.1.330 sends it): a positive
integer, the whole milliseconds from the block's `content_block_start` to
its `content_block_stop` or the interrupt that cut it, sent only on a
message whose one content block is that thinking block. Older CLIs never
send it, and a CLI does not send it for history it replays. The worker
forwards it unchanged, and the fake worker sends it for `/fake think`,
measured the same way. The Web shows a thinking block's time from this
field (on replay too); without it, from the time between the block's
`content_block_start` and its durable message as that browser saw them
stream; without either, no time ("Thought for a few seconds").

A `USER` event for a message the worker wrote for the model, rather than
the user's input or a tool result, adds a top-level `circus_note` string
naming its kind. The field is part of the view event only and is not
written to the transcript. Kinds: `approval_retry` (the input an approval
creates), `question_answer` (the user's answers to a question approval, a
`KIND_ANSWER` input; pushed as an ordinary user message, so its view event
carries `circus_note` without `isSynthetic`), `user_interrupt` (the annotation of a user's Interrupt),
`previous_turn_interrupted`, `recovered_call` (a call result returned on
recovery), `call_notice` (a late call's completion), `job_notice` (a device
background job's completion), `lost_bgtask` (an SDK background task lost
with its worker), `bgtask_stopped` (the user asked to stop a background task
with StopBackgroundTask; see Stopping a background task) and
`history_missing` (the missing-history reminder).
A note input the control plane writes (`Inputs.Input` of `KIND_NOTE`) is
published with its `note` as the kind. Snapshot categories include
`ledger_problems`, `ledger_merged`, `ledger_discarded`, `ledger_synced`
and `memory_synced`. The view shows the note when the worker delivers it.
Snapshot notes start with `[circus ledger]` or `[circus memory]` and
reach the CLI as ordinary user messages with `circus_note`.
`TakeInputs` places held notes before a turn-starting input. Snapshot
merge and sync notes for the same kind coalesce and remain held after
lease loss. They are outside the 32 open-input limit and the eight-note
limit for other held notes. See Session ledger snapshots for how the
control plane records and installs the corresponding changes.
Clients treat an unknown kind, or a synthetic user message without one, as
a generic note to the model.

For a text-stream abort, the measured SDK emits the partial assistant block
with `aborted: true` before RESULT. Interrupt produces
`error_during_execution`. NOW produces `success` with the partial text as
its result. Both have `terminal_reason: "aborted_streaming"`. Interrupt
also writes `[Request interrupted by user]` to the transcript, published as
the `user_interrupt` note before the aborted response's stream ends
(`content_block_stop`, `message_delta`, `message_stop`).

Interrupt during a tool call produces the tool's `tool_result` (Claude
Code's rejection text with a correction that the call was stopped while
running, `tool_result_meta` with `non_execution_kind: "user-rejected"`),
then the `[Request interrupted by user for tool use]` note, and a RESULT
with `terminal_reason: "aborted_tools"` and `stop_reason: "tool_use"`. The
Go fake worker publishes these shapes as the e2e tests captured them from
the real worker; for a tool interrupted by NOW it infers the same
`tool_result` and `subtype: "success"` with `terminal_reason:
"aborted_tools"`.

**APPROVAL_PENDING**

Recorded by the control plane only, in the RequestApproval transaction that
creates the approval (a deduplicated request records nothing), so it comes
before every `APPROVAL_RESOLVED` of the same approval and is never lost when
the worker dies after the request. The worker does not publish it.

Its place relative to the call's own events is best effort. The worker
publishes what it holds of the call before it requests the approval, so the
card normally follows the `ASSISTANT` event with its `tool_use`; but the CLI
asks `canUseTool` independently of the message stream, and when the worker's
message loop lags (back-pressure, an earlier message's RPC) the card can come
first. Clients key cards by `tool_use_id` and accept either order.

A TOOL request merged into a pending approval of the same (tool, device,
match_key) records no new `APPROVAL_PENDING`: a later call of the same
command denied while the first approval is pending (in the same message or a
later turn) has no card of its own, only its error result ("sent to the user
for approval"); the earlier card's approval covers it (one grant, one
retry). A pending approval past its expiry does not merge: the request
expires it and creates a new one with its own card.

| Field | Type and meaning |
| --- | --- |
| `approval_id` | String from RequestApproval |
| `kind` | `tool` for a denied tool call or `question` for a question to the user |
| `tool`, `device`, `tool_use_id` | Strings identifying the tool use. A question names `AskUserQuestion` for Claude Code or `request_user_input` for Codex. Questions and local Codex tool approvals have an empty `device` |
| `display`, `reason` | Strings shown in the approval prompt; `reason` is empty when the permission mode gave none, and clients then say that the permission mode denied the tool. A question's `display` is its first question and its `reason` is empty |
| `input_json` | Question input in the agent kind's native shape, as specified by `SessionApproval.input_json` |

**PERMISSION_DENIED**

| Field | Type and meaning |
| --- | --- |
| `type`, `subtype` | Strings `system` and `permission_denied` |
| `uuid`, `session_id` | SDK message UUID and Claude session ID |
| `tool_name`, `tool_use_id` | SDK tool name and the denied tool-use ID |
| `agent_id` | Optional string for a subagent |
| `decision_reason_type`, `decision_reason` | Optional decision source and explanation strings |
| `message` | Rejection text carried in the error `tool_result` |

After a permission denial the worker surfaces the rejection and requests
approval. The current turn can finish while approval is pending. An
approved input joins an active turn or starts one while idle. It asks the
model to retry with a new tool-use ID. The worker only permits that retry
when ConsumeGrant returns `allowed`.

The worker registers `canUseTool` and disallows `EnterPlanMode` and
`ExitPlanMode` (and refuses permission mode `plan`). A call the permission
mode or an ask rule asks about reaches `canUseTool` instead of producing
`permission_denied`: the worker publishes what it holds of the call,
requests a TOOL approval as above (the control plane records
`APPROVAL_PENDING`), and denies the call,
telling the model it was sent to the user and must not be retried until
the user approves it. Classifier, `dontAsk` and rule denials still arrive
as `permission_denied`. The model's `AskUserQuestion` on the main thread
becomes a QUESTION approval: the worker denies the call, telling the model
the questions were shown to the user and to end its turn without guessing
the answers, which arrive as the next user message (`question_answer`). The
control plane writes that input when the user answers: `The user answered
your questions: "<question>"="<answer>", .... Continue with these answers
in mind.`, each question and answer a JSON string, an answer being its
selected labels and then the user's own text joined with `, `. A
subagent's `AskUserQuestion` is denied without an approval; an input over
32 KiB is denied without asking, and one the control plane refuses as
INVALID is denied with the reason (the user sees an `ERROR` event); the
model is told it may ask again with a corrected call. In `dontAsk` mode the
CLI denies `AskUserQuestion` itself, before `canUseTool`: no question is
asked, and that denial (a `permission_denied`, then a result denial) never
becomes an approval.

**BGTASK_STARTED**

The worker forwards the CLI's own SDK `task_started` messages under this kind.

| Field | Type and meaning |
| --- | --- |
| `type`, `subtype` | Strings `system` and `task_started` |
| `uuid`, `session_id` | SDK message UUID and Claude session ID |
| `task_id`, `description` | SDK task ID and display description strings |
| `tool_use_id`, `task_type` | Optional originating tool-use ID and task type strings |
| `is_backgrounded` | Optional boolean indicating a background task |

**BGTASK_ENDED**

The worker forwards the CLI's own SDK `task_notification` messages under this kind.

| Field | Type and meaning |
| --- | --- |
| `type`, `subtype` | Strings `system` and `task_notification` |
| `uuid`, `session_id` | SDK message UUID and Claude session ID |
| `task_id` | Task ID from BGTASK_STARTED |
| `tool_use_id` | Optional originating tool-use ID string |
| `status` | `completed`, `failed`, or `stopped` |
| `summary`, `output_file` | Display summary and output path strings. The path may be empty |
| `reason` | Optional, set when the worker ends the task itself (`status` `stopped`): `worker_restart` for a task lost with its worker, delivered with the loss notice; `session_released` for a task killed when the worker closed the CLI (below) |
| `circus_output` | Optional, added by the worker: `{"output","total_bytes","truncated"}` as in BGTASK_OUTPUT, the task's last output (Claude Code ends it with `\n[exited with code N]\n` or `\n[killed]\n`). Background Bash only (`task_type` `local_bash`); absent when the worker has none |

The worker reads that output at the task's end, one read per task at a
time: a poll of the task in flight (sent before the end, so its tail may
lack the last lines) is awaited, then the task is read once more. The
message loop waits for this at most 250 ms (measured: reads after the end
answer in 2-17 ms), and the ends handled within one two-second polling
period share that budget (what earlier ends waited counts), so a burst of
notifications holds the loop for 250 ms per two seconds at most. Out of
time, the newest output read stands in. BGTASK_ENDED thus comes before the
turn the CLI starts to tell the model. A task's end that arrives while no
turn runs is a notice the CLI owes the model from the moment it arrives:
no idle release takes the CLI meanwhile, and the task's record
(`session_bgtasks`) stays until the turn that delivers the notice is
persisted (its `bgtasks_ended` follows that turn's ENDED). A worker that
dies or shuts down before thus leaves the record, and the next lease tells
the model of the task's loss. When the CLI closes first (a repair), the
notice goes to the model with the next input, as a loss notice does, and
the record ends once that input's turn is persisted.

When the worker closes a session's CLI to release the lease (an idle
release, including one past the two-hour task hold or requested by the
control plane, an error, a worker shutdown or a session becoming read-only),
the close kills the CLI's background tasks. Before
it releases the lease, the worker publishes a BGTASK_ENDED for each
background task it published that is still running once its message loop
has stopped (a task that ended meanwhile has its own end; one that started
meanwhile is included): the CLI's `task_notification` shape with `status`
`stopped`, a summary worded like the CLI's (`Background command
"<description>" was stopped`), `output_file` when known (from the Bash
`tool_result` that named the task), the CLI's `run_id` when known, `reason`
`session_released`, and
`circus_output`: the shell tasks' last outputs are read in parallel before
the close within the same 250 ms budget, else the last polled one stands
in. The model is told nothing then: the tasks' records stay (no
`bgtasks_ended`), so the next lease delivers the loss notice (and its
`worker_restart` BGTASK_ENDED, which clients ignore for a task already
ended) as for a worker that died. A lost lease or a worker crash publishes
nothing; the view learns of the task at that recovery.

**CONTEXT**

Both durable and ephemeral payloads carry the actual CLI `model` and the
worker's `selected_model` (the real ID selected for the CLI).
A fallback can change the actual model while preserving that selection.
A snapshot captures the selection when requested. After a model switch the
worker waits for a new window before estimating usage for responses started
under that selection. A user slash command makes the selection unknown
(reported as an empty string) until the worker explicitly sets it again. The payload also includes
`used_tokens` and the effective window `max_tokens`. When auto compaction is enabled, `compact_at_tokens`
gives the window less the CLI's auto compaction buffer. After a result and
after a compaction boundary, the worker publishes a durable snapshot from
`getContextUsage({detail: "summary"})`. Each read has a ten-second deadline.
Each CLI assigns tickets to snapshots when requested and estimates when
published. A snapshot publishes if its ticket exceeds the last published ticket
and its CLI and lease can still publish. The newest valid answer by ticket
updates the remembered window even when its usage event is superseded. At
most two SDK reads may be outstanding per CLI. A timeout drops the answer.
The read occupies its slot until the underlying SDK request settles.
The result and turn end do not wait for the answer. During a turn, once the window is
known, each distinct main-thread assistant response contributes an ephemeral
estimate from its input, cache creation and cache read tokens.

**SDK_NOTICE**

The payload preserves the entire SDK message. Status and API retry messages
are ephemeral. Notices can precede the turn or arrive while idle. They do not
start a turn. Compaction boundaries, model refusal fallback and no-fallback
messages, and informational messages are durable. The informational tag
`auto_mode_no_server_check` keeps its ERROR event. A rejected or allowed_warning
rate limit event is durable when its status or window type differs from the
previous rate limit event. An allowed event resets this comparison. Usage
reports continue independently. Model IDs and retracted message UUIDs come
directly from the CLI.

**BGTASK_OUTPUT**

Always ephemeral (seq 0, never stored or replayed; a worker batch with a
durable one is dropped as INVALID). While a background Bash task
(`task_type` `local_bash`) runs, the worker reads its output (the SDK's
`getTaskOutput`, the CLI's `get_task_output`: the last at most 8 KiB the
command wrote) about every two seconds, one read at a time for the
session, and publishes this event when `total_bytes` or `output` changed.
It stops reading a task at its end, after a refused read and when the
CLI closes. Background subagents get none. The payload is at most about
50 KiB (8 KiB of output, JSON-escaped), well under the 256 KiB live
payload cap.

| Field | Type and meaning |
| --- | --- |
| `task_id`, `tool_use_id` | Task ID from BGTASK_STARTED and its Bash tool-use ID |
| `output` | The last at most 8 KiB the task wrote, UTF-8 text with escape sequences included; replaces the previous one |
| `total_bytes` | JSON integer: the size of the whole output in bytes |
| `truncated` | Boolean: `output` holds only the end of a longer output |

**NOTIFICATION_DELIVERED**

Device background jobs use this kind when the worker delivers their completion
notice. The Go fake worker (remote mode) also publishes a device background
Bash job as the real worker publishes Claude Code's background Bash, with
the job id as `task_id`: BGTASK_STARTED before the `tool_result` (whose
`tool_use_result.backgroundTaskId` names it), BGTASK_OUTPUT read from the
job's output file on the device while the session is between turns (one
Bash call per read: its size and its last 8 KiB, marked persisted at once),
BGTASK_ENDED with `circus_output` before the turn that
delivers this notice, and StopBackgroundTask as above (TaskStop on the
device, the `bgtask_stopped` note in that turn; a job that exited by itself
meanwhile keeps its exit status). It serves stop requests and reads output
only between turns: a long turn delays both. On an ordinary release it
stops its running device jobs and
marks their notices persisted, as Claude Code's close kills its tasks, so a
job has no effect after the release and the next lease tells the model of
its loss only; these device calls and the last reads are bounded (a
shutdown makes none). The control plane requests job stops for a deleting
or read-only session. Its own device calls carry a `tool_use_id` starting
with `circus_` and are marked persisted at once; recovery never hands one
to the model. Fake limitations: the bound covers the device calls, not its
session operations (GetSessionState, PatchSessionState) at release, which
retry like any other; and a job whose TaskStop timed out at release still
has its notice marked persisted, so on a very slow device it can run on
after the release without a notice.

| Field | Type and meaning |
| --- | --- |
| `job_id`, `call_id`, `tool_use_id`, `device` | String IDs and device name of the delivered device job notice |
| `state` | `exited`, `killed`, or `lost` |
| `exit_code` | JSON integer from the daemon |
| `output_path` | Device output path string, possibly empty |

**TRANSCRIPT_GAP_DETECTED**

| Field | Type and meaning |
| --- | --- |
| `subpath` | Transcript subpath string, empty for the main thread |
| `unknown_parents` | Array of missing parent UUID strings |

**ERROR**

| Field | Type and meaning |
| --- | --- |
| `message` | Worker error description string |

#### Broken transcripts

On `mirror_error`, close the query and send ENDED with
`transcript_incomplete = true` and without `persisted`: the session becomes
BROKEN. A CLI failure without mirror_error is ENDED with ERROR and without
the flag (then release); it does not make the session BROKEN. While BROKEN:
appends are accepted (for the repair), inputs already taken stay taken and
unpersisted, and new inputs are accepted but not taken: TakeInputs returns
nothing while BROKEN, and after the repair everything taken in the epoch and
not yet persisted. RequestApproval and ConsumeGrant answer `rejected
BROKEN`; the worker stops calling them until TranscriptRepaired, or until a
RecoverSession ends its lease. The holder
re-imports the missing batches with ordinary appends (uuid deduplication
drops entries already stored), marks the repaired turn's items with
`PatchSessionState.persisted`, then sends TranscriptRepaired. A BROKEN
session is not offered to other workers; if its holder releases or loses the
lease before repairing, the session stays BROKEN: repair by another worker
is outside this version of the protocol. The user can then either stop the
session or call `RecoverSession{accept_transcript_gap: true}`, which is
allowed only while BROKEN. It first revokes any held lease (`LeaseRevoked`;
that epoch is fenced, so a holder still running a CLI with the old context
cannot continue), then moves the session to IDLE (or QUEUED with pending
work) and records a `TRANSCRIPT_GAP_ACCEPTED` event saying the transcript
has a gap. The next holder resumes from the transcript the control plane
holds, which lacks at least the failed batches; later batches may have
landed after them, so the hole can sit in the middle of the entry chain.

Measured resume behavior of a transcript with a hole, for holes that remove
whole turns, single entries or the tail: the CLI does not fail, does not
signal the hole, and repairs nothing in the store. Not measured yet: a hole
that splits a `tool_use` from its `tool_result` (the likely shape when a
batch boundary falls inside a tool turn, and one the Messages API may
reject), holes in subagent subpaths, and holes across a compaction.
- A hole in the middle of the `parentUuid` chain is bridged: the model sees
  every surviving entry in file order and misses only the lost entries;
  where the loss leaves two user turns adjacent, they are merged into one
  user message. The next resume bridges the same hole again.
- A hole at the tail is indistinguishable from a shorter conversation: the
  leaf becomes the last surviving conversation entry and the lost turn is
  silently absent.
- Cutting the loaded list at the first unknown parent would also discard
  every later turn that did persist, so it is not done.

Worker obligations when it loads a transcript (LoadTranscript before
starting the SDK query):
- Pass every loaded entry to the SDK unchanged; never cut or reorder.
- Detect a hole inside the chain: an entry whose nonempty `parentUuid` is
  not the uuid of any loaded entry of that subpath. This rule is untested on
  subagent subpaths, sidechain entries and compaction boundaries; a false
  positive there only produces a spurious user-view event. On finding one
  while the mark below is nonzero, publish a `KIND_TRANSCRIPT_GAP_DETECTED`
  event naming the subpath and the unknown parents, for the user's view; with
  the mark at 0 publish nothing. The hole stays in the store and is found
  again on every load, so this limits the event to the first resume after
  acceptance. It adds no reminder of its own: a store can contain holes only
  after a broken session's gap was accepted, which the mark covers.
- Two notions are kept apart. An unaccepted break is the BROKEN state
  itself; TranscriptRepaired ends it and leaves the gap mark alone. The gap
  mark `Lease.transcript_gap_turn_no` means only "a gap the user accepted
  that the model has not been told": RecoverSession sets it to the turn_no
  of the turn that broke, and only an acknowledgement of the equal value
  clears it; 0 when none. It also covers a hole at the tail, which the
  entries cannot show.
- When the mark is nonzero, inject a reminder telling the model that part of
  the conversation history is missing in the next turn the worker starts
  with a pushed message (input or notification); a CLI-originated turn
  cannot carry it, so the reminder waits. Acknowledge it in that turn's
  persisted set with `Persisted.gap_notice_turn_no` set to the value
  received; the control plane clears the mark only if it still equals the
  stored one. The reminder is thus delivered once: a crash before the
  acknowledgement repeats it, nothing else does.

Workers are
unchanged: a worker never clears BROKEN except by TranscriptRepaired, and
learns the recovered state through the usual lease and state replies;
inputs taken earlier and absent from the transcript return to pending at the
next epoch as usual. `TRANSCRIPT_GAP_ACCEPTED` is written by the control
plane only; a worker batch containing it is `INVALID` (above).

#### Recovery

Recovery lists every item not yet acknowledged, whichever epoch produced it.
It is never computed relative to `epoch - 1`, so a reattachment, or an
acquisition after an intermediate epoch that did nothing, returns the same
items.
- `calls`: every model call not yet persisted and every model call with `notice_owed`
  (at most 1040), with `returned`, `outcome`, `rejected_code` and
  `exit_code`. For a call not returned, query it and inject its full
  terminal result (or a running-task notice); for a returned call inject
  only a tool/device/status summary, because its output may already be in
  the transcript; for a call with a notice owed, poll it and deliver the
  completion notice. At most 16 calls may be in flight. Never reexecute.
- `lost_bgtasks`: CLI background tasks started by an earlier epoch and never
  ended (at most 64). Inject a failed notification with the original
  tool_use_id; send `bgtasks_ended` for the task once the turn that
  delivered the notice has had its items marked persisted.
- `previous_turn_interrupted`: the most recent turn was closed without ENDED
  (for example by lease loss) and no turn has started since.

A new epoch first requeues: inputs taken by any earlier epoch are marked
persisted if their uuid is already in the transcript and otherwise return to
pending; job notices handed by any earlier epoch and not persisted become
unhanded again (they appear in `state.jobs` with `handed = false`). A
reattachment requeues nothing. The control plane may instead requeue
already when the earlier lease is lost (expiry, revocation or release);
either moment gives the same result, because the uuid check runs at the
moment of requeueing. Place recovery before the next user message;
never automatically resume a crashed turn. Recovery items alone are not
pending work and do not get the session scheduled.

#### States

State is independent of lease ownership: IDLE means no running turn;
QUEUED means pending input or a completed unnotified device job with no valid
lease; RUNNING means a CLI turn is active; READ_ONLY means the session
transcript reached a limit; BROKEN means transcript mirroring is incomplete. STARTED increments turn_count;
ENDED returns to IDLE (or QUEUED when work remains without a lease). Lease
loss during a turn records INTERRUPTED, emits TURN_INTERRUPTED and returns
to IDLE/QUEUED. Idle CLI subagents prevent idle release. Otherwise the worker
releases after the configured idle interval with no pending pushes (subagents
may hold at most two hours), or at once on a ReleaseIdle when idle (running
subagents keep the lease then). `keepalive_hold` is set while the keepalive
switch is on and the cache state is WAITING, SCHEDULED or RUNNING. The hold
suspends the idle timer while connected. A suspended timer restarts for
the full interval when the hold clears or the worker disconnects. The
worker reads the current hold again on successful resume.
Either idle release, when the CLI holds nothing to run
(no input pushed and unanswered, no background task or undelivered task
notice), ends the CLI's input and lets it exit by itself, bounded by a
grace, so what it writes after its last result (`last-prompt`,
`cost-state`) is stored before the lease is given back; no turn starts
and every tool use is denied meanwhile. A stop, an error or a worker
shutdown closes the CLI at once.

#### Rejections and field caps

SessionReply.rejected codes are INVALID, NOT_FOUND, STORE_UNAVAILABLE,
TRANSCRIPT_FULL, LIMIT, READ_ONLY, DELETING, STORAGE_FULL, NOT_OFFERED,
provider refusals and BROKEN (RequestApproval and ConsumeGrant on a broken
session). STORE_UNAVAILABLE is
retryable and means nothing was written; retry with the same idempotency
keys. A transport request_id is never an idempotency key and changes after
reconnect. Pending approvals and unused grants each have a cap of 32 per
session and a ten-minute expiry. Resolving approval creates one grant and
one approval input atomically. A read-only session refuses resolution.

**Field caps.** The control plane checks these byte lengths on every session
operation and SubmitCall, and answers a violation with `rejected INVALID`
(SubmitCall: `CODE_INVALID`) without writing anything. An Attach that
violates them, or has `max_sessions` outside 1..64, closes the link. They
are not part of the decoder (section 5).

| Cap | Fields |
| --- | --- |
| 128 B | every id: session, call, input, approval, client message, worker and Claude session ids, `tool_use_id`, `agent_id`, `TranscriptEntry.uuid`, `JobKey` parts, background task ids and `kind`; every device name; `SessionConfig.permission_mode` |
| 64 hex digits | `match_key`; `FileRecord.sha256` (or empty) |
| 256 B | `tool`; `SessionConfig.model` and every provider model id; every Attach string; `Devices.Device` `os`, `arch` and `hostname` |
| 1 KiB | `subpath`, job and background task `description`, `display`, `reason`, `Rejected.message` |
| 4 KiB | `Cwd.cwd`, `FileRecord.path`, `Job.output_path`, `usage_json` |
| 256 KiB | ordinary input text |
| 257 KiB | wrapped `peer_message` input text |

**Worst-case replies.** With every cap reached, measured by
`TestWorstCaseSessionReplies`:

| Reply | Encoded bytes |
| --- | --- |
| Lease | 26,737,781 (≤ 25.5 MiB): files 16.8 MiB, jobs 5.8 MiB, cwds 1.1 MiB, config cwds 1.0 MiB, recovery calls 0.7 MiB, the rest under 0.2 MiB |
| SessionStateReply, all sections | 25,562,376 (≤ 24.5 MiB) |
| TranscriptKeys | 1,051,668 (≤ 1028 KiB) |

All fit M and the structure limits of section 5; `Lease.state` leaves calls
to `Lease.recovery` so that the Lease stays within 8192 message nodes. The
session-op request side is bounded by the 64 KiB rule, except appends and
event batches.

#### Library on the worker link

A worker uses `LibraryRequest` on its authenticated link for the session
named by `session_id` and `epoch`. The control plane checks the lease's
worker, boot and connection and uses the session's owner for all metadata
and quota. A stale fence returns `Fenced` with the current epoch. A deleting
session with a matching fence returns `Rejected DELETING`. Missing items
and paths, including those of other users, return `Rejected NOT_FOUND`.

`ListItems` and `ListFolder` page through the browser's item and directory
order. `GetItem` returns one item. `ReadChunk` reads a file or folder entry
at a byte offset and returns its total size and stored SHA-256 alongside
the bytes. At or past EOF it returns an empty chunk. A page may end early
to fit its frame. Each worker read opens and releases its own object
stream within the request. Daemon downloads retain a cursor for their
transfer.

`DownloadToDevice` and `UploadFromDevice` start transfers on the session's
device. `ScanDeviceUpload` and `PrepareDevice` are short operations that
answer after the same device serves the check. The worker sends
`PrepareDevice` once per lease before the first turn.
`CancelTransfer` names a transfer's worker request ID on this connection
and returns `Ok` even if it has already ended. Device errors are returned
as `device_failed`. Control-plane refusals use `Rejected`.

Every request and reply fits one frame. Worker `ReadChunk` carries up to
192 KiB per reply for inline text and images. One worker connection may
have four short operations, including device checks and cancellation, and
two transfer operations in flight. The classes have separate slots. A slot stays
occupied until its reply is written or the link closes. The handler works
off the reader and replies `LIMIT` when either class or the receive budget
is full. A bounded Library send reserve leaves room for ordinary session
and call traffic. On the downlink, the scheduler interleaves one Library
frame after eight ordinary business frames while both classes have
eligible work.

#### Agents on the worker link

`AgentRequest` uses a separate operation key and four in-flight slots
per connection. It uses the calling main session's lease fence and resolves
names within its project.

| Agent op | Successful AgentReply | Scope |
| --- | --- | --- |
| Create | created | Reserve the agent name within the project. |
| Send, Stop, Shutdown | ok | The caller's own agents. |
| Read | transcript | Any project agent, the caller itself, or another project main session whose CLI is not alive. Check visibility and liveness on every page. |
| Usage | usage | Live models by agent kind and the quota windows that would apply to a newly scheduled agent. |
| List | agents | The caller's own agents. |
| Team | team | The project's main sessions and their busy agents. The caller comes first. Archived peers are opt-in, and deleting sessions are excluded. At most 100 sessions within the 512 KiB envelope or the lower negotiated limit. |
| SendPeer | peer_sent | Another main session in the project. Enqueue a normal `peer_message` note and report the scheduling disposition. |

A CLI is alive while its session has the current unexpired lease and is
neither archived nor deleting. Create prepares the directory before
scheduling the first input. It answers with `preparing` after ten minutes
if preparation continues. Unwatch or the end of the lease stops waiting
for the answer, and admitted preparation resumes when the device is online.
Unwatch releases both operation slots as soon as the control plane reads it.
A failure that can no longer answer Create reaches the main session as an
`agent_stopped` note. Requests and replies can span multiple frames up to
the negotiated message limit and use the shared send budget.

| Cap | AgentRequest fields |
| --- | --- |
| 48 B | Session names in Create, Send, Stop, Shutdown, Read and SendPeer |
| 256 KiB | Create prompt and Send or SendPeer text, each nonempty |

Agent turns publish the same note when they end, except for turns stopped
by Shutdown or by Send with interrupt. With fast requested, ENDED adds
`<fast>FAST</fast>` if it closes the turn with OFF or COOLDOWN. It goes between
`<status>` and `<result>`. `FAST` is `off` or `cooldown`, followed by
` (REASON)` when the reason is nonempty. An idle main session starts a turn
for the note. During a turn it receives the note as a normal input. The
archive state at scheduling and input delivery controls whether the notes
are held. An archived main session takes them with the next input that
starts a turn. Unarchiving also makes held notes eligible to start a turn.
A main session keeps up to 256 pending agent notes and folds older entries
into a summary. Each lease identifies the session and the user for the prompt,
and an agent's lease also identifies its main session and workspace.

SendPeer rejects a deleting, archived or read-only target in that order and
allows at most 31 pending or taken peer notes per target. The note text
includes the sender's session name and current user display name. It may
start a turn below the peer turn limit, or join a running turn. An archived
target or one with a peer turn count of at least three holds pending peer
notes for the next batch with a user input. Taking a user input resets the
count. A batch without a user input increments it once when the session is
not running and at least one peer note is taken for the first time.

#### User-side API

The user-side Connect API authenticates a browser session cookie, with the
same Origin rule as ProjectService. A Bearer credential for the CLI comes
later. AuthService.UpdateSettings requires a browser session and updates the
supplied fields on that user. It accepts optional `developer_mode`,
`auto_archive_days` and `display_name` and returns the updated User. An empty request or a day
value outside 0, 7, 14, 30 and 90 returns INVALID_ARGUMENT. Zero disables
auto-archive. New and existing users default to 14 days.

CreateSession requires a project of the caller and a model in the user's
stored model reports. An omitted `location_index` uses the project's
`last_used_location`. The control plane fills `config.default_device`
and `config.cwds` from the location and requires both fields to be empty
in the request. It decides `config.local` and returns INVALID_ARGUMENT
on that field if the request sets it to true. The model determines the
session's kind. A supplied `config.agent` must match it.

Unpinned sessions use the shared [local mode](#local-mode) placement
rule. Claude Code accepts an explicit `pinned_worker_id` and selects local
mode when the worker is local to the default device. Codex rejects
a nonempty worker pin. An empty permission mode selects `auto` for Claude
Code and `full-access` for Codex. Main-session fast mode is available for
Codex.

Local mode and any explicit pin are fixed at creation. Responses with
config report `config.local`. `Session.pinned_worker_id` contains the
explicit worker ID for a pinned Claude Code session and is empty for
unpinned sessions of either kind.

Authorization: a session belongs to the Web user who owns its project.
Every call resolves the session (for ResolveApproval, the approval's
session) through a project of the caller, in the transaction of the
write it authorizes, and answers NOT_FOUND for anything else, including
the sessions of other users' projects. ListSessions with project_id
first requires that project of the caller (NOT_FOUND otherwise); without
it, the store lists the sessions of every project the caller owns. Store
errors map to fixed messages: NOT_FOUND, FAILED_PRECONDITION for a
read-only session, unmerged Ledger changes or an invalid recovery,
RESOURCE_EXHAUSTED for the session, input and stream caps,
ALREADY_EXISTS for a client_msg_id or client_request_id reused with
different data, UNAVAILABLE when the store is busy, CANCELED or
DEADLINE_EXCEEDED when the request ended, INTERNAL otherwise. Argument
errors are INVALID_ARGUMENT with a
google.rpc.BadRequest field violation naming the request field.

A new session requires a project location on a non-revoked device of the caller.
A missing location or unavailable device returns FAILED_PRECONDITION with
a `location_index` field violation.
An out-of-range location_index is INVALID_ARGUMENT. The server fills
default_device and one main-thread working directory. A default location
ensures its workspace in the session creation transaction. Until READY, the
cwd is the placeholder `~/circus/projects/<project_id>` and the scheduler
holds the session. READY supplies its absolute cwd at creation.
`Session.workspace` is populated in create, get, list and update responses
for a default-location session. `Project.Location.workspace` is populated
for a default location with a workspace row.
An explicit `pinned_worker_id` must name a worker of the caller. The location
becomes the project's
last_used_location in the same transaction, without moving the project's
updated_at.

CreateSession requires a client_request_id of 1 to 128 bytes, unique within
the project. A retry with the same key returns the current session without
checking the device or session cap again or changing last_used_location.
An explicit location_index must match the index resolved for the first
request. After the project's locations are reordered, an explicit retry
must send the original index. An omitted index reuses that result even
if last_used_location has changed. `config.model`, `config.effort`,
`config.permission_mode`, and `config.fast` must match their creation
values. A supplied `config.agent` must match the stored kind. The
request's `pinned_worker_id` must match as well. Omission and the empty
string are equivalent for the requested pin. An empty mode compares equal to
`auto` for Claude Code and to `full-access` for Codex. A matching retry
returns the current session with its original placement even if workers
or the model catalog have changed. Different settings return
ALREADY_EXISTS with a `client_request_id` field violation.
Concurrent requests with the same key create at most one session.
Deleting the session releases the key for a new create.

The control plane records these durable view events itself, in the
transaction of the change, with JSON payloads:

| RPC | Kind | Payload |
| --- | --- | --- |
| SendMessage, new input | `KIND_INPUT_ACCEPTED` | `{"input_id","client_msg_id","priority":"normal"\|"now","text"}`, encoded without HTML escaping; not a boundary, so a filled view drops it and event_seq is 0 |
| RequestApproval that creates an approval (worker link) | `KIND_APPROVAL_PENDING` (boundary) | `{"approval_id","kind":"tool"\|"question","tool","device","tool_use_id","display","reason"}`, plus `"input_json"` for a question (see APPROVAL_PENDING above); a deduplicated request records nothing |
| ResolveApproval of a pending approval | `KIND_APPROVAL_RESOLVED` (boundary) | `{"approval_id","state":"approved"\|"denied"\|"expired"}`; expired when it expired before the resolution (the call then answers FAILED_PRECONDITION). A QUESTION approval records `{"approval_id","kind":"question","state":"answered","answers":[{"question","selected","other"}],"input_id"}`, where `input_id` is the `KIND_ANSWER` input written in the same transaction (the worker pushes it with that uuid, so the answer's `USER` view event has `uuid` = `input_id`), or `{"approval_id","kind":"question","state":"dismissed"}`. Answering a question that is no longer pending and was not answered (dismissed, superseded, or expired on becoming read-only) answers FAILED_PRECONDITION and records nothing; repeating an answer or a dismissal, or dismissing an answered question, is an idempotent no-op |
| RequestApproval of a QUESTION that supersedes pending ones | `KIND_APPROVAL_RESOLVED` (boundary), one per superseded approval, before the new one's `APPROVAL_PENDING` | `{"approval_id","kind":"question","state":"superseded"}` |
| Workspace preparation changed state | `KIND_WORKSPACE` (boundary) | `{"state","waiting","device","path","repo_url","background","action","error","error_detail"}`. Changes limited to the waiting reason or background flag are ephemeral. Each event timestamp equals the workspace version reported by `WorkspaceStatus.updated_at_unix_ms`. |
| ReportKeepalive | `KIND_KEEPALIVE` | `{"outcome","ttl","input_tokens","cache_read_tokens","cache_creation_tokens","context_tokens","duration_ms","message"}`. Fork usage is omitted when the report has none. |
| AppendTranscript reaches the session storage limit | `KIND_SESSION_STATE` (boundary) | `{"state":"read_only","reason":"transcript_full"}`. The pending question it expires first gets an `APPROVAL_RESOLVED` event with `{"approval_id","kind":"question","state":"expired"}`. |

These kinds (with `TURN_INTERRUPTED`, `TURN_STOPPED` and
`TRANSCRIPT_GAP_ACCEPTED`, and the live-only `KIND_QUEUE`, `KIND_WORKER` and `KIND_CACHE`
announcements) are recorded by the control plane only: a worker event batch
with any of them, durable or ephemeral, is dropped as INVALID. A worker
publishes `KIND_USER` for the SDK's user messages. `KIND_BGTASK_OUTPUT` is
ephemeral only: a worker batch with a durable one is dropped as INVALID.

A repeated SendMessage returns the seq stored with its input. After
commit the server announces new durable events to watchers and hints the
scheduler: SendMessage with a new input INPUT, plus INTERRUPT for
INPUT_PRIORITY_NOW while a turn runs (NOW does not raise the interrupt
level); an approval APPROVAL; an Interrupt that raised the level
INTERRUPT; a read-only transition or deletion RELEASE; RecoverSession
INPUT; every successful StopBackgroundTask BGTASK_STOP. The approval input reads "The user approved this
<tool> call on device "<name>" once: <display>" followed by "Retry it
now." Local Codex approvals omit the device phrase. The grant lasts ten
minutes. SendMessage refuses empty or blank
text, and a message whose INPUT_ACCEPTED event payload would exceed the 256 KiB
payload cap (the stored form of an over-cap payload keeps no bytes at
all, `truncated` set): INVALID_ARGUMENT with a `text` field violation. The
check is on the payload as encoded above, so the largest accepted text is
256 KiB less the envelope for plain text, and less for text with quotes,
backslashes or control characters, which JSON escapes. client_msg_id may
not start with `approval:`, the prefix of approval inputs
(INVALID_ARGUMENT, `client_msg_id`). Resolving an approval that has expired,
at the call or before, answers FAILED_PRECONDITION: it had no effect (an
expiry the call itself detected is recorded). Resolving one already
approved or denied succeeds without effect, whatever `approve` says.

UpdateSession trims with the ECMAScript rule of project names and refuses
an empty title, more than 200 characters, more than 1024 bytes and the
characters forbidden in project names. ListSessions page tokens are
opaque and carry the keyset of the last session returned. ListApprovals
lists the pending approvals unexpired at the request time, with device
names.

Session.project_id is required in the store and references projects. The
session and its project have the same Web user as owner. That user's
devices and workers serve the session. The service authorizes through the
project.

SendMessage deduplicates by (session_id,
client_msg_id), retaining identical content, and returns input_id/event_seq.
A read-only session refuses SendMessage. A broken one accepts but does not
deliver until repaired. ListSessions is paged (default 100, maximum 1000),
optionally filtered by project_id, and ordered by last_activity_at descending,
then session_id descending, with an exclusive keyset cursor. The default
list includes unarchived sessions. Set `archived=true` to list archived
sessions and use each page token with the archive filter that issued it.
ListSessions leaves `config` unset. GetSession returns it. A Web user has
at most 10,000 sessions. Both reads return project_id, title,
last_activity_at_unix_ms and pending_approval_count. Those reads and
UpdateSession return `archived_at_unix_ms`, which is zero while unarchived,
and the session's `unread` and `read_seq`.
Last activity starts at creation and never moves backwards. Every stored
durable event other than KIND_WORKSPACE, KIND_LEDGER or KIND_KEEPALIVE
and every newly accepted user-kind input sets it to max(current, its timestamp). This includes control-plane
boundaries and retained events with dropped payloads; ephemeral or dropped
events, approval inputs and duplicate input submissions do not move it.
A ListSessions traversal is not a snapshot. Sessions remaining in the filter
with unchanged activity are returned exactly once, and an already-returned
session never repeats. A not-yet-returned session that becomes active and
moves above the cursor is skipped in this traversal and appears on refresh.
Deletions disappear; new sessions above the cursor also appear on refresh.
Store expiry reads take an explicit Unix-millisecond now
(GetSession's argument, SessionFilter.Now); pending approvals count only
when their state is pending and expires_at > now, even before an expiry
sweep runs, at most 32.

A new user-kind SubmitInput sets an empty title atomically from the first
nonempty text line: collapse whitespace, trim, and cut at 60 Unicode code
points, preferring the last whitespace in the second half of the cut,
including whitespace immediately after the first 60 characters. Whitespace
is normalized before removing the control, zero-width and bidirectional
characters forbidden in project names; whitespace exposed by removal is
collapsed again. The 60-character limit excludes the appended `…`, so a
hard-cut title can contain 61 Unicode code points including the ellipsis.
Empty text derives no title; approval inputs and
duplicate submissions do not set it. SubmitInput currently records no view
event of its own. UpdateSession sets a trimmed title of 1–200 characters
and at most 1024 bytes; the store's SetSessionTitle enforces nonempty and
the byte cap, with character validation left to the service. Explicit title
updates do not move activity and prevent subsequent automatic naming.

DeleteProject marks the project and its sessions deleting in one
transaction. It discards the project's Ledger data as part of removal and
makes the project name available immediately. New sessions in that
project return NOT_FOUND. The sweep removes the project after its sessions
and workspace removal requests finish.

DeleteProject accepts up to 32 device names in `remove_workspaces_on`.
It requests job stops for the project's sessions before asking compatible
devices to remove their READY workspace directories. Directory operations
continue if the client disconnects. The response returns a result per name
in request order, including duplicates. REMOVED includes an already absent
directory. KEPT covers offline or outdated devices, missing READY workspaces
and requests that did not answer within the shared 30-second removal budget.
FAILED carries the device's removal error.

DeleteUser cascades its empty projects but refuses with ErrHasSessions if
any owned project has sessions, deleting nothing; remove those sessions
through the chunked deletion flow first.

The development migration to project-backed sessions
deletes all old session data, their calls and device jobs and resets user
transcript totals, because old sessions cannot be assigned a project;
users, devices, workers and projects survive. The outcome checks accept
stopped alongside the historical completed, interrupted and error values.

WatchSession replays durable events strictly after after_seq, then
streams live events. The stream subscribes to the process's event bus
before its last replay read and sends an event only when its seq is above
the last one sent, so replay and live meet without a gap or duplicate;
evicted events are skipped. On a durable announcement the stream reads
the store only up to the announced seq before the items queued after it.
Ephemeral events are sent only live, in publication order relative to the
announcements; one queued before an announcement the stream has already
passed is skipped. This ordering is best effort: a durable event is
announced after its commit, and a stream that reads the store between the
two sends it before an ephemeral event published in that window. A stream that falls
behind loses ephemeral events (each stream queues at most 256 of them and
256 KiB of payload; a larger one never fits), never durable ones. A
stream whose replay is empty starts with a keepalive, and a keepalive
follows every 25 s without another message: an ephemeral event with kind
KIND_UNSPECIFIED, seq 0 and no payload, which clients ignore. At most 32
streams per Web user and 256 in all (RESOURCE_EXHAUSTED). The stream ends
NOT_FOUND when the session is deleted (also by DeleteProject), UNAVAILABLE
when the server shuts down or after about an hour (each stream draws its
lifetime within ±10 %; the client reconnects with after_seq), and UNAUTHENTICATED within 30 s of its browser session being
signed out, expiring or losing its user (the stream rechecks the cookie's
session; a recheck counts as use of the session, like any request). Writes
that make no progress for 30 s end the stream (a response is written in
chunks of at most 32 KiB, each under its own deadline, so a slow link
that keeps reading is never cut). Deletion and shutdown cut a write in
progress at once. When no write is in progress, the stream's final status
and the end of the response are written under the write timeout, so a
client that does not read can keep the stream for up to 30 s more. A
stream cut in the middle of a write leaves no status: the client sees a
transport error (Connect `unknown`, "unexpected EOF") instead of
NOT_FOUND or UNAVAILABLE. Clients treat it like UNAVAILABLE and reconnect
with after_seq; a deleted session then answers NOT_FOUND. SessionService responses are not
compressed by the server. Repeated replays read the store, which is a single
SQLite connection; their cost is bounded only by the stream caps. SessionEvent carries seq, ts_unix_ms, shared kind,
opaque payload_json, ephemeral and truncated. TURN_STARTED payload includes
origin. Ephemeral events have seq=0 and are not stored or replayed. Durable
view payloads over 256 KiB are truncated; after the 64 MiB view fills only
turn boundaries are stored and Session.view_truncated is set. Interrupt
raises the interrupt level as above. StopBackgroundTask asks the holder to
stop one running background task and returns NOT_FOUND if the task is
absent. RecoverSession accepts a broken session's transcript gap.

SetSessionsArchived accepts 1 to 1000 distinct session IDs. It checks
ownership through the projects and applies the whole batch atomically.
A missing, foreign, or deleting session makes the batch return NOT_FOUND.
Repeating the requested state preserves the timestamps. Archiving sets
`archived_at`, and unarchiving clears it and records `unarchived_at` for
internal use. The RPC leaves last activity and session state as they were.
Clients refetch session and list archive state. A cleared keepalive switch also emits a live `KIND_CACHE` snapshot.

SetSessionsRead uses the same batch size, distinct ID and ownership rules.
It works in every session state. Marking read clears `unread` and moves
`read_seq` to the latest durable seq, including for an already-read session.
Marking a read session unread sets `unread` and moves `read_seq` to the last
TURN_STARTED seq minus one, or to zero if there is no turn. Repeating a mark
unread preserves its position. Read changes emit no live event and leave
activity and archive state unchanged. Turn closure, new approvals or
questions, and transitions to BROKEN set `unread` in their own transactions
and preserve `read_seq`. Existing sessions start read up to their last
durable event.

The daily job applies auto-archive before cold storage, including on a
catch-up run. It sets `archived_at` on eligible sessions older than the
user's setting, measured from the later of last activity and last unarchive.
It skips already-archived, deleting, running, queued, and unread sessions,
along with sessions with pending approvals or open WatchSession streams.
Archiving emits a live `KIND_CACHE` snapshot when it clears the switch.

After 30 days cold storage replaces tool output in transcripts and durable
view events. For Codex this covers raw outputs in `codex-rollout`, including
copies in completed items and compaction checkpoints, and outputs in
`CODEX_ITEM` view events. Cleared rollout records retain their schema and
identifiers so the worker can reload them.

SendMessage unarchives when it inserts a new input. ResolveApproval
unarchives when it approves or denies a pending tool approval or answers
or dismisses a pending question. Both do so in the same transaction as
the user action. Repeats, refusals, and background activity preserve the
archive state. Archived sessions remain eligible for real turns.

DeleteSession requires `discard_ledger_changes` when there is an open
Ledger or memory changeset with changes. A due Ledger collection also
requires the flag, as does a READY Ledger snapshot while a turn runs or
a live lease is held. In those cases, omitting the flag returns
FAILED_PRECONDITION with LEDGER_CHANGES. A due memory collection alone
allows deletion.
On success it marks the session deleting. ListSessions omits it, session
RPCs return NOT_FOUND, and an open watch ends. A session filter in
ListChangesets requires a visible session in the named project.

The lease sweep requests job stops on online devices and removes the
session's rows when its lease ends and no non-terminal calls remain.
It records a tombstone for 30 days after physical removal (a device's job
times stop while it is suspended, so a long sleep must still be covered).
SubmitCall, including calls without an epoch, refuses deleting and
tombstoned sessions. Job reports for those sessions are dropped and
running reports trigger StopSessionJobs on the reporting daemon. Ad hoc
session IDs keep their usual job handling. Deleting a device marks its
running jobs lost. Session removal also queues the session's Git refs and
device snapshots for cleanup.

#### Library

`LibraryService` in [library.proto](../proto/circus/v1/library.proto) serves
Library item metadata, one directory level of a folder snapshot, folder
upload reservations and commits, and the per-user storage totals and
session sizes. Signed-in browsers use the same session cookie and Origin
rules for Connect calls, streaming transfers and previews.

Uploads use `PUT /v1/library/files?name=…` and
`PUT /v1/library/uploads/<id>/files?path=…`. Both require Content-Length.
The latter accepts exactly the declared size for that path. The download
routes are `GET /v1/library/items/<id>`, `…/files?path=…` and `…/zip`.
All download responses specify an attachment filename, octet-stream and
nosniff. ZIP entries use their relative paths and the Store method.

The browser can preview a file with `GET /v1/library/items/<id>/preview`.
For a file in a folder, add `?path=<relative path>`. PNG, JPEG, GIF and WebP
are identified by their signatures and returned whole, up to 20 MiB. A
UTF-8 SVG with an `svg` root visible in the initial prefix is returned
as `image/svg+xml` up to 5 MiB.
Oversized images receive 413. The first 1 MiB identifies text without
reading the remainder. A prefix that is valid UTF-8 without NUL bytes
is returned as `text/plain; charset=utf-8`. An incomplete rune at the
cut is removed. Longer files carry `Circus-Truncated: true`. Unsupported
content receives 415.
Preview responses are inline and use `Cache-Control: private`,
`X-Content-Type-Options: nosniff`, and
`Content-Security-Policy: sandbox; default-src 'none'`. The SVG policy adds
`style-src 'unsafe-inline'`. The browser renders text itself and displays
images from blob URLs in an `<img>`.

A folder upload expires after one idle hour, with a hard limit of 24
hours from creation. An in-flight file PUT prevents idle expiry and
renews the idle deadline when it starts and finishes. A commit attempt on
an active upload also renews it. The initial idle deadline appears in
`expires_at_unix_ms`. Downloads are
limited to eight per user and 64 in all. Upload reads and download writes
that stall for 60 seconds end the transfer.

Library resource refusals include `google.rpc.ErrorInfo` with domain
`circus` and reason `STORAGE_FULL`, `TOO_MANY_UPLOADS`, `TOO_MANY_ITEMS`,
`DISK_FULL`, or `LEDGER_BUSY` for retryable server contention. The HTTP
transfers use `Circus-Error-Reason` with 413 (`STORAGE_FULL` or
`FILE_TOO_LARGE`), 429 (`TOO_MANY_UPLOADS` or `TOO_MANY_DOWNLOADS`),
409 (`TOO_MANY_ITEMS`) or 507 (`DISK_FULL`).

## 8. Minimal implementation subset

The worker-link server sends **`max_in_flight_messages = 1`** in Welcome
(`workerlink.New`; the daemon link keeps 2). A worker that relies on this
subset MUST treat a Welcome with `max_in_flight_messages` other than 1 as
incompatible (terminal), exactly like a message-limit mismatch. (The Go
worker client accepts any valid value.)

**Why this is conforming.** Welcome's limits bind both directions (section
2), and the Go link applies them to its sender (`canStart`: at most
`min(2, max_in_flight_messages)` partial messages) and to its receiver
(`reassembler.add`: a second partial is a protocol error). With the value 1:
- the server never starts a fragmented message before the previous one's
  `last` fragment is written, and WebSocket keeps frames in order, so the
  worker never sees two partial messages at once; one reassembly buffer
  suffices;
- the worker must not start a second fragmented message before finishing
  the first, which a single FIFO queue guarantees; sending fewer messages in
  flight than allowed is always conforming, because the limits are maxima.

**What a conforming minimal worker needs:**
1. **Transport and handshake** (sections 1-2): TLS/loopback rule, Bearer
   header, no subprotocol, binary frames only, Hello with
   `protocol_version = 1` and a fresh UUIDv7 process boot_id (kept across reconnects),
   the Welcome checks plus the in-flight check above.
2. **Receive:** for each frame, decode the envelope and check the frame
   limits; if it is a `fragment`, feed the **single reassembly buffer**
   (all checks of section 3.3 with an in-flight count of 1: a first fragment
   while a message is partial closes the link); otherwise deliver it at
   once, even while a message is partial. Ignore heartbeats after recording
   activity. Run a per-message idle timer on the partial message (use
   `heartbeat_timeout_ms` as the fragment timeout).
3. **Send:** one FIFO queue of serialized envelopes. Envelopes ≤ F go out
   as one frame. An envelope > F (and ≤ M, ≤ `max_in_flight_bytes`) is
   fragmented with the next `message_id`; only the head of the queue may be
   in fragments, so at most one fragmented message is in flight. Between
   two fragments the worker MAY write heartbeats, and MAY write a small
   business message from further back in the queue only if no earlier
   unsent message has the same ordering key and neither it nor an earlier
   unsent message is a barrier (section 3.2; worker uplink keys are
   `call/<call_id>` and `session/<session_id>`, and the barriers are `Unwatch`, `Attach` and `ResumeLeases`). Never letting
   business messages overtake each other is the simplest correct choice.
4. **Heartbeats** (section 4): send every `heartbeat_interval_ms`; close
   when no frame arrives for `heartbeat_timeout_ms`.
5. **Limits:** do not send anything section 5 would reject (payload sizes,
   repeated-field caps, node/field/depth limits, valid UTF-8); enforce at
   least the frame size, M and the fragment rules on receive.
6. **Close:** orderly close with WebSocket status 1000 after flushing; any
   error closes the connection; treat 1000 with no partial message as
   graceful.
7. **GoAway:** the worker link has none today. If a revision adds it,
   handle it as in section 3.4: stop new sends, flush, close with 1000,
   reconnect after the given delay.
8. **Operations** (section 7): a per-connection request-id counter from 1;
   a table of open operations, at most 64, routing each CallUpdate, SessionReply, LibraryReply and WorkerEvent by
   request_id and dropping unknown ids; an operation ends at its last
   reply (terminal update for Submit, one reply for Query/Cancel/SessionRequest/
   ResumeLeases/ListDevices; Attach remains open for WorkerEvent), or
   when the worker sends Unwatch for it, which frees its slot at once. Attach
   uses one of the same 64 slots and is allowed at most once per connection.
   Keep at most 48 call operations (Submit, Query, Cancel) open and queue
   further ones locally, so session operations always find a slot.
9. **Sessions:** apply the lease/epoch, transcript, input, turn, recovery and
   approval rules of section 7. A hint triggers state fetches; it is not a
   counted notification. Close the SDK/CLI on fencing and release; reconnect
   by sending Attach, then ResumeLeases, then the resent session operations
   and calls behind them (both are barriers), only on the newest connection;
   acquire with `fresh` whenever no local state exists.

**What it can skip:** multiple reassembly buffers; the rotating large-message
scheduler (round structure, up to two concurrent fragmented messages);
barrier handling beyond FIFO order (one queue keeps `Unwatch` in place);
the per-key multi-queue scheduler; control priority beyond inserting heartbeats between frames; and
all Go memory accounting (decoded cost, shared budgets, link reserve,
consumer-stall pauses). Its own memory bound is one partial message
(≤ M) plus its receive queue.

## 9. Conformance checklist

- [ ] Uses `wss` (TLS ≥ 1.2, CA file if configured); plaintext only to a loopback name *and* a loopback dialed address; follows no redirects.
- [ ] Sends `Authorization: Bearer <43-char token>`, no subprotocol, no compression, no foreign `Origin`.
- [ ] Treats 401/403 as terminal, 503 as retry-later.
- [ ] Sends exactly one Hello (`protocol_version = 1`; daemon and worker process: `boot_id` a fresh UUIDv7 per process, retained across reconnects; a call-only client sends none) and nothing else before Welcome; completes the handshake within 10 s.
- [ ] Treats Reject as terminal; checks `negotiated_version == 1`, `principal_id`, `max_message_bytes` against its cap, a valid limit set, and (if relying on section 8) `max_in_flight_messages == 1`. Daemon: requires `server_time_unix_ms > 0` and uses it as the dispatch-age anchor.
- [ ] Sends only binary frames, each one envelope with exactly one known payload.
- [ ] Sends envelopes > F as fragments: chunks ≤ F, `message_id` nonzero and strictly increasing, `index` from 0 without gaps, `total_size` only on index 0, `last` exactly on the final chunk, no nested fragments.
- [ ] Respects `max_in_flight_messages` and `max_in_flight_bytes` when sending; enforces them when receiving.
- [ ] Keeps per-key FIFO (same call id or same session id) and barrier order; assumes no order between different keys.
- [ ] Accepts small messages and heartbeats between fragments; delivers messages in completion order.
- [ ] Closes on any malformed, out-of-order, oversize or timed-out fragment, and on a close with a partial message.
- [ ] Sends heartbeats every `heartbeat_interval_ms` regardless of traffic; closes after `heartbeat_timeout_ms` with no received frame.
- [ ] Never sends an envelope that violates section 5 (sizes, repeated caps, nodes, fields, depth, groups, UTF-8).
- [ ] Shuts down by flushing and closing with 1000; treats other closes as errors.
- [ ] Worker link: sends a nonzero `request_id` on operations and never reuses one on a connection (a counter from 1). One-way provider reports and Codex account updates carry 0. Routes CallUpdate/SessionReply/LibraryReply/WorkerEvent by `request_id`, handles unsolicited CodexAccountCommand separately and drops unknown operation ids; keeps at most 64 operations open including Attach and all session operations; ends an operation at its last reply (Submit: terminal update; Query, Cancel, SessionRequest, ResumeLeases, ListDevices and LibraryRequest: their one reply; Attach: stream until Unwatch/disconnect) or by sending `Unwatch`, which frees the slot at once and gets no reply; keeps `Unwatch` before any later operation; treats `unknown` and `NOT_FOUND` as nonterminal call states; recovers by reconnecting and querying.
- [ ] Worker sessions: Attach at most once per connection; advertise capacity 1..64; treat WorkerEvent hints (all but UpdateMachine) as repeatable/coalescible and fetch authoritative state, and act on each UpdateMachine it receives, since it is sent once; answer an Offer or Nudge for a session it does not hold with AcquireLease; interrupt only a turn whose `turn_no` ≤ `interrupt_turn_no`; interrupt and release with RELEASED on Nudge RELEASE or a READ_ONLY or DELETING refusal. On STORAGE_FULL from TakeInputs stop taking inputs and release with RELEASED after the active turn ends.
- [ ] Keeps at most 48 call operations (Submit, Query, Cancel) open per connection, so session operations always find a slot.
- [ ] Uses epoch 0 only for AcquireLease, sets `fresh` whenever it holds no local state, and retries a lost AcquireLease reply with AcquireLease; after a reconnect sends Attach, then ResumeLeases, then resent operations; fences every other session read/write and SubmitCall; sends session operations only on its newest connection; carries opaque tool_use_id; treats SESSION_FENCED, SESSION_READ_ONLY and SESSION_DELETING as terminal and unrecorded.
- [ ] Reuses an unacknowledged append or event `batch_seq` with identical content until it is acknowledged (an event batch answered INVALID is consumed; an append answered INVALID or LIMIT is reported to the SDK as failed), splitting oversized SDK appends into consecutive batches; preserves ReportTurn local_seq/phase across retries; reuses taken input ids as SDK uuids; marks persisted items only after the SDK result, splitting them across PatchSessionState.persisted when needed; records owed call notices.
- [ ] Flushes every queued PublishEvents batch for a turn and waits for acknowledgment (or INVALID consumption) before sending its ENDED or a successor's STARTED, so control-plane turn boundaries follow the turn's worker events in seq order.
- [ ] Reports mirror_error as ENDED with `transcript_incomplete`, repairs, then sends TranscriptRepaired.
- [ ] Reconnects with the same boot and ResumeLeases within TTL; closes SDK and confirms CLI exit on lease loss/release; Unwatches calls without Cancel and never cancels calls of a query closed for fencing, stop or release; injects Recovery before the next input without automatically resuming.
- [ ] Respects section 5 caps, the section 7 field caps, 8 MiB transcript batches/pages (single-entry exception), the 64 KiB limit for every other session op, 128-event batches, input limits and one-use grants.
