// Package link runs the daemon's single outbound control-plane connection.
//
// State: dial -> raw Hello/Welcome -> connected -> backoff -> dial. HTTP 401/403
// marked as Circus rejections, any Reject, and an incompatible Welcome
// (principal, version or message limit) terminate Run. Ordinary failures use equal jitter in
// [base/2, base]; base doubles from 500ms to 30s, and a connection lasting 60s
// resets it. GoAway supplies the next delay, but never less than base/2, so a
// zero or tiny delay cannot cause a tight reconnect loop. BootID never changes
// on reconnect.
//
// A DispatchCall carries its original control-plane commit time. Each Welcome
// anchors that timestamp to this connection's monotonic clock. The dispatcher
// deduplicates known IDs first, then refuses an unseen call older than
// MaxDispatchAge (12 hours by default) without recording it. This bound makes
// same-boot retransmission safe without assuming a minimum link throughput.
//
// Cancellation (daemon shutdown): Dispatcher.Submit starts rejecting call IDs it has never
// seen (SHUTTING_DOWN) while resends of known IDs still report their status;
// the Dispatcher and jobs shut down within ShutdownTimeout-FlushReserve; then
// wire.Shutdown writes what was handed to it, including the final interrupted
// results, within the remaining budget, so results already produced still reach the
// control plane over a graceful close. Run returns within
// ShutdownTimeout plus at most readerJoinTimeout.
//
// Uplink memory. The client keeps no uplink buffer. wire.Send only marshals
// and enqueues: it never waits for I/O or budget. So every producer calls it
// directly, and the uplink is bounded by the producers' own queues plus wire's:
//
//   - Dispatcher callback goroutine (OnResult): queue <= CallbackByteLimit
//     (default 128 MiB) encoded / 4096 results, plus one result in delivery
//     (encoded + decoded, conservatively <= 3M + 6 MiB + 4 KiB);
//   - jobs callback goroutine (OnEvent): queue <= 8 MiB / 4096 events, plus one
//     <= 64 KiB event in delivery;
//   - reader: one reply at a time, a CallAck/CallStatus clone (<= 3M + 6 MiB +
//     4 KiB) or a JobSnapshot (<= 8 MiB encoded, 4096 entries);
//   - device queries: four across connections, each with at most 20 MiB
//     of preview data and one outstanding 192 KiB chunk, or a listing
//     of up to 20000 raw entries before capping the result;
//   - RawFile workers: at most eight per connection, each with one result
//     containing up to 256 KiB of file content or a small failure;
//   - native memory scans: at most two across connections, each retaining
//     at most 200 entry names plus one read batch, and up to 2 MiB of file data;
//   - wire: its send queue (MaxQueuedBytes, default 2M) within its documented
//     per-endpoint bound (about 736 MiB at defaults, receive side included).
//
// M is the negotiated message limit (default 64 MiB). Excluding wire, that is
// 136 MiB + 2 x (3M + 6 MiB + 4 KiB), plus up to 2 MiB of RawFile result
// content and its envelopes per connection with active workers and the device
// queries and native memory scans described above. These are
// live-ownership bounds, not RSS; retained results and jobs (TTL-bounded, no
// count cap), kernel/TLS buffers, runtime and GC garbage are excluded.
//
// Neither callback blocks Dispatcher or jobs state: their queues absorb a slow
// Send. A callback queue overflow or a refused Send (wire queue full, busy)
// closes the connection, and the control plane resyncs by query and job
// snapshot. Reader replies follow the same rule: a CallStatus,
// CallAck or JobSnapshot that wire's send queue cannot take (default 256
// messages or 2M bytes) closes the connection too, so the control plane must
// bound how many CallQuery/ListJobs requests it has outstanding during resync,
// or a large resync batch disconnects on every reconnect. Disconnected
// notifications are dropped; there is no outbox.
package link

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"math"
	"math/rand/v2"
	"net/http"
	"os"
	"runtime"
	"slices"
	"sync"
	"sync/atomic"
	"time"

	circusv1 "github.com/EricWvi/circus/gen/go/circus/v1"
	"github.com/EricWvi/circus/internal/clock"
	"github.com/EricWvi/circus/internal/credfile"
	"github.com/EricWvi/circus/internal/daemon"
	"github.com/EricWvi/circus/internal/daemon/bashtool"
	"github.com/EricWvi/circus/internal/daemon/codextunnel"
	"github.com/EricWvi/circus/internal/daemon/dirlist"
	"github.com/EricWvi/circus/internal/daemon/fstools"
	"github.com/EricWvi/circus/internal/daemon/jobs"
	"github.com/EricWvi/circus/internal/daemon/ripgrep"
	"github.com/EricWvi/circus/internal/daemon/terminal"
	"github.com/EricWvi/circus/internal/daemon/workspace/library"
	"github.com/EricWvi/circus/internal/identifier"
	"github.com/EricWvi/circus/internal/loopback"
	"github.com/EricWvi/circus/internal/machineid"
	"github.com/EricWvi/circus/internal/wire"
	"github.com/coder/websocket"
	"github.com/google/uuid"
)

// DialFunc permits transport fault injection; production uses wire.DialWebSocket.
type DialFunc func(context.Context, string, *websocket.DialOptions) (wire.Conn, *http.Response, error)

// Options configures the client and its owned execution components.
type Options struct {
	Terminals bool
	// StateDir is the daemon state directory. CodexRegistry is the
	// HTTP(S) npm base used only for Codex artifact downloads.
	StateDir, CodexRegistry string
	Credentials             credfile.File
	ClientVersion           string
	Clock                   clock.Clock
	Logger                  *slog.Logger
	// Tools constructs tools using this boot's job manager; nil uses DefaultTools.
	Tools                             func(*jobs.Manager) []daemon.Tool
	Dispatcher                        daemon.Options
	Wire                              wire.Options
	Dial                              DialFunc
	HandshakeTimeout, ShutdownTimeout time.Duration
	// ShutdownTimeout (default 16s) bounds graceful shutdown. FlushReserve
	// (default min(3s, ShutdownTimeout/3)) is its final slice, kept for the
	// last wire.Shutdown; Dispatcher and jobs cleanup get the rest.
	FlushReserve time.Duration
	// MachineIDSource supplies the platform hash once at startup. Nil uses the OS.
	MachineIDSource func(context.Context) (string, error)
	// Jitter returns a value in [0,1]; nil uses rand.Float64.
	Jitter func() float64
	// DirectoryFS supplies the filesystem for directory queries. Nil uses the host.
	DirectoryFS dirlist.FileSystem
	// GitExecutable is the command used by git remote queries. Empty uses git on PATH.
	GitExecutable string
	// Service: this process runs as the installed user service, which the
	// service manager restarts after `circus update`. Only then does the
	// daemon advertise wire.FeatureMachineUpdate and run UpdateMachine.
	Service bool
	// UpdateExecutable is the circus run as `update` for UpdateMachine;
	// empty means this process's executable, with symlinks resolved.
	UpdateExecutable string
	// UpdateTimeout bounds that command; zero means DefaultUpdateTimeout.
	UpdateTimeout time.Duration

	sessionFileHandler      func(context.Context, *circusv1.SessionFileQuery, bool, func() bool) *circusv1.DeviceQueryResult
	rawFileHandler          func(context.Context, *circusv1.RawFileRequest) *circusv1.RawFileResult
	scanNativeMemoryHandler func(context.Context, *circusv1.ScanNativeMemoryRequest) *circusv1.ScanNativeMemoryResult
}

// Stats reports connection lifecycle diagnostics; it retains no payloads.
type Stats struct {
	Connected, ShuttingDown bool
	// Flushing is set once Dispatcher and jobs cleanup has ended and the final
	// wire.Shutdown is writing what remains.
	Flushing    bool
	Connections uint64
	// Overflows counts uplinks refused for capacity: a Dispatcher or jobs
	// callback queue overflow, or wire.Send reporting queue full, busy or too
	// large. Each closes the connection.
	Overflows uint64
	// Dropped counts uplinks discarded without a connection or refused by wire.
	Dropped uint64
	// Results counts result notifications, including dropped ones.
	Results    uint64
	RetryDelay time.Duration
	// Updating: `circus update` runs for an UpdateMachine.
	Updating bool
	Wire     wire.Stats
}

type connection struct {
	link    *wire.Link
	library *library.Link
	codex   *codextunnel.Link
	// maxUplink is the largest envelope an idle link accepts; larger results
	// become placeholders instead of failing the connection on every resync.
	maxUplink       int
	ctx             context.Context // ends the reader's Receive
	cancel          context.CancelFunc
	abort           chan struct{} // closed once, by fail
	failOnce        sync.Once
	failErr         error // written before abort closes
	readerDone      chan struct{}
	started         time.Time
	welcomeMono     time.Time
	welcomeServerMs int64
	rawFileSlots    chan struct{}
	gitReads        map[string]context.CancelFunc // guarded by Client.mu
}

// fail asks serve to close the connection. It never blocks, so it may run
// under Dispatcher or jobs locks.
func (a *connection) fail(err error) {
	a.failOnce.Do(func() { a.failErr = err; close(a.abort) })
}

func (a *connection) sendCodex(m *circusv1.DaemonUplink) (wire.CodexWrite, error) {
	receipt, err := a.link.SendCodex(m)
	if err != nil && !errors.Is(err, wire.ErrClosing) && !errors.Is(err, wire.ErrBusy) {
		a.fail(fmt.Errorf("daemon link: Codex tunnel uplink refused: %w", err))
	}
	return receipt, err
}

// readerJoinTimeout bounds waiting for a reader after its Receive is cancelled.
// Every reader branch is non-blocking, so this only covers scheduling latency.
const readerJoinTimeout = time.Second

const maxRawFileRequests = 8

var errCallbackOverflow = errors.New("daemon link: notification queue overflow")

// Client owns a Dispatcher, job manager and at most one active link.
// Run must be called exactly once. Construct one Client per process start.
type Client struct {
	opts       Options
	bootID     string
	dispatcher *daemon.Dispatcher
	jobs       *jobs.Manager
	terminals  *terminal.Manager
	codex      *codextunnel.Manager
	http       *http.Client
	endpoint   string
	machineID  string
	hostname   string
	// osUser and hostBootID are reported in every Hello (machineid).
	osUser, hostBootID string
	mu                 sync.Mutex // guards stats, searches and gitQueries; never held while calling other components
	stats              Stats
	running            atomic.Bool
	stopping           atomic.Bool
	live               atomic.Pointer[connection]
	// The last accepted Welcome also applies while calls survive a disconnect.
	maxUplink         atomic.Int64
	fileReaders       library.FileReaders
	querySlots        chan struct{}
	outsideSlots      chan struct{}
	nativeMemorySlots chan struct{}
	queryCtx          context.Context
	stopQueries       context.CancelFunc
	directories       *dirlist.Lister
	searches          map[string]*activeSearch
	searchEngine      ripgrep.Engine
	gitQueries        map[chan struct{}]struct{}
	// features are the Hello capabilities, fixed at construction.
	features []string
	// updating is set while `circus update` runs for UpdateMachine; at
	// most one runs at a time.
	updating atomic.Bool
}

// New validates credentials/TLS policy and creates a fresh UUIDv7 boot.
func New(o Options) (*Client, error) {
	if o.Credentials.Role != credfile.RoleDaemon || o.Credentials.Listen == "" && (o.Credentials.Token == "" || o.Credentials.PrincipalID == "") {
		return nil, &terminalError{message: "daemon link: daemon credentials required"}
	}
	var endpoint string
	var httpClient *http.Client
	if o.Credentials.Listen == "" {
		var err error
		endpoint, httpClient, err = loopback.Link(o.Credentials.ControlPlaneURL, o.Credentials.CAFile, "/v1/link/daemon")
		if err != nil {
			return nil, fmt.Errorf("daemon link: %w", err)
		}
	}
	id, err := uuid.NewV7()
	if err != nil {
		return nil, fmt.Errorf("daemon boot ID: %w", err)
	}
	if o.Clock == nil {
		o.Clock = clock.Real{}
	}
	if o.Logger == nil {
		o.Logger = slog.Default()
	}
	if o.Jitter == nil {
		o.Jitter = rand.Float64
	}
	if o.HandshakeTimeout <= 0 {
		o.HandshakeTimeout = 10 * time.Second
	}
	if o.Dispatcher.MaxDispatchAge <= 0 {
		o.Dispatcher.MaxDispatchAge = daemon.DefaultMaxDispatchAge
	}
	if o.Dispatcher.TombstoneTTL <= 0 {
		o.Dispatcher.TombstoneTTL = daemon.DefaultTombstoneTTL
	}
	// This constructor is the assembly point that knows the link handshake
	// budget and both dispatcher durations. Keep two accepted copies closer
	// together than the tombstone lifetime, including Welcome transit time.
	if o.Dispatcher.MaxDispatchAge >= o.Dispatcher.TombstoneTTL-o.HandshakeTimeout {
		return nil, fmt.Errorf("daemon link: max dispatch age %s plus handshake timeout %s must be less than tombstone TTL %s", o.Dispatcher.MaxDispatchAge, o.HandshakeTimeout, o.Dispatcher.TombstoneTTL)
	}
	if o.ShutdownTimeout <= 0 {
		o.ShutdownTimeout = 16 * time.Second
	}
	if o.FlushReserve == 0 {
		o.FlushReserve = min(3*time.Second, o.ShutdownTimeout/3)
	}
	if o.FlushReserve <= 0 || o.FlushReserve >= o.ShutdownTimeout {
		return nil, errors.New("daemon link: flush reserve must be between zero and shutdown timeout")
	}
	// Budget split at the defaults (16s = 13s cleanup + 3s flush reserve).
	// Cleanup cancels calls at t=0; a call ignoring cancellation is abandoned
	// at daemon.AbandonGrace (5s); only then do tool Shutdown hooks run, each
	// bounded by Dispatcher.ToolShutdownTimeout. Defaulting that bound to
	// cleanup-AbandonGrace (8s) lets a hook finish before the reserve starts.
	// Bash's hook needs at most about 7s: a 2s SIGTERM grace, then at most 5s
	// waiting for a killed process group to empty (bashtool groupExitWait).
	// Visible background jobs stop concurrently from t=0 (jobs.Shutdown).
	cleanup := o.ShutdownTimeout - o.FlushReserve
	if o.Dispatcher.ToolShutdownTimeout <= 0 {
		o.Dispatcher.ToolShutdownTimeout = max(cleanup-daemon.AbandonGrace, cleanup/2)
	}
	if o.MachineIDSource == nil {
		// The shared machine-role hash, so the daemon's Hello matches the
		// machine_id `circus join` enrolled with.
		o.MachineIDSource = func(context.Context) (string, error) { return machineid.Get() }
	}
	probe, cancelProbe := context.WithTimeout(context.Background(), o.HandshakeTimeout)
	machine, err := o.MachineIDSource(probe)
	cancelProbe()
	if err != nil || machine == "" {
		return nil, fmt.Errorf("daemon link: machine ID unavailable at startup: %w", errors.Join(errors.New("cannot identify this machine"), err))
	}
	hostname, err := os.Hostname()
	if err != nil {
		return nil, fmt.Errorf("daemon link: hostname: %w", err)
	}
	if o.Dial == nil {
		o.Dial = func(ctx context.Context, url string, options *websocket.DialOptions) (wire.Conn, *http.Response, error) {
			return wire.DialWebSocket(ctx, url, options)
		}
	}
	if o.sessionFileHandler == nil {
		o.sessionFileHandler = fstools.SessionFiles
	}
	if o.rawFileHandler == nil {
		o.rawFileHandler = fstools.RawFile
	}
	if o.scanNativeMemoryHandler == nil {
		o.scanNativeMemoryHandler = fstools.ScanNativeMemory
	}
	c := &Client{opts: o, bootID: id.String(), endpoint: endpoint, http: httpClient, machineID: machine, hostname: hostname,
		osUser: machineid.OSUser(), hostBootID: machineid.HostBootID(),
		fileReaders: library.FileReaders{StateDir: o.StateDir},
		querySlots:  make(chan struct{}, maxDeviceQueries), outsideSlots: make(chan struct{}, maxDeviceQueries-1),
		nativeMemorySlots: make(chan struct{}, maxNativeMemoryScans), directories: dirlist.New(o.DirectoryFS, o.Logger),
		searches: make(map[string]*activeSearch), searchEngine: ripgrep.Engine{StateDir: o.StateDir},
		gitQueries: make(map[chan struct{}]struct{})}
	if o.Terminals {
		c.terminals = terminal.New(o.Clock, c.bootID)
	}
	if o.StateDir != "" {
		c.codex, err = codextunnel.New(o.StateDir, o.CodexRegistry, o.Clock, o.Logger)
		if err != nil {
			return nil, fmt.Errorf("daemon link: %w", err)
		}
	}
	c.jobs = jobs.NewManager(jobs.Options{Clock: o.Clock, OnEvent: func(e *circusv1.JobEvent) {
		c.send(c.live.Load(), &circusv1.DaemonUplink{Payload: &circusv1.DaemonUplink_JobEvent{JobEvent: e}})
	}, OnOverflow: c.overflow})
	d := o.Dispatcher
	d.Clock = o.Clock
	if o.Tools != nil {
		d.Tools = o.Tools(c.jobs)
	} else if d.Tools == nil {
		d.Tools = daemon.DefaultToolsWithRead(c.jobs, bashtool.Options{}, &fstools.Read{
			MaxMessageBytes: func() int { return int(c.maxUplink.Load()) },
		})
	}
	c.features = helloFeatures(d.Tools)
	if o.Wire.MaxQueuedBytes > 0 && o.Wire.MaxQueuedBytes < wire.MinSessionGitBytes {
		c.features = slices.DeleteFunc(c.features, func(feature string) bool { return feature == wire.FeatureSessionGit })
	}
	if o.Service {
		c.features = append(c.features, wire.FeatureMachineUpdate)
	}
	d.OnResult = func(r *circusv1.DeviceResult) {
		c.send(c.live.Load(), &circusv1.DaemonUplink{Payload: &circusv1.DaemonUplink_Result{Result: r}})
	}
	d.OnOverflow = c.overflow
	c.dispatcher, err = daemon.NewDispatcher(d)
	if err != nil {
		_ = c.jobs.Shutdown(context.Background())
		return nil, err
	}
	c.queryCtx, c.stopQueries = context.WithCancel(context.Background())
	return c, nil
}

// helloFeatures lists the device queries this client always answers and
// the device calls whose tools are registered.
func helloFeatures(tools []daemon.Tool) []string {
	features := []string{wire.FeatureListDirectory, wire.FeatureGitRemote, wire.FeatureListSessionFiles, wire.FeaturePreviewSessionFile,
		wire.FeatureSearchSessionFiles, wire.FeatureSearchSessionFileContents, wire.FeatureSessionGit}
	for _, tool := range tools {
		if tool == nil {
			continue
		}
		switch tool.Name() {
		case "prepare_workspace":
			features = append(features, wire.FeaturePrepareWorkspace)
		case "remove_workspace":
			features = append(features, wire.FeatureRemoveWorkspace)
		}
	}
	return features
}

// BootID is the in-memory process epoch used to fence every DispatchCall.
func (c *Client) BootID() string { return c.bootID }

// Stats returns a snapshot of the lifecycle counters.
func (c *Client) Stats() Stats {
	c.mu.Lock()
	s := c.stats
	c.mu.Unlock()
	s.ShuttingDown = c.stopping.Load()
	s.Updating = c.updating.Load()
	if a := c.live.Load(); a != nil {
		s.Connected = true
		s.Wire = a.link.Stats()
	}
	return s
}

// overflow runs under Dispatcher or jobs locks; it only signals serve.
func (c *Client) overflow() {
	c.mu.Lock()
	c.stats.Overflows++
	c.mu.Unlock()
	if a := c.live.Load(); a != nil {
		a.fail(errCallbackOverflow)
	}
}

// send hands one uplink to wire on connection a (nil drops it). wire.Send only
// marshals and enqueues, so callers never wait on the network. Any refusal
// except a link already shutting down closes the connection for resync.
func (c *Client) send(a *connection, m *circusv1.DaemonUplink) {
	if m.GetResult() != nil {
		c.mu.Lock()
		c.stats.Results++
		c.mu.Unlock()
	}
	err := errors.New("daemon link: not connected")
	if a != nil {
		m = fitUplink(m, a.maxUplink)
		err = a.link.Send(context.Background(), m)
	}
	if err == nil {
		return
	}
	c.mu.Lock()
	c.stats.Dropped++
	if errors.Is(err, wire.ErrQueueFull) || errors.Is(err, wire.ErrBusy) || errors.Is(err, wire.ErrTooLarge) {
		c.stats.Overflows++
	}
	c.mu.Unlock()
	if a != nil && !errors.Is(err, wire.ErrClosing) {
		a.fail(fmt.Errorf("daemon link: uplink refused: %w", err))
	}
}

// detach makes a no longer receive callback notifications.
func (c *Client) detach(a *connection) { c.live.CompareAndSwap(a, nil) }

type terminalError struct {
	message string
	// revokedPrincipal is the identity id of the control plane's proof that
	// it revoked the credential (403 with Circus-Auth: revoked).
	revokedPrincipal string
}

func (e *terminalError) Error() string { return e.message }

// RevokedPrincipal returns the identity id when err is the control plane's
// answer that it knows the credential and has revoked it (the identity was
// deleted or replaced): 403 with Circus-Auth: revoked. Any other refusal,
// an unknown credential's 401 included (the control plane may be running
// on another database), and any network, proxy or transient failure
// returns false.
func RevokedPrincipal(err error) (string, bool) {
	var terminal *terminalError
	if errors.As(err, &terminal) && terminal.revokedPrincipal != "" {
		return terminal.revokedPrincipal, true
	}
	return "", false
}

// IsTerminal reports whether retrying the link requires a configuration or
// protocol change. Run returns these errors without reconnecting.
func IsTerminal(err error) bool {
	var terminal *terminalError
	return errors.As(err, &terminal)
}

func rejectError(r *circusv1.Reject) error {
	if r.Code == circusv1.Reject_CODE_VERSION_UNSUPPORTED {
		return &terminalError{message: fmt.Sprintf("daemon link: protocol version unsupported; server supports %d..%d", r.MinVersion, r.MaxVersion)}
	}
	return &terminalError{message: fmt.Sprintf("daemon link: handshake rejected (%s); check daemon credentials", r.Code)}
}

// Run maintains the link until ctx cancellation or a terminal rejection.
// Cancellation completes graceful shutdown and returns its error, if any.
func (c *Client) Run(ctx context.Context) (err error) {
	if c.opts.Credentials.Listen != "" {
		return errors.New("daemon link: listen credentials require RunListener")
	}
	if !c.running.CompareAndSwap(false, true) {
		return errors.New("daemon link: Run already called")
	}
	defer c.http.CloseIdleConnections()
	if c.codex != nil {
		c.codex.Collect()
	}
	defer func() {
		if !c.stopping.Load() {
			err = errors.Join(err, c.stop(nil, codexRevoked(err)))
		}
	}()
	base := 500 * time.Millisecond
	for ctx.Err() == nil {
		a, connectErr := c.connect(ctx)
		delay := time.Duration(0)
		if connectErr == nil {
			start := a.started
			delay, connectErr = c.serve(ctx, a)
			if c.stopping.Load() {
				return connectErr
			}
			if c.opts.Clock.Now().Sub(start) >= 60*time.Second {
				base = 500 * time.Millisecond
			}
		}
		if IsTerminal(connectErr) {
			return connectErr
		}
		if ctx.Err() != nil {
			break
		}
		jitter := min(1.0, max(0.0, c.opts.Jitter()))
		// A GoAway cannot bypass the current retry floor, even with a zero delay.
		if delay > 0 {
			delay = max(delay, base/2)
		} else {
			delay = time.Duration(float64(base) * (0.5 + 0.5*jitter))
		}
		base = min(30*time.Second, base*2)
		retry := c.opts.Clock.After(delay)
		c.opts.Logger.Warn("daemon link disconnected", "error", connectErr, "retry_after", delay)
		c.mu.Lock()
		c.stats.RetryDelay = delay
		c.mu.Unlock()
		select {
		case <-ctx.Done():
		case <-retry:
		}
	}
	return c.stop(nil)
}

func (c *Client) connect(ctx context.Context) (*connection, error) {
	handshake, cancel := clock.WithTimeout(ctx, c.opts.Clock, c.opts.HandshakeTimeout)
	defer cancel()
	raw, response, err := c.opts.Dial(handshake, c.endpoint, &websocket.DialOptions{HTTPClient: c.http, HTTPHeader: http.Header{"Authorization": []string{"Bearer " + c.opts.Credentials.Token}}})
	if err != nil {
		if response != nil && (response.StatusCode == http.StatusUnauthorized || response.StatusCode == http.StatusForbidden) {
			switch response.Header.Get(wire.LinkAuthHeader) {
			case wire.LinkAuthRevoked:
				principal := response.Header.Get(wire.LinkPrincipalHeader)
				// What became of the credential file (and the service) is
				// said separately, so this says nothing about what to do.
				// Only a 403 proves the revocation (docs/wire/transport.md).
				if response.StatusCode != http.StatusForbidden {
					return nil, &terminalError{message: fmt.Sprintf("daemon link: HTTP %d credential refused", response.StatusCode)}
				}
				return nil, &terminalError{message: fmt.Sprintf("daemon link: HTTP %d credential revoked (device %q was deleted or replaced)",
					response.StatusCode, principal), revokedPrincipal: principal}
			case wire.LinkAuthRejected:
				return nil, &terminalError{message: fmt.Sprintf("daemon link: HTTP %d authentication rejected; the control plane does not know "+
					"this credential (if it runs on the wrong or a restored database, fix that and start the daemon again; "+
					"otherwise join again)", response.StatusCode)}
			}
		}
		return nil, err
	}
	return c.accept(handshake, raw, c.opts.Credentials.PrincipalID)
}

func (c *Client) accept(handshake context.Context, raw wire.Conn, principalID string) (*connection, error) {
	accepted := false
	defer func() {
		if !accepted {
			_ = raw.Close()
		}
	}()
	hello := &circusv1.Hello{ProtocolVersion: wire.ProtocolVersion, BootId: c.bootID, ClientVersion: c.opts.ClientVersion, Os: runtime.GOOS, Arch: runtime.GOARCH, Hostname: c.hostname, MachineId: c.machineID, OsUser: c.osUser, HostBootId: c.hostBootID,
		Features: c.features}
	welcome, options, err := wire.DialHello(handshake, raw, wire.DaemonUplink, hello, principalID, c.opts.Wire)
	var rejected *wire.RejectError
	switch {
	case errors.As(err, &rejected):
		return nil, rejectError(rejected.Reject)
	case errors.Is(err, wire.ErrIncompatible):
		return nil, &terminalError{message: "daemon link: " + err.Error()}
	case err != nil:
		return nil, err
	}
	welcomeMono := c.opts.Clock.Now()
	if welcome.ServerTimeUnixMs <= 0 {
		// The dispatch-age anchor; without it no age bound can be enforced.
		return nil, errors.New("daemon link: Welcome has no server time")
	}
	options.Clock = c.opts.Clock
	options.CodexEndpoint = c.codex != nil
	l, err := wire.New(raw, wire.DaemonSide, options)
	if err != nil {
		return nil, err
	}
	accepted = true
	runCtx, cancelRun := context.WithCancel(context.Background())
	a := &connection{
		link:            l,
		maxUplink:       min(options.MaxMessageBytes, options.MaxQueuedBytes, max(options.MaxFragmentBytes, options.MaxInFlightBytes)),
		ctx:             runCtx,
		cancel:          cancelRun,
		abort:           make(chan struct{}),
		readerDone:      make(chan struct{}),
		started:         welcomeMono,
		welcomeMono:     welcomeMono,
		welcomeServerMs: welcome.ServerTimeUnixMs,
		rawFileSlots:    make(chan struct{}, maxRawFileRequests),
	}
	if c.codex != nil {
		a.codex = &codextunnel.Link{
			DeviceID: principalID,
			Fits:     l.FitsCodexTunnel(),
			Fence:    l.FenceCodex,
			Reserve:  l.ReserveCodex,
			Release:  l.ReleaseCodex,
			Send:     a.sendCodex,
		}
	}
	a.library = library.NewLink(a.ctx, options.MaxFragmentBytes, func(ctx context.Context, m *circusv1.DaemonUplink) error {
		return l.Send(ctx, m)
	}, a.fail, &c.fileReaders)
	// Reset retry state before publishing a, so Stats never reports a connected
	// link together with the previous retry delay.
	c.mu.Lock()
	c.stats.Connections++
	c.stats.RetryDelay = 0
	c.mu.Unlock()
	c.maxUplink.Store(int64(a.maxUplink))
	c.live.Store(a)
	return a, nil
}
func (c *Client) reader(a *connection) (time.Duration, error) {
	if c.terminals != nil {
		c.terminals.Connect(a.link, a.fail)
		defer c.terminals.Disconnect(a.link)
	}
	for {
		msg, err := a.link.Receive(a.ctx)
		if refusal, ok := err.(*wire.TunnelReceiveLimit); ok {
			_, _ = a.sendCodex(&circusv1.DaemonUplink{Payload: &circusv1.DaemonUplink_CodexTunnelOpenResult{
				CodexTunnelOpenResult: refusal.Rejection(),
			}})
			continue
		}
		var codexLimit *wire.CodexReceiveLimit
		if errors.As(err, &codexLimit) {
			if a.codex != nil {
				c.codex.ReceiveLimit(a.codex, codexLimit.TunnelID)
			}
			continue
		}
		if err != nil {
			return 0, err
		}
		d := msg.(*circusv1.DaemonDownlink)
		switch p := d.Payload.(type) {
		case *circusv1.DaemonDownlink_DispatchCall:
			ack := &circusv1.CallAck{CallId: p.DispatchCall.GetCall().GetCallId()}
			if !identifier.Valid(ack.CallId, false) {
				ack.CallId = ""
			} // Never echo unbounded invalid input into metadata.
			code := circusv1.Rejection_CODE_UNSPECIFIED
			var status *circusv1.CallStatus
			switch {
			case p.DispatchCall.GetTargetBootId() != c.bootID:
				code = circusv1.Rejection_CODE_BOOT_MISMATCH
			case p.DispatchCall.GetDispatchedAtUnixMs() <= 0:
				// INVALID settles the call as never executed. That is safe:
				// every copy of one dispatch attempt carries the same committed
				// timestamp, so if one copy is refused here, all copies are.
				code = circusv1.Rejection_CODE_INVALID
			default:
				var err error
				age := dispatchAge(c.opts.Clock.Now().Sub(a.welcomeMono), a.welcomeServerMs, p.DispatchCall.GetDispatchedAtUnixMs())
				status, err = c.dispatcher.SubmitDispatch(p.DispatchCall.GetCall(), age)
				switch {
				case err == nil:
				case errors.Is(err, daemon.ErrCallMismatch):
					code = circusv1.Rejection_CODE_CALL_MISMATCH
				case errors.Is(err, daemon.ErrCallExpired):
					code = circusv1.Rejection_CODE_EXPIRED
				case errors.Is(err, daemon.ErrShutdown):
					code = circusv1.Rejection_CODE_SHUTTING_DOWN
				default:
					code = circusv1.Rejection_CODE_INVALID
				}
			}
			if code != circusv1.Rejection_CODE_UNSPECIFIED {
				ack.Outcome = &circusv1.CallAck_Rejection{Rejection: &circusv1.Rejection{Code: code}}
			} else {
				ack.Outcome = &circusv1.CallAck_Status{Status: status}
			}
			c.send(a, &circusv1.DaemonUplink{Payload: &circusv1.DaemonUplink_CallAck{CallAck: ack}})
		case *circusv1.DaemonDownlink_CallOutputWanted:
			var send func(*circusv1.CallOutput) bool
			if p.CallOutputWanted.GetWanted() {
				send = func(out *circusv1.CallOutput) bool {
					return a.link.Send(a.ctx, &circusv1.DaemonUplink{Payload: &circusv1.DaemonUplink_CallOutput{CallOutput: out}}) == nil
				}
			}
			c.dispatcher.WatchOutput(a.ctx, p.CallOutputWanted.GetCallId(), send)
		case *circusv1.DaemonDownlink_CancelCall:
			c.dispatcher.Cancel(p.CancelCall.GetCallId())
		case *circusv1.DaemonDownlink_CallQuery:
			c.send(a, &circusv1.DaemonUplink{Payload: &circusv1.DaemonUplink_CallStatus{CallStatus: c.dispatcher.Query(p.CallQuery.GetCallId())}})
		case *circusv1.DaemonDownlink_DeviceQuery:
			c.deviceQuery(a, p.DeviceQuery)
		case *circusv1.DaemonDownlink_CancelDeviceQuery:
			c.cancelDeviceQuery(a, p.CancelDeviceQuery.GetRequestId())
		case *circusv1.DaemonDownlink_ScanNativeMemory:
			c.scanNativeMemory(a, p.ScanNativeMemory)
		case *circusv1.DaemonDownlink_RawFile:
			c.rawFile(a, p.RawFile)
		case *circusv1.DaemonDownlink_UpdateMachine:
			c.updateMachine(p.UpdateMachine)
		case *circusv1.DaemonDownlink_ListJobs:
			// Cap the reply to what this link accepts, so an oversize snapshot is
			// truncated instead of failing the connection on every resync.
			snapshot, err := c.jobs.SnapshotSession(p.ListJobs.GetSessionId(), a.maxUplink)
			if err != nil {
				c.opts.Logger.Warn("incomplete job snapshot", "error", err, "seq", snapshot.Seq)
			}
			c.send(a, &circusv1.DaemonUplink{Payload: &circusv1.DaemonUplink_JobSnapshot{JobSnapshot: snapshot}})
		case *circusv1.DaemonDownlink_StopSessionJobs:
			c.jobs.RequestStopSession(p.StopSessionJobs.GetSessionId())
		case *circusv1.DaemonDownlink_AttachmentTransfer:
			a.library.Start(p.AttachmentTransfer)
		case *circusv1.DaemonDownlink_AttachmentTransferReply:
			a.library.Reply(p.AttachmentTransferReply)
		case *circusv1.DaemonDownlink_CancelAttachmentTransfer:
			a.library.Cancel(p.CancelAttachmentTransfer.GetTransferId())
		case *circusv1.DaemonDownlink_TerminalOpen, *circusv1.DaemonDownlink_TerminalCheck, *circusv1.DaemonDownlink_TerminalStop, *circusv1.DaemonDownlink_TerminalInput, *circusv1.DaemonDownlink_TerminalResize, *circusv1.DaemonDownlink_TerminalWatch, *circusv1.DaemonDownlink_TerminalUnwatch, *circusv1.DaemonDownlink_TerminalConsumed, *circusv1.DaemonDownlink_TerminalForgetExit:
			if c.terminals != nil {
				c.terminals.Handle(a.link, d)
			}
		case *circusv1.DaemonDownlink_OpenCodexTunnel,
			*circusv1.DaemonDownlink_CodexTunnelData, *circusv1.DaemonDownlink_CodexTunnelAck,
			*circusv1.DaemonDownlink_CodexTunnelCredit, *circusv1.DaemonDownlink_CodexTunnelSuspended,
			*circusv1.DaemonDownlink_CodexTunnelClose:
			c.handleCodex(a, msg.(*circusv1.DaemonDownlink))
		case *circusv1.DaemonDownlink_GoAway:
			delay := time.Duration(p.GoAway.GetReconnectAfterMs()) * time.Millisecond
			return delay, nil
		case *circusv1.DaemonDownlink_Heartbeat:
		default:
			return 0, errors.New("daemon link: unexpected post-handshake message")
		}
	}
}

func (c *Client) rawFile(a *connection, req *circusv1.RawFileRequest) {
	reply := func(result *circusv1.RawFileResult) {
		c.send(a, &circusv1.DaemonUplink{Payload: &circusv1.DaemonUplink_RawFileResult{RawFileResult: result}})
	}
	select {
	case a.rawFileSlots <- struct{}{}:
		go func() {
			defer func() { <-a.rawFileSlots }()
			reply(c.opts.rawFileHandler(a.ctx, req))
		}()
	default:
		reply(&circusv1.RawFileResult{
			RequestId: req.GetRequestId(),
			Outcome: &circusv1.RawFileResult_Failure_{Failure: &circusv1.RawFileResult_Failure{
				Code:    circusv1.RawFileResult_Failure_CODE_IO,
				Message: "The device is busy with other file requests. Retry this request.",
			}},
		})
	}
}

func (c *Client) serve(ctx context.Context, a *connection) (time.Duration, error) {
	type readResult struct {
		delay time.Duration
		err   error
	}
	reads := make(chan readResult, 1)
	go func() { defer close(a.readerDone); delay, err := c.reader(a); reads <- readResult{delay, err} }()
	var r readResult
	select {
	case <-ctx.Done():
		return 0, c.stop(a)
	case r = <-reads:
	case <-a.abort:
		r.err = a.failErr
	}
	c.detach(a)
	if a.codex != nil {
		c.codex.Disconnect(a.codex)
	}
	a.library.Stop()
	if r.err == nil {
		// GoAway: write what wire accepted. Outer cancellation still bounds it.
		closing, cancel := clock.WithTimeout(ctx, c.opts.Clock, c.opts.ShutdownTimeout)
		r.err = a.link.Shutdown(closing)
		cancel()
	} else {
		_ = a.link.Close()
	}
	r.err = errors.Join(r.err, c.joinReader(a))
	if ctx.Err() != nil {
		return r.delay, c.stop(nil)
	}
	return r.delay, r.err
}

// joinReader cancels a's Receive and waits, bounded, for the reader to return.
func (c *Client) joinReader(a *connection) error {
	a.cancel()
	defer a.library.Close()
	if a.codex != nil {
		defer c.codex.Disconnect(a.codex)
	}
	join, cancel := clock.WithTimeout(context.Background(), c.opts.Clock, readerJoinTimeout)
	defer cancel()
	return waitDone(join, a.readerDone)
}

// stop shuts down execution, then the link. Cleanup gets the budget minus
// FlushReserve; the reserve is left for the final wire.Shutdown. The reader
// keeps answering during cleanup, so resent known calls report their status.
func (c *Client) stop(a *connection, revoked ...bool) error {
	total, cancel := clock.WithTimeout(context.Background(), c.opts.Clock, c.opts.ShutdownTimeout)
	defer cancel()
	cleanup, cancelCleanup := clock.WithTimeout(total, c.opts.Clock, c.opts.ShutdownTimeout-c.opts.FlushReserve)
	c.stopping.Store(true)
	if c.terminals != nil {
		c.terminals.Shutdown()
	}
	c.stopQueries()
	searches := c.stopSearches()
	if a != nil {
		a.library.Stop()
	}
	jobsDone := make(chan error, 1)
	go func() { jobsDone <- c.jobs.Shutdown(cleanup) }()
	codexDone := make(chan error, 1)
	if c.codex != nil {
		go func() { codexDone <- c.codex.Shutdown(cleanup, len(revoked) > 0 && revoked[0]) }()
	} else {
		codexDone <- nil
	}
	err := c.dispatcher.Shutdown(cleanup)
	err = errors.Join(err, <-codexDone)
	err = errors.Join(err, <-jobsDone) // bounded: Shutdown returns when cleanup ends
	err = errors.Join(err, c.waitGitQueries(cleanup))
	for _, done := range searches {
		err = errors.Join(err, waitDone(cleanup, done))
	}
	cancelCleanup()
	if a == nil {
		return err
	}
	// A nil Dispatcher.Shutdown means its final OnResult calls have already
	// handed the interrupted results to wire; Shutdown writes them.
	c.mu.Lock()
	c.stats.Flushing = true
	c.mu.Unlock()
	c.detach(a)
	err = errors.Join(err, a.link.Shutdown(total))
	return errors.Join(err, c.joinReader(a))
}

// withTimeout uses the shared clock and joins its one timer watcher on cancel.
// waitDone checks completion before cancellation so a finished worker does not
// spuriously lose a race with an expired shutdown context.
func waitDone(ctx context.Context, done <-chan struct{}) error {
	select {
	case <-done:
		return nil
	default:
	}
	select {
	case <-done:
		return nil
	case <-ctx.Done():
		return ctx.Err()
	}
}

// maxAgeMs is the largest millisecond count a time.Duration can hold.
const maxAgeMs = int64(math.MaxInt64 / time.Millisecond)

// dispatchAge is how long ago the control plane committed a dispatch: the
// monotonic time since Welcome plus Welcome's server time minus the dispatch
// timestamp. Both timestamps are positive, so their difference cannot wrap.
// A result outside the range of time.Duration saturates to the maximum, which
// is always stale.
func dispatchAge(sinceWelcome time.Duration, welcomeServerMs, dispatchedMs int64) time.Duration {
	diff := welcomeServerMs - dispatchedMs
	if diff > maxAgeMs || diff < -maxAgeMs {
		return math.MaxInt64
	}
	d := time.Duration(diff) * time.Millisecond
	if (sinceWelcome > 0 && d > math.MaxInt64-sinceWelcome) || (sinceWelcome < 0 && d < math.MinInt64-sinceWelcome) {
		return math.MaxInt64
	}
	return sinceWelcome + d
}
