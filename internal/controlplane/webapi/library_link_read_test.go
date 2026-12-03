package webapi

import (
	"context"
	"io"
	"net/http"
	"strings"
	"sync/atomic"
	"testing"

	pb "github.com/EricWvi/circus/gen/go/circus/v1"
	"github.com/EricWvi/circus/internal/objstore"
	"github.com/EricWvi/circus/internal/wire"
	"google.golang.org/protobuf/encoding/protojson"
)

type countedLibraryReads struct {
	objstore.Store
	opens atomic.Int32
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
	data, _ := f.request(t, http.MethodPut, "/v1/library/files?name=notes.txt", strings.NewReader(body), http.StatusCreated)
	var item pb.LibraryItem
	libraryMust(t, protojson.Unmarshal(data, &item))
	for _, offset := range []int{0, 8, 3} {
		req := &pb.LibraryRequest{SessionId: fence.SessionID, Epoch: uint64(fence.Epoch), Op: &pb.LibraryRequest_ReadChunk_{
			ReadChunk: &pb.LibraryRequest_ReadChunk{ItemId: item.GetItemId(), Offset: int64(offset), Length: 8},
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
