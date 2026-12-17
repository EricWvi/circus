package wire

import (
	"context"
	"errors"
	"strings"
	"testing"

	circusv1 "github.com/EricWvi/circus/gen/go/circus/v1"
	"github.com/EricWvi/circus/internal/testutil/wait"
	"google.golang.org/protobuf/proto"
)

// chanConn is a minimal Conn; wiretest cannot be imported here (import cycle).
type chanConn struct {
	frames chan []byte
	closed chan struct{}
}

func (c *chanConn) ReadMessage(ctx context.Context) ([]byte, error) {
	select {
	case f := <-c.frames:
		return f, nil
	case <-c.closed:
		return nil, errors.New("closed")
	case <-ctx.Done():
		return nil, ctx.Err()
	}
}
func (c *chanConn) WriteMessage(context.Context, []byte) error { return nil }
func (c *chanConn) Close() error {
	select {
	case <-c.closed:
	default:
		close(c.closed)
	}
	return nil
}
func (c *chanConn) SetReadLimit(int64)             {}
func (c *chanConn) Shutdown(context.Context) error { return c.Close() }

// A failure between admission and acceptance must not let the read loop append
// a message after fail dropped the shared charges.
func TestNoAcceptanceAfterFailure(t *testing.T) {
	o := Options{MaxFragmentBytes: 64 << 10, MaxMessageBytes: 64 << 10, DisableHeartbeat: true}
	o.Budget, _ = NewBudget(minBudget(func() Options { d, _ := o.defaults(); return d }()))
	conn := &chanConn{frames: make(chan []byte, 1), closed: make(chan struct{})}
	l, err := New(conn, DaemonControlSide, o)
	if err != nil {
		t.Fatal(err)
	}
	defer l.Close()
	l.testAdmitted = func() { l.fail(errors.New("injected")) }
	m := &circusv1.DaemonUplink{Payload: &circusv1.DaemonUplink_Result{Result: &circusv1.DeviceResult{CallId: "c", Output: &circusv1.ToolOutput{Content: []*circusv1.ContentBlock{{Block: &circusv1.ContentBlock_Text{Text: strings.Repeat("x", 30<<10)}}}}}}}
	data, _ := proto.Marshal(m)
	conn.frames <- data // the channel send orders the hook write before the reader's use
	wait.Recv(t, l.Done())
	l.mu.Lock()
	n := len(l.received)
	l.mu.Unlock()
	if s := o.Budget.Stats(); n != 0 || s.Receive.Used != 0 || s.Receive.Peak == 0 {
		t.Fatalf("accepted after failure: received=%d %+v", n, s)
	}
}

func TestDaemonLibraryReceiveLimitPreservesRequestIdentityAndCallTraffic(t *testing.T) {
	o, err := (Options{MaxMessageBytes: 1 << 20, DisableHeartbeat: true}).defaults()
	if err != nil {
		t.Fatal(err)
	}
	o.Budget, err = NewBudget(minBudget(o))
	if err != nil {
		t.Fatal(err)
	}
	bytes := o.Budget.Stats().Receive.Limit
	if ok, _ := o.Budget.receive.reserve(bytes); !ok {
		t.Fatal("could not fill the shared receive pool")
	}
	defer o.Budget.receive.release(bytes)
	conn := &chanConn{frames: make(chan []byte, 2), closed: make(chan struct{})}
	link, err := New(conn, DaemonControlSide, o)
	if err != nil {
		t.Fatal(err)
	}
	defer link.Close()
	req := &circusv1.AttachmentTransferRequest{RequestId: 123, TransferId: "upload",
		Op: &circusv1.AttachmentTransferRequest_WriteChunk_{WriteChunk: &circusv1.AttachmentTransferRequest_WriteChunk{Data: make([]byte, LibraryChunkBytes)}}}
	for _, m := range []*circusv1.DaemonUplink{
		{Payload: &circusv1.DaemonUplink_AttachmentTransferRequest{AttachmentTransferRequest: req}},
		{Payload: &circusv1.DaemonUplink_CallAck{CallAck: &circusv1.CallAck{CallId: "other"}}},
	} {
		data, err := proto.Marshal(m)
		if err != nil {
			t.Fatal(err)
		}
		conn.frames <- data
	}
	ctx := wait.Ctx(t)
	var refused *LibraryReceiveLimit
	if _, err := link.Receive(ctx); !errors.As(err, &refused) || refused.RequestID != 123 || refused.TransferID != "upload" {
		t.Fatalf("refusal = %v (%+v)", err, refused)
	}
	m, err := link.Receive(ctx)
	if err != nil || m.(*circusv1.DaemonUplink).GetCallAck().GetCallId() != "other" {
		t.Fatalf("following acknowledgement = %v, %v", m, err)
	}
}

func TestLibraryCreditDoesNotDelayFragmentedAcknowledgement(t *testing.T) {
	ack := &outbound{class: Control, size: 200, chunks: [][]byte{make([]byte, 100), make([]byte, 100)}, order: 2}
	lib := &outbound{class: Data, size: 100, written: make(chan struct{}), order: 1}
	link := &Link{opts: Options{MaxInFlightMessages: 2, MaxInFlightBytes: 4096},
		librarySendCount: 1, libraryBusinessFrames: 8, queue: []*outbound{lib, ack}}
	if next := link.next(); next != ack {
		t.Fatal("an eligible fragmented acknowledgement waited for a Library frame")
	}
}

type pausedWriter struct {
	chanConn
	entered chan struct{}
	release chan struct{}
}

func (c *pausedWriter) WriteMessage(ctx context.Context, _ []byte) error {
	select {
	case <-ctx.Done():
		return ctx.Err()
	case c.entered <- struct{}{}:
	}
	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-c.release:
		return nil
	}
}

func TestLibraryWriteClearsCreditWhenQueueDrains(t *testing.T) {
	conn := &pausedWriter{chanConn: chanConn{closed: make(chan struct{})}, entered: make(chan struct{}), release: make(chan struct{}, 1)}
	l, err := New(conn, DaemonControlSide, Options{DisableHeartbeat: true})
	if err != nil {
		t.Fatal(err)
	}
	defer l.Close()
	written, err := l.SendAttachmentTransferReply(t.Context(), "transfer", &circusv1.AttachmentTransferReply{RequestId: 1,
		Result: &circusv1.AttachmentTransferReply_Ok_{Ok: &circusv1.AttachmentTransferReply_Ok{}}})
	if err != nil {
		t.Fatal(err)
	}
	wait.Recv(t, conn.entered)
	// Keep the writer busy after the Library frame. An idle writer would
	// clear the credit on its next scheduling pass even without queue cleanup.
	call := &circusv1.DispatchCall{Call: &circusv1.DeviceCall{CallId: "call"}}
	m := &circusv1.DaemonDownlink{Payload: &circusv1.DaemonDownlink_DispatchCall{DispatchCall: call}}
	if err := l.Send(t.Context(), m); err != nil {
		t.Fatal(err)
	}
	// Exercise queue cleanup with credit present while the final frame writes.
	l.mu.Lock()
	l.libraryBusinessFrames = 7
	l.mu.Unlock()
	conn.release <- struct{}{}
	wait.Recv(t, written)
	wait.Recv(t, conn.entered)
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.librarySendCount != 0 || l.libraryBusinessFrames != 0 {
		t.Fatalf("drained queue kept %d frames and %d credit", l.librarySendCount, l.libraryBusinessFrames)
	}
}
