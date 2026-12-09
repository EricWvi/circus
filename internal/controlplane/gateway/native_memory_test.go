package gateway_test

import (
	"context"
	"errors"
	"testing"
	"time"

	pb "github.com/EricWvi/circus/gen/go/circus/v1"
	"github.com/EricWvi/circus/internal/controlplane/gateway"
	"github.com/EricWvi/circus/internal/testutil/wait"
	"github.com/EricWvi/circus/internal/wire"
)

func TestScanNativeMemoryUsesOneDaemonGeneration(t *testing.T) {
	h := newQueryHarness(t)
	ctx := wait.Ctx(t)
	const path = "/project"
	if _, err := h.handler.ScanNativeMemory(ctx, "u", "d", path); !errors.Is(err, gateway.ErrDeviceOffline) {
		t.Fatalf("offline scan = %v", err)
	}
	type result struct {
		scan *pb.ScanNativeMemoryResult
		err  error
	}
	begin := func(link *wire.Link) (string, <-chan result) {
		t.Helper()
		done := make(chan result, 1)
		go func() {
			scan, err := h.handler.ScanNativeMemory(ctx, "u", "d", path)
			done <- result{scan, err}
		}()
		m, err := link.Receive(ctx)
		if err != nil {
			t.Fatal(err)
		}
		order := m.(*pb.DaemonDownlink).GetScanNativeMemory()
		if order.GetRequestId() == "" || order.GetLocationPath() != path {
			t.Fatalf("scan order = %v", order)
		}
		return order.GetRequestId(), done
	}
	reply := func(link *wire.Link, id, dir string) {
		t.Helper()
		r := &pb.ScanNativeMemoryResult{RequestId: id, Outcome: &pb.ScanNativeMemoryResult_Scan_{
			Scan: &pb.ScanNativeMemoryResult_Scan{NativeDir: dir},
		}}
		if err := link.Send(ctx, &pb.DaemonUplink{Payload: &pb.DaemonUplink_ScanNativeMemoryResult{ScanNativeMemoryResult: r}}); err != nil {
			t.Fatal(err)
		}
	}
	l := h.connect(t, "before", nil)
	expired, timeout := begin(l)
	h.clock.Advance(time.Minute)
	if r := wait.Recv(t, timeout); !errors.Is(r.err, context.DeadlineExceeded) {
		t.Fatalf("scan timeout = %+v", r)
	}

	disconnected, closing := begin(l)
	reply(l, expired, "/late")
	if err := l.Close(); err != nil {
		t.Fatal(err)
	}
	if r := wait.Recv(t, closing); !errors.Is(r.err, gateway.ErrQueryLinkClosed) {
		t.Fatalf("scan disconnect = %+v", r)
	}

	replacement := h.connect(t, "after", nil)
	current, next := begin(replacement)
	if current == disconnected || current == expired {
		t.Fatalf("invalid fresh scan id %q", current)
	}
	reply(replacement, disconnected, "/from-original-link")
	reply(replacement, current, "/current")
	if r := wait.Recv(t, next); r.err != nil || r.scan.GetScan().GetNativeDir() != "/current" {
		t.Fatalf("scan on replacement link = %+v", r)
	}
}
