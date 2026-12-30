package library

import (
	"bytes"
	"context"
	"errors"
	"io"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"

	pb "github.com/EricWvi/circus/gen/go/circus/v1"
	"github.com/EricWvi/circus/internal/store"
	"github.com/EricWvi/circus/internal/testutil/wait"
	"github.com/EricWvi/circus/internal/wire"
	"golang.org/x/sys/unix"
)

func takeOrder(dir, path string) *pb.AttachmentTransfer {
	return &pb.AttachmentTransfer{TransferId: "take", SessionId: "session", Cwd: dir, Op: &pb.AttachmentTransfer_TakeFile_{TakeFile: &pb.AttachmentTransfer_TakeFile{Path: path}}}
}

func TestTakeFilePaths(t *testing.T) {
	dir, err := filepath.EvalSymlinks(t.TempDir())
	must(t, err)
	root := dir + "/work"
	must(t, os.Mkdir(root, 0700))
	must(t, os.WriteFile(dir+"/outside", []byte("content"), 0600))
	must(t, os.Symlink("../outside", root+"/alias"))
	must(t, os.Symlink("..", root+"/parent"))
	must(t, os.Symlink("loop", root+"/loop"))
	must(t, unix.Mkfifo(root+"/pipe", 0600))
	must(t, os.WriteFile(root+"/empty", nil, 0600))
	must(t, os.WriteFile(root+"/big", nil, 0600))
	must(t, os.Truncate(root+"/big", store.MaxLibraryFileBytes+1))
	d := newTestDevice(t, wire.DefaultMaxFragmentBytes)
	d.readers.StateDir = dir
	files := map[string]string{"alias": "content", "parent/outside": "content", dir + "/outside": "content", "empty": ""}
	if runtime.GOOS == "linux" {
		proc, err := os.ReadFile("/proc/version")
		must(t, err)
		files["/proc/version"] = string(proc)
	}
	for path, want := range files {
		d.Start(takeOrder(root, path))
		var got bytes.Buffer
		var began bool
		result := d.exchange(func(r *pb.AttachmentTransferRequest) *pb.AttachmentTransferReply {
			if b := r.GetBeginUpload(); b != nil {
				if began || b.Kind != pb.LibraryItem_KIND_FILE || b.FileCount != 1 || b.TotalBytes != int64(len(want)) {
					t.Fatal(b)
				}
				began = true
			} else if c := r.GetWriteChunk(); c != nil && began && c.Offset == int64(got.Len()) && c.Path == "" {
				got.Write(c.Data)
			} else {
				t.Fatalf("unexpected request %v", r)
			}
			return okReply()
		})
		if result.GetTaken() == nil || !began || got.String() != want {
			t.Fatalf("%s: %v, %q", path, result, got.String())
		}
	}
	for path, code := range map[string]pb.AttachmentDeviceError_Code{
		"": pb.AttachmentDeviceError_CODE_NOT_REGULAR, "/": pb.AttachmentDeviceError_CODE_NOT_REGULAR,
		"pipe": pb.AttachmentDeviceError_CODE_NOT_REGULAR, "/dev/null": pb.AttachmentDeviceError_CODE_NOT_REGULAR,
		"loop": pb.AttachmentDeviceError_CODE_NOT_FOUND, "missing": pb.AttachmentDeviceError_CODE_NOT_FOUND,
		"alias/child": pb.AttachmentDeviceError_CODE_NOT_FOUND, "big": pb.AttachmentDeviceError_CODE_TOO_LARGE,
		"../outside": pb.AttachmentDeviceError_CODE_INVALID, "//tmp": pb.AttachmentDeviceError_CODE_INVALID,
		"./alias": pb.AttachmentDeviceError_CODE_INVALID, strings.Repeat("f", 4097): pb.AttachmentDeviceError_CODE_INVALID,
	} {
		d.Start(takeOrder(root, path))
		if got := wait.Recv(t, d.messages).GetAttachmentTransferResult(); got.GetError().GetCode() != code {
			t.Fatalf("%.40s: %v, want %v", path, got, code)
		}
	}
}

func TestTakeFileChanged(t *testing.T) {
	dir, err := filepath.EvalSymlinks(t.TempDir())
	must(t, err)
	d := newTestDevice(t, wire.DefaultMaxFragmentBytes)
	name := dir + "/file"
	for _, mode := range []string{"shrink", "grow", "mtime"} {
		must(t, os.WriteFile(name, make([]byte, wire.LibraryChunkBytes+1), 0600))
		d.Start(takeOrder(dir, "file"))
		changed := false
		result := d.exchange(func(r *pb.AttachmentTransferRequest) *pb.AttachmentTransferReply {
			if c := r.GetWriteChunk(); c != nil && c.Offset == 0 {
				changed = true
				switch mode {
				case "shrink":
					must(t, os.Truncate(name, 1))
				case "grow":
					must(t, os.Truncate(name, wire.LibraryChunkBytes+2))
				case "mtime":
					must(t, os.Chtimes(name, time.Unix(100, 0), time.Unix(100, 0)))
				}
			}
			return okReply()
		})
		if !changed || result.GetError().GetCode() != pb.AttachmentDeviceError_CODE_CHANGED {
			t.Fatalf("%s: %v", mode, result)
		}
	}
}

func TestTakeFileSharesTransferSlots(t *testing.T) {
	dir, err := filepath.EvalSymlinks(t.TempDir())
	must(t, err)
	must(t, os.WriteFile(dir+"/data", nil, 0600))
	must(t, os.Truncate(dir+"/data", store.MaxLibraryFileBytes))
	d := newTestDevice(t, wire.DefaultMaxFragmentBytes)
	d.Start(takeOrder(dir, "data"))
	if r := wait.Recv(t, d.messages).GetAttachmentTransferRequest(); r.GetBeginUpload().GetTotalBytes() != store.MaxLibraryFileBytes {
		t.Fatal(r)
	}
	second := takeOrder(dir, "data")
	second.TransferId = "second"
	d.Start(second)
	errorCode(t, wait.Recv(t, d.messages).GetAttachmentTransferResult(), pb.AttachmentDeviceError_CODE_BUSY)

	worker := fileOrder(dir)
	d.Start(worker)
	if r := wait.Recv(t, d.messages).GetAttachmentTransferRequest(); r.GetReadChunk() == nil || r.TransferId != worker.TransferId {
		t.Fatal(r)
	}
	third := fileOrder(dir)
	third.TransferId = "third"
	d.Start(third)
	errorCode(t, wait.Recv(t, d.messages).GetAttachmentTransferResult(), pb.AttachmentDeviceError_CODE_BUSY)
	for _, id := range []string{"take", worker.TransferId} {
		d.Cancel(id)
		if got := wait.Recv(t, d.messages).GetAttachmentTransferResult(); got.GetTransferId() != id || got.GetError().GetCode() != pb.AttachmentDeviceError_CODE_CANCELED {
			t.Fatal(got)
		}
	}
}

// Hold two operations past link shutdown as a blocked filesystem call
// would. Only their return can free the device-wide reader slots.
func TestTakeFileReadersAcrossConnections(t *testing.T) {
	dir, err := filepath.EvalSymlinks(t.TempDir())
	must(t, err)
	must(t, os.WriteFile(dir+"/file", nil, 0600))
	current := newTestDevice(t, wire.DefaultMaxFragmentBytes)
	var releases []func()
	for range 2 {
		old := openTestDevice(t, wire.DefaultMaxFragmentBytes)
		old.readers = current.readers
		entered, release := make(chan struct{}), make(chan struct{})
		send := old.send
		old.send = func(ctx context.Context, m *pb.DaemonUplink) error {
			if m.GetAttachmentTransferRequest() != nil {
				close(entered)
				select {
				case <-release:
				case <-t.Context().Done():
				}
				return ctx.Err()
			}
			return send(ctx, m)
		}
		old.Start(takeOrder(dir, "file"))
		wait.Recv(t, entered)
		old.Close()
		releases = append(releases, func() {
			close(release)
			errorCode(t, wait.Recv(t, old.messages).GetAttachmentTransferResult(), pb.AttachmentDeviceError_CODE_CANCELED)
		})
	}
	current.Start(takeOrder(dir, "file"))
	errorCode(t, wait.Recv(t, current.messages).GetAttachmentTransferResult(), pb.AttachmentDeviceError_CODE_BUSY)
	releases[0]()
	current.Start(takeOrder(dir, "file"))
	got := current.exchange(func(r *pb.AttachmentTransferRequest) *pb.AttachmentTransferReply {
		if r.GetBeginUpload() == nil {
			t.Fatal(r)
		}
		return okReply()
	})
	if got.GetTaken() == nil {
		t.Fatal(got)
	}
	releases[1]()
}

func TestVirtualFileSnapshot(t *testing.T) {
	dir, err := filepath.EvalSymlinks(t.TempDir())
	must(t, err)
	state := dir + "/state"
	must(t, os.Mkdir(state, 0700))
	input, err := os.Create(dir + "/source")
	must(t, err)
	defer input.Close()
	op := &operation{ctx: t.Context(), Link: &Link{readers: &FileReaders{StateDir: state}}}
	const limit = 64 << 20
	must(t, input.Truncate(limit))
	out, err := op.snapshotVirtual(input)
	must(t, err)
	defer out.Close()
	if filepath.Dir(out.Name()) != state {
		t.Fatalf("snapshot outside daemon state: %s", out.Name())
	}
	empty := func() {
		t.Helper()
		files, err := os.ReadDir(state)
		must(t, err)
		if len(files) != 0 {
			t.Fatalf("snapshot left behind: %v", files)
		}
	}
	empty()
	info, err := out.Stat()
	must(t, err)
	offset, err := out.Seek(0, io.SeekCurrent)
	must(t, err)
	if info.Size() != limit || offset != 0 {
		t.Fatalf("snapshot length %d, offset %d", info.Size(), offset)
	}
	must(t, input.Truncate(limit+1))
	_, err = input.Seek(0, io.SeekStart)
	must(t, err)
	if snapshot, err := op.snapshotVirtual(input); snapshot != nil || err == nil || deviceError(err).GetCode() != pb.AttachmentDeviceError_CODE_TOO_LARGE {
		t.Fatalf("oversize: %v, %v", snapshot, err)
	}
	empty()
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	op.ctx = ctx
	if snapshot, err := op.snapshotVirtual(input); snapshot != nil || !errors.Is(err, context.Canceled) {
		t.Fatalf("canceled: %v, %v", snapshot, err)
	}
	empty()
}
