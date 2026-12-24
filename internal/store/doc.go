// Package store defines the control plane's durable state: domain types and
// the Store interface that every storage backend implements.
//
// The store keeps metadata only. Calls carry who, when, which device, which
// tool, the request hash and size, the outcome and timings; request content
// and tool output never reach it.
//
// Conventions shared by every backend:
//
//   - Times are int64 Unix milliseconds supplied by the caller, and
//     durations (the timer lease) are int64 milliseconds; the store has no
//     clock. Zero means "not set" and is usually stored as NULL.
//   - IDs are opaque strings chosen by the caller (UUIDv7 for rows the control
//     plane creates, daemon-chosen ids for calls and jobs). Notification IDs are
//     the exception. The store generates UUIDv7 IDs under the write lock so
//     they follow commit order. The store also generates timer claim tokens.
//   - Token columns hold SHA-256 hashes; plaintext tokens never reach the
//     store.
//   - Errors are this package's Err* sentinels (ErrNotFound, ErrExists,
//     ErrTokenUnusable, ErrInvalidTransition, ErrInvalid, ErrBusy, and for
//     sessions ErrFenced, ErrLeaseHeld, ErrTranscriptFull, ErrLimit,
//     ErrReadOnly, ErrDeleting, ErrStorageFull, ErrBroken, ErrSessionActive, ErrTooManyCalls), possibly
//     wrapped; a fenced operation returns *FencedError, which matches
//     ErrFenced. No driver type or SQL dialect crosses the interface.
//
// Sessions (SessionOps) add leases with a monotonic epoch, bound to one
// connection. Worker session operations carry a Fence checked in their
// transaction, and every session table and string has a bound the store
// enforces. The sessions table stores archived_at and unarchived_at as Unix
// milliseconds, with zero for an unarchived session or one that has never
// been unarchived, respectively. SetSessionsArchived checks project ownership
// for the whole batch and updates the archive timestamps and clears keepalive when archiving. An explicit
// SessionFilter.Archived selects one archive state for Web lists. Internal
// scans can include both. The sessions table also stores unread and read_seq.
// Turn closure, approval or question creation, and transitions to broken mark
// the session unread in the same transaction. SetSessionsRead batches changes
// under the same ownership rules and updates the durable read position without
// moving activity or archive timestamps. See SessionOps for the session rules.
//
// KeepaliveOps persists cache expiry and tier, the provider and prefix,
// scheduling state and its next check, and the in-flight attempt's ID,
// epoch, connection and occupancy deadline. Scheduler passes read a
// bounded page by check time. Fenced reports update cache state and append
// their durable KEEPALIVE record in one transaction. CACHE snapshots are
// live only. Neither moves last_activity_at or the unread marker. A
// keepalive-only lease is omitted from capacity counts and cold-storage
// idleness until it takes inputs, which checks provider capacity in the
// same transaction.
//
// // ColdStorageOps supports per-user auto-archive in bounded batches. It checks
// the current database eligibility again when setting archived_at. The daily
// job checks the in-memory watchers between reading and updating candidates.
// ColdStorageOps also moves idle transcripts into reference-counted Library objects.
// The active, packed and cleared stages control transcript availability. A
// pack leaves subpath counters and logical charges in place. Large pack
// deletions and restore inserts use bounded transactions with a durable
// stage that holds worker access across batches. Clear rewrites view
// payloads and their charges in bounded transactions, then swaps the pack
// and transcript charges atomically. Session deletion
// and recovery from corrupt packs release the reference.
//
// LibraryOps owns the per-user item metadata, upload reservations, and
// reference-counted objects. Worker requests fence on the current session
// lease. Link uploads share the browser's quota and object references, and
// bind their reservations to the creating session and epoch. Publishing a
// link upload records its session ID on the item, where it remains after
// session deletion.
//
// // Identities are per machine × role: a device (daemon role) and
// a worker are separate identities in tables of the same shape, both linked to
// the machine they run on by MachineID, each with its own credentials, so one
// role can be revoked without the other.
//
// Web users own their machine identities. UserIdentity binds OIDC
// issuer/subject pairs; WebSession contains only a cookie token hash, with
// caller-supplied idle and maximum deadlines. The users table stores developer
// mode and auto-archive days. UpdateSettings updates the supplied fields atomically.
//
// Projects (ProjectOps) belong to one user and hold an optional repository
// URL and 0 to 16 locations, each a device id and a path (empty for the
// device's default directory, at most one per device). Names are unique per user under simple case
// folding (ProjectNameKey). A location references a device of the same user
// by id; reads return the device's name.
//
// Package storetest holds the contract suite every implementation must pass
// plus fault-injection and crash-restart harnesses; package sqlite is the
// SQLite backend.
//
// The suite's crash point emulates a process crash (kill -9): the restarted
// store sees the files as the dead process left them. It does not emulate
// power loss, which can also drop writes the OS had not yet flushed; that
// case is covered only indirectly, by the SQLite test that proves
// synchronous=FULL is in effect, so every commit is on disk before Tx
// returns.
package store
