package codextunnel

import (
	"archive/tar"
	"bufio"
	"bytes"
	"context"
	"crypto/sha512"
	"encoding/base64"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"syscall"
	"testing"
	"testing/synctest"
	"time"

	circusv1 "github.com/EricWvi/circus/gen/go/circus/v1"
	"github.com/EricWvi/circus/internal/clock"
	"github.com/EricWvi/circus/internal/wire"
	"github.com/google/uuid"
	"google.golang.org/protobuf/proto"
)

func worktreeTemp(t *testing.T) string {
	t.Helper()
	root := filepath.Join("..", "..", "..", ".tmp")
	if err := os.MkdirAll(root, 0o700); err != nil {
		t.Fatal(err)
	}
	dir, err := os.MkdirTemp(root, "codex-tunnel-test-")
	if err != nil {
		t.Fatal(err)
	}
	dir, err = filepath.Abs(dir)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(dir) })
	return dir
}

type fakeLink struct {
	*Link
	messages chan *circusv1.DaemonUplink
}

func newFakeLink() *fakeLink {
	messages := make(chan *circusv1.DaemonUplink, 256)
	started := make(chan struct{})
	close(started)
	return &fakeLink{
		Link: &Link{DeviceID: "device", Fits: true, Fence: func(string) {}, Send: func(m *circusv1.DaemonUplink) (wire.CodexWrite, error) {
			select {
			case messages <- m:
				return wire.CodexWrite{Started: started, Written: started}, nil
			default:
				return wire.CodexWrite{}, errors.New("fake link queue full")
			}
		}},
		messages: messages,
	}
}

func take[T any](t *testing.T, ch <-chan T) T {
	t.Helper()
	select {
	case value := <-ch:
		return value
	case <-time.After(5 * time.Second):
		t.Fatal("timed out waiting for tunnel activity")
		var zero T
		return zero
	}
}

func (l *fakeLink) opened(t *testing.T, attached bool, received uint64) {
	t.Helper()
	result := take(t, l.messages).GetCodexTunnelOpenResult()
	if got := result.GetOpened(); got == nil || got.Attached != attached || got.ReceivedSeq != received {
		t.Fatalf("open result = %v, want attached=%t received=%d", result, attached, received)
	}
}

func (l *fakeLink) rejected(t *testing.T, code rejectCode) {
	t.Helper()
	result := take(t, l.messages).GetCodexTunnelOpenResult()
	if got := result.GetRejected(); got == nil || got.Code != code {
		t.Fatalf("open result = %v, want %v", result, code)
	}
}

func (l *fakeLink) closed(t *testing.T, reason closeReason) *circusv1.CodexTunnelClose {
	t.Helper()
	got := take(t, l.messages).GetCodexTunnelClose()
	if got.GetReason() != reason {
		t.Fatalf("close = %v, want %v", got, reason)
	}
	return got
}

type fakeProcess struct {
	*process
	input  *io.PipeReader
	output *io.PipeWriter
	exit   func(syscall.WaitStatus)
}

func newFakeProcess() *fakeProcess {
	in, stdin := io.Pipe()
	stdout, out := io.Pipe()
	exited := make(chan struct{})
	var once sync.Once
	var status syscall.WaitStatus
	f := &fakeProcess{input: in, output: out}
	f.exit = func(v syscall.WaitStatus) {
		once.Do(func() {
			status = v
			close(exited)
			out.Close()
		})
	}
	f.process = &process{
		stdin: stdin, stdout: stdout, exited: exited, status: func() syscall.WaitStatus { return status },
		stop: func() {
			stdin.Close()
			stdout.Close()
			in.Close()
			f.exit(0)
		},
	}
	return f
}

func artifactOrder(a artifact) *circusv1.OpenCodexTunnel {
	return &circusv1.OpenCodexTunnel{
		WorkerId: "worker", WorkerBootId: uuid.Must(uuid.NewV7()).String(),
		Open: &circusv1.CodexTunnelOpen{
			TunnelId: uuid.NewString(), DeviceId: "device", Version: "0.1.2", Artifacts: []*circusv1.CodexTunnelOpen_Artifact{
				{Platform: a.Platform, NpmPackage: a.Package, TarballPath: a.Tarball, Integrity: a.Integrity, BinaryPath: a.Binary},
			},
		},
	}
}

func attachOrder(order *circusv1.OpenCodexTunnel, seq uint64) *circusv1.OpenCodexTunnel {
	reattach := proto.CloneOf(order)
	reattach.Open.ReceivedSeq = &seq
	return reattach
}

func fakeArtifact() artifact {
	platform := platform()
	digest := sha512.Sum512([]byte("fake"))
	return artifact{platform, "@openai/codex-" + platform, "/codex.tgz", "sha512-" + base64.StdEncoding.EncodeToString(digest[:]), "bin/codex"}
}

func testManager(t *testing.T, registry string, clk clock.Clock) *Manager {
	t.Helper()
	m, err := New(worktreeTemp(t), registry, clk, slog.New(slog.NewTextHandler(io.Discard, nil)))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		ctx, cancel := context.WithTimeout(context.Background(), 8*time.Second)
		defer cancel()
		if err := m.Shutdown(ctx, false); err != nil {
			t.Error(err)
		}
	})
	return m
}

func fakeManager(t *testing.T) (*Manager, *clock.Fake, *circusv1.OpenCodexTunnel, *fakeLink, *fakeProcess) {
	t.Helper()
	clk := clock.New()
	m := testManager(t, "", clk)
	a := fakeArtifact()
	order := artifactOrder(a)
	path := filepath.Join(m.install.root, order.Open.Version)
	if err := os.MkdirAll(path, 0o700); err != nil {
		t.Fatal(err)
	}
	data, _ := json.Marshal(a)
	if err := os.WriteFile(filepath.Join(path, "artifact.json"), data, 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(path, "codex"), nil, 0o700); err != nil {
		t.Fatal(err)
	}
	p := newFakeProcess()
	m.start = func(context.Context, string, string, *slog.Logger) (*process, error) { return p.process, nil }
	l := newFakeLink()
	m.Open(l.Link, order)
	l.opened(t, false, 0)
	return m, clk, order, l, p
}

func incoming(id string, seq uint64, part string, end bool) *circusv1.CodexTunnelData {
	return &circusv1.CodexTunnelData{TunnelId: id, Seq: seq, Data: []byte(part), EndOfMessage: end}
}

func ack(id string, seq uint64) *circusv1.CodexTunnelAck {
	return &circusv1.CodexTunnelAck{TunnelId: id, ReceivedSeq: seq}
}

func TestStreamSendBusyClosesWithBufferLimit(t *testing.T) {
	for _, frame := range []string{"data", "ack", "opened"} {
		t.Run(frame, func(t *testing.T) {
			m, _, order, l, p := fakeManager(t)
			id := order.Open.TunnelId
			if frame == "opened" {
				m.Disconnect(l.Link)
				l = newFakeLink()
			}
			send := l.Send
			l.Send = func(msg *circusv1.DaemonUplink) (wire.CodexWrite, error) {
				if frame == "data" && msg.GetCodexTunnelData() != nil ||
					frame == "ack" && msg.GetCodexTunnelAck() != nil ||
					frame == "opened" && msg.GetCodexTunnelOpenResult().GetOpened() != nil {
					return wire.CodexWrite{}, wire.ErrBusy
				}
				return send(msg)
			}
			switch frame {
			case "data":
				m.Credit(l.Link, id)
				if _, err := io.WriteString(p.output, "{}\n"); err != nil {
					t.Fatal(err)
				}
			case "ack":
				m.Data(l.Link, incoming(id, 1, "{", false))
			case "opened":
				m.Open(l.Link, attachOrder(order, 0))
				l.rejected(t, limit)
			}
			if got := l.closed(t, bufferLimit); got.GetTunnelId() != id {
				t.Fatalf("closed the wrong tunnel: %v", got)
			}
			take(t, p.exited)
		})
	}
}

func TestStreamFramingAndReplay(t *testing.T) {
	m, _, order, l, p := fakeManager(t)
	id := order.Open.TunnelId
	// Split a UTF-8 character across frames and strip a CRLF on stdout.
	message := `{"value":"` + strings.Repeat("x", frameBytes-len(`{"value":"`)-1) + `世界"}`
	written := make(chan error, 1)
	go func() { _, err := io.WriteString(p.output, message+"\r\n"); written <- err }()
	m.Credit(l.Link, id)
	first := take(t, l.messages).GetCodexTunnelData()
	if first.GetSeq() != 1 || first.GetEndOfMessage() || len(first.GetData()) != frameBytes || !bytes.Equal(first.Data, []byte(message[:frameBytes])) {
		t.Fatal("incorrect first stdout fragment")
	}
	m.Credit(l.Link, id)
	lost := take(t, l.messages).GetCodexTunnelData()
	if lost.GetSeq() != 2 || !lost.GetEndOfMessage() || !bytes.Equal(lost.Data, []byte(message[frameBytes:])) {
		t.Fatal("incorrect final stdout fragment")
	}
	if err := take(t, written); err != nil {
		t.Fatal(err)
	}

	m.Data(l.Link, first)
	if got := take(t, l.messages).GetCodexTunnelAck(); got.GetReceivedSeq() != 1 {
		t.Fatalf("partial frame ack = %v", got)
	}
	m.Disconnect(l.Link)
	newLink := newFakeLink()
	m.Open(newLink.Link, attachOrder(order, 1))
	newLink.opened(t, true, 1)
	m.Credit(newLink.Link, id)
	if got := take(t, newLink.messages).GetCodexTunnelData(); !proto.Equal(got, lost) {
		t.Fatal("reattach did not replay exactly the unconfirmed stdout fragment")
	}
	m.Ack(newLink.Link, ack(id, 2))
	m.Data(newLink.Link, first)
	if got := take(t, newLink.messages).GetCodexTunnelAck(); got.GetReceivedSeq() != 1 {
		t.Fatalf("duplicate frame ack = %v", got)
	}
	m.Data(newLink.Link, lost)
	select {
	case got := <-newLink.messages:
		t.Fatalf("completing frame acknowledged before delivery: %v", got)
	default:
	}
	line, err := bufio.NewReader(p.input).ReadString('\n')
	if err != nil || line != message+"\n" {
		t.Fatalf("stdin received %d bytes, err = %v", len(line), err)
	}
	if got := take(t, newLink.messages).GetCodexTunnelAck(); got.GetReceivedSeq() != 2 {
		t.Fatalf("completing frame ack = %v", got)
	}
	m.Data(newLink.Link, lost)
	if got := take(t, newLink.messages).GetCodexTunnelAck(); got.GetReceivedSeq() != 2 {
		t.Fatalf("delivered duplicate ack = %v", got)
	}
	m.Data(newLink.Link, incoming(id, 3, "{}", true))
	line, err = bufio.NewReader(p.input).ReadString('\n')
	if err != nil || line != "{}\n" {
		t.Fatal("duplicate was delivered to stdin")
	}
}

func TestStreamWindow(t *testing.T) {
	for _, tc := range []struct {
		name    string
		payload int
		frames  int
	}{
		{"count", 2, windowFrames},
		{"bytes", frameBytes, windowBytes / (frameBytes + 42)},
	} {
		t.Run(tc.name, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				m, _, order, l, p := fakeManager(t)
				id := order.Open.TunnelId
				line := "{}"
				if tc.payload > 2 {
					line = `{"x":"` + strings.Repeat("a", tc.payload-8) + `"}`
				}
				written := make(chan error, 1)
				go func() {
					for range tc.frames + 1 {
						if _, err := io.WriteString(p.output, line+"\n"); err != nil {
							written <- err
							return
						}
					}
					written <- nil
				}()
				for seq := 1; seq <= tc.frames; seq++ {
					m.Credit(l.Link, id)
					if got := take(t, l.messages).GetCodexTunnelData(); got.GetSeq() != uint64(seq) || len(got.Data) != tc.payload {
						t.Fatalf("wrong frame at %d", seq)
					}
				}
				m.Credit(l.Link, id)
				synctest.Wait()
				if tc.name == "count" {
					select {
					case err := <-written:
						t.Fatalf("stdout read past the full frame window: %v", err)
					default:
					}
				}
				m.mu.Lock()
				size, count := m.streams[id].send.bytes, len(m.streams[id].send.window)
				m.mu.Unlock()
				if size > windowBytes || count != tc.frames {
					t.Fatalf("window = %d bytes, %d frames", size, count)
				}
				select {
				case extra := <-l.messages:
					t.Fatalf("frame crossed full window: %v", extra.GetCodexTunnelData().GetSeq())
				default:
				}
				m.Ack(l.Link, ack(id, 1))
				if got := take(t, l.messages).GetCodexTunnelData(); got.GetSeq() != uint64(tc.frames+1) {
					t.Fatalf("did not resume after ack: seq=%d", got.GetSeq())
				}
				if err := take(t, written); err != nil {
					t.Fatal(err)
				}
			})
		})
	}
}

func TestStreamClose(t *testing.T) {
	cases := []struct {
		name    string
		reason  closeReason
		trigger func(*Manager, *clock.Fake, *fakeLink, *fakeProcess, string)
	}{
		{"no leases becomes idle", idleTimeout, func(m *Manager, clk *clock.Fake, l *fakeLink, p *fakeProcess, id string) {
			m.Close(l.Link, &circusv1.CodexTunnelClose{TunnelId: id, Reason: noLeases})
			clk.Advance((10 * time.Minute) - time.Second)
			m.Close(l.Link, &circusv1.CodexTunnelClose{TunnelId: id, Reason: noLeases})
			clk.Advance(time.Second)
		}},
		{"lease ended becomes idle", idleTimeout, func(m *Manager, clk *clock.Fake, l *fakeLink, p *fakeProcess, id string) {
			m.Close(l.Link, &circusv1.CodexTunnelClose{TunnelId: id, Reason: leaseEnded})
			clk.Advance((10 * time.Minute))
		}},
		{"suspend expiry", resumeTimeout, func(m *Manager, clk *clock.Fake, l *fakeLink, p *fakeProcess, id string) {
			m.Suspended(l.Link, id)
			clk.Advance((2 * time.Minute) - time.Second)
			m.Close(l.Link, &circusv1.CodexTunnelClose{TunnelId: id, Reason: leaseEnded})
			clk.Advance(time.Second)
		}},
		{"exited zero", processExited, func(m *Manager, clk *clock.Fake, l *fakeLink, p *fakeProcess, id string) { p.exit(0) }},
		{"exited with truncated stdout", processExited, func(m *Manager, clk *clock.Fake, l *fakeLink, p *fakeProcess, id string) {
			go func() {
				_, _ = io.WriteString(p.output, `{"id":1`)
				p.exit(11 << 8)
			}()
		}},
		{"exited signal", processExited, func(m *Manager, clk *clock.Fake, l *fakeLink, p *fakeProcess, id string) {
			p.exit(syscall.WaitStatus(syscall.SIGTERM))
		}},
		{"oversized fragment", bufferLimit, func(m *Manager, clk *clock.Fake, l *fakeLink, p *fakeProcess, id string) {
			m.Data(l.Link, incoming(id, 1, strings.Repeat("x", frameBytes+1), true))
		}},
		{"duplicate credit", bufferLimit, func(m *Manager, clk *clock.Fake, l *fakeLink, p *fakeProcess, id string) {
			m.Credit(l.Link, id)
			m.Credit(l.Link, id)
		}},
		{"gap", protocolError, func(m *Manager, clk *clock.Fake, l *fakeLink, p *fakeProcess, id string) {
			m.Data(l.Link, incoming(id, 2, "{}", true))
		}},
		{"malformed object", protocolError, func(m *Manager, clk *clock.Fake, l *fakeLink, p *fakeProcess, id string) {
			m.Data(l.Link, incoming(id, 1, "[]", true))
		}},
		{"unspecified reason", protocolError, func(m *Manager, clk *clock.Fake, l *fakeLink, p *fakeProcess, id string) {
			m.Close(l.Link, &circusv1.CodexTunnelClose{TunnelId: id})
		}},
		{"unknown reason", protocolError, func(m *Manager, clk *clock.Fake, l *fakeLink, p *fakeProcess, id string) {
			m.Close(l.Link, &circusv1.CodexTunnelClose{TunnelId: id, Reason: 65536})
		}},
		{"forbidden peer reason", protocolError, func(m *Manager, clk *clock.Fake, l *fakeLink, p *fakeProcess, id string) {
			m.Close(l.Link, &circusv1.CodexTunnelClose{TunnelId: id, Reason: processExited})
		}},
		{"ack beyond sent", protocolError, func(m *Manager, clk *clock.Fake, l *fakeLink, p *fakeProcess, id string) { m.Ack(l.Link, ack(id, 1)) }},
		{"daemon stop", daemonShutdown, func(m *Manager, clk *clock.Fake, l *fakeLink, p *fakeProcess, id string) {
			ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
			defer cancel()
			_ = m.Shutdown(ctx, false)
		}},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			m, clk, order, l, p := fakeManager(t)
			tc.trigger(m, clk, l, p, order.Open.TunnelId)
			c := l.closed(t, tc.reason)
			if tc.name == "exited zero" {
				if status, ok := c.Status.(*circusv1.CodexTunnelClose_ExitCode); !ok || status.ExitCode != 0 {
					t.Fatalf("missing explicit zero exit code: %v", c)
				}
			}
			if tc.name == "exited with truncated stdout" && c.GetExitCode() != 11 {
				t.Fatalf("wrong exit status with truncated stdout: %v", c)
			}
			if tc.name == "exited signal" && c.GetSignal() != uint32(syscall.SIGTERM) {
				t.Fatalf("wrong exit signal: %v", c)
			}
			take(t, p.exited)
			next := newFakeLink()
			m.Open(next.Link, attachOrder(order, 0))
			next.rejected(t, stateLost)
		})
	}
	for _, reason := range []closeReason{deviceRevoked, workerReplaced, workerReset, authorityUnavailable, bufferLimit, protocolError} {
		t.Run(reason.String(), func(t *testing.T) {
			m, _, order, l, p := fakeManager(t)
			m.Close(l.Link, &circusv1.CodexTunnelClose{TunnelId: order.Open.TunnelId, Reason: reason})
			take(t, p.exited)
			next := newFakeLink()
			m.Open(next.Link, attachOrder(order, 0))
			next.rejected(t, stateLost)
			select {
			case reply := <-l.messages:
				t.Fatalf("echoed peer close: %v", reply)
			default:
			}
		})
	}
}

func TestStreamIdleReattach(t *testing.T) {
	m, clk, order, l, p := fakeManager(t)
	id := order.Open.TunnelId
	m.Data(l.Link, incoming(id, 1, `{"x":`, false))
	if got := take(t, l.messages).GetCodexTunnelAck().GetReceivedSeq(); got != 1 {
		t.Fatalf("partial ack = %d", got)
	}
	m.Close(l.Link, &circusv1.CodexTunnelClose{TunnelId: id, Reason: leaseEnded})
	m.Data(l.Link, incoming(id, 2, "false}", true))
	clk.Advance((10 * time.Minute) - time.Second)
	m.Open(l.Link, attachOrder(order, 0))
	l.opened(t, true, 1)
	m.Data(l.Link, incoming(id, 2, "true}", true))
	line, err := bufio.NewReader(p.input).ReadString('\n')
	if err != nil || line != "{\"x\":true}\n" {
		t.Fatalf("idle traffic reached stdin: %q, %v", line, err)
	}
	if got := take(t, l.messages).GetCodexTunnelAck().GetReceivedSeq(); got != 2 {
		t.Fatalf("completing ack = %d", got)
	}
	m.Data(l.Link, incoming(id, 2, "null}", true))
	l.closed(t, protocolError)
}

func TestStreamFailedOpenedWritePreservesOriginalExpiry(t *testing.T) {
	m, clk, order, original, _ := fakeManager(t)
	id := order.Open.TunnelId
	m.Disconnect(original.Link)
	clk.Advance((2 * time.Minute) - time.Second)

	pending := newFakeLink()
	send := pending.Send
	pending.Send = func(message *circusv1.DaemonUplink) (wire.CodexWrite, error) {
		receipt, err := send(message)
		if message.GetCodexTunnelOpenResult().GetOpened() != nil {
			return wire.CodexWrite{Started: receipt.Started, Written: make(chan struct{})}, err
		}
		return receipt, err
	}
	m.Open(pending.Link, attachOrder(order, 0))
	pending.opened(t, true, 0) // writing started but the socket write fails
	m.Disconnect(pending.Link)
	clk.Advance(2 * time.Second)

	last := newFakeLink()
	m.Open(last.Link, attachOrder(order, 0))
	last.rejected(t, stateLost)
	m.mu.Lock()
	s := m.streams[id]
	m.mu.Unlock()
	if s != nil {
		take(t, s.done)
	}
}

func TestStreamRefusesInvalidOrDuplicateOpen(t *testing.T) {
	m, _, order, l, _ := fakeManager(t)
	m.Open(l.Link, order)
	l.rejected(t, limit)
	invalidManifest := proto.CloneOf(order)
	invalidManifest.Open.Artifacts = append(invalidManifest.Open.Artifacts, invalidManifest.Open.Artifacts...)
	m.Open(l.Link, invalidManifest)
	l.rejected(t, invalid)
	m.Suspended(l.Link, order.Open.TunnelId)
	m.Open(l.Link, attachOrder(order, 1))
	l.rejected(t, invalid)
	changed := attachOrder(order, 0)
	changed.Open.Artifacts[0].TarballPath = "/other.tgz"
	m.Open(l.Link, changed)
	l.rejected(t, invalid)
	m.Open(l.Link, attachOrder(order, 0))
	l.opened(t, true, 0)
}

func TestStreamLateAckSkipsConfirmedReplay(t *testing.T) {
	m, _, order, old, p := fakeManager(t)
	id := order.Open.TunnelId
	written := make(chan error, 1)
	go func() {
		_, err := io.WriteString(p.output, "{}\n{}\n")
		written <- err
	}()
	for seq := uint64(1); seq <= 2; seq++ {
		m.Credit(old.Link, id)
		if got := take(t, old.messages).GetCodexTunnelData().GetSeq(); got != seq {
			t.Fatalf("old seq = %d, want %d", got, seq)
		}
	}
	if err := take(t, written); err != nil {
		t.Fatal(err)
	}
	m.Disconnect(old.Link)
	newLink := newFakeLink()
	m.Open(newLink.Link, attachOrder(order, 0))
	newLink.opened(t, true, 0)
	m.Ack(newLink.Link, ack(id, 2))
	go func() {
		_, err := io.WriteString(p.output, "{\"new\":true}\n")
		written <- err
	}()
	m.Credit(newLink.Link, id)
	if got := take(t, newLink.messages).GetCodexTunnelData().GetSeq(); got != 3 {
		t.Fatalf("expected next new frame, got %d", got)
	}
	if err := take(t, written); err != nil {
		t.Fatal(err)
	}
}

func TestMessageLimit(t *testing.T) {
	t.Run("stdout", func(t *testing.T) {
		fragment := strings.Repeat("x", frameBytes)
		const prefix = `{"x":"`
		const suffix = "\"}\r\n"
		for _, extra := range []int{0, 1} {
			var readers []io.Reader
			readers = append(readers, strings.NewReader(prefix))
			remaining := messageBytes - len(prefix) - len(suffix) + 2 + extra
			for remaining > 0 {
				n := min(remaining, len(fragment))
				readers = append(readers, strings.NewReader(fragment[:n]))
				remaining -= n
			}
			readers = append(readers, strings.NewReader(suffix))
			line, err := readLine(bufio.NewReader(io.MultiReader(readers...)))
			if extra == 0 && (err != nil || len(line) != messageBytes || !validMessage(line)) {
				t.Fatalf("exact-limit message length = %d, err = %v", len(line), err)
			}
			if extra != 0 && !errors.Is(err, errMessageTooLarge) {
				t.Fatalf("oversized message returned %v", err)
			}
		}
	})
	t.Run("stdin", func(t *testing.T) {
		m, _, order, l, _ := fakeManager(t)
		id := order.Open.TunnelId
		payload := bytes.Repeat([]byte{'x'}, frameBytes)
		remaining := messageBytes + 1
		for seq := uint64(1); remaining > 0; seq++ {
			n := min(remaining, len(payload))
			m.Data(l.Link, &circusv1.CodexTunnelData{TunnelId: id, Seq: seq, Data: payload[:n]})
			remaining -= n
			if remaining > 0 && take(t, l.messages).GetCodexTunnelAck().GetReceivedSeq() != seq {
				t.Fatalf("missing partial ack at %d", seq)
			}
		}
		l.closed(t, bufferLimit)
	})
}

func TestStreamReattachFreesFullOutputWindow(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		m, _, order, old, p := fakeManager(t)
		id := order.Open.TunnelId
		done := make(chan error, 1)
		go func() {
			for range 65 {
				if _, err := io.WriteString(p.output, "{}\n"); err != nil {
					done <- err
					return
				}
			}
			done <- nil
		}()
		for seq := uint64(1); seq <= 64; seq++ {
			m.Credit(old.Link, id)
			if got := take(t, old.messages).GetCodexTunnelData().GetSeq(); got != seq {
				t.Fatalf("old frame = %d, want %d", got, seq)
			}
		}
		synctest.Wait()
		select {
		case err := <-done:
			t.Fatalf("stdout read beyond its full window: %v", err)
		default:
		}
		// The peer got all 64 frames. Its cumulative Ack was lost.
		m.Disconnect(old.Link)
		next := newFakeLink()
		m.Open(next.Link, attachOrder(order, 64))
		next.opened(t, true, 0)
		m.Credit(next.Link, id)
		if got := take(t, next.messages).GetCodexTunnelData().GetSeq(); got != 65 {
			t.Fatalf("after reattach got frame %d, want 65", got)
		}
		if err := take(t, done); err != nil {
			t.Fatal(err)
		}
	})
}

func TestStreamReceiveWindowOverflow(t *testing.T) {
	for _, tc := range []struct {
		name    string
		payload int
		queued  int
	}{
		{"frames", 1, 64},
		{"bytes", 192 << 10, 42},
	} {
		t.Run(tc.name, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				m, _, order, link, _ := fakeManager(t)
				id := order.Open.TunnelId
				m.Data(link.Link, incoming(id, 1, "{}", true))
				synctest.Wait() // completing frame holds stdin; following frames must queue
				data := bytes.Repeat([]byte{'x'}, tc.payload)
				for seq := 2; seq <= tc.queued+2; seq++ {
					m.Data(link.Link, &circusv1.CodexTunnelData{TunnelId: id, Seq: uint64(seq), Data: data})
				}
				link.closed(t, bufferLimit)
			})
		})
	}
}

func TestStreamIdleWaitsBeforeStdinHandoff(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		ctx, cancel := context.WithCancel(t.Context())
		defer cancel()
		m := &Manager{}
		s := &stream{ctx: ctx, wakeIn: make(chan struct{}, 1)}
		admitted := make(chan bool, 1)
		go func() { admitted <- m.inputAuthorized(s) }()
		synctest.Wait()
		select {
		case <-admitted:
			t.Fatal("completed message admitted to stdin during idle")
		default:
		}
		written := make(chan struct{})
		close(written)
		m.mu.Lock()
		s.route = newFakeLink().Link
		s.opening = wire.CodexWrite{Started: written, Written: written}
		wake(s.wakeIn)
		m.mu.Unlock()
		if !take(t, admitted) {
			t.Fatal("completing message was not admitted after reopen")
		}
	})
}

func TestStreamInstallCanReattachPastProcessRetention(t *testing.T) {
	archive := tinyArchive(t, tar.Header{Name: "package/bin/codex", Typeflag: tar.TypeReg, Size: 1})
	entered, serve := make(chan struct{}, 1), make(chan struct{})
	registry := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		entered <- struct{}{}
		select {
		case <-serve:
			_, _ = w.Write(archive)
		case <-r.Context().Done():
		}
	}))
	t.Cleanup(registry.Close)
	clk := clock.New()
	m := testManager(t, registry.URL, clk)
	m.start = func(context.Context, string, string, *slog.Logger) (*process, error) {
		return newFakeProcess().process, nil
	}
	order := artifactOrder(tarballArtifact(archive))
	old := newFakeLink()
	m.Open(old.Link, order)
	take(t, entered)
	m.Disconnect(old.Link)
	clk.Advance(3 * time.Minute)
	next := newFakeLink()
	m.Open(next.Link, attachOrder(order, 0))
	clk.Advance(3 * time.Minute)
	close(serve)
	next.opened(t, false, 0)
}

func TestStreamShutdownRejectsPendingInstall(t *testing.T) {
	entered := make(chan struct{}, 1)
	registry := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		entered <- struct{}{}
		<-r.Context().Done()
	}))
	t.Cleanup(registry.Close)
	m := testManager(t, registry.URL, clock.New())
	order := artifactOrder(fakeArtifact())
	link := newFakeLink()
	m.Open(link.Link, order)
	take(t, entered)
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	if err := m.Shutdown(ctx, false); err != nil {
		t.Fatal(err)
	}
	link.rejected(t, stateLost)
	select {
	case extra := <-link.messages:
		t.Fatalf("pending open received an extra envelope: %v", extra)
	default:
	}
}
