// Package sessions is the control plane's session service on the worker
// link: it serves the session operations of docs/wire/ (sessions.md onwards) against
// the store, keeps leases bound to live connections, and schedules sessions
// onto workers. The user-facing half (SessionService, WatchSession) lives in
// webapi and publishes through the event Bus of this package.
//
// # Operations
//
// workerlink dispatches every Attach, SessionRequest, ResumeLeases and
// ListDevices of a connection to its Conn. Writes run inline in the
// connection's receive loop, in receive order, each in one store
// transaction bounded by StoreTimeout (STORE_UNAVAILABLE past it):
// ReleaseLease, AppendTranscript, TakeInputs, ReportTurn, PatchSessionState,
// PublishEvents, RequestApproval, ConsumeGrant, TranscriptRepaired,
// ResumeLeases, Attach and the lease write of AcquireLease. Their reply is
// sent from the receive loop too, so a connection holds at most one inline
// reply. Reads (LoadTranscript, ListTranscriptKeys, GetSessionState,
// ListDevices and the Lease reply of AcquireLease) run in the operation's
// goroutine under one of ReadConcurrency global permits, held while the
// reply is built and sent. Every fenced operation checks (session, epoch,
// worker, boot, connection) in its own transaction; a mismatch is Fenced
// with the current epoch and writes nothing.
//
// After a commit that appended durable events (PublishEvents, a turn
// boundary of ReportTurn, a lease loss that interrupted a turn) the
// service calls Bus.Durable with the highest sequence written; live-only
// events of PublishEvents go to Bus.Ephemeral and never reach the store.
// Workers may not publish the kinds only the control plane records
// (store.ControlPlaneOnlyKind), nor durable events of an ephemeral-only kind
// (store.EphemeralOnlyKind). A transcript quota refusal records the
// read-only transition and pending question expiry in one transaction.
// The call router registers a session call's
// background job with its session when the result reports one (or, for a
// call settled lost without its result, at the loss, at a late result, or
// from the job's events), only for calls admitted under the session's
// lease, and wakes the scheduler (JOB) when it is registered ended or ends
// (a job's end only for a session of the reporting daemon's user).
//
// Cold transcripts hold turns at the same gate as workspace and ledger
// readiness. A queued cold session reports RESTORING and wakes the background
// restore scan. Only pending work triggers restoration. Once SQLite has the
// complete transcript, the control plane wakes scheduling again.
//
// # Leases
//
// A lease is bound to the connection that acquired or last resumed it. The
// lease upkeep runs on its own goroutine and timer, never behind the
// scheduler: every ExtendInterval the leases bound to live connections are
// extended to now + LeaseLifetime; every SweepInterval expired ones are
// released (an open turn becomes interrupted). A lease is extended while
// its AcquireLease operation is open, and at once when its Lease reply
// reaches the link; once the operation ended without that (unwatched, send
// failed, link closed), the lease is no longer extended and expires, unless
// it is resumed. Leases bound to a connection of a boot that is no longer
// current are not extended. Start extends every held
// lease once, so none expires sooner than one lifetime after a
// control-plane start.
//
// Worker boot ids are UUIDv7s, ordered by timestamp, then by their other
// bytes. Each connection's boot becomes the worker's current one in the
// store; in memory, the current boot follows the order of those boot
// transactions (a sequence taken inside each), not the order in which
// connections register, so a connection of the store's current boot is
// never stale. Each connection whose boot is still current releases every
// lease of the worker's other boots (so a release that failed is completed
// by the next connect; a superseded boot releases nothing). A boot older
// than the current one is refused at Hello (CheckBoot, again atomically in
// Connect), releasing nothing, while the current boot is alive: connected
// here, connected or disconnected within LeaseLifetime (the last connection
// of the current boot records its disconnect), or holding an unexpired
// lease (store.HasLiveLease). Otherwise it is accepted, since boot
// timestamps come from the workers' clocks. Connections of any boot but the
// worker's current one are stale and get no Offers.
//
// A lease stays valid while its holder is disconnected: the reconnect
// window, in which the same process resumes it. The user is told at once
// instead (Session.worker_disconnected_at_unix_ms). When the last
// connection of a worker's boot closes (no other connection of that worker
// and boot is registered), every tracked lease of that boot not bound to a
// live connection (those bound to the closing connection, and those left
// unbound by an earlier connection of the boot) is marked with the close
// time on its entry, announced by an ephemeral KIND_WORKER event. The mark
// clears, announced the same way ("0"), when the lease is bound to an
// attached connection again (a lease resumed before Attach clears at
// Attach) or ends. If a new boot ends the lease at Connect, the mark stays
// until the worker's current boot attaches or another attached worker takes
// the session. Its turn interruption is announced at Connect. Revocation,
// deletion or replacement clears marks for that worker identity. Fallback
// clears a mark kept across a boot change after LeaseLifetime + ScheduleInterval
// if the worker has no registered link. A later close of the boot's last
// connection moves the mark for its unbound leases.
// A lease this process has seen no connection of its holder's boot close
// for (after a restart, before the boot reconnects) is not marked: unknown
// reads 0, and a restarted control plane cannot tell a worker about to
// reconnect from one that is gone. An unbound lease was never extended,
// so it expires 40 to 60 seconds (LeaseLifetime minus up to one
// ExtendInterval) after the mark and the sweep ends it within one
// SweepInterval more. The fallback evaluates an unbound lease still marked
// LeaseLifetime + ScheduleInterval after its mark (at most
// MaxReasonRechecks per pass), so one that ended unseen clears too.
//
// Each AcquireLease takes a token; its pending and abandoned marks belong to
// that token, so the end of an earlier operation never touches a later
// acquisition. Each connection remembers its last 16 AcquireLeases
// (request id, session, token), so an Unwatch that arrives after the slot
// was released still abandons the lease (best effort, docs/wire/leases.md).
//
// # Scheduling
//
// Service implements Waker. A session with pending work (the store's
// queued state) and no live lease is offered to its pinned worker, or else
// to the user's attached, non-stale connection that is not full (leases
// plus Offers below Attach.max_sessions) and has the fewest; with none it
// stays queued until a connection attaches or goes from full to not full,
// which rescans the user's queued sessions. A rescan is incremental: it
// stops when no connection of the user has room, and runs a store
// transaction only for sessions that need and can get an Offer. An Offer
// stays reserved for ScheduleInterval; the session_schedule fallback then
// withdraws it and rescans every attached user. On Attach, Offers held by
// another connection of the same worker and boot move to the attaching one,
// if it may run the session. AcquireLease needs a current Offer to the
// connection unless this worker and boot hold the lease.
//
// A worker is local to a device (Hosts.Local) while the worker is
// connected on the device's machine id (that of the device's live link,
// else the one its identity stores: a local session does not need the
// daemon), the machine is not duplicated, and, with the device online,
// their host boot ids are equal or one is unknown; a machine runs at most
// one worker of the user. A local session is offered only to that worker
// and queues (WORKER_OFFLINE) while there is none.
// PreviewSessionPlacements sets the mode once for unpinned main sessions
// and agents without considering capacity: the local worker when healthy,
// else all workers with quota ranked together. The store checks the local
// match the caller saw (LeaseRequest.Local) for local sessions and
// enforces an explicit pin at acquisition.
//
// A Codex session prefers the (provider, worker) pair of its last lease,
// then that provider on any worker; an unpinned Claude Code session with
// a live cache prefers the cache's provider. Neither applies while the
// provider is excluded or its tightest window is above 90%, and only
// connections with room are ranked, so a full worker gives way at once.
// A keepalive offer and its lease need a provider offering the cache's
// model (SessionCache.Model).
//
// # Providers and queue reasons
//
// A worker's agent uses the provider the user chose for it
// (store.WorkerAgent.ProviderID, kept in the worker's agent view); a
// session chooses a model, not a provider. A session is offered only to a
// worker whose agent is installed and whose provider for it offers the
// session's model, can be decrypted, has quota for the model and holds
// fewer than its max_sessions live leases. The scheduler reads current
// usage and prefers the Claude cache provider while its cache is unexpired
// and its tightest window is at most 90%. Codex prefers the worker and provider
// of its last lease when they have room, quota allows the model and the
// tightest window is at most 90%. Otherwise the scheduler orders by quota
// score, window availability and connection load. AcquireLease checks the provider again in its
// transaction (PROVIDER_UNAVAILABLE, PROVIDER_EXHAUSTED, PROVIDER_FULL;
// an Offer the provider refused is
// withdrawn). The lease records the provider: it counts toward its cap
// and GetLaunchEnv uses it until the lease ends.
//
// An evaluation that finds a queued session it cannot offer records why
// on the session's entry (QueueReason), by a fixed precedence (see
// pick): no live worker that may run it (WORKER_OFFLINE), else
// what the online worker that got furthest lacks, in this order: the
// agent (AGENT_NOT_INSTALLED), a provider (NO_PROVIDER), the model
// (MODEL_UNAVAILABLE), readable secrets (PROVIDER_SECRETS_UNREADABLE),
// quota for the model (QUOTA_EXHAUSTED), room under the provider cap
// (PROVIDER_FULL), and room on a worker
// (WORKERS_FULL after the idle lease check below). UNSPECIFIED covers
// an outstanding idle release and capacity reserved by Offers.
// An Offer, a lease or leaving the queue clears the reason, and
// every change is announced with an ephemeral KIND_QUEUE event. A quota
// wait also carries the earliest reset among the excluded providers. The
// fallback re-evaluates quota waits whose reset time has passed. An entry
// holding only a reason stays until the reason clears; the fallback
// re-evaluates a reason no event re-derived for ReasonRecheck (at most
// MaxReasonRechecks per pass), so one whose session left the queue unseen
// clears too; when the table is full such entries give way to leases,
// silently (the reason did not clear).
//
// A PROVIDER_UNAVAILABLE refusal of AcquireLease is remembered on the
// session's entry for the refusing worker (refuse), with the provider
// epoch taken when the acquisition began, the worker's agents revision
// as its transaction read them and the session's model: while none of
// them moves, the session is not offered to that worker again and the
// refusal's reason (NO_PROVIDER, MODEL_UNAVAILABLE or
// PROVIDER_SECRETS_UNREADABLE) is that worker's, so a disagreement between
// this process and the store costs a refusal or two, not an Offer loop,
// while a fix committed during the acquisition is newer than the refusal
// and lets the session be offered again. The refusal also applies the
// worker's agents as the transaction read them, so a provider choice this
// process missed is learned from it. Refusals go with the session's
// queue: a lease or leaving the queue clears them, and a full table drops
// an entry kept only by them. The worker makes a session's Offers wait
// briefly after such a refusal too.
//
// An evaluation reads the store without s.mu (SettleSession, then the
// providers). Before acting it checks, under s.mu, that nothing changed the
// lease in memory meanwhile (the entry's epoch is above the one read; the
// entry was bound to a live connection or unbound after the read began,
// since a resumption and a release keep the epoch; the entry was
// forgotten, replaced or created (an AcquireLease or ResumeLeases reserves
// one); or, with no entry before or after, any lease loss was
// applied: the session is evaluated again, at once up to MaxStaleRetries
// times in a row and then at the next fallback pass, so a read of a lease
// that ended meanwhile never tracks a holder for it) and
// that none is in flight (the entry is reserved: the evaluation is
// deferred to the end of the reservation), so a stale read never revokes
// or re-offers a lease just taken, never binds again (and later revokes on
// its holder) one just released, and never unbinds one just resumed on a
// new connection.
//
// Wake-ups: a lease acquired under a provider that ends (release, revoke,
// expiry, takeover) evaluates the sessions waiting as PROVIDER_FULL for
// that provider; ProvidersChanged (a provider created, updated or
// deleted), new usage reports and a worker's new provider choice (applyAgents) evaluate
// every queued session of the user, read from the store, and rescan the
// user. If the provider counter (provEpoch) changes between starting a
// provider read and applying it, the scheduler discards the evaluation
// before changing the wait or making an Offer. As for stale lease reads,
// each retry reads the time, session, lease and applicable providers anew.
// After MaxStaleRetries immediate retries, or if the Wake queue is full,
// the fallback can retry the session. These changes leave held leases intact.
//
// Reclaim asks for idle leases when a provider is full or when every
// eligible attached connection already holds its Attach max_sessions.
// Offers reserve space for scheduling and only held leases count toward
// worker reclaim. A worker capacity wait can reclaim a lease only from
// a connection that could run the queued session (current boot, pin and
// local mode honoured, agent installed and provider usable). A provider
// wait can reclaim a lease acquired under a full provider if a live,
// attached connection has room to run the waiter with that provider.
// When those connections hold all their slots, reclaim waits for a
// lease that frees both a worker slot and a provider slot.
//
// The scheduler reads each affected user's idle leases, across providers
// and in least recent activity order. Each pass reads up to five pages
// and keeps the first occurrence of each session. It sends ReleaseIdle only for a
// lease on a live, attached connection of the current boot, after its
// Lease reply was delivered and while no Nudge reason is pending. The
// sender checks again before sending. Each outstanding request counts
// against one waiter across both limits. It expires after
// ReleaseIdleTimeout and is invalidated when the lease ends, starts a
// turn or moves connections, or when its connection closes or detaches.
// Requests that time out go behind leases that have never been asked.
// Among unasked leases and again among retries, reclaim prefers leases
// without a keepalive hold.
//
// An evaluation that finds a waiter, a turn or background task ending,
// a pending action clearing, and the fallback can all trigger reclaim.
// A worker capacity wait is announced as WORKERS_FULL if there is no
// eligible idle lease to ask back and no relevant ask outstanding.
// ReleaseIdle uses the holder's usual idle check and REASON_IDLE release.
// The release wakes queued sessions to use the new capacity. User rescans
// offer freed slots to compatible queued sessions in ascending last activity.
//
// For a held session, Wake adds Nudge reasons to the session's pending set
// and the scheduler nudges the holder's connection (with the stored
// interrupt level); reasons stay pending until the holder acts (TakeInputs
// clears INPUT and APPROVAL, GetSessionState with jobs clears JOB,
// ReportTurn ENDED clears INTERRUPT, a delivered Lease reply clears what it
// carries: JOB, INTERRUPT and RELEASE; otherwise RELEASE stays until the lease
// ends) and are re-sent after Attach, after each successful ResumeLeases
// outcome and after a delivered Lease reply. The first resumption after a
// restart (a resumption of a lease this process has not bound itself,
// whatever Wakes created its entry before) adds INPUT, JOB and, for a
// running turn at or below the stored level, INTERRUPT. Hints for a connection without an Attach stream wait in
// its outbox for its Attach. A reason raised by a Wake the operation did
// not see survives the operation's clearing (each reason carries the Wake
// generation that set it).
//
// # Transcript quotas and deletion
//
// The entry and session caps are enforced on append. The user cap gates
// offers and TakeInputs. STORAGE_FULL during a turn defers the holder's
// release until the turn ends, with further inputs left pending.
// STORAGE_FULL keeps later work queued until a removal frees space in the user storage quota.
//
// Deletion is recorded before the Web RPC returns. The bus ends watchers
// and the scheduler nudges the holder to release. A pass started after
// each lease expiry sweep requests job stops from online devices and removes
// session rows in chunks once leases and non-terminal calls are gone. It
// then removes empty projects. The deletion marker
// is durable, so a later process continues unfinished removal. Completing
// a session's removal re-evaluates the owner's queued sessions.
//
// # Logging
//
// The service logs through Config.Logger with log/slog: short fixed
// English messages, snake_case keys (session_id, worker_id, boot_id,
// conn_id, epoch, ...). At info, the low-frequency events an operator
// follows a session by: "lease acquired" (with fresh, reattached and the
// lease's provider_id); "lease ended"; "leases resumed" (one line per
// ResumeLeases call, refused and failed ones included: result ok, rejected
// or failed, and counts per outcome); "turn started" and "turn ended" (a
// duplicate report logs nothing); "transcript repaired" (only when the
// session was broken); "session became read-only" (reason transcript_full); "queue
// reason changed" (the KIND_QUEUE name); "idle release requested" (a
// ReleaseIdle queued for a holder); "worker disconnect marked" and
// "worker disconnect cleared" (only on a change); "worker attached",
// "worker connection closed" (last_of_boot, marked) and "old boot leases
// released". "session broken" is a warning: an ENDED report with an
// incomplete transcript that moved the session to broken. A queue reason
// is logged on every change of its entry, so an entry dropped from a full
// table (room) logs its reason again when an evaluation tracks it anew,
// although the reason itself never went away.
//
// "lease ended" is written once per committed end of a lease, from the
// loss the store returned (holder, epoch, interrupted), by lost (which
// returns it for its caller to write) and by the web API's own
// lease-ending transactions (LogLeaseEnded). Its reason comes from the operation that committed the
// end: released (the holder's ReleaseLease; a repeated release ended
// nothing and logs nothing), expired (the sweep, an evaluation's settle, or
// an acquisition that replaced an expired lease), taken_over (the live
// holder's own fresh acquisition took a new epoch), broken (a fresh
// acquisition by the holder of a broken session released it),
// boot_changed (a newer boot of the worker released it) and recovered
// (RecoverSession). A fresh acquisition by a read-only or deleting holder
// also logs released. A
// binding the scheduler only infers is gone (an evaluation that finds no
// live lease or another holder, a deleted session, an acquisition or
// resumption replacing a different tracked holder) is a debug "lease
// binding dropped" with a cause, never a second "lease ended". A lease row
// deleted with its session (an expired, unswept lease) is reported by no store call and logs no "lease ended".
//
// At debug, the high-frequency events: "offer queued" and "offer
// withdrawn" (the scheduler's decision, with the connection's load and a
// cause; an Offer queued may still never reach the worker, when its
// connection closes or the Offer moves first), "lease binding dropped",
// "lease extension round", "nudge sent" (after the send), "stale read
// retried" and "stale read parked", "inputs taken", "transcript appended",
// "events published", and the worker's account email ("worker account").
// Whether the debug records collected under s.mu (Offers, dropped
// bindings, stale reads) are built is decided once, by asking the logger
// for debug with context.Background() in New (s.dbg; the server's level is
// fixed at start), so no handler method is asked under s.mu. With a logger
// whose level changes later, a debug level off at New builds none of them
// ever, and one on at New builds their attributes even after debug was
// turned off; the handler's own check when they are written, with the
// context they are written with, still filters them. The debug sites
// outside s.mu check the level, for the context they log with, before
// building attributes.
//
// Records carry only ids (session, user, project, device, worker, boot,
// connection, provider, input, approval), epochs, turn and batch numbers,
// enum names (reasons, causes, outcomes, origins, priorities, decisions,
// results), counts, byte sizes, flags, Unix millisecond times, the worker's
// SDK and Claude versions and max_sessions, and, at debug only, the
// worker's account email. Never logged, at any level: message and input
// text, transcript entries or their JSON, tool inputs and outputs, approval
// text, event payloads, usage JSON, provider secrets (key, OAuth token),
// the provider's base URL, custom environment variables and their names,
// the launch environment, and free-form session settings (model,
// permission mode).
//
// No logger method runs while s.mu is held: code under s.mu collects its
// records in s.pend (later), and unlock, which every critical section ends
// with, detaches them, releases s.mu and then writes them, in the order
// they were collected (unlockKeep hands them to the caller instead, which
// writes them later). Records of concurrent critical sections may
// interleave in another order than the sections ran.
//
// A committed state change is applied and announced before its record is
// written: the binding forgotten, revocations queued, the Bus told, the
// session woken or nudged, the operation's reservation ended. Every loss
// of a committed page (the expiry sweep, a boot's release of other boots'
// leases) is applied before any of the page's records is written, and a
// successful Connect writes its boot's release only once it has registered
// the connection and its boot and withdrawn the Offers of stale
// connections. A Connect that returns an error (a later page's release
// failed, or the service is closed) registers nothing and writes the
// records of the losses it committed anyway. The web API writes its
// records after its Bus calls, Wakes and job stops.
//
// That, and that no record is written under s.mu, is all the service
// guarantees about a slow sink. A goroutine that writes a record waits for
// the handler, so a handler that blocks delays that goroutine's own next
// steps: a link's next request and its reply, the scheduler's next
// evaluation, a hint sender's next hint, and whatever waits for that
// goroutine (Close waits for its connection's sender before it records the
// disconnect). A handler that panics loses the rest of the batch being
// written and unwinds the writing goroutine; s.mu is released already, and
// lost releases it in a deferred call should a callback panic. A panic in
// a store call or a callback during an expiry sweep or a boot's release
// also drops the records of the losses that sweep or release had already
// applied and not yet written (the losses themselves stand: committed and
// applied). A Connect whose release records panic after it registered the
// connection closes that connection, as its link would, and panics on
// with the same value.
//
// # Bounds and worst-case memory
//
// With C worker connections (workerlink.Config.MaxConnections, default 32)
// and M the link's message limit (default 64 MiB), beyond what workerlink
// already counts (its pools, sockets, push permits and one borrowed inbound
// message per connection):
//
//   - reads: ReadConcurrency (8) replies being built at once, each at most
//     about 2·M (a transcript page with one entry of up to M − 64 KiB, held
//     once as stored bytes and once as the reply's string; a Lease or full
//     SessionState at every cap is about 25.5 MiB encoded, about twice that
//     while built): 16·M = 1,024 MiB. A read reply the send pool refuses gives
//     its read permit back: one of at most 256 KiB is retried without a
//     permit (at most one per open operation, counted with workerlink's
//     small updates), a larger one under one of workerlink's four push
//     permits (counted there), or, with none free, dropped and rebuilt
//     under a push permit taken once one has freed (that wait holds no
//     permit; the push permit is then kept through the wait for a read
//     permit, the rebuild and its send, all within workerlink's 10-second
//     send deadline started at the drop, and no busy retry holds a read
//     permit);
//   - inline operations: one in progress per connection, at most the
//     converted copy of its request (an AppendTranscript or PublishEvents
//     of up to M), plus the connection's queue of inline replies not yet
//     handed to the link, at most 16 MiB encoded (one larger reply alone),
//     about twice that decoded: C·(M + 32 MiB) = 3,072 MiB;
//   - the session table: at most MaxTracked (8192) entries, queue reasons
//     and disconnect marks included (a mark is a field of its lease's
//     entry, never an entry of its own). An entry is a 384-byte struct,
//     with about 32 bytes of map slot. Allow for up to 40 ids of at most
//     128 bytes each (session key, user, pin, worker, boot, connection,
//     holder provider, the last ask's waiter, plus up to 32 full provider
//     ids with their 16-byte string headers). A worker capacity wait
//     holds up to 16 connection pointers in place of the full providers.
//     There is up to one refusal per live worker (MaxLiveWorkers is 4),
//     each 48 bytes plus its worker id. At every id's cap, allow for
//     384 + 32 + 32·16 + 40·128 + 4·(48 + 128) = 6,752 bytes:
//     8192 · 6,752 B = 52.75 MiB (25.25 MiB with 36-byte UUIDs in
//     48-byte allocations). The Wake queue holds 4,096 ids (1 MiB).
//     User scans, users to reclaim, stale-read counts and parked Wakes
//     each hold at most 4,096 ids (about 0.6 MiB per map).
//     Each worker connection can hold one pending hint per session of
//     its user (up to 10,000). Allowing 256 bytes for an id, hint and
//     queue/map storage gives C·10,000·256 B, about 78 MiB. A lease
//     extension round copies up to MaxTracked keys (about 4 MiB).
//     Reclaim reads at most 5 pages of 256 idle lease rows, with at most
//     one result per session. Allow about 1.5 MiB for the rows (112 bytes
//     plus five ids of up to 128 bytes each, up to 1,280 rows), slice
//     copies and the deduplication map, and about 6 MiB including waiter
//     selection data. Each connection remembers 16 recent AcquireLeases
//     (about 4 KiB). The current-boot map holds one entry per worker
//     identity that connected since start;
//   - log records: one critical section's batch (s.pend) holds at most one
//     record per tracked entry for a pass over the table (a connection's
//     close withdraws an Offer or marks a lease per entry; Connect and the
//     fallback withdraw Offers) plus a few per session it acts on (at most
//     64 in a ResumeLeases), about 8,700 records. A record is 48 bytes in
//     the batch (up to about 1.15 times that with the slice's spare
//     capacity) and its own attribute array of at most five 40-byte
//     attributes (208 bytes allocated): about 264 bytes, 2.2 MiB a batch,
//     plus the ids it keeps alive once their entry is gone (at most three
//     of 128 bytes a record, 3.2 MiB). unlock detaches the batch and holds
//     it while the handler writes it, and unlockKeep's caller holds it
//     until its follow-ups are done (Close's sender stop and disconnect
//     write). A goroutine can hold more than one meanwhile, the extra ones
//     small: an evaluation holds its loss's records while it writes
//     its own section's, an acquisition the loss's while it binds, the
//     expiry sweep a page's (at most 256 losses) until all are applied,
//     and Connect a boot release's, every page of it, until it has
//     registered. A loss is at most two records (the lease end, a cleared
//     disconnect mark), about 1.3 KiB with the ids they keep alive, so a
//     page is about 0.33 MiB. The release goes on while pages come back
//     full, and the code bounds their number only indirectly: the first
//     pass releases what the old boots held, at most one lease per session
//     of the worker's user (the store's per-user cap, 10,000: up to
//     40 pages or about 13 MiB of records for that boot release); a further full page needs 256 leases the old boot acquired
//     again between two page transactions, each through an Offer, which
//     an old connection gets only while its leases and Offers are below its
//     max_sessions (at most 64), so only an old process with at least four
//     full connections still taking Offers between pages, which a
//     replaced worker does not do for long. The
//     large batches come from the upkeep loop (fallback) and the
//     connections' link goroutines (Connect, Close), others hold a few
//     records (a sender's detach at most 64): (C + 1) · 5.4 MiB = about 178 MiB;
//   - provider reports waiting for the background writer (reports.go): at
//     most one usage part per held session and one model snapshot per worker
//     and authorized provider. Each usage part retains up to 16 account
//     windows and 16 scoped windows before merging. Each model snapshot
//     has up to 32 offered models. The writer holds the
//     batch it is applying while new reports accumulate for the next one;
//   - goroutines: the scheduler, the upkeep loop and the provider report
//     writer, one hint sender per
//     attached connection, at most 4 job-stop calls after a
//     transcript quota refusal, and one per open read operation (at most 64
//     per connection, all but ReadConcurrency waiting for a permit or a
//     send).
//
// At the defaults the table, queues and scheduler scratch total about
// 145 MiB. With reads, inline operations, ordinary log batches and provider
// reports the budget is about 4,649 MiB, plus boot-release log records
// while connections register. Live-only events handed to the
// Bus (at most 128 per batch, each payload at most 256 KiB; KIND_QUEUE and
// KIND_WORKER announcements under 64 bytes each) are charged to
// each watcher's queue (bus.go) and counted with the watch streams; a
// payload nobody watches is dropped at once. These are ownership bounds,
// not RSS.
package sessions
