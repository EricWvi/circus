package wire

import (
	"testing"

	pb "github.com/EricWvi/circus/gen/go/circus/v1"
	"github.com/EricWvi/circus/internal/testutil/wait"
	"google.golang.org/protobuf/proto"

	"google.golang.org/protobuf/reflect/protoreflect"
)

func TestCodexTunnelScheduling(t *testing.T) {
	t.Run("barriers and ordered control", func(t *testing.T) {
		link := &Link{opts: Options{MaxInFlightMessages: 2}, tunnelSendCount: 4}
		barrier := &outbound{order: 1, class: Barrier}
		open := &outbound{order: 2, class: Tunnel, key: "codex_tunnel/x", tunnelName: "open_codex_tunnel"}
		data := &outbound{order: 3, class: Tunnel, key: open.key, tunnelName: "codex_tunnel_data"}
		ack := &outbound{order: 4, class: Tunnel, key: open.key, tunnelName: "codex_tunnel_ack"}
		close := &outbound{order: 5, class: Tunnel, key: open.key, tunnelName: "codex_tunnel_close"}
		link.queue = []*outbound{barrier, open, data, ack, close}
		if link.blocked(open) || link.blocked(barrier) || !link.blocked(ack) || !link.blocked(close) {
			t.Fatal("open and close must be ordered independently of the ordinary barrier")
		}
		link.queue = []*outbound{barrier, data, ack, close}
		if link.blocked(ack) || !link.blocked(close) {
			t.Fatal("an acknowledgement can pass data while close remains ordered")
		}
		link.queue = []*outbound{data, barrier}
		barrier.order = 4
		if link.blocked(barrier) {
			t.Fatal("tunnel data blocked an ordinary barrier")
		}
	})

	t.Run("interleave and rotate", func(t *testing.T) {
		link := &Link{opts: Options{MaxInFlightMessages: 2}, tunnelSendCount: 3}
		for i, key := range []string{"codex_tunnel/a", "codex_tunnel/b", "codex_tunnel/c"} {
			link.queue = append(link.queue, &outbound{order: uint64(i + 1), class: Tunnel, key: key,
				tunnelName: protoreflect.Name("codex_tunnel_data")})
		}
		business := &outbound{order: 4, class: Data}
		heartbeat := &outbound{order: 5, class: Control}
		link.queue = append(link.queue, business, heartbeat)
		if got := link.next(); got != heartbeat {
			t.Fatal("tunnel traffic took priority over heartbeat")
		}
		link.queue = link.queue[:4]
		for _, want := range []string{"codex_tunnel/a", "codex_tunnel/b", "codex_tunnel/c", "codex_tunnel/a"} {
			for range 8 {
				if got := link.next(); got != business {
					t.Fatal("tunnel traffic used an ordinary frame slot")
				}
			}
			if got := link.next(); got.key != want {
				t.Fatalf("tunnel key = %q, want %q", got.key, want)
			}
		}
		link.queue = link.queue[:3]
		if got := link.next(); got.key != "codex_tunnel/b" {
			t.Fatal("idle business class delayed tunnel traffic")
		}
	})
}

func TestCodexTunnelPoolShares(t *testing.T) {
	var p pool
	p.init(1024)
	if !p.reserveTunnel(256, 512) || p.reserveTunnel(1, 512) {
		t.Fatal("tunnel pool exceeded its quarter share")
	}
	if ok, _ := p.reserve(768); !ok {
		t.Fatal("ordinary traffic could not use the pool remainder")
	}
	p.release(768)
	p.releaseTunnel(256)
	if !p.reserveTunnel(24, 1000) || p.reserveTunnel(1, 1000) {
		t.Fatal("tunnel pool used capacity reserved for a maximum ordinary message")
	}
	p.releaseTunnel(24)
	if used := p.stats().Used; used != 0 {
		t.Fatalf("pool retains %d bytes", used)
	}
}

func TestCodexTunnelCoalescesAcksAtBothHops(t *testing.T) {
	const id = "aa9d051e-b64e-4c9a-af47-86ed0978c169"
	o, err := (Options{}).defaults()
	if err != nil {
		t.Fatal(err)
	}
	l := &Link{outgoing: DaemonDownlink, opts: o, wake: make(chan struct{}, 1)}
	out := l.ReserveTunnel(false, TunnelControlCredit)
	for _, seq := range []uint64{2, 3, 1} {
		if _, err := l.SendTunnel(wrap(DaemonDownlink, "codex_tunnel_ack", &pb.CodexTunnelAck{TunnelId: id, ReceivedSeq: seq}), out); err != nil {
			t.Fatal(err)
		}
	}
	if len(l.queue) != 1 || l.queue[0].ackReceived != 3 {
		t.Fatalf("outbound Ack queue = %v", l.queue)
	}
	l.removeTunnelLocked(l.queue[0])
	out.Release()

	conn := &chanConn{frames: make(chan []byte, 4), closed: make(chan struct{})}
	inboundLink, err := New(conn, DaemonControlSide, Options{DisableHeartbeat: true, ReceiveTunnelCredit: true})
	if err != nil {
		t.Fatal(err)
	}
	defer inboundLink.Close()
	in := inboundLink.ReserveTunnel(true, TunnelControlCredit)
	defer in.Release()
	inboundLink.BindTunnelControl(id, in, false)
	for _, seq := range []uint64{2, 3, 1} {
		data, err := proto.Marshal(wrap(DaemonUplink, "codex_tunnel_ack", &pb.CodexTunnelAck{TunnelId: id, ReceivedSeq: seq}))
		if err != nil {
			t.Fatal(err)
		}
		conn.frames <- data
	}
	pulse, err := proto.Marshal(wrap(DaemonUplink, "heartbeat", &pb.Heartbeat{}))
	if err != nil {
		t.Fatal(err)
	}
	conn.frames <- pulse
	wait.For(t, func() bool { return inboundLink.Stats().HeartbeatsRead == 1 })
	if count := inboundLink.Stats().ReceivedMessages; count != 1 {
		t.Fatalf("inbound Ack queue has %d entries", count)
	}
	m, err := inboundLink.Receive(wait.Ctx(t))
	if err != nil || body(m).(*pb.CodexTunnelAck).ReceivedSeq != 3 {
		t.Fatalf("inbound Ack = %v, %v", m, err)
	}
}

func TestCodexTunnelPhysicalDataLimitAndNoFragments(t *testing.T) {
	l := &Link{incoming: DaemonUplink}
	r := l.ReserveTunnel(false, 32<<20)
	if r == nil {
		t.Fatal("could not reserve link data limit")
	}
	if extra := l.ReserveTunnel(true, 1); extra != nil {
		t.Fatal("allowed more than 32 MiB per physical link across directions")
	}
	r.Release()

	o, err := (Options{}).defaults()
	if err != nil {
		t.Fatal(err)
	}
	l.opts = o
	data, err := proto.Marshal(wrap(DaemonUplink, "codex_tunnel_ack", &pb.CodexTunnelAck{TunnelId: "ack"}))
	if err != nil {
		t.Fatal(err)
	}
	if _, _, err := l.decodeReceived(nil, data, o.MaxMessageBytes, true); err == nil {
		t.Fatal("accepted a fragmented tunnel envelope")
	}
}

func TestCodexTunnelAllowanceSurvivesOrdinaryPoolExhaustion(t *testing.T) {
	o := Options{MaxMessageBytes: 1 << 20, DisableHeartbeat: true, ReceiveTunnelCredit: true}
	send, recv, err := MinBudget(o)
	if err != nil {
		t.Fatal(err)
	}
	b, err := NewBudget(2*send, 2*recv)
	if err != nil {
		t.Fatal(err)
	}
	b.EnableTunnelControl()
	o.Budget = b
	for _, p := range []*pool{&b.send, &b.receive} {
		used := p.limit - p.allowance
		if ok, _ := p.reserve(used); !ok {
			t.Fatal("could not exhaust ordinary traffic capacity")
		}
		defer p.release(used)
	}
	conn := &chanConn{frames: make(chan []byte, 3), closed: make(chan struct{})}
	l, err := New(conn, WorkerControlSide, o)
	if err != nil {
		t.Fatal(err)
	}
	defer l.Close()
	const id = "aa9d051e-b64e-4c9a-af47-86ed0978c169"
	ctx := wait.Ctx(t)
	open := &pb.WorkerUplink{RequestId: 1, Payload: &pb.WorkerUplink_CodexTunnelOpen{CodexTunnelOpen: &pb.CodexTunnelOpen{TunnelId: id}}}
	deliver := func(m proto.Message) {
		t.Helper()
		payload, err := proto.Marshal(m)
		if err != nil {
			t.Fatal(err)
		}
		conn.frames <- payload
	}
	deliver(open)
	got, ticket, err := l.ReceiveBorrowed(ctx)
	if err != nil || !proto.Equal(got, open) || ticket == nil {
		t.Fatalf("Open could not use the protected allowance: %v %v", got, err)
	}
	l.ReturnTunnelFrame(ticket)
	if receipt, err := l.SendTunnel(wrap(WorkerDownlink, "codex_tunnel_close",
		&pb.CodexTunnelClose{TunnelId: id}), nil); err != nil {
		t.Fatal(err)
	} else {
		wait.Recv(t, receipt)
	}

	if !b.receive.reserveAllowance(b.receive.allowance) {
		t.Fatal("could not exhaust the receive allowance")
	}
	defer b.receive.releaseAllowance(b.receive.allowance)
	deliver(open)
	later := &pb.WorkerUplink{RequestId: 2, Payload: &pb.WorkerUplink_Unwatch{Unwatch: &pb.Unwatch{}}}
	deliver(later)
	if _, err := l.Receive(ctx); err == nil {
		t.Fatal("Open over the allowance needs a compact refusal")
	} else if limited, ok := err.(*TunnelReceiveLimit); !ok || limited.RequestID != 1 || limited.TunnelID != id {
		t.Fatalf("receive refusal = %v", err)
	}
	if got, err := l.Receive(ctx); err != nil || !proto.Equal(got, later) {
		t.Fatalf("Open held up ordinary traffic: %v %v", got, err)
	}
}

func TestCodexTunnelUnwatchCannotOvertakeOpen(t *testing.T) {
	l := &Link{opts: Options{MaxInFlightMessages: 1}, tunnelSendCount: 1}
	open := &outbound{order: 1, request: 17, class: Tunnel, key: "codex_tunnel/t", tunnelName: "codex_tunnel_open"}
	unwatch := &outbound{order: 2, request: 17, class: Barrier, tunnelName: "unwatch"}
	l.queue = []*outbound{open, unwatch}
	if got := l.next(); got != open {
		t.Fatal("Unwatch bypassed its own Open")
	}
	unwatch.request++
	if got := l.next(); got != unwatch {
		t.Fatal("an unrelated Unwatch was blocked by Open")
	}
}

func TestTerminalExitFollowsQueuedOutput(t *testing.T) {
	frame := &outbound{order: 1, class: Tunnel, key: "terminal/t", tunnelName: "terminal_frame"}
	exit := &outbound{order: 2, class: Data, key: "terminal/control", terminalID: "t", tunnelName: "terminal_exit"}
	l := &Link{queue: []*outbound{frame, exit}, tunnelSendCount: 1}
	if l.next() != frame {
		t.Fatal("exit overtook output")
	}
	frame.key = "terminal/other"
	if l.next() != exit {
		t.Fatal("unrelated terminal delayed exit")
	}
}
