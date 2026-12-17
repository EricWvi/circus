package store

import (
	"context"
	"encoding/hex"
	"errors"
	"fmt"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"
)

const (
	DefaultUserStorageQuota int64 = 20 << 30
	MaxLibraryFileBytes     int64 = 2 << 30
	MaxLibraryFiles               = 10000
	MaxLibraryItems               = 10000
	MaxLibraryPageSize            = 1000
	MaxLibraryUploads             = 4
	MaxLibraryPathBytes           = 1024
	MaxLibraryNameBytes           = 255
)

const (
	LibraryUploadIdle  = time.Hour
	LibraryObjectGrace = 10 * time.Minute
)

var (
	ErrLibraryUploadCommitted = errors.New("Library upload is already committed")
	ErrLibraryUploadLimit     = fmt.Errorf("%w: too many pending Library uploads", ErrLimit)
	ErrLibraryItemLimit       = fmt.Errorf("%w: too many Library items", ErrLimit)
	ErrDiskFull               = errors.New("server storage is full")
)

type StorageUsage struct {
	SessionBytes, AttachmentBytes, FileBytes, UploadBytes int64
}

func (u StorageUsage) Total() int64 {
	return u.SessionBytes + u.AttachmentBytes + u.FileBytes + u.UploadBytes
}

type LibraryKind string

const (
	LibraryFile   LibraryKind = "file"
	LibraryFolder LibraryKind = "folder"
)

type LibraryEncoding string

const (
	LibraryRaw  LibraryEncoding = "raw"
	LibraryZstd LibraryEncoding = "zstd"
)

type LibraryObjectKey struct{ UserID, SHA256 string }

type LibraryObject struct {
	LibraryObjectKey
	Size, StoredSize int64
	Encoding         LibraryEncoding
}

type AttachmentVersion struct {
	Version         uint32
	Size, CreatedAt int64
	FileCount       int
}

type LibraryItem struct {
	Source                   string
	Version, LatestVersion   uint32
	ClearedAt                int64
	Versions                 []AttachmentVersion
	ID, Name, UserID, SHA256 string
	// SourceSessionID is empty for browser uploads and survives session deletion.
	SourceSessionID string
	Kind            LibraryKind
	Size, CreatedAt int64
	FileCount       int
}

// LibraryFileSpec declares a file's original byte count.
type LibraryFileSpec struct {
	Path string
	Size int64
}

type LibraryUpload struct {
	AttachmentSessionID *string
	ID, UserID, Name    string
	ExpiresAt           int64
	Files               []LibraryFileSpec
}

// LibraryLinkUpload reserves storage for a daemon transfer. The ID is its transfer ID.
// The lease fields allow reservations to expire if the session loses its lease.
type LibraryLinkUpload struct {
	AttachmentID                string
	ID, UserID, SessionID, Name string
	Epoch, Size                 int64
	Count                       int
	File                        bool
}

const LibraryLinkUploadIdle = time.Minute

// LibraryUploadRequest identifies an admitted PUT until the last of its
// database and object-store work is done.
type LibraryUploadRequest struct {
	ID, UserID, UploadID, Path string
	Size                       int64
}

type LibraryEntry struct {
	SHA256    string
	Path      string
	Size      int64
	FileCount int
	Directory bool
}

type LibraryDownload struct {
	Path string
	LibraryObject
}

type LibrarySession struct {
	StorageStage                                     StorageStage
	ID, ProjectID, Title                             string
	TranscriptBytes, AttachmentBytes, LastActivityAt int64
}

type LibraryCursor struct {
	Value int64
	ID    string
}

// MissingLibraryFile reports the first missing path in binary order.
type MissingLibraryFile struct{ Path string }

func (e *MissingLibraryFile) Error() string { return fmt.Sprintf("missing file %q", e.Path) }

// LibraryOps owns Library metadata, storage accounting and the durable
// deletion queue. The service serializes Stage through publication and
// Queue through physical deletion for each object key.
type LibraryOps interface {
	CheckAttachmentQuota(ctx context.Context, userID, sessionID string, size, quota, now int64) error
	CreateAttachmentFile(ctx context.Context, sessionID string, item LibraryItem, quota int64) (LibraryItem, error)
	GetAttachment(ctx context.Context, userID, sessionID, id string, version uint32) (LibraryItem, error)
	ListAttachments(ctx context.Context, userID, sessionID string, after *LibraryCursor, limit int) ([]LibraryItem, error)
	CopyAttachment(ctx context.Context, copy AttachmentCopy) (LibraryItem, error)
	CheckLibraryLinkFence(context.Context, Fence, string) error
	CreateLibraryLinkUpload(context.Context, LibraryLinkUpload, int64, int64) error
	TouchLibraryLinkUpload(context.Context, LibraryLinkUpload, []LibraryFileSpec, bool, int64) error
	SetLibraryLinkUploadFile(context.Context, LibraryLinkUpload, string, string, int64, int64) error
	CommitLibraryLinkUpload(context.Context, LibraryLinkUpload, string, int64) (LibraryItem, error)
	AbortLibraryLinkUpload(context.Context, LibraryLinkUpload, int64) error
	ReapLibraryLinkUpload(context.Context, int64, bool) (id, userID string, err error)
	GetStorageUsage(ctx context.Context, userID string, now int64) (StorageUsage, error)
	CheckLibraryFileQuota(ctx context.Context, userID string, size, quota, now int64) error
	StageLibraryObject(ctx context.Context, object LibraryObject, now int64) (ready bool, err error)
	GetLibraryObject(ctx context.Context, key LibraryObjectKey) (LibraryObject, error)
	CreateLibraryFile(ctx context.Context, item LibraryItem, quota int64) error
	GetLibraryItem(ctx context.Context, userID, id string) (LibraryItem, error)
	ListLibraryItems(ctx context.Context, userID string, after *LibraryCursor, limit int) ([]LibraryItem, error)
	RenameLibraryItem(ctx context.Context, userID, id, name string) (LibraryItem, error)
	DeleteLibraryItem(ctx context.Context, userID, id string, now int64) (int64, error)
	ListLibraryEntries(ctx context.Context, userID, id, directory, after string, limit int) ([]LibraryEntry, error)
	GetLibraryDownload(ctx context.Context, userID, id, path string) (LibraryItem, LibraryDownload, error)
	ListLibraryDownloads(ctx context.Context, userID, id string) (LibraryItem, []LibraryDownload, error)
	CreateLibraryUpload(ctx context.Context, upload LibraryUpload, quota, now int64) error
	CheckLibraryUploadFile(ctx context.Context, userID, id, path string, size, now int64) error
	BeginLibraryUploadFile(ctx context.Context, request LibraryUploadRequest, now int64) error
	FinishLibraryUploadFile(ctx context.Context, requestID string, now int64) error
	ClearLibraryUploadRequests(ctx context.Context) error
	SetLibraryUploadFile(ctx context.Context, userID, id, path, hash string, size, now int64) error
	CommitLibraryUpload(ctx context.Context, userID, id, itemID string, now int64) (LibraryItem, error)
	AbortLibraryUpload(ctx context.Context, userID, id string, now int64) (int64, error)
	ExpireLibraryUpload(ctx context.Context, now int64) (string, error)
	PurgeLibraryItems(ctx context.Context, limit int) (int, error)
	ListUnusedLibraryObjects(ctx context.Context, through int64, limit int) ([]LibraryObjectKey, error)
	QueueLibraryObjectDeletion(ctx context.Context, key LibraryObjectKey, through int64) error
	ListLibraryObjectDeletions(ctx context.Context, now int64, limit int) ([]LibraryObjectKey, error)
	HasLibraryObjectDeletion(ctx context.Context, key LibraryObjectKey) (bool, error)
	FinishLibraryObjectDeletion(ctx context.Context, key LibraryObjectKey) error
	RetryLibraryObjectDeletion(ctx context.Context, key LibraryObjectKey, at int64) error
	ListLibrarySessions(ctx context.Context, userID string, after *LibraryCursor, limit int) ([]LibrarySession, error)
}

func CheckLibraryName(name string) error {
	if name == "" || len(name) > MaxLibraryNameBytes || !utf8.ValidString(name) ||
		strings.ContainsRune(name, '/') || strings.ContainsFunc(name, unicode.IsControl) {
		return fmt.Errorf("%w: name must be 1–255 UTF-8 bytes without slashes or control characters", ErrInvalid)
	}
	return nil
}

func CheckLibraryPath(path string) error {
	if len(path) > MaxLibraryPathBytes {
		return fmt.Errorf("%w: path exceeds 1024 bytes", ErrInvalid)
	}
	for segment := range strings.SplitSeq(path, "/") {
		if CheckLibraryName(segment) != nil || segment == "." || segment == ".." {
			return fmt.Errorf("%w: path must contain valid relative segments", ErrInvalid)
		}
	}
	return nil
}

func CheckLibraryID(id, prefix string) error {
	if !strings.HasPrefix(id, prefix) || len(id) == len(prefix) || len(id) > MaxIDBytes ||
		strings.ContainsFunc(id[len(prefix):], func(r rune) bool {
			return !(r >= 'a' && r <= 'z' || r >= 'A' && r <= 'Z' || r >= '0' && r <= '9' || r == '_' || r == '-')
		}) {
		return fmt.Errorf("%w: invalid %s id", ErrInvalid, strings.TrimSuffix(prefix, "_"))
	}
	return nil
}

func (k LibraryObjectKey) Valid() bool {
	if CheckID("user id", k.UserID) != nil || k.UserID == "." || k.UserID == ".." ||
		strings.ContainsAny(k.UserID, "/\\\x00:") || len(k.SHA256) != 64 || k.SHA256 != strings.ToLower(k.SHA256) {
		return false
	}
	_, err := hex.DecodeString(k.SHA256)
	return err == nil
}

// CheckLibraryFiles returns the total and, on error, the offending index.
// Checking each ancestor against the complete path set catches a conflict
// regardless of input order or other paths sorted between the pair.
func CheckLibraryFiles(files []LibraryFileSpec) (int64, int, error) {
	if len(files) == 0 || len(files) > MaxLibraryFiles {
		return 0, -1, fmt.Errorf("%w: a folder must contain 1–10000 files", ErrInvalid)
	}
	paths := make(map[string]struct{}, len(files))
	var total int64
	for i, f := range files {
		if err := CheckLibraryPath(f.Path); err != nil {
			return 0, i, err
		}
		if f.Size < 0 || f.Size > MaxLibraryFileBytes {
			return 0, i, fmt.Errorf("%w: file size must be between 0 and 2 GiB", ErrInvalid)
		}
		if _, exists := paths[f.Path]; exists {
			return 0, i, fmt.Errorf("%w: duplicate path", ErrInvalid)
		}
		paths[f.Path] = struct{}{}
		total += f.Size
	}
	for i, f := range files {
		for j := 0; j < len(f.Path); j++ {
			if f.Path[j] == '/' {
				if _, exists := paths[f.Path[:j]]; exists {
					return 0, i, fmt.Errorf("%w: a parent directory is declared as a file", ErrInvalid)
				}
			}
		}
	}
	return total, -1, nil
}

const (
	MaxMessageAttachments       = 10
	MaxSessionAttachments       = 1000
	MaxPendingAttachments       = 100
	MaxPendingAttachmentEntries = 100000
	MaxAttachmentVersions       = 100
)

var (
	ErrPendingAttachmentLimit = errors.New("pending attachment count or manifest limit reached")
	ErrAttachmentLimit        = errors.New("session attachment limit reached")
	ErrVersionLimit           = errors.New("attachment version limit reached")
	ErrAttachmentCleared      = errors.New("attachment content was cleared")
	ErrAttachmentImmutable    = errors.New("user attachments cannot be updated")
	ErrInputAttachment        = errors.New("invalid, unavailable or expired message attachment")
)

type AttachmentCopy struct {
	UserID, SessionID, ID, NewID, Name, Path string
	Version                                  uint32
	Save                                     bool
	Now, Quota                               int64
}

// ContentID addresses one immutable manifest in the shared read path.
func (v LibraryItem) ContentID() string {
	if v.Version == 0 {
		return v.ID
	}
	return fmt.Sprintf("%s:%d", v.ID, v.Version)
}
