package wire

import (
	"bytes"
	"context"
	"errors"
	"strings"
	"testing"

	circusv1 "github.com/EricWvi/circus/gen/go/circus/v1"
	"github.com/EricWvi/circus/internal/testutil/wait"
	"google.golang.org/protobuf/proto"
)

const (
	tunnelA = "c40faa1b-4a39-4cb9-a3b6-eaaeabcd0001"
	tunnelB = "c40faa1b-4a39-4cb9-a3b6-eaaeabcd0002"
)

func encodeTunnelData(id string, size int) *circusv1.DaemonUplink {
	return &circusv1.DaemonUplink{Payload: &circusv1.DaemonUplink_CodexTunnelData{
		CodexTunnelData: &circusv1.CodexTunnelData{TunnelId: id, Seq: 1, Data: bytes.Repeat([]byte{' '}, size), EndOfMessage: true},
	}}
}

func tunnelWireQueue(t *testing.T, budget *Budget) *Link {
	t.Helper()
	o, err := (Options{Budget: budget}).defaults()
	if err != nil {
		t.Fatal(err)
	}
	return &Link{outgoing: DaemonUplink, opts: o, wake: make(chan struct{}, 1), changed: make(chan struct{}, 1)}
}

func TestCodexWireCapsAndFence(t *testing.T) {
	const dataBytes = 192 << 10
	send, receive, err := MinBudget(Options{})
	if err != nil {
		t.Fatal(err)
	}
	budget, err := NewBudget(2*send, 2*receive)
	if err != nil {
		t.Fatal(err)
	}
	l := tunnelWireQueue(t, budget)
	if _, err := l.SendCodex(encodeTunnelData(tunnelA, dataBytes)); err != nil {
		t.Fatal(err)
	}
	writing := l.queue[0]
	writing.writing = true
	if _, err := l.SendCodex(encodeTunnelData(tunnelA, dataBytes)); err != nil {
		t.Fatal(err)
	}
	if _, err := l.SendCodex(encodeTunnelData(tunnelB, dataBytes+128)); !errors.Is(err, ErrTooLarge) {
		t.Fatalf("oversized tunnel frame returned %v", err)
	}
	if _, err := l.SendCodex(encodeTunnelData(tunnelB, dataBytes)); err != nil {
		t.Fatal(err)
	}
	l.FenceCodex(tunnelA)
	if len(l.queue) != 2 || l.queue[0] != writing || l.queue[1].key != tunnelKey(tunnelB) {
		t.Fatalf("fence removed the wrong frames: %+v", l.queue)
	}
	want := l.queue[0].size + l.queue[1].size + 2*tunnelQueueOverhead
	if stats := budget.Stats(); stats.Send.Used != want {
		t.Fatalf("fenced bytes remain charged: %d, want %d", stats.Send.Used, want)
	}
	writing.writing = false
	l.FenceCodex(tunnelA)
	l.FenceCodex(tunnelB)
	if l.Stats().QueuedMessages != 0 || budget.Stats().Send.Used != 0 {
		t.Fatal("fence leaked a queued frame or wire charge")
	}
}

func TestCodexWireBufferLimitCloseHasReservedQueueSpace(t *testing.T) {
	l := tunnelWireQueue(t, nil)
	for range tunnelQueueFrames {
		if _, err := l.SendCodex(encodeTunnelData(tunnelA, 1)); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := l.SendCodex(encodeTunnelData(tunnelA, 1)); !errors.Is(err, ErrBusy) {
		t.Fatalf("full tunnel queue returned %v", err)
	}
	if _, err := l.SendCodex(&circusv1.DaemonUplink{Payload: &circusv1.DaemonUplink_CodexTunnelClose{
		CodexTunnelClose: &circusv1.CodexTunnelClose{TunnelId: tunnelA, Reason: circusv1.CodexTunnelClose_REASON_BUFFER_LIMIT},
	}}); err != nil {
		t.Fatalf("full queue refused the terminal close: %v", err)
	}
	for range tunnelQueueFrames {
		if next := l.next(); next == nil || next.tunnelName != "codex_tunnel_data" {
			t.Fatal("terminal close overtook accepted data")
		}
		l.removeTunnelLocked(l.queue[0])
	}
	if next := l.next(); next == nil || next.tunnelName != "codex_tunnel_close" {
		t.Fatal("terminal close did not reach the writer")
	}
	l.removeTunnelLocked(l.queue[0])
	if l.tunnelTerminals != 0 || l.tunnelQueuedBytes != 0 || l.Stats().QueuedMessages != 0 {
		t.Fatal("terminal close retained queue capacity")
	}
}

func TestCodexWireOrdering(t *testing.T) {
	l := tunnelWireQueue(t, nil)
	send := func(msg proto.Message) {
		t.Helper()
		if err := l.Send(context.Background(), msg); err != nil {
			t.Fatal(err)
		}
	}
	open := &circusv1.DaemonUplink{Payload: &circusv1.DaemonUplink_CodexTunnelOpenResult{
		CodexTunnelOpenResult: &circusv1.CodexTunnelOpenResult{TunnelId: tunnelA},
	}}
	send(open)
	send(encodeTunnelData(tunnelA, 1))
	for seq := uint64(1); seq <= 2; seq++ {
		send(&circusv1.DaemonUplink{Payload: &circusv1.DaemonUplink_CodexTunnelAck{
			CodexTunnelAck: &circusv1.CodexTunnelAck{TunnelId: tunnelA, ReceivedSeq: seq},
		}})
	}
	send(encodeTunnelData(tunnelB, 1))
	for range 9 {
		send(&circusv1.DaemonUplink{Payload: &circusv1.DaemonUplink_Result{Result: &circusv1.DeviceResult{}}})
	}
	send(&circusv1.DaemonUplink{Payload: &circusv1.DaemonUplink_CallAck{CallAck: &circusv1.CallAck{}}})
	pop := func() *circusv1.DaemonUplink {
		t.Helper()
		m := l.next()
		if m == nil {
			t.Fatal("writer found no scheduled envelope")
		}
		for i, p := range l.queue {
			if p == m {
				if m.class == Tunnel {
					l.removeTunnelLocked(m)
				} else {
					l.queue = append(l.queue[:i], l.queue[i+1:]...)
				}
				break
			}
		}
		decoded, err := Decode(DaemonUplink, m.data, DefaultMaxFragmentBytes)
		if err != nil {
			t.Fatal(err)
		}
		return decoded.(*circusv1.DaemonUplink)
	}
	if pop().GetCallAck() == nil {
		t.Fatal("tunnel traffic passed an urgent acknowledgement")
	}
	for range 8 {
		if pop().GetResult() == nil {
			t.Fatal("tunnel traffic passed the ordinary 8-frame share")
		}
	}
	if result := pop().GetCodexTunnelOpenResult(); result.GetTunnelId() != tunnelA {
		t.Fatalf("tunnel A opened out of order: %v", result)
	}
	if pop().GetResult() == nil || pop().GetCodexTunnelData().GetTunnelId() != tunnelB {
		t.Fatal("the writer did not use the next ready key")
	}
	if ack := pop().GetCodexTunnelAck(); ack.GetReceivedSeq() != 2 {
		t.Fatalf("latest ack did not pass queued data: %v", ack)
	}
	if data := pop().GetCodexTunnelData(); data.GetTunnelId() != tunnelA {
		t.Fatalf("wrong frame after ack: %v", data)
	}
}

type codexConn struct {
	chanConn
	writes chan []byte
}

func (c *codexConn) WriteMessage(ctx context.Context, data []byte) error {
	select {
	case c.writes <- bytes.Clone(data):
		return nil
	case <-ctx.Done():
		return ctx.Err()
	}
}

func testCodexDaemonWire(t *testing.T, opts Options) (*Link, *codexConn) {
	t.Helper()
	opts.DisableHeartbeat = true
	conn := &codexConn{chanConn: chanConn{frames: make(chan []byte, 8), closed: make(chan struct{})}, writes: make(chan []byte, 16)}
	link, err := New(conn, DaemonSide, opts)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = link.Close() })
	return link, conn
}

func putDaemonFrame(t *testing.T, conn *codexConn, msg *circusv1.DaemonDownlink) {
	t.Helper()
	data, err := proto.Marshal(msg)
	if err != nil {
		t.Fatal(err)
	}
	conn.frames <- data
}

func TestCodexWireReservedCreditSurvivesBudgetExhaustion(t *testing.T) {
	send, receive, err := MinBudget(Options{})
	if err != nil {
		t.Fatal(err)
	}
	budget, err := NewBudget(send+4*codexSendReserve, receive+4*codexReceiveReserve)
	if err != nil {
		t.Fatal(err)
	}
	link, conn := testCodexDaemonWire(t, Options{Budget: budget})
	if !link.ReserveCodex(tunnelA) {
		t.Fatal("could not reserve first tunnel")
	}
	left := budget.Stats()
	fullSend := left.Send.Limit - left.Send.Used
	fullReceive := left.Receive.Limit - left.Receive.Used
	if ok, _ := budget.send.reserve(fullSend); !ok {
		t.Fatal("could not fill remaining send capacity")
	}
	defer budget.send.release(fullSend)
	if ok, _ := budget.receive.reserve(fullReceive); !ok {
		t.Fatal("could not fill remaining receive capacity")
	}
	defer budget.receive.release(fullReceive)
	if link.ReserveCodex(tunnelB) {
		t.Fatal("accepted a binding without frame capacity")
	}

	putDaemonFrame(t, conn, &circusv1.DaemonDownlink{Payload: &circusv1.DaemonDownlink_OpenCodexTunnel{
		OpenCodexTunnel: &circusv1.OpenCodexTunnel{Open: &circusv1.CodexTunnelOpen{TunnelId: tunnelB}},
	}})
	if msg, err := link.Receive(wait.Ctx(t)); msg != nil {
		t.Fatalf("decoded an Open without receive capacity: %v", msg)
	} else {
		var refused *TunnelReceiveLimit
		if !errors.As(err, &refused) || refused.TunnelID != tunnelB || refused.RequestID != 0 {
			t.Fatalf("exhausted daemon Open notice = %v, %v", refused, err)
		}
	}
	data := &circusv1.CodexTunnelData{TunnelId: tunnelA, Seq: 1, Data: make([]byte, 192<<10)}
	putDaemonFrame(t, conn, &circusv1.DaemonDownlink{Payload: &circusv1.DaemonDownlink_CodexTunnelData{CodexTunnelData: data}})
	putDaemonFrame(t, conn, &circusv1.DaemonDownlink{Payload: &circusv1.DaemonDownlink_CallQuery{CallQuery: &circusv1.CallQuery{CallId: "ordinary"}}})
	got, err := link.Receive(wait.Ctx(t))
	if err != nil || !proto.Equal(got.(*circusv1.DaemonDownlink).GetCodexTunnelData(), data) {
		t.Fatalf("reserved inbound data failed: %v", err)
	}
	got, err = link.Receive(wait.Ctx(t))
	if err != nil || got.(*circusv1.DaemonDownlink).GetCallQuery().GetCallId() != "ordinary" {
		t.Fatalf("ordinary call behind tunnel did not make progress: %v", err)
	}
	receipt, err := link.SendCodex(encodeTunnelData(tunnelA, 192<<10))
	if err != nil {
		t.Fatalf("reserved outbound data failed: %v", err)
	}
	wait.Recv(t, receipt.Written)
	link.ReleaseCodex(tunnelA)
	after := budget.Stats()
	if after.Send.Used != fullSend || after.Receive.Used != fullReceive {
		t.Fatalf("binding retained reserved capacity: %+v", after)
	}
}

func TestCodexWireQuarterOfPool(t *testing.T) {
	budget, err := NewBudget(100, 100)
	if err != nil {
		t.Fatal(err)
	}
	for _, pool := range []*pool{&budget.send, &budget.receive} {
		if !pool.reserveTunnel(25, 50) {
			t.Fatal("quarter of a free pool should fit")
		}
		if pool.reserveTunnel(1, 50) {
			t.Fatal("tunnels exceeded one quarter of the shared pool")
		}
		pool.releaseTunnel(25)
		if pool.reserveTunnel(2, 99) {
			t.Fatal("tunnel used space reserved for ordinary traffic")
		}
	}
}

func TestCodexWireFragmentedTunnelIsRejected(t *testing.T) {
	link, conn := testCodexDaemonWire(t, Options{})
	msg := &circusv1.DaemonDownlink{Payload: &circusv1.DaemonDownlink_CodexTunnelData{CodexTunnelData: &circusv1.CodexTunnelData{
		TunnelId: tunnelA, Seq: 1, Data: []byte("{}"), EndOfMessage: true,
	}}}
	data, err := proto.Marshal(msg)
	if err != nil {
		t.Fatal(err)
	}
	for i, chunk := range [][]byte{data[:len(data)/2], data[len(data)/2:]} {
		f := &circusv1.Fragment{MessageId: 1, Index: uint32(i), Data: chunk, Last: i == 1}
		if i == 0 {
			f.TotalSize = uint64(len(data))
		}
		putDaemonFrame(t, conn, &circusv1.DaemonDownlink{Payload: &circusv1.DaemonDownlink_Fragment{Fragment: f}})
	}
	if msg, err := link.Receive(wait.Ctx(t)); err == nil || !strings.Contains(err.Error(), "may not be fragmented") {
		t.Fatalf("fragmented tunnel was not refused: %v, %v", msg, err)
	}
}

func TestCodexWireCountsFragmentedControl(t *testing.T) {
	l := tunnelWireQueue(t, nil)
	ack := &outbound{class: Control, order: 1, size: 16, chunks: make([][]byte, 16)}
	tunnel := &outbound{class: Tunnel, order: 2, key: tunnelKey(tunnelA)}
	l.queue = []*outbound{ack, tunnel}
	l.tunnelSendCount = 1
	for index := range 8 {
		if l.next() != ack {
			t.Fatalf("expected acknowledgement fragment %d", index+1)
		}
		ack.id = 1 // The writer has started the fragmented envelope.
	}
	urgent := &outbound{class: Control, order: 3}
	l.queue = append(l.queue, urgent)
	if l.next() != urgent {
		t.Fatal("short urgent control lost priority")
	}
	l.queue = l.queue[:2]
	if l.next() != tunnel || l.next() != ack {
		t.Fatal("tunnel frame did not interleave between control fragments 8 and 9")
	}
}
