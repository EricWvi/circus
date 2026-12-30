package terminal

import (
	"bytes"
	"context"
	"errors"
	"math/rand/v2"
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"syscall"
	"testing"
	"time"

	pb "github.com/EricWvi/circus/gen/go/circus/v1"
	"github.com/EricWvi/circus/internal/clock"
	"github.com/EricWvi/circus/internal/testutil/leakcheck"
	"github.com/EricWvi/circus/internal/testutil/wait"
	"github.com/EricWvi/circus/internal/wire"
)

func TestRingAgainstReference(t *testing.T) {
	rng := rand.New(rand.NewPCG(83, 217))
	data := make([]byte, 3*capacity+651)
	for i := range data {
		data[i] = byte(rng.Uint32())
	}
	var r ring
	for start, end := range []int{capacity - 103, capacity + 137, capacity + frameSize, 2*capacity - 1, len(data)} {
		r.append(data[r.end:end])
		if r.end != uint64(end) {
			t.Fatal("incorrect end")
		}
		first := max(0, end-capacity)
		for _, pos := range []int{max(0, first-1), first, first + 111, capacity - 96, end - 1, end, end + 1} {
			c := cursor{pos: uint64(pos), ack: uint64(pos)}
			o := c.next(&r)
			if pos == end {
				if o != nil {
					t.Fatal("unexpected replay")
				}
				continue
			}
			reset := pos < first || pos > end
			want := pos
			if reset {
				want = first
			}
			if o == nil || o.Reset_ != reset || o.Offset != uint64(want) || !bytes.Equal(o.Data, data[want:min(want+frameSize, end)]) {
				t.Fatalf("append %d position %d oldest %d", start, pos, first)
			}
		}
	}
}

type rig struct {
	t          *testing.T
	m          *Manager
	link, peer *wire.Link
	dir        string
	ctx        context.Context
}

func newRig(t *testing.T, clk clock.Clock) *rig {
	t.Helper()
	leakcheck.Track(t)
	dir := t.TempDir()
	t.Setenv("HOME", dir)
	l, peer := terminalLink(t)
	m := New(clk, "test")
	m.lookup = func(context.Context) string { return "/bin/bash" }
	t.Cleanup(m.Shutdown)
	m.Connect(l, func(err error) { t.Errorf("link: %v", err) })
	h := &rig{t, m, l, peer, dir, wait.Ctx(t)}
	if h.read().GetTerminalReport() == nil {
		t.Fatal("missing report")
	}
	return h
}

func (h *rig) read() *pb.DaemonUplink {
	h.t.Helper()
	u, err := h.peer.Receive(h.ctx)
	if err != nil {
		h.t.Fatal(err)
	}
	return u.(*pb.DaemonUplink)
}

func (h *rig) start(id string) {
	h.startIn(id, "")
}

func (h *rig) startIn(id, directory string) {
	q := &pb.TerminalOpen{Cwd: h.dir, Directory: directory, Record: &pb.TerminalRecord{Terminal: &pb.Terminal{TerminalId: id, SessionId: "s", Cols: 100, Rows: 24}}}
	h.m.Handle(h.link, &pb.DaemonDownlink{Payload: &pb.DaemonDownlink_TerminalOpen{TerminalOpen: q}})
}

func (h *rig) open(id string) *term {
	h.t.Helper()
	h.start(id)
	for {
		if r := h.read().GetTerminalResult(); r != nil {
			if r.RequestId != id || r.Error != "" {
				h.t.Fatal(r)
			}
			h.m.mu.Lock()
			defer h.m.mu.Unlock()
			return h.m.live[id]
		}
	}
}

func (h *rig) input(id, text string) {
	h.m.Handle(h.link, &pb.DaemonDownlink{Payload: &pb.DaemonDownlink_TerminalInput{TerminalInput: &pb.TerminalInput{TerminalId: id, Data: []byte(text)}}})
}

func (h *rig) watch(id, sub string) {
	h.m.Handle(h.link, &pb.DaemonDownlink{Payload: &pb.DaemonDownlink_TerminalWatch{TerminalWatch: &pb.TerminalWatch{SubscriptionId: sub, Subscribe: &pb.TerminalSubscribe{TerminalId: id}}}})
}

func (h *rig) close(id string, force bool) bool {
	h.m.Handle(h.link, &pb.DaemonDownlink{Payload: &pb.DaemonDownlink_TerminalStop{TerminalStop: &pb.TerminalStop{RequestId: "stop", Close: &pb.CloseTerminalRequest{TerminalId: id, Force: force}}}})
	for {
		if r := h.read().GetTerminalResult(); r != nil {
			return r.Busy
		}
	}
}

func (h *rig) ack(id, sub string, n uint64) {
	h.m.Handle(h.link, &pb.DaemonDownlink{Payload: &pb.DaemonDownlink_TerminalConsumed{TerminalConsumed: &pb.TerminalConsumed{SubscriptionId: sub, Ack: &pb.TerminalAck{TerminalId: id, Offset: n}}}})
}

func TestStartDeadline(t *testing.T) {
	clk := clock.New()
	h := newRig(t, clk)
	blocked := make(chan struct{}, 4)
	h.m.lookup = func(ctx context.Context) string { blocked <- struct{}{}; <-ctx.Done(); return "/bin/bash" }
	for i := range 4 {
		h.start(strconv.Itoa(i))
		wait.Recv(t, blocked)
	}
	h.start("extra")
	if r := h.read().GetTerminalResult(); r.RequestId != "extra" || r.Error == "" {
		t.Fatal("start limit")
	}
	clk.Advance(10 * time.Second)
	for range 4 {
		if r := h.read().GetTerminalResult(); !strings.Contains(r.GetError(), "timed out") {
			t.Fatal("missing start timeout")
		}
	}
	wait.For(t, func() bool { h.m.mu.Lock(); defer h.m.mu.Unlock(); return len(h.m.starting) == 0 })
	h.start("stale")
	wait.Recv(t, blocked)
	h.m.Disconnect(h.link)
	h.m.wg.Wait()
	if len(h.m.live) != 0 || len(h.m.starting) != 0 {
		t.Fatal("abandoned start retained")
	}
}

func TestExitDrain(t *testing.T) {
	h := newRig(t, clock.Real{})
	for _, tc := range []struct {
		command string
		status  int32
	}{{"head -c 131072 /dev/zero; printf 'FI%s\\n' NAL; exit 37", 37}, {"kill -KILL $$", 137}} {
		h.open("id")
		h.watch("id", "one")
		h.input("id", tc.command+"\r")
		var data bytes.Buffer
		for {
			u := h.read()
			if frame := u.GetTerminalFrame(); frame != nil {
				data.Write(frame.Output.Data)
			}
			if exit := u.GetTerminalExit(); exit != nil {
				if exit.ExitCode != tc.status || exit.Reason != pb.TerminalClosed_REASON_EXITED {
					t.Fatal(exit)
				}
				if tc.status == 37 && (!bytes.Contains(data.Bytes(), append(make([]byte, 131072), []byte("FINAL\r\n")...)) || bytes.Count(data.Bytes(), []byte{0}) != 131072) {
					t.Fatalf("incomplete output before exit, got %d bytes, zero count %d, first %d, last %d, final offset %d", data.Len(), bytes.Count(data.Bytes(), []byte{0}), bytes.IndexByte(data.Bytes(), 0), bytes.LastIndexByte(data.Bytes(), 0), bytes.Index(data.Bytes(), []byte("FINAL\r\n")))
				}
				break
			}
		}
	}
}

func TestIndependentReadersAndDisconnect(t *testing.T) {
	h := newRig(t, clock.Real{})
	term := h.open("id")
	h.watch("id", "slow")
	h.watch("id", "fast")
	h.input("id", "head -c 524288 /dev/zero; printf 'FI%s\\n' NAL\r")
	var fast bytes.Buffer
	slow := 0
	for slow < window || !bytes.Contains(fast.Bytes(), []byte("FINAL\r\n")) {
		f := h.read().GetTerminalFrame()
		if f == nil {
			continue
		}
		if f.SubscriptionId == "slow" {
			slow += len(f.Output.Data)
			continue
		}
		fast.Write(f.Output.Data)
		h.ack("id", "fast", f.Output.Offset+uint64(len(f.Output.Data)))
	}
	if slow != window || bytes.Count(fast.Bytes(), []byte{0}) != 524288 {
		t.Fatal("subscriptions not independent")
	}
	for _, offset := range []uint64{7, 6, 7, window + 1000} {
		h.ack("id", "slow", offset)
		term.mu.Lock()
		got := term.subs["slow"].ack
		term.mu.Unlock()
		if got != 7 {
			t.Fatal("invalid acknowledgement accepted")
		}
	}
	h.m.Handle(h.link, &pb.DaemonDownlink{Payload: &pb.DaemonDownlink_TerminalUnwatch{TerminalUnwatch: &pb.TerminalUnwatch{TerminalId: "id", SubscriptionId: "fast"}}})
	term.mu.Lock()
	fastGone := term.subs["fast"] == nil
	slowSub := term.subs["slow"]
	term.mu.Unlock()
	if !fastGone || slowSub == nil {
		t.Fatal("page disconnect affected other subscriptions")
	}
	h.m.Disconnect(h.link)
	wait.Recv(t, slowSub.drained)
	term.mu.Lock()
	defer term.mu.Unlock()
	if len(term.subs) != 0 {
		t.Fatal("subscriptions survived disconnect")
	}
}

func TestBlockedInput(t *testing.T) {
	h := newRig(t, clock.Real{})
	slow := h.open("slow")
	h.open("fast")
	h.input("slow", "stty raw -echo; printf '\\033]2;blocked\\007'; sleep 60\r")
	for h.read().GetTerminalState().GetTitle() != "blocked" {
	}
	chunk := strings.Repeat("x", 64<<10)
	for range 80 {
		h.input("slow", chunk)
	}
	slow.mu.Lock()
	pending := len(slow.input) + slow.writing
	slow.mu.Unlock()
	if pending != 1<<20 {
		t.Fatalf("pending input %d", pending)
	}
	h.watch("fast", "reader")
	h.input("fast", "printf 'respon%s\\n' sive\r")
	var got bytes.Buffer
	for !strings.Contains(got.String(), "responsive") {
		got.Write(h.read().GetTerminalFrame().GetOutput().GetData())
	}
}

func TestProcessTree(t *testing.T) {
	h := newRig(t, clock.Real{})
	idle := h.open("idle")
	h.input("idle", "printf '\\033]2;idle\\007'\r")
	for h.read().GetTerminalState().GetTitle() != "idle" {
	}
	if h.close("idle", false) {
		t.Fatal("idle close refused")
	}
	wait.Recv(t, idle.done)
	h.open("busy")
	names := []string{"foreground", "background"}
	if runtime.GOOS == "linux" {
		names = append(names, "detached")
		h.input("busy", "setsid sh -c 'trap \"\" HUP; echo $$ > detached; exec sleep 120' &\r")
	}
	h.input("busy", "sh -c 'trap \"\" HUP; echo $$ > background; exec sleep 120' &\r")
	h.input("busy", "sh -c 'trap \"\" HUP; echo $$ > foreground; exec sleep 120'\r")
	var pids []int
	for _, name := range names {
		var pid int
		wait.For(t, func() bool {
			data, _ := os.ReadFile(filepath.Join(h.dir, name))
			pid, _ = strconv.Atoi(strings.TrimSpace(string(data)))
			return pid > 1
		})
		pids = append(pids, pid)
	}
	if !h.close("busy", false) {
		t.Fatal("running program was not busy")
	}
	start := time.Now()
	if h.close("busy", true) {
		t.Fatal("forced close refused")
	}
	if time.Since(start) < 2*time.Second {
		t.Fatal("SIGHUP grace was skipped")
	}
	for i, pid := range pids {
		if runtime.GOOS == "darwin" {
			// macOS reparents background jobs to launchd. Allow it to reap
			// the process after the supervisor has sent SIGKILL.
			wait.For(t, func() bool { return errors.Is(syscall.Kill(pid, 0), syscall.ESRCH) })
		}
		if !errors.Is(syscall.Kill(pid, 0), syscall.ESRCH) {
			t.Errorf("%s survived", names[i])
		}
	}
}

func TestExitWithFullWindow(t *testing.T) {
	clk := clock.New()
	h := newRig(t, clk)
	term := h.open("id")
	h.input("id", "head -c 262144 /dev/zero; printf '\\033]2;full\\007'\r")
	for h.read().GetTerminalState().GetTitle() != "full" {
	}
	offset, ack := uint64(window), uint64(0)
	h.m.Handle(h.link, &pb.DaemonDownlink{Payload: &pb.DaemonDownlink_TerminalWatch{TerminalWatch: &pb.TerminalWatch{
		SubscriptionId: "slow", Subscribe: &pb.TerminalSubscribe{TerminalId: "id", ResumeOffset: &offset}, Acknowledged: &ack,
	}}})
	h.input("id", "exit 11\r")
	wait.For(t, func() bool { term.mu.Lock(); defer term.mu.Unlock(); return term.eof })
	clk.Advance(500 * time.Millisecond)
	if e := h.read().GetTerminalExit(); e == nil || e.ExitCode != 11 {
		t.Fatal("stalled reader delayed exit or exceeded credit")
	}
}

func TestRepaintOnResumedReplay(t *testing.T) {
	if repaintRows(1) != 2 || repaintRows(24) != 23 {
		t.Fatal("invalid transient row count")
	}
	h := newRig(t, clock.Real{})
	term := h.open("id")
	h.input("id", "sh -c 'trap \"echo re\\\\paint\" WINCH; printf \"\\\\033]2;ready\\\\007\"; while :; do read x; done'\r")
	for h.read().GetTerminalState().GetTitle() != "ready" {
	}
	term.mu.Lock()
	pos := term.ring.end - 1
	term.mu.Unlock()
	h.m.Handle(h.link, &pb.DaemonDownlink{Payload: &pb.DaemonDownlink_TerminalWatch{TerminalWatch: &pb.TerminalWatch{
		SubscriptionId: "resumed", Subscribe: &pb.TerminalSubscribe{TerminalId: "id", ResumeOffset: &pos}, ReplayPending: true,
	}}})
	var data bytes.Buffer
	for !bytes.Contains(data.Bytes(), []byte("repaint\r\n")) {
		f := h.read().GetTerminalFrame()
		if f == nil {
			continue
		}
		if f.Output.Reset_ || f.ReplayPending {
			t.Fatal("failed to catch up from a valid offset")
		}
		data.Write(f.Output.Data)
	}
}

func TestTerminalStartDirectory(t *testing.T) {
	h := newRig(t, clock.Real{})
	root, err := filepath.EvalSymlinks(h.dir)
	if err != nil {
		t.Fatal(err)
	}
	outside, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(filepath.Join(root, "sub dir"), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(outside, filepath.Join(root, "link")); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, "file"), nil, 0600); err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct{ id, directory, want string }{
		{"file", "file", ""},
		{"missing", "missing", ""},
		{"relative", "sub dir", filepath.Join(root, "sub dir")},
		{"absolute", outside, outside},
		{"symlink", "link", outside},
		{"default", "", root},
	} {
		h.startIn(tc.id, tc.directory)
		r := h.read().GetTerminalResult()
		if r.GetRequestId() != tc.id {
			t.Fatalf("%s: %v", tc.id, r)
		}
		if tc.want == "" {
			if r.Error == "" || r.Terminal != nil {
				t.Fatalf("%s: expected start failure, got %v", tc.id, r)
			}
			continue
		}
		if r.Error != "" || r.GetTerminal().GetShell() != "bash" {
			t.Fatalf("%s: %v", tc.id, r)
		}
		h.watch(tc.id, "view")
		h.input(tc.id, "printf 'started=%s\\n' \"$(pwd -P)\"; exit\r")
		var output bytes.Buffer
		for {
			msg := h.read()
			if msg.GetTerminalExit() != nil {
				break
			}
			output.Write(msg.GetTerminalFrame().GetOutput().GetData())
		}
		if !strings.Contains(output.String(), "started="+tc.want+"\r\n") {
			t.Fatalf("%s: want %q, got %q", tc.id, tc.want, output.String())
		}
	}
}
