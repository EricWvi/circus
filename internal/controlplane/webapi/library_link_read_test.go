package webapi

import (
	"context"
	"errors"
	"io"
	"net/http"
	"strings"
	"sync/atomic"
	"testing"
	"testing/synctest"
	"time"

	pb "github.com/EricWvi/circus/gen/go/circus/v1"
	"github.com/EricWvi/circus/internal/controlplane/gateway"
	"github.com/EricWvi/circus/internal/objstore"
	"github.com/EricWvi/circus/internal/store"
	"github.com/EricWvi/circus/internal/testutil/wait"
	"github.com/EricWvi/circus/internal/wire"
	"google.golang.org/protobuf/encoding/protojson"
)

type countedLibraryReads struct {
	objstore.Store
	opens atomic.Int32
}

func TestLibraryReadKeepsMakingProgressAcrossLargeOffset(t *testing.T) {
	for _, path := range []string{"worker preview", "daemon download"} {
		t.Run(path, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				const offset = 2 << 20
				const tail = "tail"
				objects := &libraryReadStore{open: func(ctx context.Context, _ string) (io.ReadCloser, error) {
					var skipped int
					return io.NopCloser(libraryReadFunc(func(p []byte) (int, error) {
						if skipped == offset {
							return copy(p, tail), io.EOF
						}
						n := min(len(p), offset-skipped)
						select {
						case <-ctx.Done():
							return 0, context.Cause(ctx)
						case <-time.After(time.Duration(n) * 40 * time.Microsecond):
							clear(p[:n])
							skipped += n
							return n, nil
						}
					})), nil
				}}
				lib := NewLibrary(LibraryConfig{Objects: objects})
				obj := store.LibraryObject{LibraryObjectKey: store.LibraryObjectKey{UserID: libraryTestUser, SHA256: strings.Repeat("a", 64)},
					Size: offset + int64(len(tail)), Encoding: store.LibraryRaw}
				start := time.Now()
				data := make([]byte, len(tail))
				if path == "worker preview" {
					libraryMust(t, lib.readLibraryRange(t.Context(), obj, offset, data))
				} else {
					transfer := &libraryDeviceTransfer{library: lib, user: libraryTestUser}
					defer transfer.close()
					last := start
					libraryMust(t, transfer.read(t.Context(), obj, offset, data, func() {
						if time.Since(last) >= libraryDownloadStall {
							t.Fatalf("daemon read went %s without reporting progress", time.Since(last))
						}
						last = time.Now()
					}))
					if time.Since(last) >= libraryDownloadStall {
						t.Fatalf("daemon read ended %s after its last progress report", time.Since(last))
					}
				}
				if string(data) != tail || time.Since(start) <= libraryDownloadStall {
					t.Fatalf("read %q at offset %d in %s", data, offset, time.Since(start))
				}
			})
		})
	}
}

func TestLibraryReadStallsAfterProgressAndReleasesSlot(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		ctx, cancel := context.WithTimeout(t.Context(), 2*libraryDownloadStall)
		defer cancel()
		var lastProgress time.Time
		closed := make(chan struct{})
		objects := &libraryReadStore{open: func(ctx context.Context, _ string) (io.ReadCloser, error) {
			return libraryReadBody{Reader: libraryReadFunc(func(p []byte) (int, error) {
				if lastProgress.IsZero() {
					time.Sleep(libraryDownloadStall / 2)
					lastProgress = time.Now()
					return copy(p, "x"), nil
				}
				<-ctx.Done()
				return 0, context.Cause(ctx)
			}), closed: closed}, nil
		}}
		lib := NewLibrary(LibraryConfig{Objects: objects})
		obj := store.LibraryObject{LibraryObjectKey: store.LibraryObjectKey{UserID: libraryTestUser, SHA256: strings.Repeat("a", 64)},
			Size: 2, Encoding: store.LibraryRaw}
		data := make([]byte, obj.Size)
		err := lib.readLibraryRange(ctx, obj, 0, data)
		if !errors.Is(err, context.DeadlineExceeded) || data[0] != 'x' {
			t.Fatalf("read returned %q and %v, want partial data and a stall", data, err)
		}
		if elapsed := time.Since(lastProgress); elapsed != libraryDownloadStall {
			t.Fatalf("read stalled after %s without progress, want %s", elapsed, libraryDownloadStall)
		}
		select {
		case <-closed:
		default:
			t.Fatal("stalled read left the object stream open")
		}
		lib.downloads.mu.Lock()
		held := lib.downloads.byUser[libraryTestUser]
		lib.downloads.mu.Unlock()
		if held != 0 {
			t.Fatalf("stalled read holds %d download slots", held)
		}
	})
}

func TestLibraryCanceledDeviceReadReleasesBrowserSlotBeforeDeviceAck(t *testing.T) {
	const content = "file contents"
	objects := &libraryReadStore{open: func(context.Context, string) (io.ReadCloser, error) {
		return io.NopCloser(strings.NewReader(content)), nil
	}}
	f := newLibraryFixture(t, objects, 1<<20, nil)
	seedLibraryRead(t, f, int64(len(content)))
	fence := libraryTestFence(t, f)
	_, copyErr := f.store.CopyAttachment(t.Context(), store.AttachmentCopy{ID: "lib_file", NewID: "att_file", SessionID: fence.SessionID, UserID: libraryTestUser, Now: f.now.Load(), Quota: 1 << 20})
	libraryMust(t, copyErr)
	for range maxLibraryDownloadsPerUser - 1 {
		if !f.library.downloads.take(libraryTestUser) {
			t.Fatal("could not occupy a download slot")
		}
		defer f.library.downloads.release(libraryTestUser)
	}

	ctx, cancel := context.WithCancelCause(t.Context())
	read := make(chan *pb.AttachmentTransferReply, 1)
	closed := make(chan struct{})
	ack := make(chan struct{})
	f.library.SetDeviceLibrary(func(context.Context, string, string) (gateway.LibraryRunner, error) {
		return func(ctx context.Context, _ *pb.AttachmentTransfer, step gateway.LibraryStep, closeRead func()) (*pb.AttachmentTransferResult, error) {
			read <- step(ctx, &pb.AttachmentTransferRequest{Op: &pb.AttachmentTransferRequest_ReadChunk_{
				ReadChunk: &pb.AttachmentTransferRequest_ReadChunk{Length: 4},
			}}, wire.DefaultMaxFragmentBytes, func() {})
			<-ctx.Done()
			closeRead()
			close(closed)
			<-ack
			return nil, ctx.Err()
		}, nil
	})
	result := make(chan *pb.AttachmentReply, 1)
	go func() {
		defer close(result)
		req := &pb.AttachmentRequest{SessionId: fence.SessionID, Epoch: uint64(fence.Epoch), Op: &pb.AttachmentRequest_DownloadToDevice_{
			DownloadToDevice: &pb.AttachmentRequest_DownloadToDevice{ItemId: "att_file"},
		}}
		result <- f.library.LinkLibrary(ctx, t.Context(), libraryTestUser, fence, req, wire.DefaultMaxFragmentBytes)
	}()
	defer func() {
		cancel(gateway.ErrLibraryCanceled)
		close(ack)
		wait.Recv(t, result)
	}()
	if r := wait.Recv(t, read); string(r.GetChunk().GetData()) != content[:4] {
		t.Fatalf("partial device read = %v", r)
	}
	const url = "/v1/library/items/lib_file"
	f.request(t, http.MethodGet, url, nil, http.StatusTooManyRequests)
	cancel(gateway.ErrLibraryCanceled)
	wait.Recv(t, closed)
	f.now.Add(3 * time.Second.Milliseconds())
	data, _ := f.request(t, http.MethodGet, url, nil, http.StatusOK)
	if string(data) != content {
		t.Fatalf("browser download = %q", data)
	}
	select {
	case reply := <-result:
		t.Fatalf("worker replied before the device ack: %v", reply)
	default:
	}
}

func (s *countedLibraryReads) Get(ctx context.Context, key string) (io.ReadCloser, error) {
	s.opens.Add(1)
	return s.Store.Get(ctx, key)
}

func TestLibraryWorkerReadReleasesStreamAfterEveryChunk(t *testing.T) {
	local, err := objstore.OpenLocal(t.TempDir())
	libraryMust(t, err)
	t.Cleanup(func() { _ = local.Close() })
	objects := &countedLibraryReads{Store: local}
	f := newLibraryFixture(t, objects, 1<<20, nil)
	fence := libraryTestFence(t, f)
	const body = "a compressed upload for a slow worker"
	data, _ := f.request(t, http.MethodPut, "/v1/sessions/"+fence.SessionID+"/attachments/files?name=notes.txt", strings.NewReader(body), http.StatusCreated)
	var item pb.LibraryItem
	libraryMust(t, protojson.Unmarshal(data, &item))
	for _, offset := range []int{0, 8, 3} {
		req := &pb.AttachmentRequest{SessionId: fence.SessionID, Epoch: uint64(fence.Epoch), Op: &pb.AttachmentRequest_ReadChunk_{
			ReadChunk: &pb.AttachmentRequest_ReadChunk{ItemId: item.GetItemId(), Offset: int64(offset), Length: 8},
		}}
		reply := f.library.LinkLibrary(t.Context(), t.Context(), libraryTestUser, fence, req, wire.DefaultMaxFragmentBytes)
		if got := string(reply.GetChunk().GetData()); got != body[offset:offset+8] {
			t.Fatalf("read at %d = %v", offset, reply)
		}
		f.library.downloads.mu.Lock()
		held := f.library.downloads.byUser[libraryTestUser]
		f.library.downloads.mu.Unlock()
		if held != 0 {
			t.Fatalf("partial read holds %d streaming slots", held)
		}
	}
	if n := objects.opens.Load(); n != 3 {
		t.Fatalf("one-shot reads opened the object %d times", n)
	}
}

// A session's Library copies land in its start directory even after the
// main thread has changed directory, so the session keeps one .circus.
func TestAttachmentTransferUsesStartDirectoryNotCurrentDirectory(t *testing.T) {
	const content = "file contents"
	objects := &libraryReadStore{open: func(context.Context, string) (io.ReadCloser, error) {
		return io.NopCloser(strings.NewReader(content)), nil
	}}
	f := newLibraryFixture(t, objects, 1<<20, nil)
	seedLibraryRead(t, f, int64(len(content)))
	fence := libraryTestFence(t, f)
	_, copyErr := f.store.CopyAttachment(t.Context(), store.AttachmentCopy{ID: "lib_file", NewID: "att_file", SessionID: fence.SessionID, UserID: libraryTestUser, Now: f.now.Load(), Quota: 1 << 20})
	libraryMust(t, copyErr)
	sess, err := f.store.GetSession(t.Context(), fence.SessionID, fence.Now)
	libraryMust(t, err)
	libraryMust(t, f.store.PatchSessionRecords(t.Context(), fence, store.RecordsPatch{
		Cwds: []store.SessionCwd{{Cwd: sess.StartDirectory + "/sub"}},
	}))
	cwds := make(chan string, 1)
	f.library.SetDeviceLibrary(func(context.Context, string, string) (gateway.LibraryRunner, error) {
		return func(_ context.Context, order *pb.AttachmentTransfer, _ gateway.LibraryStep, _ func()) (*pb.AttachmentTransferResult, error) {
			cwds <- order.GetCwd()
			return nil, errors.New("stop after the order")
		}, nil
	})
	req := &pb.AttachmentRequest{SessionId: fence.SessionID, Epoch: uint64(fence.Epoch), Op: &pb.AttachmentRequest_DownloadToDevice_{
		DownloadToDevice: &pb.AttachmentRequest_DownloadToDevice{ItemId: "att_file"},
	}}
	f.library.LinkLibrary(t.Context(), t.Context(), libraryTestUser, fence, req, wire.DefaultMaxFragmentBytes)
	if got := wait.Recv(t, cwds); got != sess.StartDirectory {
		t.Fatalf("transfer cwd = %q, want the start directory %q", got, sess.StartDirectory)
	}
}
