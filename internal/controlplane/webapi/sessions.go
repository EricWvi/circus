package webapi

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"slices"
	"strconv"
	"strings"
	"unicode/utf8"

	"connectrpc.com/connect"
	circusv1 "github.com/EricWvi/circus/gen/go/circus/v1"
	"github.com/EricWvi/circus/internal/controlplane/ledgersnaps"
	"github.com/EricWvi/circus/internal/controlplane/questions"
	"github.com/EricWvi/circus/internal/controlplane/sessions"
	"github.com/EricWvi/circus/internal/ledger"
	"github.com/EricWvi/circus/internal/prompts"
	"github.com/EricWvi/circus/internal/store"
	"github.com/google/uuid"
	"google.golang.org/genproto/googleapis/rpc/errdetails"
)

// Reason of the INVALID_ARGUMENT refusal on attachment_ids when the
// attachments' metadata would make the message's event too large.
const attachmentsTooLong = "ATTACHMENTS_TOO_LONG"

// Session API bounds.
const (
	// defaultSessionPage and maxSessionPage are ListSessions' page sizes.
	defaultSessionPage = 100
	maxSessionPage     = 1000
)

// approvalMsgPrefix starts the client message id of the input an approval
// creates (the store's naming); SendMessage reserves it.
const approvalMsgPrefix = "approval:"

// Fixed refusals of the session API.
var (
	errSessionNotFound  = errors.New("session not found")
	errApprovalNotFound = errors.New("approval not found")
	errSessionReadOnly  = errors.New("the session is read-only")
)

// sessionIDArg checks a request's session id. An empty one is NOT_FOUND
// like any other unknown id.
func sessionIDArg(id string) error {
	if len(id) > store.MaxIDBytes {
		return invalidField("session_id", "session id is too long")
	}
	if id == "" {
		return connect.NewError(connect.CodeNotFound, errSessionNotFound)
	}
	return nil
}

// ownSession returns an ordinary session in a project of u, else
// NOT_FOUND: the sessions of other users' projects do not exist for u. Run
// it with the same ops (store or tx) as the write it authorizes.
func ownSession(ctx context.Context, ops store.Ops, u store.User, id string, now int64) (store.Session, error) {
	sess, err := ops.GetSession(ctx, id, now)
	if err != nil {
		return store.Session{}, err
	}
	return checkSessionOwner(ctx, ops, u, sess)
}

func ownSessionIncludingDraft(ctx context.Context, ops store.Ops, u store.User, id string, now int64) (store.Session, error) {
	sess, err := ops.GetSessionIncludingDraft(ctx, id, now)
	if err != nil {
		return store.Session{}, err
	}
	return checkSessionOwner(ctx, ops, u, sess)
}

func checkSessionOwner(ctx context.Context, ops store.Ops, u store.User, sess store.Session) (store.Session, error) {
	if _, err := ops.GetProject(ctx, u.ID, sess.ProjectID); err != nil {
		return store.Session{}, err
	}
	return sess, nil
}

// SendMessage and UpdateSession distinguish a draft from a missing session.
func sessionForWrite(ctx context.Context, ops store.Ops, u store.User, id string, now int64) (store.Session, error) {
	sess, err := ownSessionIncludingDraft(ctx, ops, u, id, now)
	if err == nil && sess.Draft {
		return store.Session{}, store.ErrDraft
	}
	return sess, err
}

// sessionError maps the error of a session operation: a connect error
// returned from inside a transaction passes through; store errors get fixed
// messages, never the store's text.
func (s *Service) sessionError(ctx context.Context, op string, err error) error {
	var ce *connect.Error
	if errors.As(err, &ce) {
		return ce
	}
	if ctx.Err() != nil {
		return s.internal(ctx, op, err)
	}
	switch {
	case errors.Is(err, store.ErrNotFound):
		return connect.NewError(connect.CodeNotFound, errSessionNotFound)
	case errors.Is(err, store.ErrDraft):
		return connect.NewError(connect.CodeFailedPrecondition, errors.New("the session is a draft"))
	case errors.Is(err, store.ErrReadOnly):
		return connect.NewError(connect.CodeFailedPrecondition, errSessionReadOnly)
	}
	return s.internal(ctx, op, err)
}

func protoState(st store.SessionState) circusv1.Session_State {
	switch st {
	case store.SessionIdle:
		return circusv1.Session_STATE_IDLE
	case store.SessionQueued:
		return circusv1.Session_STATE_QUEUED
	case store.SessionRunning:
		return circusv1.Session_STATE_RUNNING
	case store.SessionReadOnly:
		return circusv1.Session_STATE_READ_ONLY
	case store.SessionBroken:
		return circusv1.Session_STATE_BROKEN
	}
	return circusv1.Session_STATE_UNSPECIFIED
}

func protoOutcome(o store.TurnOutcome) circusv1.TurnOutcome {
	switch o {
	case store.TurnCompleted:
		return circusv1.TurnOutcome_TURN_OUTCOME_COMPLETED
	case store.TurnInterrupted:
		return circusv1.TurnOutcome_TURN_OUTCOME_INTERRUPTED
	case store.TurnError:
		return circusv1.TurnOutcome_TURN_OUTCOME_ERROR
	case store.TurnStopped:
		return circusv1.TurnOutcome_TURN_OUTCOME_STOPPED
	}
	return circusv1.TurnOutcome_TURN_OUTCOME_UNSPECIFIED
}

// deviceNames resolves device ids to names, deleted devices included, once
// per id.
type deviceNames struct {
	ops   store.Ops
	names map[string]string
}

func newDeviceNames(ops store.Ops) *deviceNames {
	return &deviceNames{ops: ops, names: map[string]string{}}
}

func (d *deviceNames) name(ctx context.Context, id string) (string, error) {
	if n, ok := d.names[id]; ok {
		return n, nil
	}
	idn, err := d.ops.GetIdentity(ctx, store.KindDevice, id)
	if errors.Is(err, store.ErrNotFound) {
		err = nil
	}
	if err != nil {
		return "", err
	}
	d.names[id] = idn.Name
	return idn.Name, nil
}

// listSession is the Session of ListSessions: without config. A queued
// session carries the scheduler's queue reason; every session, whether its
// lease holder is disconnected and its lease's provider.
func (s *Service) listSession(sess store.Session) *circusv1.Session {
	out := &circusv1.Session{
		SessionId: sess.ID, Draft: sess.Draft, State: protoState(sess.State), LastTurnOutcome: protoOutcome(sess.LastTurnOutcome),
		TurnCount: uint64(max(sess.TurnCount, 0)), CreatedAtUnixMs: sess.CreatedAt,
		ViewTruncated: sess.ViewTruncated, PinnedWorkerId: sess.PinnedWorkerID, ProjectId: sess.ProjectID,
		Title: sess.Title, LastActivityAtUnixMs: sess.LastActivityAt,
		PendingApprovalCount: sess.PendingApprovalCount, PendingAsyncQuestionCount: sess.PendingAsyncQuestionCount,
		ArchivedAtUnixMs: sess.ArchivedAt, Orchestrator: sess.Orchestrator,
		Keepalive: sess.Keepalive, Cache: sessions.ProtoCache(sess.Cache),
		Unread: sess.Unread, ReadSeq: uint64(sess.ReadSeq),
		WorkerDisconnectedAtUnixMs: s.scheduler.WorkerDisconnectedAt(sess.ID),
		LeaseProviderId:            sess.LeaseProviderID,
		LeaseWorkerId:              sess.LeaseWorkerID,
		Name:                       sess.Name, ParentSessionId: sess.ParentSessionID, Agent: sessions.ProtoAgentInfo(sess),
	}
	if sess.State == store.SessionQueued {
		reason, resetsAt := s.scheduler.QueueStatus(sess.ID)
		if reason == circusv1.QueueReason_QUEUE_REASON_DEVICE_OFFLINE {
			out.QueueReason = reason
		} else if sess.StorageStage.Cold() {
			out.QueueReason = circusv1.QueueReason_QUEUE_REASON_RESTORING
		} else if reason != circusv1.QueueReason_QUEUE_REASON_RESTORING {
			out.QueueReason, out.QueueResetsAtUnixMs = reason, resetsAt
		}
	}
	return out
}

// fullSession is the Session of GetSession and the writes: with config,
// whose working directories are the main thread's current ones.
func (s *Service) fullSession(ctx context.Context, ops store.Ops, sess store.Session) (*circusv1.Session, error) {
	out := s.listSession(sess)
	status, err := readSessionWorkspace(ctx, ops, sess)
	if err != nil {
		return nil, err
	}
	out.Workspace = status
	switch l, err := ops.GetSessionLedger(ctx, sess.ID); {
	case err == nil:
		out.Ledger = ledgersnaps.Status(l)
	case !errors.Is(err, store.ErrNotFound):
		return nil, err
	}
	out.Config, err = sessionConfig(ctx, newDeviceNames(ops), sess)
	return out, err
}

func sessionConfig(ctx context.Context, names *deviceNames, sess store.Session) (*circusv1.SessionConfig, error) {
	device, err := names.name(ctx, sess.DeviceID)
	if err != nil {
		return nil, err
	}
	cwd, err := sessions.StartDirectory(ctx, names.ops, sess)
	if err != nil {
		return nil, err
	}
	return &circusv1.SessionConfig{Device: device, Cwd: cwd, Model: sess.Model, PermissionMode: sess.PermissionMode, Local: sess.Local,
		Agent: sessions.AgentKindProto(sess.Agent), Effort: sess.Effort, Speed: sess.Speed, EffectivePermissionMode: sess.EffectivePermissionMode, EffectiveSpeed: sess.EffectiveSpeed}, nil
}

// protoEvent converts a stored view event. Kinds are the proto names
// without KIND_; an unknown one is KIND_UNSPECIFIED.
func protoEvent(e store.SessionEvent) *circusv1.SessionEvent {
	payload := string(e.Payload)
	if !utf8.ValidString(payload) {
		payload = strings.ToValidUTF8(payload, "�")
	}
	return &circusv1.SessionEvent{
		Seq: uint64(e.Seq), TsUnixMs: e.At, Kind: circusv1.SessionEvent_Kind(circusv1.SessionEvent_Kind_value["KIND_"+e.Kind]),
		PayloadJson: payload, Truncated: e.Truncated,
	}
}

func kindName(k circusv1.SessionEvent_Kind) string {
	return strings.TrimPrefix(k.String(), "KIND_")
}

// encodePayload encodes a control-plane view event's payload as JSON
// without HTML escaping, so "<", ">" and "&" take one byte each.
func encodePayload(payload any) ([]byte, error) {
	var b bytes.Buffer
	enc := json.NewEncoder(&b)
	enc.SetEscapeHTML(false)
	if err := enc.Encode(payload); err != nil {
		return nil, err
	}
	return bytes.TrimSuffix(b.Bytes(), []byte("\n")), nil
}

// appendEvent records one control-plane view event and returns its seq, 0
// when the view no longer stores it (a full view keeps boundaries only).
func appendEvent(ctx context.Context, tx store.Ops, sessionID string, kind circusv1.SessionEvent_Kind, payload any, at int64, boundary bool) (int64, error) {
	body, err := encodePayload(payload)
	if err != nil {
		return 0, err
	}
	res, err := tx.AppendEvents(ctx, sessionID, nil, []store.EventInput{{Kind: kindName(kind), Payload: body, At: at, Boundary: boundary}}, store.DefaultMaxViewBytes)
	if err != nil {
		return 0, err
	}
	return res.Seqs[0], nil
}

// Payloads of the view events the control plane records itself.
type (
	messageAttachment struct {
		ID        string            `json:"id"`
		Name      string            `json:"name"`
		Kind      store.LibraryKind `json:"kind"`
		Size      int64             `json:"size_bytes"`
		Version   uint32            `json:"version"`
		Source    string            `json:"source"`
		FileCount int               `json:"file_count"`
	}
	userEventPayload struct {
		Attachments []messageAttachment `json:"attachments,omitempty"`
		InputID     string              `json:"input_id"`
		ClientMsgID string              `json:"client_msg_id"`
		Priority    string              `json:"priority"`
		Text        string              `json:"text"`
	}
)

func (s *Service) CreateSession(ctx context.Context, req *connect.Request[circusv1.CreateSessionRequest]) (*connect.Response[circusv1.CreateSessionResponse], error) {
	u, err := user(ctx)
	if err != nil {
		return nil, err
	}
	m := req.Msg
	if err := projectID(m.GetProjectId()); err != nil {
		return nil, err
	}
	cfg := m.GetConfig()
	switch {
	case m.GetClientRequestId() == "":
		return nil, invalidField("client_request_id", "client request id is required")
	case len(m.GetClientRequestId()) > store.MaxIDBytes:
		return nil, invalidField("client_request_id", "client request id is too long")
	case cfg.GetDevice() != "":
		return nil, invalidField("config.device", "the device comes from the project location")
	case cfg.GetCwd() != "":
		return nil, invalidField("config.cwd", "the working directory comes from the project location")
	case checkSessionModel(cfg.GetModel()) != "":
		return nil, invalidField("config.model", checkSessionModel(cfg.GetModel()))
	case cfg.GetLocal():
		return nil, invalidField("config.local", "local mode is decided by the server")
	case len(m.GetPinnedWorkerId()) > store.MaxIDBytes:
		return nil, invalidField("pinned_worker_id", "worker id is too long")
	}
	now := s.now().UnixMilli()
	var out *circusv1.Session
	var workspaceChange store.WorkspaceChange
	// created is the session this call created; zero for a replay.
	var created store.Session
	const requestConflict = "this client request id was used for a different session"
	attempt := func(ctx context.Context, tx store.Ops) error {
		workspaceChange = store.WorkspaceChange{}
		created = store.Session{}
		p, err := tx.GetProject(ctx, u.ID, m.GetProjectId())
		if errors.Is(err, store.ErrNotFound) {
			return connect.NewError(connect.CodeNotFound, errProjectNotFound)
		}
		if err != nil {
			return err
		}
		// A replay returns the session as GetSession does, its lease
		// (lease_provider_id) judged on the scheduler's clock.
		old, err := tx.GetSessionByClientRequestID(ctx, p.ID, m.GetClientRequestId(), s.scheduler.Now().UnixMilli())
		switch {
		case err == nil:
			// A retry must not depend on a subsequent catalog change.
			effort := cfg.GetEffort()
			if effort == "" {
				effort = old.InitialEffort
			}
			if (m.DraftSessionId != nil && m.GetDraftSessionId() != old.ID) || !old.MatchesCreate(m.LocationIndex, m.GetPinnedWorkerId(), cfg.GetModel(), effort, cfg.GetPermissionMode(), cfg.GetSpeed()) ||
				old.Orchestrator != m.GetOrchestrator() ||
				(cfg.GetAgent() != circusv1.AgentKind_AGENT_KIND_UNSPECIFIED && cfg.GetAgent() != sessions.AgentKindProto(old.Agent)) {
				return fieldError(connect.CodeAlreadyExists, "client_request_id", requestConflict)
			}
			out, err = s.fullSession(ctx, tx, old)
			return err
		case !errors.Is(err, store.ErrNotFound):
			return err
		}
		var draft store.Session
		if m.DraftSessionId != nil {
			draft, err = tx.GetDraftSession(ctx, u.ID, p.ID, now)
			if err != nil {
				return err
			}
			if draft.ID != m.GetDraftSessionId() {
				return store.ErrNotFound
			}
		}
		index, device, err := sessionLocation(ctx, tx, p, m.LocationIndex)
		if err != nil {
			return err
		}
		l := p.Locations[index]
		if draft.Draft && !sameLocation(draft, l) {
			return fieldError(connect.CodeFailedPrecondition, "location_index", "move the draft to this location first")
		}
		ps, err := tx.ListProviders(ctx, u.ID, now)
		if err != nil {
			return err
		}
		models := agentModelReports(ps, nil)
		agent := modelKind(models, cfg.GetModel())
		models = assignedReports(models, m.GetPinnedWorkerId())
		switch {
		case agent == "":
			return invalidField("config.model", "no worker has reported this model")
		case cfg.GetAgent() != circusv1.AgentKind_AGENT_KIND_UNSPECIFIED && cfg.GetAgent() != sessions.AgentKindProto(agent):
			return invalidField("config.agent", "the agent does not match the model")
		case store.DefaultSpeed(cfg.GetSpeed()) != store.StandardSpeed && !offersSelection(models, agent, cfg.GetModel(), "", cfg.GetSpeed()):
			return invalidField("config.speed", "speed is unavailable for this model")
		case cfg.GetEffort() != "" && !offersSelection(models, agent, cfg.GetModel(), cfg.GetEffort(), cfg.GetSpeed()):
			return invalidField("config.effort", "effort is unavailable for this model")
		case agent == store.AgentCodex && m.GetPinnedWorkerId() != "":
			return invalidField("pinned_worker_id", "Codex sessions cannot pin a worker")
		}
		if problem := checkPermissionMode(agent, cfg.GetPermissionMode()); problem != "" {
			return invalidField("config.permission_mode", problem)
		}
		pin := m.GetPinnedWorkerId()
		var placement sessions.SessionPlacement
		if pin != "" {
			placement.Local, err = pinnedWorkerLocal(ctx, tx, s.hostsOf(u.ID), pin, device)
			if err != nil {
				return err
			}
		} else {
			placements, err := s.scheduler.PreviewSessionPlacements(ctx, tx, u.ID, l.DeviceID, ps,
				[]sessions.AgentModel{{Kind: agent, Model: cfg.GetModel(), Effort: cfg.GetEffort(), Speed: cfg.GetSpeed()}}, now)
			if err != nil {
				return err
			}
			placement = placements[0]
		}
		effort := cfg.GetEffort()
		if effort == "" {
			effort = startEffort(models, agent, cfg.GetModel(), cfg.GetSpeed(), placement.ProviderID, placement.WorkerID)
		}
		id, cliID := draft.ID, draft.ClaudeSessionID
		if !draft.Draft {
			cliID = uuid.NewString()
			id, err = newID()
			if err != nil {
				return err
			}
		}
		sess := store.Session{
			ID: id, UserID: u.ID, ProjectID: p.ID, ClaudeSessionID: cliID, State: store.SessionIdle,
			ClientRequestID: m.GetClientRequestId(), LocationIndex: uint32(index),
			Model: cfg.GetModel(), Effort: effort, PermissionMode: cfg.GetPermissionMode(),
			PinnedWorkerID: pin, Local: placement.Local, Agent: agent, Speed: cfg.GetSpeed(), Orchestrator: m.GetOrchestrator(),
			CreatedAt: now, UpdatedAt: now, LastActivityAt: now,
		}
		workspace, err := prepareDirectory(ctx, tx, &sess, l, now)
		if err != nil {
			return err
		}
		var res store.SessionCreated
		if draft.Draft {
			res, err = tx.PromoteDraftSession(ctx, sess)
		} else {
			res, err = tx.CreateSession(ctx, sess, store.DefaultMaxSessionsPerUser)
		}
		if err != nil {
			return err
		}
		if res.Created && s.snapshots != nil {
			if res.Session.Issues {
				head, err := tx.GetLedgerHead(ctx, p.ID)
				if err != nil {
					return err
				}
				if err := tx.CreateSessionLedger(ctx, ledgersnaps.NewSessionLedger(res.Session, head)); err != nil {
					return err
				}
			}
			if s.memory != nil {
				if err := tx.CreateSessionLedger(ctx, ledgersnaps.NewSessionLedger(res.Session, "", store.MemoryKind)); err != nil {
					return err
				}
			}
			if res.Session, err = tx.GetSession(ctx, id, now); err != nil {
				return err
			}
		}
		if res.Created {
			created = res.Session
			workspaceChange, err = workspace.finish(ctx, tx, res.Session, now, false)
			if err != nil {
				return err
			}
			if _, err := tx.UpdateProject(ctx, u.ID, p.ID, store.ProjectPatch{LastUsedLocation: &index, UpdatedAt: now}); err != nil {
				return err
			}
		}
		out, err = s.fullSession(ctx, tx, res.Session)
		return err
	}
	err = s.st.Tx(ctx, attempt)
	if errors.Is(err, store.ErrExists) && ctx.Err() == nil {
		// A concurrent insert can win the unique key. Read the winner in a
		// new transaction so the lookup sees the committed session.
		err = s.st.Tx(ctx, attempt)
	}
	if err != nil {
		if ctx.Err() == nil {
			switch {
			case errors.Is(err, store.ErrExists):
				return nil, fieldError(connect.CodeAlreadyExists, "client_request_id", requestConflict)
			case errors.Is(err, store.ErrLimit):
				return nil, connect.NewError(connect.CodeResourceExhausted, fmt.Errorf("at most %d sessions", store.DefaultMaxSessionsPerUser))
			}
		}
		return nil, s.sessionError(ctx, "create session", err)
	}
	s.workspaceCommitted(workspaceChange)
	if c := created; c.ID != "" {
		if s.snapshots != nil {
			s.snapshots.Kick(c.ID)
		}
		s.logger.LogAttrs(ctx, slog.LevelInfo, "session created", slog.String("session_id", c.ID), slog.String("user_id", c.UserID),
			slog.String("project_id", c.ProjectID), slog.String("device_id", c.DeviceID), slog.String("pinned_worker_id", c.PinnedWorkerID),
			slog.Bool("local", c.Local), slog.String("effort", c.Effort))
	}
	return connect.NewResponse(&circusv1.CreateSessionResponse{Session: out}), nil
}

// pinnedWorkerLocal validates a client pin and reports whether the pinned
// worker runs on the device's machine by the scheduler's local rule
// (sessions.Hosts.OnMachine: the device's machine, not duplicated); the
// worker may be offline.
func pinnedWorkerLocal(ctx context.Context, tx store.Ops, hosts sessions.Hosts, workerID string, device store.Identity) (bool, error) {
	worker, err := tx.GetIdentity(ctx, store.KindWorker, workerID)
	if err != nil && !errors.Is(err, store.ErrNotFound) {
		return false, err
	}
	if err != nil || worker.DeletedAt != 0 || worker.UserID != device.UserID {
		return false, invalidField("pinned_worker_id", "unknown worker")
	}
	return hosts.OnMachine(worker.MachineID, sessions.Device{ID: device.ID, MachineID: device.MachineID}), nil
}

func storePriority(p circusv1.InputPriority) (store.InputPriority, bool) {
	switch p {
	case circusv1.InputPriority_INPUT_PRIORITY_UNSPECIFIED, circusv1.InputPriority_INPUT_PRIORITY_NORMAL:
		return store.InputNormal, true
	case circusv1.InputPriority_INPUT_PRIORITY_NOW:
		return store.InputNow, true
	}
	return "", false
}

func assignedReports(models []reportedAgentModel, pin string) []reportedAgentModel {
	return slices.DeleteFunc(models, func(m reportedAgentModel) bool { return !m.assigned || pin != "" && m.workerID != pin })
}

// A live lease retains its provider even after assignment changes. Unleased
// sessions use current assignments and the same locality rule as scheduling.
func (s *Service) sessionReports(ctx context.Context, tx store.Ops, sess store.Session, models []reportedAgentModel) ([]reportedAgentModel, error) {
	if sess.LeaseProviderID != "" {
		return slices.DeleteFunc(models, func(m reportedAgentModel) bool {
			return m.providerID != sess.LeaseProviderID || m.workerID != sess.LeaseWorkerID
		}), nil
	}
	models = assignedReports(models, sess.PinnedWorkerID)
	if !sess.Local {
		return models, nil
	}
	device, err := tx.GetIdentity(ctx, store.KindDevice, sess.DeviceID)
	if err != nil && !errors.Is(err, store.ErrNotFound) {
		return nil, err
	}
	d := sessions.Device{ID: sess.DeviceID, MachineID: device.MachineID}
	hosts := s.hostsOf(sess.UserID)
	return slices.DeleteFunc(models, func(m reportedAgentModel) bool { return !hosts.Local(m.workerID, d) }), nil
}

func (s *Service) SendMessage(ctx context.Context, req *connect.Request[circusv1.SendMessageRequest]) (*connect.Response[circusv1.SendMessageResponse], error) {
	u, err := user(ctx)
	if err != nil {
		return nil, err
	}
	m := req.Msg
	if err := sessionIDArg(m.GetSessionId()); err != nil {
		return nil, err
	}
	switch {
	case m.GetClientMsgId() == "":
		return nil, invalidField("client_msg_id", "client message id is required")
	case len(m.GetClientMsgId()) > store.MaxIDBytes:
		return nil, invalidField("client_msg_id", "client message id is too long")
	case len(m.GetAttachmentIds()) > store.MaxMessageAttachments:
		return nil, invalidField("attachment_ids", "at most ten attachments")
	case jsTrim(m.GetText()) == "" && len(m.GetAttachmentIds()) == 0:
		return nil, invalidField("text", "enter a message")
	case len(m.GetText()) > store.MaxInputTextBytes:
		return nil, invalidField("text", "message is longer than 256 KiB")
	}
	if strings.HasPrefix(m.GetClientMsgId(), approvalMsgPrefix) {
		return nil, invalidField("client_msg_id", "client message ids starting with approval: are reserved")
	}
	if m.Model != nil {
		if problem := checkSessionModel(m.GetModel()); problem != "" {
			return nil, invalidField("model", problem)
		}
	}
	priority, ok := storePriority(m.GetPriority())
	if !ok {
		return nil, invalidField("priority", "unknown priority")
	}
	inputID, err := newID()
	if err != nil {
		return nil, s.internal(ctx, "input id", err)
	}
	// The INPUT_ACCEPTED view event carries the whole text: a message is accepted only
	// when that event's payload fits the view's payload cap, so the view
	// never stores a message without its text.
	userEvent := userEventPayload{InputID: inputID, ClientMsgID: m.GetClientMsgId(), Priority: string(priority), Text: m.GetText()}
	body, err := encodePayload(userEvent)
	if err != nil {
		return nil, s.internal(ctx, "encode message", err)
	}
	if len(body) > store.MaxEventPayloadBytes {
		return nil, invalidField("text", "message is too long for the conversation view")
	}
	var speedChanged bool
	var res store.InputSubmitted
	var seq int64
	err = s.st.Tx(ctx, func(ctx context.Context, tx store.Ops) error {
		// Judge the lease after acquiring the write lock.
		now := s.scheduler.Now().UnixMilli()
		sess, err := sessionForWrite(ctx, tx, u, m.GetSessionId(), now)
		if err != nil {
			return err
		}
		if sess.ParentSessionID != "" {
			return connect.NewError(connect.CodeFailedPrecondition, errors.New("only the main session can send messages to its agent"))
		}
		model, effort := sess.Model, sess.Effort
		if m.Model != nil {
			model = *m.Model
		}
		selection := m.Effort
		// A plain message leaves settings alone. A model selection without an
		// effort or an explicit reset selects the model's starting effort.
		reset := (m.Model != nil || selection != nil) && m.GetEffort() == ""
		if reset {
			effort = store.FallbackEffort
			selection = &effort
		} else if selection != nil {
			effort = *selection
			if !store.ValidAgentEffort(sess.Agent, effort) {
				return invalidField("effort", "invalid effort for this agent")
			}
		}
		codex := sess.Agent == store.AgentCodex
		checkKind := m.Model != nil && (!codex || model != sess.Model)
		checkEffort := sess.LeaseProviderID == "" && !reset && (model != sess.Model || effort != sess.Effort)
		var unsupportedEffort, unsupportedSpeed bool
		speed := sess.Speed
		if m.Speed != nil {
			speed = m.GetSpeed()
			if !store.ValidSpeed(sess.Agent, speed) {
				return invalidField("speed", "invalid speed")
			}
		}
		if checkKind || checkEffort || reset || m.Speed != nil {
			ps, err := tx.ListProviders(ctx, u.ID, now)
			if err != nil {
				return err
			}
			models := agentModelReports(ps, nil)
			if kind := modelKind(models, model); checkKind && kind != "" && kind != sess.Agent {
				return invalidField("model", "the model belongs to a different agent kind")
			}
			models, err = s.sessionReports(ctx, tx, sess, models)
			if err != nil {
				return err
			}
			requestedEffort := effort
			if reset {
				requestedEffort = ""
			}
			if speed != store.StandardSpeed && !offersSelection(models, sess.Agent, model, requestedEffort, speed) {
				if m.Speed != nil {
					unsupportedSpeed = true
				} else if model != sess.Model {
					speed = store.StandardSpeed
				}
			}
			if reset {
				provider, worker := sess.LeaseProviderID, sess.LeaseWorkerID
				if provider == "" {
					placements, err := s.scheduler.PreviewSessionPlacements(ctx, tx, u.ID, sess.DeviceID, ps,
						[]sessions.AgentModel{{Kind: sess.Agent, Model: model, Speed: speed}}, now)
					if err != nil {
						return err
					}
					provider, worker = placements[0].ProviderID, placements[0].WorkerID
				}
				effort = startEffort(models, sess.Agent, model, speed, provider, worker)
			}
			unsupportedEffort = checkEffort && !offersSelection(models, sess.Agent, model, effort, speed)
		}
		res, err = tx.SubmitInput(ctx, store.Input{
			InputID: inputID, SessionID: m.GetSessionId(), ClientMsgID: m.GetClientMsgId(), Kind: store.InputUser,
			AttachmentIDs: m.GetAttachmentIds(), Text: m.GetText(), Priority: priority, CreatedAt: now, Model: m.Model, Effort: selection, Speed: m.Speed,
		})
		if unsupportedSpeed && res.Created {
			return invalidField("speed", "speed is unavailable for this model")
		}
		if unsupportedEffort && res.Created {
			return invalidField("effort", "effort is unavailable for this model")
		}
		if err != nil {
			return err
		}
		if !res.Created {
			seq = res.Input.EventSeq
			return nil
		}

		speedChanged = sess.Speed != speed
		if speedChanged {
			sess.Speed, sess.EffectiveSpeed = speed, nil
			if sess.LeaseWorkerID == "" {
				sess.EffectiveSpeed = &sess.Speed
			}
			if err := tx.SaveSettings(ctx, sess); err != nil {
				return err
			}
		}
		if sess.ArchivedAt != 0 {
			if err := tx.SetSessionsArchived(ctx, u.ID, []string{sess.ID}, false, now); err != nil {
				return err
			}
		}
		for _, id := range m.GetAttachmentIds() {
			item, err := tx.GetAttachment(ctx, u.ID, sess.ID, id, 1)
			if err != nil {
				return err
			}
			userEvent.Attachments = append(userEvent.Attachments, messageAttachment{
				ID: id, Name: item.Name, Kind: item.Kind, Size: item.Size, Version: item.Version, Source: item.Source, FileCount: item.FileCount,
			})
		}
		if len(userEvent.Attachments) > 0 {
			body, err := encodePayload(userEvent)
			if err != nil {
				return err
			}
			if len(body) > store.MaxEventPayloadBytes {
				err := invalidField("attachment_ids", "attachment metadata makes the message too long for the conversation view")
				if detail, detailErr := connect.NewErrorDetail(&errdetails.ErrorInfo{Domain: errorDomain, Reason: attachmentsTooLong}); detailErr == nil {
					err.AddDetail(detail)
				}
				return err
			}
		}
		// The user's message enters the view with the input, so every
		// watcher sees it at once; its seq is the reply's event_seq.
		seq, err = appendEvent(ctx, tx, m.GetSessionId(), circusv1.SessionEvent_KIND_INPUT_ACCEPTED, userEvent, now, false)
		if err != nil {
			return err
		}
		return tx.SetInputEventSeq(ctx, m.GetSessionId(), res.Input.InputID, seq)
	})
	if err != nil {
		if ctx.Err() == nil {
			switch {
			case errors.Is(err, store.ErrInputAttachment):
				return nil, invalidField("attachment_ids", err.Error())
			case errors.Is(err, store.ErrAttachmentLimit):
				return nil, libraryLimitError("TOO_MANY_ATTACHMENTS", err)
			case errors.Is(err, store.ErrEffortNotOffered):
				return nil, invalidField("effort", "the lease's provider does not offer this effort for the model")
			case errors.Is(err, store.ErrModelNotOffered):
				return nil, fieldError(connect.CodeFailedPrecondition, "model", "the lease's provider does not offer this model")
			case errors.Is(err, store.ErrExists):
				return nil, fieldError(connect.CodeAlreadyExists, "client_msg_id", "this client message id was sent with other content")
			case errors.Is(err, store.ErrModelQueueFull):
				return nil, fieldError(connect.CodeResourceExhausted, "model", "select an offered model for the last input slot")
			case errors.Is(err, store.ErrLimit):
				return nil, connect.NewError(connect.CodeResourceExhausted, fmt.Errorf("at most %d messages may wait for delivery", store.MaxOpenInputs))
			}
		}
		return nil, s.sessionError(ctx, "send message", err)
	}
	if res.Created {
		s.bus.Durable(m.GetSessionId(), uint64(seq))
		reasons := []circusv1.WorkerEvent_Nudge_Reason{circusv1.WorkerEvent_Nudge_REASON_INPUT}
		if speedChanged {
			sessions.PublishSettings(s.bus, m.GetSessionId(), res.Session.LastActivityAt)
			reasons = append(reasons, circusv1.WorkerEvent_Nudge_REASON_SETTINGS)
		}
		if priority == store.InputNow && res.Session.State == store.SessionRunning {
			reasons = append(reasons, circusv1.WorkerEvent_Nudge_REASON_INTERRUPT)
		}
		s.waker.Wake(m.GetSessionId(), reasons...)
		if s.logger.Enabled(ctx, slog.LevelDebug) {
			s.logger.LogAttrs(ctx, slog.LevelDebug, "message accepted", slog.String("session_id", m.GetSessionId()),
				slog.String("input_id", res.Input.InputID), slog.String("priority", string(priority)), slog.Int("bytes", len(m.GetText())))
		}
	}
	return connect.NewResponse(&circusv1.SendMessageResponse{InputId: res.Input.InputID, EventSeq: uint64(seq)}), nil
}

// sessionCursor is ListSessions' page token: the keyset of the last
// session returned. Tampering only moves the caller within its own
// sessions.
func encodeCursor(c store.SessionCursor) string {
	return base64.RawURLEncoding.EncodeToString([]byte(strconv.FormatInt(c.LastActivityAt, 10) + "|" + c.ID))
}

func decodeCursor(token string) (*store.SessionCursor, bool) {
	if len(token) > 2*store.MaxIDBytes {
		return nil, false
	}
	raw, err := base64.RawURLEncoding.DecodeString(token)
	if err != nil {
		return nil, false
	}
	at, id, ok := strings.Cut(string(raw), "|")
	n, err := strconv.ParseInt(at, 10, 64)
	if !ok || err != nil || id == "" || len(id) > store.MaxIDBytes {
		return nil, false
	}
	return &store.SessionCursor{LastActivityAt: n, ID: id}, true
}

func (s *Service) ListSessions(ctx context.Context, req *connect.Request[circusv1.ListSessionsRequest]) (*connect.Response[circusv1.ListSessionsResponse], error) {
	u, err := user(ctx)
	if err != nil {
		return nil, err
	}
	m := req.Msg
	size := int(m.GetPageSize())
	switch {
	case size == 0:
		size = defaultSessionPage
	case size > maxSessionPage:
		return nil, invalidField("page_size", "page size is larger than 1000")
	}
	// Leases (lease_provider_id) are judged on the scheduler's clock.
	filter := store.SessionFilter{Now: s.scheduler.Now().UnixMilli(), MainOnly: true, Archived: new(m.GetArchived())}
	if id := m.GetParentSessionId(); id != "" {
		parent, err := ownSession(ctx, s.st, u, id, filter.Now)
		if err == nil && parent.ParentSessionID != "" {
			err = store.ErrNotFound
		}
		if err != nil {
			return nil, s.sessionError(ctx, "list agents", err)
		}
		filter.MainOnly, filter.ParentSessionID, filter.Archived = false, id, nil
	}
	if m.GetPageToken() != "" {
		var ok bool
		if filter.After, ok = decodeCursor(m.GetPageToken()); !ok {
			return nil, invalidField("page_token", "invalid page token")
		}
	}
	if pid := m.GetProjectId(); filter.ParentSessionID == "" && pid != "" {
		if len(pid) > maxProjectIDBytes {
			return nil, invalidField("project_id", "project id is too long")
		}
		if _, err := s.st.GetProject(ctx, u.ID, pid); err != nil {
			if errors.Is(err, store.ErrNotFound) {
				return nil, connect.NewError(connect.CodeNotFound, errProjectNotFound)
			}
			return nil, s.internal(ctx, "get project", err)
		}
		filter.ProjectID = pid
	} else {
		// Every project of the caller, in the store's order; never filtered
		// after paging.
		filter.WebUserID = u.ID
	}
	out := &circusv1.ListSessionsResponse{Sessions: []*circusv1.Session{}}
	statuses := make(map[[2]string]*circusv1.WorkspaceStatus)
	for len(out.Sessions) < size {
		filter.Limit = min(size-len(out.Sessions), store.MaxPageSize)
		rows, err := s.st.ListSessions(ctx, filter)
		if err != nil {
			return nil, s.internal(ctx, "list sessions", err)
		}
		ids := make([]string, 0, len(rows))
		for _, sess := range rows {
			ids = append(ids, sess.ID)
		}
		ledgers, err := s.st.ListSessionLedgerStatuses(ctx, ids)
		if err != nil {
			return nil, s.internal(ctx, "list session ledgers", err)
		}
		names := newDeviceNames(s.st)
		for _, sess := range rows {
			summary := s.listSession(sess)
			if filter.ParentSessionID != "" {
				summary.Config, err = sessionConfig(ctx, names, sess)
				if err != nil {
					return nil, s.internal(ctx, "list agent configs", err)
				}
			}
			if l, ok := ledgers[sess.ID]; ok {
				summary.Ledger = ledgersnaps.Status(l)
			}
			if sess.Workspace {
				key := [2]string{sess.ProjectID, sess.DeviceID}
				status, ok := statuses[key]
				if !ok {
					status, err = readSessionWorkspace(ctx, s.st, sess)
					if err != nil {
						return nil, s.internal(ctx, "list session workspaces", err)
					}
					statuses[key] = status
				}
				summary.Workspace = status
			}
			out.Sessions = append(out.Sessions, summary)
		}
		if len(rows) < filter.Limit {
			return connect.NewResponse(out), nil
		}
		last := rows[len(rows)-1]
		filter.After = &store.SessionCursor{LastActivityAt: last.LastActivityAt, ID: last.ID}
	}
	out.NextPageToken = encodeCursor(*filter.After)
	return connect.NewResponse(out), nil
}

func (s *Service) GetSession(ctx context.Context, req *connect.Request[circusv1.GetSessionRequest]) (*connect.Response[circusv1.Session], error) {
	u, err := user(ctx)
	if err != nil {
		return nil, err
	}
	if err := sessionIDArg(req.Msg.GetSessionId()); err != nil {
		return nil, err
	}
	var out *circusv1.Session
	err = s.st.Tx(ctx, func(ctx context.Context, tx store.Ops) error {
		// Leases (lease_provider_id) are judged on the scheduler's clock.
		sess, err := ownSessionIncludingDraft(ctx, tx, u, req.Msg.GetSessionId(), s.scheduler.Now().UnixMilli())
		if err != nil {
			return err
		}
		out, err = s.fullSession(ctx, tx, sess)
		return err
	})
	if err != nil {
		return nil, s.sessionError(ctx, "get session", err)
	}
	return connect.NewResponse(out), nil
}

func (s *Service) SetSessionsArchived(ctx context.Context, req *connect.Request[circusv1.SetSessionsArchivedRequest]) (*connect.Response[circusv1.SetSessionsArchivedResponse], error) {
	u, err := user(ctx)
	if err != nil {
		return nil, err
	}
	ids := req.Msg.GetSessionIds()
	if err := sessionBatchArg(ids); err != nil {
		return nil, err
	}
	at := s.now().UnixMilli()
	archive := func(ctx context.Context, tx store.Ops) error {
		return tx.SetSessionsArchived(ctx, u.ID, ids, req.Msg.GetArchived(), at)
	}
	err = sessions.ArchiveWithCacheEvents(ctx, s.st, s.bus, s.waker, ids, at, archive)
	if errors.Is(err, store.ErrInvalid) {
		return nil, invalidField("session_ids", err.Error())
	}
	if err != nil {
		return nil, s.sessionError(ctx, "set sessions archived", err)
	}
	if s.terminals != nil && req.Msg.GetArchived() {
		for _, id := range ids {
			s.terminals.End(id, circusv1.TerminalClosed_REASON_SESSION_ARCHIVED)
		}
	}
	if s.wakeKeepalive != nil {
		s.wakeKeepalive()
	}
	return connect.NewResponse(&circusv1.SetSessionsArchivedResponse{}), nil
}

func (s *Service) SetSessionsRead(ctx context.Context, req *connect.Request[circusv1.SetSessionsReadRequest]) (*connect.Response[circusv1.SetSessionsReadResponse], error) {
	u, err := user(ctx)
	if err != nil {
		return nil, err
	}
	ids := req.Msg.GetSessionIds()
	if err := sessionBatchArg(ids); err != nil {
		return nil, err
	}
	if err := s.st.SetSessionsRead(ctx, u.ID, ids, req.Msg.GetRead()); err != nil {
		return nil, s.sessionError(ctx, "set sessions read", err)
	}
	return connect.NewResponse(&circusv1.SetSessionsReadResponse{}), nil
}

func sessionBatchArg(ids []string) error {
	if len(ids) == 0 || len(ids) > store.MaxSessionBatch {
		return invalidField("session_ids", fmt.Sprintf("provide 1 to %d session ids", store.MaxSessionBatch))
	}
	seen := make(map[string]struct{}, len(ids))
	for _, id := range ids {
		if _, exists := seen[id]; exists {
			return invalidField("session_ids", "session ids must be distinct")
		}
		seen[id] = struct{}{}
	}
	for _, id := range ids {
		if err := sessionIDArg(id); err != nil {
			return err
		}
	}
	return nil
}

func (s *Service) UpdateSession(ctx context.Context, req *connect.Request[circusv1.UpdateSessionRequest]) (*connect.Response[circusv1.Session], error) {
	u, err := user(ctx)
	if err != nil {
		return nil, err
	}
	m := req.Msg
	if err := sessionIDArg(m.GetSessionId()); err != nil {
		return nil, err
	}
	if m.Title == nil && m.Keepalive == nil && m.PermissionMode == nil && m.Speed == nil {
		return nil, connect.NewError(connect.CodeInvalidArgument, errors.New("set at least one session field"))
	}
	var title string
	if m.Title != nil {
		var problem string
		title, problem = checkTitle(m.GetTitle())
		if problem != "" {
			return nil, invalidField("title", problem)
		}
	}
	var out *circusv1.Session
	var before, after store.Session
	now := s.scheduler.Now().UnixMilli()
	err = s.st.Tx(ctx, func(ctx context.Context, tx store.Ops) error {
		var err error
		before, err = sessionForWrite(ctx, tx, u, m.GetSessionId(), now)
		if err != nil {
			return err
		}
		after = before
		if m.Keepalive != nil {
			if before.ParentSessionID != "" {
				return connect.NewError(connect.CodeFailedPrecondition, errors.New("agents cannot use keepalive"))
			}
			if before.Agent == store.AgentCodex && m.GetKeepalive() {
				return connect.NewError(connect.CodeFailedPrecondition, errors.New("Codex sessions cannot use keepalive"))
			}
			if before.ArchivedAt != 0 {
				return connect.NewError(connect.CodeFailedPrecondition, errors.New("the session is archived"))
			}
			after, err = s.keepaliveTiming.SetKeepalive(ctx, tx, before, m.GetKeepalive(), now)
			if err != nil {
				return err
			}
		}
		if m.Title != nil {
			if err := tx.SetSessionTitle(ctx, m.GetSessionId(), title); err != nil {
				return err
			}
			after.Title = title
		}
		if m.PermissionMode != nil {
			if after.ParentSessionID != "" {
				return invalidField("permission_mode", "agents cannot change permission mode")
			}
			mode := m.GetPermissionMode()
			if problem := checkPermissionMode(after.Agent, mode); problem != "" {
				return invalidField("permission_mode", problem)
			}
			if after.Agent == store.AgentCodex {
				mode = store.CanonicalCodexPermissionMode(mode)
			}
			if mode != before.PermissionMode {
				after.PermissionMode, after.EffectivePermissionMode = mode, nil
				if after.LeaseWorkerID == "" {
					after.EffectivePermissionMode = &mode
				}
			}
		}
		if m.Speed != nil {
			if after.ParentSessionID != "" {
				return invalidField("speed", "agents cannot change speed")
			}
			if m.GetSpeed() != before.Speed {
				ps, err := tx.ListProviders(ctx, u.ID, now)
				if err != nil {
					return err
				}
				models, err := s.sessionReports(ctx, tx, after, agentModelReports(ps, nil))
				if err != nil {
					return err
				}
				if !store.ValidSpeed(after.Agent, m.GetSpeed()) || m.GetSpeed() != store.StandardSpeed && !offersSelection(models, after.Agent, after.Model, after.Effort, m.GetSpeed()) {
					return invalidField("speed", "speed is unavailable for this model")
				}
				after.Speed, after.EffectiveSpeed = m.GetSpeed(), nil
				if after.LeaseWorkerID == "" {
					after.EffectiveSpeed = m.Speed
				}
			}
		}
		if before.PermissionMode != after.PermissionMode || before.Speed != after.Speed {
			if err := tx.SaveSettings(ctx, after); err != nil {
				return err
			}
		}
		out, err = s.fullSession(ctx, tx, after)
		return err
	})
	if err != nil {
		return nil, s.sessionError(ctx, "update session", err)
	}
	sessions.PublishCache(s.bus, s.waker, before, after, now)
	if before.PermissionMode != after.PermissionMode || before.Speed != after.Speed {
		sessions.PublishSettings(s.bus, after.ID, now)
		if after.LeaseWorkerID != "" {
			s.waker.Wake(after.ID, circusv1.WorkerEvent_Nudge_REASON_SETTINGS)
		} else if before.Speed != after.Speed && after.State == store.SessionQueued {
			s.waker.Wake(after.ID)
		}
	}
	if m.Keepalive != nil && s.wakeKeepalive != nil {
		s.wakeKeepalive()
	}
	return connect.NewResponse(out), nil
}

func checkPermissionMode(kind store.AgentKind, mode string) string {
	switch {
	case kind == store.AgentCodex:
		if !store.ValidCodexPermissionMode(mode) {
			return "permission mode must be empty, full-access, ask or auto-review"
		}
	case len(mode) > store.MaxIDBytes:
		return "permission mode is longer than 128 bytes"
	case mode == "plan":
		// ExitPlanMode needs plan approval before the session can leave plan mode.
		return "plan mode is not supported"
	case !store.ValidClaudePermissionMode(mode):
		return "unknown Claude Code permission mode"
	}
	return ""
}

// checkSessionModel returns why a session's model is refused, or "": it
// is a model id as a provider's (store.ValidModel), required.
func checkSessionModel(m string) string {
	switch {
	case store.ValidModel(m):
		return ""
	case m == "":
		return "choose a model"
	case len(m) > store.MaxProviderModelBytes:
		return "model is longer than 256 bytes"
	}
	return "model has whitespace or control characters"
}

func protoApproval(a store.Approval, device string) *circusv1.SessionApproval {
	kind := circusv1.ApprovalKind_APPROVAL_KIND_TOOL
	if a.Kind == store.ApprovalQuestion {
		kind = circusv1.ApprovalKind_APPROVAL_KIND_QUESTION
	}
	return &circusv1.SessionApproval{
		ApprovalId: a.ApprovalID, SessionId: a.SessionID, ToolUseId: a.ToolUseID, AgentId: a.AgentID, Tool: a.Tool,
		Device: device, MatchKey: a.MatchKey, Display: a.Display, Reason: a.Reason,
		CreatedAtUnixMs: a.CreatedAt, Kind: kind, InputJson: a.InputJSON,
	}
}

func (s *Service) ListApprovals(ctx context.Context, req *connect.Request[circusv1.ListApprovalsRequest]) (*connect.Response[circusv1.ListApprovalsResponse], error) {
	u, err := user(ctx)
	if err != nil {
		return nil, err
	}
	if err := sessionIDArg(req.Msg.GetSessionId()); err != nil {
		return nil, err
	}
	out := &circusv1.ListApprovalsResponse{Approvals: []*circusv1.SessionApproval{}}
	err = s.st.Tx(ctx, func(ctx context.Context, tx store.Ops) error {
		now := s.now().UnixMilli()
		if _, err := ownSession(ctx, tx, u, req.Msg.GetSessionId(), now); err != nil {
			return err
		}
		// One page holds every pending request.
		list, err := tx.ListApprovals(ctx, store.ApprovalFilter{
			SessionID: req.Msg.GetSessionId(), States: []store.ApprovalState{store.ApprovalPending},
			Limit: store.MaxPendingApprovals, MaxBytes: store.MaxTranscriptPageBytes,
		})
		if err != nil {
			return err
		}
		names := newDeviceNames(tx)
		for _, a := range list {
			device, err := names.name(ctx, a.DeviceID)
			if err != nil {
				return err
			}
			out.Approvals = append(out.Approvals, protoApproval(a, device))
		}
		return nil
	})
	if err != nil {
		return nil, s.sessionError(ctx, "list approvals", err)
	}
	return connect.NewResponse(out), nil
}

// approvalText is the approval input: it tells the model to retry the
// approved call.
func approvalText(local bool, a store.Approval, device string) string {
	if local || device == "" {
		return prompts.ApprovalRetry(a.Tool, a.Display)
	}
	return prompts.ApprovalRetryOnDevice(a.Tool, device, a.Display)
}

func (s *Service) ResolveApproval(ctx context.Context, req *connect.Request[circusv1.ResolveApprovalRequest]) (*connect.Response[circusv1.ResolveApprovalResponse], error) {
	u, err := user(ctx)
	if err != nil {
		return nil, err
	}
	id := req.Msg.GetApprovalId()
	switch {
	case len(id) > store.MaxIDBytes:
		return nil, invalidField("approval_id", "approval id is too long")
	case id == "":
		return nil, connect.NewError(connect.CodeNotFound, errApprovalNotFound)
	case len(req.Msg.GetAnswers()) > questions.MaxQuestions:
		return nil, invalidField("answers", fmt.Sprintf("at most %d answers", questions.MaxQuestions))
	}

	inputID, err := newID()
	if err != nil {
		return nil, s.internal(ctx, "input id", err)
	}
	now := s.now()
	at := now.UnixMilli()
	var res store.ApprovalResolved
	var seq int64
	err = s.st.Tx(ctx, func(ctx context.Context, tx store.Ops) error {
		a, err := tx.GetApproval(ctx, id)
		if errors.Is(err, store.ErrNotFound) {
			return connect.NewError(connect.CodeNotFound, errApprovalNotFound)
		}
		if err != nil {
			return err
		}
		sess, err := ownSession(ctx, tx, u, a.SessionID, at)
		if err != nil {
			if errors.Is(err, store.ErrNotFound) {
				return connect.NewError(connect.CodeNotFound, errApprovalNotFound)
			}
			return err
		}
		maxLabelBytes := questions.MaxLabelBytes
		if sess.Agent == store.AgentCodex {
			maxLabelBytes = store.MaxQuestionInputBytes
		}
		for i, a := range req.Msg.GetAnswers() {
			switch {
			case len(a.GetQuestion()) > questions.MaxQuestionBytes:
				return invalidField(fmt.Sprintf("answers[%d].question", i), fmt.Sprintf("the question is longer than %d bytes", questions.MaxQuestionBytes))
			case len(a.GetSelected()) > questions.MaxOptions:
				return invalidField(fmt.Sprintf("answers[%d].selected", i), fmt.Sprintf("at most %d selected options", questions.MaxOptions))
			case len(a.GetOther()) > questions.MaxOtherBytes:
				return invalidField(fmt.Sprintf("answers[%d].other", i), fmt.Sprintf("the answer is longer than %d bytes", questions.MaxOtherBytes))
			}
			for j, label := range a.GetSelected() {
				if len(label) > maxLabelBytes {
					return invalidField(fmt.Sprintf("answers[%d].selected[%d]", i, j), fmt.Sprintf("a label is at most %d bytes", maxLabelBytes))
				}
			}
		}
		if sess.ParentSessionID != "" {
			return connect.NewError(connect.CodeFailedPrecondition, errors.New("agents do not accept user answers or approvals"))
		}
		r := store.ApprovalResolution{ApprovalID: id, Approve: req.Msg.GetApprove(), At: at}
		var event sessions.ApprovalResolvedPayload
		if a.Kind == store.ApprovalQuestion {
			if r, event, err = resolveQuestion(sess.Agent, a, req.Msg, r); err != nil {
				return err
			}
			r.Input = store.Input{InputID: inputID, Text: r.Input.Text, CreatedAt: at}
		} else {
			if len(req.Msg.GetAnswers()) > 0 {
				return invalidField("answers", "only a question approval takes answers")
			}
			device, err := newDeviceNames(tx).name(ctx, a.DeviceID)
			if err != nil {
				return err
			}
			r.Input = store.Input{InputID: inputID, Text: approvalText(sess.Local, a, device), CreatedAt: at}
		}
		res, err = tx.ResolveApproval(ctx, r)
		if err != nil {
			return err
		}
		if res.Changed && sess.ArchivedAt != 0 {
			if err := tx.SetSessionsArchived(ctx, u.ID, []string{sess.ID}, false, at); err != nil {
				return err
			}
		}
		if a.State != store.ApprovalPending {
			// Already resolved: idempotent, nothing recorded; but answers
			// to a question that was not answered reach nobody.
			if a.Kind == store.ApprovalQuestion && req.Msg.GetApprove() && a.State != store.ApprovalAnswered && a.State != store.ApprovalExpired {
				return connect.NewError(connect.CodeFailedPrecondition, fmt.Errorf("the question was %s: its answers would reach nobody", a.State))
			}
			return nil
		}
		event.ApprovalID, event.State = id, string(res.Approval.State)
		if res.Approval.State != store.ApprovalAnswered {
			event.Answers = nil
		} else if res.Input != nil {
			event.InputID = res.Input.InputID
		}
		seq, err = sessions.AppendApprovalResolvedEvent(ctx, tx, a.SessionID, event, at, store.DefaultMaxViewBytes)
		return err
	})
	if err != nil {
		if errors.Is(err, store.ErrLimit) && ctx.Err() == nil {
			return nil, connect.NewError(connect.CodeResourceExhausted, fmt.Errorf("at most %d messages may wait for delivery", store.MaxOpenInputs))
		}
		return nil, s.sessionError(ctx, "resolve approval", err)
	}
	s.bus.Durable(res.Approval.SessionID, uint64(seq))
	if res.Changed {
		switch res.Approval.State {
		case store.ApprovalApproved:
			s.waker.Wake(res.Approval.SessionID, circusv1.WorkerEvent_Nudge_REASON_APPROVAL)
		case store.ApprovalAnswered:
			s.waker.Wake(res.Approval.SessionID, circusv1.WorkerEvent_Nudge_REASON_INPUT)
		}
		s.logger.LogAttrs(ctx, slog.LevelInfo, "approval resolved", slog.String("session_id", res.Approval.SessionID),
			slog.String("approval_id", id), slog.String("decision", string(res.Approval.State)))
	}
	if res.Approval.State == store.ApprovalExpired {
		return nil, connect.NewError(connect.CodeFailedPrecondition, errors.New("the approval has expired"))
	}
	return connect.NewResponse(&circusv1.ResolveApprovalResponse{}), nil
}

// resolveQuestion checks a resolution of the question approval a: answers
// are checked against its questions while it is pending and approve is
// set (they must be empty to dismiss), and the answers input text and the
// event payload's kind and answers are filled in. A question no longer
// pending only gets the shape checks (the resolution is a no-op).
func resolveQuestion(kind store.AgentKind, a store.Approval, m *circusv1.ResolveApprovalRequest, r store.ApprovalResolution) (store.ApprovalResolution, sessions.ApprovalResolvedPayload, error) {
	event := sessions.ApprovalResolvedPayload{Kind: string(store.ApprovalQuestion)}
	if !m.GetApprove() {
		if len(m.GetAnswers()) > 0 {
			return r, event, invalidField("answers", "dismissing a question takes no answers")
		}
		return r, event, nil
	}
	if a.State != store.ApprovalPending {
		return r, event, nil
	}
	qs, err := questions.ParseApproval(kind, a)
	if err != nil {
		// The control plane checked the input when the worker asked.
		return r, event, fmt.Errorf("stored question approval %s: %w", a.ApprovalID, err)
	}
	if err := questions.CheckAnswers(qs, m.GetAnswers()); err != nil {
		return r, event, invalidField("answers", err.Error())
	}
	if a.Tool == questions.CodexAsyncTool {
		r.Input.Text, err = questions.AsyncAnswerText(qs, m.GetAnswers())
		if err != nil {
			return r, event, invalidField("answers", err.Error())
		}
	} else if kind == store.AgentCodex {
		r.Input.Text = questions.CodexAnswerText(qs, m.GetAnswers())
	} else {
		r.Input.Text = questions.AnswerText(m.GetAnswers())
	}
	for _, ans := range m.GetAnswers() {
		event.Answers = append(event.Answers, sessions.QuestionAnswerEvent{
			Question: ans.GetQuestion(), Selected: append([]string{}, ans.GetSelected()...), Other: ans.GetOther(),
		})
	}
	return r, event, nil
}

func (s *Service) Interrupt(ctx context.Context, req *connect.Request[circusv1.InterruptRequest]) (*connect.Response[circusv1.InterruptResponse], error) {
	u, err := user(ctx)
	if err != nil {
		return nil, err
	}
	if err := sessionIDArg(req.Msg.GetSessionId()); err != nil {
		return nil, err
	}
	var changed bool
	var level int64
	err = s.st.Tx(ctx, func(ctx context.Context, tx store.Ops) error {
		now := s.now().UnixMilli()
		if _, err := ownSession(ctx, tx, u, req.Msg.GetSessionId(), now); err != nil {
			return err
		}
		var sess store.Session
		sess, _, changed, err = tx.InterruptSession(ctx, req.Msg.GetSessionId(), now)
		level = sess.InterruptTurnNo
		return err
	})
	if err != nil {
		return nil, s.sessionError(ctx, "interrupt", err)
	}
	if changed {
		s.waker.Wake(req.Msg.GetSessionId(), circusv1.WorkerEvent_Nudge_REASON_INTERRUPT)
	}
	s.logger.LogAttrs(ctx, slog.LevelInfo, "interrupt requested", slog.String("session_id", req.Msg.GetSessionId()),
		slog.Int64("level", level), slog.Bool("changed", changed))
	return connect.NewResponse(&circusv1.InterruptResponse{}), nil
}

func (s *Service) DeleteSession(ctx context.Context, req *connect.Request[circusv1.DeleteSessionRequest]) (*connect.Response[circusv1.DeleteSessionResponse], error) {
	u, err := user(ctx)
	if err != nil {
		return nil, err
	}
	id := req.Msg.GetSessionId()
	if err := sessionIDArg(id); err != nil {
		return nil, err
	}
	_, err = ownSessionIncludingDraft(ctx, s.st, u, id, s.now().UnixMilli())
	if err != nil {
		return nil, s.sessionError(ctx, "delete session", err)
	}
	if err := s.deleteSession(ctx, req.Msg, nil); err != nil {
		return nil, err
	}
	return connect.NewResponse(&circusv1.DeleteSessionResponse{}), nil
}

// DeleteExpiredDraft rechecks eligibility in the same transaction that
// marks the session deleting. A promotion may have won since the scan.
func (s *Service) DeleteExpiredDraft(ctx context.Context, id string, before int64) error {
	return s.deleteSession(ctx, &circusv1.DeleteSessionRequest{SessionId: id, DraftOnly: true}, &before)
}

func (s *Service) deleteSession(ctx context.Context, req *circusv1.DeleteSessionRequest, expireBefore *int64) error {
	id, discard := req.SessionId, req.DiscardLedgerChanges
	var err error

	var held bool
	var children []string
	mark := func(ctx context.Context) error {
		if expireBefore != nil {
			if s.terminals == nil {
				return store.ErrNotFound
			}
			release := s.terminals.LockAdmission()
			defer release()
		}
		return s.st.Tx(ctx, func(ctx context.Context, tx store.Ops) error {
			now := s.now().UnixMilli()
			before, err := tx.GetSessionIncludingDraft(ctx, id, now)
			if err != nil {
				return err
			}
			if req.DraftOnly && !before.Draft {
				if expireBefore != nil {
					return store.ErrNotFound
				}
				return connect.NewError(connect.CodeFailedPrecondition, errors.New("the session is not a draft"))
			}
			if expireBefore != nil && (before.LastActivityAt >= *expireBefore || !s.terminals.CanExpireDraft(id, before.DeviceID)) {
				return store.ErrNotFound
			}
			if !discard {
				if err := ledgersnaps.CheckRecordedDeletion(ctx, tx, id, now); err != nil {
					return err
				}
			}
			held = before.KeepaliveHold()
			if err := visitSessionAgents(ctx, tx, id, now, func(agent store.Session) error {
				children = append(children, agent.ID)
				return nil
			}); err != nil {
				return err
			}
			return tx.MarkSessionDeleting(ctx, id, now)
		})
	}
	// Drafts have no snapshots. Check the mark inside the transaction
	// before looking at any snapshots a concurrent promotion may have added.
	if s.snapshots != nil && !req.DraftOnly {
		err = s.snapshots.MarkSessionDeleting(ctx, id, discard, mark)
	} else {
		err = mark(ctx)
	}
	if expireBefore != nil && errors.Is(err, store.ErrNotFound) {
		return nil
	}
	var refusal *ledgersnaps.Refusal
	var repair *ledger.RepairError
	switch {
	case errors.As(err, &refusal):
		return refusalError(refusal)
	case errors.As(err, &repair):
		return repairRefusal(repair)
	case err != nil:
		return s.sessionError(ctx, "delete session", err)
	}
	s.sessionDeleting(id, held)
	for _, child := range children {
		s.sessionDeleting(child, false)
	}
	s.logger.LogAttrs(ctx, slog.LevelInfo, "session marked deleting", slog.String("session_id", id))
	return nil
}

func (s *Service) sessionDeleting(id string, held bool) {
	if s.terminals != nil {
		s.terminals.End(id, circusv1.TerminalClosed_REASON_SESSION_DELETED)
	}
	s.bus.Deleted(id)
	reasons := []circusv1.WorkerEvent_Nudge_Reason{circusv1.WorkerEvent_Nudge_REASON_RELEASE}
	if held {
		reasons = append(reasons, circusv1.WorkerEvent_Nudge_REASON_KEEPALIVE)
	}
	s.waker.Wake(id, reasons...)
	if s.wakeKeepalive != nil {
		s.wakeKeepalive()
	}
}

func (s *Service) RecoverSession(ctx context.Context, req *connect.Request[circusv1.RecoverSessionRequest]) (*connect.Response[circusv1.RecoverSessionResponse], error) {
	u, err := user(ctx)
	if err != nil {
		return nil, err
	}
	id := req.Msg.GetSessionId()
	if err := sessionIDArg(id); err != nil {
		return nil, err
	}
	if !req.Msg.GetAcceptTranscriptGap() {
		return nil, invalidField("accept_transcript_gap", "accept the transcript gap to recover")
	}
	var res store.SessionRecovered
	err = s.st.Tx(ctx, func(ctx context.Context, tx store.Ops) error {
		now := s.now().UnixMilli()
		if _, err := ownSession(ctx, tx, u, id, now); err != nil {
			return err
		}
		res, err = tx.RecoverSession(ctx, id, true, now, store.DefaultMaxViewBytes)
		return err
	})
	if err != nil {
		if errors.Is(err, store.ErrNotBroken) && ctx.Err() == nil {
			return nil, connect.NewError(connect.CodeFailedPrecondition, errors.New("the session is not broken"))
		}
		return nil, s.sessionError(ctx, "recover session", err)
	}
	if res.Loss != nil {
		s.scheduler.CodexLeaseChanged(res.Loss.Session, res.Loss.Released.WorkerID, res.Loss.Released.BootID)
	}
	// The session's last seq covers the gap event and a boundary the lease
	// release may have recorded.
	s.bus.Durable(id, uint64(max(res.Session.LastEventSeq, res.EventSeq)))
	if res.BytesFreed > 0 {
		s.scheduler.StorageChanged(u.ID)
	}
	s.waker.Wake(id, circusv1.WorkerEvent_Nudge_REASON_INPUT)
	s.logger.LogAttrs(ctx, slog.LevelInfo, "session recovered", slog.String("session_id", id))
	if res.Loss != nil {
		sessions.LogLeaseEnded(ctx, s.logger, *res.Loss, sessions.LeaseEndRecovered)
	}
	return connect.NewResponse(&circusv1.RecoverSessionResponse{}), nil
}

var errBgTaskNotFound = errors.New("background task not found")

// StopBackgroundTask records the user's request to stop one running
// background task of the session and nudges the holder (BGTASK_STOP), which
// reads the requests with SECTION_BGTASK_STOPS. Repeats are harmless and
// nudge again. A running task belongs to the live lease's epoch of a
// writable session. A missing session or task returns NOT_FOUND.
func (s *Service) StopBackgroundTask(ctx context.Context, req *connect.Request[circusv1.StopBackgroundTaskRequest]) (*connect.Response[circusv1.StopBackgroundTaskResponse], error) {
	u, err := user(ctx)
	if err != nil {
		return nil, err
	}
	id, taskID := req.Msg.GetSessionId(), req.Msg.GetTaskId()
	if err := sessionIDArg(id); err != nil {
		return nil, err
	}
	if len(taskID) > store.MaxIDBytes {
		return nil, invalidField("task_id", "task id is too long")
	}
	if taskID == "" {
		return nil, connect.NewError(connect.CodeNotFound, errBgTaskNotFound)
	}
	var changed bool
	err = s.st.Tx(ctx, func(ctx context.Context, tx store.Ops) error {
		now := s.now().UnixMilli()
		if _, err := ownSession(ctx, tx, u, id, now); err != nil {
			return err
		}
		changed, err = tx.RequestBgTaskStop(ctx, id, taskID, now)
		if errors.Is(err, store.ErrNotFound) {
			return connect.NewError(connect.CodeNotFound, errBgTaskNotFound)
		}
		return err
	})
	if err != nil {
		return nil, s.sessionError(ctx, "stop background task", err)
	}
	s.waker.Wake(id, circusv1.WorkerEvent_Nudge_REASON_BGTASK_STOP)
	s.logger.LogAttrs(ctx, slog.LevelInfo, "background task stop requested", slog.String("session_id", id),
		slog.String("task_id", taskID), slog.Bool("changed", changed))
	return connect.NewResponse(&circusv1.StopBackgroundTaskResponse{}), nil
}

func visitSessionAgents(ctx context.Context, ops store.Ops, parent string, now int64, visit func(store.Session) error) error {
	filter := store.SessionFilter{ParentSessionID: parent, Now: now, Limit: store.MaxPageSize}
	for {
		rows, err := ops.ListSessions(ctx, filter)
		if err != nil {
			return err
		}
		for _, agent := range rows {
			if err := visit(agent); err != nil {
				return err
			}
		}
		if len(rows) < filter.Limit {
			return nil
		}
		last := rows[len(rows)-1]
		filter.After = &store.SessionCursor{LastActivityAt: last.LastActivityAt, ID: last.ID}
	}
}
