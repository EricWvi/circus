package terminal

import (
	"context"
	"errors"
	"regexp"
	"slices"

	"connectrpc.com/connect"
	pb "github.com/EricWvi/circus/gen/go/circus/v1"
	"github.com/EricWvi/circus/internal/auth"
	"github.com/EricWvi/circus/internal/controlplane/sessions"
	"github.com/EricWvi/circus/internal/store"
	"github.com/EricWvi/circus/internal/wire"
	"github.com/google/uuid"
	"google.golang.org/genproto/googleapis/rpc/errdetails"
)

func problem(code connect.Code, reason string) error {
	return failure(code, reason, reason)
}

func failure(code connect.Code, reason, msg string) error {
	err := connect.NewError(code, errors.New(msg))
	detail, _ := connect.NewErrorDetail(&errdetails.ErrorInfo{Domain: "circus", Reason: reason})
	err.AddDetail(detail)
	return err
}

func validSize(c, r uint32) bool { return c >= 2 && c <= 1000 && r >= 1 && r <= 500 }

var requestID = regexp.MustCompile("^[A-Za-z0-9_-]{0,64}$")

func (r *Registry) CreateTerminal(ctx context.Context, req *connect.Request[pb.CreateTerminalRequest]) (*connect.Response[pb.CreateTerminalResponse], error) {
	u, ok := auth.WebUser(ctx)
	if !ok {
		return nil, problem(connect.CodeUnauthenticated, "UNAUTHENTICATED")
	}
	q := req.Msg
	if !validSize(q.Cols, q.Rows) || !requestID.MatchString(q.ClientRequestId) {
		return nil, problem(connect.CodeInvalidArgument, "INVALID_ARGUMENT")
	}
	r.admission.RLock()
	op, t, err := r.open(ctx, u.ID, q)
	r.admission.RUnlock()
	if err != nil {
		return nil, err
	}
	if op != nil {
		select {
		case <-ctx.Done():
			return nil, ctx.Err()
		case <-op.done:
		}
		if op.err != nil {
			return nil, op.err
		}
		if op.result == nil {
			return nil, problem(connect.CodeUnavailable, "TERMINAL_DEVICE_OFFLINE")
		}
		if op.result.Error != "" {
			return nil, failure(connect.CodeUnavailable, "TERMINAL_START_FAILED", op.result.Error)
		}
		t = op.result.Terminal
	}
	return connect.NewResponse(&pb.CreateTerminalResponse{Terminal: t}), nil
}

func (r *Registry) mainSession(ctx context.Context, user, id string, now int64) (store.Session, error) {
	sess, err := r.st.GetSessionIncludingDraft(ctx, id, now)
	if err != nil && !errors.Is(err, store.ErrNotFound) {
		return store.Session{}, problem(connect.CodeInternal, "INTERNAL")
	}
	if err != nil || sess.UserID != user || sess.Deleting {
		return store.Session{}, problem(connect.CodeNotFound, "NOT_FOUND")
	}
	if sess.ParentSessionID != "" {
		return store.Session{}, problem(connect.CodeInvalidArgument, "TERMINAL_MAIN_SESSION_ONLY")
	}
	return sess, nil
}

// Reserve a slot before sending the order. Concurrent retries share its result.
func (r *Registry) open(ctx context.Context, user string, q *pb.CreateTerminalRequest) (*operation, *pb.Terminal, error) {
	if !wire.ValidSessionFilePath(q.Directory, false) {
		return nil, nil, problem(connect.CodeInvalidArgument, "FILES_INVALID_PATH")
	}
	now := r.clock.Now().UnixMilli()
	sess, err := r.mainSession(ctx, user, q.SessionId, now)
	if err != nil {
		return nil, nil, err
	}
	if sess.ArchivedAt != 0 {
		return nil, nil, problem(connect.CodeFailedPrecondition, "TERMINAL_SESSION_ARCHIVED")
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	count := 0
	for _, e := range r.live {
		if e.info.SessionId == sess.ID {
			if e.request != "" && e.request == q.ClientRequestId {
				return nil, e.info, nil
			}
			count++
		}
	}
	for _, op := range r.pending {
		if e := op.opening; e != nil && e.info.SessionId == sess.ID {
			if e.request != "" && e.request == q.ClientRequestId {
				return op, nil, nil
			}
			count++
		}
	}
	if count >= 8 {
		return nil, nil, problem(connect.CodeFailedPrecondition, "TERMINAL_LIMIT")
	}
	d := r.devices[sess.DeviceID]
	offline := problem(connect.CodeUnavailable, "TERMINAL_DEVICE_OFFLINE")
	if d == nil || d.user != user || d.boot == "" {
		return nil, nil, offline
	}
	id := uuid.Must(uuid.NewV7()).String()
	if sess.Draft {
		id = draftTerminalPrefix(sess) + id
	}
	t := &pb.Terminal{TerminalId: id, SessionId: sess.ID, Cols: q.Cols, Rows: q.Rows, CreatedAtUnixMs: now}
	op := &operation{device: d.id, opening: &entry{user: user, device: d.id, boot: d.boot, info: t, request: q.ClientRequestId}, done: make(chan struct{})}
	r.pending[id] = op
	r.mu.Unlock()
	cwd, err := r.directory(ctx, sess)
	r.mu.Lock()
	if r.devices[d.id] != d || r.pending[id] != op {
		return nil, nil, offline
	}
	if err == nil {
		o := &pb.TerminalOpen{Cwd: cwd, Directory: q.Directory, Record: &pb.TerminalRecord{Terminal: t, ClientRequestId: q.ClientRequestId}}
		if !d.send(&pb.DaemonDownlink{Payload: &pb.DaemonDownlink_TerminalOpen{TerminalOpen: o}}) {
			err = offline
		}
	}
	if err != nil {
		delete(r.pending, id)
		op.err = err
		close(op.done)
		return nil, nil, err
	}
	return op, nil, nil
}

func (r *Registry) CheckTerminalBusy(ctx context.Context, req *connect.Request[pb.CheckTerminalBusyRequest]) (*connect.Response[pb.CheckTerminalBusyResponse], error) {
	u, ok := auth.WebUser(ctx)
	if !ok {
		return nil, problem(connect.CodeUnauthenticated, "UNAUTHENTICATED")
	}
	result, err := r.checkBusy(ctx, u.ID, req.Msg)
	if err != nil {
		return nil, err
	}
	return connect.NewResponse(result), nil
}

func (r *Registry) checkBusy(ctx context.Context, user string, q *pb.CheckTerminalBusyRequest) (*pb.CheckTerminalBusyResponse, error) {
	sess, err := r.mainSession(ctx, user, q.SessionId, r.clock.Now().UnixMilli())
	if err != nil {
		return nil, err
	}
	resp := &pb.CheckTerminalBusyResponse{}
	r.mu.Lock()
	defer r.mu.Unlock()
	matches := func(id string) bool {
		e := r.live[id]
		return e != nil && e.user == user && e.device == sess.DeviceID && e.info.SessionId == sess.ID
	}
	// A session has at most eight live terminals. Never send unrelated
	// IDs to the device or expose extra IDs from the device's reply.
	check := &pb.CheckTerminalBusyRequest{SessionId: sess.ID}
	for _, id := range q.TerminalIds {
		if matches(id) && !slices.Contains(check.TerminalIds, id) {
			check.TerminalIds = append(check.TerminalIds, id)
		}
	}
	if len(check.TerminalIds) == 0 {
		return resp, nil
	}
	key := uuid.NewString()
	order := &pb.TerminalCheck{RequestId: key, Check: check}
	d := r.devices[sess.DeviceID]
	if d == nil || d.user != user || !d.send(&pb.DaemonDownlink{Payload: &pb.DaemonDownlink_TerminalCheck{TerminalCheck: order}}) {
		resp.UnknownTerminalIds = check.TerminalIds
		return resp, nil
	}
	// This operation has no closeID. A disconnect wakes the caller without
	// marking any terminal for closure or removing it from the registry.
	op := &operation{device: d.id, done: make(chan struct{})}
	r.pending[key] = op
	r.mu.Unlock()
	select {
	case <-ctx.Done():
		r.mu.Lock()
		delete(r.pending, key)
		return nil, ctx.Err()
	case <-op.done:
		r.mu.Lock()
	}
	for _, id := range check.TerminalIds {
		if !matches(id) {
			continue
		}
		if op.result == nil {
			resp.UnknownTerminalIds = append(resp.UnknownTerminalIds, id)
		} else if slices.Contains(op.result.BusyTerminalIds, id) {
			resp.BusyTerminalIds = append(resp.BusyTerminalIds, id)
		}
	}
	return resp, nil
}

func (r *Registry) CloseTerminal(ctx context.Context, req *connect.Request[pb.CloseTerminalRequest]) (*connect.Response[pb.CloseTerminalResponse], error) {
	u, ok := auth.WebUser(ctx)
	if !ok {
		return nil, problem(connect.CodeUnauthenticated, "UNAUTHENTICATED")
	}
	id := req.Msg.TerminalId
	resp := connect.NewResponse(&pb.CloseTerminalResponse{})
	r.mu.Lock()
	e := r.live[id]
	if e == nil || e.user != u.ID {
		r.mu.Unlock()
		return resp, nil
	}
	key := uuid.NewString()
	if !r.devices[e.device].stop(id, key, req.Msg.Force) {
		r.closing[id] = e.device
		r.remove(e, pb.TerminalClosed_REASON_CLOSED, 0)
		r.mu.Unlock()
		return resp, nil
	}
	op := &operation{device: e.device, closeID: id, done: make(chan struct{})}
	r.pending[key] = op
	r.mu.Unlock()
	select {
	case <-ctx.Done():
		return nil, ctx.Err()
	case <-op.done:
	}
	if op.result == nil {
		return nil, problem(connect.CodeUnavailable, "TERMINAL_DEVICE_OFFLINE")
	}
	if op.result.Busy {
		return nil, problem(connect.CodeFailedPrecondition, "TERMINAL_BUSY")
	}
	return resp, nil
}

func (r *Registry) directory(ctx context.Context, sess store.Session) (string, error) {
	cwd, ready := sessions.ReadyDirectory(ctx, r.st, sess)
	if !ready {
		return "", problem(connect.CodeFailedPrecondition, "TERMINAL_FOLDER_NOT_READY")
	}
	return cwd, nil
}
