package webapi

import (
	"context"
	"errors"
	"time"

	"connectrpc.com/connect"

	pb "github.com/EricWvi/circus/gen/go/circus/v1"
	"github.com/EricWvi/circus/internal/auth"
	"github.com/EricWvi/circus/internal/controlplane/machinedial"
	"github.com/EricWvi/circus/internal/store"
)

const connectRoleTimeout = 15 * time.Second

type listenRole struct {
	kind    store.PrincipalKind
	role    pb.Role
	field   string
	address string
}

func (s *Service) ConnectMachine(ctx context.Context, req *connect.Request[pb.ConnectMachineRequest]) (*connect.Response[pb.ConnectMachineResponse], error) {
	u, err := user(ctx)
	if err != nil {
		return nil, err
	}
	msg := req.Msg
	role := msg.GetRole()
	daemon := role == pb.EnrollRole_ENROLL_ROLE_DAEMON || role == pb.EnrollRole_ENROLL_ROLE_BOTH
	worker := role == pb.EnrollRole_ENROLL_ROLE_WORKER || role == pb.EnrollRole_ENROLL_ROLE_BOTH
	if !daemon && !worker {
		return nil, invalidField("role", "role must be daemon, worker or both")
	}
	if msg.GetPairingToken() == "" {
		return nil, invalidField("pairing_token", "pairing token is required")
	}
	replace := msg.GetReplaceId()
	if replace != "" {
		if store.CheckID("replace id", replace) != nil {
			return nil, invalidField("replace_id", "invalid identity id")
		}
		if daemon && worker {
			return nil, invalidField("role", "a rejoin replaces one role")
		}
		if msg.GetName() != "" {
			return nil, invalidField("name", "a rejoin keeps the replaced identity's name")
		}
	} else if msg.GetName() != "" {
		if err := auth.ValidateName(msg.GetName()); err != nil {
			return nil, invalidField("name", err.Error())
		}
	}

	var roles []listenRole
	for _, input := range []struct {
		requested bool
		listenRole
	}{
		{daemon, listenRole{store.KindDevice, pb.Role_ROLE_DAEMON, "daemon_address", msg.GetDaemonAddress()}},
		{worker, listenRole{store.KindWorker, pb.Role_ROLE_WORKER, "worker_address", msg.GetWorkerAddress()}},
	} {
		r := input.listenRole
		if !input.requested {
			if r.address != "" {
				return nil, invalidField(r.field, "address supplied for an unrequested role")
			}
			continue
		}
		r.address, err = machinedial.Address(r.address)
		if err != nil {
			return nil, invalidField(r.field, err.Error())
		}
		roles = append(roles, r)
	}
	if s.dialer == nil || s.secrets == nil {
		return nil, connect.NewError(connect.CodeFailedPrecondition, errors.New("listen mode is unavailable"))
	}
	if replace != "" {
		if _, err := auth.CheckReplacement(ctx, s.st, roles[0].kind, u.ID, replace, "", s.rejoinOnline); err != nil {
			return nil, s.listenEnrollError(ctx, err)
		}
	} else {
		// Check every requested role before Pair can change either machine credential.
		for _, r := range roles {
			if err := auth.CheckIdentityLimit(ctx, s.st, u.ID, r.kind); err != nil {
				return nil, s.listenEnrollError(ctx, err)
			}
		}
	}

	out := &pb.ConnectMachineResponse{}
	for _, r := range roles {
		result, err := s.connectRole(ctx, u.ID, r, msg)
		if err != nil {
			return nil, err
		}
		if r.kind == store.KindDevice {
			out.Daemon = result
		} else {
			out.Worker = result
		}
	}
	return connect.NewResponse(out), nil
}

func (s *Service) connectRole(ctx context.Context, userID string, r listenRole, msg *pb.ConnectMachineRequest) (*pb.ConnectResult, error) {
	attempt, cancel := context.WithTimeout(ctx, connectRoleTimeout)
	defer cancel()
	credentials, err := auth.NewEnrollmentCredentials()
	if err != nil {
		return nil, s.internal(ctx, "generate listener credentials", err)
	}
	sealed, err := s.secrets.SealDialToken(credentials.PrincipalID, credentials.Token)
	if err != nil {
		return nil, s.internal(ctx, "seal listener credential", err)
	}

	facts, problem := s.dialer.Pair(attempt, r.address, msg.GetPairingToken(), &pb.PairRequest{
		Role: r.role, PrincipalId: credentials.PrincipalID, LongTermToken: credentials.Token,
	})
	if facts == nil {
		return &pb.ConnectResult{Problem: problem.Problem, Detail: problem.Detail}, nil
	}
	en, err := auth.EnrollListening(attempt, s.st, auth.EnrollRequest{
		Kind: r.kind, Name: msg.GetName(), Hostname: facts.GetHostname(), MachineID: facts.GetMachineId(),
		OS: facts.GetOs(), Arch: facts.GetArch(), ClientVersion: facts.GetClientVersion(),
		OSUser: facts.GetOsUser(), HostBootID: facts.GetHostBootId(), Presence: s.rejoinOnline,
	}, userID, msg.GetReplaceId(), credentials, r.address, sealed, s.now())
	switch {
	case errors.Is(err, auth.ErrNameTaken):
		return &pb.ConnectResult{Problem: pb.DialProblem_DIAL_PROBLEM_NAME_TAKEN, Detail: err.Error()}, nil
	case errors.Is(err, auth.ErrInvalidRequest):
		return &pb.ConnectResult{Problem: pb.DialProblem_DIAL_PROBLEM_NOT_CIRCUS, Detail: err.Error()}, nil
	case attempt.Err() == context.DeadlineExceeded && err != nil:
		return &pb.ConnectResult{Problem: pb.DialProblem_DIAL_PROBLEM_TIMEOUT, Detail: attempt.Err().Error()}, nil
	case err != nil:
		return nil, s.listenEnrollError(ctx, err)
	}
	for _, old := range en.Replaced {
		if s.revokeTunnelIdentity != nil {
			s.revokeTunnelIdentity(old.Kind, old.ID)
		}
		if old.Kind == store.KindWorker {
			s.scheduler.WorkerRevoked(old.ID)
		}
		s.dialer.Stop(old.Kind, old.ID)
	}

	out := &pb.ConnectResult{Id: en.Identity.ID, Name: en.Identity.Name}
	// Enrollment committed. Start the loop even if the browser gave up.
	startup, stop := context.WithTimeout(context.WithoutCancel(ctx), connectRoleTimeout)
	first, err := s.dialer.Connect(startup, r.kind, out.Id)
	stop()
	if err != nil {
		s.logger.WarnContext(ctx, "start listener dial", "principal_id", out.Id, "error", err)
		out.Problem, out.Detail = pb.DialProblem_DIAL_PROBLEM_UNREACHABLE, "could not start the dial loop"
		return out, nil
	}
	select {
	case o, ok := <-first:
		if !ok {
			out.Problem, out.Detail = pb.DialProblem_DIAL_PROBLEM_UNREACHABLE, "dial loop stopped"
		} else {
			out.Problem, out.Detail = o.Problem, o.Detail
		}
	case <-attempt.Done():
		out.Problem, out.Detail = pb.DialProblem_DIAL_PROBLEM_TIMEOUT, attempt.Err().Error()
	}
	return out, nil
}

func (s *Service) listenEnrollError(ctx context.Context, err error) error {
	switch {
	case errors.Is(err, auth.ErrReplaceGone):
		return fieldError(connect.CodeNotFound, "replace_id", err.Error())
	case errors.Is(err, auth.ErrReplaceOnline):
		return fieldError(connect.CodeFailedPrecondition, "replace_id", err.Error())
	case errors.Is(err, auth.ErrStillRunning), errors.Is(err, auth.ErrDuplicateMachine), errors.Is(err, auth.ErrMachineHasIdentity):
		return connect.NewError(connect.CodeFailedPrecondition, err)
	case errors.Is(err, auth.ErrIdentityLimit):
		return connect.NewError(connect.CodeResourceExhausted, err)
	default:
		return s.internal(ctx, "enroll listening identity", err)
	}
}

func (s *Service) SetDialAddress(ctx context.Context, req *connect.Request[pb.SetDialAddressRequest]) (*connect.Response[pb.SetDialAddressResponse], error) {
	u, err := user(ctx)
	if err != nil {
		return nil, err
	}
	device, worker := req.Msg.GetDeviceId(), req.Msg.GetWorkerId()
	if (device == "") == (worker == "") {
		return nil, invalidField("device_id", "specify exactly one device_id or worker_id")
	}
	kind, field, id := store.KindDevice, "device_id", device
	if worker != "" {
		kind, field, id = store.KindWorker, "worker_id", worker
	}
	if store.CheckID(field, id) != nil {
		return nil, invalidField(field, "invalid id")
	}
	address, err := machinedial.Address(req.Msg.GetAddress())
	if err != nil {
		return nil, invalidField("address", err.Error())
	}
	if s.dialer == nil {
		return nil, connect.NewError(connect.CodeFailedPrecondition, errors.New("listen mode is unavailable"))
	}
	switch err := s.dialer.SetAddress(ctx, kind, u.ID, id, address); {
	case errors.Is(err, store.ErrNotFound):
		return nil, fieldError(connect.CodeNotFound, field, auth.AdminNoun(kind)+" not found")
	case errors.Is(err, machinedial.ErrNotListening):
		return nil, fieldError(connect.CodeFailedPrecondition, field, err.Error())
	case err != nil:
		return nil, s.internal(ctx, "set dial address", err)
	}
	return connect.NewResponse(&pb.SetDialAddressResponse{}), nil
}

func dialStatus(id store.Identity, online bool) (pb.DialProblem, string) {
	if online || id.DialAddress == "" {
		return pb.DialProblem_DIAL_PROBLEM_UNSPECIFIED, ""
	}
	return pb.DialProblem(id.DialProblem), id.DialDetail
}

// GetServerVersion reports the build version as CreateEnrollLink does.
func (s *Service) GetServerVersion(ctx context.Context, req *connect.Request[pb.GetServerVersionRequest]) (*connect.Response[pb.GetServerVersionResponse], error) {
	if _, err := user(ctx); err != nil {
		return nil, err
	}
	return connect.NewResponse(&pb.GetServerVersionResponse{ServerVersion: s.version}), nil
}
