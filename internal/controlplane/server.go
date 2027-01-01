package controlplane

import (
	"connectrpc.com/connect"
	"context"
	"crypto/rand"
	"crypto/tls"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"log/slog"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/EricWvi/circus/gen/go/circus/v1/circusv1connect"
	"github.com/EricWvi/circus/internal/auth"
	"github.com/EricWvi/circus/internal/clock"
	"github.com/EricWvi/circus/internal/controlplane/calls"
	"github.com/EricWvi/circus/internal/controlplane/coldstorage"
	"github.com/EricWvi/circus/internal/controlplane/gateway"
	"github.com/EricWvi/circus/internal/controlplane/ledgerslots"
	"github.com/EricWvi/circus/internal/controlplane/ledgersnaps"
	"github.com/EricWvi/circus/internal/controlplane/machinedial"
	"github.com/EricWvi/circus/internal/controlplane/providers"
	"github.com/EricWvi/circus/internal/controlplane/sessions"
	"github.com/EricWvi/circus/internal/controlplane/terminal"
	"github.com/EricWvi/circus/internal/controlplane/timers"
	"github.com/EricWvi/circus/internal/controlplane/updates"
	"github.com/EricWvi/circus/internal/controlplane/webapi"
	"github.com/EricWvi/circus/internal/controlplane/workspaces"
	"github.com/EricWvi/circus/internal/ledger"
	"github.com/EricWvi/circus/internal/loopback"
	"github.com/EricWvi/circus/internal/objstore"
	"github.com/EricWvi/circus/internal/store"
	"github.com/EricWvi/circus/internal/wire"
	"github.com/google/uuid"
)

// Defaults for Config.
const (
	DefaultShutdownTimeout = 10 * time.Second
	// readyTimeout bounds one /readyz evaluation.
	readyTimeout = 2 * time.Second
	// hookGrace is how long Shutdown still collects hook results after its
	// deadline, for hooks that return as the deadline passes.
	hookGrace = 50 * time.Millisecond
	// maxEnrollBytes bounds an Enroll request body.
	maxEnrollBytes = 64 << 10
)

// ErrShutdownTimeout reports that Shutdown hit its deadline and closed the
// remaining connections forcibly.
var ErrShutdownTimeout = errors.New("controlplane: shutdown deadline exceeded; connections closed forcibly")

// Config configures a Server. Exactly one of TLSCert/TLSKey, BehindProxy and
// DevInsecure must be set.
type Config struct {
	// Listen is the TCP address, host:port. Port 0 picks a free port; see
	// Server.Addr.
	Listen string
	// DBPath is the SQLite file. The server keeps ledger repositories beside it.
	DBPath string
	// Storage holds uploaded Library content and cold transcripts.
	Storage     objstore.Config
	ColdStorage coldstorage.Config
	// ProviderKeyFile is the file holding the key that seals provider
	// secrets; empty means provider.key beside DBPath. It is created, with
	// a new random key and mode 0600, when missing. With neither set (a
	// test server without files) the key is random and lives in memory.
	ProviderKeyFile string
	// TLSCert and TLSKey are PEM files; the server terminates TLS.
	TLSCert, TLSKey string
	// BehindProxy serves plaintext for a reverse proxy that terminates TLS.
	BehindProxy bool
	// DevInsecure serves plaintext on a loopback address, for development
	// and tests. Start refuses it on any other address.
	DevInsecure bool
	// PublicURL is the base URL clients use (https://host:port), returned by
	// Enroll as control_plane_url and used for Web enrollment links.
	PublicURL string
	// Version is the control plane build version; empty means dev.
	Version string
	// UI contains the immutable built Web UI. Nil disables serving the UI.
	UI fs.FS
	// ShutdownTimeout bounds Run's graceful shutdown; zero means
	// DefaultShutdownTimeout.
	ShutdownTimeout time.Duration
	// TimerPollInterval is the durable-timer claim poll interval; zero means 1s.
	TimerPollInterval time.Duration
	// LogOutput receives JSON log lines; nil means os.Stderr.
	LogOutput io.Writer
	// LogLevel is the minimum level logged.
	LogLevel slog.Level
	// Now supplies time; nil means time.Now.
	Now func() time.Time

	// MaxMessageBytes, GracePeriod, HeartbeatInterval and HeartbeatTimeout
	// set the links' transport and disconnect limits; zero uses the package
	// defaults.
	MaxMessageBytes                     int
	GracePeriod                         time.Duration
	HeartbeatInterval, HeartbeatTimeout time.Duration
	// SendPoolBytes and ReceivePoolBytes set the one wire.Budget shared by
	// all daemon links. Zero uses the default, twice wire.MinBudget; smaller
	// pools are refused with a *gateway.PoolError (see the sizing rule in
	// gateway's package doc).
	SendPoolBytes, ReceivePoolBytes int
	// WorkerConnections bounds authenticated worker links; zero uses
	// workerlink.DefaultMaxConnections, negative values are refused.
	WorkerConnections int
	// Zero uses the store defaults. The session override is a test hook.
	MaxSessionTranscriptBytes, UserStorageQuotaBytes int64
	keepaliveTiming                                  sessions.KeepaliveTiming
	// LatestRelease reads the latest circus release's version
	// (selfupdate.Release.Latest), at start and every 6 hours, for Web
	// machine updates. Nil never knows one: no update is offered.
	LatestRelease func(context.Context) (string, error)
	// OIDC optionally enables human login through an identity provider.
	OIDC *auth.OIDCConfig
	// BcryptCost is a test hook; zero uses cost 12.
	BcryptCost int
}

func (c Config) validate() error {
	if c.ColdStorage.PackAfter < 0 || c.ColdStorage.ClearAfter < 0 {
		return errors.New("cold_storage durations must not be negative")
	}
	if c.UserStorageQuotaBytes < 0 {
		return errors.New("user_storage_quota_bytes must not be negative")
	}
	if c.OIDC != nil && c.PublicURL == "" {
		return errors.New("oidc requires public_url")
	}
	modes := 0
	if c.TLSCert != "" || c.TLSKey != "" {
		if c.TLSCert == "" || c.TLSKey == "" {
			return errors.New("tls_cert and tls_key must be given together")
		}
		modes++
	}
	if c.BehindProxy {
		modes++
	}
	if c.DevInsecure {
		modes++
	}
	if modes != 1 {
		return errors.New("choose exactly one of tls_cert/tls_key, behind_proxy, or dev_insecure (loopback only)")
	}
	host, _, err := net.SplitHostPort(c.Listen)
	if err != nil {
		return fmt.Errorf("listen address %q: %w", c.Listen, err)
	}
	if c.DevInsecure && !loopback.Host(host) {
		return fmt.Errorf("dev_insecure serves plaintext and is allowed only on a loopback address (127.0.0.1, ::1, localhost), not %q", c.Listen)
	}
	if c.ShutdownTimeout < 0 || c.TimerPollInterval < 0 {
		return errors.New("shutdown_timeout and timer_poll_interval must not be negative")
	}
	if c.GracePeriod < 0 {
		return errors.New("device_grace must not be negative")
	}
	if c.WorkerConnections < 0 {
		return errors.New("worker_connections must be at least 1 (0 uses the default)")
	}
	if c.SendPoolBytes < 0 || c.ReceivePoolBytes < 0 {
		return errors.New("send_pool_bytes and receive_pool_bytes must not be negative")
	}
	if _, _, err := wire.MinBudget(wire.Options{MaxMessageBytes: c.MaxMessageBytes, HeartbeatInterval: c.HeartbeatInterval, HeartbeatTimeout: c.HeartbeatTimeout}); err != nil {
		return fmt.Errorf("max_message_bytes, heartbeat_interval, heartbeat_timeout: %w", err)
	}
	return nil
}

type readyCheck struct {
	name string
	fn   func(context.Context) error
}

// shutdownHook is one Shutdown step. Hooks start once the listener has
// closed, so no new connection arrives, and run concurrently with the HTTP
// server's wait for in-flight requests, with Shutdown's context. A hook
// closes what the HTTP server does not track, such as hijacked WebSocket
// links; a request accepted before the listener closed may still be
// upgrading, so a hook must also refuse links that register after it began.
// A hook must return when ctx ends: Shutdown waits a short grace after the
// deadline, then stops waiting, logs the names of unfinished hooks and
// reports them in the returned error, together with errors hooks return.
type shutdownHook struct {
	name string
	fn   func(context.Context) error
}

// Server is one control plane process. Its methods are safe for concurrent
// use.
type Server struct {
	terminals            *terminal.Registry
	revokeTunnelIdentity func(store.PrincipalKind, string)

	cfg        Config
	st         store.Store
	instanceID string
	logger     *slog.Logger
	authn      *auth.Authenticator
	webAuth    *auth.WebService
	mux        *http.ServeMux
	now        func() time.Time
	listen     func(network, addr string) (net.Listener, error) // net.Listen; tests replace it
	// registry holds the live daemon links: the authority on which devices
	// are online.
	registry         gateway.Registry
	query            webapi.QueryFunc
	scanNativeMemory webapi.ScanNativeMemoryFunc
	// sessions is the worker-link session service, which also schedules
	// sessions (sessions.Waker); bus carries committed session events to
	// watchers. Both are shared with the user-facing session API.
	sessions   *sessions.Service
	bus        *sessions.Bus
	workspaces *workspaces.Manager
	// updates runs Web machine updates.
	updates *updates.Manager
	// ledger is the projects' ledger, nil without a database path; then
	// sessions get no ledger snapshots (snapshots is nil).
	ledger      *ledger.Manager
	memory      *ledger.Manager
	snapshots   *ledgersnaps.Manager
	ledgerSlots *ledgerslots.Slots
	// secrets seals and opens provider secrets.
	secrets        *providers.Box
	dialer         *machinedial.Manager
	library        *webapi.Library
	agentLinks     *webapi.AgentService
	libraryClose   func() error
	libraryCleanup chan struct{}
	cold           *coldstorage.Manager
	coldDaily      chan struct{}
	coldRunning    atomic.Bool
	stopCold       context.CancelFunc

	mu             sync.Mutex
	started        bool
	stopping       bool
	checks         []readyCheck
	hooks          []shutdownHook
	httpSrv        *http.Server
	ln             net.Listener
	serveErr       chan error
	closeCalls     func(context.Context) error
	router         calls.Router
	runner         timers.Runner
	timersDone     chan struct{}
	stopBg         context.CancelFunc
	stopWorkspaces context.CancelFunc
	workspacesDone chan struct{}
	stopSnapshots  context.CancelFunc
	snapshotsDone  chan struct{}
	bg             sync.WaitGroup

	shutdownOnce sync.Once
	shutdownErr  error
}

// New validates cfg and builds the mux with the built-in endpoints and both
// links. It does not listen yet; call Run or Shutdown to release what it built.
func New(ctx context.Context, st store.Store, cfg Config) (*Server, error) {
	configureTestLimits(&cfg)
	if err := cfg.validate(); err != nil {
		return nil, fmt.Errorf("controlplane: %w", err)
	}
	if cfg.UserStorageQuotaBytes == 0 {
		cfg.UserStorageQuotaBytes = store.DefaultUserStorageQuota
	}
	if cfg.ShutdownTimeout == 0 {
		cfg.ShutdownTimeout = DefaultShutdownTimeout
	}
	if cfg.TimerPollInterval == 0 {
		cfg.TimerPollInterval = time.Second
	}
	if cfg.LogOutput == nil {
		cfg.LogOutput = os.Stderr
	}
	now := cfg.Now
	if now == nil {
		now = time.Now
	}
	id, err := uuid.NewV7()
	if err != nil {
		return nil, fmt.Errorf("controlplane: instance id: %w", err)
	}
	s := &Server{cfg: cfg, st: st, instanceID: id.String(), mux: http.NewServeMux(), now: now, listen: net.Listen}
	if cfg.UI != nil {
		h, err := newWebHandler(cfg.UI)
		if err != nil {
			return nil, fmt.Errorf("controlplane: %w", err)
		}
		s.mux.Handle("/", h)
	}
	s.logger = slog.New(slog.NewJSONHandler(cfg.LogOutput, &slog.HandlerOptions{Level: cfg.LogLevel})).
		With("instance_id", s.instanceID)
	if s.secrets, err = providerBox(cfg); err != nil {
		return nil, fmt.Errorf("controlplane: %w", err)
	}
	objects, closeObjects, spoolDir, err := openLibraryStorage(ctx, cfg)
	if err != nil {
		return nil, fmt.Errorf("controlplane: open Library storage: %w", err)
	}
	libraryOwned := false
	defer func() {
		if !libraryOwned {
			_ = closeObjects()
		}
	}()
	s.libraryClose = closeObjects
	if s3, ok := objects.(*objstore.S3); ok {
		if err := s3.Check(ctx); err != nil {
			s.logger.WarnContext(ctx, "Library S3 unavailable at startup", "error", err)
		}
	}
	if err := st.ClearLibraryUploadRequests(ctx); err != nil {
		return nil, fmt.Errorf("controlplane: clear interrupted Library uploads: %w", err)
	}
	s.library = webapi.NewLibrary(webapi.LibraryConfig{
		Store: st, Objects: objects, SpoolDir: spoolDir, Now: now, Logger: s.logger, Quota: cfg.UserStorageQuotaBytes, DiskReserveBytes: cfg.Storage.DiskReserveBytes,
		StorageChanged: func(userID string) { s.sessions.StorageChanged(userID) },
	})
	if err := s.library.ReapLinkUploads(ctx, true); err != nil {
		return nil, fmt.Errorf("controlplane: clear interrupted Library link uploads: %w", err)
	}
	s.libraryCleanup = make(chan struct{}, 1)
	s.coldDaily = make(chan struct{}, 1)
	s.cold = coldstorage.New(st, s.library, cfg.ColdStorage, now, s.logger,
		func(id string) { s.sessions.Wake(id) }, func(userID string) { s.sessions.StorageChanged(userID) })
	var ledgerManager *ledger.Manager
	if cfg.DBPath != "" {
		ledgerManager, err = ledger.New(cfg.DBPath, st, now, s.logger)
		if err != nil {
			return nil, err
		}
		if err := ledgerManager.Reconcile(ctx); err != nil {
			return nil, err
		}
		// Background checks of broken ledgers stop with the server.
		s.hooks = append(s.hooks, shutdownHook{"ledger checks", ledgerManager.Close})
		s.ledger = ledgerManager
		s.memory, err = ledger.NewRepository(cfg.DBPath, st, store.MemoryKind, now, s.logger)
		if err != nil {
			return nil, err
		}
		s.hooks = append(s.hooks, shutdownHook{"memory checks", s.memory.Close})
		if err := s.memory.Reconcile(ctx); err != nil {
			return nil, err
		}
	}
	s.authn = auth.NewAuthenticator(st, auth.Options{Now: now, Logger: s.logger})

	s.mux.HandleFunc("GET /healthz", func(w http.ResponseWriter, _ *http.Request) { writeText(w, http.StatusOK, "ok\n") })
	s.mux.HandleFunc("GET /readyz", s.serveReady)
	path, h := circusv1connect.NewEnrollServiceHandler(&enrollService{s: s}, connectReadLimit())
	s.mux.Handle(path, h)
	s.mux.Handle("GET /v1/whoami", s.authn.Require(http.HandlerFunc(serveWhoami), store.KindDevice, store.KindWorker))
	s.mux.HandleFunc("GET /join", func(w http.ResponseWriter, _ *http.Request) {
		writeText(w, http.StatusOK, "This is a circus join link. Run on the machine to enroll:\n\n  circus join '<the full link, including the part after #>'\n")
	})
	if err := s.seedCleanup(ctx); err != nil {
		return nil, err
	}
	s.runner, err = timers.New(timers.Config{Store: st, Clock: clock.Real{}, InstanceID: s.instanceID, Lease: 5 * time.Second, PollInterval: cfg.TimerPollInterval, BatchSize: 64, Handler: s.handleTimer})
	if err != nil {
		return nil, err
	}
	s.checks = []readyCheck{{"timers", func(context.Context) error {
		if v := s.runner.Stats(); !v.Running || !v.Healthy {
			return errors.New("timers unhealthy")
		}
		return nil
	}}}
	if err := s.buildCallPlane(ctx); err != nil {
		return nil, err
	}
	host, port, _ := net.SplitHostPort(cfg.Listen)
	if host == "" {
		host = "localhost"
	}
	setupURL := ""
	if !cfg.BehindProxy {
		scheme := "https"
		if cfg.DevInsecure {
			scheme = "http"
		}
		setupURL = scheme + "://" + net.JoinHostPort(host, port)
	}
	s.webAuth, err = auth.NewWebService(ctx, st, auth.WebConfig{
		PublicURL: cfg.PublicURL, DevInsecure: cfg.DevInsecure, SetupURL: setupURL,
		OIDC: cfg.OIDC, Now: now, BcryptCost: cfg.BcryptCost, Logger: s.logger, BehindProxy: cfg.BehindProxy,
	})
	if err != nil {
		libraryOwned = true // Shutdown releases the backend.
		cleanup, cancel := context.WithTimeout(context.Background(), cfg.ShutdownTimeout)
		defer cancel()
		return nil, errors.Join(err, s.Shutdown(cleanup))
	}
	s.webAuth.Register(s.mux)
	path, h = circusv1connect.NewTerminalServiceHandler(s.terminals, connect.WithInterceptors(s.webAuth.Interceptor()),
		connect.WithConditionalHandlerOptions(func(spec connect.Spec) []connect.HandlerOption {
			if spec.Procedure == circusv1connect.TerminalServiceCreateTerminalProcedure {
				// A 4096-byte directory can take six times that in JSON, plus the other fields.
				return []connect.HandlerOption{connect.WithReadMaxBytes(32 << 10)}
			}
			return []connect.HandlerOption{connect.WithReadMaxBytes(4096)}
		}))
	s.mux.Handle(path, h)
	s.mux.Handle("GET /v1/web/terminal", s.webAuth.RequireWeb(s.terminals.Channel(cfg.PublicURL)))
	s.hooks = append(s.hooks, shutdownHook{"terminal pages", s.terminals.Shutdown})
	s.cold.SetTerminalFilter(s.terminals.FilterAutoArchive)
	s.cold.SetArchiveCacheEvents(s.bus, s.sessions, s.sessions.WakeKeepalive)
	// The bus and the session service (the scheduler) were built with the
	// call plane; the worker link and SessionService share them. Watch
	// streams end when the listener has closed, so in-flight requests can
	// finish; the session service closes with the call plane.
	s.hooks = append(s.hooks, shutdownHook{"session watchers", func(context.Context) error { s.bus.Close(); return nil }})
	web, err := webapi.New(webapi.Config{Terminals: s.terminals, Store: st, RevokeTunnelIdentity: s.revokeTunnelIdentity, Interceptor: s.webAuth.Interceptor(), Online: s.onlineDevices, Now: now, Logger: s.logger,
		Bus: s.bus, WatchOutput: s.router.WatchOutput, KeepaliveTiming: cfg.keepaliveTiming, WakeKeepalive: s.sessions.WakeKeepalive, StopJobs: s.router.StopSessionJobs, Waker: s.sessions, Scheduler: s.sessions, OnlineWorkers: s.sessions.OnlineWorkers, Secrets: s.secrets,
		PublicURL: cfg.PublicURL, Version: cfg.Version, Query: s.query, Library: s.library, Workspaces: s.workspaces, Ledger: ledgerManager, Memory: s.memory,
		ScanNativeMemory: s.scanNativeMemory,
		Workers:          s.authn, Snapshots: s.snapshots, LedgerWrites: s.ledgerSlots, Updates: s.updates, Dialer: s.dialer, RejoinOnline: s.identityPresence, Hosts: s.sessions.Hosts})
	if err != nil {
		libraryOwned = true // Shutdown releases the backend.
		cleanup, cancel := context.WithTimeout(context.Background(), cfg.ShutdownTimeout)
		defer cancel()
		return nil, errors.Join(err, s.Shutdown(cleanup))
	}
	s.cold.SetDraftDeletion(web.DeleteExpiredDraft)
	web.Register(s.mux)
	s.library.Register(s.mux, s.webAuth)
	web.RegisterSessionFilePreview(s.mux, s.webAuth)
	libraryOwned = true
	return s, nil
}

// openLibraryStorage uses an isolated directory for servers without a
// database path (typically an in-process test).
func openLibraryStorage(ctx context.Context, cfg Config) (objstore.Store, func() error, string, error) {
	spoolDir := ""
	if cfg.DBPath != "" {
		spoolDir = filepath.Dir(cfg.DBPath)
	}
	storageCfg := cfg.Storage
	var tmp string
	if cfg.DBPath == "" && storageCfg.LocalDir == "" && storageCfg.S3 == nil &&
		(storageCfg.Backend == "" || storageCfg.Backend == "local") {
		var err error
		tmp, err = os.MkdirTemp("", "circus-library-")
		if err != nil {
			return nil, nil, "", err
		}
		storageCfg.LocalDir = tmp
		spoolDir = tmp
	}
	startup, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	objects, closeObjects, err := storageCfg.Open(startup, cfg.DBPath)
	if err != nil {
		if tmp != "" {
			_ = os.RemoveAll(tmp)
		}
		return nil, nil, "", err
	}
	if tmp != "" {
		closeLocal := closeObjects
		closeObjects = func() error { return errors.Join(closeLocal(), os.RemoveAll(tmp)) }
	}
	return objects, closeObjects, spoolDir, nil
}

func (s *Server) closeLibrary() error {
	if s.libraryClose == nil {
		return nil
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	return errors.Join(s.library.ReapLinkUploads(ctx, true), s.libraryClose())
}

func (s *Server) runLibraryCleanup(ctx context.Context) {
	for {
		select {
		case <-ctx.Done():
			return
		case <-s.libraryCleanup:
			sweep, cancel := context.WithTimeout(ctx, 45*time.Second)
			err := s.library.Sweep(sweep)
			cancel()
			if err != nil && ctx.Err() == nil {
				s.logger.WarnContext(ctx, "library cleanup will retry", "error", err)
			}
		}
	}
}

// Start listens on cfg.Listen and serves in the background. It returns once
// the listener is bound; Addr then reports the address.
func (s *Server) Start() error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.started {
		return errors.New("controlplane: already started")
	}
	var tlsCfg *tls.Config
	if s.cfg.TLSCert != "" {
		cert, err := tls.LoadX509KeyPair(s.cfg.TLSCert, s.cfg.TLSKey)
		if err != nil {
			return fmt.Errorf("controlplane: load TLS key pair: %w", err)
		}
		tlsCfg = &tls.Config{Certificates: []tls.Certificate{cert}, MinVersion: tls.VersionTLS12}
	}
	ln, err := s.listen("tcp", s.cfg.Listen)
	if err != nil {
		return fmt.Errorf("controlplane: %w", err)
	}
	// "localhost" may resolve to a non-loopback address on a broken
	// resolver; check what was really bound.
	if s.cfg.DevInsecure && !loopback.Addr(ln.Addr()) {
		ln.Close()
		return fmt.Errorf("controlplane: dev_insecure bound non-loopback address %v", ln.Addr())
	}
	if s.cfg.BehindProxy && !loopback.Addr(ln.Addr()) {
		s.logger.Warn("behind_proxy serves plaintext on a non-loopback address; clients that bypass the proxy send tokens unencrypted. Listen on 127.0.0.1 unless the path to the proxy is trusted",
			"addr", ln.Addr().String())
	}
	mode := "tls"
	switch {
	case tlsCfg != nil:
		ln = tls.NewListener(ln, tlsCfg)
	case s.cfg.BehindProxy:
		mode = "behind-proxy"
	default:
		mode = "dev-insecure"
	}
	startup, finishStartup := context.WithTimeout(context.Background(), 5*time.Second)
	err = s.dialer.Start(startup)
	if err == nil {
		err = s.st.Tx(startup, func(ctx context.Context, tx store.Ops) error {
			if err := s.ensureCleanupTimer(ctx, tx, timers.LibraryCleanup); err != nil {
				return err
			}
			return s.seedColdStorage(ctx, tx)
		})
	}
	finishStartup()
	if err != nil {
		_ = ln.Close()
		return fmt.Errorf("restore control plane background work: %w", err)
	}
	s.ln = ln
	s.httpSrv = &http.Server{
		Handler:           s.accessLog(withServerTime(s.now, s.mux)),
		ReadHeaderTimeout: 10 * time.Second,
		IdleTimeout:       2 * time.Minute,
		ErrorLog:          slog.NewLogLogger(s.logger.Handler(), slog.LevelWarn),
	}
	s.serveErr = make(chan error, 1)
	var bgCtx context.Context
	bgCtx, s.stopBg = context.WithCancel(context.Background())
	s.started = true
	s.timersDone = make(chan struct{})
	coldCtx, stopCold := context.WithCancel(bgCtx)
	s.stopCold = stopCold
	s.bg.Add(8)
	go func() {
		defer s.bg.Done()
		s.cold.RunRestores(coldCtx)
	}()
	go func() {
		defer s.bg.Done()
		s.runColdStorageDaily(coldCtx)
	}()
	go func() {
		defer s.bg.Done()
		s.runLibraryCleanup(bgCtx)
	}()
	go func() {
		defer s.bg.Done()
		s.library.RunLinkUploadCleanup(bgCtx)
	}()
	go func() {
		defer s.bg.Done()
		s.updates.Run(bgCtx)
	}()
	workspaceCtx, stop := context.WithCancel(bgCtx)
	s.stopWorkspaces = stop
	s.workspacesDone = make(chan struct{})
	go func() {
		defer s.bg.Done()
		defer close(s.workspacesDone)
		s.workspaces.Run(workspaceCtx)
	}()
	if s.snapshots != nil {
		snapshotCtx, stop := context.WithCancel(bgCtx)
		s.stopSnapshots = stop
		s.snapshotsDone = make(chan struct{})
		s.bg.Add(1)
		go func() {
			defer s.bg.Done()
			defer close(s.snapshotsDone)
			s.snapshots.Run(snapshotCtx)
		}()
	}
	go func() {
		defer s.bg.Done()
		err := s.httpSrv.Serve(ln)
		if errors.Is(err, http.ErrServerClosed) {
			err = nil
		}
		s.serveErr <- err
	}()
	go func() {
		defer s.bg.Done()
		defer close(s.timersDone)
		_ = s.runner.Run(bgCtx)
	}()
	s.logger.Info("web UI", "served", s.cfg.UI != nil)
	s.logger.Info("control plane listening", "addr", ln.Addr().String(), "mode", mode)
	return nil
}

// Addr returns the bound listener address, or nil before Start.
func (s *Server) Addr() net.Addr {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.ln == nil {
		return nil
	}
	return s.ln.Addr()
}

// Run starts the server, serves until ctx is done or serving fails, then
// shuts down within cfg.ShutdownTimeout. It returns the serving error or the
// shutdown error.
func (s *Server) Run(ctx context.Context) error {
	if err := s.Start(); err != nil {
		cleanup, cancel := context.WithTimeout(context.Background(), s.cfg.ShutdownTimeout)
		defer cancel()
		return errors.Join(err, s.Shutdown(cleanup))
	}
	var serveErr error
	select {
	case <-ctx.Done():
		s.logger.Info("shutdown requested")
	case serveErr = <-s.serveErr:
		s.logger.Error("serve failed", "error", serveErr)
	}
	sctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), s.cfg.ShutdownTimeout)
	defer cancel()
	return errors.Join(serveErr, s.Shutdown(sctx))
}

// Shutdown stops accepting connections, starts the shutdown hooks once the
// listener has closed, waits for in-flight requests and hooks, and stops the
// background purge. When ctx ends first it closes every remaining connection,
// stops waiting for unfinished hooks and returns an error that wraps
// ErrShutdownTimeout or names the hooks. It is idempotent; later calls return
// the first result.
func (s *Server) Shutdown(ctx context.Context) error {
	s.shutdownOnce.Do(func() { s.shutdownErr = s.shutdown(ctx) })
	return s.shutdownErr
}

func (s *Server) shutdown(ctx context.Context) error {
	s.mu.Lock()
	s.stopping = true
	started := s.started
	hooks := s.hooks
	s.started = true // forbid Start from now on
	s.mu.Unlock()
	if !started {
		return errors.Join(s.closeCalls(ctx), s.closeLibrary())
	}
	if s.stopCold != nil {
		s.stopCold()
	}
	begin := time.Now()

	// http.Server.Shutdown closes the listeners and only then calls the
	// OnShutdown functions, so the hooks start after the last accept.
	listenerClosed := make(chan struct{})
	s.httpSrv.RegisterOnShutdown(func() { close(listenerClosed) })
	httpDone := make(chan error, 1)
	go func() { httpDone <- s.httpSrv.Shutdown(ctx) }()
	<-listenerClosed
	// Shutdown closes only listeners Serve has registered; when Shutdown
	// races a just-started Serve goroutine, the listener is not registered
	// yet and stays open until Serve runs. Close it here too (a second
	// Close is harmless), so hooks never start while it accepts. This only
	// matters in that race, which no test can drive deterministically;
	// TestHooksStartAfterListenerCloses hit it once in a parallel run.
	_ = s.ln.Close()

	type hookResult struct {
		i   int
		err error
	}
	results := make(chan hookResult, len(hooks)) // buffered: an abandoned hook never blocks
	for i, h := range hooks {
		go func() { results <- hookResult{i, h.fn(ctx)} }()
	}
	var all []error
	finished := make([]bool, len(hooks))
	record := func(r hookResult) {
		finished[r.i] = true
		if r.err != nil {
			all = append(all, fmt.Errorf("shutdown hook %s: %w", hooks[r.i].name, r.err))
		}
	}
	pending := len(hooks)
	for ; pending > 0; pending-- {
		select {
		case r := <-results:
			record(r)
			continue
		case <-ctx.Done():
		}
		break
	}
	// A hook that waits for ctx and then returns finishes at the deadline,
	// a moment after ctx.Done fires. Collect such results, already sent or
	// arriving within hookGrace, before calling anything unfinished.
	if pending > 0 {
		grace := time.NewTimer(hookGrace)
	drain:
		for ; pending > 0; pending-- {
			select {
			case r := <-results:
				record(r)
			case <-grace.C:
				break drain
			}
		}
		grace.Stop()
	}
	for i, h := range hooks {
		if !finished[i] {
			s.logger.Warn("shutdown hook did not finish before the deadline", "hook", h.name)
			all = append(all, fmt.Errorf("shutdown hook %s did not finish: %w", h.name, ctx.Err()))
		}
	}
	if err := <-httpDone; err != nil {
		s.httpSrv.Close()
		all = append(all, ErrShutdownTimeout)
	}
	s.stopBg()
	s.bg.Wait()
	result := errors.Join(errors.Join(all...), s.closeLibrary())
	if result != nil {
		s.logger.Warn("shutdown finished with errors", "error", result, "duration_ms", time.Since(begin).Milliseconds())
	} else {
		s.logger.Info("shutdown complete", "duration_ms", time.Since(begin).Milliseconds())
	}
	return result
}

// serveReady answers /readyz: the store must answer a read and every
// registered check must pass.
func (s *Server) serveReady(w http.ResponseWriter, r *http.Request) {
	s.mu.Lock()
	stopping, checks := s.stopping, s.checks
	s.mu.Unlock()
	if stopping {
		writeText(w, http.StatusServiceUnavailable, "shutting down\n")
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), readyTimeout)
	defer cancel()
	all := append([]readyCheck{{"store", s.storeReady}}, checks...)
	var failed []string
	for _, c := range all {
		if err := c.fn(ctx); err != nil {
			s.logger.WarnContext(ctx, "readiness check failed", "check", c.name, "error", err)
			failed = append(failed, c.name)
		}
	}
	if len(failed) > 0 {
		writeText(w, http.StatusServiceUnavailable, "not ready: "+strings.Join(failed, ", ")+"\n")
		return
	}
	writeText(w, http.StatusOK, "ready\n")
}

// storeReady probes the user table even before the initial setup.
func (s *Server) storeReady(ctx context.Context) error {
	_, err := s.st.GetSuperUser(ctx)
	if errors.Is(err, store.ErrNotFound) {
		return nil
	}
	return err
}

// onlineDevices returns the ids of userID's devices with a ready daemon
// link. A route is registered before the router records the connection, and a
// link that closes during reconnect synchronization never records it; only
// Activate, which follows SetConnected, makes the device online here, so an
// online device always has its connection stored.
func (s *Server) onlineDevices(ctx context.Context, userID string) (map[string]bool, error) {
	conns, err := s.registry.ListOnline(ctx, userID)
	if err != nil {
		return nil, err
	}
	out := make(map[string]bool, len(conns))
	for _, c := range conns {
		if c.Ready {
			out[c.Target.DeviceID] = true
		}
	}
	return out, nil
}

// providerBox opens the provider key file (ProviderKeyFile, else
// provider.key beside the database), creating it when missing. A server
// without either path gets a random key that lives in memory.
func providerBox(cfg Config) (*providers.Box, error) {
	if cfg.DBPath == "" && cfg.ProviderKeyFile == "" {
		key := make([]byte, providers.KeyBytes)
		if _, err := rand.Read(key); err != nil {
			return nil, err
		}
		return providers.NewBox(key)
	}
	key, err := providers.LoadOrCreateKey(providers.KeyPath(cfg.DBPath, cfg.ProviderKeyFile))
	if err != nil {
		return nil, fmt.Errorf("provider key: %w", err)
	}
	defer clear(key)
	return providers.NewBox(key)
}

func serveWhoami(w http.ResponseWriter, r *http.Request) {
	p, _ := auth.PrincipalFrom(r.Context())
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	_ = json.NewEncoder(w).Encode(map[string]string{
		"role":         auth.RoleName(p.Kind),
		"principal_id": p.ID,
	})
}

func writeText(w http.ResponseWriter, status int, body string) {
	w.Header().Set("Content-Type", "text/plain; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(status)
	_, _ = io.WriteString(w, body)
}
