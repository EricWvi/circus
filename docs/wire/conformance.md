# Conformance

English | [中文](conformance.zh.md)

## Minimal implementation subset

The worker-link server sends **`max_in_flight_messages = 1`** in Welcome
(`workerlink.New`; the daemon link keeps 2). A worker that relies on this
subset MUST treat a Welcome with `max_in_flight_messages` other than 1 as
incompatible (terminal), exactly like a message-limit mismatch. (The Go
worker client accepts any valid value.)

**Why this is conforming.** Welcome's limits bind both directions
([Handshake](transport.md#handshake)), and the Go link applies them to its sender (`canStart`: at most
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
1. **Transport and handshake** ([Transport](transport.md#transport) and [Handshake](transport.md#handshake)): TLS/loopback rule, Bearer
   header, no subprotocol, binary frames only, Hello with
   `protocol_version = 1` and a fresh UUIDv7 process boot_id (kept across reconnects),
   the Welcome checks plus the in-flight check above.
2. **Receive:** for each frame, decode the envelope and check the frame
   limits; if it is a `fragment`, feed the **single reassembly buffer**
   (all checks of [Fragmentation](transport.md#fragmentation) with an in-flight count of 1: a first fragment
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
   unsent message is a barrier ([Classes and ordering keys](transport.md#classes-and-ordering-keys); worker uplink keys are
   `call/<call_id>` and `session/<session_id>`, and the barriers are `Unwatch`, `Attach` and `ResumeLeases`). Never letting
   business messages overtake each other is the simplest correct choice.
4. **Heartbeats** ([Liveness](transport.md#liveness)): send every `heartbeat_interval_ms`; close
   when no frame arrives for `heartbeat_timeout_ms`.
5. **Limits:** do not send anything [Decode limits](transport.md#decode-limits) would reject (payload sizes,
   repeated-field caps, node/field/depth limits, valid UTF-8); enforce at
   least the frame size, M and the fragment rules on receive.
6. **Close:** orderly close with WebSocket status 1000 after flushing; any
   error closes the connection; treat 1000 with no partial message as
   graceful.
7. **GoAway:** the worker link has none today. If a revision adds it,
   handle it as in [GoAway and orderly close](transport.md#goaway-and-orderly-close): stop new sends, flush, close with 1000,
   reconnect after the given delay.
8. **Operations** ([Worker link operations](worker-link.md#worker-link-operations)): a per-connection request-id counter from 1;
   a table of open operations, at most 64, routing each CallUpdate, SessionReply, AttachmentReply and WorkerEvent by
   request_id and dropping unknown ids; an operation ends at its last
   reply (terminal update for Submit, one reply for Query/Cancel/SessionRequest/
   ResumeLeases/ListDevices; Attach remains open for WorkerEvent), or
   when the worker sends Unwatch for it, which frees its slot at once. Attach
   uses one of the same 64 slots and is allowed at most once per connection.
   Keep at most 48 call operations (Submit, Query, Cancel) open and queue
   further ones locally, so session operations always find a slot.
9. **Sessions:** apply the lease/epoch, transcript, input, turn, recovery and
   approval rules of [Session processing contract](sessions.md#session-processing-contract). A hint triggers state fetches; it is not a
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

## Conformance checklist

- [ ] Uses `wss` (TLS ≥ 1.2, CA file if configured); plaintext only to a loopback name *and* a loopback dialed address; follows no redirects.
- [ ] Sends `Authorization: Bearer <43-char token>`, no subprotocol, no compression, no foreign `Origin`.
- [ ] Treats 401/403 as terminal, 503 as retry-later.
- [ ] Sends exactly one Hello (`protocol_version = 1`; daemon and worker process: `boot_id` a fresh UUIDv7 per process, retained across reconnects; a call-only client sends none) and nothing else before Welcome; completes the handshake within 10 s.
- [ ] Treats Reject as terminal; checks `negotiated_version == 1`, `principal_id`, `max_message_bytes` against its cap, a valid limit set, and (if relying on [Minimal implementation subset](#minimal-implementation-subset)) `max_in_flight_messages == 1`. Daemon: requires `server_time_unix_ms > 0` and uses it as the dispatch-age anchor.
- [ ] Sends only binary frames, each one envelope with exactly one known payload.
- [ ] Sends envelopes > F as fragments: chunks ≤ F, `message_id` nonzero and strictly increasing, `index` from 0 without gaps, `total_size` only on index 0, `last` exactly on the final chunk, no nested fragments.
- [ ] Respects `max_in_flight_messages` and `max_in_flight_bytes` when sending; enforces them when receiving.
- [ ] Keeps per-key FIFO (same call id or same session id) and barrier order; assumes no order between different keys.
- [ ] Accepts small messages and heartbeats between fragments; delivers messages in completion order.
- [ ] Closes on any malformed, out-of-order, oversize or timed-out fragment, and on a close with a partial message.
- [ ] Sends heartbeats every `heartbeat_interval_ms` regardless of traffic; closes after `heartbeat_timeout_ms` with no received frame.
- [ ] Never sends an envelope that violates [Decode limits](transport.md#decode-limits) (sizes, repeated caps, nodes, fields, depth, groups, UTF-8).
- [ ] Shuts down by flushing and closing with 1000; treats other closes as errors.
- [ ] Worker link: sends a nonzero `request_id` on operations and never reuses one on a connection (a counter from 1). One-way provider reports and Codex account updates carry 0. Routes CallUpdate/SessionReply/AttachmentReply/WorkerEvent by `request_id`, handles unsolicited CodexAccountCommand separately and drops unknown operation ids; keeps at most 64 operations open including Attach and all session operations; ends an operation at its last reply (Submit: terminal update; Query, Cancel, SessionRequest, ResumeLeases, ListDevices and AttachmentRequest: their one reply; Attach: stream until Unwatch/disconnect) or by sending `Unwatch`, which frees the slot at once and gets no reply; keeps `Unwatch` before any later operation; treats `unknown` and `NOT_FOUND` as nonterminal call states; recovers by reconnecting and querying.
- [ ] Worker sessions: Attach at most once per connection; advertise capacity 1..64; treat WorkerEvent hints (all but UpdateMachine) as repeatable/coalescible and fetch authoritative state, and act on each UpdateMachine it receives, since it is sent once; answer an Offer or Nudge for a session it does not hold with AcquireLease; interrupt only a turn whose `turn_no` ≤ `interrupt_turn_no`; interrupt and release with RELEASED on Nudge RELEASE or a READ_ONLY or DELETING refusal. On STORAGE_FULL from TakeInputs stop taking inputs and release with RELEASED after the active turn ends.
- [ ] Keeps at most 48 call operations (Submit, Query, Cancel) open per connection, so session operations always find a slot.
- [ ] Uses epoch 0 only for AcquireLease, sets `fresh` whenever it holds no local state, and retries a lost AcquireLease reply with AcquireLease; after a reconnect sends Attach, then ResumeLeases, then resent operations; fences every other session read/write and SubmitCall; sends session operations only on its newest connection; carries opaque tool_use_id; treats SESSION_FENCED, SESSION_READ_ONLY and SESSION_DELETING as terminal and unrecorded.
- [ ] Reuses an unacknowledged append or event `batch_seq` with identical content until it is acknowledged (an event batch answered INVALID is consumed; an append answered INVALID or LIMIT is reported to the SDK as failed), splitting oversized SDK appends into consecutive batches; preserves ReportTurn local_seq/phase across retries; reuses taken input ids as SDK uuids; marks persisted items only after the SDK result, splitting them across PatchSessionState.persisted when needed; records owed call notices.
- [ ] Flushes every queued PublishEvents batch for a turn and waits for acknowledgment (or INVALID consumption) before sending its ENDED or a successor's STARTED, so control-plane turn boundaries follow the turn's worker events in seq order.
- [ ] Reports mirror_error as ENDED with `transcript_incomplete`, repairs, then sends TranscriptRepaired.
- [ ] Reconnects with the same boot and ResumeLeases within TTL; closes SDK and confirms CLI exit on lease loss/release; Unwatches calls without Cancel and never cancels calls of a query closed for fencing, stop or release; injects Recovery before the next input without automatically resuming.
- [ ] Respects [Decode limits](transport.md#decode-limits) caps, the [field caps](turns.md#rejections-and-field-caps), 8 MiB transcript batches/pages (single-entry exception), the 64 KiB limit for every other session op, 128-event batches, input limits and one-use grants.
