package store

import "context"

// SessionCache is the last main-thread cache report and the scheduler's
// durable state. Times are Unix milliseconds, with zero meaning unset.
type SessionCache struct {
	StartedAt, ExpiresAt int64
	Model                string
	TTL                  string
	PrefixStable         bool
	ContextTokens        uint64
	ProviderID           string

	State, StopReason          string
	NextAt, Until              int64
	OnAt, TurnEndedAt, CheckAt int64
	HadWorker                  bool
	Eager                      bool  // A fresh enable within the window can start immediately.
	ReportedEpoch              int64 // A keepalive-only lease runs at most one attempt.
	Attempts                   int
	RetryAt                    int64
	Attempt                    KeepaliveAttempt
}

// KeepaliveHold reports whether keepalive protects the session's CLI from
// idle release.
func (s Session) KeepaliveHold() bool {
	return s.Keepalive && s.Cache.State != CacheStopped
}

// KeepaliveAttempt remains reserved until its report commits or its
// deadline passes. An obsolete attempt can still be recorded.
type KeepaliveAttempt struct {
	ID                      string
	Epoch                   int64
	ConnID                  string
	At, Deadline            int64
	TTL                     string
	ContextTokens           uint64
	Obsolete, CancelPending bool
}

const (
	Cache5m                  = "5m"
	Cache1h                  = "1h"
	CacheWaiting             = "waiting"
	CacheScheduled           = "scheduled"
	CacheRunning             = "running"
	CacheStopped             = "stopped"
	CacheLimit               = "limit"
	CachePrefixChanged       = "prefix_changed"
	CacheMissed              = "missed"
	CacheProviderUnavailable = "provider_unavailable"
)

// KeepaliveCursor resumes a bounded scheduler scan in due-time order.
type KeepaliveCursor struct {
	CheckAt int64
	ID      string
}

type KeepaliveOps interface {
	// SaveSessionCache is used inside the same transaction that reads the
	// session and checks the worker fence, when applicable.
	SaveSessionCache(ctx context.Context, id string, enabled bool, cache SessionCache) error
	ListDueKeepalives(ctx context.Context, now int64, after KeepaliveCursor, limit int) ([]KeepaliveCursor, error)
	// KeepaliveHasInputs checks undelivered work or inputs handed off before
	// a turn starts. Taken inputs in an open turn can drive that turn.
	KeepaliveHasInputs(ctx context.Context, id string) (bool, error)
}
