package library

import (
	"context"
	"crypto/sha256"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"syscall"
	"testing"
	"testing/synctest"
	"time"

	pb "github.com/EricWvi/circus/gen/go/circus/v1"
	"github.com/EricWvi/circus/internal/store"
	"github.com/EricWvi/circus/internal/testutil/leakcheck"
	"github.com/EricWvi/circus/internal/testutil/wait"
	"github.com/EricWvi/circus/internal/wire"
	"golang.org/x/sys/unix"
	"google.golang.org/protobuf/proto"
)

func TestMain(m *testing.M) { os.Exit(leakcheck.Run(m, leakcheck.Config{})) }

func must(t *testing.T, err error) {
	t.Helper()
	if err != nil {
		t.Fatal(err)
	}
}

func walkUpload(ctx context.Context, cwd, path string) (*uploadPlan, error) {
	return (&operation{ctx: ctx}).walkUpload(cwd, path)
}

type testDevice struct {
	t *testing.T
	*Link
	messages chan *pb.DaemonUplink
}

func newTestDevice(t *testing.T, frame int) *testDevice {
	t.Helper()
	leakcheck.Track(t)
	return openTestDevice(t, frame)
}

func openTestDevice(t *testing.T, frame int) *testDevice {
	t.Helper()
	ctx, cancel := context.WithCancel(t.Context())
	p := &testDevice{t: t, messages: make(chan *pb.DaemonUplink, 4)}
	p.Link = NewLink(ctx, frame, func(ctx context.Context, m *pb.DaemonUplink) error {
		select {
		case <-ctx.Done():
			return ctx.Err()
		case p.messages <- proto.CloneOf(m):
			return nil
		}
	}, func(err error) { t.Error(err) }, &FileReaders{})
	p.disk.space = func(*os.Root) (int64, int64, error) { return 50 << 30, 100 << 30, nil }
	t.Cleanup(func() { cancel(); p.Close() })
	return p
}

func (d *testDevice) reply(r *pb.AttachmentTransferRequest, result *pb.AttachmentTransferReply) {
	result.RequestId = r.GetRequestId()
	d.Reply(result)
}

func (d *testDevice) exchange(answer func(*pb.AttachmentTransferRequest) *pb.AttachmentTransferReply) *pb.AttachmentTransferResult {
	d.t.Helper()
	for {
		m := wait.Recv(d.t, d.messages)
		if result := m.GetAttachmentTransferResult(); result != nil {
			return result
		}
		r := m.GetAttachmentTransferRequest()
		if r == nil {
			d.t.Fatalf("unexpected message %v", m)
		}
		d.reply(r, answer(r))
	}
}

func fileOrder(cwd string) *pb.AttachmentTransfer {
	return &pb.AttachmentTransfer{TransferId: "order", SessionId: "session", Cwd: cwd, Op: &pb.AttachmentTransfer_Download_{
		Download: &pb.AttachmentTransfer_Download{Version: 1, ItemId: "att_item", Kind: pb.LibraryItem_KIND_FILE, Name: "note.txt"}}}
}

func folderOrder(cwd, sub string) *pb.AttachmentTransfer {
	order := fileOrder(cwd)
	order.GetDownload().Kind = pb.LibraryItem_KIND_FOLDER
	order.GetDownload().Path = sub
	return order
}

func uploadOrder(plan *uploadPlan) *pb.AttachmentTransfer {
	return &pb.AttachmentTransfer{TransferId: "order", SessionId: "session", Cwd: filepath.Dir(plan.root), Op: &pb.AttachmentTransfer_Upload_{
		Upload: &pb.AttachmentTransfer_Upload{Path: plan.root, Name: "result", Fingerprint: plan.fingerprint}}}
}

func chunkReply(r *pb.AttachmentTransferRequest, data string) *pb.AttachmentTransferReply {
	offset, lenWanted := r.GetReadChunk().GetOffset(), int64(r.GetReadChunk().GetLength())
	start, end := min(int64(len(data)), offset), min(int64(len(data)), offset+lenWanted)
	return &pb.AttachmentTransferReply{Result: &pb.AttachmentTransferReply_Chunk_{Chunk: &pb.AttachmentTransferReply_Chunk{
		SizeBytes: int64(len(data)), Sha256: fmt.Sprintf("%x", sha256.Sum256([]byte(data))), Data: []byte(data[start:end])}}}
}

func fileEntry(name, path, content string) *pb.FolderEntry {
	return &pb.FolderEntry{Name: name, Path: path, FileCount: 1, SizeBytes: int64(len(content)),
		Sha256: fmt.Sprintf("%x", sha256.Sum256([]byte(content)))}
}

func entriesReply(entries ...*pb.FolderEntry) *pb.AttachmentTransferReply {
	return &pb.AttachmentTransferReply{Result: &pb.AttachmentTransferReply_Entries{Entries: &pb.ListFolderEntriesResponse{Entries: entries}}}
}

func okReply() *pb.AttachmentTransferReply {
	return &pb.AttachmentTransferReply{Result: &pb.AttachmentTransferReply_Ok_{Ok: &pb.AttachmentTransferReply_Ok{}}}
}

func errorCode(t *testing.T, result *pb.AttachmentTransferResult, want pb.AttachmentDeviceError_Code) {
	t.Helper()
	if got := result.GetError().GetCode(); got != want {
		t.Fatalf("result = %v, want %s", result, want)
	}
}

func TestUploadWorksWithBlockedLibraryWorkspace(t *testing.T) {
	d := newTestDevice(t, wire.DefaultMaxFragmentBytes)
	cwd := t.TempDir()
	must(t, os.WriteFile(filepath.Join(cwd, ".circus"), []byte("owned by another tool"), 0600))
	must(t, os.WriteFile(filepath.Join(cwd, "result.txt"), []byte("result"), 0600))

	scan := &pb.AttachmentTransfer{TransferId: "scan", SessionId: "session", Cwd: cwd,
		Op: &pb.AttachmentTransfer_Scan_{Scan: &pb.AttachmentTransfer_Scan{Path: "result.txt"}}}
	d.Start(scan)
	scanned := d.exchange(func(r *pb.AttachmentTransferRequest) *pb.AttachmentTransferReply {
		t.Fatalf("unexpected scan request %v", r)
		return nil
	}).GetScanned()
	if scanned.GetFingerprint() == "" {
		t.Fatal("scan could not plan the upload with .circus blocked")
	}
	d.Start(&pb.AttachmentTransfer{TransferId: "upload", SessionId: "session", Cwd: cwd,
		Op: &pb.AttachmentTransfer_Upload_{Upload: &pb.AttachmentTransfer_Upload{
			Path: "result.txt", Name: "result.txt", Fingerprint: scanned.GetFingerprint()}}})
	result := d.exchange(func(r *pb.AttachmentTransferRequest) *pb.AttachmentTransferReply {
		if write := r.GetWriteChunk(); write != nil && string(write.GetData()) != "result" {
			t.Fatalf("upload wrote %q", write.GetData())
		}
		if r.GetCommitUpload() != nil {
			return &pb.AttachmentTransferReply{Result: &pb.AttachmentTransferReply_Item{
				Item: &pb.LibraryItem{ItemId: "lib_result"}}}
		}
		return okReply()
	})
	if result.GetUploaded() == nil {
		t.Fatalf("upload with .circus blocked = %v", result)
	}
	d.Start(fileOrder(cwd))
	result = d.exchange(func(r *pb.AttachmentTransferRequest) *pb.AttachmentTransferReply {
		reply := chunkReply(r, "result")
		if r.GetReadChunk() == nil || len(reply.GetChunk().GetData()) != 0 {
			t.Fatalf("download requested content with .circus blocked: %v", r)
		}
		return reply
	})
	errorCode(t, result, pb.AttachmentDeviceError_CODE_IO)
	if !strings.Contains(result.GetError().GetMessage(), ".circus") {
		t.Fatalf("download error = %v", result.GetError())
	}
}

func TestDownloadCacheAndWorkspace(t *testing.T) {
	d := newTestDevice(t, wire.DefaultMaxFragmentBytes)
	cwd := t.TempDir()
	order := fileOrder(cwd)
	content := strings.Repeat("note\n", 50000)
	download := func(content string, wantChunks int) os.FileInfo {
		t.Helper()
		d.Start(order)
		chunks := 0
		result := d.exchange(func(r *pb.AttachmentTransferRequest) *pb.AttachmentTransferReply {
			if r.GetReadChunk() == nil {
				t.Fatalf("download request = %v", r)
			}
			reply := chunkReply(r, content)
			if len(reply.GetChunk().GetData()) != 0 {
				chunks++
			}
			return reply
		})
		target := filepath.Join(cwd, ".circus/attachments/att_item/v1/note.txt")
		if result.GetDownloaded().GetDevicePath() != target || chunks != wantChunks {
			t.Fatalf("download = %v, %d content chunks", result, chunks)
		}
		raw, err := os.ReadFile(target)
		must(t, err)
		info, err := os.Stat(target)
		must(t, err)
		if string(raw) != content || info.Mode() != 0400 {
			t.Fatalf("wrong copy (%d bytes, mode %v)", len(raw), info.Mode())
		}
		return info
	}
	before := download(content, 2)
	ws := filepath.Join(cwd, ".circus")
	for _, dir := range []string{ws, filepath.Join(ws, "local"), filepath.Join(ws, "attachments")} {
		info, err := os.Stat(dir)
		must(t, err)
		if !info.IsDir() || info.Mode().Perm() != 0700 {
			t.Fatalf("workspace directory %s = %v", dir, info.Mode())
		}
	}
	ignore := filepath.Join(ws, ".gitignore")
	must(t, os.Remove(ignore))
	if after := download(content, 0); !os.SameFile(before, after) {
		t.Fatal("cache rewrote the copy")
	}
	raw, err := os.ReadFile(ignore)
	must(t, err)
	if string(raw) != "*" {
		t.Fatalf("ignored = %q", raw)
	}
	target := filepath.Join(ws, "attachments", "att_item/v1/note.txt")
	later := before.ModTime().Add(time.Second)
	must(t, os.Chtimes(target, later, later))
	if after := download(content, 0); !os.SameFile(before, after) {
		t.Fatal("rehash discarded matching local content")
	}
	changed := "N" + content[1:]
	for _, preserve := range []bool{false, true} {
		info, err := os.Stat(target)
		must(t, err)
		mtime := info.ModTime()
		if !preserve {
			mtime = mtime.Add(time.Second)
		}
		must(t, os.Chmod(target, 0600))
		must(t, os.WriteFile(target, []byte(changed), 0600))
		must(t, os.Chtimes(target, mtime, mtime))
		download(content, 2)
	}
	download(changed, 2)
}

func TestDownloadCancelAndCorruptionRemoveStaging(t *testing.T) {
	for _, cancel := range []bool{true, false} {
		t.Run(fmt.Sprintf("cancel=%t", cancel), func(t *testing.T) {
			d := newTestDevice(t, wire.DefaultMaxFragmentBytes)
			cwd := t.TempDir()
			order := fileOrder(cwd)
			content := strings.Repeat("a", wire.LibraryChunkBytes+1)
			d.Start(order)
			r := wait.Recv(t, d.messages).GetAttachmentTransferRequest()
			d.reply(r, chunkReply(r, content))
			r = wait.Recv(t, d.messages).GetAttachmentTransferRequest()
			d.reply(r, chunkReply(r, content))
			r = wait.Recv(t, d.messages).GetAttachmentTransferRequest()
			if r.GetReadChunk().GetOffset() != wire.LibraryChunkBytes {
				t.Fatalf("second content chunk = %v", r)
			}
			cache := filepath.Join(cwd, ".circus/attachments/.cache")
			staging, err := os.ReadDir(cache)
			must(t, err)
			if len(staging) != 1 || !strings.HasSuffix(staging[0].Name(), ".tmp") {
				t.Fatalf("staging = %v", staging)
			}
			want := pb.AttachmentDeviceError_CODE_CANCELED
			if cancel {
				d.Cancel(order.GetTransferId())
			} else {
				bad := chunkReply(r, content)
				bad.GetChunk().Data[0] = 'b'
				d.reply(r, bad)
				want = pb.AttachmentDeviceError_CODE_CORRUPT
			}
			errorCode(t, wait.Recv(t, d.messages).GetAttachmentTransferResult(), want)
			left, err := os.ReadDir(cache)
			must(t, err)
			if len(left) != 0 {
				t.Fatalf("download left staging: %v", left)
			}
			if _, err := os.Lstat(filepath.Join(cwd, ".circus/attachments/att_item/v1/note.txt")); !errors.Is(err, os.ErrNotExist) {
				t.Fatalf("partial file published: %v", err)
			}
		})
	}
}

func TestDownloadPrunesOnlySelectedTree(t *testing.T) {
	d := newTestDevice(t, wire.DefaultMaxFragmentBytes)
	cwd := t.TempDir()
	root := filepath.Join(cwd, ".circus/attachments/att_item/v1/note.txt")
	must(t, os.MkdirAll(filepath.Join(root, "nested", "extra"), 0700))
	outside := filepath.Join(cwd, "outside")
	must(t, os.WriteFile(outside, []byte("outside"), 0600))
	must(t, os.Symlink(outside, filepath.Join(root, "nested", "escape")))
	must(t, os.Symlink(outside, filepath.Join(root, "nested", "note")))
	must(t, os.WriteFile(filepath.Join(root, "sibling"), []byte("sibling"), 0600))
	d.Start(folderOrder(cwd, "nested"))
	got := d.exchange(func(r *pb.AttachmentTransferRequest) *pb.AttachmentTransferReply {
		if r.GetListFolder() == nil {
			return chunkReply(r, "hello")
		}
		if r.GetListFolder().GetPath() == "" {
			return entriesReply(&pb.FolderEntry{Name: "nested", Path: "nested", Directory: true, FileCount: 1, SizeBytes: 5})
		}
		return entriesReply(fileEntry("note", "nested/note", "hello"))
	})
	if got.GetDownloaded().GetDevicePath() != filepath.Join(root, "nested") {
		t.Fatal(got)
	}
	for target, want := range map[string]string{outside: "outside", filepath.Join(root, "sibling"): "sibling", filepath.Join(root, "nested", "note"): "hello"} {
		data, err := os.ReadFile(target)
		must(t, err)
		if string(data) != want {
			t.Fatalf("%s = %q", target, data)
		}
	}
	files, err := os.ReadDir(filepath.Join(root, "nested"))
	must(t, err)
	if len(files) != 1 || files[0].Name() != "note" || !files[0].Type().IsRegular() {
		t.Fatalf("pruned layout = %v", files)
	}
}

func TestDownloadPrunesNonUTF8LocalName(t *testing.T) {
	leakcheck.Track(t)
	dir := t.TempDir()
	file := filepath.Join(dir, "bad-\xff")
	if err := os.WriteFile(file, nil, 0600); errors.Is(err, syscall.EILSEQ) {
		t.Skip("file system refuses non-UTF-8 names")
	} else {
		must(t, err)
	}
	root, err := os.OpenRoot(dir)
	must(t, err)
	defer root.Close()
	op := &operation{ctx: t.Context()}
	must(t, op.pruneDirectory(root, ".", nil, func(name string) string { return name }))
	if _, err := os.Lstat(file); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("unlisted name still present: %v", err)
	}
}

func TestDownloadCaseDistinctPaths(t *testing.T) {
	d := newTestDevice(t, wire.DefaultMaxFragmentBytes)
	cwd := t.TempDir()
	probe := filepath.Join(cwd, "Aa")
	must(t, os.Mkdir(probe, 0700))
	_, err := os.Stat(filepath.Join(cwd, "aa"))
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		t.Fatal(err)
	}
	folds := err == nil
	d.Start(folderOrder(cwd, ""))
	contentRequests := 0
	result := d.exchange(func(r *pb.AttachmentTransferRequest) *pb.AttachmentTransferReply {
		if r.GetListFolder() != nil {
			return entriesReply(fileEntry("Aa", "Aa", "Aa"), fileEntry("aa", "aa", "aa"))
		}
		reply := chunkReply(r, r.GetReadChunk().GetPath())
		if len(reply.GetChunk().GetData()) != 0 {
			contentRequests++
		}
		return reply
	})
	if folds {
		errorCode(t, result, pb.AttachmentDeviceError_CODE_NAME_CONFLICT)
		if contentRequests != 0 {
			t.Fatal("name conflict was detected after writing content")
		}
		return
	}
	if result.GetDownloaded().GetFileCount() != 2 {
		t.Fatal(result)
	}
	for _, name := range []string{"Aa", "aa"} {
		data, err := os.ReadFile(filepath.Join(result.GetDownloaded().GetDevicePath(), name))
		must(t, err)
		if string(data) != name {
			t.Fatalf("%q = %q", name, data)
		}
	}
	seen := make(map[string]bool)
	mkdir := func(name string, _ os.FileMode) error {
		key := strings.ToLower(name)
		if seen[key] {
			return os.ErrExist
		}
		seen[key] = true
		return nil
	}
	dir := downloadDir{path: "att_item", names: map[string]bool{"Aa": false, "aa": false}}
	op := &operation{ctx: t.Context()}
	if err := op.probeNames(dir, "probe", mkdir); err == nil || deviceError(err).GetCode() != pb.AttachmentDeviceError_CODE_NAME_CONFLICT {
		t.Fatalf("folding file system accepted the collision: %v", err)
	}
}

func TestDownloadDiskMarginsAndReservations(t *testing.T) {
	d := newTestDevice(t, wire.DefaultMaxFragmentBytes)
	cwd := t.TempDir()
	for _, vol := range []struct{ free, total int64 }{{1 << 30, 2 << 30}, {4 << 30, 100 << 30}} {
		d.disk.space = func(*os.Root) (int64, int64, error) { return vol.free, vol.total, nil }
		d.Start(fileOrder(cwd))
		got := d.exchange(func(r *pb.AttachmentTransferRequest) *pb.AttachmentTransferReply {
			if r.GetReadChunk().GetOffset() == 0 {
				t.Fatal("requested content without disk space")
			}
			return chunkReply(r, "note")
		})
		errorCode(t, got, pb.AttachmentDeviceError_CODE_NO_SPACE)
	}
	root, err := workspace(cwd)
	must(t, err)
	defer root.Close()
	available := int64(1<<30) + 150
	d.disk.space = func(*os.Root) (int64, int64, error) { return available, 2 << 30, nil }
	res, err := d.disk.reserve(root, 1, 100)
	must(t, err)
	defer res.close()
	if _, err := d.disk.reserve(root, 1, 100); err == nil {
		t.Fatal("double booked the same free bytes")
	}
	file, tmp, err := temporary(root, cacheDir)
	must(t, err)
	defer root.Remove(tmp)
	defer file.Close()
	must(t, res.write(file, make([]byte, 75)))
	available -= 75
	small, err := d.disk.reserve(root, 1, 50)
	must(t, err)
	small.close()
}

func TestUploadWalkRejectsSpecialFilesAndInvalidUTF8(t *testing.T) {
	leakcheck.Track(t)
	cwd := t.TempDir()
	dest := filepath.Join(cwd, "real")
	must(t, os.Mkdir(dest, 0700))
	must(t, os.WriteFile(filepath.Join(dest, "file"), []byte("bytes"), 0600))
	must(t, os.Symlink(dest, filepath.Join(cwd, "alias")))
	if p, err := walkUpload(t.Context(), cwd, "alias/file"); err != nil || p.total != 5 {
		t.Fatalf("symlinked ancestor = %v, %v", p, err)
	}
	check := func(name string, code pb.AttachmentDeviceError_Code) {
		t.Helper()
		if _, err := walkUpload(t.Context(), cwd, name); err == nil || deviceError(err).GetCode() != code {
			t.Fatalf("scan %s = %v, want %s", name, err, code)
		}
	}
	check("alias", pb.AttachmentDeviceError_CODE_NOT_REGULAR)
	for _, name := range []string{"symlink", "pipe"} {
		p := filepath.Join(dest, name)
		if name == "pipe" {
			must(t, unix.Mkfifo(p, 0600))
		} else {
			must(t, os.Symlink("file", p))
		}
		check("real", pb.AttachmentDeviceError_CODE_NOT_REGULAR)
		must(t, os.Remove(p))
	}
	t.Run("invalid UTF-8", func(t *testing.T) {
		leakcheck.Track(t)
		p := filepath.Join(dest, "bad-\xff")
		if err := os.WriteFile(p, nil, 0600); errors.Is(err, syscall.EILSEQ) {
			t.Skip("file system refuses non-UTF-8 names")
		} else {
			must(t, err)
		}
		if _, err := walkUpload(t.Context(), cwd, "real"); err == nil || deviceError(err).GetCode() != pb.AttachmentDeviceError_CODE_INVALID_NAME {
			t.Fatalf("invalid name scan = %v", err)
		}
	})
}

func TestUploadDetectsChangesBeforeAndAfterStreaming(t *testing.T) {
	for _, when := range []string{"before begin", "while reading", "second walk"} {
		t.Run(when, func(t *testing.T) {
			d := newTestDevice(t, wire.DefaultMaxFragmentBytes)
			cwd := t.TempDir()
			root := filepath.Join(cwd, "src")
			must(t, os.Mkdir(root, 0700))
			file := filepath.Join(root, "file")
			must(t, os.WriteFile(file, []byte("original"), 0600))
			plan, err := walkUpload(t.Context(), cwd, "src")
			must(t, err)
			again, err := walkUpload(t.Context(), cwd, "src")
			must(t, err)
			if again.fingerprint != plan.fingerprint {
				t.Fatal("equal scans returned different fingerprints")
			}
			if when == "before begin" {
				must(t, os.Mkdir(filepath.Join(root, "empty"), 0700))
			}
			d.Start(uploadOrder(plan))
			result := d.exchange(func(r *pb.AttachmentTransferRequest) *pb.AttachmentTransferReply {
				if when == "before begin" || r.GetCommitUpload() != nil {
					t.Fatalf("changed upload sent %v", r)
				}
				if r.GetWriteChunk() != nil {
					switch when {
					case "while reading":
						info, err := os.Stat(file)
						must(t, err)
						must(t, os.WriteFile(file, []byte("replaced"), 0600))
						must(t, os.Chtimes(file, info.ModTime(), info.ModTime()))
					case "second walk":
						must(t, os.Mkdir(filepath.Join(root, "empty"), 0700))
					}
				}
				return okReply()
			})
			errorCode(t, result, pb.AttachmentDeviceError_CODE_CHANGED)
		})
	}
}

func TestUploadDeclaresFrameSizedBatchesAndRetriesLimit(t *testing.T) {
	for _, frame := range []int{wire.DefaultMaxFragmentBytes, 2048} {
		t.Run(fmt.Sprint(frame), func(t *testing.T) {
			d := newTestDevice(t, frame)
			cwd := t.TempDir()
			root := filepath.Join(cwd, "src")
			must(t, os.Mkdir(root, 0700))
			for i := range 1001 {
				must(t, os.WriteFile(filepath.Join(root, fmt.Sprintf("file-%04d", i)), nil, 0600))
			}
			plan, err := walkUpload(t.Context(), cwd, "src")
			must(t, err)
			d.Start(uploadOrder(plan))
			req := wait.Recv(t, d.messages).GetAttachmentTransferRequest()
			if req.GetBeginUpload().GetFileCount() != 1001 {
				t.Fatal(req)
			}
			d.reply(req, &pb.AttachmentTransferReply{Result: &pb.AttachmentTransferReply_Rejected_{Rejected: &pb.AttachmentTransferReply_Rejected{Code: pb.AttachmentTransferReply_Rejected_CODE_LIMIT}}})
			retry := wait.Recv(t, d.messages).GetAttachmentTransferRequest()
			if retry.GetRequestId() == req.GetRequestId() || !proto.Equal(req.GetBeginUpload(), retry.GetBeginUpload()) {
				t.Fatalf("retry = %v", retry)
			}
			d.reply(retry, okReply())
			count, batches := 0, 0
			result := d.exchange(func(r *pb.AttachmentTransferRequest) *pb.AttachmentTransferReply {
				if r.GetCommitUpload() != nil {
					return &pb.AttachmentTransferReply{Result: &pb.AttachmentTransferReply_Item{Item: &pb.LibraryItem{ItemId: "lib_saved"}}}
				}
				files := r.GetDeclareFiles().GetFiles()
				n := proto.Size(&pb.DaemonUplink{Payload: &pb.DaemonUplink_AttachmentTransferRequest{AttachmentTransferRequest: r}})
				if len(files) == 0 || len(files) > 1000 || n > frame {
					t.Fatalf("declaration has %d files, %d bytes", len(files), n)
				}
				count += len(files)
				batches++
				return okReply()
			})
			if result.GetUploaded() == nil || count != 1001 || batches < 2 {
				t.Fatalf("upload = %v, %d files in %d batches", result, count, batches)
			}
		})
	}
}

func TestDownloadStopsOnEnded(t *testing.T) {
	d := newTestDevice(t, wire.DefaultMaxFragmentBytes)
	d.Start(fileOrder(t.TempDir()))
	r := wait.Recv(t, d.messages).GetAttachmentTransferRequest()
	d.reply(r, &pb.AttachmentTransferReply{Result: &pb.AttachmentTransferReply_Ended_{Ended: &pb.AttachmentTransferReply_Ended{}}})
	errorCode(t, wait.Recv(t, d.messages).GetAttachmentTransferResult(), pb.AttachmentDeviceError_CODE_REFUSED)
}

func TestAttachmentNameAndPath(t *testing.T) {
	d := newTestDevice(t, wire.DefaultMaxFragmentBytes)
	for _, name := range []string{"..", ".", "../escape", "a/b", ""} {
		invalid := fileOrder(t.TempDir())
		invalid.GetDownload().Name = name
		d.Start(invalid)
		errorCode(t, wait.Recv(t, d.messages).GetAttachmentTransferResult(), pb.AttachmentDeviceError_CODE_INVALID_NAME)
	}
	order := folderOrder(t.TempDir(), "dir/../escape")
	d.Start(order)
	errorCode(t, wait.Recv(t, d.messages).GetAttachmentTransferResult(), pb.AttachmentDeviceError_CODE_INVALID_NAME)
}

func TestUploadFolderDiagnostics(t *testing.T) {
	leakcheck.Track(t)
	cwd := t.TempDir()
	root := filepath.Join(cwd, "src")
	must(t, os.Mkdir(root, 0700))
	check := func(code pb.AttachmentDeviceError_Code, want string) {
		t.Helper()
		_, err := walkUpload(t.Context(), cwd, "src")
		if err == nil {
			t.Fatal("expected scan to fail")
		}
		got := deviceError(err)
		if got.Code != code || got.Message != want {
			t.Fatalf("scan = %v, want %v %q", got, code, want)
		}
	}
	empty := fmt.Sprintf("An attachment folder must contain at least one file. Folder: %q", root)
	check(pb.AttachmentDeviceError_CODE_INVALID, empty)
	must(t, os.Mkdir(filepath.Join(root, "nested"), 0700))
	check(pb.AttachmentDeviceError_CODE_INVALID, empty)
	must(t, os.WriteFile(filepath.Join(root, "nested", "bad\nname"), nil, 0600))
	check(pb.AttachmentDeviceError_CODE_INVALID_NAME, `Attachment names must be 1 to 255 UTF-8 bytes without slashes or control characters. Invalid name "bad\nname" in "nested/bad\nname"`)
}

func TestUploadLongMemberPath(t *testing.T) {
	leakcheck.Track(t)
	root := t.TempDir()
	relative := strings.Repeat(strings.Repeat("x", 126)+"/", 8) + "report.txt"
	// Build the tree relative to an open root: the absolute path exceeds
	// PATH_MAX on macOS, while the upload walk itself opens each level.
	dir, err := os.OpenRoot(root)
	must(t, err)
	defer dir.Close()
	must(t, dir.MkdirAll(filepath.Join("src", filepath.Dir(relative)), 0700))
	must(t, dir.WriteFile(filepath.Join("src", relative), nil, 0600))
	_, err = walkUpload(t.Context(), root, "src")
	if err == nil {
		t.Fatal("expected the long path to be rejected")
	}
	got := deviceError(err)
	if got.Code != pb.AttachmentDeviceError_CODE_INVALID_NAME || got.Message != fmt.Sprintf("Attachment paths are limited to 1024 bytes. Path ending: %q", relative[len(relative)-256:]) {
		t.Fatalf("long path diagnostic = %v", got)
	}
}

func TestUploadSizeLimit(t *testing.T) {
	leakcheck.Track(t)
	cwd := t.TempDir()
	f, err := os.Create(filepath.Join(cwd, "huge"))
	must(t, err)
	must(t, f.Truncate(store.MaxLibraryFileBytes+1))
	must(t, f.Close())
	_, err = walkUpload(t.Context(), cwd, "huge")
	if err == nil || deviceError(err).GetCode() != pb.AttachmentDeviceError_CODE_TOO_LARGE {
		t.Fatalf("large file scan = %v", err)
	}
	must(t, os.Remove(f.Name()))
}

func TestDownloadResumesFromFinishedFolderCopies(t *testing.T) {
	d := newTestDevice(t, wire.DefaultMaxFragmentBytes)
	order := folderOrder(t.TempDir(), "")
	for attempt := range 2 {
		var chunks []string
		d.Start(order)
		r := d.exchange(func(r *pb.AttachmentTransferRequest) *pb.AttachmentTransferReply {
			if r.GetListFolder() != nil {
				return entriesReply(fileEntry("a", "a", "a"), fileEntry("b", "b", "b"))
			}
			name := r.GetReadChunk().GetPath()
			reply := chunkReply(r, name)
			if data := reply.GetChunk().GetData(); len(data) != 0 {
				chunks = append(chunks, name)
				if attempt == 0 && name == "b" {
					data[0] = 'c'
				}
			}
			return reply
		})
		if attempt == 0 {
			errorCode(t, r, pb.AttachmentDeviceError_CODE_CORRUPT)
			if strings.Join(chunks, "") != "ab" {
				t.Fatalf("first download requested %v", chunks)
			}
		} else if r.GetDownloaded().GetFileCount() != 2 || strings.Join(chunks, "") != "b" {
			t.Fatalf("retry = %v, downloaded %v", r, chunks)
		}
	}
}

func TestUploadWalkCountLimits(t *testing.T) {
	leakcheck.Track(t)
	cwd := t.TempDir()
	must(t, os.Mkdir(filepath.Join(cwd, "subdirectory"), 0700))
	for _, counts := range []struct {
		entries, dirs int
		allowed       bool
	}{
		{maxUploadEntries - 1, maxUploadDirectories - 1, true},
		{maxUploadEntries, maxUploadDirectories - 1, false},
		{maxUploadEntries - 1, maxUploadDirectories, false},
	} {
		w := uploadWalk{operation: &operation{ctx: t.Context()}, plan: &uploadPlan{root: cwd}, dirs: counts.dirs, entries: counts.entries}
		f, err := os.Open(cwd)
		must(t, err)
		err = w.directory(f, "")
		must(t, f.Close())
		switch {
		case counts.allowed && err != nil:
			t.Fatalf("last allowed entry failed: %v", err)
		case !counts.allowed && (err == nil || deviceError(err).GetCode() != pb.AttachmentDeviceError_CODE_TOO_LARGE):
			t.Fatalf("scan exceeded entry or directory limit: %v", err)
		}
	}
}

func TestDownloadFolderWithRestrictiveUmask(t *testing.T) {
	d := newTestDevice(t, wire.DefaultMaxFragmentBytes)
	cwd := t.TempDir()
	old := unix.Umask(0777)
	defer unix.Umask(old)
	d.Start(folderOrder(cwd, ""))
	r := d.exchange(func(r *pb.AttachmentTransferRequest) *pb.AttachmentTransferReply {
		if r.GetListFolder() != nil {
			return entriesReply(fileEntry("a", "a", "a"))
		}
		return chunkReply(r, "a")
	})
	if r.GetDownloaded().GetFileCount() != 1 {
		t.Fatal(r)
	}
	info, err := os.Stat(filepath.Join(r.GetDownloaded().GetDevicePath(), "a"))
	must(t, err)
	if info.Mode().Perm() != 0400 {
		t.Fatalf("copy mode = %v", info.Mode())
	}
}

func TestFolderCacheUsesListedDigest(t *testing.T) {
	d := newTestDevice(t, wire.DefaultMaxFragmentBytes)
	order := folderOrder(t.TempDir(), "")
	for pass := range 2 {
		d.Start(order)
		result := d.exchange(func(req *pb.AttachmentTransferRequest) *pb.AttachmentTransferReply {
			if req.GetListFolder() != nil {
				return entriesReply(fileEntry("a", "a", "a"))
			}
			if pass != 0 || req.GetReadChunk().GetOffset() != 0 {
				t.Fatalf("unexpected metadata or cached content request: %v", req)
			}
			return chunkReply(req, "a")
		})
		if result.GetDownloaded().GetFileCount() != 1 {
			t.Fatal(result)
		}
	}
}

func TestUploadCommitLimitRechecksFingerprint(t *testing.T) {
	d := newTestDevice(t, wire.DefaultMaxFragmentBytes)
	cwd := t.TempDir()
	path := filepath.Join(cwd, "file")
	must(t, os.WriteFile(path, []byte("old"), 0600))
	plan, err := walkUpload(t.Context(), cwd, path)
	must(t, err)
	d.Start(uploadOrder(plan))
	commits := 0
	result := d.exchange(func(r *pb.AttachmentTransferRequest) *pb.AttachmentTransferReply {
		if r.GetCommitUpload() == nil {
			return okReply()
		}
		commits++
		if commits != 1 {
			t.Fatal("resent a stale commit")
		}
		must(t, os.WriteFile(path, []byte("new"), 0600))
		return &pb.AttachmentTransferReply{Result: &pb.AttachmentTransferReply_Rejected_{Rejected: &pb.AttachmentTransferReply_Rejected{Code: pb.AttachmentTransferReply_Rejected_CODE_LIMIT}}}
	})
	if commits != 1 {
		t.Fatalf("commit requests = %d", commits)
	}
	errorCode(t, result, pb.AttachmentDeviceError_CODE_CHANGED)
}

func TestUploadCommitLimitBacksOffBeforeRewalking(t *testing.T) {
	leakcheck.Track(t)
	synctest.Test(t, func(t *testing.T) {
		d := openTestDevice(t, wire.DefaultMaxFragmentBytes)
		cwd := t.TempDir()
		path := filepath.Join(cwd, "file")
		must(t, os.WriteFile(path, []byte("old"), 0600))
		plan, err := walkUpload(t.Context(), cwd, path)
		must(t, err)
		d.Start(uploadOrder(plan))
		delays := []time.Duration{250 * time.Millisecond, 500 * time.Millisecond, time.Second, 2 * time.Second,
			4 * time.Second, 5 * time.Second, 5 * time.Second}
		var limitedAt time.Time
		commits := 0
		result := d.exchange(func(r *pb.AttachmentTransferRequest) *pb.AttachmentTransferReply {
			if r.GetCommitUpload() == nil {
				return okReply()
			}
			if commits >= len(delays) {
				t.Fatal("resent a stale commit")
			}
			if commits > 0 && time.Since(limitedAt) != delays[commits-1] {
				t.Fatalf("commit retry waited %s, want %s", time.Since(limitedAt), delays[commits-1])
			}
			commits++
			if commits == len(delays) {
				must(t, os.WriteFile(path, []byte("changed"), 0600))
			}
			limitedAt = time.Now()
			return &pb.AttachmentTransferReply{Result: &pb.AttachmentTransferReply_Rejected_{Rejected: &pb.AttachmentTransferReply_Rejected{Code: pb.AttachmentTransferReply_Rejected_CODE_LIMIT}}}
		})
		if commits != len(delays) || time.Since(limitedAt) != delays[len(delays)-1] {
			t.Fatalf("fingerprint check after %d commits waited %s", commits, time.Since(limitedAt))
		}
		errorCode(t, result, pb.AttachmentDeviceError_CODE_CHANGED)
	})
}

func TestUploadUserLimitEndsWithoutRetry(t *testing.T) {
	d := newTestDevice(t, wire.DefaultMaxFragmentBytes)
	cwd := t.TempDir()
	must(t, os.WriteFile(filepath.Join(cwd, "file"), nil, 0600))
	plan, err := walkUpload(t.Context(), cwd, "file")
	must(t, err)
	d.Start(uploadOrder(plan))
	calls := 0
	result := d.exchange(func(req *pb.AttachmentTransferRequest) *pb.AttachmentTransferReply {
		calls++
		if calls != 1 || req.GetBeginUpload() == nil {
			t.Fatalf("request after user limit: %v", req)
		}
		return &pb.AttachmentTransferReply{Result: &pb.AttachmentTransferReply_Rejected_{Rejected: &pb.AttachmentTransferReply_Rejected{Code: pb.AttachmentTransferReply_Rejected_CODE_USER_LIMIT}}}
	})
	errorCode(t, result, pb.AttachmentDeviceError_CODE_REFUSED)
}

func TestUploadReadPermissionFailsIO(t *testing.T) {
	d := newTestDevice(t, wire.DefaultMaxFragmentBytes)
	cwd := t.TempDir()
	file := filepath.Join(cwd, "private")
	must(t, os.WriteFile(file, []byte("secret"), 0600))
	plan, err := walkUpload(t.Context(), cwd, "private")
	must(t, err)
	d.Start(uploadOrder(plan))
	r := wait.Recv(t, d.messages).GetAttachmentTransferRequest()
	if r.GetBeginUpload() == nil {
		t.Fatal(r)
	}
	must(t, os.Chmod(file, 0))
	if readable, err := os.Open(file); err == nil {
		_ = readable.Close()
		t.Skip("current user can read a file with permissions 000")
	}
	d.reply(r, okReply())
	result := wait.Recv(t, d.messages).GetAttachmentTransferResult()
	errorCode(t, result, pb.AttachmentDeviceError_CODE_IO)
	if !strings.Contains(result.GetError().GetMessage(), file) {
		t.Fatal(result)
	}
}

func TestUploadSkipsOnlySessionCircus(t *testing.T) {
	leakcheck.Track(t)
	root := t.TempDir()
	cwd := filepath.Join(root, "session")
	must(t, os.MkdirAll(filepath.Join(cwd, ".circus", "local"), 0700))
	must(t, os.Mkdir(filepath.Join(root, ".circus"), 0700))
	must(t, os.WriteFile(filepath.Join(cwd, ".circus", "local", "generated"), []byte("excluded"), 0600))
	must(t, os.WriteFile(filepath.Join(root, ".circus", "kept"), []byte("other"), 0600))
	must(t, os.WriteFile(filepath.Join(cwd, "regular"), nil, 0600))
	if _, err := walkUpload(t.Context(), cwd, root); err == nil || !strings.Contains(err.Error(), "Copy the file") {
		t.Fatalf("outside session = %v", err)
	}
	plan, err := walkUpload(t.Context(), cwd, ".")
	must(t, err)
	if len(plan.files) != 1 || plan.files[0].Path != "regular" {
		t.Fatalf("cwd files = %+v", plan.files)
	}
	plan, err = walkUpload(t.Context(), cwd, ".circus")
	must(t, err)
	if len(plan.files) != 1 || plan.files[0].Path != "local/generated" {
		t.Fatalf("workspace files = %+v", plan.files)
	}
}

func TestUploadSessionOutputs(t *testing.T) {
	for _, tc := range []struct {
		name, selected, file, member string
		kind                         pb.LibraryItem_Kind
	}{
		{"file", ".circus/local/report.pdf", ".circus/local/report.pdf", "", pb.LibraryItem_KIND_FILE},
		{"folder", ".circus/local/out/", ".circus/local/out/report.txt", "report.txt", pb.LibraryItem_KIND_FOLDER},
	} {
		t.Run(tc.name, func(t *testing.T) {
			d := newTestDevice(t, wire.DefaultMaxFragmentBytes)
			cwd := t.TempDir()
			file := filepath.Join(cwd, tc.file)
			const content = "model output"
			must(t, os.MkdirAll(filepath.Dir(file), 0700))
			must(t, os.WriteFile(file, []byte(content), 0600))
			order := &pb.AttachmentTransfer{TransferId: "scan", SessionId: "session", Cwd: cwd,
				Op: &pb.AttachmentTransfer_Scan_{Scan: &pb.AttachmentTransfer_Scan{Path: tc.selected}}}
			d.Start(order)
			scan := wait.Recv(t, d.messages).GetAttachmentTransferResult()
			info := scan.GetScanned()
			if info.GetKind() != tc.kind || info.GetFileCount() != 1 || info.GetSizeBytes() != int64(len(content)) {
				t.Fatalf("output scan = %v", scan)
			}
			d.Start(&pb.AttachmentTransfer{TransferId: "upload", SessionId: "session", Cwd: cwd,
				Op: &pb.AttachmentTransfer_Upload_{Upload: &pb.AttachmentTransfer_Upload{
					Path: tc.selected, Name: "output", Fingerprint: info.GetFingerprint()}}})
			var wrote bool
			result := d.exchange(func(r *pb.AttachmentTransferRequest) *pb.AttachmentTransferReply {
				switch {
				case r.GetBeginUpload() != nil:
					if begin := r.GetBeginUpload(); begin.GetKind() != tc.kind || begin.GetFileCount() != 1 {
						t.Fatal(r)
					}
				case r.GetDeclareFiles() != nil:
					if files := r.GetDeclareFiles().GetFiles(); len(files) != 1 || files[0].GetPath() != tc.member {
						t.Fatal(r)
					}
				case r.GetWriteChunk() != nil:
					if chunk := r.GetWriteChunk(); chunk.GetPath() != tc.member || string(chunk.GetData()) != content {
						t.Fatal(r)
					}
					wrote = true
				case r.GetCommitUpload() != nil:
					return &pb.AttachmentTransferReply{Result: &pb.AttachmentTransferReply_Item{Item: &pb.LibraryItem{ItemId: "lib_saved"}}}
				default:
					t.Fatalf("output upload request = %v", r)
				}
				return okReply()
			})
			if !wrote || result.GetUploaded() == nil {
				t.Fatalf("output upload = %v, sent content = %t", result, wrote)
			}
		})
	}
}

func noDownloadRequest(t *testing.T, d *testDevice) {
	t.Helper()
	synctest.Wait()
	select {
	case m := <-d.messages:
		t.Fatalf("unexpected download message: %v", m)
	default:
	}
}

func TestDownloadReportsProgressWhileWaitingForCopy(t *testing.T) {
	leakcheck.Track(t)
	synctest.Test(t, func(t *testing.T) {
		d := openTestDevice(t, wire.DefaultMaxFragmentBytes)
		cwd := t.TempDir()
		root, err := workspace(cwd)
		must(t, err)
		defer root.Close()
		info, err := root.Stat(".")
		must(t, err)
		id := identity(info)
		holder := &operation{Link: d.Link, ctx: t.Context()}
		release, err := d.copies.acquire(holder, copyKey{device: id.Device, inode: id.Inode, item: "att_item"})
		must(t, err)
		defer func() {
			if release != nil {
				release()
			}
		}()
		d.Start(fileOrder(cwd))
		first := wait.Recv(t, d.messages).GetAttachmentTransferRequest()
		time.Sleep(20 * time.Second)
		noDownloadRequest(t, d) // A request is outstanding.
		d.reply(first, chunkReply(first, "note"))
		time.Sleep(20 * time.Second)
		noDownloadRequest(t, d) // The copy holder has not advanced.
		for range 2 {
			holder.advance()
			time.Sleep(20 * time.Second)
			r := wait.Recv(t, d.messages).GetAttachmentTransferRequest()
			if r.GetProgress() == nil {
				t.Fatalf("while waiting for an advancing copy: %v", r)
			}
			d.reply(r, okReply())
		}
		time.Sleep(time.Minute)
		noDownloadRequest(t, d) // The holder's old progress has been reported.
		release()
		release = nil
		result := d.exchange(func(r *pb.AttachmentTransferRequest) *pb.AttachmentTransferReply {
			return chunkReply(r, "note")
		})
		if result.GetDownloaded().GetSizeBytes() != 4 {
			t.Fatal(result)
		}
	})
}

func TestDownloadStopsReportingProgressWhenDiskStalls(t *testing.T) {
	leakcheck.Track(t)
	synctest.Test(t, func(t *testing.T) {
		d := openTestDevice(t, wire.DefaultMaxFragmentBytes)
		entered, unstall := make(chan struct{}), make(chan struct{})
		defer close(unstall)
		d.disk.space = func(*os.Root) (int64, int64, error) {
			close(entered)
			<-unstall // A mount's filesystem syscall can ignore cancellation.
			return 0, 0, nil
		}
		d.Start(fileOrder(t.TempDir()))
		first := wait.Recv(t, d.messages).GetAttachmentTransferRequest()
		d.reply(first, chunkReply(first, "note"))
		wait.Recv(t, entered)
		time.Sleep(20 * time.Second)
		r := wait.Recv(t, d.messages).GetAttachmentTransferRequest()
		if r.GetProgress() == nil {
			t.Fatalf("expected progress from completed local work: %v", r)
		}
		d.reply(r, okReply())
		time.Sleep(time.Minute)
		noDownloadRequest(t, d)
	})
}

func TestPrepareWorkspacePreservesIgnoreRules(t *testing.T) {
	for _, tc := range []struct {
		name    string
		prepare func(string) (*os.Root, error)
	}{
		{"setup script", func(cwd string) (*os.Root, error) { return prepareWorkspaceRoot(cwd, true) }},
		{"attachments", prepareWorkspace},
	} {
		t.Run(tc.name, func(t *testing.T) {
			cwd := t.TempDir()
			ignore := filepath.Join(cwd, ".circus", ".gitignore")
			must(t, os.MkdirAll(filepath.Dir(ignore), 0700))
			for _, test := range []struct{ before, want string }{
				{"# existing\ncustom", "# existing\ncustom\n*\n"},
				{"# existing\n*\n", "# existing\n*\n"},
				{"*\n!keep/\n", "*\n!keep/\n*\n"},
			} {
				must(t, os.WriteFile(ignore, []byte(test.before), 0600))
				circus, err := tc.prepare(cwd)
				must(t, err)
				must(t, circus.Close())
				got, err := os.ReadFile(ignore)
				must(t, err)
				if string(got) != test.want {
					t.Errorf("preparing %q wrote %q, want %q", test.before, got, test.want)
				}
			}
		})
	}
}

func TestUploadConfinedOnEveryWalkAndReopen(t *testing.T) {
	cwd, outside := t.TempDir(), t.TempDir()
	for _, dir := range []string{cwd, outside} {
		must(t, os.WriteFile(filepath.Join(dir, "data"), []byte("data"), 0600))
	}
	alias := filepath.Join(cwd, "alias")
	must(t, os.Symlink(cwd, alias))
	plan, err := walkUpload(t.Context(), cwd, "alias/data")
	must(t, err)
	must(t, os.Remove(alias))
	must(t, os.Symlink(outside, alias))
	for _, p := range []string{filepath.Join(outside, "data"), "../" + filepath.Base(outside) + "/data", "alias/data"} {
		if _, err := walkUpload(t.Context(), cwd, p); err == nil || !strings.Contains(err.Error(), "Copy the file") {
			t.Fatalf("scan %q: %v", p, err)
		}
	}
	if file, err := scannedFile(cwd, plan.root, plan.files[0]); err == nil || !strings.Contains(err.Error(), "Copy the file") {
		t.Fatalf("reopen = %v, %v", file, err)
	}
}

func TestUploadRechecksBoundaryBeforeCommitRetry(t *testing.T) {
	d := newTestDevice(t, wire.DefaultMaxFragmentBytes)
	cwd, outside := t.TempDir(), t.TempDir()
	must(t, os.WriteFile(filepath.Join(cwd, "report"), []byte("inside"), 0600))
	alias := filepath.Join(cwd, "alias")
	must(t, os.Symlink(cwd, alias))
	p, err := walkUpload(t.Context(), cwd, "alias/report")
	must(t, err)
	order := uploadOrder(p)
	order.Cwd = cwd
	d.Start(order)
	commits := 0
	result := d.exchange(func(r *pb.AttachmentTransferRequest) *pb.AttachmentTransferReply {
		if r.GetCommitUpload() != nil {
			commits++
			if commits != 1 {
				t.Fatal("retried outside session")
			}
			must(t, os.Remove(alias))
			must(t, os.Symlink(outside, alias))
			return &pb.AttachmentTransferReply{Result: &pb.AttachmentTransferReply_Rejected_{Rejected: &pb.AttachmentTransferReply_Rejected{Code: pb.AttachmentTransferReply_Rejected_CODE_LIMIT}}}
		}
		return okReply()
	})
	if commits != 1 || !strings.Contains(result.GetError().GetMessage(), "Copy the file") {
		t.Fatal(result)
	}
}

func TestPrepareAttachmentWorkspace(t *testing.T) {
	d := newTestDevice(t, wire.DefaultMaxFragmentBytes)
	cwd := t.TempDir()
	d.Start(&pb.AttachmentTransfer{TransferId: "prepare", SessionId: "session", Cwd: cwd, Op: &pb.AttachmentTransfer_Prepare_{Prepare: &pb.AttachmentTransfer_Prepare{}}})
	if got := wait.Recv(t, d.messages).GetAttachmentTransferResult(); got.GetPrepared() == nil || got.GetPrepared().GetWorkspaceError() != "" {
		t.Fatal(got)
	}
	if info, err := os.Stat(filepath.Join(cwd, ".circus", "attachments")); err != nil || !info.IsDir() {
		t.Fatalf("attachment directory: %v %v", info, err)
	}
	if _, err := os.Stat(filepath.Join(cwd, ".circus", "library")); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("unexpected library directory: %v", err)
	}
}
