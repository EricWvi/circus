package controlplane

import (
	"context"
	"errors"
	"log/slog"
	"time"

	circusv1 "github.com/EricWvi/circus/gen/go/circus/v1"
	"github.com/EricWvi/circus/internal/clock"
	"github.com/EricWvi/circus/internal/controlplane/calls"
	"github.com/EricWvi/circus/internal/controlplane/codextunnel"
	"github.com/EricWvi/circus/internal/controlplane/gateway"
	"github.com/EricWvi/circus/internal/controlplane/ledgerslots"
	"github.com/EricWvi/circus/internal/controlplane/ledgersnaps"
	"github.com/EricWvi/circus/internal/controlplane/machinedial"
	"github.com/EricWvi/circus/internal/controlplane/sessions"
	"github.com/EricWvi/circus/internal/controlplane/terminal"
	"github.com/EricWvi/circus/internal/controlplane/updates"
	"github.com/EricWvi/circus/internal/controlplane/webapi"
	"github.com/EricWvi/circus/internal/controlplane/workerlink"
	"github.com/EricWvi/circus/internal/controlplane/workspaces"
	"github.com/EricWvi/circus/internal/store"
	"github.com/EricWvi/circus/internal/wire"
)

// buildCallPlane composes the call path (registry, call router, daemon
// gateway and worker link) and the session service with its event bus with
// this server's single authenticator, mounts both links, and registers its
// readiness check and its one shutdown step. On error it closes what it
// built.
func (s *Server) buildCallPlane(ctx context.Context) error {
	c := s.cfg
	registry, err := gateway.NewRegistry(100)
	if err != nil {
		return err
	}
	// Dispatch commit timestamps and Welcome share one clock on the daemon link.
	clk := clock.Real{}
	s.terminals = terminal.New(s.st, clk)
	tunnels := codextunnel.New(s.st, clk, s.logger)
	s.revokeTunnelIdentity = func(kind store.PrincipalKind, id string) {
		if kind == store.KindDevice {
			s.terminals.Revoke(id, 0)
		}
		tunnels.IdentityRevoked(kind, id)
	}
	// The gateway calls the router's hooks, so it is built second; the
	// router reaches it through this sender, which is only used once a
	// device is connected and so after g is set.
	var g gateway.Handler
	sender := dispatchSender(calls.SenderFunc(func(ctx context.Context, t gateway.Target, m *circusv1.DaemonDownlink) error {
		if g == nil { // fail safe if a delivery ever precedes the binding
			return gateway.ErrNoRoute
		}
		return g.Deliver(ctx, t, m)
	}))
	// The router tells the session scheduler about ended jobs; the session
	// service stops jobs through the router. Each reaches the other through
	// a variable set before any traffic.
	var svc *sessions.Service
	jobEnded := func(sessionID string) {
		if svc != nil {
			svc.Wake(sessionID, circusv1.WorkerEvent_Nudge_REASON_JOB)
		}
	}
	bus := sessions.NewBus(sessions.DefaultBusOptions())
	r, err := calls.New(calls.Config{Store: s.st, Ephemeral: bus.Ephemeral, Registry: registry, Sender: sender, Clock: clk, MaxMessageBytes: c.MaxMessageBytes, GracePeriod: c.GracePeriod, JobEnded: jobEnded,
		WorkspaceJobEnded: func(userID, sessionID, jobID string) {
			s.workspaces.WorkspaceJobEnded(userID, sessionID, jobID)
		},
	})
	if err != nil {
		return err
	}
	// The snapshot manager is built after the session service it wakes;
	// the service's turn ends reach it through this variable.
	var snapshots *ledgersnaps.Manager
	svc, err = sessions.New(sessions.Config{Store: s.st, Bus: bus, InstanceID: s.instanceID, Clock: clk, Logger: s.logger,
		CodexWorkerBoot: tunnels.WorkerBoot, CodexLeaseChanged: tunnels.LeaseChanged,
		KeepaliveTiming: c.keepaliveTiming, StopJobs: r.StopSessionJobs, MaxSessionTranscriptBytes: c.MaxSessionTranscriptBytes, UserStorageQuotaBytes: c.UserStorageQuotaBytes,
		SnapshotsRemoved: func() {
			if snapshots != nil {
				snapshots.RemoveSnapshots()
			}
		},
		RemoveProject: s.removeDeletingProject,
		ColdQueued:    s.cold.WakeRestores,
		Online:        s.onlineDevices, MaxMessageBytes: c.MaxMessageBytes, Secrets: s.secrets,
		DeviceAttached: func(deviceID string) bool {
			conn, ok, err := registry.Lookup(context.Background(), deviceID)
			return err == nil && ok && conn.Ready
		},
		DeviceLinks: func(userID string) []sessions.Host {
			if g == nil {
				return nil
			}
			var out []sessions.Host
			for _, c := range g.Links(userID) {
				out = append(out, sessions.Host{ID: c.Target.DeviceID, MachineID: c.MachineID, HostBootID: c.HostBootID})
			}
			return out
		},
		DeviceHosts: func(userID string) []sessions.Host {
			conns, _ := registry.ListOnline(context.Background(), userID)
			var out []sessions.Host
			for _, c := range conns {
				if c.Ready {
					out = append(out, sessions.Host{ID: c.Target.DeviceID, MachineID: c.MachineID, HostBootID: c.HostBootID})
				}
			}
			return out
		},
		HoldSnapshotTurn: func(ctx context.Context, tx store.Ops, id string) ([]store.SessionLedger, bool, error) {
			if snapshots == nil {
				return nil, false, nil
			}
			return snapshots.HoldTurn(ctx, tx, id)
		},
		SnapshotTurnHeld: func(id string, marked []store.SessionLedger) {
			snapshots.SyncHeld(id, marked)
		},
		LedgerDue: func(ctx context.Context, sessionID string) {
			if snapshots != nil {
				snapshots.Due(ctx, sessionID)
			}
		}})
	if err != nil {
		_ = r.Close(ctx)
		return err
	}
	s.updates, err = updates.New(updates.Config{Store: s.st, Latest: c.LatestRelease, Daemons: daemonUpdates{&g}, Workers: svc,
		Now: s.now, Logger: s.logger})
	if err != nil {
		_ = svc.Close(ctx)
		_ = r.Close(ctx)
		return err
	}
	// Hello metadata updates also complete machine updates.
	metadata := helloMetadata{st: s.st, updates: s.updates, logger: s.logger}
	opts := wire.Options{Clock: clk, MaxMessageBytes: c.MaxMessageBytes, HeartbeatInterval: c.HeartbeatInterval, HeartbeatTimeout: c.HeartbeatTimeout}
	linkChanged := func(userID, deviceID string) {
		svc.DeviceLinksChanged(userID)
		if snapshots != nil {
			snapshots.DeviceLinkChanged(deviceID)
		}
	}
	online := func(userID, deviceID string) {
		linkChanged(userID, deviceID)
		s.workspaces.DeviceOnline(userID, deviceID)
	}
	g, err = gateway.New(gateway.Config{Terminals: s.terminals, CodexTunnels: tunnels, InstanceID: s.instanceID, Clock: clk, Auth: s.authn, MetadataStore: metadata, Registry: registry, Hooks: daemonHooks{Hooks: r, online: online, changed: linkChanged}, Logger: s.logger, LinkOptions: opts, SendPoolBytes: c.SendPoolBytes, ReceivePoolBytes: c.ReceivePoolBytes,
		UpdateFailed: func(ctx context.Context, deviceID string, f *circusv1.UpdateFailed) error {
			return s.updateFailed(ctx, store.KindDevice, deviceID, f)
		}})
	if err != nil {
		_ = svc.Close(ctx)
		_ = r.Close(ctx)
		return err
	}
	s.library.SetDeviceLibrary(g.DeviceLibrary)
	s.ledgerSlots = ledgerslots.New(ledgerslots.Writes, ledgerslots.WritesPerUser, ledgerslots.MaxWaiters)
	if s.ledger != nil {
		snapshots = ledgersnaps.New(ledgersnaps.Config{Store: s.st, Ledger: s.ledger, Memory: s.memory, Clock: clk, Submit: workspaces.SubmitThrough(r),
			Online: func(deviceID string) bool {
				online, _ := g.Supports(deviceID, "")
				return online
			}, Slots: s.ledgerSlots, Bus: bus, Waker: svc, Logger: s.logger, MaxMessageBytes: c.MaxMessageBytes})
		s.snapshots = snapshots
	}

	s.agentLinks = webapi.NewAgentService(webapi.AgentConfig{Store: s.st, Clock: clk, Submit: workspaces.SubmitThrough(r),
		Supports: g.Supports, Sessions: svc, Bus: bus, Logger: s.logger})
	issues := webapi.IssueLink{Store: s.st, Clock: clk, Files: g, QueueReason: svc.QueueReason, Logger: s.logger}
	w, err := workerlink.New(workerlink.Config{CodexTunnels: tunnels, Auth: s.authn, MetadataStore: metadata, Router: r, InstanceID: s.instanceID, Clock: clk, Wire: opts, Logger: s.logger, MaxConnections: c.WorkerConnections, Sessions: svc, Library: s.library.LinkLibrary, Agent: s.agentLinks.LinkAgent, Issue: issues.LinkIssue,
		UpdateFailed: func(ctx context.Context, workerID string, f *circusv1.UpdateFailed) error {
			return s.updateFailed(ctx, store.KindWorker, workerID, f)
		}})
	if err != nil {
		_ = g.Shutdown(ctx)
		_ = svc.Close(ctx)
		_ = r.Close(ctx)
		return err
	}
	s.dialer = machinedial.New(s.st, s.authn, s.secrets, g.ServeConn, w.ServeConn, s.logger)
	s.workspaces = workspaces.New(workspaces.Config{
		Store: s.st, Clock: clk, Submit: workspaces.SubmitThrough(r), Supports: g.Supports,
		Cancel: r.Cancel, StopJobs: r.StopSessionJobs, Bus: bus, Waker: svc, Logger: s.logger,
		WorkspaceReady: func(id string) {
			if snapshots != nil {
				snapshots.Kick(id)
			}
		},
	})
	if err := svc.Start(ctx); err != nil {
		_ = g.Shutdown(ctx)
		_ = svc.Close(ctx)
		_ = r.Close(ctx)
		return err
	}
	tunnelCtx, stopTunnels := context.WithCancel(context.Background())
	tunnelsDone := make(chan struct{})
	go func() {
		defer close(tunnelsDone)
		tunnels.Run(tunnelCtx)
	}()
	s.router = r
	s.sessions, s.bus = svc, bus
	s.registry = registry
	s.query = g.Query
	s.scanNativeMemory = g.ScanNativeMemory
	s.mux.Handle("/v1/link/daemon", g)
	s.mux.Handle("/v1/link/worker", w)
	s.checks = append(s.checks, readyCheck{"calls", func(ctx context.Context) error {
		if err := ctx.Err(); err != nil {
			return err
		}
		if !r.Healthy() {
			return errors.New("call store unhealthy")
		}
		return nil
	}})
	s.closeCalls = func(ctx context.Context) error {
		var workspaceErr error
		if s.stopWorkspaces != nil {
			s.stopWorkspaces()
			select {
			case <-s.workspacesDone:
			case <-ctx.Done():
				workspaceErr = ctx.Err()
			}
		}
		if s.stopSnapshots != nil {
			s.stopSnapshots()
			select {
			case <-s.snapshotsDone:
			case <-ctx.Done():
				workspaceErr = errors.Join(workspaceErr, ctx.Err())
			}
		}
		callErr := closeCallPlane(ctx, workerSide{w, svc}, g, r, s.stopBg, s.timersDone)
		stopTunnels()
		<-tunnelsDone
		return errors.Join(workspaceErr, callErr, s.dialer.Close(ctx))
	}
	s.hooks = append(s.hooks, shutdownHook{"call plane", s.closeCalls})
	return nil
}

// daemonUpdates reaches the gateway, which is built after the update
// manager; it is set before any traffic.
type daemonUpdates struct{ g *gateway.Handler }

func (d daemonUpdates) Supports(deviceID, feature string) (bool, bool) {
	if *d.g == nil {
		return false, false
	}
	return (*d.g).Supports(deviceID, feature)
}

func (d daemonUpdates) UpdateMachine(ctx context.Context, deviceID string, u *circusv1.UpdateMachine) error {
	if *d.g == nil {
		return gateway.ErrDeviceOffline
	}
	return (*d.g).UpdateMachine(ctx, deviceID, u)
}

// helloMetadata stores a link's Hello metadata, then tells the update
// manager the version the role connected with: that completes an update
// of its machine to that release.
type helloMetadata struct {
	st      store.Store
	updates *updates.Manager
	logger  *slog.Logger
}

func (h helloMetadata) UpdateHelloMetadata(ctx context.Context, kind store.PrincipalKind, id string, m store.HelloMetadata) (bool, error) {
	changed, err := h.st.UpdateHelloMetadata(ctx, kind, id, m)
	if err != nil || m.ClientVersion == "" {
		return changed, err
	}
	if err := h.updates.Connected(ctx, kind, id, m.ClientVersion); err != nil {
		h.logger.WarnContext(ctx, "completing a machine update failed", "kind", kind, "identity_id", id, "error", err)
	}
	return changed, nil
}

// updateFailed passes a role's UpdateFailed to the update manager, with a
// bounded store deadline: it runs in the link's receive loop. An error
// means the report was not recorded (the deadline then fails the update).
func (s *Server) updateFailed(ctx context.Context, kind store.PrincipalKind, id string, f *circusv1.UpdateFailed) error {
	ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	err := s.updates.Failed(ctx, kind, id, f.GetUpdateId(), f.GetError())
	if err != nil {
		s.logger.WarnContext(ctx, "recording a machine update failure failed", "kind", kind, "identity_id", id,
			"update_id", f.GetUpdateId(), "error", err)
	}
	return err
}

type daemonHooks struct {
	gateway.Hooks
	online  func(userID, deviceID string)
	changed func(userID, deviceID string)
}

func (h daemonHooks) OnConnected(ctx context.Context, conn gateway.Connection) error {
	if err := h.Hooks.OnConnected(ctx, conn); err != nil {
		return err
	}
	h.online(conn.UserID, conn.Target.DeviceID)
	return nil
}

func (h daemonHooks) OnDisconnected(ctx context.Context, conn gateway.Connection) error {
	err := h.Hooks.OnDisconnected(ctx, conn)
	h.changed(conn.UserID, conn.Target.DeviceID)
	return err
}

type shutdownWorker interface {
	Shutdown(context.Context) error
}

// workerSide shuts the worker link down, then the session service (its
// scheduler and lease upkeep), before the router closes.
type workerSide struct {
	link     shutdownWorker
	sessions *sessions.Service
}

func (w workerSide) Shutdown(ctx context.Context) error {
	return errors.Join(w.link.Shutdown(ctx), w.sessions.Close(ctx))
}

type shutdownGateway interface {
	Shutdown(context.Context) error
}
type shutdownRouter interface {
	Close(context.Context) error
}

func closeCallPlane(ctx context.Context, w shutdownWorker, g shutdownGateway, r shutdownRouter, stopBg context.CancelFunc, timersDone <-chan struct{}) error {
	// Fixed sub-deadlines reserve roughly 20% for workers and 60% for the
	// gateway, leaving the rest for router/timer teardown. An early step
	// donates its unused time to later steps; none gets a new overall budget.
	begin := time.Now()
	deadline, bounded := ctx.Deadline()
	sub := func(portion float64) (context.Context, context.CancelFunc) {
		if !bounded {
			return ctx, func() {}
		}
		d := begin.Add(time.Duration(float64(deadline.Sub(begin)) * portion))
		return context.WithDeadline(ctx, d)
	}
	workerCtx, workerDone := sub(0.20)
	we := w.Shutdown(workerCtx)
	workerDone()
	gatewayCtx, gatewayDone := sub(0.80)
	// gateway.Shutdown deliberately joins disconnect delivery even after its
	// context expires; Router.Close must not run before that join completes.
	ge := g.Shutdown(gatewayCtx)
	gatewayDone()
	re := r.Close(ctx)
	var te error
	if stopBg != nil {
		stopBg()
		select {
		case <-timersDone:
		case <-ctx.Done():
			te = ctx.Err()
		}
	}
	return errors.Join(we, ge, re, te)
}

// removeDeletingProject keeps the workspace rows available until the RPC has
// joined its directory removals. After a restart no RPC holds that pause.
func (s *Server) removeDeletingProject(ctx context.Context, p store.Project, now int64) error {
	if s.workspaces.ProjectPaused(p.ID) {
		return nil
	}
	if s.ledger != nil {
		done := s.ledger.Deleting(p.ID)
		defer done()
	}
	if err := s.st.DeleteProject(ctx, p.UserID, p.ID, now); err != nil {
		return err
	}
	if s.ledger != nil {
		return errors.Join(s.ledger.Remove(ctx, p.ID), s.memory.Remove(ctx, p.ID))
	}
	return nil
}
