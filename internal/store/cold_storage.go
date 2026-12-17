package store

import "context"

// Cold transcript row writes are bounded by both row count and logical bytes.
// An entry over the byte budget is written by itself.
const (
	ColdBatchRows  = 512
	ColdBatchBytes = 8 << 20
)

// StorageStage tells whether the transcript is in SQLite or in an object.
type StorageStage string

const (
	StorageActive  StorageStage = "active"
	StoragePacked  StorageStage = "packed"
	StorageCleared StorageStage = "cleared"
)

func (s StorageStage) Cold() bool { return s == StoragePacked || s == StorageCleared }

// ColdSession is the snapshot checked again at a storage transition.
type ColdSession struct {
	ID, UserID, Pack              string
	Stage                         StorageStage
	Agent                         AgentKind
	LastActivityAt                int64
	LeaseEpoch                    int64 // Last lease epoch used for real work.
	TranscriptBytes, LastEventSeq int64
	RestoreDelay, DailyRetryAt    int64
}

// PackSubpath retains both transcript and batch counters.
type PackSubpath struct {
	TranscriptSubpath
	BatchEpoch, LastBatchSeq int64
}

// PackEntry retains the source UUID used to reconcile inputs after lease loss.
type PackEntry struct {
	TranscriptEntry
	SourceUUID string
}

// ColdEvent is a replacement for the payload of an existing view row.
type ColdEvent struct {
	Seq      int64
	OldBytes int
	Payload  []byte
}

type ColdStorageJob struct {
	FinishedAt int64
	InProgress bool
}

type ColdStorageOps interface {
	// ClearColdAttachmentBatch retires one eligible attachment or releases
	// one batch of manifest references. An empty user ID means no work.
	ClearColdAttachmentBatch(ctx context.Context, before, now int64) (string, error)
	// ListAutoArchiveUsers returns up to limit enabled user IDs in ascending
	// order, strictly after the supplied ID. An empty cursor starts the scan.
	ListAutoArchiveUsers(ctx context.Context, after string, limit int) ([]string, error)
	// ListAutoArchiveCandidates pages by descending activity time and id,
	// returning at most MaxSessionBatch sessions for the given user.
	ListAutoArchiveCandidates(ctx context.Context, userID string, now int64, after *SessionCursor) ([]SessionCursor, error)
	// AutoArchiveSessions rechecks eligibility and archives up to
	// MaxSessionBatch candidates in one transaction.
	AutoArchiveSessions(ctx context.Context, userID string, now int64, ids []string) error
	ListColdCandidates(ctx context.Context, stage StorageStage, before int64, after *SessionCursor, limit int) ([]ColdSession, error)
	ListColdPruning(ctx context.Context, limit int) ([]ColdSession, error)
	ListSessionRestores(ctx context.Context, now int64, limit int) ([]ColdSession, error)
	ReadPackSubpaths(ctx context.Context, id string) ([]PackSubpath, error)
	ReadPackEntries(ctx context.Context, id string, page TranscriptPageRequest) ([]PackEntry, error)
	PackSession(ctx context.Context, snapshot ColdSession, key LibraryObjectKey, size, now int64, pruneLater bool) (bool, error)
	PruneSessionPack(ctx context.Context, snapshot ColdSession, discardRestore bool) (done bool, err error)
	RewriteColdView(ctx context.Context, snapshot ColdSession, events []ColdEvent) (bool, error)
	ClearSessionPack(ctx context.Context, snapshot ColdSession, key LibraryObjectKey, size, now int64, paths []PackSubpath) (bool, error)
	// A non-nil finalPaths requests validation and activation in this batch.
	RestoreSessionPack(ctx context.Context, snapshot ColdSession, entries []PackEntry, finalPaths []PackSubpath, now int64) (bool, error)
	BreakSessionPack(ctx context.Context, snapshot ColdSession, now int64) (bool, error)
	DeferColdCandidate(ctx context.Context, snapshot ColdSession, until int64) error
	RetrySessionPack(ctx context.Context, snapshot ColdSession, after, delay int64) error
	ColdStorageJob(ctx context.Context) (ColdStorageJob, error)
	BeginColdStorage(ctx context.Context) error
	FinishColdStorage(ctx context.Context, now int64) error
}
