# Link transport

English | [中文](transport.zh.md)

## Transport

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

## Handshake

```
client                                   server
  | -- HTTP GET + Bearer, upgrade -------> |   401/403/503 here, no upgrade
  | -- Uplink{hello} --------------------> |   first and only frame before Welcome
  | <------------- Downlink{welcome} ----- |   or Downlink{reject}, then close
  |  ... link (framing to ordering) ...    |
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
and does not block the match). See [Local mode](sessions.md#local-mode). ListDevices and ListWorkers
carry `os_user` and `machine_duplicate`.

The control plane considers the first 32 feature names and drops entries
outside 1–64 bytes of `[a-z0-9_.]`. Unknown names have no effect. The
daemon advertises `device_query.list_directory` when it accepts directory
queries, `device_query.git_remote` when it accepts git remote queries,
`device_query.list_session_files` and `device_query.preview_session_file`
for session directory listings and file previews respectively,
`device_query.search_session_files` and `device_query.search_session_file_contents`
for file name and content searches,
`device_query.session_git` for Git status and single-file diffs,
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
sent: authentication failures are HTTP statuses ([Transport](#transport)).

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

## Framing

### Envelopes

Each envelope has a single `oneof payload`.

| Envelope | Payload fields (number) |
| --- | --- |
| `DaemonUplink` | hello 1, heartbeat 2, fragment 3, call_ack 10, result 11, call_status 12, job_event 13, job_snapshot 14, device_query_result 15, update_failed 16, attachment_transfer_request 17, attachment_transfer_result 18, raw_file_result 19, scan_native_memory_result 20, codex_tunnel_open_result 21, codex_tunnel_data 22, codex_tunnel_ack 23, codex_tunnel_close 24, terminal_report 25, terminal_result 26, terminal_state 27, terminal_frame 28, terminal_exit 29, call_output 30 |
| `DaemonDownlink` | welcome 1, reject 2, heartbeat 3, fragment 4, go_away 5, dispatch_call 10, cancel_call 11, call_query 12, list_jobs 13, stop_session_jobs 14, device_query 15, update_machine 16, attachment_transfer 17, cancel_attachment_transfer 18, attachment_transfer_reply 19, raw_file 20, scan_native_memory 21, open_codex_tunnel 22, codex_tunnel_data 23, codex_tunnel_ack 24, codex_tunnel_close 25, codex_tunnel_suspended 26, codex_tunnel_credit 27, terminal_open 28, terminal_stop 29, terminal_input 30, terminal_resize 31, terminal_watch 32, terminal_unwatch 33, terminal_consumed 34, terminal_forget_exit 35, call_output_wanted 36, terminal_check 37, cancel_device_query 38 |
| `WorkerUplink` | hello 1, heartbeat 2, fragment 3, submit_call 10, cancel_call 11, call_query 12, unwatch 13, attach 14, session 15, resume_leases 16, list_devices 17, report_agents 18, update_failed 19, provider_report 21, attachment 22, agent 23, issue 24, codex_provider_report 25, get_launch_env 26, codex_account_update 27, codex_tunnel_open 28, codex_tunnel_data 29, codex_tunnel_ack 30, codex_tunnel_close 31, models_report 32 |
| `WorkerDownlink` | welcome 1, reject 2, heartbeat 3, fragment 4, call_update 10, session_reply 12, worker_event 13, attachment_reply 14, agent_reply 15, issue_reply 16, codex_account_command 17, codex_tunnel_open_result 18, codex_tunnel_data 19, codex_tunnel_ack 21, codex_tunnel_close 22, codex_tunnel_suspended 23, codex_tunnel_credit 24 (11 and `job_event` reserved) |

`raw_file`/`raw_file_result` and `scan_native_memory`/`scan_native_memory_result`
are the daemon link's [direct file orders](daemon-link.md#direct-file-orders-on-daemon-links):
one order, one result, matched by request ID. `issue`/`issue_reply` is one
[issue operation](worker-link.md#issues-on-the-worker-link) for a session the
worker holds.

Both worker envelopes also have `uint64 request_id = 20` beside the oneof
([Worker link operations](worker-link.md#worker-link-operations)). It is 0 (absent) on hello, welcome, reject, heartbeat and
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

### Classes and ordering keys

The sender classifies every message (`classify`). Class and key are local
scheduling metadata; nothing about them is on the wire.

| Payload | Class | Ordering key |
| --- | --- | --- |
| heartbeat, go_away, call_ack | Control | none |
| list_jobs, stop_session_jobs, unwatch, attach, resume_leases | Barrier | none |
| dispatch_call, submit_call, cancel_call, call_query, call_update, call_output, call_output_wanted | Data | `call/<call_id>` |
| device_query, device_query_result, cancel_device_query | Data | `device_query/<request_id>` for valid IDs |
| job_event (daemon uplink) | Data | one key for the whole boot |
| session (worker uplink) | Data | `session/<session_id>` |
| agent (worker uplink) | Data | `agent/<session_id>` |
| issue (worker uplink) | Data | `issue/<session_id>` |
| attachment (worker uplink) | Data | `attachment/<session_id>` |
| attachment_transfer, cancel_attachment_transfer, attachment_transfer_request, attachment_transfer_result | Data | `attachment/<transfer_id>` |
| attachment_transfer_reply | Data | `attachment/<transfer_id>` resolved from its request |
| models_report, codex_provider_report, codex_account_update, codex_account_command | Data | `provider/<provider_id>` for valid IDs |
| terminal_frame | Tunnel | `terminal/<terminal_id>` |
| Other terminal_* messages | Data | `terminal/control` |
| open_codex_tunnel, codex_tunnel_* | Tunnel | `codex_tunnel/<tunnel_id>` |
| list_devices, report_agents, get_launch_env, session_reply, attachment_reply, agent_reply, issue_reply, raw_file, raw_file_result, scan_native_memory, scan_native_memory_result, worker_event, update_machine, update_failed, provider_report | Data | none |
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

Terminal output shares the tunnel rotation and its per-link limits of
144 queued frames and 32 MiB of data reservations. The separate slots for
Codex tunnel close and open-result frames are excluded. Each frame
costs its encoded size plus 128 bytes on send. The receiver charges its
ordinary decode and receive budgets. Terminal commands and state use a
separate ordinary key. A terminal exit waits behind that terminal’s
already queued output.

Rules the sender enforces (`blocked`):
- Messages with the same nonempty key are written in enqueue order, and a
  later one is not started until the earlier one is completely written.
- A Barrier waits for earlier ordinary Data/Barrier messages to finish.
  Later Data/Barrier messages wait for the barrier. A queued attachment frame
  can yield its place to a barrier for ordinary business traffic.
- Control messages are never held back by keys or barriers.
- Messages without a key have no order relative to anything else.

### Fragmentation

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
- A reassembled envelope that is a `fragment`, or that fails [Decode limits](#decode-limits).
- Reassembly idle timeout: a partial message that receives no fragment for
  the receiver's fragment timeout. This is a local setting, not negotiated
  (`Options.FragmentTimeout`, default = heartbeat timeout, 15 s). The timer
  restarts with each fragment of that message, so other traffic does not
  keep a stalled message alive.
- End of stream (even a clean close) while any message is partial.

A message smaller than F that arrives fragmented is accepted. Frames of
different messages, unfragmented messages and heartbeats may arrive between
the fragments of a message.

### GoAway and orderly close

**GoAway** exists only in `DaemonDownlink`. The daemon-link server sends it
with `REASON_SUPERSEDED` (a newer connection of the same device registered)
or `REASON_SHUTTING_DOWN`, always with `reconnect_after_ms = 0` today
(`gateway.requestClose`). It is a Control message, so it can arrive before
business messages queued earlier. The server then stops accepting new
sends, flushes what is already queued (including the rest of any partial
fragmented message), and closes the WebSocket with 1000, all bounded by the
heartbeat timeout; past that it aborts. The Go daemon, on GoAway, stops
processing received messages, flushes its own queue, closes with 1000 and
reconnects after the delay from [Handshake](#handshake). The worker link has no GoAway:
worker-link shutdown and revocation abort the connection.

**Orderly close** (`Link.Shutdown`): stop accepting sends, stop sending
heartbeats, write every queued frame, then a WebSocket close with status
1000. The receiver treats a 1000 close (or EOF) that arrives after a
complete frame with no partial message as graceful and still delivers
everything already received. Any other close status, a TCP reset, or a
close with a partial message is an error. On every error the Go side aborts
the TCP connection without a close frame, so the peer sees an abnormal
closure (1006).

## Liveness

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
violation ([Framing](#framing) and [Decode limits](#decode-limits)), consumer stall, the sender's own queue
overflowing (`ErrQueueFull`; Go defaults 256 messages or 2 × M bytes,
local), credential revalidation failure, GoAway/shutdown, or
application-level failures listed in [Worker link operations](worker-link.md#worker-link-operations). A full ordinary send queue
returns `ErrBusy` for a `session_reply`. The worker link retries the reply
within `sendBusyLimit` (10 s) and closes the link if the deadline expires.

On the daemon link, a full queue returns `ErrBusy` for `call_output_wanted`.
The control plane retries the latest subscription state on its next sweep.
The daemon also gets `ErrBusy` for `call_output` if the sender is busy, the
snapshot would require fragmentation, or the queue would exceed half its
message or byte capacity. It skips that snapshot and samples again on the
next poll. Neither refusal closes the link.

## Decode limits

A receiver checks the protobuf wire structure before decoding (`scan`,
`scanMessage`). Every violation is a protocol error that **closes the link**;
no frame is dropped silently. The Go sender runs the same scan on its own
message before queueing it and refuses it locally (`ErrTooLarge`) without
closing; other senders MUST NOT send what the scan would reject.

**Size limits by payload** (`payloadLimit`; measured on the whole envelope):

| Payload | Max envelope bytes |
| --- | --- |
| dispatch_call, submit_call, result, call_status, call_ack, call_update, session, session_reply, agent, agent_reply, issue, issue_reply, raw_file, raw_file_result, scan_native_memory, scan_native_memory_result | M |
| attachment, attachment_reply, attachment_transfer, cancel_attachment_transfer, attachment_transfer_request, attachment_transfer_reply, attachment_transfer_result | min(F, 256 KiB), always unfragmented |
| job_snapshot | 8 MiB (`MaxSnapshotBytes`) |
| device_query_result | 4 MiB (`MaxDirectoryResultBytes`) |
| fragment | F + 128 (`FrameOverhead`) |
| terminal_frame | min(F, 32 KiB + 256) |
| terminal_input | 64 KiB + 128 |
| terminal_report | 8 MiB |
| codex_tunnel_data | min(F, 192 KiB + 128) (`CodexTunnelDataEnvelope`) |
| open_codex_tunnel and the other codex_tunnel_* payloads | min(F, 8 KiB) (`CodexTunnelControlBytes`) |
| every payload not listed above | 64 KiB (`MaxMetadataBytes`) |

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
  ([Worker link operations](worker-link.md#worker-link-operations)).
- AppendTranscript batches contain ≤ 8 MiB of encoded `entries` fields
  (`MaxTranscriptBatchBytes`), or exactly one larger entry fitting M together
  with its envelope.
- The TypeScript worker applies a local send budget of `min(M, 32 MiB)` to
  a single uplink request, including 16 bytes reserved for a possible
  Unwatch. Requests exceeding this budget, including oversized individual
  records, fail locally.
- Unfragmented frames ≤ F; reassembled envelopes ≤ M ([Fragmentation](#fragmentation)).

**Structure limits** (per envelope, counted over the whole tree):

| Limit | Value |
| --- | --- |
| Message nesting depth, envelope included | 32 (`scanMessage`, `RecursionLimit`) |
| Message nodes (envelope counts as one) | 8192 (`MaxDecodeNodes`) |
| Field occurrences: every tag at every level, unknown fields included; every packed element counts separately | 65536 (`MaxDecodeFields`) |
| `TerminalReport.live` | 4094 |
| `TerminalReport.exited` | 8190 |
| `CheckTerminalBusyRequest.terminal_ids` | 8 |
| `TerminalResult.busy_terminal_ids` | 8 |
| `JobSnapshot.jobs` elements | 4096 (`MaxSnapshotJobs`) |
| `ListDirectoryResult.entries` elements | 1000 (`MaxDirectoryEntries`) |
| `ListSessionFilesResponse.entries` elements | 5000 (`MaxSessionFileEntries`) |
| `SessionGitStatus.conflicts`, `SessionGitStatus.staged`, `SessionGitStatus.unstaged` | 5000 each, 5000 combined across the full result |
| `GetSessionGitDiffResponse.hunks` | 8186 per message |
| `SearchSessionFilesResponse.paths` | 200 |
| `SearchSessionFileContentsResponse.files` | 200 |
| `SessionFileContentMatches.lines` | 2000 |
| `SessionFileLineMatch.ranges` | 8187 |
| `SessionFileEntry.link_target` | 4096 bytes per entry (`MaxSessionLinkTargetBytes`), 2 MiB per listing in sorted order (`MaxSessionListingLinkBytes`). Omit text that exceeds the remaining budget. |
| `ScanNativeMemoryResult.Scan.files`, `ScanNativeMemoryResult.Scan.skipped` | 200 each, with 200 combined at the application layer |
| `AttachmentTransferRequest.DeclareFiles.files` | 1000 |
| `IssueRequest.Create.depends_on`, `IssueRequest.Update.add_depends_on`, `IssueRequest.Update.remove_depends_on`, `IssueRequest.Comments.comment_ids`, `IssueRequest.Search.queries` | 65534 each, subject to the envelope field budget. The issue handler enforces the smaller operation limits and returns a rejection. |
| `Issue.depends_on`, `IssueReply.ReadResult.dependencies`, `IssueReply.BriefResult.Entry.open_dependencies` | 64 each, per issue |
| `IssueReply.ReadResult.children` | 1000 |
| `IssueReply.ReadResult.participants` | 8189, subject to the envelope node budget |
| `IssueReply.ReadResult.comments`, `IssueReply.UpdatesResult.Entry.comments` | 8188 each, per issue, subject to the envelope node budget |
| `IssueReply.CommentsResult.comments`, `IssueReply.SearchResult.hits` | 50 each |
| `IssueReply.SearchResult.Hit.matched` | 8 per hit |
| `IssueReply.UpdatesResult.issues`, `IssueReply.BriefResult.issues` | 8189 each, subject to the envelope node budget |
| `IssueReply.BriefResult.Entry.participants` | 8188 per entry, subject to the envelope node budget |
| `AgentReply.Agents.agents` | 1000 |
| `AgentReply.Team.sessions` | 100 |
| `AgentReply.Team.Entry.busy_agents` | 8 per session |
| `AgentReply.Team.BusyAgent.issue_numbers` | 16 per agent |
| `IssueReply.BriefResult.unowned_issues` | 50 |
| `AgentRequest.Usage.agents` | 65534 packed enums, subject to the envelope field budget; the handler rejects duplicates or unsupported kinds |
| `AgentReply.Usage.entries` | 128 |
| `AgentReply.Usage.Entry.windows`, `AgentReply.Usage.Entry.efforts`, `AgentReply.Usage.Entry.speeds` | 16 windows, 8 efforts and 2 speeds per model |
| `SessionReply.Inputs.Input.attachments` | 320 |
| `LibraryItem.versions` | 8000 |
| `AttachmentReply.Items.items`, `AttachmentReply.Entries.entries`, `ListFolderEntriesResponse.entries` | 100, 200 and 200 respectively |
| `ToolOutput.content` elements | 128 |
| `ProjectContextResult.files` | 8185 (8192 nodes minus the seven nodes in a replay acknowledgment with environment and output). Reserve one more node each for `git` and `memory_index` when present. |
| `BashRequest.working_dirs` elements | 256 |
| `CallUpdate.DeviceOffline.online_devices` elements | 256 |
| `WorkerEvent.Nudge.reasons` | 6, unpacked enums |
| `GetSessionState.sections` | 7, unpacked enums |
| `Attach.agents`, `ReportAgents.agents`, `WorkerEvent.AgentsWanted.agents` | 16 each |
| `PatchSessionState.cwds`, `SessionState.cwds` | 256 each |
| `PatchSessionState.files`, `SessionState.files` | 4096 each |
| `AppendTranscript.entries`, `SessionReply.TranscriptPage.entries` | 8189 each (8192 nodes minus the three containing messages); primarily byte-bounded |
| `ReportTurn.approval_input_ids`, `ReportTurn.deferred_input_ids`, `ReportTurn.Persisted.input_ids`, `SessionReply.Inputs.inputs` | 32 each |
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
| `OfferedModel.supported_efforts`, `OfferedModel.supported_speeds` | 8 efforts and 2 speeds per model |
| `PrepareLedgerRequest.files`, `CollectLedgerRequest.known`, `CollectLedgerResult.changes`, `CollectLedgerResult.reverted`, `RebaseLedgerRequest.edits`, `RebaseLedgerRequest.known` | 4096 each (`MaxLedgerSnapshotFiles`) |
| `CollectLedgerResult.problems` | 1024 |

`SessionConfig.cwd` is the frozen session start
directory. Later worker working-directory records do not change that path
or the base used to resolve a relative `AgentRequest.Create.cwd`.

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
liveness reserve. Attachment requests try the shared pool without waiting and
receive LIMIT when it has no space. This accounting is local to Go. Other
implementations can bound their memory differently.

## Ordering as observed by the peer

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
  wait for them. Earlier attachment frames can yield to a daemon-link barrier.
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
