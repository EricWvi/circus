package ledgersnap

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"os"
	"strings"
	"time"
	"unicode/utf8"

	circusv1 "github.com/EricWvi/circus/gen/go/circus/v1"
	"github.com/EricWvi/circus/internal/daemon/workspace"
	"github.com/EricWvi/circus/internal/ledger/snapshot"
	"golang.org/x/sys/unix"
)

const (
	// MaxCalls bounds the ledger calls running at once on a daemon.
	MaxCalls = 2
	// StagingTTL is how long staging must be untouched before background
	// maintenance can remove it.
	StagingTTL = time.Hour
	// maxChunkBytes and maxChunkFiles bound one prepare_ledger chunk, and
	// the edits of one rebase_ledger.
	maxChunkBytes = 8 << 20
	maxChunkFiles = 4096
	// maxDetailBytes bounds error_detail and a problem's message.
	maxDetailBytes = 1024
	// maxProblems bounds CollectLedgerResult.problems.
	maxProblems = 1024

	manifestsDir = ".manifests"
	stagingDir   = ".snapshot-staging"
)

type errorCode = circusv1.LedgerSnapshotError

const (
	errInvalidRequest   = circusv1.LedgerSnapshotError_LEDGER_SNAPSHOT_ERROR_INVALID_REQUEST
	errStateDirUnknown  = circusv1.LedgerSnapshotError_LEDGER_SNAPSHOT_ERROR_STATE_DIR_UNKNOWN
	errUnsupportedOS    = circusv1.LedgerSnapshotError_LEDGER_SNAPSHOT_ERROR_UNSUPPORTED_OS
	errPathConflict     = circusv1.LedgerSnapshotError_LEDGER_SNAPSHOT_ERROR_PATH_CONFLICT
	errPermissionDenied = circusv1.LedgerSnapshotError_LEDGER_SNAPSHOT_ERROR_PERMISSION_DENIED
	errNoSpace          = circusv1.LedgerSnapshotError_LEDGER_SNAPSHOT_ERROR_NO_SPACE
	errAbsent           = circusv1.LedgerSnapshotError_LEDGER_SNAPSHOT_ERROR_ABSENT
	errStale            = circusv1.LedgerSnapshotError_LEDGER_SNAPSHOT_ERROR_STALE
	errBusy             = circusv1.LedgerSnapshotError_LEDGER_SNAPSHOT_ERROR_BUSY
	errNotOwned         = circusv1.LedgerSnapshotError_LEDGER_SNAPSHOT_ERROR_NOT_OWNED
	errCrossDevice      = circusv1.LedgerSnapshotError_LEDGER_SNAPSHOT_ERROR_CROSS_DEVICE
	errWorkRootMissing  = circusv1.LedgerSnapshotError_LEDGER_SNAPSHOT_ERROR_WORK_ROOT_MISSING
	errIO               = circusv1.LedgerSnapshotError_LEDGER_SNAPSHOT_ERROR_IO
)

// Options configures the ledger tools. Zero values use the host.
type Options struct {
	// Home overrides the daemon user's home directory.
	Home string
	// Root overrides the daemon snapshot state directory, <state>/circus/snapshots.
	Root string
	// Logger receives diagnostics.
	Logger *slog.Logger
}

// Tool is one ledger device call; it satisfies daemon.Tool.
type Tool interface {
	Name() string
	Run(ctx context.Context, call *circusv1.DeviceCall) (*circusv1.DeviceResult, error)
}

// Service holds what the four ledger tools share: the call slots.
type Service struct {
	opts    Options
	slots   chan struct{}
	cleanup stagingCleanup
	// afterApply, for tests, runs between a rebase's edits and its rebuild.
	afterApply func()
	// beforeEdit, for tests, runs after an edit's file was checked again
	// and before the edit is applied.
	beforeEdit func(path string)
	// Hooks exercise layout changes during installation and removal.
	beforeInstall, beforeRemove, beforeRename func()
}

// New constructs the ledger tools' shared state.
func New(opts Options) *Service {
	if opts.Logger == nil {
		opts.Logger = slog.Default()
	}
	return &Service{opts: opts, slots: make(chan struct{}, MaxCalls)}
}

// Tools returns prepare_ledger, collect_ledger, rebase_ledger and
// remove_ledger.
func (s *Service) Tools() []Tool {
	return []Tool{&prepareTool{s}, &collectTool{s}, &rebaseTool{s}, &removeTool{s}}
}

// failure is a FAILED outcome's error and detail.
type failure struct {
	code   errorCode
	detail string
}

func fail(code errorCode, format string, args ...any) *failure {
	return &failure{code: code, detail: clip(fmt.Sprintf(format, args...))}
}

// clip bounds s to maxDetailBytes of valid UTF-8.
func clip(s string) string {
	s = strings.ToValidUTF8(s, "�")
	if len(s) <= maxDetailBytes {
		return s
	}
	cut := maxDetailBytes
	for cut > 0 && !utf8.RuneStart(s[cut]) {
		cut--
	}
	return s[:cut]
}

// fsFailure classifies a file system error of step.
func fsFailure(step string, err error) *failure {
	code := errIO
	switch {
	case errors.Is(err, errMemoryPathOwned):
		code = errNotOwned
	case errors.Is(err, workspace.ErrLockBusy):
		code = errBusy
	case errors.Is(err, unix.EXDEV):
		code = errCrossDevice
	case errors.Is(err, unix.ENOSPC), errors.Is(err, unix.EDQUOT):
		code = errNoSpace
	case errors.Is(err, unix.EACCES), errors.Is(err, unix.EPERM):
		code = errPermissionDenied
	case errors.Is(err, unix.ELOOP), errors.Is(err, unix.ENOTDIR), errors.Is(err, unix.EISDIR), errors.Is(err, errIdentityChanged):
		code = errPathConflict
	}
	return fail(code, "%s: %v", step, err)
}

func codeText(code errorCode) string {
	return strings.ToLower(strings.ReplaceAll(strings.TrimPrefix(code.String(), "LEDGER_SNAPSHOT_ERROR_"), "_", " "))
}

const (
	chunkStateName = "chunk.json"
	oldName        = "old"
	clockName      = "clock"
	tmpName        = "edit"
	asideName      = "aside"
)

func pathsName(n uint32) string { return fmt.Sprintf("paths.%d", n) }

// chunkState records the last accepted chunk.
type chunkState struct {
	BaseCommit string `json:"base_commit"`
	Chunk      uint32 `json:"chunk"`
	Reset      bool   `json:"reset"`
}

func readSmall(dir *os.File, name string, limit int64) ([]byte, error) {
	fd, err := unix.Openat(int(dir.Fd()), name, unix.O_RDONLY|unix.O_NOFOLLOW|unix.O_NONBLOCK|unix.O_CLOEXEC, 0)
	if err != nil {
		return nil, err
	}
	f := os.NewFile(uintptr(fd), name)
	defer f.Close()
	var st unix.Stat_t
	if err := unix.Fstat(fd, &st); err != nil {
		return nil, err
	}
	if st.Mode&unix.S_IFMT != unix.S_IFREG {
		return nil, unix.EINVAL
	}
	if err := snapshot.CheckMount(int(dir.Fd()), fd, ""); err != nil {
		return nil, err
	}
	data, err := io.ReadAll(io.LimitReader(f, limit+1))
	if err == nil && int64(len(data)) > limit {
		err = fmt.Errorf("%s is larger than %d bytes", name, limit)
	}
	return data, err
}

func readChunkState(staging *os.File) (*chunkState, error) {
	data, err := readSmall(staging, chunkStateName, 4096)
	if err != nil {
		return nil, err
	}
	var st chunkState
	if err := json.Unmarshal(data, &st); err != nil {
		return nil, err
	}
	return &st, nil
}

// writeRecord durably replaces a record through an exclusive temporary file.
func writeRecord(dir *os.File, name string, data []byte) error {
	var suffix [16]byte
	_, _ = rand.Read(suffix[:])
	dirFd, tmp := int(dir.Fd()), ".record-"+hex.EncodeToString(suffix[:])
	fd, err := unix.Openat(dirFd, tmp, unix.O_WRONLY|unix.O_CREAT|unix.O_EXCL|unix.O_NOFOLLOW|unix.O_CLOEXEC, 0o600)
	if err != nil {
		return err
	}
	defer unix.Unlinkat(dirFd, tmp, 0) //nolint:errcheck // removed by rename on success
	f := os.NewFile(uintptr(fd), tmp)
	_, err = f.Write(data)
	if err = errors.Join(err, f.Sync(), f.Close()); err != nil {
		return err
	}
	if err := unix.Renameat(dirFd, tmp, dirFd, name); err != nil {
		return err
	}
	return snapshot.SyncDir(dirFd)
}

func writeChunkState(staging *os.File, st chunkState) error {
	data, err := json.Marshal(st)
	if err != nil {
		return err
	}
	return writeRecord(staging, chunkStateName, data)
}

// writeChunkFiles records the requested paths and hashes for install.
func writeChunkFiles(staging *os.File, chunk uint32, files []chunkFile) error {
	data, err := json.Marshal(files)
	if err != nil {
		return err
	}
	return writeRecord(staging, pathsName(chunk), data)
}

type chunkFile struct {
	Path string
	Hash string
	Size int
}

// maxChunkRecordBytes bounds the escaped paths, hashes and sizes.
const maxChunkRecordBytes = maxChunkFiles * (2*snapshot.MaxPathBytes + 128)

func readChunkFiles(staging *os.File, chunk uint32) ([]chunkFile, error) {
	data, err := readSmall(staging, pathsName(chunk), maxChunkRecordBytes)
	if err != nil {
		return nil, err
	}
	var files []chunkFile
	return files, json.Unmarshal(data, &files)
}

func textResult(text string, isError bool) *circusv1.ToolOutput {
	text = strings.NewReplacer("\n", `
`, "\r", ``).Replace(text)
	return &circusv1.ToolOutput{IsError: isError, Content: []*circusv1.ContentBlock{{Block: &circusv1.ContentBlock_Text{Text: text}}}}
}
