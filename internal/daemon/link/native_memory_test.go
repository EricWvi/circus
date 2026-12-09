package link_test

import (
	"context"
	"errors"
	"sync"
	"testing"
	"time"

	pb "github.com/EricWvi/circus/gen/go/circus/v1"
	daemonlink "github.com/EricWvi/circus/internal/daemon/link"
)

func TestScanNativeMemoryRejectsExcessOrdersOffTheReadLoop(t *testing.T) {
	started := make(chan string, 3)
	release := make(chan struct{})
	unblock := sync.OnceFunc(func() { close(release) })
	h := start(t, func(o *daemonlink.Options) {
		daemonlink.SetNativeMemoryHandlerForTest(o, func(_ context.Context, req *pb.ScanNativeMemoryRequest) *pb.ScanNativeMemoryResult {
			started <- req.GetRequestId()
			<-release
			return &pb.ScanNativeMemoryResult{RequestId: req.GetRequestId(), Outcome: &pb.ScanNativeMemoryResult_Scan_{
				Scan: &pb.ScanNativeMemoryResult_Scan{NativeDir: "/native"},
			}}
		})
	}, nil)
	defer unblock()
	l, _, _ := h.handshake(t)
	order := func(id string) {
		send(t, l, &pb.DaemonDownlink{Payload: &pb.DaemonDownlink_ScanNativeMemory{
			ScanNativeMemory: &pb.ScanNativeMemoryRequest{RequestId: id, LocationPath: "/project"},
		}})
	}
	for _, id := range []string{"first", "second"} {
		order(id)
		if got := recv(t, started); got != id {
			t.Fatalf("started scan %q, want %q", got, id)
		}
	}
	order("busy")
	busy := receive(t, l).GetScanNativeMemoryResult()
	if busy.GetRequestId() != "busy" || busy.GetFailure().GetCode() != pb.MemoryImportFailure_CODE_BUSY {
		t.Fatalf("busy reply = %v", busy)
	}
	send(t, l, &pb.DaemonDownlink{Payload: &pb.DaemonDownlink_CallQuery{CallQuery: &pb.CallQuery{CallId: "while-scanning"}}})
	if got := receive(t, l).GetCallStatus(); got.GetCallId() != "while-scanning" {
		t.Fatalf("call status while scans are blocked = %v", got)
	}
	unblock()
	want := map[string]bool{"first": true, "second": true}
	for range 2 {
		reply := receive(t, l).GetScanNativeMemoryResult()
		id := reply.GetRequestId()
		if !want[id] || reply.GetScan().GetNativeDir() != "/native" {
			t.Fatalf("scan reply = %v", reply)
		}
		delete(want, id)
	}
	ctx, cancel := context.WithTimeout(t.Context(), 50*time.Millisecond)
	defer cancel()
	if duplicate, err := l.Receive(ctx); !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("unexpected uplink after replies: %T, %v", duplicate, err)
	}
}

func TestNativeMemoryScanTimeoutAndDisconnect(t *testing.T) {
	type scan struct {
		id  string
		ctx context.Context
	}
	started := make(chan scan, 2)
	release := make(chan struct{})
	unblock := sync.OnceFunc(func() { close(release) })
	returned := make(chan struct{}, 2)
	h := start(t, func(o *daemonlink.Options) {
		daemonlink.SetNativeMemoryHandlerForTest(o, func(ctx context.Context, req *pb.ScanNativeMemoryRequest) *pb.ScanNativeMemoryResult {
			started <- scan{req.GetRequestId(), ctx}
			<-release
			returned <- struct{}{}
			return &pb.ScanNativeMemoryResult{RequestId: req.GetRequestId(), Outcome: &pb.ScanNativeMemoryResult_Scan_{
				Scan: &pb.ScanNativeMemoryResult_Scan{NativeDir: "/native"},
			}}
		})
	}, nil)
	defer unblock()
	l, _, _ := h.handshake(t)
	order := func(id string) context.Context {
		t.Helper()
		send(t, l, &pb.DaemonDownlink{Payload: &pb.DaemonDownlink_ScanNativeMemory{
			ScanNativeMemory: &pb.ScanNativeMemoryRequest{RequestId: id, LocationPath: "/project"},
		}})
		got := recv(t, started)
		if got.id != id {
			t.Fatalf("started scan %q, want %q", got.id, id)
		}
		return got.ctx
	}

	timedOut := order("timeout")
	h.clk.Advance(time.Minute)
	reply := receive(t, l).GetScanNativeMemoryResult()
	if reply.GetRequestId() != "timeout" || reply.GetFailure().GetCode() != pb.MemoryImportFailure_CODE_IO || timedOut.Err() == nil {
		t.Fatalf("timeout reply = %v, scan context = %v", reply, timedOut.Err())
	}
	disconnected := order("disconnect")
	before := h.client.Stats().Dropped
	if err := l.Close(); err != nil {
		t.Fatal(err)
	}
	recv(t, disconnected.Done())
	h.retry(t, 500*time.Millisecond)
	next, _, _ := h.handshake(t)
	unblock()
	for range 2 {
		recv(t, returned)
	}
	ctx, cancel := context.WithTimeout(t.Context(), 50*time.Millisecond)
	defer cancel()
	if reply, err := next.Receive(ctx); !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("unexpected scan reply on replacement link: %v, %v", reply, err)
	}
	if after := h.client.Stats().Dropped; after != before {
		t.Fatalf("disconnected scan tried sending a reply: dropped count %d -> %d", before, after)
	}
}
