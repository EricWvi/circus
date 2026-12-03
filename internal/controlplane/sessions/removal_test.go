package sessions_test

import (
	"context"
	"errors"
	"log/slog"
	"strings"
	"testing"
	"time"

	pb "github.com/EricWvi/circus/gen/go/circus/v1"
	"github.com/EricWvi/circus/internal/controlplane/sessions"
	"github.com/EricWvi/circus/internal/store"
	"github.com/EricWvi/circus/internal/testutil/wait"
	wc "github.com/EricWvi/circus/internal/testutil/workerclient"
)

func TestDeletingWorkerReplies(t *testing.T) {
	f := newFixture(t)
	c, events, epoch := held(t, f)
	must(t, f.st.MarkSessionDeleting(t.Context(), "s1", ms(f)))
	f.svc.Wake("s1", pb.WorkerEvent_Nudge_REASON_RELEASE)
	nudge(t, events, "s1", pb.WorkerEvent_Nudge_REASON_RELEASE)

	if st := call(t, c, wc.State("s1", epoch)).GetState().GetState(); !st.GetDeleting() || st.GetReadOnly() {
		t.Fatalf("deleting state = %v", st)
	}
	for _, r := range []*pb.SessionRequest{
		wc.TakeInputs("s1", epoch), wc.LaunchEnv("s1", epoch),
		wc.Op("s1", epoch, &pb.RequestApproval{ToolUseId: "q", Tool: "AskUserQuestion", Kind: pb.ApprovalKind_APPROVAL_KIND_QUESTION, InputJson: askInput}),
		wc.Op("s1", epoch, &pb.ConsumeGrant{ToolUseId: "t1", Tool: "bash", Device: "desk", MatchKey: strings.Repeat("0", 64)}),
	} {
		wantRejected(t, call(t, c, r), pb.SessionReply_Rejected_CODE_DELETING)
	}
	wantCallRejected(t, submit(t, c, &pb.SubmitCall{Device: "desk", Call: bash("late", "s1"), SessionEpoch: epoch, ToolUseId: "tu"}),
		pb.CallUpdate_Rejected_CODE_SESSION_DELETING)
	wantOk(t, call(t, c, wc.Append("s1", epoch, "", 1, &pb.TranscriptEntry{Json: `{}`})), false)
	s, err := f.st.GetSessionIncludingDeleting(t.Context(), "s1", ms(f))
	must(t, err)
	if s.TranscriptBytes != 0 {
		t.Fatalf("deleting append kept %d bytes", s.TranscriptBytes)
	}
	if l := call(t, c, wc.Acquire("s1", false)).GetLease(); !l.GetState().GetDeleting() {
		t.Fatalf("reattached lease = %v", l)
	}
	wantRejected(t, call(t, c, wc.Acquire("s1", true)), pb.SessionReply_Rejected_CODE_DELETING)
	if l := f.lease("s1"); l.Live(ms(f)) {
		t.Fatalf("fresh acquisition left the lease held: %+v", l)
	}
}

func TestTakeInputsAtUserTranscriptCap(t *testing.T) {
	f := newFixture(t, func(c *sessions.Config) { c.UserStorageQuotaBytes = 100 })
	c, events, epoch := held(t, f)
	first := call(t, c, wc.TakeInputs("s1", epoch)).GetInputs().GetInputs()
	if len(first) != 1 {
		t.Fatalf("initial inputs = %v", first)
	}
	if started := call(t, c, wc.Started("s1", epoch, 1, pb.TurnOrigin_TURN_ORIGIN_INPUT)); started.GetTurn() == nil {
		t.Fatalf("start = %v", started)
	}
	wantOk(t, call(t, c, wc.Append("s1", epoch, "", 1, &pb.TranscriptEntry{Json: strings.Repeat("x", 36)})), false)
	f.input("s1", "next", store.InputNormal)
	nudge(t, events, "s1", pb.WorkerEvent_Nudge_REASON_INPUT)
	wantRejected(t, call(t, c, wc.TakeInputs("s1", epoch)), pb.SessionReply_Rejected_CODE_STORAGE_FULL)
	if ended := call(t, c, wc.Ended("s1", epoch, 1, pb.TurnOutcome_TURN_OUTCOME_COMPLETED,
		&pb.ReportTurn_Persisted{InputIds: []string{first[0].GetInputId()}})); ended.GetTurn() == nil {
		t.Fatalf("end at user cap = %v", ended)
	}
	nudge(t, events, "s1", pb.WorkerEvent_Nudge_REASON_INPUT)
	wantRejected(t, call(t, c, wc.TakeInputs("s1", epoch)), pb.SessionReply_Rejected_CODE_STORAGE_FULL)
	wantOk(t, call(t, c, wc.Release("s1", epoch, pb.ReleaseLease_REASON_RELEASED)), false)
	f.waitReason("s1", pb.QueueReason_QUEUE_REASON_STORAGE_FULL)
	if s := f.get("s1"); s.State != store.SessionQueued || s.LastTurnOutcome != store.TurnCompleted || s.TurnCount != 1 {
		t.Fatalf("session at user cap = %+v", s)
	}
}

func TestDeletingLeaseRevokedAtGraceDeadline(t *testing.T) {
	logs := newCapture(slog.LevelWarn)
	pause := &pauseDeletingLeaseLoss{cleared: make(chan struct{}), resume: make(chan struct{})}
	f := newFixture(t, withLogger(logs), func(c *sessions.Config) {
		pause.Store, c.Store = c.Store, pause
		c.StopJobs = func(ctx context.Context, _, _ string) error {
			// Let the removal's Wake commit lease loss before removal
			// continues. The scheduler is still paused before revoking it.
			select {
			case <-pause.cleared:
				return nil
			case <-ctx.Done():
				return ctx.Err()
			}
		}
	})
	defer close(pause.resume)
	sessions.DisableUpkeep(f.svc)
	c, events, epoch := held(t, f)
	at := ms(f)
	must(t, f.st.MarkSessionDeleting(t.Context(), "s1", at))
	deadline := at + store.DeletingLeaseGraceMs
	for range 5 {
		f.clk.Advance(20 * time.Second)
		sessions.Extend(f.svc, t.Context())
	}
	l := f.lease("s1")
	if l.ExpiresAt != deadline {
		t.Fatalf("extended lease expires at %d, want %d", l.ExpiresAt, deadline)
	}
	_, err := f.st.ResumeLeases(t.Context(), l.WorkerID, l.BootID, l.ConnID,
		[]store.SessionEpoch{{SessionID: l.SessionID, Epoch: l.Epoch}}, ms(f), deadline+60_000)
	must(t, err)
	if got := f.lease("s1").ExpiresAt; got != deadline {
		t.Fatalf("resumed lease expires at %d, want %d", got, deadline)
	}
	if reply := call(t, c, wc.Acquire("s1", false)); reply.GetLease() == nil {
		t.Fatalf("reattach before deadline: %v", reply)
	}
	if got := f.lease("s1").ExpiresAt; got != deadline {
		t.Fatalf("reattached lease expires at %d, want %d", got, deadline)
	}
	sessions.Expire(f.svc, t.Context())
	f.clk.Advance(20 * time.Second)
	sessions.RemoveDeleting(f.svc, t.Context())
	select {
	case <-pause.cleared:
	default:
		t.Fatal("scheduler did not clear the expired lease during removal")
	}
	if _, err := f.st.GetSessionIncludingDeleting(t.Context(), "s1", ms(f)); err != nil {
		t.Fatalf("removal overtook lease revocation: %v", err)
	}
	pause.resume <- struct{}{}
	sessions.Expire(f.svc, t.Context())
	for {
		if revoked := next(t, events).GetLeaseRevoked(); revoked != nil {
			if revoked.GetEpoch() != epoch {
				t.Fatalf("wrong lease revoked: %v", revoked)
			}
			break
		}
	}
	sessions.Expire(f.svc, t.Context())
	f.settle()
	if records := logs.matching("revoking a deleting session lease after its grace period", "session_id", "s1"); len(records) != 1 {
		t.Fatalf("got %d grace expiry warnings", len(records))
	}
	sessions.RemoveDeleting(f.svc, t.Context())
	if _, err := f.st.GetSessionIncludingDeleting(t.Context(), "s1", ms(f)); !errors.Is(err, store.ErrNotFound) {
		t.Fatalf("session after revocation and removal: %v", err)
	}
}

// pauseDeletingLeaseLoss holds the scheduler between committing a deleting
// session's lease loss and notifying the worker.
type pauseDeletingLeaseLoss struct {
	store.Store
	cleared chan struct{}
	resume  chan struct{}
}

func (p *pauseDeletingLeaseLoss) SettleSession(ctx context.Context, id string, now int64) (store.SessionSettled, error) {
	settled, err := p.Store.SettleSession(ctx, id, now)
	if err == nil && settled.Loss != nil && settled.Session.Deleting {
		close(p.cleared)
		<-p.resume
	}
	return settled, err
}

func TestDeletionWaitsForStoredLeaseLoss(t *testing.T) {
	resume := make(chan struct{})
	f := newFixture(t, func(c *sessions.Config) {
		c.Store = holdLeaseEvaluation{Store: c.Store, resume: resume}
	})
	defer close(resume)
	sessions.DisableUpkeep(f.svc)
	f.session("s1", -1)
	ctx := t.Context()
	at := ms(f)
	deadline := at + store.DeletingLeaseGraceMs
	// A lease persisted by a previous control plane has no local binding.
	_, err := f.st.AcquireLease(ctx, store.LeaseRequest{SessionID: "s1", WorkerID: f.workers[0].Identity.ID,
		BootID: "old-boot", ConnID: "old-conn", Now: at, ExpiresAt: deadline})
	must(t, err)
	must(t, f.st.MarkSessionDeleting(ctx, "s1", at))
	f.clk.Advance(time.Duration(store.DeletingLeaseGraceMs) * time.Millisecond)
	_, _, err = f.st.ExtendLeasesAfterRestart(ctx, ms(f), deadline+60_000, nil, store.MaxPageSize)
	must(t, err)
	if got := f.lease("s1").ExpiresAt; got != deadline {
		t.Fatalf("restart extended the expired lease to %d, want %d", got, deadline)
	}
	sessions.RemoveDeleting(f.svc, ctx)
	if _, err := f.st.GetSessionIncludingDeleting(ctx, "s1", ms(f)); err != nil {
		t.Fatalf("removal overtook stored lease loss: %v", err)
	}
	sessions.Expire(f.svc, ctx)
	sessions.RemoveDeleting(f.svc, ctx)
	if _, err := f.st.GetSessionIncludingDeleting(ctx, "s1", ms(f)); !errors.Is(err, store.ErrNotFound) {
		t.Fatalf("session after expiry and removal: %v", err)
	}
}

// holdLeaseEvaluation leaves the durable lease untouched by the Wake during
// the deletion pass so the test controls when it is cleared.
type holdLeaseEvaluation struct {
	store.Store
	resume <-chan struct{}
}

func (p holdLeaseEvaluation) SettleSession(ctx context.Context, id string, now int64) (store.SessionSettled, error) {
	select {
	case <-p.resume:
		return p.Store.SettleSession(ctx, id, now)
	case <-ctx.Done():
		return store.SessionSettled{}, ctx.Err()
	}
}

func TestDeletionRemovesSessionWithOfflineDeviceJob(t *testing.T) {
	attempted := make(chan string, 2)
	f := newFixture(t, func(c *sessions.Config) {
		c.StopJobs = func(_ context.Context, _, id string) error {
			attempted <- id
			return context.DeadlineExceeded
		}
	})
	f.session("offline", -1)
	ctx := t.Context()
	_, err := f.st.PutJob(ctx, store.Job{DeviceID: f.device.ID, BootID: "boot", JobID: "job", UserID: f.user.ID,
		SessionID: "offline", State: store.JobRunning, LastSeq: 1})
	must(t, err)
	must(t, f.st.MarkSessionDeleting(ctx, "offline", ms(f)))
	f.clk.Advance(sessions.SweepInterval)
	wait.For(t, func() bool {
		_, err := f.st.GetSessionIncludingDeleting(ctx, "offline", ms(f))
		return errors.Is(err, store.ErrNotFound)
	})
	if len(attempted) != 1 {
		t.Fatalf("expected a job stop attempt, got %d", len(attempted))
	}
	owner, err := f.st.DeletedSessionOwner(ctx, "offline")
	must(t, err)
	if owner != f.user.ID {
		t.Fatalf("tombstone owner = %q", owner)
	}
	f.clk.Advance(time.Duration(store.DeletedSessionRetentionMs+1) * time.Millisecond)
	// The timer can skip its sweep while the previous pass is still
	// finishing project cleanup. Run the retention pass synchronously.
	sessions.RemoveDeleting(f.svc, ctx)
	if _, err := f.st.DeletedSessionOwner(ctx, "offline"); !errors.Is(err, store.ErrNotFound) {
		t.Fatalf("tombstone after retention: got error %v, want %v", err, store.ErrNotFound)
	}
}
