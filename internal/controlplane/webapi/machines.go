package webapi

import (
	"context"
	"errors"
	"fmt"
	"strings"

	"connectrpc.com/connect"
	circusv1 "github.com/EricWvi/circus/gen/go/circus/v1"
	"github.com/EricWvi/circus/internal/auth"
	"github.com/EricWvi/circus/internal/controlplane/sessions"
	"github.com/EricWvi/circus/internal/controlplane/updates"
	"github.com/EricWvi/circus/internal/store"
)

// ListDevices lists the caller's enrolled devices by
// name. Online comes from the live daemon links, not from the stored
// connection times: a process that died with links open leaves rows that
// still look connected.
func (s *Service) ListDevices(ctx context.Context, _ *connect.Request[circusv1.ListDevicesRequest]) (*connect.Response[circusv1.ListDevicesResponse], error) {
	u, err := user(ctx)
	if err != nil {
		return nil, err
	}
	out := &circusv1.ListDevicesResponse{Devices: []*circusv1.Device{}}
	devices, err := s.st.ListIdentities(ctx, store.KindDevice, u.ID)
	if err != nil {
		return nil, s.internal(ctx, "list devices", err)
	}
	online, err := s.online(ctx, u.ID)
	if err != nil {
		return nil, s.internal(ctx, "online devices", err)
	}
	machines, err := s.machines(ctx, u.ID)
	if err != nil {
		return nil, s.internal(ctx, "machine updates", err)
	}
	duplicated := s.duplicatedMachines(u.ID)
	now := s.now().UnixMilli()
	for _, d := range devices {
		lastSeen := max(d.LastConnectedAt, d.LastDisconnectedAt)
		if online[d.ID] {
			lastSeen = now
		}
		mach := machines[d.MachineID]
		problem, detail := dialStatus(d, online[d.ID])
		out.Devices = append(out.Devices, &circusv1.Device{
			Name: d.Name, Online: online[d.ID], LastSeenUnixMs: lastSeen,
			Os: d.OS, Arch: d.Arch, Version: d.ClientVersion, DeviceId: d.ID,
			UpdateVersion: s.offer(d, mach), Update: machineUpdateProto(mach.Update),
			MachineKey: d.MachineID, Hostname: d.Hostname,
			DialAddress: d.DialAddress, DialProblem: problem, DialDetail: detail,
			OsUser: d.OSUser, MachineDuplicate: duplicated[d.MachineID],
		})
	}
	return connect.NewResponse(out), nil
}

const maxUnusedEnrollTokens = 16

// CreateEnrollLink issues one independent, single-use token for each requested role.
func (s *Service) CreateEnrollLink(ctx context.Context, req *connect.Request[circusv1.CreateEnrollLinkRequest]) (*connect.Response[circusv1.CreateEnrollLinkResponse], error) {
	u, err := user(ctx)
	if err != nil {
		return nil, err
	}
	replace := req.Msg.GetReplaceId()
	if replace != "" && store.CheckID("replace id", replace) != nil {
		return nil, invalidField("replace_id", "invalid identity id")
	}
	if replace != "" && req.Msg.GetRole() == circusv1.EnrollRole_ENROLL_ROLE_BOTH {
		return nil, invalidField("role", "a rejoin link enrolls one role: daemon or worker")
	}
	var kinds []store.PrincipalKind
	switch req.Msg.GetRole() {
	case circusv1.EnrollRole_ENROLL_ROLE_DAEMON:
		kinds = []store.PrincipalKind{store.KindDevice}
	case circusv1.EnrollRole_ENROLL_ROLE_WORKER:
		kinds = []store.PrincipalKind{store.KindWorker}
	case circusv1.EnrollRole_ENROLL_ROLE_BOTH:
		kinds = []store.PrincipalKind{store.KindDevice, store.KindWorker}
	default:
		return nil, invalidField("role", "role must be daemon, worker or both")
	}
	if s.publicURL == "" {
		return nil, connect.NewError(connect.CodeFailedPrecondition, errors.New("public_url is not configured"))
	}

	tokens := make([]string, 0, len(kinds))
	var expires int64
	err = s.st.Tx(ctx, func(ctx context.Context, tx store.Ops) error {
		now := s.now()
		for _, kind := range kinds {
			// A rejoin frees the slot it fills.
			if replace != "" {
				break
			}
			if err := auth.CheckIdentityLimit(ctx, tx, u.ID, kind); err != nil {
				return err
			}
		}
		count, err := tx.CountUnusedEnrollTokens(ctx, u.ID, now.UnixMilli())
		if err != nil {
			return err
		}
		if count+len(kinds) > maxUnusedEnrollTokens {
			return store.ErrLimit
		}
		for _, kind := range kinds {
			var token string
			var rec store.EnrollToken
			var err error
			if replace != "" {
				token, rec, err = auth.CreateRejoinToken(ctx, tx, u.ID, kind, replace, auth.DefaultEnrollTTL, now)
			} else {
				token, rec, err = auth.CreateEnrollToken(ctx, tx, u.ID, kind, auth.DefaultEnrollTTL, now)
			}
			if err != nil {
				return err
			}
			tokens = append(tokens, token)
			expires = rec.ExpiresAt
		}
		return nil
	})
	if errors.Is(err, auth.ErrNoSuchIdentity) {
		return nil, connect.NewError(connect.CodeNotFound, errors.New("the identity to replace was not found"))
	}
	if errors.Is(err, auth.ErrIdentityLimit) {
		return nil, connect.NewError(connect.CodeResourceExhausted, errors.New("live identity limit reached for the requested roles"))
	}
	if errors.Is(err, store.ErrLimit) {
		return nil, connect.NewError(connect.CodeResourceExhausted, fmt.Errorf("at most %d unused enrollment tokens", maxUnusedEnrollTokens))
	}
	if err != nil {
		return nil, s.internal(ctx, "create enrollment link", err)
	}
	return connect.NewResponse(&circusv1.CreateEnrollLinkResponse{
		Link: s.publicURL + "/join#" + strings.Join(tokens, "."), ExpiresUnixMs: expires, ServerVersion: s.version,
	}), nil
}

// ListWorkers lists the caller's workers that are not deleted, by name.
// Online comes from the live worker links, as ListDevices' does from the
// daemon links; local_devices are the caller's devices on the same
// machine, none while it is duplicated.
func (s *Service) ListWorkers(ctx context.Context, _ *connect.Request[circusv1.ListWorkersRequest]) (*connect.Response[circusv1.ListWorkersResponse], error) {
	u, err := user(ctx)
	if err != nil {
		return nil, err
	}
	workers, err := s.st.ListIdentities(ctx, store.KindWorker, u.ID)
	if err != nil {
		return nil, s.internal(ctx, "list workers", err)
	}
	devices, err := s.st.ListIdentities(ctx, store.KindDevice, u.ID)
	if err != nil {
		return nil, s.internal(ctx, "list devices", err)
	}
	online, err := s.onlineWorkers(ctx, u.ID)
	if err != nil {
		return nil, s.internal(ctx, "online workers", err)
	}
	agents, err := s.st.ListUserWorkerAgents(ctx, u.ID)
	if err != nil {
		return nil, s.internal(ctx, "list worker agents", err)
	}
	byWorker := make(map[string][]store.WorkerAgent)
	for _, a := range agents {
		byWorker[a.WorkerID] = append(byWorker[a.WorkerID], a)
	}
	machines, err := s.machines(ctx, u.ID)
	if err != nil {
		return nil, s.internal(ctx, "machine updates", err)
	}
	view := s.machineView(u.ID, devices)
	out := &circusv1.ListWorkersResponse{Workers: make([]*circusv1.Worker, 0, len(workers))}
	for _, w := range workers {
		out.Workers = append(out.Workers, s.workerMessage(w, online[w.ID], view, byWorker[w.ID], machines[w.MachineID]))
	}
	return connect.NewResponse(out), nil
}

// workerMessage is the worker as ListWorkers shows it, with its agents
// (ordered by AgentKind) and its machine's update.
func (s *Service) workerMessage(w store.Identity, online bool, view machineView, agents []store.WorkerAgent, mach updates.Machine) *circusv1.Worker {
	lastSeen := max(w.LastConnectedAt, w.LastDisconnectedAt)
	if online {
		lastSeen = s.now().UnixMilli()
	}
	duplicate := view.duplicated[w.MachineID]
	// The devices whose sessions may run locally here: the scheduler's
	// local match (sessions.Hosts.OnMachine), on the worker's stored
	// machine id so that an offline worker still shows its devices; none
	// while the machine is duplicated.
	var local []string
	for _, d := range view.devices {
		if view.hosts.OnMachine(w.MachineID, sessions.Device{ID: d.ID, MachineID: d.MachineID}) {
			local = append(local, d.Name)
		}
	}
	problem, detail := dialStatus(w, online)
	out := &circusv1.Worker{
		WorkerId: w.ID, Name: w.Name, Online: online, LastSeenUnixMs: lastSeen,
		Os: w.OS, Arch: w.Arch, Hostname: w.Hostname, Version: w.ClientVersion, LocalDevices: local,
		Integrator: w.Integrator, UpdateVersion: s.offer(w, mach), Update: machineUpdateProto(mach.Update),
		MachineKey: w.MachineID, DialAddress: w.DialAddress, DialProblem: problem, DialDetail: detail,
		OsUser: w.OSUser, MachineDuplicate: duplicate,
	}
	for _, a := range agents {
		out.Agents = append(out.Agents, sessions.WorkerAgentProto(a))
	}
	return out
}

// oneWorker is the caller's worker w as ListWorkers shows it.
func (s *Service) oneWorker(ctx context.Context, userID string, w store.Identity) (*circusv1.Worker, error) {
	devices, err := s.st.ListIdentities(ctx, store.KindDevice, userID)
	if err != nil {
		return nil, s.internal(ctx, "list devices", err)
	}
	online, err := s.onlineWorkers(ctx, userID)
	if err != nil {
		return nil, s.internal(ctx, "online workers", err)
	}
	agents, err := s.st.ListWorkerAgents(ctx, w.ID)
	if err != nil {
		return nil, s.internal(ctx, "list worker agents", err)
	}
	machines, err := s.machines(ctx, userID)
	if err != nil {
		return nil, s.internal(ctx, "machine updates", err)
	}
	return s.workerMessage(w, online[w.ID], s.machineView(userID, devices), agents.Agents, machines[w.MachineID]), nil
}

// machineView is what a worker's machine facts are read from: the user's
// live links, the machine ids they show duplicated and the user's devices.
type machineView struct {
	hosts      sessions.Hosts
	duplicated map[string]bool
	devices    []store.Identity
}

func (s *Service) machineView(userID string, devices []store.Identity) machineView {
	h := s.hostsOf(userID)
	return machineView{hosts: h, duplicated: h.DuplicatedMachines(), devices: devices}
}

// hostsOf returns the user's live links (sessions.Hosts); none without a
// scheduler.
func (s *Service) hostsOf(userID string) sessions.Hosts {
	if s.hosts == nil {
		return sessions.Hosts{}
	}
	return s.hosts(userID)
}

// duplicatedMachines returns the user's machine ids that two live links
// report with different host boot ids (sessions.Hosts.Duplicated).
func (s *Service) duplicatedMachines(userID string) map[string]bool {
	return s.hostsOf(userID).DuplicatedMachines()
}

// machines returns the updates of the user's machines, by machine id;
// none without an update manager.
func (s *Service) machines(ctx context.Context, userID string) (map[string]updates.Machine, error) {
	if s.updates == nil {
		return map[string]updates.Machine{}, nil
	}
	return s.updates.Machines(ctx, userID)
}

// offer is the release offered on id's card, or "".
func (s *Service) offer(id store.Identity, mach updates.Machine) string {
	if s.updates == nil {
		return ""
	}
	return s.updates.Offer(id, mach)
}

func machineUpdateProto(u *store.MachineUpdate) *circusv1.MachineUpdate {
	if u == nil {
		return nil
	}
	state := circusv1.MachineUpdateState_MACHINE_UPDATE_STATE_RUNNING
	if u.State == store.MachineUpdateFailed {
		state = circusv1.MachineUpdateState_MACHINE_UPDATE_STATE_FAILED
	}
	var failure circusv1.MachineUpdateFailure
	switch u.Failure {
	case store.UpdateFailedCommand:
		failure = circusv1.MachineUpdateFailure_MACHINE_UPDATE_FAILURE_COMMAND
	case store.UpdateTimedOut:
		failure = circusv1.MachineUpdateFailure_MACHINE_UPDATE_FAILURE_TIMED_OUT
	case store.UpdateUnreachable:
		failure = circusv1.MachineUpdateFailure_MACHINE_UPDATE_FAILURE_UNREACHABLE
	}
	return &circusv1.MachineUpdate{TargetVersion: u.TargetVersion, State: state, Error: u.Error,
		StartedUnixMs: u.StartedAt, DeadlineUnixMs: u.DeadlineAt, Failure: failure}
}

// UpdateMachine updates the machine of one of the caller's devices or
// workers to the latest release (updates.Manager.Start) and returns its
// update.
func (s *Service) UpdateMachine(ctx context.Context, req *connect.Request[circusv1.UpdateMachineRequest]) (*connect.Response[circusv1.UpdateMachineResponse], error) {
	u, err := user(ctx)
	if err != nil {
		return nil, err
	}
	var kind store.PrincipalKind
	var field, id string
	switch v := req.Msg.GetIdentity().(type) {
	case *circusv1.UpdateMachineRequest_DeviceId:
		kind, field, id = store.KindDevice, "device_id", v.DeviceId
	case *circusv1.UpdateMachineRequest_WorkerId:
		kind, field, id = store.KindWorker, "worker_id", v.WorkerId
	default:
		return nil, invalidField("identity", "a device id or a worker id is required")
	}
	if store.CheckID(field, id) != nil {
		return nil, invalidField(field, "invalid id")
	}
	if s.updates == nil {
		return nil, connect.NewError(connect.CodeFailedPrecondition, errors.New("machine updates are not available"))
	}
	update, err := s.updates.Start(ctx, u.ID, kind, id)
	switch {
	case errors.Is(err, updates.ErrNotFound):
		return nil, connect.NewError(connect.CodeNotFound, fmt.Errorf("%s not found", auth.AdminNoun(kind)))
	case errors.Is(err, updates.ErrUnavailable):
		return nil, connect.NewError(connect.CodeFailedPrecondition, err)
	case err != nil:
		return nil, s.internal(ctx, "update machine", err)
	}
	return connect.NewResponse(&circusv1.UpdateMachineResponse{Update: machineUpdateProto(&update)}), nil
}

// DeleteDevice deletes one of the caller's devices with auth.RevokeByID,
// as `circus server device revoke` does.
func (s *Service) DeleteDevice(ctx context.Context, req *connect.Request[circusv1.DeleteDeviceRequest]) (*connect.Response[circusv1.DeleteDeviceResponse], error) {
	if err := s.deleteIdentity(ctx, store.KindDevice, "device_id", req.Msg.GetDeviceId()); err != nil {
		return nil, err
	}
	return connect.NewResponse(&circusv1.DeleteDeviceResponse{}), nil
}

// DeleteWorker deletes one of the caller's workers with auth.RevokeByID,
// as `circus server worker revoke` does.
func (s *Service) DeleteWorker(ctx context.Context, req *connect.Request[circusv1.DeleteWorkerRequest]) (*connect.Response[circusv1.DeleteWorkerResponse], error) {
	if err := s.deleteIdentity(ctx, store.KindWorker, "worker_id", req.Msg.GetWorkerId()); err != nil {
		return nil, err
	}
	return connect.NewResponse(&circusv1.DeleteWorkerResponse{}), nil
}

func (s *Service) deleteIdentity(ctx context.Context, kind store.PrincipalKind, field, id string) error {
	u, err := user(ctx)
	if err != nil {
		return err
	}
	if store.CheckID(field, id) != nil {
		return invalidField(field, "invalid id")
	}
	ident, n, err := auth.RevokeByID(ctx, s.st, kind, u.ID, id, s.now())
	if errors.Is(err, auth.ErrNoSuchIdentity) {
		return connect.NewError(connect.CodeNotFound, fmt.Errorf("%s not found", auth.AdminNoun(kind)))
	}
	if err != nil {
		return s.internal(ctx, "delete "+auth.AdminNoun(kind), err)
	}
	if s.revokeTunnelIdentity != nil {
		s.revokeTunnelIdentity(kind, id)
	}
	if kind == store.KindWorker {
		s.scheduler.WorkerRevoked(id)
	}
	if s.dialer != nil && ident.DialAddress != "" {
		s.dialer.Stop(kind, id)
		s.dialer.Revoke(ident)
	}
	s.logger.InfoContext(ctx, "identity deleted", "kind", kind, "principal_id", ident.ID, "name", ident.Name,
		"user_id", u.ID, "revoked_credentials", n)
	return nil
}

// SetWorkerGrant turns the integrator grant of one of the caller's
// workers on or off and returns the worker as ListWorkers shows it.
func (s *Service) SetWorkerGrant(ctx context.Context, req *connect.Request[circusv1.SetWorkerGrantRequest]) (*connect.Response[circusv1.SetWorkerGrantResponse], error) {
	u, err := user(ctx)
	if err != nil {
		return nil, err
	}
	id := req.Msg.GetWorkerId()
	if store.CheckID("worker id", id) != nil {
		return nil, invalidField("worker_id", "invalid worker id")
	}
	w, err := s.st.SetWorkerIntegrator(ctx, u.ID, id, req.Msg.GetIntegrator())
	if errors.Is(err, store.ErrNotFound) {
		return nil, connect.NewError(connect.CodeNotFound, errors.New("worker not found"))
	}
	if err != nil {
		return nil, s.internal(ctx, "set worker grant", err)
	}
	s.logger.InfoContext(ctx, "worker grant changed", "user_id", u.ID, "worker_id", w.ID, "integrator", w.Integrator)
	out, err := s.oneWorker(ctx, u.ID, w)
	if err != nil {
		return nil, err
	}
	return connect.NewResponse(&circusv1.SetWorkerGrantResponse{Worker: out}), nil
}

// SetWorkerAgent records the caller's wish to install or uninstall an agent
// on one of their workers and returns the worker. Installing wants the
// worker's reported target version. Every install request is counted (the
// wish's attempt grows), which the worker ignores while the agent is
// installed at that version or being installed; otherwise it cancels an
// uninstall the worker has not started, and has the worker try again after
// a failed install (a worker retries a FAILED install only for a newer
// attempt). Uninstalling is refused
// while the worker holds a live lease of a session that runs the agent; the
// check and the wish are one transaction, and AcquireLease reads the wish
// in its own, so no session of the agent is leased to the worker after it.
// A changed wish reaches the worker at once when it is online (the
// scheduler pushes AgentsWanted), else at its next Attach.
func (s *Service) SetWorkerAgent(ctx context.Context, req *connect.Request[circusv1.SetWorkerAgentRequest]) (*connect.Response[circusv1.SetWorkerAgentResponse], error) {
	u, err := user(ctx)
	if err != nil {
		return nil, err
	}
	id := req.Msg.GetWorkerId()
	if store.CheckID("worker id", id) != nil {
		return nil, invalidField("worker_id", "invalid worker id")
	}
	kind, ok := sessions.AgentKindFromProto(req.Msg.GetAgent())
	if !ok {
		return nil, invalidField("agent", "unknown agent")
	}
	install := req.Msg.GetInstall()
	var w store.Identity
	var changed bool
	var version string
	err = s.st.Tx(ctx, func(ctx context.Context, tx store.Ops) error {
		var err error
		w, err = tx.GetIdentity(ctx, store.KindWorker, id)
		if errors.Is(err, store.ErrNotFound) || (err == nil && (w.UserID != u.ID || w.DeletedAt != 0)) {
			return connect.NewError(connect.CodeNotFound, errors.New("worker not found"))
		}
		if err != nil {
			return err
		}
		agents, err := tx.ListWorkerAgents(ctx, id)
		if err != nil {
			return err
		}
		a, known := agents.Get(kind)
		reported := known && a.Status.State != ""
		if install {
			if agents.ReportedAt == 0 || (reported && a.Status.TargetVersion == "") {
				return connect.NewError(connect.CodeFailedPrecondition, errors.New("the worker has not reported its agents yet"))
			}
			if !reported {
				return invalidField("agent", "the worker does not support this agent")
			}
			version = a.Status.TargetVersion
			changed, err = tx.SetWorkerAgentWish(ctx, id, kind, true, version)
			return err
		}
		if agents.ReportedAt != 0 && !reported && !a.Wanted {
			return invalidField("agent", "the worker does not support this agent")
		}
		held, err := tx.HasAgentLease(ctx, id, kind, s.now().UnixMilli())
		if err != nil {
			return err
		}
		if held {
			return connect.NewError(connect.CodeFailedPrecondition, errors.New("a session running this agent holds a lease on the worker; stop it or wait until it is released"))
		}
		changed, err = tx.SetWorkerAgentWish(ctx, id, kind, false, "")
		return err
	})
	if err != nil {
		var ce *connect.Error
		if errors.As(err, &ce) {
			return nil, ce
		}
		return nil, s.internal(ctx, "set worker agent", err)
	}
	if changed {
		s.logger.InfoContext(ctx, "worker agent wish set", "user_id", u.ID, "worker_id", id, "agent", string(kind),
			"install", install, "version", version, "changed", changed)
		if err := s.scheduler.RefreshWorkerAgents(ctx, id); err != nil {
			// Stored; the scheduler keeps reading it in the background
			// with backoff, and the worker gets it at its next Attach at
			// the latest.
			s.logger.WarnContext(ctx, "pushing worker agent wishes failed; retrying", "worker_id", id, "error", err)
		}
	}
	out, err := s.oneWorker(ctx, u.ID, w)
	if err != nil {
		return nil, err
	}
	return connect.NewResponse(&circusv1.SetWorkerAgentResponse{Worker: out}), nil
}

// SetWorkerAgentProvider chooses the provider one of the caller's workers
// uses for an agent and returns the worker. The choice is stored whether
// or not the agent is installed, and applies from the next lease the
// worker acquires: leases it holds keep the provider they were acquired
// under. A changed choice re-evaluates the user's queued sessions.
func (s *Service) SetWorkerAgentProvider(ctx context.Context, req *connect.Request[circusv1.SetWorkerAgentProviderRequest]) (*connect.Response[circusv1.SetWorkerAgentProviderResponse], error) {
	u, err := user(ctx)
	if err != nil {
		return nil, err
	}
	id := req.Msg.GetWorkerId()
	if store.CheckID("worker id", id) != nil {
		return nil, invalidField("worker_id", "invalid worker id")
	}
	kind, ok := sessions.AgentKindFromProto(req.Msg.GetAgent())
	if !ok {
		return nil, invalidField("agent", "unknown agent kind")
	}
	providerID := req.Msg.GetProviderId()
	unknownProvider := fieldError(connect.CodeNotFound, "provider_id", "unknown provider")
	if store.CheckID("provider id", providerID) != nil {
		return nil, unknownProvider
	}
	var w store.Identity
	var changed bool
	err = s.st.Tx(ctx, func(ctx context.Context, tx store.Ops) error {
		var err error
		w, err = tx.GetIdentity(ctx, store.KindWorker, id)
		if errors.Is(err, store.ErrNotFound) || (err == nil && (w.UserID != u.ID || w.DeletedAt != 0)) {
			return connect.NewError(connect.CodeNotFound, errors.New("worker not found"))
		}
		if err != nil {
			return err
		}
		p, err := tx.GetProvider(ctx, u.ID, providerID, s.now().UnixMilli())
		if errors.Is(err, store.ErrNotFound) {
			return unknownProvider
		}
		if err != nil {
			return err
		}
		if string(p.Kind) != string(kind) {
			return invalidField("provider_id", "the provider is not one of this agent")
		}
		if p.CodexWorkerID != "" && p.CodexWorkerID != id {
			return connect.NewError(connect.CodeFailedPrecondition, errors.New("this Codex account is bound to another worker"))
		}
		changed, err = tx.SetWorkerAgentProvider(ctx, u.ID, id, kind, providerID)
		return err
	})
	if err != nil {
		var ce *connect.Error
		if errors.As(err, &ce) {
			return nil, ce
		}
		return nil, s.internal(ctx, "set worker agent provider", err)
	}
	if changed {
		s.logger.InfoContext(ctx, "worker agent provider set", "user_id", u.ID, "worker_id", id, "agent", string(kind),
			"provider_id", providerID)
		if err := s.scheduler.RefreshWorkerAgents(ctx, id); err != nil {
			// Stored; the scheduler keeps reading it in the background
			// with backoff.
			s.logger.WarnContext(ctx, "reading worker agents failed; retrying", "worker_id", id, "error", err)
		}
		s.scheduler.ProvidersChanged(u.ID)
	}
	out, err := s.oneWorker(ctx, u.ID, w)
	if err != nil {
		return nil, err
	}
	return connect.NewResponse(&circusv1.SetWorkerAgentProviderResponse{Worker: out}), nil
}
