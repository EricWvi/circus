package gateway

import (
	"context"
	"errors"
	"fmt"
	"testing"
	"testing/synctest"
	"time"

	pb "github.com/EricWvi/circus/gen/go/circus/v1"
	"github.com/EricWvi/circus/internal/testutil/wait"
	"github.com/EricWvi/circus/internal/wire"
	"github.com/EricWvi/circus/internal/wire/wiretest"
)

func mustLibrary(t *testing.T, err error) {
	t.Helper()
	if err != nil {
		t.Fatal(err)
	}
}

type libraryTestPeer struct {
	*libraryPeer
	client *wire.Link
	ctx    context.Context
}

func testLibraryPeer(t *testing.T) libraryTestPeer {
	t.Helper()
	return gatedLibraryPeer(t, nil)
}

func gatedLibraryPeer(t *testing.T, release <-chan struct{}) libraryTestPeer {
	t.Helper()
	a, b := wiretest.Pipe(wiretest.Options{})
	var conn wire.Conn = a
	if release != nil {
		conn = libraryReplyGate{Conn: a, release: release}
	}
	control, err := wire.New(conn, wire.DaemonControlSide, wire.Options{DisableHeartbeat: true})
	mustLibrary(t, err)
	client, err := wire.New(b, wire.DaemonSide, wire.Options{DisableHeartbeat: true})
	mustLibrary(t, err)
	ctx, stop := context.WithCancel(wait.Ctx(t))
	p := newLibraryPeer(ctx, control, stop, wire.DefaultMaxFragmentBytes)
	t.Cleanup(func() { stop(); p.close(); _ = control.Close(); _ = client.Close() })
	return libraryTestPeer{libraryPeer: p, client: client, ctx: ctx}
}

func (p libraryTestPeer) receive(t *testing.T) *pb.DaemonDownlink {
	t.Helper()
	m, err := p.client.Receive(p.ctx)
	mustLibrary(t, err)
	return m.(*pb.DaemonDownlink)
}

func startTestTransfer(p libraryTestPeer, ctx context.Context, id string, scan bool, work LibraryStep) <-chan error {
	order := &pb.AttachmentTransfer{SessionId: "session", TransferId: id, Cwd: "/home",
		Op: &pb.AttachmentTransfer_Download_{Download: &pb.AttachmentTransfer_Download{ItemId: "lib_item"}}}
	if scan {
		order.Op = &pb.AttachmentTransfer_Scan_{Scan: &pb.AttachmentTransfer_Scan{Path: "project"}}
	}
	done := make(chan error, 1)
	go func() { _, err := p.run(ctx, order, work, func() {}); done <- err }()
	return done
}

func TestLibraryDaemonQueueAndCancellation(t *testing.T) {
	p := testLibraryPeer(t)
	start := func(id string, scan bool) <-chan error {
		return startTestTransfer(p, p.ctx, id, scan, nil)
	}
	recv := func(id string) {
		t.Helper()
		if got := p.receive(t).GetAttachmentTransfer().GetTransferId(); got != id {
			t.Fatalf("order = %s, want %s", got, id)
		}
	}
	complete := func(id string) { p.result(&pb.AttachmentTransferResult{TransferId: id}) }
	aCtx, cancel := context.WithCancel(p.ctx)
	defer cancel()
	a := startTestTransfer(p, aCtx, "first", false, nil)
	recv("first")
	b := start("second", false)
	recv("second")
	c := start("queued-transfer", false)
	wait.For(t, func() bool { p.mu.Lock(); defer p.mu.Unlock(); return len(p.queues[0]) == 1 })
	d := start("independent-scan", true)
	recv("independent-scan")
	cancel()
	if got := p.receive(t).GetCancelAttachmentTransfer().GetTransferId(); got != "first" {
		t.Fatalf("canceled %q", got)
	}
	if err := wait.Recv(t, a); !errors.Is(err, context.Canceled) {
		t.Fatalf("canceled transfer returned %v", err)
	}
	mustLibrary(t, p.request(42, "first", &pb.AttachmentTransferRequest{RequestId: 42, TransferId: "first"}))
	if r := p.receive(t).GetAttachmentTransferReply(); r.GetRequestId() != 42 || r.GetEnded() == nil {
		t.Fatalf("canceled request = %v", r)
	}
	complete("first")
	recv("queued-transfer")
	for _, id := range []string{"second", "queued-transfer", "independent-scan"} {
		complete(id)
	}
	for _, done := range []<-chan error{b, c, d} {
		mustLibrary(t, wait.Recv(t, done))
	}
}

func TestLibraryDaemonFourRequestsAndOffReader(t *testing.T) {
	p := testLibraryPeer(t)
	release := make(chan struct{})
	started := make(chan uint64, 4)
	work := func(ctx context.Context, r *pb.AttachmentTransferRequest, _ int, _ func()) *pb.AttachmentTransferReply {
		started <- r.GetRequestId()
		select {
		case <-release:
		case <-ctx.Done():
		}
		return &pb.AttachmentTransferReply{Result: &pb.AttachmentTransferReply_Ok_{Ok: &pb.AttachmentTransferReply_Ok{}}}
	}
	var done []<-chan error
	for i := range 4 {
		id := fmt.Sprintf("scan%d", i)
		done = append(done, startTestTransfer(p, p.ctx, id, true, work))
		if order := p.receive(t).GetAttachmentTransfer(); order.GetTransferId() != id {
			t.Fatal(order)
		}
	}
	for i := range 4 {
		id := fmt.Sprintf("scan%d", i)
		mustLibrary(t, p.request(uint64(i+1), id, &pb.AttachmentTransferRequest{RequestId: uint64(i + 1), TransferId: id}))
	}
	for range 4 {
		wait.Recv(t, started)
	}
	other := startTestTransfer(p, p.ctx, "download", false, work)
	if got := p.receive(t).GetAttachmentTransfer().GetTransferId(); got != "download" {
		t.Fatalf("order = %q", got)
	}
	req := &pb.AttachmentTransferRequest{RequestId: 5, TransferId: "download"}
	mustLibrary(t, p.request(5, "download", req))
	if r := p.receive(t).GetAttachmentTransferReply(); r.GetRejected().GetCode() != pb.AttachmentTransferReply_Rejected_CODE_LIMIT {
		t.Fatalf("fifth request = %v", r)
	}
	close(release)
	for range 4 {
		if r := p.receive(t).GetAttachmentTransferReply(); r.GetOk() == nil {
			t.Fatalf("request reply = %v", r)
		}
	}
	req.RequestId = 6
	mustLibrary(t, p.request(6, "download", req))
	if r := p.receive(t).GetAttachmentTransferReply(); r.GetOk() == nil {
		t.Fatalf("request after writes = %v", r)
	}
	for i := range 4 {
		p.result(&pb.AttachmentTransferResult{TransferId: fmt.Sprintf("scan%d", i)})
	}
	p.result(&pb.AttachmentTransferResult{TransferId: "download"})
	for _, c := range append(done, other) {
		mustLibrary(t, wait.Recv(t, c))
	}
}

func TestLibraryDaemonLinkCloseStopsWork(t *testing.T) {
	p := testLibraryPeer(t)
	started := make(chan struct{})
	closed := make(chan struct{})
	done := startTestTransfer(p, p.ctx, "download", false, func(ctx context.Context, _ *pb.AttachmentTransferRequest, _ int, _ func()) *pb.AttachmentTransferReply {
		close(started)
		<-ctx.Done()
		close(closed)
		return endedTransferReply()
	})
	_ = p.receive(t)
	mustLibrary(t, p.request(1, "download", &pb.AttachmentTransferRequest{RequestId: 1, TransferId: "download"}))
	wait.Recv(t, started)
	mustLibrary(t, p.client.Close())
	wait.Recv(t, closed)
	select {
	case err := <-done:
		if !errors.Is(err, ErrNoRoute) {
			t.Fatalf("closing link returned %v", err)
		}
	case <-time.After(wait.Timeout):
		t.Fatal("closing link did not stop a transfer")
	}
}

func TestLibraryDaemonExplicitCancelWaitsForCleanup(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		p := testLibraryPeer(t)
		ctx, cancel := context.WithCancelCause(p.ctx)
		defer cancel(nil)
		order := &pb.AttachmentTransfer{SessionId: "session", TransferId: "download", Cwd: "/home",
			Op: &pb.AttachmentTransfer_Download_{Download: &pb.AttachmentTransfer_Download{ItemId: "lib_item"}}}
		started, canceled := make(chan struct{}), make(chan struct{})
		release := make(chan struct{}, 1)
		defer close(release)
		step := func(ctx context.Context, _ *pb.AttachmentTransferRequest, _ int, _ func()) *pb.AttachmentTransferReply {
			close(started)
			<-ctx.Done()
			close(canceled)
			<-release
			return endedTransferReply()
		}
		closed := make(chan struct{})
		done := make(chan error, 1)
		go func() {
			_, err := p.run(ctx, order, step, func() { close(closed) })
			done <- err
		}()
		_ = p.receive(t)
		mustLibrary(t, p.request(1, "download", &pb.AttachmentTransferRequest{Op: &pb.AttachmentTransferRequest_ReadChunk_{
			ReadChunk: &pb.AttachmentTransferRequest_ReadChunk{Length: 1},
		}}))
		wait.Recv(t, started)
		cancel(ErrLibraryCanceled)
		if got := p.receive(t).GetCancelAttachmentTransfer().GetTransferId(); got != "download" {
			t.Fatalf("canceled %q", got)
		}
		wait.Recv(t, canceled)
		synctest.Wait()
		select {
		case <-closed:
			t.Fatal("reader closed while the canceled step was still running")
		default:
		}
		release <- struct{}{}
		wait.Recv(t, closed)
		synctest.Wait()
		select {
		case err := <-done:
			t.Fatalf("worker got %v before device confirmed cleanup", err)
		default:
		}
		p.result(&pb.AttachmentTransferResult{TransferId: "download"})
		if err := wait.Recv(t, done); !errors.Is(err, context.Canceled) {
			t.Fatalf("cancel returned %v", err)
		}
	})
}

func TestLibraryReceiveRefusalRefreshesUpload(t *testing.T) {
	p := testLibraryPeer(t)
	order := &pb.AttachmentTransfer{SessionId: "session", TransferId: "upload", Cwd: "/home",
		Op: &pb.AttachmentTransfer_Upload_{Upload: &pb.AttachmentTransfer_Upload{Path: "result.txt"}}}
	progress := make(chan *pb.AttachmentTransferRequest, 1)
	step := func(_ context.Context, req *pb.AttachmentTransferRequest, _ int, _ func()) *pb.AttachmentTransferReply {
		progress <- req
		return &pb.AttachmentTransferReply{Result: &pb.AttachmentTransferReply_Ok_{Ok: &pb.AttachmentTransferReply_Ok{}}}
	}
	done := make(chan error, 1)
	go func() {
		_, err := p.run(p.ctx, order, step, func() {})
		done <- err
	}()
	_ = p.receive(t)
	mustLibrary(t, p.request(1, "upload", nil))
	r := p.receive(t).GetAttachmentTransferReply()
	if r.GetRequestId() != 1 || r.GetRejected().GetCode() != pb.AttachmentTransferReply_Rejected_CODE_LIMIT {
		t.Fatalf("receive refusal = %v", r)
	}
	select {
	case req := <-progress:
		if req.GetProgress() == nil {
			t.Fatalf("step for refused request = %v", req)
		}
	default:
		t.Fatal("receive refusal did not refresh upload activity")
	}
	p.result(&pb.AttachmentTransferResult{TransferId: "upload"})
	mustLibrary(t, wait.Recv(t, done))
}

func TestLibraryDaemonStallSendsCancelAndReleasesLink(t *testing.T) {
	p := testLibraryPeer(t)
	p.stall = 250 * time.Millisecond
	done := startTestTransfer(p, p.ctx, "stalled", false, nil)
	if got := p.receive(t).GetAttachmentTransfer().GetTransferId(); got != "stalled" {
		t.Fatalf("started %q", got)
	}
	if got := p.receive(t).GetCancelAttachmentTransfer().GetTransferId(); got != "stalled" {
		t.Fatalf("canceled %q", got)
	}
	if err := wait.Recv(t, done); !errors.Is(err, ErrNoRoute) {
		t.Fatalf("stall returned %v", err)
	}
	wait.Recv(t, p.ctx.Done())
}

type libraryReplyGate struct {
	wire.Conn
	release <-chan struct{}
}

func (g libraryReplyGate) WriteMessage(ctx context.Context, data []byte) error {
	m, err := wire.Decode(wire.DaemonDownlink, data, wire.DefaultMaxFragmentBytes)
	if err != nil {
		return err
	}
	if m.(*pb.DaemonDownlink).GetAttachmentTransferReply() != nil {
		select {
		case <-g.release:
		case <-ctx.Done():
			return ctx.Err()
		}
	}
	return g.Conn.WriteMessage(ctx, data)
}

func TestLibraryDaemonSlotsStayHeldThroughWrites(t *testing.T) {
	release := make(chan struct{})
	p := gatedLibraryPeer(t, release)
	work := func(_ context.Context, _ *pb.AttachmentTransferRequest, _ int, _ func()) *pb.AttachmentTransferReply {
		return &pb.AttachmentTransferReply{Result: &pb.AttachmentTransferReply_Ok_{Ok: &pb.AttachmentTransferReply_Ok{}}}
	}
	var done []<-chan error
	ids := []string{"one", "two", "three", "four", "five"}
	for i, id := range ids {
		done = append(done, startTestTransfer(p, p.ctx, id, i < 4, work))
		_ = p.receive(t)
	}
	for i, id := range ids[:4] {
		mustLibrary(t, p.request(uint64(i+1), id, &pb.AttachmentTransferRequest{}))
	}
	wait.For(t, func() bool { return p.link.Stats().QueuedMessages == 4 })
	mustLibrary(t, p.request(5, "five", &pb.AttachmentTransferRequest{}))
	close(release)
	for range 5 {
		r := p.receive(t).GetAttachmentTransferReply()
		if r.GetRequestId() == 5 {
			if r.GetRejected().GetCode() != pb.AttachmentTransferReply_Rejected_CODE_LIMIT {
				t.Fatalf("fifth request before writes = %v", r)
			}
		} else if r.GetOk() == nil {
			t.Fatalf("reply before cap = %v", r)
		}
	}
	for i, id := range ids {
		p.result(&pb.AttachmentTransferResult{TransferId: id})
		mustLibrary(t, wait.Recv(t, done[i]))
	}
}

func TestAttachmentRefusalsDoNotExtendStallDeadline(t *testing.T) {
	p := testLibraryPeer(t)
	p.stall = 400 * time.Millisecond
	done := startTestTransfer(p, p.ctx, "active", false, nil)
	_ = p.receive(t)
	tick := time.NewTicker(100 * time.Millisecond)
	defer tick.Stop()
	for id := uint64(1); id <= 6; id++ {
		wait.Recv(t, tick.C)
		// A request skipped by the wire receive budget still arrived for
		// the active transfer, and it receives a LIMIT refusal.
		mustLibrary(t, p.request(id, "active", nil))
		m := p.receive(t)
		if m.GetCancelAttachmentTransfer().GetTransferId() == "active" {
			if err := wait.Recv(t, done); !errors.Is(err, ErrNoRoute) {
				t.Fatalf("stall = %v", err)
			}
			return
		}
		if m.GetAttachmentTransferReply().GetRejected().GetCode() != pb.AttachmentTransferReply_Rejected_CODE_LIMIT {
			t.Fatalf("request %d: %v", id, m)
		}
	}
	t.Fatal("refused requests extended the transfer deadline")
}

func TestBrowserTransferStallKeepsOnlyItsSlot(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		p := testLibraryPeer(t)
		p.stall = time.Second
		take := func(id string) error {
			order := &pb.AttachmentTransfer{TransferId: id, Op: &pb.AttachmentTransfer_TakeFile_{TakeFile: &pb.AttachmentTransfer_TakeFile{Path: "file"}}}
			_, err := p.run(p.ctx, order, nil, func() {})
			return err
		}
		done := make(chan error, 1)
		go func() { done <- take("hung") }()
		if got := p.receive(t).GetAttachmentTransfer().GetTransferId(); got != "hung" {
			t.Fatal(got)
		}
		if err := take("second"); !errors.Is(err, ErrLibraryBusy) {
			t.Fatalf("second browser transfer: %v", err)
		}
		worker := startTestTransfer(p, p.ctx, "worker", false, nil)
		if got := p.receive(t).GetAttachmentTransfer().GetTransferId(); got != "worker" {
			t.Fatal(got)
		}
		p.result(&pb.AttachmentTransferResult{TransferId: "worker"})
		mustLibrary(t, wait.Recv(t, worker))
		time.Sleep(2 * time.Second)
		if got := p.receive(t).GetCancelAttachmentTransfer().GetTransferId(); got != "hung" {
			t.Fatal(got)
		}
		if err := wait.Recv(t, done); !errors.Is(err, context.DeadlineExceeded) {
			t.Fatal(err)
		}
		time.Sleep(2 * time.Second)
		if err := take("before-ack"); !errors.Is(err, ErrLibraryBusy) {
			t.Fatalf("browser slot released before cancellation acknowledgement: %v", err)
		}
		other := startTestTransfer(p, p.ctx, "other", false, nil)
		if got := p.receive(t).GetAttachmentTransfer().GetTransferId(); got != "other" {
			t.Fatal(got)
		}
		if err := take("busy"); !errors.Is(err, ErrLibraryBusy) {
			t.Fatal(err)
		}
		p.result(&pb.AttachmentTransferResult{TransferId: "hung"})
		go func() { done <- take("after-ack") }()
		if got := p.receive(t).GetAttachmentTransfer().GetTransferId(); got != "after-ack" {
			t.Fatal(got)
		}
		p.result(&pb.AttachmentTransferResult{TransferId: "after-ack"})
		mustLibrary(t, wait.Recv(t, done))
		secondWorker := startTestTransfer(p, p.ctx, "second-worker", false, nil)
		if got := p.receive(t).GetAttachmentTransfer().GetTransferId(); got != "second-worker" {
			t.Fatal(got)
		}
		if err := take("workers-full"); !errors.Is(err, ErrLibraryBusy) {
			t.Fatalf("both slots held by workers: %v", err)
		}
		p.result(&pb.AttachmentTransferResult{TransferId: "second-worker"})
		mustLibrary(t, wait.Recv(t, secondWorker))
		p.result(&pb.AttachmentTransferResult{TransferId: "other"})
		mustLibrary(t, wait.Recv(t, other))
	})
}
