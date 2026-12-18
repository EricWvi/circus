//go:build e2e && linux

package e2e

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/cookiejar"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"

	"connectrpc.com/connect"
	circusv1 "github.com/EricWvi/circus/gen/go/circus/v1"
	"github.com/EricWvi/circus/gen/go/circus/v1/circusv1connect"
	"github.com/EricWvi/circus/internal/credfile"
	"github.com/EricWvi/circus/internal/gitenv"
	"github.com/EricWvi/circus/internal/store"
	"github.com/EricWvi/circus/internal/store/sqlite"
	"github.com/EricWvi/circus/internal/store/sqlite/sqlitetest"
	"github.com/EricWvi/circus/internal/testutil/providertest"
	testwait "github.com/EricWvi/circus/internal/testutil/wait"
	"github.com/EricWvi/circus/internal/wire"
	"github.com/EricWvi/circus/internal/workerclient"
	"github.com/coder/websocket"
	"github.com/google/uuid"
	"google.golang.org/protobuf/proto"
)

var binary, root string

const (
	enrollmentEmail    = "owner@example.com"
	enrollmentPassword = "password-123"
)

func TestMain(m *testing.M) {
	os.Exit(runE2E(m))
}

// sweepE2ERuns removes only run directories whose flock can be acquired. The
// caller holds the startup lock, so a new run cannot race lock creation. Hard
// testing timeouts release the OS lock even though defers do not run.
func sweepE2ERuns(tmp string) error {
	entries, err := os.ReadDir(tmp)
	if err != nil {
		return err
	}
	const prefix = "e2e-run-"
	for _, entry := range entries {
		if !entry.IsDir() || !strings.HasPrefix(entry.Name(), prefix) {
			continue
		}
		lockPath := filepath.Join(tmp, entry.Name(), "run.lock")
		lock, err := os.OpenFile(lockPath, os.O_RDWR, 0)
		if errors.Is(err, os.ErrNotExist) {
			// Runs predating run.lock have no liveness lock. Delete only their
			// old directories, preserving a concurrently created young run.
			info, statErr := entry.Info()
			if errors.Is(statErr, os.ErrNotExist) {
				continue // its run removed it meanwhile
			}
			if statErr != nil {
				return statErr
			}
			if time.Since(info.ModTime()) > time.Hour {
				if err := os.RemoveAll(filepath.Join(tmp, entry.Name())); err != nil {
					return err
				}
			}
			continue
		}
		if err != nil {
			return err
		}
		err = syscall.Flock(int(lock.Fd()), syscall.LOCK_EX|syscall.LOCK_NB)
		_ = lock.Close()
		if errors.Is(err, syscall.EWOULDBLOCK) || errors.Is(err, syscall.EAGAIN) {
			continue
		}
		if err != nil {
			return err
		}
		if err := os.RemoveAll(filepath.Join(tmp, entry.Name())); err != nil {
			return err
		}
	}
	return nil
}

func acquireFlock(path string) (*os.File, error) {
	lock, err := os.OpenFile(path, os.O_CREATE|os.O_RDWR, 0600)
	if err != nil {
		return nil, err
	}
	if err = syscall.Flock(int(lock.Fd()), syscall.LOCK_EX); err != nil {
		_ = lock.Close()
		return nil, err
	}
	return lock, nil
}

func runE2E(m *testing.M) (code int) {
	cwd, err := os.Getwd()
	if err != nil {
		panic(err)
	}
	root = filepath.Clean(filepath.Join(cwd, "../.."))
	tmp := filepath.Join(root, ".tmp")
	if err = os.MkdirAll(tmp, 0700); err != nil {
		panic(err)
	}
	startupLock, err := acquireFlock(filepath.Join(tmp, "e2e-startup.lock"))
	if err != nil {
		panic(err)
	}
	if err = sweepE2ERuns(tmp); err != nil {
		_ = startupLock.Close()
		panic(err)
	}
	runDir, err := os.MkdirTemp(tmp, "e2e-run-"+strconv.Itoa(os.Getpid())+"-")
	if err != nil {
		_ = startupLock.Close()
		panic(err)
	}
	runLock, err := acquireFlock(filepath.Join(runDir, "run.lock"))
	_ = startupLock.Close()
	if err != nil {
		panic(err)
	}
	// Normal returns remove the run root. A testing-timeout skips defers, so the
	// next invocation sweeps it after the OS releases runLock.
	defer func() { _ = os.RemoveAll(runDir); _ = runLock.Close() }()
	// Every daemon and worker of the run locks under the run's own home,
	// never under the developer's (daemonlock.TestHomeEnv); each harness's
	// control plane URL keeps their locks apart.
	if err = os.Setenv("CIRCUS_TEST_LOCK_HOME", filepath.Join(runDir, "lock-home")); err != nil {
		panic(err)
	}
	tempDir := filepath.Join(runDir, "temp")
	if err = os.MkdirAll(tempDir, 0700); err != nil {
		panic(err)
	}
	// Keep fixture projects outside the user's home and this repository (see outsideRoot).
	outside, releaseOutside, err := outsideRoot(os.TempDir())
	if err != nil {
		panic(err)
	}
	defer releaseOutside()
	outsideDir = outside
	_ = os.Setenv("TMPDIR", tempDir)
	build := filepath.Join(runDir, "build")
	if err = os.MkdirAll(build, 0700); err != nil {
		panic(err)
	}
	binary = filepath.Join(build, "bin/circus")
	args := []string{"build", "-tags", "e2efault", "-o", binary, "./cmd/circus"}
	if raceEnabled {
		args = append(args[:1], append([]string{"-race"}, args[1:]...)...)
	}
	cmd := exec.Command("go", args...)
	cmd.Dir = root
	cmd.Env = gitenv.WithoutRepository(os.Environ())
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true, Pdeathsig: syscall.SIGKILL}
	cmd.Stdout = os.Stdout
	cmd.Stderr = os.Stderr
	buildChild := &child{cmd: cmd, done: make(chan struct{})}
	if err = startChild(buildChild); err != nil {
		return 1
	}
	<-buildChild.done
	if buildChild.err != nil {
		return 1
	}
	// Adopt orphaned descendants of killed daemons and workers. Tests can
	// wait for specific PIDs during a scenario. The real-worker harness
	// drains all adopted children after its own process waits finish.
	if _, _, errno := syscall.Syscall6(syscall.SYS_PRCTL, 36, 1, 0, 0, 0, 0); errno != 0 {
		panic(errno)
	}
	return m.Run()
}

type lockedBuffer struct {
	sync.Mutex
	b       bytes.Buffer
	changed chan struct{}
}

func (b *lockedBuffer) Write(p []byte) (int, error) {
	b.Lock()
	n, err := b.b.Write(p)
	b.Unlock()
	select {
	case b.changed <- struct{}{}:
	default: // The next read sees all buffered writes.
	}
	return n, err
}

func (b *lockedBuffer) String() string { b.Lock(); defer b.Unlock(); return b.b.String() }

type child struct {
	cmd            *exec.Cmd
	stderr, stdout lockedBuffer
	done           chan struct{}
	err            error
}

// startChild keeps the exact OS thread that calls Start alive through Wait.
// Linux Pdeathsig therefore cannot fire early when another Go thread is retired.
func startChild(p *child) error {
	started := make(chan error, 1)
	go func() {
		runtime.LockOSThread()
		defer runtime.UnlockOSThread()
		err := p.cmd.Start()
		started <- err
		if err == nil {
			p.err = p.cmd.Wait()
		}
		close(p.done)
	}()
	return <-started
}

func (p *child) exited() bool {
	select {
	case <-p.done:
		return true
	default:
		return false
	}
}
func (p *child) signal(t *testing.T, s syscall.Signal) {
	t.Helper()
	if p.exited() {
		return
	}
	if err := p.cmd.Process.Signal(s); err != nil && !errors.Is(err, os.ErrProcessDone) {
		t.Fatal(err)
	}
}
func (p *child) wait(t *testing.T, d time.Duration) error {
	t.Helper()
	d = max(d, testwait.Timeout)
	timer := time.NewTimer(d)
	defer timer.Stop()
	select {
	case <-p.done:
		return p.err
	case <-timer.C:
		t.Fatalf("PID %d failed to exit: %s", p.cmd.Process.Pid, p.stderr.String())
		return nil
	}
}

type harness struct {
	t                   *testing.T
	dir, db, addr, base string
	grace, serverConfig string
	env                 []string
	server, daemon      *child
	st                  *sqlite.DB
	worker              credfile.File
	userID              string
	// providerID is the provider the worker's Claude Code uses (see
	// newHarness).
	providerID string
}

func newHarness(t *testing.T, grace ...string) *harness {
	t.Helper()
	return newHarnessWithDaemon(t, true, grace...)
}

func newHarnessWithDaemon(t *testing.T, startDaemon bool, grace ...string) *harness {
	t.Helper()
	return newHarnessWithEnv(t, startDaemon, nil, grace...)
}

func newHarnessWithEnv(t *testing.T, startDaemon bool, extra []string, grace ...string) *harness {
	t.Helper()
	return newHarnessWithConfig(t, startDaemon, extra, "", grace...)
}

func newHarnessWithConfig(t *testing.T, startDaemon bool, extra []string, config string, grace ...string) *harness {
	t.Helper()
	h := &harness{t: t, dir: t.TempDir(), grace: "5s", serverConfig: config}
	if len(grace) > 0 {
		h.grace = grace[0]
	}
	h.db = filepath.Join(h.dir, "db")
	h.env = append(os.Environ(), "HOME="+h.dir, "CIRCUS_HOME=", "XDG_CONFIG_HOME="+filepath.Join(h.dir, "config"), "XDG_DATA_HOME="+filepath.Join(h.dir, "data"), "XDG_STATE_HOME="+filepath.Join(h.dir, "state"), "XDG_CACHE_HOME="+filepath.Join(h.dir, "cache"), "CIRCUS_E2E_CRASH_DISPATCH=0", "GORACE=atexit_sleep_ms=0")
	// Launches in temporary projects must never update the outer checkout's setup script.
	h.env = append(h.env, "GIT_CEILING_DIRECTORIES="+os.TempDir())
	h.env = append(h.env, extra...)
	// Finish preparing the schema before starting the server. Cold migrations
	// only build the fixture template once per e2e process.
	sqlitetest.Seed(t, h.db)
	h.startServer(false)
	h.createWebUser()
	link := h.run("", 0, "server", "enroll-token", "create", "--user", enrollmentEmail, "--config", filepath.Join(filepath.Dir(h.db), "server.yaml"), "--role", "both", "--url", h.base)
	h.run(link, 0, "join", "--name", "desk")
	var err error
	h.worker, err = credfile.Load(filepath.Join(h.dir, "config/circus/worker.json"))
	must(t, err)
	h.st, err = sqlite.Open(t.Context(), h.db, sqlite.Options{})
	must(t, err)
	t.Cleanup(func() { _ = h.st.Close() })
	// A worker runs no session without a provider for its agent, and a
	// session only with a model that provider offers: the worker gets one
	// offering providertest.Model, the model sessions choose
	// (sessionConfig). A stack that runs real Claude Code chooses its own
	// provider, on its fake model, instead.
	browser := h.browser()
	h.providerID = providertest.Use(testwait.Ctx(t), t, circusv1connect.NewProviderServiceClient(browser, h.base),
		circusv1connect.NewMachineServiceClient(browser, h.base), "E2E", h.worker.PrincipalID)
	if startDaemon {
		h.startDaemon()
		h.readyDaemon()
	}
	return h
}

// sessionConfig is the config of a session the fake worker runs: the model
// the harness's provider offers.
func sessionConfig() *circusv1.SessionConfig { return providertest.Config() }

// browser is an HTTP client signed in as the Web user.
func (h *harness) browser() *http.Client {
	h.t.Helper()
	jar, err := cookiejar.New(nil)
	must(h.t, err)
	c := &http.Client{Jar: jar, Transport: http.DefaultTransport.(*http.Transport).Clone()}
	h.t.Cleanup(c.CloseIdleConnections)
	_, err = circusv1connect.NewAuthServiceClient(c, h.base).Login(testwait.Ctx(h.t), connect.NewRequest(&circusv1.LoginRequest{
		Email: enrollmentEmail, Password: enrollmentPassword,
	}))
	must(h.t, err)
	return c
}

func (h *harness) start(extra []string, input string, args ...string) *child {
	h.t.Helper()
	cmd := exec.Command(binary, args...)
	cmd.Dir = h.dir
	cmd.Stdin = strings.NewReader(input)
	return h.startCommand(cmd, extra)
}

func (h *harness) startCommand(cmd *exec.Cmd, extra []string) *child {
	h.t.Helper()
	return h.startCommandEnv(cmd, append(append([]string{}, h.env...), extra...))
}

// startCommandEnv starts cmd with exactly env, tracked like startCommand.
func (h *harness) startCommandEnv(cmd *exec.Cmd, env []string) *child {
	h.t.Helper()
	p := &child{cmd: cmd, stderr: lockedBuffer{changed: make(chan struct{}, 1)}, done: make(chan struct{})}
	p.cmd.Env = env
	p.cmd.Stderr = &p.stderr
	p.cmd.Stdout = &p.stdout
	p.cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true, Pdeathsig: syscall.SIGKILL}
	must(h.t, startChild(p))
	h.t.Cleanup(func() {
		if !p.exited() {
			p.signal(h.t, syscall.SIGTERM)
			timer := time.NewTimer(testwait.Timeout)
			select {
			case <-p.done:
				timer.Stop()
			case <-timer.C:
				p.signal(h.t, syscall.SIGKILL)
				_ = p.wait(h.t, 2*time.Second)
			}
		}
		if !p.exited() {
			h.t.Errorf("child PID %d remains alive", p.cmd.Process.Pid)
		}
		if h.t.Failed() {
			h.t.Logf("PID %d %v\nstderr:\n%s\nstdout:\n%s", p.cmd.Process.Pid, cmd.Args, p.stderr.String(), p.stdout.String())
		}
	})
	return p
}
func (h *harness) run(input string, code int, args ...string) string {
	h.t.Helper()
	stdout, stderr, actual := h.runCapture(input, args...)
	if actual != code {
		h.t.Fatalf("%v: exit %d, want %d\n%s", args, actual, code, stderr)
	}
	return stdout
}
func (h *harness) runCapture(input string, args ...string) (stdout, stderr string, code int) {
	h.t.Helper()
	p := h.start(nil, input, args...)
	err := p.wait(h.t, 10*time.Second)
	if err == nil {
		return p.stdout.String(), p.stderr.String(), 0
	}
	var exit *exec.ExitError
	if !errors.As(err, &exit) {
		h.t.Fatal(err)
	}
	return p.stdout.String(), p.stderr.String(), exit.ExitCode()
}
func (h *harness) waitCode(p *child, d time.Duration) int {
	h.t.Helper()
	err := p.wait(h.t, d)
	if err == nil {
		return 0
	}
	var exit *exec.ExitError
	if !errors.As(err, &exit) {
		h.t.Fatal(err)
	}
	return exit.ExitCode()
}
func (h *harness) startServer(fault bool) {
	listen := h.addr
	if listen == "" {
		listen = "127.0.0.1:0"
	}
	// Setup and login still hash and verify passwords. Use the minimum
	// bcrypt cost in fixtures so race instrumentation does not spend the
	// group's time budget on repeated account setup.
	extra := []string{"CIRCUS_E2E_FAST_AUTH=1"}
	if fault {
		extra = append(extra, "CIRCUS_E2E_CRASH_DISPATCH=1")
	}
	configPath := filepath.Join(filepath.Dir(h.db), "server.yaml")
	must(h.t, os.WriteFile(configPath, []byte(fmt.Sprintf("db: %q\nlisten: %q\ndev_insecure: true\ndevice_grace: %s\ntimer_poll_interval: 50ms\nheartbeat_interval: 1s\nheartbeat_timeout: 6s\nshutdown_timeout: 4s\nmax_message_bytes: 8388608\nrelease_check: false\n%s", h.db, listen, h.grace, h.serverConfig)), 0o600))
	h.server = h.start(extra, "", "server", "--config", configPath)
	h.waitServerListening()
	client := &http.Client{Timeout: 5 * time.Second}
	defer client.CloseIdleConnections()
	wait(h.t, 5*time.Second, func() bool {
		res, err := client.Get(h.base + "/readyz")
		if err != nil {
			return false
		}
		defer res.Body.Close()
		return res.StatusCode == 200
	})
}

func (h *harness) waitServerListening() {
	h.t.Helper()
	ctx, cancel := context.WithTimeout(h.t.Context(), testwait.Timeout)
	defer cancel()
	for {
		if h.server.exited() {
			h.t.Fatalf("server exited: %s", h.server.stderr.String())
		}
		for line := range strings.Lines(h.server.stderr.String()) {
			var rec struct{ Msg, Addr string }
			if json.Unmarshal([]byte(line), &rec) == nil && rec.Msg == "control plane listening" {
				h.addr = rec.Addr
				h.base = "http://" + h.addr
				return
			}
		}
		select {
		case <-h.server.stderr.changed:
		case <-h.server.done:
		case <-ctx.Done():
			h.t.Fatal("control plane did not report listening before the startup deadline")
		}
	}
}

func (h *harness) startDaemon() { h.daemon = h.start(nil, "", "daemon") }
func (h *harness) client() *workerclient.Client {
	h.t.Helper()
	ctx, cancel := context.WithTimeout(h.t.Context(), testwait.Timeout)
	defer cancel()
	c, err := workerclient.Dial(ctx, workerclient.Options{Credentials: h.worker})
	must(h.t, err)
	h.t.Cleanup(func() { _ = c.Close() })
	return c
}
func (h *harness) rawWorker() *wire.Link {
	h.t.Helper()
	ctx, cancel := context.WithTimeout(h.t.Context(), testwait.Timeout)
	defer cancel()
	conn, _, err := wire.DialWebSocket(ctx, "ws"+strings.TrimPrefix(h.base, "http")+"/v1/link/worker", &websocket.DialOptions{HTTPHeader: http.Header{"Authorization": []string{"Bearer " + h.worker.Token}}})
	must(h.t, err)
	data, err := proto.Marshal(&circusv1.WorkerUplink{Payload: &circusv1.WorkerUplink_Hello{Hello: &circusv1.Hello{ProtocolVersion: 1}}})
	must(h.t, err)
	must(h.t, conn.WriteMessage(ctx, data))
	data, err = conn.ReadMessage(ctx)
	must(h.t, err)
	msg, err := wire.Decode(wire.WorkerDownlink, data, wire.MaxMetadataBytes)
	must(h.t, err)
	opts, err := wire.OptionsFromWelcome(msg.(*circusv1.WorkerDownlink).GetWelcome(), wire.Options{})
	must(h.t, err)
	link, err := wire.New(conn, wire.WorkerSide, opts)
	must(h.t, err)
	h.t.Cleanup(func() { _ = link.Close() })
	return link
}
func (h *harness) sendWorker(link *wire.Link, msg *circusv1.WorkerUplink) {
	h.t.Helper()
	must(h.t, link.Send(h.t.Context(), msg))
}
func (h *harness) call(id, command string) *circusv1.DeviceCall {
	return &circusv1.DeviceCall{CallId: id, SessionId: "session", Tool: &circusv1.DeviceCall_Bash{Bash: &circusv1.BashRequest{Command: command, Cwd: h.dir}}}
}
func (h *harness) submit(c *workerclient.Client, call *circusv1.DeviceCall) *workerclient.Updates {
	h.t.Helper()
	s, err := c.Submit(h.t.Context(), "desk", call)
	must(h.t, err)
	h.t.Cleanup(func() { _ = s.Close() })
	return s
}
func (h *harness) result(s *workerclient.Updates) *circusv1.CallUpdate {
	h.t.Helper()
	ctx, cancel := context.WithTimeout(h.t.Context(), testwait.Timeout)
	defer cancel()
	for {
		u, err := s.Next(ctx)
		must(h.t, err)
		if wire.Terminal(u) {
			return u
		}
	}
}
func (h *harness) readyDaemon() {
	h.t.Helper()
	wait(h.t, 4*time.Second, func() bool {
		ids, err := h.st.ListIdentities(h.t.Context(), store.KindDevice, h.user())
		return err == nil && len(ids) == 1 && ids[0].LastConnectedAt > 0 && ids[0].LastConnectedAt > ids[0].LastDisconnectedAt
	})
	c := h.client()
	defer c.Close()
	u := h.result(h.submit(c, h.call(uuid.NewString(), "printf ready")))
	if output(u) != "ready" {
		h.t.Fatalf("daemon not ready: %v", u)
	}
}
func (h *harness) state(id string, want store.CallState) store.Call {
	h.t.Helper()
	var row store.Call
	wait(h.t, 6*time.Second, func() bool {
		var err error
		row, err = h.st.GetCall(h.t.Context(), id)
		return err == nil && row.State == want
	})
	return row
}
func (h *harness) offline() {
	h.t.Helper()
	wait(h.t, 3*time.Second, func() bool {
		ids, err := h.st.ListIdentities(h.t.Context(), store.KindDevice, h.user())
		return err == nil && len(ids) == 1 && ids[0].LastDisconnectedAt >= ids[0].LastConnectedAt && ids[0].LastDisconnectedAt != 0
	})
}
func (h *harness) user() string { return h.userID }

func (h *harness) createWebUser() {
	h.t.Helper()
	var token string
	for line := range strings.Lines(h.server.stderr.String()) {
		var rec struct{ URL string }
		if json.Unmarshal([]byte(line), &rec) == nil && strings.Contains(rec.URL, "/setup?token=") {
			setupURL, err := url.Parse(rec.URL)
			must(h.t, err)
			token = setupURL.Query().Get("token")
			break
		}
	}
	if token == "" {
		h.t.Fatal("no setup link")
	}
	client := &http.Client{}
	defer client.CloseIdleConnections()
	res, err := circusv1connect.NewAuthServiceClient(client, h.base).Setup(testwait.Ctx(h.t), connect.NewRequest(&circusv1.SetupRequest{DisplayName: "Admin",
		Token: token, Email: enrollmentEmail, Password: enrollmentPassword,
	}))
	must(h.t, err)
	h.userID = res.Msg.GetUser().GetUserId()
}
func (h *harness) query(id string) *circusv1.CallUpdate {
	h.t.Helper()
	c := h.client()
	defer c.Close()
	ctx, cancel := context.WithTimeout(h.t.Context(), testwait.Timeout)
	defer cancel()
	u, err := c.Query(ctx, id)
	must(h.t, err)
	return u
}
func must(t *testing.T, err error) {
	t.Helper()
	if err != nil {
		t.Fatal(err)
	}
}
func wait(t *testing.T, d time.Duration, p func() bool) {
	t.Helper()
	d = max(d, testwait.Timeout)
	deadline := time.NewTimer(d)
	defer deadline.Stop()
	ticker := time.NewTicker(10 * time.Millisecond)
	defer ticker.Stop()
	for {
		if p() {
			return
		}
		select {
		case <-deadline.C:
			t.Fatal("condition deadline exceeded")
		case <-ticker.C:
		}
	}
}
func output(u *circusv1.CallUpdate) string {
	var b strings.Builder
	for _, v := range u.GetResult().GetOutput().GetContent() {
		b.WriteString(v.GetText())
	}
	return b.String()
}
func markerLines(t *testing.T, path string) int {
	t.Helper()
	data, err := os.ReadFile(path)
	if errors.Is(err, os.ErrNotExist) {
		return 0
	}
	must(t, err)
	return strings.Count(string(data), "\n")
}
func shellQuote(s string) string { return "'" + strings.ReplaceAll(s, "'", "'\\''") + "'" }

func TestRunDirectorySweepUsesFlock(t *testing.T) {
	tmp := t.TempDir()
	active := filepath.Join(tmp, "e2e-run-active")
	stale := filepath.Join(tmp, "e2e-run-stale")
	for _, dir := range []string{active, stale} {
		must(t, os.MkdirAll(dir, 0700))
	}
	activeLock, err := acquireFlock(filepath.Join(active, "run.lock"))
	must(t, err)
	staleLock, err := acquireFlock(filepath.Join(stale, "run.lock"))
	must(t, err)
	must(t, staleLock.Close())
	must(t, sweepE2ERuns(tmp))
	if _, err = os.Stat(active); err != nil {
		t.Fatal("actively locked run was swept")
	}
	if _, err = os.Stat(stale); !errors.Is(err, os.ErrNotExist) {
		t.Fatal("unlocked run was not swept")
	}
	must(t, activeLock.Close())
	must(t, sweepE2ERuns(tmp))
	if _, err = os.Stat(active); !errors.Is(err, os.ErrNotExist) {
		t.Fatal("released run was not swept")
	}
	legacy := filepath.Join(tmp, "e2e-run-12345-legacy")
	young := filepath.Join(tmp, "e2e-run-young")
	for _, dir := range []string{legacy, young} {
		must(t, os.MkdirAll(dir, 0700))
	}
	old := time.Now().Add(-2 * time.Hour)
	must(t, os.Chtimes(legacy, old, old))
	must(t, sweepE2ERuns(tmp))
	if _, err = os.Stat(legacy); !errors.Is(err, os.ErrNotExist) {
		t.Fatal("old lock-less run was not swept")
	}
	if _, err = os.Stat(young); err != nil {
		t.Fatal("young lock-less run was swept")
	}
}

func TestHappyPath(t *testing.T) {
	h := newHarness(t)
	path := filepath.Join(h.dir, "cli.txt")
	for _, tc := range []struct {
		in       string
		args     []string
		contains string
	}{
		{"", []string{"--cwd", h.dir, "bash", "printf cli-bash"}, "cli-bash"},
		{"hello world\n", []string{"write", path}, ""},
		{"", []string{"read", path, "--offset", "1", "--limit", "1"}, "hello world"},
		{"", []string{"read", path, "--offset", "18446744073709551615", "--limit", "2"}, "provided offset (18446744073709551615)"},
		{"", []string{"edit", path, "--old", "world", "--new", "circus"}, ""},
		{"", []string{"read", path}, "hello circus"},
	} {
		got := h.run(tc.in, 0, append([]string{"call", "--device", "desk"}, tc.args...)...)
		if !strings.Contains(got, tc.contains) {
			t.Fatalf("output %q lacks %q", got, tc.contains)
		}
	}
	// A tool failure remains a successful protocol result and CLI exit zero.
	h.run("", 0, "call", "--device", "desk", "read", filepath.Join(h.dir, "missing"))
	c := h.client()
	path = filepath.Join(h.dir, "client.txt")
	calls := []*circusv1.DeviceCall{
		h.call("bash", "printf client-bash"),
		{CallId: "write", SessionId: "session", Tool: &circusv1.DeviceCall_Write{Write: &circusv1.WriteRequest{Path: path, Content: "alpha\n"}}},
		{CallId: "read", SessionId: "session", Tool: &circusv1.DeviceCall_Read{Read: &circusv1.ReadRequest{Path: path}}},
		{CallId: "edit", SessionId: "session", Tool: &circusv1.DeviceCall_Edit{Edit: &circusv1.EditRequest{Path: path, OldString: "alpha", NewString: "beta"}}},
	}
	for _, call := range calls {
		u := h.result(h.submit(c, call))
		if u.GetResult() == nil || u.GetResult().GetOutput().GetIsError() {
			t.Fatal(u)
		}
		if call.CallId == "read" && !strings.Contains(output(u), "alpha") {
			t.Fatal(u)
		}
		if call.CallId == "bash" && output(u) != "client-bash" {
			t.Fatal(u)
		}
	}
	data, err := os.ReadFile(path)
	must(t, err)
	if string(data) != "beta\n" {
		t.Fatal(string(data))
	}
	h.run("", 0, "call", "query", "bash")
	h.run("", 0, "call", "cancel", "bash") // Terminal completion wins cancellation.
}

func TestCallValidationAndNotFound(t *testing.T) {
	h := newHarness(t)
	h.run("", 1, "call", "--device", "desk", "--call-id", "bad id!", "bash", "true")
	c := h.client()
	if _, err := c.Submit(t.Context(), "desk", h.call("bad id!", "true")); err == nil {
		t.Fatal("Go client sent an invalid call ID")
	}
	_ = c.Close()
	raw := h.rawWorker()
	h.sendWorker(raw, &circusv1.WorkerUplink{RequestId: 1, Payload: &circusv1.WorkerUplink_SubmitCall{SubmitCall: &circusv1.SubmitCall{Device: "desk", Call: h.call("bad id!", "true")}}})
	ctx, cancel := context.WithTimeout(t.Context(), 2*time.Second)
	defer cancel()
	if update, err := raw.Receive(ctx); err == nil {
		t.Fatalf("empty-ID rejection was emitted as an unroutable update: %v", update)
	}
	_ = raw.Close()
	for _, operation := range []string{"query", "cancel"} {
		_, stderr, code := h.runCapture("", "call", operation, "does-not-exist")
		if code != 1 || !strings.Contains(stderr, "unknown call id") {
			t.Fatalf("%s: code=%d stderr=%s", operation, code, stderr)
		}
	}
}

func TestCLIExitCodes(t *testing.T) {
	h := newHarness(t)
	c := h.client()
	marker := filepath.Join(h.dir, "marker")
	pidfile := filepath.Join(h.dir, "tool.pid")
	call := h.call("running-cli", "printf 'run\n' >> "+shellQuote(marker)+"; printf '%s' $$ > "+shellQuote(pidfile)+"; exec sleep 20")
	stream := h.submit(c, call)
	h.trackTool(pidfile)
	wait(t, 3*time.Second, func() bool { return markerLines(t, marker) == 1 })
	h.run("", 4, "call", "query", call.CallId)
	h.run("", 0, "call", "cancel", call.CallId)
	if u := h.result(stream); u.GetResult() == nil {
		t.Fatalf("running cancel did not preserve the final result: %v", u)
	}
	h.daemon.signal(t, syscall.SIGTERM)
	must(t, h.daemon.wait(t, 3*time.Second))
	h.offline()
	accepted := h.call("accepted-cli", "printf should-not-run")
	stream = h.submit(c, accepted)
	ctx, cancel := context.WithTimeout(t.Context(), testwait.Timeout)
	defer cancel()
	u, err := stream.Next(ctx)
	must(t, err)
	if u.GetAccepted() == nil {
		t.Fatal(u)
	}
	h.run("", 0, "call", "cancel", accepted.CallId)
	h.run("", 1, "call", "query", accepted.CallId)
}

// A worker can Query and Cancel a call it is watching on the same
// connection; the Cancel reply follows the recorded intent (it says the
// intent is recorded, or already carries the interrupted result), and the
// watched stream still carries the real terminal update.
func TestClientCancelWatchedCall(t *testing.T) {
	h := newHarness(t)
	c := h.client()
	marker := filepath.Join(h.dir, "marker")
	pidfile := filepath.Join(h.dir, "tool.pid")
	call := h.call("watch-cancel", "printf 'run\n' >> "+shellQuote(marker)+"; printf '%s' $$ > "+shellQuote(pidfile)+"; exec sleep 20")
	stream := h.submit(c, call)
	h.trackTool(pidfile)
	wait(t, 3*time.Second, func() bool { return markerLines(t, marker) == 1 })
	ctx, cancel := context.WithTimeout(t.Context(), testwait.Timeout)
	defer cancel()
	u, err := c.Query(ctx, call.CallId)
	must(t, err)
	if u.GetDispatched() == nil {
		t.Fatalf("Query of a watched running call: %v", u)
	}
	u, err = c.Cancel(ctx, call.CallId)
	must(t, err)
	// The reply is the state read after the intent was recorded; the daemon
	// may already have interrupted the command by then.
	if u.GetDispatched() == nil && !u.GetResult().GetBash().GetInterrupted() {
		t.Fatalf("Cancel of a running call answered neither intent recorded nor the interrupted result: %v", u)
	}
	row, err := h.st.GetCall(ctx, call.CallId)
	must(t, err)
	if row.CancelRequestedAt == 0 {
		t.Fatal("Cancel replied before recording intent")
	}
	if update := h.result(stream); update.GetResult() == nil {
		t.Fatalf("watched stream did not carry the real terminal update: %v", update)
	}
}

// At the cap: with 63 of the 64 slots held by watched calls, a Cancel of an
// unknown ID takes the last slot and answers NOT_FOUND; the slot comes back,
// so a later real Cancel still fits and answers Cancelled, and the link
// stays open. The calls stay Accepted because the device is offline within
// its grace period.
func TestCancelErrorDoesNotBlockLaterCancel(t *testing.T) {
	h := newHarness(t, "60s")
	h.daemon.signal(t, syscall.SIGTERM)
	must(t, h.daemon.wait(t, 3*time.Second))
	h.offline()
	c := h.client()
	ctx, cancel := context.WithTimeout(t.Context(), testwait.Timeout)
	defer cancel()
	const slots = 64
	streams := make([]*workerclient.Updates, slots-1)
	for i := range streams {
		streams[i] = h.submit(c, h.call("hold"+strconv.Itoa(i), "printf should-not-run"))
		if u, err := streams[i].Next(ctx); err != nil || u.GetAccepted() == nil {
			t.Fatalf("watch %d: %v %v", i, u, err)
		}
	}
	u, err := c.Cancel(ctx, "no-such-call")
	must(t, err)
	if u.GetRejected().GetCode() != circusv1.CallUpdate_Rejected_CODE_NOT_FOUND {
		t.Fatalf("Cancel of an unknown call: %v", u)
	}
	u, err = c.Cancel(ctx, "hold0")
	must(t, err)
	if u.GetCancelled() == nil {
		t.Fatalf("Cancel after a NOT_FOUND at the cap: %v", u)
	}
	if u = h.result(streams[0]); u.GetCancelled() == nil {
		t.Fatalf("watched stream after Cancel: %v", u)
	}
	select {
	case <-c.Done():
		t.Fatalf("link closed: %v", c.Err())
	default:
	}
}

// Closing a watched stream sends Unwatch, which frees the slot at once on
// both sides: with all 64 operation slots held by watched calls, the next
// Submit is refused locally, and right after one stream is closed it is
// admitted by the server; the unwatched call is not cancelled. The calls stay
// Accepted because the device is offline within its grace period.
func TestUnwatchFreesSlotImmediately(t *testing.T) {
	h := newHarness(t, "60s")
	h.daemon.signal(t, syscall.SIGTERM)
	must(t, h.daemon.wait(t, 3*time.Second))
	h.offline()
	c := h.client()
	ctx, cancel := context.WithTimeout(t.Context(), testwait.Timeout)
	defer cancel()
	const slots = 64
	streams := make([]*workerclient.Updates, slots)
	for i := range streams {
		streams[i] = h.submit(c, h.call("watch-"+strconv.Itoa(i), "printf should-not-run"))
		if u, err := streams[i].Next(ctx); err != nil || u.GetAccepted() == nil {
			t.Fatalf("watch %d: %v %v", i, u, err)
		}
	}
	over := h.call("over", "printf should-not-run")
	if _, err := c.Submit(t.Context(), "desk", over); err == nil || errors.Is(err, workerclient.ErrSubmitSent) {
		t.Fatalf("Submit over the cap was not refused locally: %v", err)
	}
	if _, err := h.st.GetCall(t.Context(), over.CallId); !errors.Is(err, store.ErrNotFound) {
		t.Fatalf("locally refused call reached the server: %v", err)
	}
	must(t, streams[0].Close())
	if u, err := h.submit(c, over).Next(ctx); err != nil || u.GetAccepted() == nil {
		t.Fatalf("Submit after Unwatch: %v %v", u, err)
	}
	select {
	case <-c.Done():
		t.Fatalf("Unwatch then Submit at the cap closed the link: %v", c.Err())
	default:
	}
	row, err := h.st.GetCall(t.Context(), "watch-0")
	must(t, err)
	if row.State != store.CallAccepted || row.CancelRequestedAt != 0 {
		t.Fatalf("Unwatch ended or cancelled the call: %+v", row)
	}
}

// Cancel's single reply for a finished, an accepted (device offline) and an
// unknown call.
func TestCancelReplies(t *testing.T) {
	h := newHarness(t)
	c := h.client()
	finished := h.call("finished", "printf done")
	if output(h.result(h.submit(c, finished))) != "done" {
		t.Fatal("finished call did not complete")
	}
	ctx, cancel := context.WithTimeout(t.Context(), testwait.Timeout)
	defer cancel()
	u, err := c.Cancel(ctx, finished.CallId)
	must(t, err)
	if output(u) != "done" {
		t.Fatalf("Cancel of a finished call did not answer its outcome: %v", u)
	}
	h.daemon.signal(t, syscall.SIGTERM)
	must(t, h.daemon.wait(t, 3*time.Second))
	h.offline()
	accepted := h.call("accepted", "printf should-not-run")
	stream := h.submit(c, accepted)
	if u, err = stream.Next(ctx); err != nil || u.GetAccepted() == nil {
		t.Fatalf("offline Submit: %v %v", u, err)
	}
	u, err = c.Cancel(ctx, accepted.CallId)
	must(t, err)
	if u.GetCancelled() == nil {
		t.Fatalf("Cancel before dispatch: %v", u)
	}
	if u = h.result(stream); u.GetCancelled() == nil {
		t.Fatalf("watched stream after Cancel: %v", u)
	}
	u, err = c.Cancel(ctx, "never-submitted")
	must(t, err)
	if u.GetRejected().GetCode() != circusv1.CallUpdate_Rejected_CODE_NOT_FOUND {
		t.Fatalf("Cancel of an unknown call: %v", u)
	}
}

func TestCLITransportFailureIsUnknown(t *testing.T) {
	h := newHarness(t)
	marker := filepath.Join(h.dir, "marker")
	pidfile := filepath.Join(h.dir, "tool.pid")
	command := "printf 'run\n' >> " + shellQuote(marker) + "; printf '%s' $$ > " + shellQuote(pidfile) + "; exec sleep 20"
	process := h.start(nil, "", "call", "--device", "desk", "--call-id", "transport-unknown", "--cwd", h.dir, "bash", command)
	h.trackTool(pidfile)
	wait(t, 3*time.Second, func() bool { return markerLines(t, marker) == 1 })
	h.server.signal(t, syscall.SIGKILL)
	_ = h.server.wait(t, 2*time.Second)
	if code := h.waitCode(process, 3*time.Second); code != 3 || !strings.Contains(process.stderr.String(), "transport-unknown") {
		t.Fatalf("transport failure code=%d stderr=%s", code, process.stderr.String())
	}
}

func TestWorkerCloseSlotsAndCancelOrdering(t *testing.T) {
	h := newHarness(t)
	marker := filepath.Join(h.dir, "marker")
	gate := filepath.Join(h.dir, "gate")
	must(t, syscall.Mkfifo(gate, 0600))
	f, err := os.OpenFile(gate, os.O_RDWR, 0600)
	must(t, err)
	defer f.Close()
	c := h.client()
	call := h.call("close-subscription", "printf 'run\n' >> "+shellQuote(marker)+"; read -r release < "+shellQuote(gate)+"; printf close-survived")
	h.submit(c, call)
	wait(t, 3*time.Second, func() bool { return markerLines(t, marker) == 1 })
	_ = c.Close()
	c = h.client()
	queryCtx, queryCancel := context.WithTimeout(t.Context(), testwait.Timeout)
	defer queryCancel()
	outcome, err := c.Query(queryCtx, call.CallId)
	must(t, err)
	if outcome.GetDispatched() == nil {
		t.Fatalf("call did not survive worker link close: %v", outcome)
	}
	_, err = io.WriteString(f, "release\n")
	must(t, err)
	var final *circusv1.CallUpdate
	wait(t, 4*time.Second, func() bool {
		var err error
		final, err = c.Query(queryCtx, call.CallId)
		return err == nil && final.GetResult() != nil
	})
	if output(final) != "close-survived" {
		t.Fatal(final)
	}
	// More terminal calls on one connection than its 64 slots prove terminal
	// updates release server operation slots, not just local client streams.
	for i := range 66 {
		id := "slot-" + strconv.Itoa(i)
		u := h.result(h.submit(c, h.call(id, "printf "+id)))
		if output(u) != id {
			t.Fatal(u)
		}
	}
	_ = c.Close()
	h.daemon.signal(t, syscall.SIGTERM)
	must(t, h.daemon.wait(t, 3*time.Second))
	h.offline()
	raw := h.rawWorker()
	accepted := h.call("cancel-ordered", "printf should-not-run")
	h.sendWorker(raw, &circusv1.WorkerUplink{RequestId: 1, Payload: &circusv1.WorkerUplink_SubmitCall{SubmitCall: &circusv1.SubmitCall{Device: "desk", Call: accepted}}})
	h.sendWorker(raw, &circusv1.WorkerUplink{RequestId: 2, Payload: &circusv1.WorkerUplink_CancelCall{CancelCall: &circusv1.CancelCall{CallId: accepted.CallId}}})
	cancelCtx, cancelDone := context.WithTimeout(t.Context(), testwait.Timeout)
	defer cancelDone()
	// Both the Cancel reply (request 2) and the watched Submit's terminal
	// update (request 1) are Cancelled; a Cancel that overtook its Submit
	// would answer NOT_FOUND.
	for done := map[uint64]bool{}; !done[1] || !done[2]; {
		msg, err := raw.Receive(cancelCtx)
		must(t, err)
		d := msg.(*circusv1.WorkerDownlink)
		u := d.GetCallUpdate()
		switch {
		case u.GetRejected() != nil:
			t.Fatalf("Cancel overtook Submit: request %d %v", d.GetRequestId(), u)
		case u.GetCancelled() != nil:
			done[d.GetRequestId()] = true
		case d.GetRequestId() != 1:
			t.Fatalf("Cancel reply is not Cancelled: request %d %v", d.GetRequestId(), u)
		}
	}
}

// freezingProxy forwards one TCP connection to addr until freeze, after which
// it stops moving bytes without closing either socket: the server sees a
// half-open connection that only its heartbeat timeout can end.
type freezingProxy struct {
	addr   string
	frozen chan struct{}
	ln     net.Listener
}

func newFreezingProxy(t *testing.T, addr string) *freezingProxy {
	t.Helper()
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	must(t, err)
	p := &freezingProxy{addr: addr, frozen: make(chan struct{}), ln: ln}
	done := make(chan struct{})
	var wg sync.WaitGroup
	wg.Add(1)
	go func() {
		defer wg.Done()
		in, err := ln.Accept()
		if err != nil {
			return
		}
		defer in.Close()
		out, err := net.Dial("tcp", addr)
		if err != nil {
			return
		}
		defer out.Close()
		pipe := func(dst, src net.Conn) {
			defer wg.Done()
			buf := make([]byte, 32<<10)
			for {
				n, err := src.Read(buf)
				select {
				case <-p.frozen:
					<-done // hold both sockets open, move nothing
					return
				default:
				}
				if n > 0 {
					if _, werr := dst.Write(buf[:n]); werr != nil {
						return
					}
				}
				if err != nil {
					return
				}
			}
		}
		wg.Add(2)
		go pipe(out, in)
		go pipe(in, out)
		<-done
	}()
	t.Cleanup(func() { close(done); _ = ln.Close(); wg.Wait() })
	return p
}

// A worker that restarts while its old connection is still half-open, with
// a CLI also connected under the same credential, is admitted at once: the
// per-credential (4) and total (8) caps leave room, so restarts and CLIs no
// longer lock each other out.
func TestWorkerRestartWhileHalfOpen(t *testing.T) {
	h := newHarness(t)
	proxy := newFreezingProxy(t, h.addr)
	old := h.worker
	old.ControlPlaneURL = "http://" + proxy.ln.Addr().String()
	ctx, cancel := context.WithTimeout(t.Context(), testwait.Timeout)
	defer cancel()
	stale, err := workerclient.Dial(ctx, workerclient.Options{Credentials: old})
	must(t, err)
	defer stale.Close()
	close(proxy.frozen) // the old worker process "dies" without a FIN
	marker := filepath.Join(h.dir, "marker")
	pidfile := filepath.Join(h.dir, "tool.pid")
	cli := h.start(nil, "", "call", "--device", "desk", "--call-id", "cli-running", "--cwd", h.dir, "bash", "printf 'run\n' >> "+shellQuote(marker)+"; printf '%s' $$ > "+shellQuote(pidfile)+"; exec sleep 20")
	h.trackTool(pidfile)
	wait(t, 3*time.Second, func() bool { return markerLines(t, marker) == 1 })
	restarted := h.client() // well within the 6 s heartbeat timeout
	if u := h.result(h.submit(restarted, h.call("after-restart", "printf restarted"))); output(u) != "restarted" {
		t.Fatalf("restarted worker: %v", u)
	}
	select {
	case <-stale.Done():
		t.Fatal("the frozen connection ended before the test finished; the half-open window was not exercised")
	default:
	}
	if cli.exited() {
		t.Fatalf("CLI ended early: %s", cli.stderr.String())
	}
}

// trackTool records the exact shell PID produced by our own tool command. The
// exec sleep in the daemon-crash and revocation tests keeps that PID, so no unrecorded sleep process survives.
func (h *harness) trackTool(pidfile string) int {
	h.t.Helper()
	var pid int
	wait(h.t, 3*time.Second, func() bool {
		data, err := os.ReadFile(pidfile)
		if err != nil {
			return false
		}
		pid, err = strconv.Atoi(strings.TrimSpace(string(data)))
		return err == nil && pid > 1
	})
	h.t.Cleanup(func() {
		_ = syscall.Kill(pid, syscall.SIGKILL)
		// A SIGKILLed daemon is already reaped, so its tool is now our adopted child.
		wait(h.t, 2*time.Second, func() bool {
			_, _ = syscall.Wait4(pid, nil, syscall.WNOHANG, nil)
			return syscall.Kill(pid, 0) == syscall.ESRCH
		})
	})
	return pid
}
func TestDaemonCrashLeavesCallUnknown(t *testing.T) {
	h := newHarness(t, "1s")
	c := h.client()
	marker := filepath.Join(h.dir, "marker")
	pidfile := filepath.Join(h.dir, "tool.pid")
	call := h.call("f4", "printf 'run\n' >> "+shellQuote(marker)+"; printf '%s' $$ > "+shellQuote(pidfile)+"; exec sleep 20")
	s := h.submit(c, call)
	h.trackTool(pidfile)
	wait(t, 3*time.Second, func() bool { return markerLines(t, marker) == 1 })
	h.daemon.signal(t, syscall.SIGKILL)
	if h.daemon.wait(t, 2*time.Second) == nil {
		t.Fatal("SIGKILL succeeded")
	}
	h.state(call.CallId, store.CallUnknown)
	ctx, cancel := context.WithTimeout(t.Context(), testwait.Timeout)
	defer cancel()
	for {
		u, err := s.Next(ctx)
		must(t, err)
		if u.GetUnknown() != nil {
			break
		}
		if wire.Terminal(u) {
			t.Fatal(u)
		}
	}
	h.run("", 3, "call", "query", call.CallId)
	waiting := h.start(nil, "", "call", "--device", "desk", "--call-id", call.CallId, "--session", call.SessionId, "--cwd", h.dir, "--wait", "bash", call.GetBash().Command)
	wait(t, 2*time.Second, func() bool { return strings.Contains(waiting.stderr.String(), `"unknown"`) })
	if waiting.exited() {
		t.Fatal("--wait exited at Unknown")
	}
	h.startDaemon()
	u := h.result(s)
	if u.GetLost() == nil {
		t.Fatal(u)
	}
	again := h.result(h.submit(c, call))
	if again.GetLost() == nil {
		t.Fatal(again)
	}
	if code := h.waitCode(waiting, 3*time.Second); code != 1 {
		t.Fatalf("--wait terminal loss exit %d, want 1: %s", code, waiting.stderr.String())
	}
	if markerLines(t, marker) != 1 {
		t.Fatal("call executed twice")
	}
}
func TestServerCrashLosesAcceptedCallThenResubmits(t *testing.T) {
	h := newHarness(t)
	h.daemon.signal(t, syscall.SIGTERM)
	must(t, h.daemon.wait(t, 3*time.Second))
	h.offline()
	c := h.client()
	marker := filepath.Join(h.dir, "marker")
	call := h.call("f6accepted", "printf 'run\n' >> "+shellQuote(marker)+"; printf accepted-recovered")
	s := h.submit(c, call)
	ctx, cancel := context.WithTimeout(t.Context(), testwait.Timeout)
	defer cancel()
	u, err := s.Next(ctx)
	must(t, err)
	if u.GetAccepted() == nil {
		t.Fatal(u)
	}
	if markerLines(t, marker) != 0 {
		t.Fatal("offline accepted call executed")
	}
	h.server.signal(t, syscall.SIGKILL)
	_ = h.server.wait(t, 2*time.Second)
	_ = c.Close()
	h.startServer(false)
	row := h.state(call.CallId, store.CallLost)
	if row.DispatchedBootID != "" {
		t.Fatal(row)
	}
	if h.query(call.CallId).GetLost() == nil {
		t.Fatal("not lost")
	}
	c = h.client()
	s = h.submit(c, call)
	h.state(call.CallId, store.CallAccepted)
	h.startDaemon()
	u = h.result(s)
	if output(u) != "accepted-recovered" || markerLines(t, marker) != 1 {
		t.Fatal(u)
	}
}
func TestServerCrashWithRunningToolRecoversResult(t *testing.T) {
	h := newHarness(t)
	marker := filepath.Join(h.dir, "marker")
	gate := filepath.Join(h.dir, "gate")
	must(t, syscall.Mkfifo(gate, 0600))
	f, err := os.OpenFile(gate, os.O_RDWR, 0600)
	must(t, err)
	defer f.Close()
	c := h.client()
	call := h.call("f6running", "printf 'run\n' >> "+shellQuote(marker)+"; read -r release < "+shellQuote(gate)+"; printf real-recovered-output")
	h.submit(c, call)
	wait(t, 3*time.Second, func() bool { return markerLines(t, marker) == 1 })
	h.state(call.CallId, store.CallRunning)
	h.server.signal(t, syscall.SIGKILL)
	_ = h.server.wait(t, 2*time.Second)
	_ = c.Close()
	_, err = io.WriteString(f, "release\n")
	must(t, err)
	h.startServer(false)
	h.state(call.CallId, store.CallCompleted)
	u := h.query(call.CallId)
	if output(u) != "real-recovered-output" {
		t.Fatal(u)
	}
	// An equal resubmit is a per-call ordered barrier through the same daemon:
	// it follows earlier traffic for this call ID and must deduplicate to the
	// recovered result without another execution before the marker is counted.
	barrier := h.result(h.submit(h.client(), call))
	if output(barrier) != "real-recovered-output" || markerLines(t, marker) != 1 {
		t.Fatalf("barrier=%v marker lines=%d", barrier, markerLines(t, marker))
	}
}
func TestServerCrashAfterDispatchCommitLosesCall(t *testing.T) {
	h := newHarness(t)
	h.server.signal(t, syscall.SIGTERM)
	must(t, h.server.wait(t, 5*time.Second))
	h.startServer(true)
	// A harmless CallQuery proves the same daemon reconnected without triggering
	// the DispatchCall-only fault point.
	wait(t, 4*time.Second, func() bool {
		ids, err := h.st.ListIdentities(t.Context(), store.KindDevice, h.user())
		return err == nil && len(ids) == 1 && ids[0].LastConnectedAt > ids[0].LastDisconnectedAt
	})
	c := h.client()
	marker := filepath.Join(h.dir, "marker")
	call := h.call("f7", "printf 'run\n' >> "+shellQuote(marker))
	h.submit(c, call)
	if h.server.wait(t, 4*time.Second) == nil {
		t.Fatal("fault did not kill server")
	}
	row, err := h.st.GetCall(t.Context(), call.CallId)
	must(t, err)
	if row.State != store.CallDispatched || row.DispatchedBootID == "" {
		t.Fatal(row)
	}
	_ = c.Close()
	h.startServer(false)
	h.state(call.CallId, store.CallLost)
	if h.query(call.CallId).GetLost() == nil {
		t.Fatal("not lost")
	}
	if h.result(h.submit(h.client(), call)).GetLost() == nil {
		t.Fatal("dispatched ID retried")
	}
	if markerLines(t, marker) != 0 {
		t.Fatal("tool executed past fault point")
	}
}
func TestRevocationEndsDaemon(t *testing.T) {
	h := newHarness(t, "30s")
	c := h.client()
	marker := filepath.Join(h.dir, "marker")
	pidfile := filepath.Join(h.dir, "tool.pid")
	active := h.call("active-at-revoke", "printf 'run\n' >> "+shellQuote(marker)+"; printf '%s' $$ > "+shellQuote(pidfile)+"; exec sleep 20")
	h.submit(c, active)
	h.trackTool(pidfile)
	wait(t, 3*time.Second, func() bool { return markerLines(t, marker) == 1 })
	credPath := filepath.Join(h.dir, "config/circus/daemon.json")
	f, err := credfile.Load(credPath)
	must(t, err)
	h.run("", 0, "server", "device", "revoke", "desk", "--user", enrollmentEmail, "--config", filepath.Join(filepath.Dir(h.db), "server.yaml"))
	// Access logging happens only after ServeHTTP released the live link.
	wait(t, 6*time.Second, func() bool {
		for line := range strings.Lines(h.server.stderr.String()) {
			var rec struct {
				Msg, Path string
				Status    int
			}
			if json.Unmarshal([]byte(line), &rec) == nil && rec.Msg == "http request" && rec.Path == "/v1/link/daemon" && rec.Status == 101 {
				return true
			}
		}
		return false
	})
	if h.daemon.wait(t, 7*time.Second) == nil {
		t.Fatal("revoked daemon exited zero")
	}
	// Its real reconnect received 403; a completed process cannot reconnect again.
	if !strings.Contains(h.daemon.stderr.String(), "revoked") && !strings.Contains(h.daemon.stderr.String(), "403") {
		t.Fatal(h.daemon.stderr.String())
	}
	// It stopped on the terminal link error, said apart from the cleanup.
	if !strings.Contains(h.daemon.stderr.String(), `daemon link: HTTP 403 credential revoked (device "`+f.PrincipalID+`" was deleted or replaced)`) {
		t.Fatalf("no terminal link error:\n%s", h.daemon.stderr.String())
	}
	// The foreground daemon removed its credential file, which held the
	// revoked credential, so a new link joins without --force.
	if _, err := os.Stat(credPath); !errors.Is(err, os.ErrNotExist) ||
		!strings.Contains(h.daemon.stderr.String(), "so the credential file was removed; join again with a new link") {
		t.Fatalf("credential file %v\n%s", err, h.daemon.stderr.String())
	}
	req, err := http.NewRequest("GET", h.base+"/v1/link/daemon", nil)
	must(t, err)
	req.Header.Set("Authorization", "Bearer "+f.Token)
	client := &http.Client{Timeout: 5 * time.Second}
	defer client.CloseIdleConnections()
	res, err := client.Do(req)
	must(t, err)
	_ = res.Body.Close()
	if res.StatusCode != 403 {
		t.Fatal(res.Status)
	}
	select {
	case <-c.Done():
		t.Fatal("worker closed before revocation")
	default:
	}
	// The subscription started before either revocation is still live here.
	h.run("", 0, "server", "worker", "revoke", "desk", "--user", enrollmentEmail, "--config", filepath.Join(filepath.Dir(h.db), "server.yaml"))
	// An active client notices revocation through its joined reader.
	ctx, cancel := context.WithTimeout(t.Context(), testwait.Timeout)
	defer cancel()
	select {
	case <-c.Done():
		if c.Err() == nil {
			t.Fatal("worker closed without error")
		}
	case <-ctx.Done():
		t.Fatal("worker revocation did not close idle link")
	}
	_, err = workerclient.Dial(ctx, workerclient.Options{Credentials: h.worker})
	if err == nil || !strings.Contains(err.Error(), "403") {
		t.Fatal(err)
	}
}
func TestGracefulShutdown(t *testing.T) {
	h := newHarness(t)
	c := h.client()
	h.server.signal(t, syscall.SIGTERM)
	must(t, h.server.wait(t, 5*time.Second))
	ids, err := h.st.ListIdentities(t.Context(), store.KindDevice, h.user())
	must(t, err)
	if len(ids) != 1 || ids[0].LastConnectedAt == 0 || ids[0].LastDisconnectedAt < ids[0].LastConnectedAt {
		t.Fatalf("graceful disconnect was not recorded before router close: %+v", ids)
	}
	graceTimers, err := h.st.ListTimers(t.Context(), store.TimerFilter{Kind: "device_grace", SubjectID: ids[0].ID, Limit: 1})
	must(t, err)
	if len(graceTimers) != 1 {
		t.Fatalf("device_grace timer missing after shutdown: %+v", graceTimers)
	}
	if h.daemon.exited() {
		t.Fatal("daemon exited during server restart")
	}
	select {
	case <-c.Done():
	case <-time.After(testwait.Timeout):
		t.Fatal("worker survived server shutdown")
	}
	_ = c.Close()
	h.startServer(false)
	h.readyDaemon()
}
