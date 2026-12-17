package wire_test

import (
	"bytes"
	"errors"
	"fmt"
	"testing"
	"time"

	pb "github.com/EricWvi/circus/gen/go/circus/v1"
	"github.com/EricWvi/circus/internal/clock"
	"github.com/EricWvi/circus/internal/testutil/wait"
	"github.com/EricWvi/circus/internal/wire"
	"github.com/EricWvi/circus/internal/wire/wiretest"
	"google.golang.org/protobuf/proto"
)

func TestLibraryWireLimits(t *testing.T) {
	uplink := func(size int) *pb.DaemonUplink {
		return &pb.DaemonUplink{Payload: &pb.DaemonUplink_AttachmentTransferRequest{AttachmentTransferRequest: &pb.AttachmentTransferRequest{
			RequestId: 1, TransferId: "transfer", Op: &pb.AttachmentTransferRequest_WriteChunk_{WriteChunk: &pb.AttachmentTransferRequest_WriteChunk{
				Data: bytes.Repeat([]byte{1}, size),
			}},
		}}}
	}
	downlink := func(size int) *pb.WorkerDownlink {
		return &pb.WorkerDownlink{RequestId: 1, Payload: &pb.WorkerDownlink_AttachmentReply{AttachmentReply: &pb.AttachmentReply{
			Result: &pb.AttachmentReply_Chunk_{Chunk: &pb.AttachmentReply_Chunk{Data: bytes.Repeat([]byte{1}, size)}},
		}}}
	}
	var protocol *wire.ProtocolError
	for _, tc := range []struct {
		kind            wire.Kind
		chunk, oversize proto.Message
	}{
		{wire.DaemonUplink, uplink(192 << 10), uplink(wire.LibraryChunkBytes + 1)},
		{wire.WorkerDownlink, downlink(192 << 10), downlink(wire.LibraryChunkBytes + 1)},
	} {
		data, err := proto.Marshal(tc.chunk)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := wire.Decode(tc.kind, data, 1<<20); err != nil {
			t.Fatalf("one-frame chunk: %v", err)
		}
		data, err = proto.Marshal(tc.oversize)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := wire.Decode(tc.kind, data, 1<<20); !errors.As(err, &protocol) {
			t.Fatalf("oversize envelope: %v", err)
		}
	}

	// Even an envelope shorter than F is invalid inside Fragment.
	a, b := wiretest.Pipe(wiretest.Options{})
	link, err := wire.New(b, wire.DaemonControlSide, wire.Options{})
	if err != nil {
		t.Fatal(err)
	}
	defer link.Close()
	data, err := proto.Marshal(uplink(1))
	if err != nil {
		t.Fatal(err)
	}
	frame(t, a, &pb.DaemonUplink{Payload: &pb.DaemonUplink_Fragment{Fragment: &pb.Fragment{
		MessageId: 1, TotalSize: uint64(len(data)), Last: true, Data: data,
	}}})
	if _, err := link.Receive(t.Context()); !errors.As(err, &protocol) {
		t.Fatalf("fragmented Library request: %v", err)
	}
}

func TestDaemonLibraryWritersYieldDuringLargeTransfer(t *testing.T) {
	for _, direction := range []string{"download", "upload"} {
		t.Run(direction, func(t *testing.T) {
			track(t)
			ctx := contextFor(t)
			a, b := wiretest.Pipe(wiretest.Options{})
			defer b.Close()
			g := &gate{Conn: a, entered: make(chan struct{}), release: make(chan struct{})}
			clk := clock.New()
			opts := wire.Options{Clock: clk}
			in, out := wire.DaemonUplink, wire.DaemonDownlink
			if direction == "upload" {
				in, out = out, in
			}
			link := newLink(t, g, in, out, opts)
			awaitTimers(t, clk, 1)
			content := make([]byte, wire.LibraryChunkBytes)
			chunk := func(id uint64) {
				t.Helper()
				if direction == "download" {
					_, err := link.SendAttachmentTransferReply(ctx, fmt.Sprintf("transfer%d", id%2), &pb.AttachmentTransferReply{
						RequestId: id, Result: &pb.AttachmentTransferReply_Chunk_{Chunk: &pb.AttachmentTransferReply_Chunk{Data: content, SizeBytes: 2 << 30}}})
					if err != nil {
						t.Fatal(err)
					}
				} else {
					send(t, link, &pb.DaemonUplink{Payload: &pb.DaemonUplink_AttachmentTransferRequest{AttachmentTransferRequest: &pb.AttachmentTransferRequest{
						RequestId: id, TransferId: fmt.Sprintf("transfer%d", id%2), Op: &pb.AttachmentTransferRequest_WriteChunk_{WriteChunk: &pb.AttachmentTransferRequest_WriteChunk{
							Offset: (2 << 30) - int64(id)*wire.LibraryChunkBytes, Data: content}}}}})
				}
			}
			read := func() proto.Message {
				t.Helper()
				select {
				case g.release <- struct{}{}:
				case <-ctx.Done():
					t.Fatal("socket write stalled")
				}
				data, err := b.ReadMessage(ctx)
				if err != nil {
					t.Fatal(err)
				}
				msg, err := wire.Decode(out, data, wire.DefaultMaxFragmentBytes)
				if err != nil {
					t.Fatal(err)
				}
				return msg
			}
			chunk(1)
			wait.Recv(t, g.entered)
			chunk(2)
			chunk(3)
			for i := range 20 {
				if direction == "download" {
					send(t, link, dispatch(fmt.Sprintf("call%d", i), "command"))
				} else {
					send(t, link, result("result"))
				}
			}
			if direction == "upload" {
				send(t, link, &pb.DaemonUplink{Payload: &pb.DaemonUplink_CallAck{CallAck: &pb.CallAck{CallId: "accepted"}}})
			}
			clk.Advance(5 * time.Second)
			awaitTimers(t, clk, 1)
			_ = read() // the first Library frame was already inside the socket write
			business, libraryFrames, heartbeats, acks := 0, 0, 0, 0
			for frame := 1; frame <= 22; frame++ {
				wait.Recv(t, g.entered)
				var isLibrary, isUrgent, isHeartbeat bool
				switch m := read().(type) {
				case *pb.DaemonUplink:
					isHeartbeat, isUrgent, isLibrary = m.GetHeartbeat() != nil, m.GetCallAck() != nil, m.GetAttachmentTransferRequest() != nil
				case *pb.DaemonDownlink:
					isHeartbeat, isLibrary = m.GetHeartbeat() != nil, m.GetAttachmentTransferReply() != nil
				}
				switch {
				case isHeartbeat:
					heartbeats++
					if frame > 2 {
						t.Fatalf("heartbeat waited %d frames", frame)
					}
				case isUrgent:
					acks++
					if frame > 2 {
						t.Fatalf("call acknowledgement waited %d frames", frame)
					}
				case isLibrary:
					libraryFrames++
					if business < 8 {
						t.Fatalf("Library frame followed only %d business frames", business)
					}
					business = 0
				default:
					business++
					if libraryFrames == 0 && business == 1 && frame > 3 {
						t.Fatalf("call traffic waited %d frames", frame)
					}
				}
			}
			wantAcks := 0
			if direction == "upload" {
				wantAcks = 1
			}
			if heartbeats != 1 || acks != wantAcks || libraryFrames != 2 {
				t.Fatalf("wrote %d heartbeat, %d acknowledgement, %d Library frames", heartbeats, acks, libraryFrames)
			}
		})
	}
}
