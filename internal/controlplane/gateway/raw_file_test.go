package gateway_test

import (
	"context"
	"errors"
	"strings"
	"testing"
	"time"

	pb "github.com/EricWvi/circus/gen/go/circus/v1"
	"github.com/EricWvi/circus/internal/controlplane/gateway"
	"github.com/EricWvi/circus/internal/testutil/wait"
	"github.com/EricWvi/circus/internal/wire"
)

func TestRawFileUsesOneDaemonGeneration(t *testing.T) {
	h := newQueryHarness(t)
	ctx := wait.Ctx(t)
	req := &pb.RawFileRequest{Path: "/project/data", AllowedRoot: "/project", MaxBytes: 256 << 10,
		Op: &pb.RawFileRequest_Read_{Read: &pb.RawFileRequest_Read{}}}
	if _, err := h.handler.RawFile(ctx, "u", "d", req); !errors.Is(err, gateway.ErrDeviceOffline) {
		t.Fatalf("offline raw file = %v", err)
	}

	type result struct {
		file *pb.RawFileResult
		err  error
	}
	begin := func() <-chan result {
		done := make(chan result, 1)
		go func() {
			r, err := h.handler.RawFile(ctx, "u", "d", req)
			done <- result{r, err}
		}()
		return done
	}
	read := func(l *wire.Link) *pb.RawFileRequest {
		t.Helper()
		m, err := l.Receive(ctx)
		if err != nil {
			t.Fatal(err)
		}
		r := m.(*pb.DaemonDownlink).GetRawFile()
		if r.GetRead() == nil || r.GetRequestId() == "" || r.Path != req.Path || r.AllowedRoot != req.AllowedRoot || r.MaxBytes != req.MaxBytes {
			t.Fatalf("raw file order = %v", r)
		}
		return r
	}
	reply := func(l *wire.Link, id, body string) {
		t.Helper()
		r := &pb.RawFileResult{RequestId: id, Outcome: &pb.RawFileResult_Content{Content: []byte(body)}}
		if err := l.Send(ctx, &pb.DaemonUplink{Payload: &pb.DaemonUplink_RawFileResult{RawFileResult: r}}); err != nil {
			t.Fatal(err)
		}
	}
	l := h.connect(t, "before", nil)
	timeout := begin()
	expired := read(l).RequestId
	h.clock.Advance(time.Minute)
	if r := wait.Recv(t, timeout); !errors.Is(r.err, context.DeadlineExceeded) {
		t.Fatalf("raw file timeout = %+v", r)
	}
	next := begin()
	current := read(l).RequestId
	reply(l, expired, "late")
	want := strings.Repeat("a", 256<<10)
	reply(l, current, want)
	if r := wait.Recv(t, next); r.err != nil || string(r.file.GetContent()) != want {
		t.Fatalf("raw file read = %d bytes, %v", len(r.file.GetContent()), r.err)
	}
	closing := begin()
	disconnected := read(l).RequestId
	if err := l.Close(); err != nil {
		t.Fatal(err)
	}
	if r := wait.Recv(t, closing); !errors.Is(r.err, gateway.ErrQueryLinkClosed) {
		t.Fatalf("raw file disconnect = %+v", r)
	}
	replacement := h.connect(t, "after", nil)
	next = begin()
	current = read(replacement).RequestId
	if current == disconnected || current == expired {
		t.Fatalf("raw file request ID repeated: %q", current)
	}
	reply(replacement, disconnected, "from original connection")
	reply(replacement, current, "")
	if r := wait.Recv(t, next); r.err != nil {
		t.Fatalf("empty raw file read = %+v", r)
	} else if _, ok := r.file.GetOutcome().(*pb.RawFileResult_Content); !ok || len(r.file.GetContent()) != 0 {
		t.Fatalf("raw file empty result = %v", r.file)
	}
}
