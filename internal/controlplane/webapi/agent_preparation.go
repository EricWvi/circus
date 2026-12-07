package webapi

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	pb "github.com/EricWvi/circus/gen/go/circus/v1"
	"github.com/EricWvi/circus/internal/controlplane/calls"
	"github.com/EricWvi/circus/internal/controlplane/ledgersnaps"
	"github.com/EricWvi/circus/internal/controlplane/sessions"
	"github.com/EricWvi/circus/internal/store"
	"github.com/EricWvi/circus/internal/wire"
)

const (
	preparationTimeout         = 2 * time.Minute
	preparationAttemptDeadline = preparationTimeout + 30*time.Second
	preparationMinBackoff      = 5 * time.Second
	preparationMaxBackoff      = 5 * time.Minute
)

func (a *AgentService) kickPreparation() {
	select {
	case a.kick <- struct{}{}:
	default:
	}
}

// Run resumes durable preparation attempts, including those without a waiter
// after server restart. At most store.MaxAgentPreparations calls can be watched.
func (a *AgentService) Run(ctx context.Context) {
	var runners sync.WaitGroup
	defer runners.Wait()
	for ctx.Err() == nil {
		a.scanPreparations(ctx, &runners)
		select {
		case <-ctx.Done():
			return
		case <-a.kick:
		case <-a.cfg.Clock.After(time.Second):
		}
	}
}

func (a *AgentService) scanPreparations(ctx context.Context, runners *sync.WaitGroup) {
	const page = store.MaxPageSize
	rows, err := a.cfg.Store.ListSessions(ctx, store.SessionFilter{PreparingOnly: true, Oldest: true,
		After: a.after, Limit: page, Now: a.cfg.Clock.Now().UnixMilli()})
	if err != nil {
		if ctx.Err() == nil {
			a.cfg.Logger.WarnContext(ctx, "scan agent preparations", "error", err)
		}
		return
	}
	for _, child := range rows {
		a.mu.Lock()
		if len(a.active) >= store.MaxAgentPreparations {
			a.mu.Unlock()
			return
		}
		a.after = &store.SessionCursor{LastActivityAt: child.LastActivityAt, ID: child.ID}
		if a.active[child.ID] {
			a.mu.Unlock()
			continue
		}
		a.active[child.ID] = true
		a.mu.Unlock()
		runners.Go(func() {
			defer func() {
				a.mu.Lock()
				delete(a.active, child.ID)
				a.mu.Unlock()
			}()
			if err := a.prepareAgent(ctx, child); err != nil && !errors.Is(err, store.ErrNotFound) && ctx.Err() == nil {
				a.cfg.Logger.WarnContext(ctx, "prepare agent", "session_id", child.ID, "error", err)
			}
		})
	}
	if len(rows) < page {
		a.after = nil
	}
}

func (a *AgentService) prepareAgent(ctx context.Context, child store.Session) error {
	for {
		current, err := a.cfg.Store.GetSession(ctx, child.ID, a.cfg.Clock.Now().UnixMilli())
		if err != nil || !current.AgentInfo.Preparing {
			return err
		}
		p, err := a.cfg.Store.GetAgentPreparation(ctx, child.ID)
		if err != nil {
			return err
		}
		if delay := time.UnixMilli(p.NextAttemptAt).Sub(a.cfg.Clock.Now()); delay > 0 {
			select {
			case <-a.cfg.Clock.After(delay):
			case <-ctx.Done():
				return ctx.Err()
			}
		}
		keepSlot, err := a.prepareAttempt(ctx, current, p)
		if err != nil || !keepSlot {
			return err
		}
	}
}

func (a *AgentService) prepareAttempt(ctx context.Context, child store.Session, p store.AgentPreparation) (bool, error) {
	device, err := a.cfg.Store.GetIdentity(ctx, store.KindDevice, child.DefaultDeviceID)
	if errors.Is(err, store.ErrNotFound) || (err == nil && device.DeletedAt != 0) {
		return false, a.failPreparation(ctx, child, pb.AgentReply_Rejected_CODE_PREPARATION_FAILED, pb.WorkspaceError_WORKSPACE_ERROR_DEVICE_REVOKED.String())
	}
	if err != nil {
		return false, err
	}
	online, supported := a.cfg.Supports(device.ID, wire.FeaturePrepareWorkspace)
	if !online {
		return false, a.parkOfflinePreparation(ctx, p)
	}
	if !supported {
		return false, a.failPreparation(ctx, child, pb.AgentReply_Rejected_CODE_PREPARATION_FAILED, "WORKSPACE_ERROR_DAEMON_FAULT: device does not support workspace preparation")
	}
	if !p.SlotHeld {
		held, err := a.cfg.Store.HoldAgentPreparationSlot(ctx, child.ID)
		if err != nil || !held {
			return false, err
		}
		p.SlotHeld = true
	}
	call := &pb.DeviceCall{CallId: p.CallID, SessionId: store.WorktreeSessionPrefix + child.ID,
		TimeoutMs: uint32(preparationTimeout.Milliseconds()),
		Tool: &pb.DeviceCall_PrepareWorkspace{PrepareWorkspace: &pb.PrepareWorkspaceRequest{
			ResumeJobId: p.ResumeJobID, Worktree: &pb.PrepareWorkspaceRequest_Worktree{
				Dir: p.Dir, Base: p.Base, Name: child.Name, SetupScript: p.SetupScript,
			},
		}},
	}
	attempt, cancel := context.WithTimeout(ctx, preparationAttemptDeadline)
	defer cancel()
	sub, err := a.cfg.Submit(attempt, child.UserID, device.Name, call)
	if errors.Is(err, calls.ErrDeviceOffline) {
		return false, a.parkOfflinePreparation(ctx, p)
	}
	if errors.Is(err, calls.ErrResultUnavailable) {
		return true, a.retryPreparation(ctx, child, p, true, false)
	}
	if errors.Is(err, calls.ErrOverloaded) {
		return true, a.retryPreparation(ctx, child, p, false, false)
	}
	if err != nil && errors.Is(attempt.Err(), context.DeadlineExceeded) {
		return a.preparationTimedOut(ctx, device.ID, p)
	}
	if err != nil {
		return false, err
	}
	defer sub.Close()
	for {
		update, err := sub.Next(attempt)
		if errors.Is(err, calls.ErrResultUnavailable) {
			return true, a.retryPreparation(ctx, child, p, true, false)
		}
		if err != nil && errors.Is(attempt.Err(), context.DeadlineExceeded) {
			return a.preparationTimedOut(ctx, device.ID, p)
		}
		if err != nil {
			return false, err
		}
		switch u := update.GetUpdate().(type) {
		case *pb.CallUpdate_Result:
			return true, a.prepared(ctx, child, device, p, u.Result)
		case *pb.CallUpdate_Offline:
			p.SlotHeld = false
			return false, a.retryPreparation(ctx, child, p, false, false)
		case *pb.CallUpdate_Unknown_:
			if online, _ := a.cfg.Supports(device.ID, wire.FeaturePrepareWorkspace); !online {
				return false, a.parkOfflinePreparation(ctx, p)
			}
		case *pb.CallUpdate_Lost_:
			return true, a.retryPreparation(ctx, child, p, true, false)
		case *pb.CallUpdate_Cancelled_:
			return false, a.failPreparation(ctx, child, pb.AgentReply_Rejected_CODE_PREPARATION_FAILED, pb.WorkspaceError_WORKSPACE_ERROR_CANCELLED.String())
		case *pb.CallUpdate_Rejected_:
			switch u.Rejected.GetCode() {
			case pb.CallUpdate_Rejected_CODE_OVERLOADED, pb.CallUpdate_Rejected_CODE_STORE_UNAVAILABLE, pb.CallUpdate_Rejected_CODE_DEVICE_SHUTTING_DOWN:
				return true, a.retryPreparation(ctx, child, p, false, false)
			default:
				return false, a.failPreparation(ctx, child, pb.AgentReply_Rejected_CODE_PREPARATION_FAILED, pb.WorkspaceError_WORKSPACE_ERROR_DAEMON_FAULT.String())
			}
		}
	}
}

func (a *AgentService) parkOfflinePreparation(ctx context.Context, p store.AgentPreparation) error {
	if !p.SlotHeld {
		return nil
	}
	call, err := a.cfg.Store.GetCall(ctx, p.CallID)
	if err != nil && !errors.Is(err, store.ErrNotFound) {
		return err
	}
	// A retry may be waiting under a new call ID that has yet to be
	// dispatched. Only a background job needs a slot across that gap.
	undispatched := p.ResumeJobID == "" && call.DispatchedBootID == ""
	if undispatched || call.State == store.CallUnknown || call.State == store.CallOffline {
		p.SlotHeld = false
		return a.cfg.Store.PutAgentPreparation(ctx, p)
	}
	return nil
}

func (a *AgentService) preparationTimedOut(ctx context.Context, deviceID string, p store.AgentPreparation) (bool, error) {
	online, _ := a.cfg.Supports(deviceID, wire.FeaturePrepareWorkspace)
	// An unknown call may still finish. Resubscribe using the same call ID
	// to recover its result, and leave the slot available if the device left.
	p.SlotHeld = online
	a.backoffPreparation(&p)
	return online, a.cfg.Store.PutAgentPreparation(ctx, p)
}

func (a *AgentService) backoffPreparation(p *store.AgentPreparation) {
	p.RetryDelayMS = min(preparationMaxBackoff.Milliseconds(), max(preparationMinBackoff.Milliseconds(), 2*p.RetryDelayMS))
	p.NextAttemptAt = a.cfg.Clock.Now().UnixMilli() + p.RetryDelayMS
}

func (a *AgentService) retryPreparation(ctx context.Context, child store.Session, p store.AgentPreparation, lost, background bool) error {
	if lost {
		p.LostAttempts++
		if p.LostAttempts >= 3 {
			return a.failPreparation(ctx, child, pb.AgentReply_Rejected_CODE_PREPARATION_FAILED, pb.WorkspaceError_WORKSPACE_ERROR_INTERRUPTED.String())
		}
	}
	id, err := agentCallID()
	if err != nil {
		return err
	}
	p.CallID = id
	if background {
		p.NextAttemptAt, p.RetryDelayMS = 0, 0
	} else {
		a.backoffPreparation(&p)
	}
	return a.cfg.Store.PutAgentPreparation(ctx, p)
}

func (a *AgentService) prepared(ctx context.Context, child store.Session, device store.Identity, p store.AgentPreparation, result *pb.DeviceResult) error {
	got := result.GetPrepareWorkspace()
	switch got.GetOutcome() {
	case pb.PrepareWorkspaceResult_OUTCOME_READY:
		shared := got.GetAction() == pb.PrepareWorkspaceResult_ACTION_NOT_REPOSITORY
		worktree := got.GetAction() == pb.PrepareWorkspaceResult_ACTION_WORKTREE_CREATED
		if store.CheckWorkspacePath(got.GetPath()) != nil ||
			!(shared && got.GetBranch() == "" && got.GetBaseCommit() == "" ||
				worktree && got.GetBranch() == "agent/"+child.Name && got.GetBaseCommit() != "") {
			break
		}
		info := child.AgentInfo
		info.Path, info.Branch, info.BaseCommit, info.Preparing, info.SharedDirectory =
			got.GetPath(), got.GetBranch(), got.GetBaseCommit(), false, shared
		return a.finishPreparation(ctx, child, device, info, got.GetSetupOutput())
	case pb.PrepareWorkspaceResult_OUTCOME_IN_BACKGROUND:
		if store.CheckID("workspace job id", got.GetJobId()) != nil {
			break
		}
		p.ResumeJobID, p.LostAttempts = got.GetJobId(), 0
		return a.retryPreparation(ctx, child, p, false, true)
	case pb.PrepareWorkspaceResult_OUTCOME_FAILED:
		code := got.GetError()
		if code == pb.WorkspaceError_WORKSPACE_ERROR_BUSY {
			current, err := a.cfg.Store.GetSession(ctx, child.ID, a.cfg.Clock.Now().UnixMilli())
			if err != nil {
				return err
			}
			if current.AgentInfo.ShutdownAt == 0 {
				return a.retryPreparation(ctx, child, p, false, false)
			}
		}
		if code > 0 && pb.WorkspaceError_name[int32(code)] != "" {
			msg := code.String()
			if detail := clipAgentText(got.GetErrorDetail(), 3<<10); detail != "" {
				msg += ": " + detail
			}
			return a.failPreparation(ctx, child, pb.AgentReply_Rejected_CODE_PREPARATION_FAILED,
				msg, got.GetSetupOutput())
		}
	}
	return a.failPreparation(ctx, child, pb.AgentReply_Rejected_CODE_PREPARATION_FAILED, pb.WorkspaceError_WORKSPACE_ERROR_DAEMON_FAULT.String())
}

func setupFailureText(detail, output string, limit int) string {
	if output == "" {
		return detail
	}
	output = strings.ToValidUTF8(output, "�")
	if len(detail)+1+len(output) <= limit {
		return detail + "\n" + output
	}
	// Reserve enough space for the marker even with the largest byte count.
	cut := len(detail) + 1 + len(output) + len("\n[truncated: 9223372036854775807 earlier bytes of setup output]") - limit
	for !utf8.RuneStart(output[cut]) {
		cut++
	}
	return fmt.Sprintf("%s\n[truncated: %d earlier bytes of setup output]\n%s", detail, cut, output[cut:])
}

func (a *AgentService) finishPreparation(ctx context.Context, child store.Session, device store.Identity, info store.AgentInfo, output string) error {
	a.mu.Lock()
	defer a.mu.Unlock()
	var ready store.Session
	ledger := false
	err := a.cfg.Store.Tx(ctx, func(ctx context.Context, tx store.Ops) error {
		now := a.cfg.Clock.Now().UnixMilli()
		current, err := tx.GetSession(ctx, child.ID, now)
		if err != nil {
			return err
		}
		if current.AgentInfo.ShutdownAt != 0 {
			ready = current
			return tx.FinishAgentPreparation(ctx, current, info, "", false, false, now)
		}
		pin, local, derived, err := placeSessionWithProvider(ctx, tx, child.UserID, "", device, child.Agent, child.Model, info.ProviderID, now)
		if err != nil {
			return err
		}
		if err := tx.FinishAgentPreparation(ctx, child, info, pin, local, derived, now); err != nil {
			return err
		}
		ready, err = tx.GetSession(ctx, child.ID, now)
		if err != nil {
			return err
		}
		if a.cfg.KickLedger == nil || ready.State == store.SessionReadOnly {
			return nil
		}
		project, err := tx.GetProject(ctx, ready.UserID, ready.ProjectID)
		if err != nil || !project.LedgerEnabled {
			return err
		}
		head, err := tx.GetLedgerHead(ctx, ready.ProjectID)
		if err != nil {
			return err
		}
		ledger = true
		return tx.CreateSessionLedger(ctx, ledgersnaps.NewSessionLedger(ready, head))
	})
	if err != nil {
		return err
	}
	wait := a.waiting[child.ID]
	if ready.AgentInfo.ShutdownAt != 0 {
		wait.settle(agentShutdownReply())
		return nil
	}
	wait.settle(agentCreated(ready, output))
	if ledger {
		a.cfg.KickLedger(child.ID)
	}
	a.cfg.Sessions.Wake(child.ID, pb.WorkerEvent_Nudge_REASON_INPUT)
	return nil
}

func (a *AgentService) failPreparation(ctx context.Context, child store.Session, code pb.AgentReply_Rejected_Code, message string, output ...string) error {
	a.mu.Lock()
	defer a.mu.Unlock()
	wait := a.waiting[child.ID]
	answer := wait.available()
	note, reply := message, message
	if len(output) != 0 {
		note = setupFailureText(message, output[0], 8<<10)
		if answer {
			reply = setupFailureText(message, output[0], 12<<10)
		}
	}
	var removed, shutdown, inserted bool
	now := a.cfg.Clock.Now().UnixMilli()
	err := a.cfg.Store.Tx(ctx, func(ctx context.Context, tx store.Ops) error {
		current, err := tx.GetSessionIncludingDeleting(ctx, child.ID, now)
		if errors.Is(err, store.ErrNotFound) || (err == nil && (current.Deleting || !current.AgentInfo.Preparing)) {
			return nil
		}
		if err != nil {
			return err
		}
		if err := tx.FailAgentPreparation(ctx, current, "", now); err != nil {
			return err
		}
		shutdown = current.AgentInfo.ShutdownAt != 0
		if shutdown {
			return nil
		}
		removed = true
		if !answer {
			inserted, err = tx.RecordAgentSetupFailure(ctx, current, note, now)
		}
		return err
	})
	if err != nil {
		return err
	}
	switch {
	case shutdown:
		wait.settle(agentShutdownReply())
	case !removed:
		wait.settle(a.replyError(ctx, store.ErrNotFound))
	default:
		a.cfg.Bus.Deleted(child.ID)
		if inserted {
			a.cfg.Sessions.Wake(child.ParentSessionID, pb.WorkerEvent_Nudge_REASON_INPUT)
		}
		if answer {
			wait.failureNote = func() { a.recordUnansweredSetupFailure(context.WithoutCancel(ctx), child, note) }
			wait.settle(agentRejection{code, reply}.reply())
		}
	}
	return nil
}

func (a *AgentService) recordUnansweredSetupFailure(ctx context.Context, child store.Session, message string) {
	ctx, cancel := context.WithTimeout(ctx, sessions.StoreTimeout)
	defer cancel()
	inserted, err := a.cfg.Store.RecordAgentSetupFailure(ctx, child, message, a.cfg.Clock.Now().UnixMilli())
	if err != nil {
		a.cfg.Logger.WarnContext(ctx, "record unanswered agent preparation failure", "session_id", child.ID, "error", err)
		return
	}
	if inserted {
		a.cfg.Sessions.Wake(child.ParentSessionID, pb.WorkerEvent_Nudge_REASON_INPUT)
	}
}
