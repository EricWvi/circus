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
	var result *pb.AgentReply
	var hint []pb.WorkerEvent_Nudge_Reason
	var id string
	var seq int64
	var shutdownSession store.Session
	var shutdownLease store.Lease
	run := a.cfg.Store.Tx
	if req.GetRead() != nil || req.GetList() != nil || req.GetTeam() != nil {
		run = a.cfg.Store.ReadTx
	}
	err := run(ctx, func(ctx context.Context, tx store.Ops) error {
		fence.Now = a.cfg.Clock.Now().UnixMilli()
		parent, err := agentParent(ctx, tx, userID, fence)
		if err != nil {
			return err
		}
		switch op := req.GetOp().(type) {
		case *pb.AgentRequest_List_:
			result, err = a.listAgents(ctx, tx, parent, fence.Now)
		case *pb.AgentRequest_Usage_:
			result, err = a.agentUsage(ctx, tx, parent, fence.Now)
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

func agentParent(ctx context.Context, tx store.Ops, userID string, f store.Fence) (store.Session, error) {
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
	case parent.ParentSessionID != "":
		return parent, agentRejection{pb.AgentReply_Rejected_CODE_NOT_ALLOWED, "agents cannot manage other agents"}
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
				Effort: row.Effort, Agent: sessions.ProtoAgentInfo(row), ProviderName: names[row.AgentInfo.ProviderID],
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

func (a *AgentService) agentUsage(ctx context.Context, tx store.Ops, parent store.Session, now int64) (*pb.AgentReply, error) {
	ps, err := tx.ListProviders(ctx, parent.UserID, now)
	if err != nil {
		return nil, err
	}
	online, err := a.cfg.Sessions.OnlineWorkers(ctx, parent.UserID)
	if err != nil {
		return nil, err
	}
	out := &pb.AgentReply_Providers{}
	for _, p := range ps {
		e := &pb.AgentReply_Providers_Entry{ProviderId: p.ID, Name: p.Name, Models: providers.ProtoModelUnion(p, online),
			MaxSessions: uint32(p.MaxSessions), LeasedSessions: uint32(p.LeasedSessions), Usage: providers.ProtoUsage(p.Usage),
			Kind: providers.ProtoKind(p.Kind)}
		e.Online = a.cfg.Sessions.ProviderOnline(p)
		out.Providers = append(out.Providers, e)
	}
	return &pb.AgentReply{Result: &pb.AgentReply_Providers_{Providers: out}}, nil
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
		parent, err := agentParent(ctx, tx, userID, fence)
		if err != nil {
			return err
		}
		if lease == nil {
			return &store.FencedError{Epoch: fence.Epoch}
		}
		if create.GetIssueNumber() != 0 {
			if _, err := tx.GetIssue(ctx, parent.ProjectID, create.GetIssueNumber(), false); err != nil {
				if errors.Is(err, store.ErrNotFound) {
					return agentRejection{pb.AgentReply_Rejected_CODE_NOT_FOUND, fmt.Sprintf("issue #%d not found in this project", create.GetIssueNumber())}
				}
				return err
			}
		}
		provider, err := tx.GetProvider(ctx, userID, create.GetProviderId(), now)
		if errors.Is(err, store.ErrNotFound) || errors.Is(err, store.ErrInvalid) {
			return agentRejection{pb.AgentReply_Rejected_CODE_PROVIDER_UNAVAILABLE, "provider does not offer this model"}
		}
		if err != nil {
			return err
		}
		workersOnline, err := a.cfg.Sessions.OnlineWorkers(ctx, userID)
		if err != nil {
			return err
		}
		workers := slices.DeleteFunc(slices.Clone(provider.WorkerIDs), func(worker string) bool { return !workersOnline[worker] })
		if !provider.OffersAny(create.GetModel(), workers) {
			return agentRejection{pb.AgentReply_Rejected_CODE_PROVIDER_UNAVAILABLE, "provider does not offer this model"}
		}
		kind := store.AgentKind(provider.Kind)
		if !store.ValidAgentEffort(kind, create.GetEffort()) ||
			!slices.ContainsFunc(workers, func(worker string) bool {
				return provider.OffersOn(worker, create.GetModel(), create.GetEffort())
			}) {
			return agentRejection{pb.AgentReply_Rejected_CODE_INVALID, "effort is unavailable for this provider and model"}
		}
		permissionMode := ""
		if kind == store.AgentClaudeCode {
			permissionMode = "bypassPermissions"
		}

		online, _ := a.cfg.Supports(parent.DefaultDeviceID, wire.FeaturePrepareWorkspace)
		if !online {
			return agentRejection{pb.AgentReply_Rejected_CODE_DEVICE_UNAVAILABLE, "the main session's device is offline"}
		}
		input, err := agentInput(id, create.GetPrompt(), false, now)
		if err != nil {
			return err
		}
		device, err := tx.GetIdentity(ctx, store.KindDevice, parent.DefaultDeviceID)
		if err != nil {
			return err
		}
		var local bool
		if kind == store.AgentCodex {
			local, err = placeCodexAgent(ctx, tx, device, provider, create.GetModel(), create.GetEffort())
			if err != nil {
				return err
			}
		}
		created, err := tx.CreateSession(ctx, store.Session{
			ID: id, Name: create.GetName(), ParentSessionID: parent.ID, UserID: userID, ProjectID: parent.ProjectID,
			ClaudeSessionID: claudeID, CreatedAt: now, DefaultDeviceID: parent.DefaultDeviceID, Agent: kind, Local: local,
			Model: create.GetModel(), Effort: create.GetEffort(), Fast: create.GetFast(), PermissionMode: permissionMode,
			AgentInfo: store.AgentInfo{ProviderID: provider.ID, Preparing: true},
		}, nil, store.DefaultMaxSessionsPerUser)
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
		dir, err := sessions.DefaultStartDirectory(ctx, tx, parent)
		if err != nil {
			return err
		}
		if _, problem := checkPath(dir, device.OS); len(dir) > store.MaxPathBytes || problem != "" || !isAbsolutePath(dir, device.OS) {
			return agentRejection{pb.AgentReply_Rejected_CODE_PREPARATION_FAILED, "WORKSPACE_ERROR_INVALID_REQUEST: main session has no absolute start directory on its default device"}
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

// placeCodexAgent selects the execution mode before the workspace preparation
// starts. The first lease selects the worker within that mode.
func placeCodexAgent(ctx context.Context, tx store.Ops, device store.Identity, provider store.Provider, model, effort string) (bool, error) {
	if device.MachineID == "" {
		return false, nil
	}
	if provider.Credential == store.ProviderCredentialCodexChatGPT {
		worker, err := tx.GetIdentity(ctx, store.KindWorker, provider.CodexWorkerID)
		if errors.Is(err, store.ErrNotFound) {
			return false, nil
		}
		return err == nil && worker.DeletedAt == 0 && worker.UserID == device.UserID && worker.MachineID == device.MachineID && provider.OffersOn(worker.ID, model, effort), err
	}
	workers, err := tx.ListMachineWorkers(ctx, device.UserID, device.MachineID)
	if err != nil {
		return false, err
	}
	for _, worker := range workers {
		agents, err := tx.ListWorkerAgents(ctx, worker.ID)
		if err != nil {
			return false, err
		}
		if agent, ok := agents.Get(store.AgentCodex); ok && agent.Runs() && agent.ProviderID == provider.ID && provider.OffersOn(worker.ID, model, effort) {
			return true, nil
		}
	}
	return false, nil
}
