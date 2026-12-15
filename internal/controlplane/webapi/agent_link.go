package webapi

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"slices"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	pb "github.com/EricWvi/circus/gen/go/circus/v1"
	"github.com/EricWvi/circus/internal/clock"
	"github.com/EricWvi/circus/internal/controlplane/providers"
	"github.com/EricWvi/circus/internal/controlplane/sessions"
	"github.com/EricWvi/circus/internal/controlplane/workspaces"
	"github.com/EricWvi/circus/internal/store"
	"github.com/EricWvi/circus/internal/wire"
)

// AgentService serves a main session's agent operations and owns durable preparation.
type AgentService struct {
	cfg AgentConfig
	// Admission and terminal preparation transitions share this serialization point.
	mu      sync.Mutex
	waiting map[string]*agentWaiter
	active  map[string]bool
	kick    chan struct{}
	after   *store.SessionCursor
}

type AgentConfig struct {
	Store    store.Store
	Clock    clock.Clock
	Submit   workspaces.SubmitFunc
	Supports func(string, string) (bool, bool)
	Sessions *sessions.Service
	Bus      *sessions.Bus
	Logger   *slog.Logger
}

type agentWaiter struct {
	ctx, lease  context.Context
	parentID    string
	done        chan struct{}
	reply       *pb.AgentReply
	failureNote func()
}

func (w *agentWaiter) available() bool {
	return w != nil && w.reply == nil && w.ctx.Err() == nil && w.lease != nil && w.lease.Err() == nil
}

// settle is called under AgentService.mu. A detached waiter has no reply
// to take, and a settled waiter cannot be overwritten by a later result.
func (w *agentWaiter) settle(reply *pb.AgentReply) {
	if w != nil && w.reply == nil {
		w.reply = reply
		close(w.done)
	}
}

func (a *AgentService) SessionDeleting(id string) {
	a.mu.Lock()
	defer a.mu.Unlock()
	for child, wait := range a.waiting {
		if child == id || wait.parentID == id {
			wait.settle(a.replyError(wait.ctx, store.ErrNotFound))
		}
	}
}

func agentShutdownReply() *pb.AgentReply {
	return agentRejection{pb.AgentReply_Rejected_CODE_SHUT_DOWN, "agent has been shut down"}.reply()
}

func NewAgentService(cfg AgentConfig) *AgentService {
	return &AgentService{cfg: cfg, waiting: make(map[string]*agentWaiter), active: make(map[string]bool), kick: make(chan struct{}, 1)}
}

type agentRejection struct {
	code    pb.AgentReply_Rejected_Code
	message string
}

func (r agentRejection) Error() string { return r.message }

func (r agentRejection) reply() *pb.AgentReply {
	return &pb.AgentReply{Result: &pb.AgentReply_Rejected_{Rejected: &pb.AgentReply_Rejected{
		Code: r.code, Message: clipAgentText(r.message, 12<<10),
	}}}
}

func clipAgentText(s string, n int) string {
	s = strings.ToValidUTF8(s, "�")
	if len(s) <= n {
		return s
	}
	for n > 0 && !utf8.RuneStart(s[n]) {
		n--
	}
	return s[:n]
}

func agentOK() *pb.AgentReply {
	return &pb.AgentReply{Result: &pb.AgentReply_Ok_{Ok: &pb.AgentReply_Ok{}}}
}

func agentCreated(agent store.Session, output string) *pb.AgentReply {
	return &pb.AgentReply{Result: &pb.AgentReply_Created_{Created: &pb.AgentReply_Created{
		SessionId: agent.ID, Agent: sessions.ProtoAgentInfo(agent), SetupOutput: clipAgentText(output, 8<<10),
	}}}
}

func (a *AgentService) replyError(ctx context.Context, err error) *pb.AgentReply {
	var r agentRejection
	var fenced *store.FencedError
	switch {
	case errors.As(err, &r):
		return r.reply()
	case errors.As(err, &fenced):
		return &pb.AgentReply{Result: &pb.AgentReply_Fenced{Fenced: &pb.SessionReply_Fenced{Epoch: uint64(max(0, fenced.Epoch))}}}
	case errors.Is(err, store.ErrNotFound):
		return agentRejection{pb.AgentReply_Rejected_CODE_NOT_FOUND, "agent not found"}.reply()
	case errors.Is(err, store.ErrSessionNameTaken):
		return agentRejection{pb.AgentReply_Rejected_CODE_NAME_TAKEN, "this name is taken in the project; choose another"}.reply()
	case errors.Is(err, store.ErrLimit), errors.Is(err, store.ErrModelQueueFull):
		return agentRejection{pb.AgentReply_Rejected_CODE_LIMIT, err.Error()}.reply()
	case errors.Is(err, store.ErrInvalid):
		return agentRejection{pb.AgentReply_Rejected_CODE_INVALID, err.Error()}.reply()
	default:
		if ctx.Err() == nil {
			a.cfg.Logger.WarnContext(ctx, "agent operation failed", "error", err)
		}
		return agentRejection{pb.AgentReply_Rejected_CODE_UNAVAILABLE, "agent operation unavailable; retry"}.reply()
	}
}

func (a *AgentService) LinkAgent(ctx, lease context.Context, userID string, fence store.Fence, req *pb.AgentRequest, onDelivery *func(bool), rid uint64, limit int) *pb.AgentReply {
	if req.GetCreate() != nil {
		return a.createAgent(ctx, lease, userID, fence, req.GetCreate(), onDelivery)
	}
	collaboration := req.GetTeam() != nil || req.GetSendPeer() != nil || req.GetRead() != nil
	var result *pb.AgentReply
	var hint []pb.WorkerEvent_Nudge_Reason
	var id string
	var seq int64
	var shutdownSession store.Session
	var shutdownLease store.Lease
	run := a.cfg.Store.Tx
	if req.GetRead() != nil || req.GetList() != nil || req.GetUsage() != nil || req.GetTeam() != nil {
		run = a.cfg.Store.ReadTx
	}
	err := run(ctx, func(ctx context.Context, tx store.Ops) error {
		fence.Now = a.cfg.Clock.Now().UnixMilli()
		parent, err := agentParent(ctx, tx, userID, fence, collaboration)
		if err != nil {
			return err
		}
		switch op := req.GetOp().(type) {
		case *pb.AgentRequest_List_:
			result, err = a.listAgents(ctx, tx, parent, fence.Now)
		case *pb.AgentRequest_Usage_:
			result, err = a.agentUsage(ctx, tx, parent, op.Usage, fence.Now, rid, limit)
		case *pb.AgentRequest_Read_:
			result, err = a.readSession(ctx, tx, parent, op.Read, fence.Now)
		case *pb.AgentRequest_Team_:
			result, err = a.team(ctx, tx, parent, op.Team.GetIncludeArchived(), fence.Now, rid, limit)
		case *pb.AgentRequest_SendPeer_:
			var wake bool
			result, id, wake, err = a.sendPeer(ctx, tx, parent, op.SendPeer, fence.Now)
			if wake {
				hint = []pb.WorkerEvent_Nudge_Reason{pb.WorkerEvent_Nudge_REASON_INPUT}
			} else {
				id = ""
			}
		case *pb.AgentRequest_Send_:
			agent, getErr := findAgent(ctx, tx, parent, op.Send.GetName(), fence.Now)
			if getErr != nil {
				return getErr
			}
			if agent.State == store.SessionReadOnly {
				message := "agent transcript is full"
				switch {
				case agent.AgentInfo.ShutdownAt != 0:
					message = "agent has been shut down"
				case agent.AgentInfo.CodexThreadLost:
					message = "the agent's Codex thread was lost"
				}
				return agentRejection{pb.AgentReply_Rejected_CODE_SHUT_DOWN, message}
			}
			input, submitErr := agentInput(agent.ID, op.Send.GetText(), op.Send.GetInterrupt(), fence.Now)
			if submitErr != nil {
				return submitErr
			}
			submitted, submitErr := tx.SendAgentInput(ctx, agent, parent.Name, input, false)
			if submitErr != nil {
				return submitErr
			}
			id, seq = agent.ID, submitted.Input.EventSeq
			hint = []pb.WorkerEvent_Nudge_Reason{pb.WorkerEvent_Nudge_REASON_INPUT}
			if op.Send.GetInterrupt() {
				hint = append(hint, pb.WorkerEvent_Nudge_REASON_INTERRUPT)
			}
		case *pb.AgentRequest_Stop_:
			agent, getErr := findAgent(ctx, tx, parent, op.Stop.GetName(), fence.Now)
			if getErr != nil {
				return getErr
			}
			_, _, changed, stopErr := tx.InterruptSession(ctx, agent.ID, fence.Now)
			if changed {
				id, hint = agent.ID, []pb.WorkerEvent_Nudge_Reason{pb.WorkerEvent_Nudge_REASON_INTERRUPT}
			}
			return stopErr
		case *pb.AgentRequest_Shutdown_:
			agent, getErr := findAgent(ctx, tx, parent, op.Shutdown.GetName(), fence.Now)
			if getErr != nil {
				return getErr
			}
			seq, err = tx.ShutdownAgent(ctx, agent, fence.Now)
			if err == nil && seq != 0 {
				id, hint = agent.ID, []pb.WorkerEvent_Nudge_Reason{pb.WorkerEvent_Nudge_REASON_INTERRUPT, pb.WorkerEvent_Nudge_REASON_RELEASE}
				if agent.Agent == store.AgentCodex && !agent.Local {
					shutdownSession = agent
					shutdownLease, err = tx.GetLease(ctx, agent.ID)
				}
			}
		default:
			return store.ErrInvalid
		}
		return err
	})
	if err != nil {
		return a.replyError(ctx, err)
	}
	if shutdownLease.WorkerID != "" {
		a.cfg.Sessions.CodexLeaseChanged(shutdownSession, shutdownLease.WorkerID, shutdownLease.BootID)
	}
	if seq != 0 {
		a.cfg.Bus.Durable(id, uint64(seq))
		if req.GetShutdown() != nil {
			a.mu.Lock()
			a.waiting[id].settle(agentShutdownReply())
			a.mu.Unlock()
		}
	}
	if id != "" {
		a.cfg.Sessions.Wake(id, hint...)
	}
	if result == nil {
		return agentOK()
	}
	return result
}

func agentParent(ctx context.Context, tx store.Ops, userID string, f store.Fence, collaboration bool) (store.Session, error) {
	if _, err := tx.CheckFence(ctx, f); err != nil {
		if errors.Is(err, store.ErrNotFound) {
			return store.Session{}, &store.FencedError{}
		}
		return store.Session{}, err
	}
	parent, err := tx.GetSessionIncludingDeleting(ctx, f.SessionID, f.Now)
	switch {
	case err != nil:
		return parent, err
	case parent.UserID != userID:
		return parent, &store.FencedError{}
	case collaboration && parent.ParentSessionID != "":
		return parent, agentRejection{pb.AgentReply_Rejected_CODE_NOT_ALLOWED, "Only main sessions can use session_read, session_send and team."}
	case !collaboration && (!parent.Orchestrator || parent.ParentSessionID != ""):
		return parent, agentRejection{pb.AgentReply_Rejected_CODE_NOT_ALLOWED, "This session does not run agents."}
	case parent.Deleting || parent.State == store.SessionReadOnly:
		return parent, agentRejection{pb.AgentReply_Rejected_CODE_DELETING, "main session is deleting or read-only"}
	}
	return parent, nil
}

func findAgent(ctx context.Context, tx store.Ops, parent store.Session, name string, now int64) (store.Session, error) {
	return tx.GetAgentSession(ctx, parent.ID, name, now)
}

func agentInput(agentID, text string, interrupt bool, now int64) (store.Input, error) {
	id, err := newID()
	if err != nil {
		return store.Input{}, err
	}
	priority := store.InputNormal
	if interrupt {
		priority = store.InputNow
	}
	return store.Input{SessionID: agentID, InputID: id, ClientMsgID: id, Text: text,
		Kind: store.InputUser, Priority: priority, CreatedAt: now}, nil
}

func (a *AgentService) listAgents(ctx context.Context, tx store.Ops, parent store.Session, now int64) (*pb.AgentReply, error) {
	ps, err := tx.ListProviders(ctx, parent.UserID, now)
	if err != nil {
		return nil, err
	}
	names := make(map[string]string, len(ps))
	for _, p := range ps {
		names[p.ID] = p.Name
	}
	agents := &pb.AgentReply_Agents{}
	filter := store.SessionFilter{ParentSessionID: parent.ID, NewestCreated: true, Now: now}
	for len(agents.Agents) < 1000 {
		filter.Limit = min(store.MaxPageSize, 1000-len(agents.Agents))
		rows, err := tx.ListSessions(ctx, filter)
		if err != nil {
			return nil, err
		}
		for _, row := range rows {
			e := &pb.AgentReply_Agents_Entry{Name: row.Name, SessionId: row.ID, State: protoState(row.State), Model: row.Model,
				Effort: row.Effort, Agent: sessions.ProtoAgentInfo(row), ProviderName: names[row.LeaseProviderID],
				TurnCount: uint64(row.TurnCount), LastTurnOutcome: protoOutcome(row.LastTurnOutcome),
				CreatedAtUnixMs: row.CreatedAt, LastActivityAtUnixMs: row.LastActivityAt, Fast: row.Fast, AgentKind: sessions.AgentKindProto(row.Agent)}
			if row.State == store.SessionQueued {
				e.QueueReason = a.cfg.Sessions.QueueReason(row.ID)
			}
			agents.Agents = append(agents.Agents, e)
		}
		if len(rows) < filter.Limit {
			break
		}
		last := rows[len(rows)-1]
		filter.After = &store.SessionCursor{LastActivityAt: last.CreatedAt, ID: last.ID}
	}
	return &pb.AgentReply{Result: &pb.AgentReply_Agents_{Agents: agents}}, nil
}

type reportedAgentModel struct {
	sessions.AgentModel
	displayName string
	providerID  string
	workerID    string
	efforts     []string
}

func liveAgentModels(ctx context.Context, tx store.Ops, onlineWorkers OnlineFunc, user string, now int64) ([]store.Provider, []reportedAgentModel, error) {
	ps, err := tx.ListProviders(ctx, user, now)
	if err != nil {
		return nil, nil, err
	}
	online, err := onlineWorkers(ctx, user)
	if err != nil {
		return nil, nil, err
	}
	return ps, agentModelReports(ps, online), nil
}

// agentModelReports builds the catalog from stored reports. Agent creation
// and usage supply an online filter and require a current provider assignment.
func agentModelReports(ps []store.Provider, online map[string]bool) []reportedAgentModel {
	slices.SortFunc(ps, func(a, b store.Provider) int { return strings.Compare(a.ID, b.ID) })
	var models []reportedAgentModel
	for _, kind := range []store.AgentKind{store.AgentClaudeCode, store.AgentCodex} {
		for _, p := range ps {
			if store.AgentKind(p.Kind) != kind {
				continue
			}
			for _, row := range p.WorkerModels {
				if online != nil && (!online[row.WorkerID] || !slices.Contains(p.WorkerIDs, row.WorkerID)) {
					continue
				}
				for _, model := range row.Models {
					models = append(models, reportedAgentModel{
						AgentModel: sessions.AgentModel{Kind: kind, Model: model.ModelID}, displayName: model.DisplayName,
						providerID: p.ID, workerID: row.WorkerID, efforts: model.SupportedEfforts,
					})
				}
			}
		}
	}
	return models
}

// modelKind uses the first offering kind. The catalog puts Claude Code first.
func modelKind(models []reportedAgentModel, model string) store.AgentKind {
	for _, m := range models {
		if m.Model == model {
			return m.Kind
		}
	}
	return ""
}

func modelEffortAvailable(models []reportedAgentModel, kind store.AgentKind, model, effort string) bool {
	return store.ValidAgentEffort(kind, effort) && (kind != store.AgentCodex || effort == "" ||
		slices.ContainsFunc(models, func(m reportedAgentModel) bool {
			return m.Kind == kind && m.Model == model && slices.Contains(m.efforts, effort)
		}))
}

func (a *AgentService) agentUsage(ctx context.Context, tx store.Ops, parent store.Session, req *pb.AgentRequest_Usage, now int64, rid uint64, limit int) (*pb.AgentReply, error) {
	kinds := make(map[pb.AgentKind]bool)
	for _, kind := range req.GetAgents() {
		if kinds[kind] || kind != pb.AgentKind_AGENT_KIND_CLAUDE_CODE && kind != pb.AgentKind_AGENT_KIND_CODEX {
			return nil, agentRejection{pb.AgentReply_Rejected_CODE_INVALID, "agents must list distinct supported agent kinds"}
		}
		kinds[kind] = true
	}
	ps, live, err := liveAgentModels(ctx, tx, a.cfg.Sessions.OnlineWorkers, parent.UserID, now)
	if err != nil {
		return nil, err
	}
	offerings := make(map[sessions.AgentModel][]reportedAgentModel)
	var models []sessions.AgentModel
	for _, m := range live {
		if len(kinds) != 0 && !kinds[sessions.AgentKindProto(m.Kind)] {
			continue
		}
		if len(offerings[m.AgentModel]) == 0 {
			models = append(models, m.AgentModel)
		}
		offerings[m.AgentModel] = append(offerings[m.AgentModel], m)
	}
	placements, err := a.cfg.Sessions.PreviewSessionPlacements(ctx, tx, parent.UserID, parent.DeviceID, ps, models[:min(128, len(models))], now)
	if err != nil {
		return nil, err
	}
	usage := make(map[string]*store.ProviderUsage, len(ps))
	for _, p := range ps {
		usage[p.ID] = p.Usage
	}
	out := &pb.AgentReply_Usage{}
	reply := &pb.AgentReply{Result: &pb.AgentReply_Usage_{Usage: out}}
	envelope := &pb.WorkerDownlink{RequestId: rid, Payload: &pb.WorkerDownlink_AgentReply{AgentReply: reply}}
	for i, place := range placements {
		m := models[i]
		offers := offerings[m]
		entry := &pb.AgentReply_Usage_Entry{Agent: sessions.AgentKindProto(m.Kind), ModelId: m.Model,
			DisplayName: offers[0].displayName, Exhausted: place.ResetsAt != 0, ResetsAtUnixMs: place.ResetsAt}
		if m.Kind == store.AgentCodex {
			for _, o := range offers {
				if entry.Exhausted {
					for _, effort := range o.efforts {
						if !slices.Contains(entry.Efforts, effort) {
							entry.Efforts = append(entry.Efforts, effort)
						}
					}
				} else if o.providerID == place.ProviderID && o.workerID == place.WorkerID {
					entry.Efforts = o.efforts
					break
				}
			}
		}
		if u := usage[place.ProviderID]; u != nil {
			applying := store.ProviderUsage{ObservedAt: u.ObservedAt}
			for _, w := range u.Windows {
				if w.AppliesTo(m.Model) {
					applying.Windows = append(applying.Windows, w)
				}
			}
			entry.Windows = providers.ProtoUsage(&applying).GetWindows()
		}
		out.Entries = append(out.Entries, entry)
		if _, err := wire.Charge(envelope, limit); err != nil {
			out.Entries = out.Entries[:i]
			break
		}
	}
	return reply, nil
}

func (a *AgentService) createAgent(ctx, lease context.Context, userID string, fence store.Fence, create *pb.AgentRequest_Create, onDelivery *func(bool)) *pb.AgentReply {
	id, err := newID()
	if err != nil {
		return a.replyError(ctx, err)
	}
	claudeID, err := newID()
	if err != nil {
		return a.replyError(ctx, err)
	}
	callID, err := agentCallID()
	if err != nil {
		return a.replyError(ctx, err)
	}
	var child store.Session
	wait := &agentWaiter{ctx: ctx, lease: lease, parentID: fence.SessionID, done: make(chan struct{})}
	// The request context controls delivery only. An Unwatch can race even
	// the initial transaction, so that transaction needs its own deadline.
	admitCtx, cancelAdmission := context.WithTimeout(context.WithoutCancel(ctx), sessions.StoreTimeout)
	a.mu.Lock()
	err = a.cfg.Store.Tx(admitCtx, func(ctx context.Context, tx store.Ops) error {
		now := a.cfg.Clock.Now().UnixMilli()
		fence.Now = now
		parent, err := agentParent(ctx, tx, userID, fence, false)
		if err != nil {
			return err
		}
		if lease == nil {
			return &store.FencedError{Epoch: fence.Epoch}
		}
		if create.GetIssueNumber() != 0 {
			project, err := tx.GetProject(ctx, userID, parent.ProjectID)
			if err != nil {
				return err
			}
			if !project.LedgerAndIssues {
				return agentRejection{pb.AgentReply_Rejected_CODE_NOT_ALLOWED, "Issues are off for this project."}
			}
			if _, err := tx.GetIssue(ctx, parent.ProjectID, create.GetIssueNumber(), false); err != nil {
				if errors.Is(err, store.ErrNotFound) {
					return agentRejection{pb.AgentReply_Rejected_CODE_NOT_FOUND, fmt.Sprintf("issue #%d not found in this project", create.GetIssueNumber())}
				}
				return err
			}
		}
		ps, models, err := liveAgentModels(ctx, tx, a.cfg.Sessions.OnlineWorkers, userID, now)
		if err != nil {
			return err
		}
		kind := modelKind(models, create.GetModel())
		effort := create.GetEffort()
		if kind == "" {
			return agentRejection{pb.AgentReply_Rejected_CODE_MODEL_UNAVAILABLE, "no live worker offers this model; call the usage tool to see available models"}
		}
		if !modelEffortAvailable(models, kind, create.GetModel(), effort) {
			return agentRejection{pb.AgentReply_Rejected_CODE_INVALID, "effort is unavailable for this model"}
		}
		permissionMode := ""
		if kind == store.AgentClaudeCode {
			permissionMode = "bypassPermissions"
		}

		online, _ := a.cfg.Supports(parent.DeviceID, wire.FeaturePrepareWorkspace)
		if !online {
			return agentRejection{pb.AgentReply_Rejected_CODE_DEVICE_UNAVAILABLE, "the main session's device is offline"}
		}
		input, err := agentInput(id, create.GetPrompt(), false, now)
		if err != nil {
			return err
		}
		device, err := tx.GetIdentity(ctx, store.KindDevice, parent.DeviceID)
		if err != nil {
			return err
		}
		placements, err := a.cfg.Sessions.PreviewSessionPlacements(ctx, tx, parent.UserID, parent.DeviceID, ps,
			[]sessions.AgentModel{{Kind: kind, Model: create.GetModel(), Effort: effort}}, now)
		if err != nil {
			return err
		}
		created, err := tx.CreateSession(ctx, store.Session{
			ID: id, Name: create.GetName(), ParentSessionID: parent.ID, UserID: userID, ProjectID: parent.ProjectID,
			ClaudeSessionID: claudeID, CreatedAt: now, DeviceID: parent.DeviceID, Agent: kind, Local: placements[0].Local,
			Model: create.GetModel(), Effort: create.GetEffort(), Fast: create.GetFast(), PermissionMode: permissionMode,
			AgentInfo: store.AgentInfo{Preparing: true},
		}, store.DefaultMaxSessionsPerUser)
		if err != nil {
			return err
		}
		child = created.Session
		if create.GetIssueNumber() != 0 {
			if err := tx.RegisterIssueParticipant(ctx, child.ProjectID, create.GetIssueNumber(), child.ID, now); err != nil {
				return err
			}
		}
		if _, err := tx.SendAgentInput(ctx, child, parent.Name, input, true); err != nil {
			return err
		}
		dir, err := sessions.StartDirectory(ctx, tx, parent)
		if err != nil {
			return err
		}
		if _, problem := checkPath(dir, device.OS); len(dir) > store.MaxPathBytes || problem != "" || !isAbsolutePath(dir, device.OS) {
			return agentRejection{pb.AgentReply_Rejected_CODE_PREPARATION_FAILED, "WORKSPACE_ERROR_INVALID_REQUEST: main session has no absolute start directory on its device"}
		}
		project, err := tx.GetProject(ctx, userID, parent.ProjectID)
		if err != nil {
			return err
		}
		return tx.PutAgentPreparation(ctx, store.AgentPreparation{SessionID: id, Dir: dir, Base: create.GetBase(),
			SetupScript: project.SetupScript, CallID: callID})
	})
	if err == nil {
		a.waiting[id] = wait
	}
	a.mu.Unlock()
	cancelAdmission()
	if err != nil {
		return a.replyError(ctx, err)
	}
	a.kickPreparation()
	// Admission has committed. The work is now independent of this request.
	select {
	case <-wait.done:
	case <-ctx.Done():
	case <-lease.Done():
	case <-a.cfg.Clock.After(10 * time.Minute):
	}
	a.mu.Lock()
	defer a.mu.Unlock()
	delete(a.waiting, id)
	if wait.failureNote != nil {
		cancelled := ctx.Err() != nil || lease.Err() != nil
		*onDelivery = func(delivered bool) {
			if cancelled || !delivered {
				wait.failureNote()
			}
		}
		if cancelled {
			return a.replyError(ctx, &store.FencedError{})
		}
		return wait.reply
	}
	if wait.reply != nil && wait.reply.GetCreated() == nil {
		return wait.reply
	}
	if ctx.Err() != nil {
		return a.replyError(ctx, ctx.Err())
	}
	readCtx, cancel := context.WithTimeout(ctx, sessions.StoreTimeout)
	defer cancel()
	fence.Now = a.cfg.Clock.Now().UnixMilli()
	var current store.Session
	err = a.cfg.Store.ReadTx(readCtx, func(ctx context.Context, tx store.Ops) error {
		var err error
		current, err = tx.GetSession(ctx, id, fence.Now)
		if err != nil {
			return err
		}
		if _, err := tx.GetSession(ctx, fence.SessionID, fence.Now); err != nil {
			return err
		}
		_, err = tx.CheckFence(ctx, fence)
		return err
	})
	if err != nil {
		return a.replyError(ctx, err)
	}
	if lease.Err() != nil {
		return a.replyError(ctx, &store.FencedError{})
	}
	if current.AgentInfo.ShutdownAt != 0 {
		return agentShutdownReply()
	}
	return agentCreated(current, wait.reply.GetCreated().GetSetupOutput())
}

func agentCallID() (string, error) {
	id, err := newID()
	return fmt.Sprintf("agent-prep-%s", id), err
}
