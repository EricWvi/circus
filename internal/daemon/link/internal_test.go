package link

import (
	"context"
	"errors"
	"testing"

	pb "github.com/EricWvi/circus/gen/go/circus/v1"
	"github.com/EricWvi/circus/internal/testutil/wait"
	"github.com/EricWvi/circus/internal/wire"
	"github.com/EricWvi/circus/internal/wire/wiretest"
)

func (c *Client) DeviceQuerySlotsInUseForTest() int { return len(c.querySlots) }

func TestCodexSendBusyKeepsPhysicalLink(t *testing.T) {
	opts := wire.Options{DisableHeartbeat: true, MaxMessageBytes: 1 << 20}
	send, receive, err := wire.MinBudget(opts)
	if err != nil {
		t.Fatal(err)
	}
	opts.Budget, err = wire.NewBudget(2*send, 2*receive)
	if err != nil {
		t.Fatal(err)
	}
	opts.Budget.EnableTunnelControl()
	src, dst := wiretest.Pipe(wiretest.Options{})
	l, err := wire.New(src, wire.DaemonSide, opts)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = l.Close() })
	// Use the pool's full tunnel share, leaving its protected allowance
	// to carry the terminal control independently of data admission.
	pressure := l.ReserveTunnel(false, send*3/8)
	if pressure == nil {
		t.Fatal("could not exhaust the tunnel data budget")
	}
	t.Cleanup(pressure.Release)
	a := &connection{link: l, abort: make(chan struct{})}
	const id = "c40faa1b-4a39-4cb9-a3b6-eaaeabcd0001"
	if _, err = a.sendCodex(&pb.DaemonUplink{Payload: &pb.DaemonUplink_CodexTunnelData{
		CodexTunnelData: &pb.CodexTunnelData{TunnelId: id, Seq: 1, Data: []byte("{}")},
	}}); !errors.Is(err, wire.ErrBusy) {
		t.Fatalf("exhausted tunnel send returned %v", err)
	}
	select {
	case <-a.abort:
		t.Fatalf("congestion aborted the connection: %v", a.failErr)
	default:
	}
	if _, err = a.sendCodex(&pb.DaemonUplink{Payload: &pb.DaemonUplink_CodexTunnelClose{
		CodexTunnelClose: &pb.CodexTunnelClose{TunnelId: id, Reason: pb.CodexTunnelClose_REASON_BUFFER_LIMIT},
	}}); err != nil {
		t.Fatal(err)
	}
	data, err := dst.ReadMessage(wait.Ctx(t))
	if err != nil {
		t.Fatal(err)
	}
	msg, err := wire.Decode(wire.DaemonUplink, data, wire.DefaultMaxFragmentBytes)
	if err != nil {
		t.Fatal(err)
	}
	if got := msg.(*pb.DaemonUplink).GetCodexTunnelClose(); got.GetTunnelId() != id || got.GetReason() != pb.CodexTunnelClose_REASON_BUFFER_LIMIT {
		t.Fatalf("reserved close = %v", got)
	}
}

func SetRawFileHandlerForTest(o *Options, handler func(context.Context, *pb.RawFileRequest) *pb.RawFileResult) {
	o.rawFileHandler = handler
}

func TestFinishedWorkerWinsExpiredBudget(t *testing.T) {
	done := make(chan struct{})
	close(done)
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	for range 100 {
		if err := waitDone(ctx, done); err != nil {
			t.Fatal(err)
		}
	}
}

func SetNativeMemoryHandlerForTest(o *Options, handler func(context.Context, *pb.ScanNativeMemoryRequest) *pb.ScanNativeMemoryResult) {
	o.scanNativeMemoryHandler = handler
}

func SetSessionFileHandlerForTest(o *Options, handler func(context.Context, *pb.SessionFileQuery, bool, func() bool) *pb.DeviceQueryResult) {
	o.sessionFileHandler = handler
}
