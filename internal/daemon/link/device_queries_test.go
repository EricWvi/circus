package link_test

import (
	"context"
	"fmt"
	"io/fs"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"

	circusv1 "github.com/EricWvi/circus/gen/go/circus/v1"
	"github.com/EricWvi/circus/internal/daemon"
	"github.com/EricWvi/circus/internal/daemon/dirlist"
	"github.com/EricWvi/circus/internal/daemon/fstools"
	"github.com/EricWvi/circus/internal/daemon/jobs"
	daemonlink "github.com/EricWvi/circus/internal/daemon/link"
	"github.com/EricWvi/circus/internal/daemon/workspace"
	"github.com/EricWvi/circus/internal/gitenv"
	"github.com/EricWvi/circus/internal/wire"
	"google.golang.org/protobuf/encoding/protowire"
	"google.golang.org/protobuf/proto"
)

type directoryFS struct {
	dirlist.OSFileSystem
	stat  func(string) (fs.FileInfo, error)
	lstat func(string) (fs.FileInfo, error)
	open  func(string) (fs.ReadDirFile, error)
}

func (f directoryFS) Stat(path string) (fs.FileInfo, error) {
	if f.stat != nil {
		return f.stat(path)
	}
	return f.OSFileSystem.Stat(path)
}

func (f directoryFS) Lstat(path string) (fs.FileInfo, error) {
	if f.lstat != nil {
		return f.lstat(path)
	}
	return f.OSFileSystem.Lstat(path)
}

func (f directoryFS) Open(path string) (fs.ReadDirFile, error) {
	if f.open != nil {
		return f.open(path)
	}
	return f.OSFileSystem.Open(path)
}

func sendDeviceQuery(t *testing.T, l *wire.Link, q *circusv1.DeviceQuery) {
	t.Helper()
	send(t, l, &circusv1.DaemonDownlink{Payload: &circusv1.DaemonDownlink_DeviceQuery{DeviceQuery: q}})
}

func directoryQuery(id, path string) *circusv1.DeviceQuery {
	return &circusv1.DeviceQuery{RequestId: id, Query: &circusv1.DeviceQuery_ListDirectory{ListDirectory: &circusv1.ListDirectoryQuery{Path: path}}}
}

func gitRemoteQuery(id, path string) *circusv1.DeviceQuery {
	return &circusv1.DeviceQuery{RequestId: id, Query: &circusv1.DeviceQuery_GitRemote{GitRemote: &circusv1.GitRemoteQuery{Path: path}}}
}

func wantDeviceQueryError(t *testing.T, l *wire.Link, id string, code circusv1.DeviceQueryError_Code) {
	t.Helper()
	reply := receive(t, l).GetDeviceQueryResult()
	if reply == nil || reply.RequestId != id || reply.GetError().GetCode() != code {
		t.Fatalf("reply = %v, want %q with %v", reply, id, code)
	}
}

func TestDeviceQueryReplies(t *testing.T) {
	h := start(t, nil, nil)
	l, _, hello := h.handshake(t)
	if !slices.Contains(hello.Features, wire.FeatureListDirectory) || !slices.Contains(hello.Features, wire.FeatureGitRemote) ||
		slices.Contains(hello.Features, wire.FeaturePrepareWorkspace) || slices.Contains(hello.Features, wire.FeatureRemoveWorkspace) {
		t.Fatalf("Hello features without workspace tools = %v", hello.Features)
	}
	for _, id := range []string{"", "bad/id", strings.Repeat("a", wire.MaxOrderingKeyBytes+1)} {
		sendDeviceQuery(t, l, directoryQuery(id, ""))
		wantDeviceQueryError(t, l, "", circusv1.DeviceQueryError_CODE_INVALID)
	}
	sendDeviceQuery(t, l, &circusv1.DeviceQuery{RequestId: "missing-kind"})
	wantDeviceQueryError(t, l, "missing-kind", circusv1.DeviceQueryError_CODE_UNSUPPORTED)
	future := &circusv1.DeviceQuery{RequestId: "future"}
	future.ProtoReflect().SetUnknown(protowire.AppendBytes(protowire.AppendTag(nil, 99, protowire.BytesType), nil))
	sendDeviceQuery(t, l, future)
	wantDeviceQueryError(t, l, "future", circusv1.DeviceQueryError_CODE_UNSUPPORTED)

	dir := t.TempDir()
	id := strings.Repeat("a", 128)
	sendDeviceQuery(t, l, directoryQuery(id, dir))
	reply := receive(t, l).GetDeviceQueryResult()
	if reply.GetRequestId() != id || reply.GetListDirectory().GetPath() != dir || reply.GetListDirectory().GetError() != 0 {
		t.Fatalf("valid reply = %v", reply)
	}
}

func TestDeviceQueryTimeoutHoldsSlots(t *testing.T) {
	started := make(chan struct{}, 4)
	release := make(chan struct{})
	h := start(t, func(o *daemonlink.Options) {
		o.DirectoryFS = directoryFS{stat: func(path string) (fs.FileInfo, error) {
			started <- struct{}{}
			<-release
			return os.Stat(path)
		}}
	}, nil)
	defer close(release)
	l, _, _ := h.handshake(t)
	dir := t.TempDir()
	pending := map[string]bool{}
	for i := range 4 {
		id := fmt.Sprintf("query-%d", i)
		sendDeviceQuery(t, l, directoryQuery(id, dir))
		pending[id] = true
		recv(t, started)
	}

	sendDeviceQuery(t, l, gitRemoteQuery("busy", dir))
	wantDeviceQueryError(t, l, "busy", circusv1.DeviceQueryError_CODE_BUSY)
	// A regular downlink still gets through while every filesystem worker is stuck.
	send(t, l, &circusv1.DaemonDownlink{Payload: &circusv1.DaemonDownlink_CallQuery{CallQuery: &circusv1.CallQuery{CallId: "call"}}})
	if status := receive(t, l).GetCallStatus(); status.GetCallId() != "call" {
		t.Fatalf("call status = %v", status)
	}

	h.clk.Advance(5 * time.Second)
	for range 4 {
		reply := receive(t, l).GetDeviceQueryResult()
		listing := reply.GetListDirectory()
		if id := reply.GetRequestId(); !pending[id] || listing.GetError() != circusv1.DirectoryError_DIRECTORY_ERROR_TIMEOUT || listing.GetPath() != dir {
			t.Fatalf("timeout reply = %v", reply)
		} else {
			delete(pending, id)
		}
	}
	sendDeviceQuery(t, l, directoryQuery("still-busy", dir))
	wantDeviceQueryError(t, l, "still-busy", circusv1.DeviceQueryError_CODE_BUSY)
}

var gitProcessModes = []string{"timeout", "disconnect", "shutdown", "pipe"}

func TestGitRemoteProcessGroup(t *testing.T) {
	for _, mode := range gitProcessModes {
		t.Run(mode, func(t *testing.T) {
			testGitRemoteProcessGroup(t, t.TempDir(), mode)
		})
	}
}

func gitProcessIDs(dir string) (leader, child int) {
	data, err := os.ReadFile(filepath.Join(dir, "ready"))
	if err == nil {
		_, _ = fmt.Sscan(string(data), &leader, &child)
	}
	return leader, child
}

func testGitRemoteProcessGroup(t *testing.T, dir, mode string) {
	t.Helper()
	sleep, err := exec.LookPath("sleep")
	requireDirectoryFixture(t, err)
	bin := t.TempDir()
	t.Setenv("PATH", bin)
	t.Setenv("FAKE_GIT_SLEEP", sleep)
	const script = `#!/bin/sh
if [ "$3" = rev-parse ]; then
    printf '.git\n'
    exit
fi
trap 'exit 0' USR1
"$FAKE_GIT_SLEEP" 3600 &
printf '%s %s\n' "$$" "$!" > "$2/ready"
wait
`
	requireDirectoryFixture(t, os.WriteFile(filepath.Join(bin, "fake-git"), []byte(script), 0700))
	h := start(t, func(o *daemonlink.Options) { o.GitExecutable = "fake-git" }, nil)
	l, _, _ := h.handshake(t)
	reaped := false
	t.Cleanup(func() {
		h.cancel()
		if group, _ := gitProcessIDs(dir); group > 0 && !reaped {
			_ = syscall.Kill(-group, syscall.SIGKILL)
		}
	})
	sendDeviceQuery(t, l, gitRemoteQuery("git-remote", dir))
	var group, child int
	eventually(t, func() bool {
		group, child = gitProcessIDs(dir)
		return group > 0 && child > 0
	})
	if pgid, err := syscall.Getpgid(child); err != nil || pgid != group {
		t.Fatalf("child group = %d, %v, want %d", pgid, err, group)
	}
	if got := h.client.DeviceQuerySlotsInUseForTest(); got != 1 {
		t.Fatalf("slots in use = %d, want 1", got)
	}
	wantReply := func(code circusv1.GitRemoteError) {
		t.Helper()
		reply := receive(t, l).GetDeviceQueryResult()
		if reply.GetRequestId() != "git-remote" || reply.GetGitRemote().GetError() != code {
			t.Fatalf("git remote reply = %v, want %v", reply, code)
		}
	}
	switch mode {
	case "timeout":
		h.clk.Advance(5 * time.Second)
		wantReply(circusv1.GitRemoteError_GIT_REMOTE_ERROR_TIMEOUT)
	case "disconnect":
		requireDirectoryFixture(t, l.Close())
	case "shutdown":
		h.cancel()
	case "pipe":
		// Let git exit, leaving stdout open in its child. WaitDelay must
		// unblock Wait and let the daemon reach group cleanup.
		requireDirectoryFixture(t, syscall.Kill(group, syscall.SIGUSR1))
		wantReply(circusv1.GitRemoteError_GIT_REMOTE_ERROR_FAILED)
	}
	eventually(t, func() bool { return h.client.DeviceQuerySlotsInUseForTest() == 0 })
	if err := syscall.Kill(-group, 0); err != syscall.ESRCH {
		t.Fatalf("group %d still exists after releasing the slot: %v", group, err)
	}
	reaped = true
}

func TestDeviceQueryShutdown(t *testing.T) {
	queryStarted := make(chan struct{}, 1)
	callCanceled := make(chan struct{}, 1)
	releaseCall := make(chan struct{})
	releaseRead := make(chan struct{})
	h := start(t, func(o *daemonlink.Options) {
		o.DirectoryFS = directoryFS{stat: func(path string) (fs.FileInfo, error) {
			queryStarted <- struct{}{}
			<-releaseRead
			return os.Stat(path)
		}}
		o.Tools = func(*jobs.Manager) []daemon.Tool {
			return []daemon.Tool{tool{func(ctx context.Context, _ *circusv1.DeviceCall) (*circusv1.DeviceResult, error) {
				<-ctx.Done()
				callCanceled <- struct{}{}
				<-releaseCall
				return result("done"), nil
			}}}
		}
	}, nil)
	defer close(releaseCall)
	defer close(releaseRead)
	l, _, hello := h.handshake(t)
	dispatch(t, l, hello.BootId, call("running"))
	ack(t, l)
	sendDeviceQuery(t, l, directoryQuery("running-query", ""))
	recv(t, queryStarted)
	h.cancel()
	recv(t, callCanceled)
	wantDeviceQueryError(t, l, "running-query", circusv1.DeviceQueryError_CODE_SHUTTING_DOWN)
	sendDeviceQuery(t, l, directoryQuery("new-query", ""))
	wantDeviceQueryError(t, l, "new-query", circusv1.DeviceQueryError_CODE_SHUTTING_DOWN)
}

func requireDirectoryFixture(t *testing.T, err error) {
	t.Helper()
	if err != nil {
		t.Fatal(err)
	}
}

func wantDirectoryEntries(t *testing.T, l *wire.Link, id string, entries ...*circusv1.DirectoryEntry) {
	t.Helper()
	reply := receive(t, l).GetDeviceQueryResult()
	dir := reply.GetListDirectory()
	if reply.GetRequestId() != id || dir == nil || dir.Error != 0 || dir.Truncated || !slices.EqualFunc(dir.Entries, entries, func(a, b *circusv1.DirectoryEntry) bool {
		return proto.Equal(a, b)
	}) {
		t.Fatalf("reply = %v, want %q with entries %v", reply, id, entries)
	}
}

func TestDeviceQueryMarkerSubBudget(t *testing.T) {
	path := t.TempDir()
	requireDirectoryFixture(t, os.Mkdir(filepath.Join(path, "a-repo"), 0700))
	requireDirectoryFixture(t, os.Mkdir(filepath.Join(path, "a-repo", ".git"), 0700))
	requireDirectoryFixture(t, os.WriteFile(filepath.Join(path, "file"), nil, 0600))
	link := filepath.Join(path, "z-link")
	err := os.Symlink("file", link)
	if err != nil && runtime.GOOS == "windows" {
		t.Skipf("creating symlinks: %v", err)
	}
	requireDirectoryFixture(t, err)

	readStarted := make(chan struct{}, 1)
	probeStarted := make(chan struct{}, 1)
	readRelease := make(chan struct{})
	probeRelease := make(chan struct{})
	h := start(t, func(o *daemonlink.Options) {
		o.DirectoryFS = directoryFS{
			open: func(path string) (fs.ReadDirFile, error) {
				readStarted <- struct{}{}
				<-readRelease
				return os.Open(path)
			},
			stat: func(path string) (fs.FileInfo, error) {
				if path == link {
					probeStarted <- struct{}{}
					<-probeRelease
				}
				return os.Stat(path)
			},
		}
	}, nil)
	defer close(probeRelease)
	releaseRead := sync.OnceFunc(func() { close(readRelease) })
	defer releaseRead()

	l, _, _ := h.handshake(t)
	sendDeviceQuery(t, l, directoryQuery("markers", path))
	recv(t, readStarted)
	h.clk.Advance(time.Second)
	releaseRead()
	recv(t, probeStarted)
	h.clk.Advance(time.Second)
	wantDirectoryEntries(t, l, "markers",
		&circusv1.DirectoryEntry{Name: "a-repo", GitRepository: true},
		&circusv1.DirectoryEntry{Name: "z-link", Symlink: true})
}

func TestDeviceQueryProbePoolExhaustion(t *testing.T) {
	blocked := t.TempDir()
	requireDirectoryFixture(t, os.Mkdir(filepath.Join(blocked, "child"), 0700))
	blockedMarker := filepath.Join(blocked, "child", ".git")
	healthy := make([]string, 6)
	for i := range healthy {
		healthy[i] = t.TempDir()
		requireDirectoryFixture(t, os.MkdirAll(filepath.Join(healthy[i], "repo", ".git"), 0700))
	}
	probeStarted := make(chan struct{}, 1)
	probeRelease := make(chan struct{})
	h := start(t, func(o *daemonlink.Options) {
		o.DirectoryFS = directoryFS{lstat: func(path string) (fs.FileInfo, error) {
			if path == blockedMarker {
				probeStarted <- struct{}{}
				<-probeRelease
			}
			return os.Lstat(path)
		}}
	}, nil)
	defer close(probeRelease)

	l, _, _ := h.handshake(t)
	checkHealthy := func(marked bool) {
		t.Helper()
		for i, path := range healthy {
			id := fmt.Sprintf("healthy-%t-%d", marked, i)
			sendDeviceQuery(t, l, directoryQuery(id, path))
			wantDirectoryEntries(t, l, id, &circusv1.DirectoryEntry{Name: "repo", GitRepository: marked})
		}
	}
	for i := range 16 {
		id := fmt.Sprintf("blocked-%d", i)
		sendDeviceQuery(t, l, directoryQuery(id, blocked))
		recv(t, probeStarted)
		h.clk.Advance(2 * time.Second)
		wantDirectoryEntries(t, l, id, &circusv1.DirectoryEntry{Name: "child"})
		if i == 0 {
			checkHealthy(true)
		}
	}
	// All 16 probe slots are held, yet directory queries still reply immediately.
	checkHealthy(false)
}

func TestHelloDeclaresWorkspaceTools(t *testing.T) {
	h := start(t, func(o *daemonlink.Options) {
		o.Tools = func(m *jobs.Manager) []daemon.Tool {
			opts := workspace.Options{Jobs: m}
			return []daemon.Tool{workspace.NewPrepare(opts), workspace.NewRemove(opts)}
		}
	}, nil)
	_, _, hello := h.handshake(t)
	for _, feature := range []string{wire.FeatureListDirectory, wire.FeatureGitRemote, wire.FeaturePrepareWorkspace, wire.FeatureRemoveWorkspace} {
		if !slices.Contains(hello.Features, feature) {
			t.Fatalf("Hello features = %v, want %s", hello.Features, feature)
		}
	}
}

func TestSessionFilesTimeoutHoldsSlots(t *testing.T) {
	started := make(chan bool, 2)
	release := make(chan struct{})
	h := start(t, func(opts *daemonlink.Options) {
		daemonlink.SetSessionFileHandlerForTest(opts, func(_ context.Context, _ *circusv1.SessionFileQuery, list bool, _ func() bool) *circusv1.DeviceQueryResult {
			started <- list
			<-release
			return &circusv1.DeviceQueryResult{}
		})
	}, nil)
	defer close(release)
	l, _, hello := h.handshake(t)
	for _, feature := range []string{wire.FeatureListSessionFiles, wire.FeaturePreviewSessionFile} {
		if !slices.Contains(hello.Features, feature) {
			t.Fatalf("missing %s", feature)
		}
	}
	target := &circusv1.SessionFileQuery{Root: t.TempDir()}
	sendDeviceQuery(t, l, &circusv1.DeviceQuery{RequestId: "listing", Query: &circusv1.DeviceQuery_ListSessionFiles{ListSessionFiles: target}})
	if !recv(t, started) {
		t.Fatal("expected listing")
	}
	sendDeviceQuery(t, l, &circusv1.DeviceQuery{RequestId: "preview", Query: &circusv1.DeviceQuery_PreviewSessionFile{PreviewSessionFile: target}})
	if recv(t, started) {
		t.Fatal("expected preview")
	}
	h.clk.Advance(5 * time.Second)
	pending := map[string]bool{"listing": true, "preview": true}
	for range 2 {
		r := receive(t, l).GetDeviceQueryResult()
		if !pending[r.GetRequestId()] || r.GetError().GetCode() != circusv1.DeviceQueryError_CODE_FILES_TIMEOUT {
			t.Fatal(r)
		}
		delete(pending, r.RequestId)
	}
	if got := h.client.DeviceQuerySlotsInUseForTest(); got != 2 {
		t.Fatalf("still blocked, slots = %d", got)
	}
}

func TestBlockedPreviewsLeaveQuerySlot(t *testing.T) {
	started := make(chan bool, 4)
	release := make(chan struct{})
	h := start(t, func(opts *daemonlink.Options) {
		daemonlink.SetSessionFileHandlerForTest(opts, func(_ context.Context, _ *circusv1.SessionFileQuery, list bool, _ func() bool) *circusv1.DeviceQueryResult {
			started <- list
			<-release
			return &circusv1.DeviceQueryResult{}
		})
	}, nil)
	defer close(release)
	l, _, _ := h.handshake(t)
	target := &circusv1.SessionFileQuery{Root: t.TempDir()}
	preview := func(id string) {
		sendDeviceQuery(t, l, &circusv1.DeviceQuery{RequestId: id, Query: &circusv1.DeviceQuery_PreviewSessionFile{PreviewSessionFile: target}})
	}
	for _, id := range []string{"a", "b", "c"} {
		preview(id)
		if recv(t, started) {
			t.Fatal("expected preview")
		}
	}
	h.clk.Advance(5 * time.Second)
	for range 3 {
		if result := receive(t, l).GetDeviceQueryResult(); result.GetError().GetCode() != circusv1.DeviceQueryError_CODE_FILES_TIMEOUT {
			t.Fatal(result)
		}
	}
	preview("fourth")
	wantDeviceQueryError(t, l, "fourth", circusv1.DeviceQueryError_CODE_BUSY)
	sendDeviceQuery(t, l, &circusv1.DeviceQuery{RequestId: "listing", Query: &circusv1.DeviceQuery_ListSessionFiles{ListSessionFiles: target}})
	if !recv(t, started) || h.client.DeviceQuerySlotsInUseForTest() != 4 {
		t.Fatal("listing did not get the reserved slot")
	}
}

func TestBlockedOutsideListingsSharePreviewSlots(t *testing.T) {
	root, shared := t.TempDir(), t.TempDir()
	if err := os.Symlink(shared, root+"/shared"); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink("shared", root+"/chain"); err != nil {
		t.Fatal(err)
	}
	started := make(chan string, 4)
	release := make(chan struct{}, 3)
	h := start(t, func(opts *daemonlink.Options) {
		daemonlink.SetSessionFileHandlerForTest(opts, func(ctx context.Context, q *circusv1.SessionFileQuery, list bool, acquire func() bool) *circusv1.DeviceQueryResult {
			if !list {
				started <- "preview"
				<-release
				return &circusv1.DeviceQueryResult{}
			}
			return fstools.SessionFiles(ctx, q, true, func() bool {
				if q.Path == "shared/missing" {
					return acquire()
				}
				if !acquire() {
					started <- "busy"
					return false
				}
				started <- q.Path
				<-release
				return true
			})
		})
	}, nil)
	defer close(release)
	l, _, _ := h.handshake(t)
	send := func(id, path string) {
		q := &circusv1.SessionFileQuery{Root: root, Path: path}
		if path == "preview" {
			sendDeviceQuery(t, l, &circusv1.DeviceQuery{RequestId: id, Query: &circusv1.DeviceQuery_PreviewSessionFile{PreviewSessionFile: q}})
		} else {
			sendDeviceQuery(t, l, &circusv1.DeviceQuery{RequestId: id, Query: &circusv1.DeviceQuery_ListSessionFiles{ListSessionFiles: q}})
		}
	}
	for _, path := range []string{"shared", "preview", "chain"} {
		send(path, path)
		if got := recv(t, started); got != path {
			t.Fatalf("started %q, want %q", got, path)
		}
	}
	h.clk.Advance(5 * time.Second)
	pending := map[string]bool{"shared": true, "preview": true, "chain": true}
	for range 3 {
		r := receive(t, l).GetDeviceQueryResult()
		if !pending[r.GetRequestId()] || r.GetError().GetCode() != circusv1.DeviceQueryError_CODE_FILES_TIMEOUT {
			t.Fatal(r)
		}
		delete(pending, r.RequestId)
	}
	send("fourth", "preview")
	wantDeviceQueryError(t, l, "fourth", circusv1.DeviceQueryError_CODE_BUSY)
	send("outside", "shared/missing")
	wantDeviceQueryError(t, l, "outside", circusv1.DeviceQueryError_CODE_BUSY)
	eventually(t, func() bool { return h.client.DeviceQuerySlotsInUseForTest() == 3 })
	send("inside", "")
	if r := receive(t, l).GetDeviceQueryResult(); len(r.GetListSessionFiles().GetEntries()) != 2 {
		t.Fatalf("inside listing: %v", r)
	}
	eventually(t, func() bool { return h.client.DeviceQuerySlotsInUseForTest() == 3 })
	sendDeviceQuery(t, l, directoryQuery("picker", shared))
	if r := receive(t, l).GetDeviceQueryResult(); r.GetListDirectory().GetPath() != shared || r.GetListDirectory().GetError() != 0 {
		t.Fatalf("picker: %v", r)
	}
	for range 3 {
		release <- struct{}{}
	}
	eventually(t, func() bool { return h.client.DeviceQuerySlotsInUseForTest() == 0 })
	send("retry", "shared/missing")
	wantDeviceQueryError(t, l, "retry", circusv1.DeviceQueryError_CODE_FILES_NOT_FOUND)
	eventually(t, func() bool { return h.client.DeviceQuerySlotsInUseForTest() == 0 })

	// A single successful retry cannot detect a leaked outside slot.
	for _, id := range []string{"new-a", "new-b", "new-c"} {
		send(id, "shared")
		if got := recv(t, started); got != "shared" {
			t.Fatalf("%s: started %q, want shared", id, got)
		}
	}
	send("new-fourth", "preview")
	wantDeviceQueryError(t, l, "new-fourth", circusv1.DeviceQueryError_CODE_BUSY)
}

func TestSessionGitTimeout(t *testing.T) {
	dir := t.TempDir()
	bin := t.TempDir()
	sleep, err := exec.LookPath("sleep")
	requireDirectoryFixture(t, err)
	t.Setenv("FAKE_GIT_SLEEP", sleep)
	t.Setenv("PATH", bin)
	const script = `#!/bin/sh
"$FAKE_GIT_SLEEP" 3600 &
printf '%s %s\n' "$$" "$!" > ready
wait
`
	requireDirectoryFixture(t, os.WriteFile(filepath.Join(bin, "git"), []byte(script), 0700))
	h := start(t, nil, nil)
	l, _, hello := h.handshake(t)
	if !slices.Contains(hello.Features, wire.FeatureSessionGit) {
		t.Fatal(hello.Features)
	}
	sendDeviceQuery(t, l, &circusv1.DeviceQuery{RequestId: "status", Query: &circusv1.DeviceQuery_SessionGitStatus{SessionGitStatus: &circusv1.SessionGitStatusQuery{Root: dir}}})
	var group, child int
	eventually(t, func() bool { group, child = gitProcessIDs(dir); return group > 0 && child > 0 })
	h.clk.Advance(5 * time.Second)
	wantDeviceQueryError(t, l, "status", circusv1.DeviceQueryError_CODE_GIT_TIMEOUT)
	eventually(t, func() bool { return h.client.DeviceQuerySlotsInUseForTest() == 0 })
	if err := syscall.Kill(-group, 0); err != syscall.ESRCH {
		t.Fatalf("git group %d survived: %v", group, err)
	}
}

func TestSessionGitBlockedWritesExpire(t *testing.T) {
	gate := &writeGate{entered: make(chan struct{}), permit: make(chan struct{}), predicate: func(up *circusv1.DaemonUplink) bool {
		return up.GetDeviceQueryResult().GetRequestId() == "hold"
	}}
	h := start(t, nil, func(conn wire.Conn) wire.Conn { gate.Conn = conn; return gate })
	defer gate.open()
	l, _, _ := h.handshake(t)
	dir := t.TempDir()
	// Hold an unrelated frame so all four Git results are queued and
	// none has begun writing when the deadline arrives.
	sendDeviceQuery(t, l, directoryQuery("hold", dir))
	recv(t, gate.entered)
	eventually(t, func() bool { return h.client.DeviceQuerySlotsInUseForTest() == 0 })
	for i := range 4 {
		sendDeviceQuery(t, l, &circusv1.DeviceQuery{RequestId: fmt.Sprint(i), Query: &circusv1.DeviceQuery_SessionGitStatus{SessionGitStatus: &circusv1.SessionGitStatusQuery{Root: dir}}})
	}
	eventually(t, func() bool {
		return h.client.DeviceQuerySlotsInUseForTest() == 4 && h.client.Stats().Wire.QueuedMessages == 5
	})
	h.clk.Advance(5 * time.Second)
	eventually(t, func() bool { return h.client.DeviceQuerySlotsInUseForTest() == 0 })
	gate.open()
	if got := receive(t, l).GetDeviceQueryResult(); got.GetRequestId() != "hold" {
		t.Fatal(got)
	}
	sendDeviceQuery(t, l, directoryQuery("next", dir))
	seen := map[string]bool{}
	for range 5 {
		reply := receive(t, l).GetDeviceQueryResult()
		if seen[reply.RequestId] {
			t.Fatalf("duplicate %v", reply)
		}
		seen[reply.RequestId] = true
		if reply.RequestId == "next" {
			if reply.GetListDirectory() == nil {
				t.Fatal(reply)
			}
		} else if reply.GetError().GetCode() != circusv1.DeviceQueryError_CODE_GIT_TIMEOUT {
			t.Fatalf("stale response: %v", reply)
		}
	}
	if !seen["next"] {
		t.Fatal("directory query did not complete")
	}
}

func TestCancelSessionGitKillsGroup(t *testing.T) {
	dir, bin := t.TempDir(), t.TempDir()
	sleep, err := exec.LookPath("sleep")
	requireDirectoryFixture(t, err)
	t.Setenv("FAKE_GIT_SLEEP", sleep)
	t.Setenv("PATH", bin)
	requireDirectoryFixture(t, os.WriteFile(bin+"/git", []byte(`#!/bin/sh
"$FAKE_GIT_SLEEP" 3600 &
printf '%s %s\n' "$$" "$!" > ready
wait
`), 0700))
	h := start(t, nil, nil)
	l, _, _ := h.handshake(t)
	sendDeviceQuery(t, l, &circusv1.DeviceQuery{RequestId: "git", Query: &circusv1.DeviceQuery_SessionGitDiff{SessionGitDiff: &circusv1.SessionGitDiffQuery{Root: dir, Path: "a", Side: circusv1.SessionGitSide_SESSION_GIT_SIDE_UNSTAGED}}})
	var group, child int
	eventually(t, func() bool { group, child = gitProcessIDs(dir); return group > 0 && child > 0 })
	send(t, l, &circusv1.DaemonDownlink{Payload: &circusv1.DaemonDownlink_CancelDeviceQuery{CancelDeviceQuery: &circusv1.CancelDeviceQuery{RequestId: "git"}}})
	eventually(t, func() bool { return h.client.DeviceQuerySlotsInUseForTest() == 0 })
	if err := syscall.Kill(-group, 0); err != syscall.ESRCH {
		t.Fatalf("group %d survived: %v", group, err)
	}
	sendDeviceQuery(t, l, directoryQuery("next", dir))
	if reply := receive(t, l).GetDeviceQueryResult(); reply.RequestId != "next" || reply.GetListDirectory() == nil {
		t.Fatal(reply)
	}
}

func TestSessionGitQueueFeature(t *testing.T) {
	for _, size := range []int{wire.MinSessionGitBytes - 1, wire.MinSessionGitBytes} {
		t.Run(fmt.Sprint(size), func(t *testing.T) {
			h := start(t, func(o *daemonlink.Options) { o.Wire.MaxQueuedBytes = size }, nil)
			_, _, hello := h.handshake(t)
			if slices.Contains(hello.Features, wire.FeatureSessionGit) != (size >= wire.MinSessionGitBytes) {
				t.Fatal(hello.Features)
			}
		})
	}
}

func TestSessionGitSlowUplink(t *testing.T) {
	dir := t.TempDir()
	t.Setenv("GIT_CONFIG_GLOBAL", os.DevNull)
	t.Setenv("GIT_CONFIG_NOSYSTEM", "1")
	git := func(args ...string) {
		t.Helper()
		cmd := exec.CommandContext(t.Context(), "git", args...)
		cmd.Env = gitenv.WithoutRepository(os.Environ())
		cmd.Dir = dir
		if out, err := cmd.CombinedOutput(); err != nil {
			t.Fatalf("git %v: %v %q", args, err, out)
		}
	}
	git("init", "-q", "--template=")
	old, current := strings.Repeat("a", 1<<20), strings.Repeat("b", 1<<20)
	requireDirectoryFixture(t, os.WriteFile(dir+"/file", []byte(old), 0600))
	git("add", "file")
	git("-c", "maintenance.auto=false", "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "base")
	requireDirectoryFixture(t, os.WriteFile(dir+"/file", []byte(current), 0600))
	for i := range 4999 {
		name := fmt.Sprintf("%04d%s", i, strings.Repeat("x", 230))
		requireDirectoryFixture(t, os.WriteFile(filepath.Join(dir, name), nil, 0600))
	}
	previewDir := t.TempDir()
	requireDirectoryFixture(t, os.WriteFile(previewDir+"/small", []byte("preview"), 0600))
	for _, kind := range []string{"status", "diff"} {
		for _, stop := range []string{"deadline", "cancel"} {
			t.Run(kind+"/"+stop, func(t *testing.T) {
				// Hold the third physical frame of the Git part. The first two
				// are already in the receiver's reassembly buffer.
				gate := &writeGate{entered: make(chan struct{}), permit: make(chan struct{}), predicate: func(up *circusv1.DaemonUplink) bool {
					return up.GetFragment().GetIndex() == 2
				}}
				h := start(t, func(o *daemonlink.Options) { o.Wire.MaxMessageBytes = wire.MinSessionGitBytes }, func(conn wire.Conn) wire.Conn { gate.Conn = conn; return gate })
				defer gate.open()
				h.opts.MaxMessageBytes = wire.MinSessionGitBytes
				h.opts.MaxFragmentBytes = wire.DefaultMaxFragmentBytes
				l, _, _ := h.handshake(t)
				q := &circusv1.DeviceQuery{RequestId: "git"}
				if kind == "status" {
					q.Query = &circusv1.DeviceQuery_SessionGitStatus{SessionGitStatus: &circusv1.SessionGitStatusQuery{Root: dir}}
				} else {
					q.Query = &circusv1.DeviceQuery_SessionGitDiff{SessionGitDiff: &circusv1.SessionGitDiffQuery{Root: dir, Path: "file", Side: circusv1.SessionGitSide_SESSION_GIT_SIDE_UNSTAGED}}
				}
				sendDeviceQuery(t, l, q)
				recv(t, gate.entered)
				h.clk.Advance(4 * time.Second)
				sendDeviceQuery(t, l, &circusv1.DeviceQuery{RequestId: "preview", Query: &circusv1.DeviceQuery_PreviewSessionFile{PreviewSessionFile: &circusv1.SessionFileQuery{Root: previewDir, Path: "small"}}})
				eventually(t, func() bool {
					return h.client.Stats().Wire.QueuedMessages == 2 && h.client.DeviceQuerySlotsInUseForTest() == 2
				})
				if stop == "deadline" {
					h.clk.Advance(time.Second)
				} else {
					send(t, l, &circusv1.DaemonDownlink{Payload: &circusv1.DaemonDownlink_CancelDeviceQuery{CancelDeviceQuery: &circusv1.CancelDeviceQuery{RequestId: "git"}}})
				}
				eventually(t, func() bool { return h.client.DeviceQuerySlotsInUseForTest() == 1 })
				gate.open()
				var preview, complete bool
				for range 2 {
					r := receive(t, l).GetDeviceQueryResult()
					switch r.GetRequestId() {
					case "preview":
						preview = string(r.GetPreviewSessionFile().GetData()) == "preview"
					case "git":
						if kind == "status" {
							complete = len(r.GetSessionGitStatus().GetStatus().GetUnstaged()) == 5000
						} else {
							d := r.GetSessionGitDiff()
							complete = d.GetOld().GetText() == old && d.GetNew().GetText() == current
						}
					}
				}
				if !complete || !preview || l.Err() != nil {
					t.Fatalf("complete=%t preview=%t link=%v", complete, preview, l.Err())
				}
				// A final part already in flight must not get a second, timeout reply.
				sendDeviceQuery(t, l, directoryQuery("after", previewDir))
				if got := receive(t, l).GetDeviceQueryResult(); got.GetRequestId() != "after" || got.GetListDirectory() == nil {
					t.Fatal(got.GetRequestId(), got.GetError())
				}
			})
		}
	}
}
