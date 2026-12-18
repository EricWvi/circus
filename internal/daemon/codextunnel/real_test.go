package codextunnel

import (
	"archive/tar"
	"bufio"
	"bytes"
	"compress/gzip"
	"context"
	"crypto/sha512"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"sync/atomic"
	"syscall"
	"testing"
	"time"

	circusv1 "github.com/EricWvi/circus/gen/go/circus/v1"
	"github.com/EricWvi/circus/internal/clock"
	"github.com/EricWvi/circus/internal/testutil/wait"
	"github.com/google/uuid"
	"golang.org/x/sys/unix"
)

func pinnedTarball(t *testing.T) (a artifact, version, filename string) {
	t.Helper()
	if runtime.GOOS != "linux" || runtime.GOARCH != "amd64" {
		t.Skip("requires the pinned linux-x64 npm artifact")
	}
	pkg := filepath.Join("..", "..", "..", "node_modules", "@openai", "codex-linux-x64")
	meta, err := os.ReadFile(filepath.Join(pkg, "package.json"))
	if os.IsNotExist(err) {
		t.Skip("run npm ci in the worktree root to install the pinned npm platform package")
	}
	if err != nil {
		t.Fatal(err)
	}
	var manifest struct{ Version string }
	if err := json.Unmarshal(meta, &manifest); err != nil {
		t.Fatal(err)
	}
	version = strings.TrimSuffix(manifest.Version, "-linux-x64")
	if !validVersion(version) {
		t.Fatalf("unexpected platform package version %q", manifest.Version)
	}

	a = artifact{
		Platform: "linux-x64", Package: "@openai/codex-linux-x64",
		Tarball: "/@openai/codex/-/codex-" + manifest.Version + ".tgz",
		Binary:  "vendor/x86_64-unknown-linux-musl/bin/codex",
	}
	filename = filepath.Join(worktreeTemp(t), "pinned.tgz")
	file, err := os.Create(filename)
	if err != nil {
		t.Fatal(err)
	}
	defer file.Close()
	hash := sha512.New()
	// The pinned package fits the compressed cap even as stored gzip
	// blocks. Avoid compressing hundreds of MiB in race-detector runs.
	gz, err := gzip.NewWriterLevel(io.MultiWriter(file, hash), gzip.NoCompression)
	if err != nil {
		t.Fatal(err)
	}
	archive := tar.NewWriter(gz)
	if err := filepath.WalkDir(pkg, func(path string, entry os.DirEntry, err error) error {
		if err != nil || entry.IsDir() {
			return err
		}
		rel, err := filepath.Rel(pkg, path)
		if err != nil {
			return err
		}
		f, err := os.Open(path)
		if err != nil {
			return err
		}
		defer f.Close()
		info, err := f.Stat()
		if err != nil {
			return err
		}
		head, err := tar.FileInfoHeader(info, "")
		if err != nil {
			return err
		}
		head.Name = "package/" + filepath.ToSlash(rel)
		if err := archive.WriteHeader(head); err != nil {
			return err
		}
		_, err = io.Copy(archive, f)
		return err
	}); err != nil {
		t.Fatal(err)
	}
	if err := archive.Close(); err != nil {
		t.Fatal(err)
	}
	if err := gz.Close(); err != nil {
		t.Fatal(err)
	}
	a.Integrity = "sha512-" + base64.StdEncoding.EncodeToString(hash.Sum(nil))
	return a, version, filename
}

type execRPC struct {
	ID     int
	Method string
	Error  json.RawMessage
	Result struct {
		SessionID string
		ProcessID string
	}
	Params struct {
		ProcessID string
		Seq       uint64
		Stream    string
		Chunk     []byte
		ExitCode  int
	}
}

func sendRPC(t *testing.T, m *Manager, l *fakeLink, id string, seq uint64, data string) {
	t.Helper()
	m.Data(l.Link, incoming(id, seq, data, true))
	if got := take(t, l.messages).GetCodexTunnelAck(); got.GetReceivedSeq() != seq {
		t.Fatalf("RPC seq %d received ack %v", seq, got)
	}
}

func receiveRPC(t *testing.T, m *Manager, l *fakeLink, id string, seq uint64) (*circusv1.CodexTunnelData, execRPC) {
	t.Helper()
	m.Credit(l.Link, id)
	msg := take(t, l.messages)
	frame := msg.GetCodexTunnelData()
	if frame.GetSeq() != seq || !frame.GetEndOfMessage() {
		t.Fatalf("wanted RPC frame %d, got %v", seq, msg)
	}
	var rpc execRPC
	if err := json.Unmarshal(frame.Data, &rpc); err != nil || len(rpc.Error) != 0 {
		t.Fatalf("exec-server RPC failed: %s, %v", frame.Data, err)
	}
	return frame, rpc
}

func TestPinnedCodexExecServer(t *testing.T) {
	a, version, archive := pinnedTarball(t)
	var downloads atomic.Int32
	registry := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/mirror"+a.Tarball {
			http.NotFound(w, r)
			return
		}
		downloads.Add(1)
		http.ServeFile(w, r, archive)
	}))
	defer registry.Close()

	home := worktreeTemp(t)
	t.Setenv("HOME", home)
	t.Setenv("CODEX_HOME", filepath.Join(home, ".codex"))
	clk := clock.New()
	m := testManager(t, registry.URL+"/mirror///", clk)
	l := newFakeLink()
	order := artifactOrder(a)
	order.Open.Version = version
	id := order.Open.TunnelId
	m.Open(l.Link, order)
	select {
	case msg := <-l.messages:
		if opened := msg.GetCodexTunnelOpenResult().GetOpened(); opened == nil || opened.Attached {
			t.Fatalf("initial real open = %v", msg)
		}
	case <-time.After(90 * time.Second):
		t.Fatal("timed out installing and starting pinned Codex")
	}
	dir := filepath.Join(m.install.root, version)
	entries, err := os.ReadDir(dir)
	if err != nil || len(entries) != 2 || entries[0].Name() != "artifact.json" || entries[1].Name() != "codex" {
		t.Fatalf("installation should contain only the executable and its identity: %v, %v", entries, err)
	}

	// The CLI version identifies the packaged executable. The exec-server's
	// discovery metadata comes from separate build metadata.
	binaryVersion, err := exec.Command(filepath.Join(dir, "codex"), "--version").Output()
	if err != nil || strings.TrimSpace(string(binaryVersion)) != "codex-cli "+version {
		t.Fatalf("installed executable version = %q, %v", binaryVersion, err)
	}
	// Native exec-server initialize and process/start have the same shapes
	// as the RPCs crossing the spike's app-server-to-exec-server bridge.
	sendRPC(t, m, l, id, 1, `{"id":1,"method":"initialize","params":{"clientName":"circus-tunnel-spike"}}`)
	_, init := receiveRPC(t, m, l, id, 1)
	if init.ID != 1 || init.Result.SessionID == "" {
		t.Fatalf("initialize did not establish an exec-server session: %+v", init)
	}
	m.Ack(l.Link, ack(id, 1))
	sendRPC(t, m, l, id, 2, `{"method":"initialized"}`)
	cwd := (&url.URL{Scheme: "file", Path: home}).String()
	rpc, err := json.Marshal(map[string]any{
		"id": 2, "method": "process/start",
		"params": map[string]any{
			"processId": "tunnel-test", "cwd": cwd, "env": map[string]string{}, "tty": false,
			"argv": []string{"/bin/sh", "-c", "printf 'BEFORE\\n'; while [ ! -f continue ]; do sleep 0.02; done; printf 'AFTER\\n'"},
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	// Wait for completion of the stdin handoff before granting an output credit.
	sendRPC(t, m, l, id, 3, string(rpc))

	cursor := uint64(1)
	started := false
	var lost *circusv1.CodexTunnelData
	for lost == nil {
		frame, msg := receiveRPC(t, m, l, id, cursor+1)
		switch {
		case msg.ID == 2 && msg.Result.ProcessID == "tunnel-test" && !started:
			started = true
			cursor++
			m.Ack(l.Link, ack(id, cursor))
		case msg.Method == "process/output" && string(msg.Params.Chunk) == "BEFORE\n":
			lost = frame
		default:
			t.Fatalf("unexpected message before cut: %s", frame.Data)
		}
	}
	m.Disconnect(l.Link)
	if err := os.WriteFile(filepath.Join(home, "continue"), nil, 0o600); err != nil {
		t.Fatal(err)
	}
	// Keep the physical link cut until the result is staged in the
	// daemon's replay window.
	wait.For(t, func() bool {
		m.mu.Lock()
		defer m.mu.Unlock()
		// The exec-server can emit closed before exited. Stage both for replay.
		var closed, exited bool
		for _, frame := range m.streams[id].send.window {
			closed = closed || bytes.Contains(frame.Data, []byte(`"method":"process/closed"`))
			exited = exited || bytes.Contains(frame.Data, []byte(`"method":"process/exited"`))
		}
		return closed && exited
	})
	clk.Advance(time.Minute)
	next := newFakeLink()
	m.Open(next.Link, attachOrder(order, cursor))
	next.opened(t, true, 3)

	var output bytes.Buffer
	exited, closed := false, false
	for !closed || !exited {
		cursor++
		frame, msg := receiveRPC(t, m, next, id, cursor)
		if frame.Seq == lost.Seq && !bytes.Equal(frame.Data, lost.Data) {
			t.Fatalf("first replay differs from the lost frame: %s", frame.Data)
		}
		switch {
		case msg.ID == 2 && msg.Result.ProcessID == "tunnel-test" && !started:
			started = true
		case msg.Method == "process/output" && msg.Params.ProcessID == "tunnel-test" && msg.Params.Stream == "stdout":
			output.Write(msg.Params.Chunk)
		case msg.Method == "process/exited" && msg.Params.ProcessID == "tunnel-test" && !exited && msg.Params.ExitCode == 0:
			exited = true
		case msg.Method == "process/closed" && msg.Params.ProcessID == "tunnel-test" && !closed:
			closed = true
		default:
			t.Fatalf("unexpected message after cut: %s", frame.Data)
		}
		m.Ack(next.Link, ack(id, cursor))
	}
	if !started || !exited || output.String() != "BEFORE\nAFTER\n" || downloads.Load() != 1 {
		t.Fatalf("process result: started=%t exited=%t output=%q downloads=%d", started, exited, output.String(), downloads.Load())
	}

	m.mu.Lock()
	firstDone := m.streams[id].done
	m.mu.Unlock()
	m.Suspended(next.Link, id)
	clk.Advance(2 * time.Minute)
	next.closed(t, resumeTimeout)
	third := newFakeLink()
	m.Open(third.Link, attachOrder(order, cursor))
	third.rejected(t, stateLost)
	take(t, firstDone)

	t.Run("forced cleanup", func(t *testing.T) {
		testRealCodexForcedCleanup(t, m, order, home)
	})
}

func testRealCodexForcedCleanup(t *testing.T, m *Manager, order *circusv1.OpenCodexTunnel, home string) {
	var stderr bytes.Buffer
	m.logger = slog.New(slog.NewJSONHandler(&stderr, &slog.HandlerOptions{Level: slog.LevelDebug}))
	// Supply deterministic stderr through the supervised process's actual
	// pipe, then exec the cached binary in the same process.
	t.Setenv("CIRCUS_TEST_CODEX_BINARY", filepath.Join(m.install.root, order.Open.Version, "codex"))
	wrapper := filepath.Join(home, "log-and-exec")
	if err := os.WriteFile(wrapper, []byte(`#!/bin/sh
(head -c 70000 /dev/zero | tr '\000' x; printf codex-stderr-marker) >&2
printf "%s" "$$" > executor-pid
exec "$CIRCUS_TEST_CODEX_BINARY" "$@"
`), 0o700); err != nil {
		t.Fatal(err)
	}
	m.start = func(ctx context.Context, _, home string, logger *slog.Logger) (*process, error) {
		return startProcess(ctx, wrapper, home, logger)
	}
	order.Open.TunnelId = uuid.NewString()
	link := newFakeLink()
	id := order.Open.TunnelId
	m.Open(link.Link, order)
	link.opened(t, false, 0)
	m.mu.Lock()
	done := m.streams[id].done
	m.mu.Unlock()
	sendRPC(t, m, link, id, 1, `{"id":1,"method":"initialize","params":{"clientName":"circus-tunnel-spike"}}`)
	_, init := receiveRPC(t, m, link, id, 1)
	if init.Result.SessionID == "" {
		t.Fatal("could not initialize force-cleanup test process")
	}
	m.Ack(link.Link, ack(id, 1))
	rawPID, err := os.ReadFile(filepath.Join(home, "executor-pid"))
	if err != nil {
		t.Fatal(err)
	}
	executorPID, err := strconv.Atoi(string(rawPID))
	if err != nil {
		t.Fatal(err)
	}
	if sid, err := unix.Getsid(executorPID); err != nil || sid != executorPID {
		t.Fatalf("exec-server session = %d, %v, want leader %d", sid, err, executorPID)
	}
	sendRPC(t, m, link, id, 2, `{"method":"initialized"}`)

	// The background shell outlives its immediate parent and owns a
	// separate session. Its inherited command pipes stay open.
	cmd := `
set -e
(
  setsid /bin/sh -c 'trap "" PIPE HUP
    trap "printf term > descendant-term" TERM
    printf "%s" "$$" > descendant-pid
    while :; do sleep 1 2>/dev/null; done' &
)
exec sleep 60
`
	request, err := json.Marshal(map[string]any{"id": 2, "method": "process/start", "params": map[string]any{
		"processId": "forced-cleanup", "cwd": (&url.URL{Scheme: "file", Path: home}).String(),
		"env": map[string]string{}, "tty": false, "argv": []string{"/bin/sh", "-c", cmd},
	}})
	if err != nil {
		t.Fatal(err)
	}
	sendRPC(t, m, link, id, 3, string(request))
	_, started := receiveRPC(t, m, link, id, 2)
	if started.Result.ProcessID != "forced-cleanup" {
		t.Fatalf("wrong start result: %+v", started)
	}
	var pid int
	wait.For(t, func() bool {
		raw, err := os.ReadFile(filepath.Join(home, "descendant-pid"))
		if err == nil {
			pid, _ = strconv.Atoi(string(raw))
		}
		return pid > 1
	})
	t.Cleanup(func() { _ = syscall.Kill(pid, syscall.SIGKILL) })
	stats, _ := os.ReadFile(fmt.Sprintf("/proc/%d/stat", pid))
	m.Close(link.Link, &circusv1.CodexTunnelClose{TunnelId: id, Reason: workerReset})
	wait.For(t, func() bool {
		marker, _ := os.ReadFile(filepath.Join(home, "descendant-term"))
		if string(marker) == "term" {
			return true
		}
		select {
		case <-done:
			raw := stderr.Bytes()
			t.Fatalf("guard completed before the TERM marker: descendant %s; alive=%v; log %q", stats, syscall.Kill(pid, 0), raw[max(0, len(raw)-200):])
			return false
		default:
			return false
		}
	})
	if err := syscall.Kill(pid, 0); err != nil {
		t.Fatalf("test descendant did not survive TERM: %v", err)
	}
	take(t, done)
	if err := syscall.Kill(pid, 0); err != syscall.ESRCH {
		t.Fatalf("slot released before the descendant was killed and reaped: %v", err)
	}
	m.mu.Lock()
	slots := len(m.streams)
	m.mu.Unlock()
	if slots != 0 {
		t.Fatalf("process cleanup retained %d slots", slots)
	}

	var tail string
	var liveLogged bool
	scan := bufio.NewScanner(&stderr)
	scan.Buffer(make([]byte, 4096), 128<<10)
	for scan.Scan() {
		var record struct {
			Message string `json:"msg"`
			Output  string
		}
		if err := json.Unmarshal(scan.Bytes(), &record); err != nil {
			t.Fatal(err)
		}
		switch record.Message {
		case "codex exec-server stderr":
			liveLogged = liveLogged || strings.HasPrefix(record.Output, "xxxxxxxx")
		case "codex exec-server stderr tail":
			tail = record.Output
		}
	}
	if err := scan.Err(); err != nil {
		t.Fatal(err)
	}
	if !liveLogged || len(tail) != 64<<10 || !strings.Contains(tail, "codex-stderr-marker") {
		t.Fatalf("stderr live output = %t, retained bytes = %d, marker retained = %t", liveLogged, len(tail), strings.Contains(tail, "codex-stderr-marker"))
	}
}
