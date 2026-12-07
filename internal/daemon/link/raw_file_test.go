package link_test

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	pb "github.com/EricWvi/circus/gen/go/circus/v1"
	"github.com/EricWvi/circus/internal/daemon/fstools"
	daemonlink "github.com/EricWvi/circus/internal/daemon/link"
)

func TestRawFileOrdersReplyOnLink(t *testing.T) {
	h := start(t, nil, nil)
	l, _, _ := h.handshake(t)
	root := t.TempDir()
	path := filepath.Join(root, "raw.txt")
	content := bytes.Repeat([]byte("x"), 262144)

	exchange := func(req *pb.RawFileRequest) *pb.RawFileResult {
		t.Helper()
		send(t, l, &pb.DaemonDownlink{Payload: &pb.DaemonDownlink_RawFile{RawFile: req}})
		reply := receive(t, l).GetRawFileResult()
		if reply == nil || reply.GetRequestId() != req.GetRequestId() {
			t.Fatalf("raw file reply ID = %q, want %q", reply.GetRequestId(), req.GetRequestId())
		}
		return reply
	}
	req := &pb.RawFileRequest{
		RequestId: "write", AllowedRoot: root, Path: path, MaxBytes: uint32(len(content)),
		Op: &pb.RawFileRequest_Write_{Write: &pb.RawFileRequest_Write{Content: content}},
	}
	if reply := exchange(req); reply.GetWritten().GetByteCount() != uint32(len(content)) {
		t.Fatalf("write returned %d bytes, failure = %v", reply.GetWritten().GetByteCount(), reply.GetFailure())
	}
	req.RequestId = "read"
	req.Op = &pb.RawFileRequest_Read_{Read: &pb.RawFileRequest_Read{}}
	if reply := exchange(req); !bytes.Equal(reply.GetContent(), content) {
		t.Fatalf("read returned %d bytes, failure = %v", len(reply.GetContent()), reply.GetFailure())
	}
	req.RequestId = "bad/id"
	if reply := exchange(req); reply.GetFailure().GetCode() != pb.RawFileResult_Failure_CODE_INVALID {
		t.Fatalf("invalid request reply = %v", reply.GetFailure())
	}

	ctx, cancel := context.WithTimeout(t.Context(), 50*time.Millisecond)
	defer cancel()
	if duplicate, err := l.Receive(ctx); !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("unexpected uplink after replies, type = %T, error = %v", duplicate, err)
	}
}

func TestRawFileRejectsAdditionalOrderWhenBusy(t *testing.T) {
	started := make(chan string, 9)
	release := make(chan struct{})
	unblock := sync.OnceFunc(func() { close(release) })
	h := start(t, func(o *daemonlink.Options) {
		daemonlink.SetRawFileHandlerForTest(o, func(ctx context.Context, req *pb.RawFileRequest) *pb.RawFileResult {
			started <- req.GetRequestId()
			<-release
			return fstools.RawFile(ctx, req)
		})
	}, nil)
	defer unblock()
	l, _, _ := h.handshake(t)
	root := t.TempDir()
	sendOrder := func(id string) {
		t.Helper()
		req := &pb.RawFileRequest{
			RequestId: id, AllowedRoot: root, Path: filepath.Join(root, id), MaxBytes: 1,
			Op: &pb.RawFileRequest_Write_{Write: &pb.RawFileRequest_Write{Content: []byte("x")}},
		}
		send(t, l, &pb.DaemonDownlink{Payload: &pb.DaemonDownlink_RawFile{RawFile: req}})
	}
	pending := make(map[string]bool)
	for i := range 8 {
		id := fmt.Sprintf("write-%d", i)
		sendOrder(id)
		if got := recv(t, started); got != id {
			t.Fatalf("started request %q, want %q", got, id)
		}
		pending[id] = true
	}
	sendOrder("busy")
	reply := receive(t, l).GetRawFileResult()
	failure := reply.GetFailure()
	if reply.GetRequestId() != "busy" || failure.GetCode() != pb.RawFileResult_Failure_CODE_IO ||
		!strings.Contains(failure.GetMessage(), "busy with other file requests") ||
		!strings.Contains(strings.ToLower(failure.GetMessage()), "retry") {
		t.Fatalf("busy reply = %v", reply)
	}
	send(t, l, &pb.DaemonDownlink{Payload: &pb.DaemonDownlink_CallQuery{CallQuery: &pb.CallQuery{CallId: "while-busy"}}})
	if status := receive(t, l).GetCallStatus(); status.GetCallId() != "while-busy" {
		t.Fatalf("call status while raw file workers are blocked = %v", status)
	}
	select {
	case id := <-started:
		t.Fatalf("busy request started a worker with ID %q", id)
	default:
	}

	unblock()
	for range 8 {
		reply := receive(t, l).GetRawFileResult()
		id := reply.GetRequestId()
		if !pending[id] || reply.GetWritten().GetByteCount() != 1 {
			t.Fatalf("write reply = %v", reply)
		}
		delete(pending, id)
	}
}
