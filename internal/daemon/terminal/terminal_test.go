package terminal

import (
	"bytes"
	"errors"
	"os"
	"runtime"
	"strings"
	"syscall"
	"testing"
	"time"

	pb "github.com/EricWvi/circus/gen/go/circus/v1"
	"github.com/EricWvi/circus/internal/clock"
	"github.com/EricWvi/circus/internal/execguard"
	"github.com/EricWvi/circus/internal/testutil/leakcheck"
	"github.com/EricWvi/circus/internal/testutil/wait"
	"github.com/EricWvi/circus/internal/wire"
	"github.com/EricWvi/circus/internal/wire/wiretest"
)

func TestMain(m *testing.M) {
	if len(os.Args) > 3 && os.Args[2] == "exec-guard" {
		runtime.LockOSThread()
		os.Exit(execguard.Run(os.Args[3:], os.Stderr))
	}
	os.Exit(leakcheck.Run(m, leakcheck.Config{}))
}

func TestTitle(t *testing.T) {
	var o osc
	var got []string
	for _, b := range []byte("plain\x1b]0;  a\n世\t界  \a\x1b]1;ignore\a\x1b]2;" + strings.Repeat("界", 300) + "\x1b\\") {
		o.feed([]byte{b}, func(s string) { got = append(got, s) })
	}
	if len(got) != 2 || got[0] != "a世界" || got[1] != strings.Repeat("界", 256) {
		t.Fatalf("titles %q", got)
	}
}

func TestRingWindow(t *testing.T) {
	var r ring
	r.append(bytes.Repeat([]byte{'a'}, capacity+37))
	c := cursor{reset: true}
	for i := range window / frameSize {
		o := c.next(&r)
		if o.Offset != uint64(37+i*frameSize) || o.Reset_ != (i == 0) || len(o.Data) != frameSize {
			t.Fatal("unexpected replay position")
		}
	}
	r.append(bytes.Repeat([]byte{'b'}, capacity+1))
	if c.next(&r) != nil {
		t.Fatal("full window advanced")
	}
	c.ack += 100
	o := c.next(&r)
	if !o.Reset_ || o.Offset != r.end-capacity || !bytes.Equal(o.Data, bytes.Repeat([]byte{'b'}, 100)) || c.next(&r) != nil {
		t.Fatal("window or gap")
	}
	for _, pos := range []uint64{r.end - capacity, r.end - 1, r.end, r.end + 1} {
		c = cursor{pos: pos, ack: pos}
		o = c.next(&r)
		if pos == r.end {
			if o != nil {
				t.Fatal("duplicate data")
			}
			continue
		}
		if o.Reset_ != (pos > r.end) {
			t.Fatal("resume")
		}
	}
}

func terminalLink(t *testing.T) (*wire.Link, *wire.Link) {
	t.Helper()
	a, b := wiretest.Pipe(wiretest.Options{})
	makeLink := func(c wire.Conn, side wire.Side) *wire.Link {
		l, err := wire.New(c, side, wire.Options{DisableHeartbeat: true})
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { l.Close() })
		return l
	}
	return makeLink(a, wire.DaemonSide), makeLink(b, wire.DaemonControlSide)
}

func TestPTY(t *testing.T) {
	leakcheck.Track(t)
	dir := t.TempDir()
	t.Setenv("HOME", dir)
	l, peer := terminalLink(t)
	m := New(clock.Real{}, "boot")
	t.Cleanup(m.Shutdown)
	m.Connect(l, func(error) { t.Error("uplink failed") })
	receive := func() *pb.DaemonUplink {
		msg, err := peer.Receive(wait.Ctx(t))
		if err != nil {
			t.Fatal(err)
		}
		return msg.(*pb.DaemonUplink)
	}
	if receive().GetTerminalReport() == nil {
		t.Fatal("missing snapshot")
	}
	open := func(cwd string) *pb.TerminalResult {
		q := &pb.TerminalOpen{Cwd: cwd, Record: &pb.TerminalRecord{Terminal: &pb.Terminal{TerminalId: "id", SessionId: "session", Cols: 80, Rows: 24}}}
		m.Handle(l, &pb.DaemonDownlink{Payload: &pb.DaemonDownlink_TerminalOpen{TerminalOpen: q}})
		return receive().GetTerminalResult()
	}
	if open(dir+"/missing").Error == "" {
		t.Fatal("missing cwd")
	}
	if r := open(dir); r.Error != "" {
		t.Fatal(r.Error)
	}
	input := func(s string) {
		m.Handle(l, &pb.DaemonDownlink{Payload: &pb.DaemonDownlink_TerminalInput{TerminalInput: &pb.TerminalInput{TerminalId: "id", Data: []byte(s)}}})
	}
	input("printf 'path=%s\\n' \"$PWD\"; stty size; printf '\\033]0;ready\\007'\r")
	if receive().GetTerminalState().GetTitle() != "ready" {
		t.Fatal("title")
	}
	check := func(session string, wantBusy bool) {
		t.Helper()
		order := &pb.TerminalCheck{RequestId: "check", Check: &pb.CheckTerminalBusyRequest{SessionId: session, TerminalIds: []string{"gone", "id"}}}
		m.Handle(l, &pb.DaemonDownlink{Payload: &pb.DaemonDownlink_TerminalCheck{TerminalCheck: order}})
		for {
			msg := receive()
			if msg.GetTerminalExit() != nil {
				t.Fatal("check closed the shell")
			}
			if r := msg.GetTerminalResult(); r != nil {
				if r.RequestId != "check" || (wantBusy && (len(r.BusyTerminalIds) != 1 || r.BusyTerminalIds[0] != "id")) || (!wantBusy && len(r.BusyTerminalIds) != 0) {
					t.Fatalf("check %q: %v", session, r)
				}
				return
			}
		}
	}
	check("session", false)
	watch := func() {
		m.Handle(l, &pb.DaemonDownlink{Payload: &pb.DaemonDownlink_TerminalWatch{TerminalWatch: &pb.TerminalWatch{SubscriptionId: "view", Subscribe: &pb.TerminalSubscribe{TerminalId: "id"}}}})
	}
	watch()
	var data bytes.Buffer
	expect := func(s string) {
		for !strings.Contains(data.String(), s) {
			msg := receive()
			if msg.GetTerminalExit() != nil {
				t.Fatal("shell exited early")
			}
			if o := msg.GetTerminalFrame().GetOutput(); o != nil {
				if o.Reset_ {
					data.Reset()
				}
				data.Write(o.Data)
			}
		}
	}
	expect("path=" + dir)
	expect("24 80")
	m.Handle(l, &pb.DaemonDownlink{Payload: &pb.DaemonDownlink_TerminalResize{TerminalResize: &pb.TerminalResize{TerminalId: "id", Cols: 99, Rows: 33}}})
	input("stty size\r")
	expect("33 99")
	input("sh -c 'trap \"\" HUP; trap \"echo re\\\\paint\" WINCH; echo b\"u\"sy; while :; do read x; done'\r")
	expect("busy")
	watch()
	expect("repaint\r\n")
	check("other", false)
	check("session", true)
	closeShell := func(force bool) *pb.TerminalResult {
		m.Handle(l, &pb.DaemonDownlink{Payload: &pb.DaemonDownlink_TerminalStop{TerminalStop: &pb.TerminalStop{RequestId: "stop", Close: &pb.CloseTerminalRequest{TerminalId: "id", Force: force}}}})
		for {
			if r := receive().GetTerminalResult(); r != nil {
				return r
			}
		}
	}
	if !closeShell(false).Busy {
		t.Fatal("foreground program not detected")
	}
	m.mu.Lock()
	term := m.live["id"]
	m.mu.Unlock()
	if closeShell(true).Busy {
		t.Fatal("forced close refused")
	}
	wait.Recv(t, term.done)
	if !errors.Is(syscall.Kill(term.pid, 0), syscall.ESRCH) {
		t.Fatal("shell survived")
	}
}

func TestCoalescedTitle(t *testing.T) {
	clk := clock.New()
	m := New(clk, "boot")
	term := &term{record: &pb.TerminalRecord{Terminal: &pb.Terminal{TerminalId: "id"}}, done: make(chan struct{})}
	m.live["id"] = term
	m.title(term, "first")
	m.wg.Wait()
	m.title(term, "second")
	m.title(term, "last")
	wait.For(t, func() bool { return clk.Waiters() > 0 })
	m.mu.Lock()
	if term.record.Terminal.Title != "first" {
		t.Error("title changed before the next second")
	}
	m.mu.Unlock()
	clk.Advance(time.Second)
	m.wg.Wait()
	if term.record.Terminal.Title != "last" {
		t.Fatal("latest title lost")
	}
}

// The program must finish even while its subscriber withholds all credit.
func TestPTYWindow(t *testing.T) {
	t.Setenv("HOME", t.TempDir())
	leakcheck.Track(t)
	l, peer := terminalLink(t)
	m := New(clock.Real{}, "boot")
	t.Cleanup(m.Shutdown)
	m.Connect(l, func(error) { t.Error("uplink failed") })
	q := &pb.TerminalOpen{Cwd: t.TempDir(), Record: &pb.TerminalRecord{Terminal: &pb.Terminal{TerminalId: "id", SessionId: "session", Cols: 80, Rows: 24}}}
	m.Handle(l, &pb.DaemonDownlink{Payload: &pb.DaemonDownlink_TerminalOpen{TerminalOpen: q}})
	for {
		msg, err := peer.Receive(wait.Ctx(t))
		if err != nil {
			t.Fatal(err)
		}
		if q := msg.(*pb.DaemonUplink).GetTerminalResult(); q != nil {
			if q.Error != "" {
				t.Fatal(q.Error)
			}
			break
		}
	}
	m.Handle(l, &pb.DaemonDownlink{Payload: &pb.DaemonDownlink_TerminalWatch{TerminalWatch: &pb.TerminalWatch{SubscriptionId: "view", Subscribe: &pb.TerminalSubscribe{TerminalId: "id"}}}})
	data := []byte("dd if=/dev/zero bs=65536 count=20 2>/dev/null; printf '\\033]2;finished\\007'\r")
	m.Handle(l, &pb.DaemonDownlink{Payload: &pb.DaemonDownlink_TerminalInput{TerminalInput: &pb.TerminalInput{TerminalId: "id", Data: data}}})
	ctx := wait.Ctx(t)
	for {
		msg, err := peer.Receive(ctx)
		if err != nil {
			t.Fatal(err)
		}
		if msg.(*pb.DaemonUplink).GetTerminalState().GetTitle() == "finished" {
			break
		}
	}
	m.mu.Lock()
	running := m.live["id"]
	m.mu.Unlock()
	wait.For(t, func() bool {
		running.mu.Lock()
		defer running.mu.Unlock()
		sub := running.subs["view"]
		return running.ring.end > capacity && sub.pos-sub.ack == window
	})
}
