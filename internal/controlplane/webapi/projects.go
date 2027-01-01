package webapi

import (
	"context"
	"crypto/sha256"
	"errors"
	"fmt"

	"connectrpc.com/connect"
	circusv1 "github.com/EricWvi/circus/gen/go/circus/v1"
	"github.com/EricWvi/circus/internal/controlplane/sessions"
	"github.com/EricWvi/circus/internal/store"
)

func protoProject(p store.Project) *circusv1.Project {
	out := &circusv1.Project{
		ProjectId: p.ID, Name: p.Name, LastUsedLocation: uint32(p.LastUsedLocation),
		CreatedAtUnixMs: p.CreatedAt, UpdatedAtUnixMs: p.UpdatedAt, RepoUrl: p.RepoURL, LedgerAndIssues: p.LedgerAndIssues, SetupScript: p.SetupScript,
	}
	for _, l := range p.Locations {
		loc := &circusv1.Project_Location{Device: l.DeviceName, Path: l.Path, DeviceRevoked: l.DeviceRevoked, LocationId: projectLocationID(p.ID, l)}
		if l.Path == "" {
			loc.EffectivePath = defaultDir(p.ID)
			if l.Workspace != nil {
				loc.Workspace = l.Workspace.Status()
			}
		}
		out.Locations = append(out.Locations, loc)
	}
	return out
}

// A binding is identified in the store by project, device and stored path.
func projectLocationID(projectID string, l store.ProjectLocation) string {
	digest := sha256.Sum256([]byte(projectID + "\x00" + l.DeviceID + "\x00" + l.Path))
	return fmt.Sprintf("%x", digest)
}

// defaultDir is the directory a location without a path resolves to on its
// device. It uses the project id, so renaming a project does not move it.
func defaultDir(projectID string) string { return store.DefaultWorkspacePath(projectID) }

// locationsField names a location's field in the request.
func locationsField(i int, field string) string { return fmt.Sprintf("locations[%d].%s", i, field) }

// resolveLocations checks the requested locations against u's devices and
// returns them with device ids and normalized paths (empty for a device's
// default directory). The first problem, in request order, is reported: a
// location's device before its path. No locations is fine.
func (s *Service) resolveLocations(ctx context.Context, u store.User, in []*circusv1.Project_Location) ([]store.ProjectLocation, error) {
	if len(in) > store.MaxProjectLocations {
		return nil, invalidField("locations", fmt.Sprintf("at most %d locations", store.MaxProjectLocations))
	}
	if len(in) == 0 {
		return []store.ProjectLocation{}, nil
	}
	list, err := s.st.ListIdentities(ctx, store.KindDevice, u.ID)
	if err != nil {
		return nil, s.internal(ctx, "list devices", err)
	}
	devices := make(map[string]store.Identity, len(list)) // by store.IdentityNameKey
	for _, d := range list {
		devices[store.IdentityNameKey(d.Name)] = d
	}
	out := make([]store.ProjectLocation, 0, len(in))
	seen := map[[2]string]bool{} // (device id, path); path "" is the default
	for i, l := range in {
		d, ok := devices[store.IdentityNameKey(l.GetDevice())]
		if len(l.GetDevice()) > maxDeviceNameBytes || !ok {
			return nil, invalidField(locationsField(i, "device"), "unknown device")
		}
		path, problem := checkPath(l.GetPath(), d.OS)
		if problem != "" {
			return nil, invalidField(locationsField(i, "path"), problem)
		}
		key := [2]string{d.ID, path}
		if seen[key] && path == "" {
			return nil, invalidField(locationsField(i, "path"), "duplicate default location for this device")
		}
		if seen[key] {
			return nil, invalidField(locationsField(i, "path"), "location is listed twice")
		}
		seen[key] = true
		out = append(out, store.ProjectLocation{DeviceID: d.ID, DeviceName: d.Name, Path: path})
	}
	return out, nil
}

// writeError maps the error of a project write.
func (s *Service) writeError(ctx context.Context, op string, err error) error {
	var de *store.LocationDeviceError
	switch {
	case errors.As(err, &de):
		// The device was revoked after the request was checked.
		return invalidField(locationsField(de.Index, "device"), "unknown device")
	case errors.Is(err, store.ErrExists):
		return fieldError(connect.CodeAlreadyExists, "name", "a project with this name already exists")
	case errors.Is(err, store.ErrLocationIndex):
		return invalidField("last_used_location", "last used location is out of range")
	case errors.Is(err, store.ErrProjectStale):
		return connect.NewError(connect.CodeAborted, errors.New("the project changed since it was read"))
	case errors.Is(err, store.ErrProjectBytes):
		return connect.NewError(connect.CodeResourceExhausted, fmt.Errorf("projects may hold at most %d bytes of names, repository URLs and paths", store.MaxProjectBytesPerUser))
	case errors.Is(err, store.ErrLimit):
		return connect.NewError(connect.CodeResourceExhausted, fmt.Errorf("at most %d projects", store.MaxProjectsPerUser))
	case errors.Is(err, store.ErrNotFound):
		return connect.NewError(connect.CodeNotFound, errProjectNotFound)
	}
	return s.internal(ctx, op, err)
}

// projectID checks a request's project id. An empty one is NOT_FOUND like
// any other unknown id.
func projectID(id string) error {
	if len(id) > maxProjectIDBytes {
		return invalidField("project_id", "project id is too long")
	}
	if id == "" {
		return connect.NewError(connect.CodeNotFound, errProjectNotFound)
	}
	return nil
}

func (s *Service) CreateProject(ctx context.Context, req *connect.Request[circusv1.CreateProjectRequest]) (*connect.Response[circusv1.CreateProjectResponse], error) {
	u, err := user(ctx)
	if err != nil {
		return nil, err
	}
	name, problem := checkName(req.Msg.GetName())
	if problem != "" {
		return nil, invalidField("name", problem)
	}
	repoURL, problem := checkRepoURL(req.Msg.GetRepoUrl())
	if problem != "" {
		return nil, invalidField("repo_url", problem)
	}
	locs, err := s.resolveLocations(ctx, u, req.Msg.GetLocations())
	if err != nil {
		return nil, err
	}
	id, err := newID()
	if err != nil {
		return nil, s.internal(ctx, "project id", err)
	}
	now := s.now().UnixMilli()
	p, err := s.st.CreateProject(ctx, store.Project{ID: id, UserID: u.ID, Name: name, Locations: locs, RepoURL: repoURL,
		CreatedAt: now, UpdatedAt: now})
	if err != nil {
		return nil, s.writeError(ctx, "create project", err)
	}
	return connect.NewResponse(&circusv1.CreateProjectResponse{Project: protoProject(p)}), nil
}

func (s *Service) ListProjects(ctx context.Context, _ *connect.Request[circusv1.ListProjectsRequest]) (*connect.Response[circusv1.ListProjectsResponse], error) {
	u, err := user(ctx)
	if err != nil {
		return nil, err
	}
	ps, err := s.st.ListProjects(ctx, u.ID)
	if err != nil {
		return nil, s.internal(ctx, "list projects", err)
	}
	out := &circusv1.ListProjectsResponse{Projects: make([]*circusv1.Project, 0, len(ps))}
	for _, p := range ps {
		out.Projects = append(out.Projects, protoProject(p))
	}
	return connect.NewResponse(out), nil
}

func (s *Service) GetProject(ctx context.Context, req *connect.Request[circusv1.GetProjectRequest]) (*connect.Response[circusv1.GetProjectResponse], error) {
	u, err := user(ctx)
	if err != nil {
		return nil, err
	}
	if err := projectID(req.Msg.GetProjectId()); err != nil {
		return nil, err
	}
	p, err := s.st.GetProject(ctx, u.ID, req.Msg.GetProjectId())
	if errors.Is(err, store.ErrNotFound) {
		return nil, connect.NewError(connect.CodeNotFound, errProjectNotFound)
	}
	if err != nil {
		return nil, s.internal(ctx, "get project", err)
	}
	return connect.NewResponse(&circusv1.GetProjectResponse{Project: protoProject(p)}), nil
}

func (s *Service) UpdateProject(ctx context.Context, req *connect.Request[circusv1.UpdateProjectRequest]) (*connect.Response[circusv1.UpdateProjectResponse], error) {
	u, err := user(ctx)
	if err != nil {
		return nil, err
	}
	m := req.Msg
	if err := projectID(m.GetProjectId()); err != nil {
		return nil, err
	}
	patch := store.ProjectPatch{UpdatedAt: s.now().UnixMilli(), LedgerAndIssues: m.LedgerAndIssues}
	if m.SetupScript != nil {
		if err := store.CheckSetupScript(*m.SetupScript); err != nil {
			return nil, invalidField("setup_script", err.Error())
		}
		patch.SetupScript = m.SetupScript
	}
	if m.Name != nil {
		name, problem := checkName(m.GetName())
		if problem != "" {
			return nil, invalidField("name", problem)
		}
		patch.Name = &name
	}
	if m.RepoUrl != nil {
		repoURL, problem := checkRepoURL(m.GetRepoUrl())
		if problem != "" {
			return nil, invalidField("repo_url", problem)
		}
		patch.RepoURL = &repoURL
	}
	if m.Locations != nil {
		if patch.Locations, err = s.resolveLocations(ctx, u, m.GetLocations().GetLocations()); err != nil {
			return nil, err
		}
	}
	if m.LastUsedLocation != nil {
		i := m.GetLastUsedLocation()
		if i >= store.MaxProjectLocations {
			return nil, invalidField("last_used_location", "last used location is out of range")
		}
		patch.LastUsedLocation = new(int(i))
	}
	if m.ExpectedUpdatedAtUnixMs != nil {
		patch.ExpectedUpdatedAt = new(m.GetExpectedUpdatedAtUnixMs())
	}
	p, err := s.st.UpdateProject(ctx, u.ID, m.GetProjectId(), patch)
	if err != nil {
		return nil, s.writeError(ctx, "update project", err)
	}
	return connect.NewResponse(&circusv1.UpdateProjectResponse{Project: protoProject(p)}), nil
}

// DeleteProject hides the project and its sessions in one transaction.
// The requested directory removals still return their per-device outcomes.
func (s *Service) DeleteProject(ctx context.Context, req *connect.Request[circusv1.DeleteProjectRequest]) (*connect.Response[circusv1.DeleteProjectResponse], error) {
	u, err := user(ctx)
	if err != nil {
		return nil, err
	}
	id, names := req.Msg.GetProjectId(), req.Msg.GetRemoveWorkspacesOn()
	if err := projectID(id); err != nil {
		return nil, err
	}
	if err := validateRemovalNames(names); err != nil {
		return nil, err
	}
	if _, err := s.st.GetProject(ctx, u.ID, id); err != nil {
		return nil, s.deleteProjectError(ctx, err)
	}
	if s.workspaces != nil {
		unpause := s.workspaces.PauseProject(id)
		defer unpause()
	}
	var project store.Project
	var ids []string
	held := make(map[string]bool)
	err = s.st.Tx(ctx, func(ctx context.Context, tx store.Ops) error {
		var err error
		project, err = tx.GetProject(ctx, u.ID, id)
		if err != nil {
			return err
		}
		if err := s.visitProjectSessions(ctx, tx, id, func(sess store.Session) error {
			ids = append(ids, sess.ID)
			if sess.KeepaliveHold() {
				held[sess.ID] = true
			}
			return nil
		}); err != nil {
			return err
		}
		return tx.MarkProjectDeleting(ctx, u.ID, id, s.now().UnixMilli())
	})
	if err != nil {
		return nil, s.deleteProjectError(ctx, err)
	}
	for _, id := range ids {
		s.sessionDeleting(id, held[id])
	}
	// Ask devices to stop the sessions' jobs before they remove directories.
	ctx = context.WithoutCancel(ctx)
	if s.stopJobs != nil {
		stopCtx, cancel := context.WithTimeout(ctx, sessions.StoreTimeout)
		for _, id := range ids {
			if err := s.stopJobs(stopCtx, u.ID, id); err != nil {
				s.logger.WarnContext(stopCtx, "stop device jobs before workspace removal", "session_id", id, "error", err)
			}
			if stopCtx.Err() != nil {
				break
			}
		}
		cancel()
	}
	out := &circusv1.DeleteProjectResponse{}
	if s.workspaces != nil {
		out.WorkspaceRemovals = s.workspaces.BeforeDelete(ctx, u.ID, id, names)
	} else {
		for _, name := range names {
			out.WorkspaceRemovals = append(out.WorkspaceRemovals, &circusv1.WorkspaceRemoval{
				Device: name, Outcome: circusv1.WorkspaceRemoval_OUTCOME_KEPT,
			})
		}
	}
	if err := s.notifyFoldersLeft(ctx, project, out.WorkspaceRemovals); err != nil {
		s.logger.WarnContext(ctx, "record project folders left", "project_id", id, "error", err)
	}
	return connect.NewResponse(out), nil
}

func (s *Service) visitProjectSessions(ctx context.Context, ops store.Ops, id string, visit func(store.Session) error) error {
	filter := store.SessionFilter{ProjectID: id, IncludeDeleting: true, IncludeDrafts: true, Now: s.now().UnixMilli(), Limit: store.MaxPageSize}
	for {
		page, err := ops.ListSessions(ctx, filter)
		if err != nil {
			return err
		}
		for _, sess := range page {
			if err := visit(sess); err != nil {
				return err
			}
		}
		if len(page) < filter.Limit {
			return nil
		}
		last := page[len(page)-1]
		filter.After = &store.SessionCursor{LastActivityAt: last.LastActivityAt, ID: last.ID}
	}
}

func (s *Service) deleteProjectError(ctx context.Context, err error) error {
	if ctx.Err() != nil {
		return s.internal(ctx, "delete project", err)
	}
	return s.writeError(ctx, "delete project", err)
}
