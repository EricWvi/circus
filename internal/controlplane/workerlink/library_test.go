package workerlink_test

import (
	"bytes"
	"context"
	"crypto/sha256"
	"fmt"
	"io"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	pb "github.com/EricWvi/circus/gen/go/circus/v1"
	"github.com/EricWvi/circus/internal/auth"
	"github.com/EricWvi/circus/internal/clock"
	"github.com/EricWvi/circus/internal/controlplane/gateway"
	"github.com/EricWvi/circus/internal/controlplane/webapi"
	"github.com/EricWvi/circus/internal/controlplane/workerlink"
	"github.com/EricWvi/circus/internal/objstore"
	"github.com/EricWvi/circus/internal/store"
	"github.com/EricWvi/circus/internal/store/sqlite"
	"github.com/EricWvi/circus/internal/testutil/wait"
	wc "github.com/EricWvi/circus/internal/testutil/workerclient"
	"github.com/EricWvi/circus/internal/wire"
	"github.com/EricWvi/circus/internal/wire/wiretest"
	"github.com/google/uuid"
	"google.golang.org/protobuf/proto"
)

type slowLibraryObjects struct {
	objstore.Store
	reads      chan struct{}
	allowReads chan struct{}
}

func (o *slowLibraryObjects) Get(ctx context.Context, key string) (io.ReadCloser, error) {
	body, err := o.Store.Get(ctx, key)
	if err != nil {
		return nil, err
	}
	return &slowLibraryReader{ReadCloser: body, ctx: ctx, reads: o.reads, allow: o.allowReads}, nil
}

type slowLibraryReader struct {
	io.ReadCloser
	ctx          context.Context
	reads, allow chan struct{}
}

func (s *slowLibraryReader) Seek(offset int64, whence int) (int64, error) {
	return s.ReadCloser.(io.Seeker).Seek(offset, whence)
}

func (s *slowLibraryReader) Read(p []byte) (int, error) {
	select {
	case <-s.ctx.Done():
		return 0, s.ctx.Err()
	case s.reads <- struct{}{}:
	}
	select {
	case <-s.ctx.Done():
		return 0, s.ctx.Err()
	case <-s.allow:
		return s.ReadCloser.Read(p)
	}
}

func TestAttachmentTransfersLeaveWorkerLinkResponsive(t *testing.T) {
	const chunkBytes, chunks = 192 << 10, 4
	const quick = 500 * time.Millisecond
	local, err := objstore.OpenLocal(t.TempDir())
	must(t, err)
	t.Cleanup(func() { _ = local.Close() })
	objects := &slowLibraryObjects{Store: local, reads: make(chan struct{}, 2), allowReads: make(chan struct{}, 2)}
	l := newSessionLink(t, clock.Real{}, nil, func(h *workerlink.Handler) {
		workerlink.SetQuery(h, func(_ context.Context, _, id string) (workerlink.Subscription, error) {
			return &fakeSub{u: &pb.CallUpdate{CallId: id, Update: &pb.CallUpdate_Dispatched_{Dispatched: &pb.CallUpdate_Dispatched{}}},
				cost: 1024}, nil
		})
	}, func(cfg *workerlink.Config, st *sqlite.DB) {
		cfg.Wire.HeartbeatInterval = 40 * time.Millisecond
		cfg.Wire.HeartbeatTimeout = 400 * time.Millisecond
		lib := webapi.NewLibrary(webapi.LibraryConfig{Store: st, Objects: objects, SpoolDir: t.TempDir(),
			Now: time.Now, Logger: cfg.Logger, Quota: store.DefaultUserStorageQuota, StorageChanged: func(string) {}})
		cfg.Library = lib.LinkLibrary
		t.Cleanup(func() { must(t, lib.ReapLinkUploads(context.Background(), true)) })
		for _, id := range []string{"att_one", "att_two"} {
			raw := bytes.Repeat([]byte(id[len(id)-1:]), chunkBytes*chunks)
			digest := fmt.Sprintf("%x", sha256.Sum256(raw))
			key := store.LibraryObjectKey{UserID: "owner", SHA256: digest}
			must(t, local.Put(t.Context(), objstore.Key(key.UserID, key.SHA256), bytes.NewReader(raw), int64(len(raw))))
			now := time.Now().UnixMilli()
			_, err := st.StageLibraryObject(t.Context(), store.LibraryObject{LibraryObjectKey: key, Size: int64(len(raw)),
				StoredSize: int64(len(raw)), Encoding: store.LibraryRaw}, now)
			must(t, err)
			_, err = st.CreateAttachmentFile(t.Context(), "s1", store.LibraryItem{ID: id, UserID: "owner", Name: id, SHA256: digest,
				Kind: store.LibraryFile, Size: int64(len(raw)), FileCount: 1, CreatedAt: now}, store.DefaultUserStorageQuota)
			must(t, err)
		}
	})
	l.acquire(t)
	ctx := wait.Ctx(t)
	req := func(r *pb.AttachmentRequest) (*pb.AttachmentReply, error) {
		r.SessionId, r.Epoch = "s1", l.epoch
		return l.c.Library(ctx, r)
	}
	var wg sync.WaitGroup
	downloaded := make(chan error, 2)
	for _, id := range []string{"att_one", "att_two"} {
		wg.Go(func() {
			for i := range chunks {
				reply, err := req(&pb.AttachmentRequest{Op: &pb.AttachmentRequest_ReadChunk_{ReadChunk: &pb.AttachmentRequest_ReadChunk{
					ItemId: id, Offset: int64(i * chunkBytes), Length: chunkBytes,
				}}})
				if err != nil {
					downloaded <- err
					return
				}
				if len(reply.GetChunk().GetData()) != chunkBytes || reply.GetChunk().GetData()[0] != id[len(id)-1] {
					downloaded <- fmt.Errorf("%s at chunk %d: got %s, size %d", id, i, reply.GetRejected().GetCode(), len(reply.GetChunk().GetData()))
					return
				}
			}
			downloaded <- nil
		})
	}
	defer func() {
		_ = l.c.Close()
		wg.Wait()
	}()
	assertTraffic := func(batch uint64) {
		t.Helper()
		bound, cancel := context.WithTimeout(ctx, quick)
		defer cancel()
		r, err := l.c.Session(bound, wc.Append("s1", l.epoch, "", batch, &pb.TranscriptEntry{Json: "{}"}))
		must(t, err)
		if r.GetOk() == nil {
			t.Fatalf("append while Library blocked = %v", r)
		}
		r, err = l.c.Session(bound, wc.Publish("s1", l.epoch, batch))
		must(t, err)
		if r.GetOk() == nil {
			t.Fatalf("publish while Library blocked = %v", r)
		}
		call, err := l.c.Query(bound, "query")
		must(t, err)
		if call.GetDispatched() == nil {
			t.Fatalf("query while Library blocked = %v", call)
		}
	}
	for i := range chunks {
		wait.Recv(t, objects.reads)
		wait.Recv(t, objects.reads)
		if i == 0 {
			// Keep both object reads stuck across multiple heartbeat intervals.
			before := l.c.LinkStats().HeartbeatsRead
			wait.For(t, func() bool { return l.c.LinkStats().HeartbeatsRead >= before+3 })
		}
		assertTraffic(uint64(i + 1))
		objects.allowReads <- struct{}{}
		objects.allowReads <- struct{}{}
	}
	for range 2 {
		must(t, wait.Recv(t, downloaded))
	}

}

func TestLibraryLinkInFlightLimit(t *testing.T) {
	started := make(chan struct{}, 4)
	release := make(chan struct{})
	l := newSessionLink(t, clock.Real{}, nil, nil, func(cfg *workerlink.Config, _ *sqlite.DB) {
		cfg.Library = func(ctx, _ context.Context, _ string, _ store.Fence, _ *pb.AttachmentRequest, _ int) *pb.AttachmentReply {
			select {
			case started <- struct{}{}:
			case <-ctx.Done():
			}
			select {
			case <-ctx.Done():
			case <-release:
			}
			return &pb.AttachmentReply{Result: &pb.AttachmentReply_Ok_{Ok: &pb.AttachmentReply_Ok{}}}
		}
	})
	l.acquire(t)
	request := func() *pb.AttachmentRequest {
		return &pb.AttachmentRequest{SessionId: "s1", Epoch: l.epoch, Op: &pb.AttachmentRequest_ListItems_{ListItems: &pb.AttachmentRequest_ListItems{}}}
	}
	ctx := wait.Ctx(t)
	outcomes := make(chan error, 4)
	var group sync.WaitGroup
	defer func() {
		close(release)
		group.Wait()
	}()
	for range 4 {
		group.Go(func() {
			r, err := l.c.Library(ctx, request())
			if err == nil && r.GetOk() == nil {
				err = fmt.Errorf("admitted operation = %v", r)
			}
			outcomes <- err
		})
	}
	for range 4 {
		wait.Recv(t, started)
	}
	quick, cancel := context.WithTimeout(ctx, 500*time.Millisecond)
	defer cancel()
	r, err := l.c.Library(quick, request())
	must(t, err)
	if r.GetRejected().GetCode() != pb.AttachmentReply_Rejected_CODE_LIMIT || r.GetRejected().GetMessage() != "Too many requests in progress." {
		t.Fatalf("fifth operation = %v", r)
	}
	// Unblock the four handlers before joining them.
	for range 4 {
		release <- struct{}{}
	}
	for range 4 {
		must(t, wait.Recv(t, outcomes))
	}
}

// The peer completes the handshake, then blocks every socket write until
// it starts reading again. Enqueue notifications establish the ordering
// without relying on socket buffer sizes or sleeps.
type pausedLibrarySocket struct {
	wire.Conn
	resume <-chan struct{}
}

func (c pausedLibrarySocket) WriteMessage(ctx context.Context, data []byte) error {
	m, err := wire.Decode(wire.WorkerDownlink, data, wire.DefaultMaxFragmentBytes)
	if err != nil {
		return err
	}
	if m.(*pb.WorkerDownlink).GetWelcome() == nil {
		select {
		case <-c.resume:
		case <-ctx.Done():
			return ctx.Err()
		}
	}
	return c.Conn.WriteMessage(ctx, data)
}

func TestLibrarySlotsHoldUntilSocketWrite(t *testing.T) {
	var h *workerlink.Handler
	var calls atomic.Int32
	queued := make(chan *pb.WorkerDownlink, 32)
	l := newSessionLink(t, clock.Real{}, nil, func(handler *workerlink.Handler) {
		h = handler
		workerlink.SetLibraryQueued(h, func(m *pb.WorkerDownlink) { queued <- m })
	}, func(cfg *workerlink.Config, _ *sqlite.DB) {
		cfg.Library = func(context.Context, context.Context, string, store.Fence, *pb.AttachmentRequest, int) *pb.AttachmentReply {
			calls.Add(1)
			return &pb.AttachmentReply{Result: &pb.AttachmentReply_Chunk_{Chunk: &pb.AttachmentReply_Chunk{Data: make([]byte, 192<<10)}}}
		}
	})
	client, server := wiretest.Pipe(wiretest.Options{BufferMessages: 1})
	ctx, cancel := context.WithCancel(t.Context())
	resume := make(chan struct{})
	ready := make(chan error, 1)
	done := make(chan struct{})
	go func() {
		defer close(done)
		h.ServeConn(ctx, auth.Principal{ID: l.worker.Identity.ID, UserID: l.worker.Identity.UserID,
			CredentialID: l.worker.CredentialID, Kind: store.KindWorker}, pausedLibrarySocket{server, resume},
			func(err error) { ready <- err })
	}()
	defer func() {
		cancel()
		_ = client.Close()
		wait.Recv(t, done)
	}()
	_, _, err := wire.DialHello(wait.Ctx(t), client, wire.WorkerUplink, &pb.Hello{
		ProtocolVersion: wire.ProtocolVersion, BootId: uuid.Must(uuid.NewV7()).String(),
	}, l.worker.Identity.ID, wire.Options{})
	must(t, err)
	must(t, wait.Recv(t, ready))
	send := func(rid uint64) {
		t.Helper()
		data, err := proto.Marshal(&pb.WorkerUplink{RequestId: rid, Payload: &pb.WorkerUplink_Attachment{
			Attachment: &pb.AttachmentRequest{SessionId: "s1", Epoch: 1, Op: &pb.AttachmentRequest_GetItem_{GetItem: &pb.AttachmentRequest_GetItem{ItemId: "att_a"}}},
		}})
		must(t, err)
		must(t, client.WriteMessage(wait.Ctx(t), data))
	}
	// Keep the same peer from reading even after four full replies have
	// reached the send queue. Every additional request is a small refusal.
	const requests = 20
	for rid := uint64(1); rid <= requests; rid++ {
		send(rid)
		reply := wait.Recv(t, queued).GetAttachmentReply()
		if rid <= wire.LibraryOperations {
			if len(reply.GetChunk().GetData()) != 192<<10 {
				t.Fatalf("request %d did not send a chunk", rid)
			}
		} else if reply.GetRejected().GetCode() != pb.AttachmentReply_Rejected_CODE_LIMIT || reply.GetRejected().GetMessage() != "Too many requests in progress." {
			t.Fatalf("request %d bypassed the occupied slots", rid)
		}
	}
	if calls.Load() != wire.LibraryOperations || workerlink.WireBudget(h).Stats().Send.Used != 0 {
		t.Fatalf("stalled peer made %d storage calls, shared send budget %v", calls.Load(), workerlink.WireBudget(h).Stats().Send)
	}
	close(resume)
	for range requests {
		data, err := client.ReadMessage(wait.Ctx(t))
		must(t, err)
		_, err = wire.Decode(wire.WorkerDownlink, data, wire.DefaultMaxFragmentBytes)
		must(t, err)
	}
	// A completed write returns its slot.
	send(requests + 1)
	reply := wait.Recv(t, queued).GetAttachmentReply()
	if len(reply.GetChunk().GetData()) != 192<<10 {
		t.Fatalf("completed writes kept their slots: %v", reply)
	}
}

func TestLibraryShortRequestRefusedWithoutStallingReceive(t *testing.T) {
	var budget *wire.Budget
	var calls atomic.Int32
	l := newSessionLink(t, clock.Real{}, nil, func(h *workerlink.Handler) {
		budget = workerlink.WireBudget(h)
	}, func(cfg *workerlink.Config, _ *sqlite.DB) {
		cfg.Wire.HeartbeatInterval = 40 * time.Millisecond
		cfg.Wire.HeartbeatTimeout = 400 * time.Millisecond
		cfg.Library = func(context.Context, context.Context, string, store.Fence, *pb.AttachmentRequest, int) *pb.AttachmentReply {
			calls.Add(1)
			return &pb.AttachmentReply{Result: &pb.AttachmentReply_Ok_{Ok: &pb.AttachmentReply_Ok{}}}
		}
	})
	l.acquire(t)

	// Another link owns almost all the shared receive credit. Its consumer
	// leaves the decoded frames queued while the real worker keeps working.
	src, dst := wiretest.Pipe(wiretest.Options{})
	filler, err := wire.New(dst, wire.WorkerSide, wire.Options{Budget: budget,
		MaxMessageBytes: 1 << 20, MaxReceiveBytes: budget.Stats().Receive.Limit, DisableHeartbeat: true})
	must(t, err)
	defer filler.Close()
	payload, err := proto.Marshal(&pb.WorkerDownlink{RequestId: 1, Payload: &pb.WorkerDownlink_AttachmentReply{
		AttachmentReply: &pb.AttachmentReply{Result: &pb.AttachmentReply_Chunk_{Chunk: &pb.AttachmentReply_Chunk{Data: make([]byte, 128<<10)}}},
	}})
	must(t, err)
	ctx := wait.Ctx(t)
	for i := 1; ; i++ {
		usage := budget.Stats().Receive
		if usage.Limit-usage.Used < 416<<10 {
			break
		}
		must(t, src.WriteMessage(ctx, payload))
		wait.For(t, func() bool { return filler.Stats().ReceivedMessages == i })
	}

	quick, cancel := context.WithTimeout(ctx, 500*time.Millisecond)
	defer cancel()
	reply, err := l.c.Library(quick, &pb.AttachmentRequest{SessionId: "s1", Epoch: l.epoch, Op: &pb.AttachmentRequest_ListItems_{
		ListItems: &pb.AttachmentRequest_ListItems{PageToken: string(bytes.Repeat([]byte("t"), 192<<10))},
	}})
	must(t, err)
	if reply.GetRejected().GetCode() != pb.AttachmentReply_Rejected_CODE_LIMIT || reply.GetRejected().GetMessage() != "Too many requests in progress." || calls.Load() != 0 {
		t.Fatalf("write under receive pressure = %v, storage calls = %d", reply, calls.Load())
	}
	published, err := l.c.Session(quick, wc.Publish("s1", l.epoch, 1))
	must(t, err)
	if published.GetOk() == nil {
		t.Fatalf("session publish while receive pool is full = %v", published)
	}
	before := l.c.LinkStats().HeartbeatsRead
	wait.For(t, func() bool { return l.c.LinkStats().HeartbeatsRead >= before+3 })
}

func TestAttachmentTransferSlotsAndLeaseCancellation(t *testing.T) {
	type startedTransfer struct {
		path string
		ctx  context.Context
	}
	started := make(chan startedTransfer, wire.AttachmentTransferOperations)
	l := newSessionLink(t, clock.Real{}, nil, nil, func(cfg *workerlink.Config, _ *sqlite.DB) {
		cfg.Library = func(ctx, _ context.Context, _ string, _ store.Fence, req *pb.AttachmentRequest, _ int) *pb.AttachmentReply {
			if download := req.GetDownloadToDevice(); download != nil {
				select {
				case started <- startedTransfer{download.GetPath(), ctx}:
				case <-ctx.Done():
				}
				<-ctx.Done()
				if context.Cause(ctx) == gateway.ErrLibraryCanceled {
					return &pb.AttachmentReply{Result: &pb.AttachmentReply_Rejected_{Rejected: &pb.AttachmentReply_Rejected{Code: pb.AttachmentReply_Rejected_CODE_CANCELED}}}
				}
			}
			return &pb.AttachmentReply{Result: &pb.AttachmentReply_Ok_{Ok: &pb.AttachmentReply_Ok{}}}
		}
	})
	l.acquire(t)
	ctx := wait.Ctx(t)
	download := func(path string) *pb.AttachmentRequest {
		return &pb.AttachmentRequest{SessionId: "s1", Epoch: l.epoch, Op: &pb.AttachmentRequest_DownloadToDevice_{DownloadToDevice: &pb.AttachmentRequest_DownloadToDevice{Path: path}}}
	}
	var active []*wc.Stream
	for _, name := range []string{"explicit", "lease"} {
		stream, err := l.c.OpenLibrary(ctx, download(name))
		must(t, err)
		active = append(active, stream)
	}
	requests := make(map[string]context.Context)
	for range active {
		next := wait.Recv(t, started)
		requests[next.path] = next.ctx
	}
	r, err := l.c.Library(ctx, download("over-cap"))
	must(t, err)
	if r.GetRejected().GetCode() != pb.AttachmentReply_Rejected_CODE_LIMIT || r.GetRejected().GetMessage() != "Too many requests in progress." {
		t.Fatalf("third transfer = %v", r)
	}
	for _, check := range []*pb.AttachmentRequest{
		{Op: &pb.AttachmentRequest_ScanDeviceUpload_{ScanDeviceUpload: &pb.AttachmentRequest_ScanDeviceUpload{Path: "."}}},
		{Op: &pb.AttachmentRequest_PrepareDevice_{PrepareDevice: &pb.AttachmentRequest_PrepareDevice{}}},
	} {
		check.SessionId, check.Epoch = "s1", l.epoch
		r, err := l.c.Library(ctx, check)
		must(t, err)
		if r.GetOk() == nil {
			t.Fatalf("device check while transfers are full = %v", r)
		}
	}
	r, err = l.c.Library(ctx, &pb.AttachmentRequest{SessionId: "s1", Epoch: l.epoch, Op: &pb.AttachmentRequest_CancelTransfer_{
		CancelTransfer: &pb.AttachmentRequest_CancelTransfer{RequestId: active[0].ID}}})
	must(t, err)
	if r.GetOk() == nil {
		t.Fatalf("cancel while transfers are full = %v", r)
	}
	r, err = active[0].AttachmentReply(ctx)
	must(t, err)
	if r.GetRejected().GetCode() != pb.AttachmentReply_Rejected_CODE_CANCELED {
		t.Fatalf("explicitly canceled transfer = %v", r)
	}
	if requests["lease"].Err() != nil {
		t.Fatal("cancel stopped a different transfer")
	}
	released, err := l.c.Session(ctx, wc.Release("s1", l.epoch, pb.ReleaseLease_REASON_IDLE))
	must(t, err)
	if released.GetOk() == nil {
		t.Fatalf("release = %v", released)
	}
	select {
	case <-requests["lease"].Done():
	case <-ctx.Done():
		t.Fatal("lease release did not cancel transfer")
	}
}
