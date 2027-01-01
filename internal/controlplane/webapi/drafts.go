package webapi

import (
	"context"
	"errors"
	"fmt"

	"connectrpc.com/connect"
	pb "github.com/EricWvi/circus/gen/go/circus/v1"
	"github.com/EricWvi/circus/internal/controlplane/sessions"
	"github.com/EricWvi/circus/internal/store"
	"github.com/google/uuid"
)

// TerminalRegistry serializes changes to a draft with terminal admission.
type TerminalRegistry interface {
	LockAdmission() func()
	CanExpireDraft(sessionID, deviceID string) bool
	End(string, pb.TerminalClosed_Reason)
	EndLocked(string, pb.TerminalClosed_Reason)
}

func sessionLocation(ctx context.Context, tx store.Ops, p store.Project, requested *uint32) (int, store.Identity, error) {
	if len(p.Locations) == 0 {
		return 0, store.Identity{}, fieldError(connect.CodeFailedPrecondition, "location_index", "the project has no locations")
	}
	index := min(p.LastUsedLocation, len(p.Locations)-1)
	if requested != nil {
		if *requested >= uint32(len(p.Locations)) {
			return 0, store.Identity{}, invalidField("location_index", "location index is out of range")
		}
		index = int(*requested)
	}
	// A replacement device with the same name cannot take over this binding.
	device, err := tx.GetIdentity(ctx, store.KindDevice, p.Locations[index].DeviceID)
	if err != nil && !errors.Is(err, store.ErrNotFound) {
		return 0, store.Identity{}, err
	}
	if err != nil || device.DeletedAt != 0 || device.UserID != p.UserID {
		return 0, store.Identity{}, fieldError(connect.CodeFailedPrecondition, "location_index", "the location's device is not one of your devices")
	}
	return index, device, nil
}

// Locations can be reordered or replaced while the draft is open.
func sameLocation(sess store.Session, l store.ProjectLocation) bool {
	return sess.DeviceID == l.DeviceID && sess.Workspace == (l.Path == "") && (sess.Workspace || sess.StartDirectory == l.Path)
}

type sessionWorkspace struct {
	row     store.Workspace
	created bool
}

func prepareDirectory(ctx context.Context, tx store.Ops, sess *store.Session, l store.ProjectLocation, now int64) (sessionWorkspace, error) {
	sess.DeviceID, sess.Workspace, sess.StartDirectory = l.DeviceID, l.Path == "", l.Path
	var w sessionWorkspace
	if !sess.Workspace {
		return w, nil
	}
	id, err := newID()
	if err != nil {
		return w, err
	}
	w.row, w.created, err = tx.EnsureWorkspace(ctx, store.Workspace{ID: id, UserID: sess.UserID, ProjectID: sess.ProjectID, DeviceID: l.DeviceID, CreatedAt: now})
	sess.StartDirectory = defaultDir(sess.ProjectID)
	if w.row.State == store.WorkspaceReady {
		sess.StartDirectory = w.row.Path
	}
	return w, err
}

// The session must already reference the workspace for transition notices.
func (w sessionWorkspace) finish(ctx context.Context, tx store.Ops, sess store.Session, now int64, moved bool) (store.WorkspaceChange, error) {
	change, err := retryWorkspace(ctx, tx, w.row, now)
	// A retry already recorded the pending state for every session at the
	// destination, including the draft. Otherwise a move must replace the
	// previous location's status even if the destination has no workspace.
	if err != nil || change.Applied || (!w.created && !moved) {
		return change, err
	}
	event := store.EventInput{Kind: store.EventKindWorkspace, Boundary: true}
	if sess.Workspace {
		event.At, event.Payload = w.row.UpdatedAt, w.row.EventPayload()
	} else {
		event.At, event.Payload = now, []byte(`{"state":"none"}`)
	}
	ev, err := tx.AppendEvents(ctx, sess.ID, nil, []store.EventInput{event}, store.DefaultMaxViewBytes)
	if err != nil {
		return change, err
	}
	change.Notices = []store.WorkspaceNotice{{SessionID: sess.ID, Draft: sess.Draft, Seq: ev.Seqs[0]}}
	return change, nil
}

func (s *Service) GetDraftSession(ctx context.Context, req *connect.Request[pb.GetDraftSessionRequest]) (*connect.Response[pb.GetDraftSessionResponse], error) {
	u, err := user(ctx)
	if err != nil {
		return nil, err
	}
	id := req.Msg.GetProjectId()
	if err := projectID(id); err != nil {
		return nil, err
	}
	out := &pb.GetDraftSessionResponse{}
	err = s.st.Tx(ctx, func(ctx context.Context, tx store.Ops) error {
		if _, err := tx.GetProject(ctx, u.ID, id); err != nil {
			return err
		}
		draft, err := tx.GetDraftSession(ctx, u.ID, id, s.now().UnixMilli())
		if errors.Is(err, store.ErrNotFound) {
			return nil
		}
		if err != nil {
			return err
		}
		out.Session, err = s.fullSession(ctx, tx, draft)
		return err
	})
	if err != nil {
		return nil, s.sessionError(ctx, "get draft session", err)
	}
	return connect.NewResponse(out), nil
}

func (s *Service) CreateDraftSession(ctx context.Context, req *connect.Request[pb.CreateDraftSessionRequest]) (*connect.Response[pb.CreateDraftSessionResponse], error) {
	u, err := user(ctx)
	if err != nil {
		return nil, err
	}
	m := req.Msg
	if err := projectID(m.GetProjectId()); err != nil {
		return nil, err
	}
	if problem := checkSessionModel(m.GetModel()); problem != "" {
		return nil, invalidField("model", problem)
	}
	out := &pb.CreateDraftSessionResponse{}
	var change store.WorkspaceChange
	err = s.st.Tx(ctx, func(ctx context.Context, tx store.Ops) error {
		now := s.now().UnixMilli()
		p, err := tx.GetProject(ctx, u.ID, m.GetProjectId())
		if err != nil {
			return err
		}
		draft, err := tx.GetDraftSession(ctx, u.ID, p.ID, now)
		if err == nil {
			out.Existing = true
			out.Session, err = s.fullSession(ctx, tx, draft)
			return err
		}
		if !errors.Is(err, store.ErrNotFound) {
			return err
		}
		index, _, err := sessionLocation(ctx, tx, p, m.LocationIndex)
		if err != nil {
			return err
		}
		id, err := newID()
		if err != nil {
			return err
		}
		draft = store.Session{Draft: true, ID: id, UserID: u.ID, ProjectID: p.ID, ClaudeSessionID: uuid.NewString(), Model: m.GetModel(), CreatedAt: now}
		change, err = s.placeDraft(ctx, tx, &draft, p, index, true, now)
		if err != nil {
			return err
		}
		out.Session, err = s.fullSession(ctx, tx, draft)
		return err
	})
	if errors.Is(err, store.ErrLimit) {
		return nil, connect.NewError(connect.CodeResourceExhausted, fmt.Errorf("at most %d sessions", store.DefaultMaxSessionsPerUser))
	}
	if err != nil {
		return nil, s.sessionError(ctx, "create draft session", err)
	}
	s.workspaceCommitted(change)
	return connect.NewResponse(out), nil
}

func (s *Service) MoveDraftSession(ctx context.Context, req *connect.Request[pb.MoveDraftSessionRequest]) (*connect.Response[pb.MoveDraftSessionResponse], error) {
	u, err := user(ctx)
	if err != nil {
		return nil, err
	}
	id := req.Msg.GetSessionId()
	if err := sessionIDArg(id); err != nil {
		return nil, err
	}
	if req.Msg.LocationIndex == nil {
		return nil, invalidField("location_index", "location index is required")
	}
	var change store.WorkspaceChange
	out := &pb.MoveDraftSessionResponse{}
	if s.terminals != nil {
		release := s.terminals.LockAdmission()
		defer release()
	}
	err = s.st.Tx(ctx, func(ctx context.Context, tx store.Ops) error {
		now := s.now().UnixMilli()
		draft, err := tx.GetSessionIncludingDraft(ctx, id, now)
		if err != nil {
			return err
		}
		p, err := tx.GetProject(ctx, u.ID, draft.ProjectID)
		if err != nil {
			return err
		}
		if !draft.Draft {
			return connect.NewError(connect.CodeFailedPrecondition, errors.New("the session is not a draft"))
		}
		index, _, err := sessionLocation(ctx, tx, p, req.Msg.LocationIndex)
		if err != nil {
			return err
		}
		if !sameLocation(draft, p.Locations[index]) {
			if s.terminals != nil {
				s.terminals.EndLocked(id, pb.TerminalClosed_REASON_SESSION_MOVED)
			}
			change, err = s.placeDraft(ctx, tx, &draft, p, index, false, now)
			if err != nil {
				return err
			}
		}
		out.Session, err = s.fullSession(ctx, tx, draft)
		return err
	})
	if err != nil {
		return nil, s.sessionError(ctx, "move draft session", err)
	}
	s.workspaceCommitted(change)
	return connect.NewResponse(out), nil
}

func (s *Service) placeDraft(ctx context.Context, tx store.Ops, draft *store.Session, p store.Project, index int, create bool, now int64) (store.WorkspaceChange, error) {
	var change store.WorkspaceChange
	ps, err := tx.ListProviders(ctx, p.UserID, now)
	if err != nil {
		return change, err
	}
	models := agentModelReports(ps, nil)
	if create {
		draft.Agent = modelKind(models, draft.Model)
		if draft.Agent == "" {
			return change, invalidField("model", "no worker has reported this model")
		}
	}
	l := p.Locations[index]
	placements, err := s.scheduler.PreviewSessionPlacements(ctx, tx, p.UserID, l.DeviceID, ps, []sessions.AgentModel{{Kind: draft.Agent, Model: draft.Model}}, now)
	if err != nil {
		return change, err
	}
	placement := placements[0]
	draft.Local, draft.LocationIndex = placement.Local, uint32(index)
	workspace, err := prepareDirectory(ctx, tx, draft, l, now)
	if err != nil {
		return change, err
	}
	if create {
		draft.Effort = startEffort(models, draft.Agent, draft.Model, "", placement.ProviderID, placement.WorkerID)
		res, err := tx.CreateSession(ctx, *draft, store.DefaultMaxSessionsPerUser)
		if err != nil {
			return change, err
		}
		*draft = res.Session
	} else {
		*draft, err = tx.MoveDraftSession(ctx, *draft, now)
		if err != nil {
			return change, err
		}
	}
	return workspace.finish(ctx, tx, *draft, now, !create)
}
