package codextunnel

import (
	"bytes"
	"context"
	"encoding/base64"
	"errors"
	"fmt"
	"log/slog"
	"strings"
	"sync"
	"testing"
	"time"

	pb "github.com/EricWvi/circus/gen/go/circus/v1"
	"github.com/EricWvi/circus/internal/clock"
	"github.com/EricWvi/circus/internal/store"
	"github.com/EricWvi/circus/internal/store/sqlite"
	"github.com/EricWvi/circus/internal/store/sqlite/sqlitetest"
	"github.com/EricWvi/circus/internal/testutil/wait"
	"github.com/EricWvi/circus/internal/wire"
	"github.com/EricWvi/circus/internal/wire/wiretest"
	"github.com/google/uuid"
	"google.golang.org/protobuf/proto"
)

type authorityStore struct {
	store.Store
	mu     sync.Mutex
	check  func(user, device, worker, boot, conn, credential string, now int64) (store.CodexTunnelAuthority, error)
	marked int
}

func (s *authorityStore) CodexTunnelAuthority(_ context.Context, user, device, worker, boot, conn, credential string, now int64) (store.CodexTunnelAuthority, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.check(user, device, worker, boot, conn, credential, now)
}

func (s *authorityStore) CodexTunnelAuthorities(ctx context.Context, scopes []store.CodexTunnelScope, now int64) ([]store.CodexTunnelAuthority, error) {
	out := make([]store.CodexTunnelAuthority, len(scopes))
	for i, scope := range scopes {
		a, err := s.CodexTunnelAuthority(ctx, scope.User, scope.Device, scope.Worker, scope.Boot, scope.Conn, scope.Credential, now)
		if err != nil {
			return nil, err
		}
		out[i] = a
	}
	return out, nil
}

func (s *authorityStore) MarkCodexEnvironmentLost(context.Context, string, string, string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.marked++
	return nil
}

func (s *authorityStore) set(check func(string, string, string, string, string, string, int64) (store.CodexTunnelAuthority, error)) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.check = check
}

type relayFixture struct {
	t              *testing.T
	r              *Relay
	clk            *clock.Fake
	st             *authorityStore
	ctx            context.Context
	budget         *wire.Budget
	worker, daemon *testLink
	open           *pb.CodexTunnelOpen
	generation     uint64
}

type testLink struct {
	ep   *Endpoint
	peer *wire.Link
	raw  *wiretest.Endpoint
	gate *testWriteGate
}

type testWriteGate struct {
	wire.Conn
	mu    sync.Mutex
	pause chan struct{}
}

func (g *testWriteGate) WriteMessage(ctx context.Context, data []byte) error {
	g.mu.Lock()
	pause := g.pause
	g.mu.Unlock()
	if pause != nil {
		select {
		case <-pause:
		case <-ctx.Done():
			return ctx.Err()
		}
	}
	return g.Conn.WriteMessage(ctx, data)
}

func (g *testWriteGate) stopWrites() func() {
	g.mu.Lock()
	defer g.mu.Unlock()
	pause := make(chan struct{})
	g.pause = pause
	return func() { close(pause) }
}

func newRelayFixture(t *testing.T) *relayFixture {
	t.Helper()
	clk := clock.New()
	st := &authorityStore{}
	st.set(func(_, device, _, _, _, _ string, _ int64) (store.CodexTunnelAuthority, error) {
		return store.CodexTunnelAuthority{DeviceValid: device == "device", BootCurrent: true, LiveLease: true}, nil
	})
	opts := wire.Options{MaxMessageBytes: 1 << 20}
	send, recv, err := wire.MinBudget(opts)
	must(t, err)
	budget, err := wire.NewBudget(2*send, 2*recv)
	must(t, err)
	budget.EnableTunnelControl()
	r := New(st, clk, slog.New(slog.DiscardHandler))
	f := &relayFixture{t: t, r: r, clk: clk, st: st, ctx: wait.Ctx(t), budget: budget,
		open: &pb.CodexTunnelOpen{TunnelId: uuid.NewString(), DeviceId: "device", Version: "0.172.0",
			Artifacts: []*pb.CodexTunnelOpen_Artifact{{
				Platform: "linux-x64", NpmPackage: "@openai/codex-linux-x64", TarballPath: "/codex.tgz",
				Integrity: "sha512-" + base64.StdEncoding.EncodeToString(make([]byte, 64)), BinaryPath: "bin/codex",
			}}}}
	b, err := uuid.NewV7()
	must(t, err)
	t.Cleanup(func() {
		f.r.mu.Lock()
		defer f.r.mu.Unlock()
		for _, route := range f.r.routes {
			f.r.unbind(route, true)
		}
		if stats := f.budget.Stats(); stats.Send.Used != 0 || stats.Receive.Used != 0 {
			t.Errorf("leaked wire budget: %+v", stats)
		}
	})
	ctx, stop := context.WithCancel(t.Context())
	done := make(chan struct{})
	go func() {
		defer close(done)
		r.Run(ctx)
	}()
	t.Cleanup(func() { stop(); wait.Recv(t, done) })
	f.worker = f.link(true, b.String())
	f.daemon = f.link(false, "daemon-boot")
	return f
}

func must(t *testing.T, err error) {
	t.Helper()
	if err != nil {
		t.Fatal(err)
	}
}

func (f *relayFixture) link(worker bool, boot string) *testLink {
	id := "device"
	if worker {
		id = "worker"
	}
	return f.linkNamed(worker, id, boot)
}

func (f *relayFixture) linkNamed(worker bool, id, boot string) *testLink {
	a, b := wiretest.Pipe(wiretest.Options{})
	opts := wire.Options{MaxMessageBytes: 1 << 20, DisableHeartbeat: true}
	controlSide, peerSide := wire.DaemonControlSide, wire.DaemonSide
	if worker {
		controlSide, peerSide = wire.WorkerControlSide, wire.WorkerSide
	}
	peer, err := wire.New(b, peerSide, opts)
	must(f.t, err)
	opts.Budget, opts.ReceiveTunnelCredit = f.budget, true
	gate := &testWriteGate{Conn: a}
	control, err := wire.New(gate, controlSide, opts)
	must(f.t, err)
	f.generation++
	ctx, cancel := context.WithCancel(f.ctx)
	link := &testLink{peer: peer, raw: a, gate: gate, ep: &Endpoint{ID: id, User: "user", Boot: boot, Worker: worker,
		Conn: uuid.NewString(), Generation: f.generation, Link: control, Current: func() bool { return true }, Abort: cancel}}
	f.r.Connect(link.ep)
	done := make(chan struct{})
	go func() {
		defer close(done)
		defer f.r.Disconnect(link.ep)
		for {
			msg, credit, err := control.ReceiveBorrowed(ctx)
			if err != nil {
				return
			}
			switch e := msg.(type) {
			case *pb.WorkerUplink:
				switch p := e.Payload.(type) {
				case *pb.WorkerUplink_CodexTunnelData:
					f.r.Data(link.ep, p.CodexTunnelData, credit)
				case *pb.WorkerUplink_CodexTunnelAck:
					f.r.Ack(link.ep, p.CodexTunnelAck)
				case *pb.WorkerUplink_CodexTunnelClose:
					f.r.Close(link.ep, p.CodexTunnelClose)
				}
			case *pb.DaemonUplink:
				switch p := e.Payload.(type) {
				case *pb.DaemonUplink_CodexTunnelData:
					f.r.Data(link.ep, p.CodexTunnelData, credit)
				case *pb.DaemonUplink_CodexTunnelAck:
					f.r.Ack(link.ep, p.CodexTunnelAck)
				case *pb.DaemonUplink_CodexTunnelOpenResult:
					f.r.Result(link.ep, p.CodexTunnelOpenResult)
				case *pb.DaemonUplink_CodexTunnelClose:
					f.r.Close(link.ep, p.CodexTunnelClose)
				}
			}
		}
	}()
	f.t.Cleanup(func() {
		cancel()
		must(f.t, peer.Close())
		must(f.t, control.Close())
		wait.Recv(f.t, done)
	})
	return link
}

func (f *relayFixture) recv(link *testLink) proto.Message {
	f.t.Helper()
	msg, err := link.peer.Receive(f.ctx)
	must(f.t, err)
	return msg
}

func (f *relayFixture) wrecv() *pb.WorkerDownlink {
	f.t.Helper()
	return f.recv(f.worker).(*pb.WorkerDownlink)
}

func (f *relayFixture) drecv() *pb.DaemonDownlink {
	f.t.Helper()
	return f.recv(f.daemon).(*pb.DaemonDownlink)
}

func (f *relayFixture) send(link *testLink, m proto.Message) {
	f.t.Helper()
	must(f.t, link.peer.Send(f.ctx, m))
}

func (f *relayFixture) order(o *pb.CodexTunnelOpen) {
	f.t.Helper()
	f.r.Open(f.ctx, f.worker.ep, 17, o, func() bool { return true })
	m := f.drecv().GetOpenCodexTunnel()
	if m.GetWorkerId() != f.worker.ep.ID || m.GetWorkerBootId() != f.worker.ep.Boot || !proto.Equal(m.GetOpen(), o) {
		f.t.Fatalf("forwarded order = %v", m)
	}
}

func (f *relayFixture) opened(attached bool, cursor uint64) {
	f.t.Helper()
	r := &pb.CodexTunnelOpenResult{TunnelId: f.open.TunnelId, Result: &pb.CodexTunnelOpenResult_Opened_{
		Opened: &pb.CodexTunnelOpenResult_Opened{Attached: attached, ReceivedSeq: cursor},
	}}
	f.send(f.daemon, &pb.DaemonUplink{Payload: &pb.DaemonUplink_CodexTunnelOpenResult{CodexTunnelOpenResult: r}})
	got := f.wrecv()
	if got.RequestId != 17 || !proto.Equal(got.GetCodexTunnelOpenResult(), r) {
		f.t.Fatalf("open result = %v", got)
	}
	if f.wrecv().GetCodexTunnelCredit() == nil || f.drecv().GetCodexTunnelCredit() == nil {
		f.t.Fatal("both senders need initial credit")
	}
}

func (f *relayFixture) frame(seq uint64) *pb.CodexTunnelData {
	return &pb.CodexTunnelData{TunnelId: f.open.TunnelId, Seq: seq,
		Data: bytes.Repeat([]byte{'a'}, wire.CodexTunnelDataBytes), EndOfMessage: true}
}

func (f *relayFixture) data(link *testLink, d *pb.CodexTunnelData) {
	if link.ep.Worker {
		f.send(link, &pb.WorkerUplink{Payload: &pb.WorkerUplink_CodexTunnelData{CodexTunnelData: d}})
	} else {
		f.send(link, &pb.DaemonUplink{Payload: &pb.DaemonUplink_CodexTunnelData{CodexTunnelData: d}})
	}
}

func (f *relayFixture) released() {
	f.t.Helper()
	wait.For(f.t, func() bool {
		stats := f.budget.Stats()
		return stats.Send.Used == 0 && stats.Receive.Used == 0
	})
}

func TestCodexRelayAuthorization(t *testing.T) {
	f := newRelayFixture(t)
	for _, tc := range []struct {
		name  string
		code  pb.CodexTunnelOpenResult_Rejected_Code
		check func(*pb.CodexTunnelOpen)
	}{
		{"invalid id", pb.CodexTunnelOpenResult_Rejected_CODE_INVALID, func(o *pb.CodexTunnelOpen) { o.TunnelId = "bad" }},
		{"invalid manifest", pb.CodexTunnelOpenResult_Rejected_CODE_INVALID, func(o *pb.CodexTunnelOpen) { o.Artifacts[0].BinaryPath = "../codex" }},
		{"unknown device", pb.CodexTunnelOpenResult_Rejected_CODE_NOT_AUTHORIZED, func(o *pb.CodexTunnelOpen) { o.DeviceId = "other" }},
		{"no lease", pb.CodexTunnelOpenResult_Rejected_CODE_NOT_AUTHORIZED, func(o *pb.CodexTunnelOpen) {
			f.st.set(func(_, _, _, _, _, _ string, _ int64) (store.CodexTunnelAuthority, error) {
				return store.CodexTunnelAuthority{DeviceValid: true, BootCurrent: true}, nil
			})
		}},
		{"store failure", pb.CodexTunnelOpenResult_Rejected_CODE_UNAVAILABLE, func(o *pb.CodexTunnelOpen) {
			f.st.set(func(_, _, _, _, _, _ string, _ int64) (store.CodexTunnelAuthority, error) {
				return store.CodexTunnelAuthority{}, errors.New("store unavailable")
			})
		}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			o := proto.CloneOf(f.open)
			tc.check(o)
			f.r.Open(f.ctx, f.worker.ep, 17, o, func() bool { return true })
			m := f.wrecv()
			result := m.GetCodexTunnelOpenResult()
			if m.RequestId != 17 || result.GetRejected().GetCode() != tc.code ||
				(tc.name == "invalid id" && result.GetTunnelId() != "") {
				t.Fatalf("open refusal = %v", m)
			}
		})
	}
	f.released()
}

func TestCodexRelayCreditBackpressure(t *testing.T) {
	f := newRelayFixture(t)
	f.order(f.open)
	f.opened(false, 0)
	f.daemon.raw.SetFaults(wiretest.Faults{BlockWrites: true})
	f.data(f.worker, f.frame(1))
	wait.For(t, func() bool { return f.daemon.ep.Link.Stats().QueuedMessages == 1 })
	// The reverse direction and its acknowledgement are independently
	// readable while the daemon's socket write is stuck.
	f.data(f.daemon, f.frame(1))
	if got := f.wrecv().GetCodexTunnelData(); !proto.Equal(got, f.frame(1)) {
		t.Fatal("reverse frame was blocked by the slow socket")
	}
	f.r.mu.Lock()
	d := f.r.routes[f.open.TunnelId].toDaemon
	f.r.mu.Unlock()
	if d.written == nil {
		t.Fatal("replenished credit before the destination socket wrote the frame")
	}
	select {
	case <-d.written:
		t.Fatal("the blocked write completed")
	default:
	}
	if stats := f.budget.Stats(); stats.Send.Peak+stats.Receive.Peak > 2<<20 {
		t.Fatalf("slow link accumulated relay data: %+v", stats)
	}
}

func TestCodexRelayCreditViolationReleasesBudgets(t *testing.T) {
	f := newRelayFixture(t)
	f.order(f.open)
	f.opened(false, 0)
	f.daemon.raw.SetFaults(wiretest.Faults{BlockWrites: true})
	f.data(f.worker, f.frame(1))
	wait.For(t, func() bool { return f.daemon.ep.Link.Stats().QueuedMessages == 1 })
	func() {
		f.r.mu.Lock()
		defer f.r.mu.Unlock()
		before := f.worker.ep.Link.Stats().FramesRead
		const flood = 128
		for i := range flood {
			f.data(f.worker, &pb.CodexTunnelData{TunnelId: f.open.TunnelId, Seq: uint64(i + 2), Data: []byte("{}"), EndOfMessage: true})
		}
		wait.For(t, func() bool { return f.worker.ep.Link.Stats().FramesRead >= before+flood })
		if got := f.worker.ep.Link.Stats().ReceivedMessages; got > 1 {
			t.Fatalf("uncredited data left %d buffered notices", got)
		}
	}()
	close := f.wrecv().GetCodexTunnelClose()
	if close.GetReason() != pb.CodexTunnelClose_REASON_BUFFER_LIMIT {
		t.Fatalf("uncredited data = %v", close)
	}
	// The writer can deliver Close before the relay has returned both
	// control reservations. Observe the budget after the transition.
	f.r.mu.Lock()
	stats := f.budget.Stats()
	f.r.mu.Unlock()
	if stats.Send.Peak+stats.Receive.Peak >= 2<<20 || stats.Receive.Used > wire.TunnelControlCredit {
		t.Fatalf("credit violation buffered beyond reservations: %+v", stats)
	}
	must(t, f.daemon.ep.Link.Close())
	f.released()
}

func TestCodexRelayRebind(t *testing.T) {
	for _, workerLost := range []bool{true, false} {
		name := "daemon"
		if workerLost {
			name = "worker"
		}
		t.Run(name, func(t *testing.T) {
			f := newRelayFixture(t)
			f.order(f.open)
			f.opened(false, 0)
			f.data(f.worker, f.frame(1))
			if got := f.drecv().GetCodexTunnelData(); !proto.Equal(got, f.frame(1)) {
				t.Fatal("worker frame did not reach daemon")
			}
			if f.wrecv().GetCodexTunnelCredit() == nil {
				t.Fatal("credit missing after daemon received frame")
			}
			f.data(f.daemon, f.frame(1))
			if got := f.wrecv().GetCodexTunnelData(); !proto.Equal(got, f.frame(1)) {
				t.Fatal("daemon frame did not reach worker")
			}
			if f.drecv().GetCodexTunnelCredit() == nil {
				t.Fatal("credit missing after worker received frame")
			}
			if workerLost {
				old := f.worker
				f.r.Disconnect(old.ep)
				if f.drecv().GetCodexTunnelSuspended() == nil {
					t.Fatal("daemon was not suspended")
				}
				f.released()
				f.worker = f.link(true, old.ep.Boot)
			} else {
				old := f.daemon
				f.r.Disconnect(old.ep)
				if f.wrecv().GetCodexTunnelSuspended() == nil {
					t.Fatal("worker was not suspended")
				}
				f.released()
				f.daemon = f.link(false, old.ep.Boot)
			}
			o := proto.CloneOf(f.open)
			o.ReceivedSeq = new(uint64(1))
			f.order(o)
			// The daemon did not acknowledge sequence 1 before the cut.
			f.opened(true, 0)
			f.data(f.worker, f.frame(1))
			if got := f.drecv().GetCodexTunnelData(); !proto.Equal(got, f.frame(1)) {
				t.Fatal("replay did not reach the reattached daemon")
			}
			f.send(f.daemon, &pb.DaemonUplink{Payload: &pb.DaemonUplink_CodexTunnelAck{
				CodexTunnelAck: &pb.CodexTunnelAck{TunnelId: f.open.TunnelId, ReceivedSeq: 1},
			}})
			for {
				if ack := f.wrecv().GetCodexTunnelAck(); ack != nil {
					if ack.ReceivedSeq != 1 {
						t.Fatal(ack)
					}
					break
				}
			}
			f.r.Close(f.worker.ep, &pb.CodexTunnelClose{TunnelId: f.open.TunnelId, Reason: pb.CodexTunnelClose_REASON_WORKER_RESET})
			if f.drecv().GetCodexTunnelClose().GetReason() != pb.CodexTunnelClose_REASON_WORKER_RESET {
				t.Fatal("device did not receive terminal close")
			}
			f.released()
		})
	}
}

func TestCodexRelayCloseReasons(t *testing.T) {
	for _, tc := range []struct {
		reason pb.CodexTunnelClose_Reason
		action func(*relayFixture)
	}{
		{pb.CodexTunnelClose_REASON_LEASE_ENDED, func(f *relayFixture) {
			// An advisory while another lease is live cannot close the route.
			f.r.Close(f.worker.ep, closeFrame(&route{id: f.open.TunnelId}, pb.CodexTunnelClose_REASON_NO_LEASES))
			f.r.mu.Lock()
			live := f.r.routes[f.open.TunnelId].opened
			f.r.mu.Unlock()
			if !live {
				f.t.Fatal("NO_LEASES closed an authorized tunnel")
			}
			f.st.set(func(_, _, _, _, _, _ string, _ int64) (store.CodexTunnelAuthority, error) {
				return store.CodexTunnelAuthority{DeviceValid: true, BootCurrent: true}, nil
			})
			f.r.LeaseChanged(store.Session{Agent: store.AgentCodex, DeviceID: f.open.DeviceId}, f.worker.ep.ID, f.worker.ep.Boot)
		}},
		{pb.CodexTunnelClose_REASON_DEVICE_REVOKED, func(f *relayFixture) {
			f.r.DeviceRevoked(f.daemon.ep.ID, f.daemon.ep.Credential)
		}},
		{pb.CodexTunnelClose_REASON_WORKER_REPLACED, func(f *relayFixture) {
			f.st.set(func(_, _, _, _, _, _ string, _ int64) (store.CodexTunnelAuthority, error) {
				return store.CodexTunnelAuthority{DeviceValid: true}, nil
			})
			f.r.readAuthority(f.ctx)
		}},
		{pb.CodexTunnelClose_REASON_AUTHORITY_UNAVAILABLE, func(f *relayFixture) {
			f.st.set(func(_, _, _, _, _, _ string, _ int64) (store.CodexTunnelAuthority, error) {
				return store.CodexTunnelAuthority{}, errors.New("store unavailable")
			})
			f.r.readAuthority(f.ctx)
			f.clk.Advance(authorityGrace)
			f.r.readAuthority(f.ctx)
		}},
		{pb.CodexTunnelClose_REASON_PROTOCOL_ERROR, func(f *relayFixture) {
			// The worker may not claim to be the control plane.
			f.r.Close(f.worker.ep, closeFrame(&route{id: f.open.TunnelId}, pb.CodexTunnelClose_REASON_DEVICE_REVOKED))
		}},
	} {
		t.Run(tc.reason.String(), func(t *testing.T) {
			f := newRelayFixture(t)
			f.order(f.open)
			f.opened(false, 0)
			tc.action(f)
			wmsg, dmsg := f.wrecv().GetCodexTunnelClose(), f.drecv().GetCodexTunnelClose()
			if wmsg.GetReason() != tc.reason || dmsg.GetReason() != tc.reason {
				t.Fatalf("expected %s on both links, got worker %v and daemon %v", tc.reason, wmsg, dmsg)
			}
			f.released()
			if tc.reason == pb.CodexTunnelClose_REASON_LEASE_ENDED {
				f.st.set(func(_, _, _, _, _, _ string, _ int64) (store.CodexTunnelAuthority, error) {
					return store.CodexTunnelAuthority{DeviceValid: true, BootCurrent: true, LiveLease: true}, nil
				})
				o := proto.CloneOf(f.open)
				o.ReceivedSeq = new(uint64(0))
				f.clk.Advance(9 * time.Minute)
				f.order(o)
				f.opened(true, 0)
			}
		})
	}
}

func TestCodexRelayUnwatchDrainsLateOpened(t *testing.T) {
	f := newRelayFixture(t)
	f.order(f.open)
	f.r.Unwatch(f.worker.ep, 17)
	if f.drecv().GetCodexTunnelSuspended() == nil {
		t.Fatal("obsolete daemon order was not suspended")
	}
	f.released()
	o := proto.CloneOf(f.open)
	o.ReceivedSeq = new(uint64(0))
	f.r.Open(f.ctx, f.worker.ep, 17, o, func() bool { return true })
	late := &pb.CodexTunnelOpenResult{TunnelId: o.TunnelId, Result: &pb.CodexTunnelOpenResult_Opened_{Opened: &pb.CodexTunnelOpenResult_Opened{}}}
	f.send(f.daemon, &pb.DaemonUplink{Payload: &pb.DaemonUplink_CodexTunnelOpenResult{CodexTunnelOpenResult: late}})
	if got := f.drecv().GetOpenCodexTunnel().GetOpen(); !proto.Equal(got, o) {
		t.Fatalf("reattach order after draining old result = %v", got)
	}
	f.opened(true, 0)
}

func TestCodexRelayCloseAfterOpenCancellation(t *testing.T) {
	f := newRelayFixture(t)
	ctx, cancel := context.WithCancel(f.ctx)
	defer cancel()
	f.r.Open(ctx, f.worker.ep, 17, f.open, func() bool {
		t.Error("answered a cancelled Open")
		return false
	})
	if f.drecv().GetOpenCodexTunnel() == nil {
		t.Fatal("missing daemon order")
	}
	// The worker cancels the request context before Unwatch reaches the relay.
	cancel()
	f.r.DeviceRevoked(f.daemon.ep.ID, f.daemon.ep.Credential)
	f.r.Unwatch(f.worker.ep, 17)
	f.assertClosed(pb.CodexTunnelClose_REASON_DEVICE_REVOKED)
	f.clk.Advance(suspendTime)
	f.r.sweep()
	f.r.mu.Lock()
	_, retained := f.r.routes[f.open.TunnelId]
	f.r.mu.Unlock()
	if retained {
		t.Fatal("cancelled route was retained after its deadline")
	}
}

func TestCodexRelayRevocationWhileDaemonOffline(t *testing.T) {
	f := newRelayFixture(t)
	f.order(f.open)
	f.opened(false, 0)
	old := f.daemon
	f.r.Disconnect(old.ep)
	if f.wrecv().GetCodexTunnelSuspended() == nil {
		t.Fatal("worker was not suspended")
	}
	f.r.DeviceRevoked(old.ep.ID, old.ep.Credential)
	if close := f.wrecv().GetCodexTunnelClose(); close.GetReason() != pb.CodexTunnelClose_REASON_DEVICE_REVOKED {
		t.Fatal(close)
	}
	f.daemon = f.link(false, old.ep.Boot)
	if close := f.drecv().GetCodexTunnelClose(); close.GetReason() != pb.CodexTunnelClose_REASON_DEVICE_REVOKED {
		t.Fatal(close)
	}
	f.released()
}

func TestCodexRelaySuspensionDeadline(t *testing.T) {
	f := newRelayFixture(t)
	f.order(f.open)
	f.opened(false, 0)
	old := f.daemon
	f.r.Disconnect(old.ep)
	if f.wrecv().GetCodexTunnelSuspended() == nil {
		t.Fatal("worker was not suspended")
	}
	f.released()
	f.clk.Advance(time.Minute)
	o := proto.CloneOf(f.open)
	o.ReceivedSeq = new(uint64(0))
	f.r.Open(f.ctx, f.worker.ep, 17, o, func() bool { return true })
	if got := f.wrecv().GetCodexTunnelOpenResult().GetRejected().GetCode(); got != pb.CodexTunnelOpenResult_Rejected_CODE_DEVICE_OFFLINE {
		t.Fatalf("reattach offline = %s", got)
	}
	f.clk.Advance(time.Minute)
	f.r.sweep()
	f.daemon = f.link(false, old.ep.Boot)
	f.r.Open(f.ctx, f.worker.ep, 17, o, func() bool { return true })
	if got := f.wrecv().GetCodexTunnelOpenResult().GetRejected().GetCode(); got != pb.CodexTunnelOpenResult_Rejected_CODE_STATE_LOST {
		t.Fatalf("reattach expired = %s", got)
	}
	f.released()
	f.marked(1)
}

func TestCodexRelayChecksAuthorityBeforeOpened(t *testing.T) {
	f := newRelayFixture(t)
	f.order(f.open)
	f.st.set(func(_, _, _, _, _, _ string, _ int64) (store.CodexTunnelAuthority, error) {
		return store.CodexTunnelAuthority{DeviceValid: true, BootCurrent: true}, nil
	})
	f.send(f.daemon, &pb.DaemonUplink{Payload: &pb.DaemonUplink_CodexTunnelOpenResult{CodexTunnelOpenResult: &pb.CodexTunnelOpenResult{
		TunnelId: f.open.TunnelId, Result: &pb.CodexTunnelOpenResult_Opened_{Opened: &pb.CodexTunnelOpenResult_Opened{}},
	}}})
	m := f.wrecv()
	if m.RequestId != 17 || m.GetCodexTunnelOpenResult().GetRejected().GetCode() != pb.CodexTunnelOpenResult_Rejected_CODE_NOT_AUTHORIZED {
		t.Fatalf("lost authority while opening = %v", m)
	}
	if f.wrecv().GetCodexTunnelClose().GetReason() != pb.CodexTunnelClose_REASON_LEASE_ENDED ||
		f.drecv().GetCodexTunnelClose().GetReason() != pb.CodexTunnelClose_REASON_LEASE_ENDED {
		t.Fatal("pending open was not closed on both links")
	}
	f.released()
}

func TestCodexRelayOpenAdmissionReleasesPartialReservation(t *testing.T) {
	f := newRelayFixture(t)
	f.r.mu.Lock()
	f.daemon.ep.bound = maxBound
	f.r.mu.Unlock()
	f.r.Open(f.ctx, f.worker.ep, 17, f.open, func() bool { return true })
	if got := f.wrecv().GetCodexTunnelOpenResult().GetRejected().GetCode(); got != pb.CodexTunnelOpenResult_Rejected_CODE_LIMIT {
		t.Fatalf("open past the daemon's bound limit = %s", got)
	}
	f.released()
	f.r.mu.Lock()
	f.daemon.ep.bound = 0
	f.r.mu.Unlock()
	f.order(f.open)
	f.opened(false, 0)
}

func (f *relayFixture) marked(n int) {
	f.t.Helper()
	wait.For(f.t, func() bool {
		f.st.mu.Lock()
		defer f.st.mu.Unlock()
		return f.st.marked == n
	})
}

func (f *relayFixture) assertClosed(code pb.CodexTunnelClose_Reason) {
	f.t.Helper()
	for _, end := range []proto.Message{f.wrecv(), f.drecv()} {
		if got := end.(interface{ GetCodexTunnelClose() *pb.CodexTunnelClose }).GetCodexTunnelClose(); got.GetReason() != code {
			f.t.Fatalf("expected %s, got %v", code, end)
		}
	}
	f.released()
}

func TestCodexRelayRejectsGapAndAckBeyondSent(t *testing.T) {
	t.Run("data gap", func(t *testing.T) {
		f := newRelayFixture(t)
		f.order(f.open)
		f.opened(false, 0)
		f.data(f.worker, f.frame(2))
		f.assertClosed(pb.CodexTunnelClose_REASON_PROTOCOL_ERROR)
		f.marked(1)
	})
	t.Run("ack beyond sent", func(t *testing.T) {
		f := newRelayFixture(t)
		f.order(f.open)
		f.opened(false, 0)
		f.r.Ack(f.daemon.ep, &pb.CodexTunnelAck{TunnelId: f.open.TunnelId, ReceivedSeq: 1})
		f.assertClosed(pb.CodexTunnelClose_REASON_PROTOCOL_ERROR)
	})
}

func TestCodexRelayRejectsOutOfRangeCursors(t *testing.T) {
	for _, cursor := range []uint64{0, 3} {
		for _, worker := range []bool{true, false} {
			side := "daemon"
			if worker {
				side = "worker"
			}
			t.Run(fmt.Sprintf("%s/%d", side, cursor), func(t *testing.T) {
				f := newRelayFixture(t)
				f.order(f.open)
				f.opened(false, 0)
				// The peers each acknowledged 1 while frame 2 was in flight.
				f.r.mu.Lock()
				route := f.r.routes[f.open.TunnelId]
				route.toWorker.acked, route.toWorker.sent = 1, 2
				route.toDaemon.acked, route.toDaemon.sent = 1, 2
				f.r.mu.Unlock()
				old := f.daemon
				f.r.Disconnect(old.ep)
				if f.wrecv().GetCodexTunnelSuspended() == nil {
					t.Fatal("worker did not get suspension")
				}
				f.daemon = f.link(false, old.ep.Boot)
				o := proto.CloneOf(f.open)
				o.ReceivedSeq = new(uint64(2))
				if worker {
					*o.ReceivedSeq = cursor
					f.r.Open(f.ctx, f.worker.ep, 17, o, func() bool { return true })
				} else {
					f.order(o)
					f.r.Result(f.daemon.ep, &pb.CodexTunnelOpenResult{TunnelId: o.TunnelId,
						Result: &pb.CodexTunnelOpenResult_Opened_{Opened: &pb.CodexTunnelOpenResult_Opened{Attached: true, ReceivedSeq: cursor}}})
				}
				if got := f.wrecv().GetCodexTunnelOpenResult().GetRejected().GetCode(); got != pb.CodexTunnelOpenResult_Rejected_CODE_INVALID {
					t.Fatalf("invalid cursor was accepted: %s", got)
				}
				if !worker {
					f.assertClosed(pb.CodexTunnelClose_REASON_PROTOCOL_ERROR)
				}
				f.r.mu.Lock()
				bound, occupied := route.opened, route.workerHop.endpoint != nil || route.daemonHop.endpoint != nil
				terminal := route.terminal
				f.r.mu.Unlock()
				if bound || occupied || (terminal == nil) != worker {
					t.Fatalf("bad final route state: opened=%t occupied=%t terminal=%v", bound, occupied, terminal)
				}
				f.released()
			})
		}
	}
}

func TestCodexRelayDropsOldCreditBeforeReattachedOpened(t *testing.T) {
	f := newRelayFixture(t)
	f.order(f.open)
	f.opened(false, 0)
	old := f.worker.ep
	f.r.Disconnect(old)
	if f.drecv().GetCodexTunnelSuspended() == nil {
		t.Fatal("daemon did not get suspension")
	}
	f.worker = f.link(true, old.Boot)
	o := proto.CloneOf(f.open)
	o.ReceivedSeq = new(uint64(0))
	f.order(o)
	f.data(f.daemon, f.frame(1))
	f.opened(true, 0)
	f.data(f.daemon, f.frame(1))
	if got := f.wrecv().GetCodexTunnelData(); !proto.Equal(got, f.frame(1)) {
		t.Fatalf("replayed frame after Opened = %v", got)
	}
}

func TestCodexRelayWorkerChangesFenceCachedAuthority(t *testing.T) {
	t.Run("unattached", func(t *testing.T) {
		f := newRelayFixture(t)
		f.worker.ep.Current = func() bool { return false }
		f.r.Open(f.ctx, f.worker.ep, 17, f.open, func() bool { return true })
		if got := f.wrecv().GetCodexTunnelOpenResult().GetRejected().GetCode(); got != pb.CodexTunnelOpenResult_Rejected_CODE_NOT_AUTHORIZED {
			t.Fatalf("unattached worker Open = %s", got)
		}
		f.released()
	})
	for _, event := range []string{"boot", "connected"} {
		t.Run(event, func(t *testing.T) {
			f := newRelayFixture(t)
			f.order(f.open)
			f.opened(false, 0)
			newBoot, err := uuid.NewV7()
			must(t, err)
			if event == "boot" {
				f.r.WorkerBoot(f.worker.ep.ID, newBoot.String(), 1)
				f.assertClosed(pb.CodexTunnelClose_REASON_WORKER_REPLACED)
			} else {
				f.link(true, newBoot.String())
				if f.drecv().GetCodexTunnelSuspended() == nil || f.drecv().GetCodexTunnelClose().GetReason() != pb.CodexTunnelClose_REASON_WORKER_REPLACED {
					t.Fatal("new boot did not fence the old route")
				}
				f.released()
			}
			f.marked(1)
		})
	}
}

func TestCodexRelayDaemonReplacementAndIdleExpiry(t *testing.T) {
	t.Run("daemon boot", func(t *testing.T) {
		f := newRelayFixture(t)
		f.order(f.open)
		f.opened(false, 0)
		f.daemon = f.link(false, "another-boot")
		if f.wrecv().GetCodexTunnelSuspended() == nil {
			t.Fatal("daemon replacement did not fence the binding")
		}
		f.marked(1)
		wait.For(t, func() bool {
			f.r.mu.Lock()
			defer f.r.mu.Unlock()
			return f.r.routes[f.open.TunnelId] == nil
		})
		f.released()
	})
	t.Run("idle deadline", func(t *testing.T) {
		f := newRelayFixture(t)
		f.order(f.open)
		f.opened(false, 0)
		f.st.set(func(_, _, _, _, _, _ string, _ int64) (store.CodexTunnelAuthority, error) {
			return store.CodexTunnelAuthority{DeviceValid: true, BootCurrent: true}, nil
		})
		f.r.Close(f.worker.ep, &pb.CodexTunnelClose{TunnelId: f.open.TunnelId, Reason: pb.CodexTunnelClose_REASON_NO_LEASES})
		f.assertClosed(pb.CodexTunnelClose_REASON_LEASE_ENDED)
		// close queues both notices before setting the idle deadline under mu.
		f.r.mu.Lock()
		route := f.r.routes[f.open.TunnelId]
		idle := route != nil && route.idle && route.deadline.Equal(f.clk.Now().Add(idleTime))
		f.r.mu.Unlock()
		if !idle {
			t.Fatal("expected an idle route with a ten-minute deadline")
		}
		f.clk.Advance(10 * time.Minute)
		f.r.sweep()
		f.r.mu.Lock()
		_, retained := f.r.routes[f.open.TunnelId]
		f.r.mu.Unlock()
		if retained {
			t.Fatal("idle route survived ten minutes")
		}
	})
}

func TestCodexRelayRejectsWorkerOnlyCloseFromDaemon(t *testing.T) {
	for _, reason := range []pb.CodexTunnelClose_Reason{pb.CodexTunnelClose_REASON_WORKER_RESET, pb.CodexTunnelClose_REASON_NO_LEASES} {
		t.Run(reason.String(), func(t *testing.T) {
			f := newRelayFixture(t)
			f.order(f.open)
			f.opened(false, 0)
			f.r.Close(f.daemon.ep, &pb.CodexTunnelClose{TunnelId: f.open.TunnelId, Reason: reason})
			f.assertClosed(pb.CodexTunnelClose_REASON_PROTOCOL_ERROR)
		})
	}
}

func TestCodexRelayRetainedRouteAdmission(t *testing.T) {
	for _, byWorker := range []bool{true, false} {
		f := newRelayFixture(t)
		f.r.mu.Lock()
		for i := range maxRetained {
			principal := fmt.Sprintf("other-%d", i)
			stream := &route{id: uuid.NewString(), worker: principal, device: "device"}
			if byWorker {
				stream.worker, stream.device = "worker", principal
			}
			f.r.routes[stream.id] = stream
		}
		f.r.mu.Unlock()
		f.r.Open(f.ctx, f.worker.ep, 17, f.open, func() bool { return true })
		if got := f.wrecv().GetCodexTunnelOpenResult().GetRejected().GetCode(); got != pb.CodexTunnelOpenResult_Rejected_CODE_LIMIT {
			t.Fatalf("open past retained limit (by worker=%t) = %s", byWorker, got)
		}
		f.released()
	}
}

func TestCodexRelayCreditRotatesUnderPressure(t *testing.T) {
	f := newRelayFixture(t)
	f.order(f.open)
	f.opened(false, 0)
	limit := f.budget.Stats().Send.Limit
	// Leave space for the second binding's controls, but only enough
	// remaining data capacity for the first binding's outstanding frames.
	block := f.daemon.ep.Link.ReserveTunnel(false, limit*3/16-2*wire.TunnelSendCredit-4*wire.TunnelControlCredit)
	if block == nil {
		t.Fatal("could not reserve test pressure")
	}
	t.Cleanup(block.Release)
	other := f.linkNamed(true, "second-worker", f.worker.ep.Boot)
	o := proto.CloneOf(f.open)
	o.TunnelId = uuid.NewString()
	f.r.Open(f.ctx, other.ep, 18, o, func() bool { return true })
	if got := f.drecv().GetOpenCodexTunnel().GetOpen(); !proto.Equal(o, got) {
		t.Fatalf("second order = %v", got)
	}
	f.r.Result(f.daemon.ep, &pb.CodexTunnelOpenResult{TunnelId: o.TunnelId,
		Result: &pb.CodexTunnelOpenResult_Opened_{Opened: &pb.CodexTunnelOpenResult_Opened{}}})
	if got := f.recv(other).(*pb.WorkerDownlink).GetCodexTunnelOpenResult().GetOpened(); got == nil {
		t.Fatal("second worker did not open")
	}
	f.data(f.worker, f.frame(1))
	if got := f.drecv().GetCodexTunnelData().GetSeq(); got != 1 {
		t.Fatalf("first data = %d", got)
	}
	if got := f.recv(other).(*pb.WorkerDownlink).GetCodexTunnelCredit().GetTunnelId(); got != o.TunnelId {
		t.Fatalf("waiting direction's credit = %q", got)
	}
	f.r.mu.Lock()
	oldCredit := f.r.routes[f.open.TunnelId].toDaemon.in != nil
	f.r.mu.Unlock()
	if oldCredit {
		t.Fatal("writing direction renewed credit ahead of the waiter")
	}
}

// A real SQLite writer holds a transaction while the relay processes a
// credited frame and its reverse Ack.
func TestCodexRelayDoesNotWaitForSlowStore(t *testing.T) {
	db, err := sqlite.Open(t.Context(), sqlitetest.Path(t), sqlite.Options{})
	must(t, err)
	t.Cleanup(func() { _ = db.Close() })
	f := newRelayFixture(t)
	f.order(f.open)
	f.opened(false, 0)
	entered, finished := make(chan struct{}), make(chan struct{})
	var once sync.Once
	var storeErr error
	f.st.set(func(_, _, _, _, _, _ string, _ int64) (store.CodexTunnelAuthority, error) {
		once.Do(func() {
			storeErr = db.Tx(t.Context(), func(ctx context.Context, _ store.Ops) error {
				close(entered)
				timer := time.NewTimer(3 * time.Second)
				defer timer.Stop()
				select {
				case <-timer.C:
					return nil
				case <-ctx.Done():
					return ctx.Err()
				}
			})
			close(finished)
		})
		return store.CodexTunnelAuthority{DeviceValid: true, BootCurrent: true, LiveLease: true}, storeErr
	})
	f.r.wakeAuthority()
	wait.Recv(t, entered)
	f.data(f.worker, f.frame(1))
	if got := f.drecv().GetCodexTunnelData().GetSeq(); got != 1 {
		t.Fatalf("data during the store transaction = %d", got)
	}
	f.send(f.daemon, &pb.DaemonUplink{Payload: &pb.DaemonUplink_CodexTunnelAck{
		CodexTunnelAck: &pb.CodexTunnelAck{TunnelId: f.open.TunnelId, ReceivedSeq: 1},
	}})
	for {
		d := f.wrecv()
		if ack := d.GetCodexTunnelAck(); ack != nil && ack.ReceivedSeq == 1 {
			break
		}
		if d.GetCodexTunnelCredit() == nil {
			t.Fatalf("unexpected frame while checking authority: %v", d)
		}
	}
	select {
	case <-finished:
		t.Fatal("relay waited for the store transaction")
	default:
	}
	wait.Recv(t, finished)
	f.r.mu.Lock()
	open := f.r.routes[f.open.TunnelId].opened
	f.r.mu.Unlock()
	if !open {
		t.Fatal("slow revalidation closed the tunnel")
	}
}

func TestCodexRelayAuthorityFailureMustPersist(t *testing.T) {
	f := newRelayFixture(t)
	f.order(f.open)
	f.opened(false, 0)
	f.st.set(func(_, _, _, _, _, _ string, _ int64) (store.CodexTunnelAuthority, error) {
		return store.CodexTunnelAuthority{}, errors.New("temporarily unavailable")
	})
	f.r.readAuthority(f.ctx)
	f.clk.Advance(authorityGrace - time.Millisecond)
	f.r.readAuthority(f.ctx)
	f.data(f.worker, f.frame(1))
	if got := f.drecv().GetCodexTunnelData().GetSeq(); got != 1 {
		t.Fatal("transient authority failure ended a live tunnel")
	}
	if f.wrecv().GetCodexTunnelCredit() == nil {
		t.Fatal("worker did not regain credit")
	}
	f.clk.Advance(time.Millisecond)
	f.r.readAuthority(f.ctx)
	f.assertClosed(pb.CodexTunnelClose_REASON_AUTHORITY_UNAVAILABLE)
	f.marked(1)
}

func TestCodexRelaySuccessfulReattachResetsAuthorityFailure(t *testing.T) {
	f := newRelayFixture(t)
	f.order(f.open)
	f.opened(false, 0)
	f.st.set(func(_, _, _, _, _, _ string, _ int64) (store.CodexTunnelAuthority, error) {
		return store.CodexTunnelAuthority{}, errors.New("temporarily unavailable")
	})
	f.r.readAuthority(f.ctx)
	old := f.worker.ep
	f.r.Disconnect(old)
	if f.drecv().GetCodexTunnelSuspended() == nil {
		t.Fatal("daemon did not get suspended")
	}
	f.st.set(func(_, _, _, _, _, _ string, _ int64) (store.CodexTunnelAuthority, error) {
		return store.CodexTunnelAuthority{DeviceValid: true, BootCurrent: true, LiveLease: true}, nil
	})
	f.worker = f.link(true, old.Boot)
	o := proto.CloneOf(f.open)
	o.ReceivedSeq = new(uint64(0))
	f.order(o)
	f.r.mu.Lock()
	failedSince := f.r.routes[o.TunnelId].firstFailure
	f.r.mu.Unlock()
	if !failedSince.IsZero() {
		t.Fatalf("successful reattach kept the previous authority failure since %v", failedSince)
	}
	f.opened(true, 0)
}

func TestCodexRelayRetainsOpenAcrossInstallFlap(t *testing.T) {
	f := newRelayFixture(t)
	f.order(f.open)
	old := f.worker.ep
	f.r.Disconnect(old)
	if f.drecv().GetCodexTunnelSuspended() == nil {
		t.Fatal("daemon did not get suspended")
	}
	f.clk.Advance(3 * time.Minute)
	f.r.sweep()
	f.worker = f.link(true, old.Boot)
	o := proto.CloneOf(f.open)
	o.ReceivedSeq = new(uint64(0))
	f.r.Open(f.ctx, f.worker.ep, 17, o, func() bool { return true })
	f.r.mu.Lock()
	route := f.r.routes[o.TunnelId]
	waiting := route != nil && route.finish != nil && route.orderDetached && route.nextOpen != nil
	f.r.mu.Unlock()
	if !waiting {
		t.Fatal("reattach must wait for the live daemon's install result")
	}
	f.r.Result(f.daemon.ep, &pb.CodexTunnelOpenResult{TunnelId: o.TunnelId,
		Result: &pb.CodexTunnelOpenResult_Opened_{Opened: &pb.CodexTunnelOpenResult_Opened{}}})
	if got := f.drecv().GetOpenCodexTunnel().GetOpen(); !proto.Equal(got, o) {
		t.Fatalf("reattach order = %v", got)
	}
	f.opened(true, 0)
}

func TestCodexRelayConsumedResultIsNotWaitedForAgain(t *testing.T) {
	f := newRelayFixture(t)
	f.order(f.open)
	first := f.worker.ep
	f.st.set(func(_, _, _, _, _, _ string, _ int64) (store.CodexTunnelAuthority, error) {
		return store.CodexTunnelAuthority{}, errors.New("temporarily unavailable")
	})
	f.r.Result(f.daemon.ep, &pb.CodexTunnelOpenResult{TunnelId: f.open.TunnelId,
		Result: &pb.CodexTunnelOpenResult_Opened_{Opened: &pb.CodexTunnelOpenResult_Opened{}}})
	f.r.Disconnect(first)
	if f.drecv().GetCodexTunnelSuspended() == nil {
		t.Fatal("daemon did not get suspended")
	}
	f.st.set(func(_, _, _, _, _, _ string, _ int64) (store.CodexTunnelAuthority, error) {
		return store.CodexTunnelAuthority{DeviceValid: true, BootCurrent: true, LiveLease: true}, nil
	})
	f.worker = f.link(true, first.Boot)
	o := proto.CloneOf(f.open)
	o.ReceivedSeq = new(uint64(0))
	f.order(o)
	f.opened(true, 0)
}

func TestCodexRelayStateLostMarksEstablishedRoute(t *testing.T) {
	for _, established := range []bool{false, true} {
		t.Run(fmt.Sprint(established), func(t *testing.T) {
			f := newRelayFixture(t)
			f.order(f.open)
			if established {
				f.opened(false, 0)
			}
			old := f.daemon
			f.r.Disconnect(old.ep)
			if !established && f.wrecv().GetCodexTunnelOpenResult().GetRejected().GetCode() != pb.CodexTunnelOpenResult_Rejected_CODE_DEVICE_OFFLINE {
				t.Fatal("worker did not receive its refusal")
			}
			if f.wrecv().GetCodexTunnelSuspended() == nil {
				t.Fatal("worker did not get suspended")
			}
			f.daemon = f.link(false, old.ep.Boot)
			o := proto.CloneOf(f.open)
			o.ReceivedSeq = new(uint64(0))
			f.order(o)
			f.r.Result(f.daemon.ep, rejection(o.TunnelId, pb.CodexTunnelOpenResult_Rejected_CODE_STATE_LOST))
			if got := f.wrecv().GetCodexTunnelOpenResult().GetRejected().GetCode(); got != pb.CodexTunnelOpenResult_Rejected_CODE_STATE_LOST {
				t.Fatalf("reattach refused with %s", got)
			}
			f.released()
			f.st.mu.Lock()
			marked := f.st.marked
			f.st.mu.Unlock()
			if (marked == 1) != established {
				t.Fatalf("recorded %d losses before removing route", marked)
			}
		})
	}
}

func TestCodexRelayOpeningExpiryDoesNotMarkLoss(t *testing.T) {
	f := newRelayFixture(t)
	f.order(f.open)
	f.r.Disconnect(f.worker.ep)
	if f.drecv().GetCodexTunnelSuspended() == nil {
		t.Fatal("daemon did not get suspended")
	}
	f.clk.Advance(openTime)
	f.r.sweep()
	f.released()
	f.r.mu.Lock()
	defer f.r.mu.Unlock()
	if f.r.routes[f.open.TunnelId] != nil {
		t.Fatal("never-opened route was retained after its deadline")
	}
	f.marked(0)
}

func TestCodexRelayRetriesRefusalAndCloseAfterAllowanceExhaustion(t *testing.T) {
	f := newRelayFixture(t)
	f.order(f.open)
	f.opened(false, 0)
	f.r.Disconnect(f.daemon.ep)
	if f.wrecv().GetCodexTunnelSuspended() == nil {
		t.Fatal("worker did not get suspension")
	}
	f.released()
	resume := f.worker.gate.stopWrites()
	link := f.worker.ep
	dummy := rejection(f.open.TunnelId, pb.CodexTunnelOpenResult_Rejected_CODE_DEVICE_OFFLINE)
	for _, size := range []int{6000, 0} {
		dummy.GetRejected().Message = strings.Repeat("x", size)
		for {
			_, err := link.send(dummy, 11, nil)
			if err == wire.ErrBusy {
				break
			}
			must(t, err)
		}
	}
	o := proto.CloneOf(f.open)
	o.ReceivedSeq = new(uint64(0))
	f.r.Open(f.ctx, link, 17, o, func() bool { return true })
	f.r.DeviceRevoked(f.daemon.ep.ID, f.daemon.ep.Credential)
	f.r.mu.Lock()
	pending := f.r.refusals[link][17].result != nil && f.r.routes[o.TunnelId].workerWritten == nil
	f.r.mu.Unlock()
	if !pending || !link.live() {
		t.Fatal("allowance exhaustion did not preserve refusal, close and physical link")
	}
	resume()
	wait.For(t, func() bool { return link.Link.Stats().QueuedMessages == 0 })
	f.r.sweep()
	for received := 0; received < 2; {
		switch msg := f.wrecv(); {
		case msg.GetRequestId() == 11:
			continue
		case msg.GetRequestId() == 17 && msg.GetCodexTunnelOpenResult().GetRejected().GetCode() == pb.CodexTunnelOpenResult_Rejected_CODE_DEVICE_OFFLINE:
			received++
		case msg.GetCodexTunnelClose().GetReason() == pb.CodexTunnelClose_REASON_DEVICE_REVOKED:
			received++
		default:
			t.Fatalf("unexpected retry delivery: %v", msg)
		}
	}
	f.released()
}

func TestCodexRelayPausesDataWhenLeaseAuthorityIsInvalidated(t *testing.T) {
	f := newRelayFixture(t)
	f.order(f.open)
	f.opened(false, 0)
	entered, release := make(chan struct{}), make(chan struct{})
	var once sync.Once
	stop := sync.OnceFunc(func() { close(release) })
	t.Cleanup(stop)
	f.st.set(func(_, _, _, _, _, _ string, _ int64) (store.CodexTunnelAuthority, error) {
		once.Do(func() { close(entered) })
		select {
		case <-release:
		case <-t.Context().Done():
		}
		return store.CodexTunnelAuthority{DeviceValid: true, BootCurrent: true}, nil
	})
	f.r.LeaseChanged(store.Session{Agent: store.AgentCodex, DeviceID: f.open.DeviceId}, f.worker.ep.ID, f.worker.ep.Boot)
	wait.Recv(t, entered)
	f.data(f.worker, f.frame(1))
	wait.For(t, func() bool {
		f.r.mu.Lock()
		defer f.r.mu.Unlock()
		return f.r.routes[f.open.TunnelId].toDaemon.pending != nil
	})
	if got := f.daemon.ep.Link.Stats().QueuedMessages; got != 0 {
		t.Fatalf("queued %d frames without a current lease check", got)
	}
	stop()
	f.assertClosed(pb.CodexTunnelClose_REASON_LEASE_ENDED)
}
