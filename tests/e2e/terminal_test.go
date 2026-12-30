//go:build e2e && linux

package e2e

import (
	"bytes"
	"context"
	"errors"
	"io"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"sync/atomic"
	"syscall"
	"testing"
	"time"

	"connectrpc.com/connect"
	pb "github.com/EricWvi/circus/gen/go/circus/v1"
	api "github.com/EricWvi/circus/gen/go/circus/v1/circusv1connect"
	"github.com/EricWvi/circus/internal/clock"
	"github.com/EricWvi/circus/internal/credfile"
	"github.com/EricWvi/circus/internal/testutil/fakeworker"
	"github.com/EricWvi/circus/internal/wire"
	"github.com/coder/websocket"
	"github.com/google/uuid"
	"google.golang.org/genproto/googleapis/rpc/errdetails"
	"google.golang.org/protobuf/proto"
)

type byteCounter struct{ atomic.Int64 }

func (b *byteCounter) Write(p []byte) (int, error) { b.Add(int64(len(p))); return len(p), nil }

// Interrupt the TCP connection without touching the daemon or the page.
func terminalProxy(t *testing.T, h *harness) (chan net.Conn, *byteCounter) {
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	must(t, err)
	must(t, credfile.Update(filepath.Join(h.dir, "config/circus/daemon.json"), func(f *credfile.File) error { f.ControlPlaneURL = "http://" + ln.Addr().String(); return nil }))
	links := make(chan net.Conn, 8)
	counter := new(byteCounter)
	t.Cleanup(func() { ln.Close() })
	go func() {
		for {
			in, err := ln.Accept()
			if err != nil {
				return
			}
			out, err := net.Dial("tcp", h.addr)
			if err != nil {
				in.Close()
				continue
			}
			select {
			case links <- in:
			default:
			}
			go func() { defer in.Close(); defer out.Close(); _, _ = io.Copy(out, io.TeeReader(in, counter)) }()
			go func() { defer in.Close(); defer out.Close(); _, _ = io.Copy(in, out) }()
		}
	}()
	h.startDaemon()
	h.readyDaemon()
	return links, counter
}

type terminalPage struct {
	t   *testing.T
	ctx context.Context
	c   *websocket.Conn
}

func (p terminalPage) send(m *pb.TerminalClientMessage) {
	b, err := proto.Marshal(m)
	must(p.t, err)
	must(p.t, p.c.Write(p.ctx, websocket.MessageBinary, b))
}
func (p terminalPage) subscribe(id string) {
	p.send(&pb.TerminalClientMessage{Message: &pb.TerminalClientMessage_Subscribe{Subscribe: &pb.TerminalSubscribe{TerminalId: id}}})
}
func (p terminalPage) typeIn(id, text string) {
	p.send(&pb.TerminalClientMessage{Message: &pb.TerminalClientMessage_Input{Input: &pb.TerminalInput{TerminalId: id, Data: []byte(text)}}})
}
func (p terminalPage) read() *pb.TerminalServerMessage {
	_, b, err := p.c.Read(p.ctx)
	must(p.t, err)
	m := &pb.TerminalServerMessage{}
	must(p.t, proto.Unmarshal(b, m))
	if o := m.GetOutput(); o != nil {
		p.send(&pb.TerminalClientMessage{Message: &pb.TerminalClientMessage_Ack{Ack: &pb.TerminalAck{TerminalId: o.TerminalId, Offset: o.Offset + uint64(len(o.Data))}}})
	}
	return m
}
func (p terminalPage) expect(id, text string) {
	var b bytes.Buffer
	for !bytes.Contains(b.Bytes(), []byte(text)) {
		m := p.read()
		if m.GetClosed().GetTerminalId() == id {
			p.t.Fatalf("early exit: %v", m.GetClosed())
		}
		if o := m.GetOutput(); o.GetTerminalId() == id {
			b.Write(o.Data)
		}
	}
}
func TestTerminal(t *testing.T) {
	h := newHarnessWithDaemon(t, false)
	links, counter := terminalProxy(t, h)
	sessions, project := browserSessionAPI(t, h)
	startScriptedWorker(t, h, fakeworker.RecordingClock{Fake: clock.New()})
	session := openFakeSession(t, sessions, project)
	browser := h.browser()
	service := api.NewTerminalServiceClient(browser, h.base)
	ctx := session.ctx
	dial := func(origin string) (*websocket.Conn, *http.Response, error) {
		header := http.Header{}
		if origin != "" {
			header.Set("Origin", origin)
		}
		return websocket.Dial(ctx, h.base+"/v1/web/terminal", &websocket.DialOptions{HTTPClient: browser, HTTPHeader: header})
	}
	for _, origin := range []string{"", "https://foreign.example"} {
		_, res, err := dial(origin)
		if err == nil || res == nil || res.StatusCode != 403 {
			t.Fatalf("origin %q accepted or wrong response: %v", origin, err)
		}
	}
	page := func() terminalPage {
		c, _, err := dial(h.base)
		must(t, err)
		t.Cleanup(func() { c.CloseNow() })
		c.SetReadLimit(1 << 20)
		p := terminalPage{t, ctx, c}
		if p.read().GetList() == nil {
			t.Fatal("missing initial list")
		}
		return p
	}
	for _, data := range [][]byte{{}, {0xff}, make([]byte, (128<<10)+1)} {
		p := page()
		must(t, p.c.Write(ctx, websocket.MessageBinary, data))
		_, _, err := p.c.Read(ctx)
		if websocket.CloseStatus(err) != websocket.StatusPolicyViolation {
			t.Fatalf("invalid frame: %v", err)
		}
	}
	p := page()
	create := func(s, key string) string {
		resp, err := service.CreateTerminal(ctx, connect.NewRequest(&pb.CreateTerminalRequest{SessionId: s, ClientRequestId: key, Cols: 80, Rows: 24}))
		must(t, err)
		return resp.Msg.Terminal.TerminalId
	}
	id := create(session.id, "key")
	if create(session.id, "key") != id || p.read().GetOpened().GetTerminal().GetTerminalId() != id {
		t.Fatal("create or retry")
	}
	second := page()
	p.subscribe(id)
	second.subscribe(id)
	p.typeIn(id, "printf 'path=%s\\n' \"$PWD\"\r")
	for _, view := range []terminalPage{p, second} {
		view.expect(id, "path="+h.dir)
	}
	second.c.CloseNow()
	p.send(&pb.TerminalClientMessage{Message: &pb.TerminalClientMessage_Resize{Resize: &pb.TerminalResize{TerminalId: id, Cols: 91, Rows: 32}}})
	for p.read().GetUpdated().GetTerminal().GetCols() != 91 {
	}
	p.typeIn(id, "stty size\r")
	p.expect(id, "32 91")
	// Block the command on a named pipe, then release it while the link
	// is down. No browser input is needed to resume the subscription.
	p.typeIn(id, "mkfifo terminal-gate; printf 'phase-%s\\n' before; cat terminal-gate; rm terminal-gate\r")
	p.expect(id, "phase-before")
	(<-links).Close()
	for {
		if v := p.read().GetUpdated(); v != nil && !v.Terminal.Reachable {
			break
		}
	}
	must(t, os.WriteFile(filepath.Join(h.dir, "terminal-gate"), []byte("phase-after\n"), 0600))
	var resumed bytes.Buffer
	reachable := false
	for !reachable || !bytes.Contains(resumed.Bytes(), []byte("phase-after")) {
		msg := p.read()
		if msg.GetUpdated().GetTerminal().GetReachable() {
			reachable = true
		}
		if o := msg.GetOutput(); o != nil {
			if o.Reset_ {
				t.Fatal("unexpected reset after short disconnect")
			}
			resumed.Write(o.Data)
		}
	}
	p.typeIn(id, "printf 're%s\\n' sumed\r")
	p.expect(id, "resumed")
	if os.Getenv("CIRCUS_MEASURE") == "1" {
		flood := openFakeSession(t, sessions, project)
		measureTerminals(t, h, p, id, flood.id, create, counter)
	}
	openIn := func(directory string) (*connect.Response[pb.CreateTerminalResponse], error) {
		return service.CreateTerminal(ctx, connect.NewRequest(&pb.CreateTerminalRequest{
			SessionId: session.id, ClientRequestId: "idle", Cols: 80, Rows: 24, Directory: directory,
		}))
	}
	for _, tc := range []struct {
		directory string
		code      connect.Code
		reason    string
	}{
		{"../invalid", connect.CodeInvalidArgument, "FILES_INVALID_PATH"},
		{strings.Repeat("d", 4097), connect.CodeInvalidArgument, "FILES_INVALID_PATH"},
		{"missing-directory", connect.CodeUnavailable, "TERMINAL_START_FAILED"},
	} {
		_, err := openIn(tc.directory)
		var ce *connect.Error
		if !errors.As(err, &ce) || ce.Code() != tc.code || len(ce.Details()) != 1 {
			t.Fatalf("%.32q: %v", tc.directory, err)
		}
		detail, err := ce.Details()[0].Value()
		must(t, err)
		if info, ok := detail.(*errdetails.ErrorInfo); !ok || info.Reason != tc.reason {
			t.Fatal(detail)
		}
		if tc.reason == "TERMINAL_START_FAILED" && !strings.Contains(ce.Message(), syscall.ENOENT.Error()) {
			t.Fatalf("missing device diagnostic: %v", ce)
		}
	}
	const subdir = "terminal dir"
	must(t, os.Mkdir(filepath.Join(h.dir, subdir), 0700))
	opened, openErr := openIn(subdir)
	must(t, openErr)
	idle := opened.Msg.Terminal.TerminalId
	// A full-length path plus the other request fields must fit on the wire.
	retry, retryErr := openIn(strings.Repeat("d", 4096))
	must(t, retryErr)
	if retry.Msg.Terminal.TerminalId != idle {
		t.Fatal("retry changed the terminal")
	}
	p.subscribe(idle)
	p.typeIn(idle, "printf 'idle-%s\\n' ready\r")
	p.expect(idle, "idle-ready")
	p.typeIn(idle, "printf 'start=%s\\n' \"$PWD\"\r")
	p.expect(idle, "start="+filepath.Join(h.dir, subdir))
	check := func(want ...string) {
		t.Helper()
		req := &pb.CheckTerminalBusyRequest{SessionId: session.id, TerminalIds: []string{idle, id, "gone", id}}
		res, err := service.CheckTerminalBusy(ctx, connect.NewRequest(req))
		must(t, err)
		if !slices.Equal(res.Msg.BusyTerminalIds, want) || len(res.Msg.UnknownTerminalIds) != 0 {
			t.Fatalf("busy check: %v, want %v", res.Msg, want)
		}
	}
	check()
	p.typeIn(id, "sh -c 'trap \"\" HUP; echo b\"u\"sy; exec sleep 60'\r")
	p.expect(id, "busy")
	check(id)
	// Canceling the batch leaves even the idle shell usable.
	p.typeIn(idle, "printf 'still-%s\\n' running\r")
	p.expect(idle, "still-running")
	_, err := service.CloseTerminal(ctx, connect.NewRequest(&pb.CloseTerminalRequest{TerminalId: id}))
	if connect.CodeOf(err) != connect.CodeFailedPrecondition {
		t.Fatalf("busy close: %v", err)
	}
	_, err = service.CloseTerminal(ctx, connect.NewRequest(&pb.CloseTerminalRequest{TerminalId: id, Force: true}))
	must(t, err)
	for p.read().GetClosed().GetReason() != pb.TerminalClosed_REASON_CLOSED {
	}
	p.typeIn(idle, "exit\r")
	for p.read().GetClosed().GetTerminalId() != idle {
	}
	id = create(session.id, "key")
	p.subscribe(id)
	p.typeIn(id, "head -c 131072 /dev/zero; printf 'FI%s\\n' NAL; exit 37\r")
	var tail bytes.Buffer
	for {
		msg := p.read()
		if o := msg.GetOutput(); o.GetTerminalId() == id {
			tail.Write(o.Data)
		}
		if c := msg.GetClosed(); c.GetTerminalId() == id {
			if bytes.Count(tail.Bytes(), []byte{0}) != 131072 || !bytes.Contains(tail.Bytes(), append(make([]byte, 131072), []byte("FINAL\r\n")...)) {
				t.Fatal("output missing before shell exit")
			}
			if c.ExitCode != 37 {
				t.Fatalf("exit: %v", c)
			}
			break
		}
	}
	// Observe the actual shell, since a correct page event alone cannot
	// prove that the stop order reached the device.
	shell := func(sid string) (string, int) {
		tid := create(sid, "lifetime")
		path := "shell-" + tid
		p.typeIn(tid, "echo $$ > "+path+"\r")
		var pid int
		wait(t, 5*time.Second, func() bool {
			data, _ := os.ReadFile(filepath.Join(h.dir, path))
			pid, _ = strconv.Atoi(strings.TrimSpace(string(data)))
			return pid > 1 && syscall.Kill(pid, 0) == nil
		})
		return tid, pid
	}
	gone := func(tid string, pid int, reason pb.TerminalClosed_Reason) {
		for {
			if c := p.read().GetClosed(); c.GetTerminalId() == tid {
				if c.Reason != reason {
					t.Fatal(c)
				}
				break
			}
		}
		wait(t, 5*time.Second, func() bool { return errors.Is(syscall.Kill(pid, 0), syscall.ESRCH) })
	}
	id, pid := shell(session.id)
	_, err = sessions.SetSessionsArchived(ctx, connect.NewRequest(&pb.SetSessionsArchivedRequest{SessionIds: []string{session.id}, Archived: true}))
	must(t, err)
	gone(id, pid, pb.TerminalClosed_REASON_SESSION_ARCHIVED)
	removed := openFakeSession(t, sessions, project)
	id, pid = shell(removed.id)
	_, err = sessions.DeleteSession(ctx, connect.NewRequest(&pb.DeleteSessionRequest{SessionId: removed.id, DiscardLedgerChanges: true}))
	must(t, err)
	gone(id, pid, pb.TerminalClosed_REASON_SESSION_DELETED)
	last := openFakeSession(t, sessions, project)
	id, pid = shell(last.id)
	projects := api.NewProjectServiceClient(browser, h.base)
	_, err = projects.DeleteProject(ctx, connect.NewRequest(&pb.DeleteProjectRequest{ProjectId: project}))
	must(t, err)
	gone(id, pid, pb.TerminalClosed_REASON_SESSION_DELETED)
}

func measureTerminals(t *testing.T, h *harness, p terminalPage, id, flood string, create func(string, string) string, counter *byteCounter) {
	echo := func() {
		var samples []time.Duration
		for range 40 {
			start := time.Now()
			p.typeIn(id, "x")
			p.expect(id, "x")
			samples = append(samples, time.Since(start))
		}
		p.typeIn(id, "\x03")
		slices.Sort(samples)
		t.Logf("echo n=40 median=%s p95=%s", samples[19], samples[37])
	}
	echo()
	ids := make([]string, 8)
	for i := range ids {
		ids[i] = create(flood, "")
		if i != 0 {
			p.typeIn(ids[i], "yes\r")
		}
		if i == 0 {
			// A title set by the foreground command provides a subscription-free barrier.
			p.typeIn(ids[i], "printf '\\033]2;printing\\007'; exec yes\r")
			for p.read().GetUpdated().GetTerminal().GetTitle() != "printing" {
			}
			start := counter.Load()
			<-time.After(500 * time.Millisecond)
			t.Logf("unsubscribed raw upstream incl. heartbeat: %d B/s", (counter.Load()-start)*2)
		}
		p.subscribe(ids[i])
		p.expect(ids[i], "y\r\ny")
	}
	echo()
	client := h.client()
	var calls []time.Duration
	for range 10 {
		start := time.Now()
		updates := h.submit(client, h.call(uuid.NewString(), "printf ready"))
		done := make(chan time.Duration, 1)
		go func() {
			for {
				u, err := updates.Next(p.ctx)
				if err != nil {
					done <- 0
					return
				}
				if wire.Terminal(u) {
					if output(u) != "ready" {
						done <- 0
					} else {
						done <- time.Since(start)
					}
					return
				}
			}
		}()
	drain:
		for {
			select {
			case elapsed := <-done:
				if elapsed == 0 {
					t.Fatal("tool failed")
				}
				calls = append(calls, elapsed)
				break drain
			default:
				p.read()
			}
		}
	}
	slices.Sort(calls)
	t.Logf("tool n=10 median=%s max=%s", calls[4], calls[9])
	for _, fid := range ids {
		p.send(&pb.TerminalClientMessage{Message: &pb.TerminalClientMessage_Unsubscribe{Unsubscribe: &pb.TerminalUnsubscribe{TerminalId: fid}}})
		p.typeIn(fid, "\x03")
	}
}
