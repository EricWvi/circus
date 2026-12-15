package storetest

import (
	"context"
	"fmt"
	"strings"
	"testing"

	"github.com/EricWvi/circus/internal/store"
)

// testMatchKey: a match key is exactly 64 lowercase hex digits.
func testMatchKey(t *testing.T, b Backend) {
	s, _ := open(t, b)
	ctx := t.Context()
	f := seed(t, s)
	createSession(t, s, f, "s1")
	fence := acquire(t, s, "s1", "w1", "b1", t0)
	good := mk("ls")
	for _, bad := range []string{
		"", good[:63], good + "0", strings.ToUpper(good), good[:63] + "g", "ls",
	} {
		a := newApproval("a-bad", "x")
		a.MatchKey = bad
		_, err := s.RequestApproval(ctx, fence, a)
		mustIs(t, err, store.ErrInvalid)
		_, err = s.ConsumeGrant(ctx, fence, store.GrantKey{Tool: "bash", DeviceID: "d1", MatchKey: bad}, "tu", 1)
		mustIs(t, err, store.ErrInvalid)
	}
	a := newApproval("a-good", "x")
	a.MatchKey = good
	_, err := s.RequestApproval(ctx, fence, a)
	must(t, err)
	_, err = s.ConsumeGrant(ctx, fence, store.GrantKey{Tool: "bash", DeviceID: "d1", MatchKey: good}, strings.Repeat("t", store.MaxIDBytes+1), 1)
	mustIs(t, err, store.ErrInvalid)
}

func bindRetries(t testing.TB, s store.Store, f store.Fence, seq int64, ids ...string) {
	t.Helper()
	_, err := s.TakeInputs(context.Background(), f)
	must(t, err)
	report(t, s, f, store.TurnReport{Phase: store.TurnStarted, LocalSeq: seq, ApprovalInputIDs: ids})
}

func approveGrant(t testing.TB, s store.Store, fence store.Fence, id, key string, at int64) {
	t.Helper()
	ctx := context.Background()
	_, err := s.RequestApproval(ctx, fence, newApproval(id, key))
	must(t, err)
	_, err = s.ResolveApproval(ctx, store.ApprovalResolution{ApprovalID: id, Approve: true, At: at, Input: store.Input{InputID: "retry-" + id, Text: "retry"}})
	must(t, err)
}

// testConsumeGrantReplay: a tool call consumes at most one grant; its
// resent request gets the same answer while that grant would be valid.
func testConsumeGrantReplay(t *testing.T, b Backend) {
	s, _ := open(t, b)
	ctx := t.Context()
	f := seed(t, s)
	createSession(t, s, f, "s1")
	fence := at(acquire(t, s, "s1", "w1", "b1", t0), t0+1)
	approveGrant(t, s, fence, "a1", "make", t0+2)
	approveGrant(t, s, fence, "a2", "make", t0+3)
	bindRetries(t, s, fence, 1, "retry-a1", "retry-a2")
	key := store.GrantKey{Tool: "bash", DeviceID: "d1", MatchKey: mk("make")}
	other := store.GrantKey{Tool: "bash", DeviceID: "d1", MatchKey: mk("rm")}
	consume := func(now int64, k store.GrantKey, tu string) bool {
		t.Helper()
		ok, err := s.ConsumeGrant(ctx, at(fence, now), k, tu, 1)
		must(t, err)
		return ok
	}
	mustEqual(t, "first", consume(t0+10, key, "tu1"), true)
	mustEqual(t, "replay", consume(t0+11, key, "tu1"), true)
	mustEqual(t, "replay with another key", consume(t0+11, other, "tu1"), false)
	// The replays consumed nothing more: one grant is left.
	recs, err := s.GetSessionRecords(ctx, at(fence, t0+12), records(store.RecordGrants))
	must(t, err)
	mustEqual(t, "unconsumed grants", len(recs.Grants), 1)
	mustEqual(t, "second call", consume(t0+12, key, "tu2"), true)
	mustEqual(t, "nothing left", consume(t0+13, key, "tu3"), false)
	mustEqual(t, "still valid", consume(t0+1000, key, "tu1"), true)
	report(t, s, fence, store.TurnReport{Phase: store.TurnEnded, LocalSeq: 1})
	mustEqual(t, "replay after end", consume(t0+1000, key, "tu1"), false)
	mustEqual(t, "other replay after end", consume(t0+1000, key, "tu2"), false)

	// Consumed grants kept for replay: at most MaxSessionGrants, the
	// oldest consumption dropped first.
	createSession(t, s, f, "s2")
	f2 := at(acquire(t, s, "s2", "w1", "b1", t0), t0+1)
	for i := range store.MaxSessionGrants + 1 {
		id := fmt.Sprint("g", i)
		approveGrant(t, s, f2, id, id, t0+10)
		bindRetries(t, s, f2, 1, "retry-"+id)
		must(t, s.PatchSessionRecords(ctx, f2, store.RecordsPatch{Persisted: store.TurnPersisted{InputIDs: []string{"retry-" + id}}}))
		ok, err := s.ConsumeGrant(ctx, at(f2, t0+20+int64(i)), store.GrantKey{Tool: "bash", DeviceID: "d1", MatchKey: mk(id)}, "tu-"+id, 1)
		must(t, err)
		mustEqual(t, "consumed "+id, ok, true)
	}
	replay := func(id string) bool {
		ok, err := s.ConsumeGrant(ctx, at(f2, t0+500), store.GrantKey{Tool: "bash", DeviceID: "d1", MatchKey: mk(id)}, "tu-"+id, 1)
		must(t, err)
		return ok
	}
	mustEqual(t, "oldest consumption forgotten", replay("g0"), false)
	mustEqual(t, "newest kept", replay(fmt.Sprint("g", store.MaxSessionGrants)), true)
	mustEqual(t, "second oldest kept", replay("g1"), true)
}

// testEventBatches: a worker's event batches follow the PublishEvents
// sequence rule; an invalid batch at the next sequence is consumed and
// recorded as dropped.
func testEventBatches(t *testing.T, b Backend) {
	s, _ := open(t, b)
	ctx := t.Context()
	f := seed(t, s)
	createSession(t, s, f, "s1")
	fence := acquire(t, s, "s1", "w1", "b1", t0)
	ev := func(kind string) []store.EventInput {
		return []store.EventInput{{Kind: kind, Payload: []byte(`{}`), At: t0}}
	}
	pub := func(fe store.Fence, seq int64, events []store.EventInput) (store.EventsAppended, error) {
		return s.AppendEvents(ctx, "s1", &store.EventPublish{Fence: fe, BatchSeq: seq}, events, store.DefaultMaxViewBytes)
	}
	last := func() int64 { return getSession(t, s, "s1").LastEventSeq }

	r, err := pub(fence, 1, ev("ASSISTANT"))
	must(t, err)
	mustEqual(t, "first", r, store.EventsAppended{Seqs: []int64{1}})
	r, err = pub(fence, 1, ev("ASSISTANT"))
	must(t, err)
	mustEqual(t, "repeat", []any{r.Deduplicated, last()}, []any{true, int64(1)})
	// A gap consumes nothing.
	_, err = pub(fence, 3, ev("ASSISTANT"))
	mustIs(t, err, store.ErrInvalid)
	// The next batch, invalid: consumed, recorded, nothing stored.
	// In the caller's Tx: a result with a nil error, so the consumption
	// commits.
	must(t, s.Tx(ctx, func(ctx context.Context, tx store.Ops) error {
		var err error
		r, err = tx.AppendEvents(ctx, "s1", &store.EventPublish{Fence: fence, BatchSeq: 2}, ev(store.EventKindTranscriptGapAccepted), store.DefaultMaxViewBytes)
		return err
	}))
	mustIs(t, r.DropReason, store.ErrInvalid)
	mustEqual(t, "dropped", []any{r.Dropped, last(), getSession(t, s, "s1").DroppedEventBatches}, []any{true, int64(1), int64(1)})
	r, err = pub(fence, 2, ev("ASSISTANT"))
	must(t, err)
	mustEqual(t, "dropped batch consumed", r.Deduplicated, true)
	r, err = pub(fence, 3, ev(strings.Repeat("k", store.MaxCodeBytes+1)))
	must(t, err)
	mustIs(t, r.DropReason, store.ErrInvalid)
	mustEqual(t, "over-cap kind dropped", []any{r.Dropped, getSession(t, s, "s1").DroppedEventBatches}, []any{true, int64(2)})
	r, err = pub(fence, 4, ev("RESULT"))
	must(t, err)
	mustEqual(t, "continues", r.Seqs, []int64{2})
	// Turn boundaries, accepted inputs, new and resolved approvals, session states,
	// workspace changes and the live-only queue and worker announcements
	// are control-plane-only, like gap acceptance.
	for i, kind := range []string{store.EventKindTurnInterrupted, store.EventKindTurnStopped, store.EventKindInputAccepted,
		store.EventKindApprovalPending, store.EventKindApprovalResolved, store.EventKindSessionState, store.EventKindWorkspace, store.EventKindQueue, store.EventKindWorker} {
		batch := int64(i + 5)
		r, err = pub(fence, batch, append(ev("ASSISTANT"), ev(kind)...))
		must(t, err)
		mustIs(t, r.DropReason, store.ErrInvalid)
		mustEqual(t, "reserved boundary batch dropped", []any{r.Dropped, last()}, []any{true, int64(2)})
		r, err = pub(fence, batch, ev(kind))
		must(t, err)
		mustEqual(t, "dropped retry consumed", r.Deduplicated, true)
	}
	// Fenced: nothing consumed.
	stale := fence
	stale.ConnID = "old"
	_, err = pub(stale, 5, ev("RESULT"))
	mustFenced(t, err, fence.Epoch)
	// A new epoch numbers from 1 again.
	_, err = s.ReleaseLease(ctx, fence)
	must(t, err)
	next := acquire(t, s, "s1", "w1", "b1", t0+1)
	_, err = pub(next, 2, ev("RESULT"))
	mustIs(t, err, store.ErrInvalid)
	r, err = pub(next, 1, ev("RESULT"))
	must(t, err)
	mustEqual(t, "new epoch", r.Seqs, []int64{3})
	// A batch of live-only events reaches the store empty: consumed,
	// nothing stored, not counted as dropped.
	r, err = pub(next, 2, nil)
	must(t, err)
	mustEqual(t, "empty batch", []any{r.Dropped, r.Deduplicated, len(r.Seqs), last(), getSession(t, s, "s1").DroppedEventBatches},
		[]any{false, false, 0, int64(3), int64(11)})
	r, err = pub(next, 2, nil)
	must(t, err)
	mustEqual(t, "empty batch consumed", r.Deduplicated, true)
	_, err = s.AppendEvents(ctx, "s1", nil, nil, store.DefaultMaxViewBytes)
	mustIs(t, err, store.ErrInvalid)
	// A batch holds at most MaxEventBatch events.
	many := func(n int) []store.EventInput {
		out := make([]store.EventInput, n)
		for i := range out {
			out[i] = store.EventInput{Kind: "ASSISTANT", At: t0}
		}
		return out
	}
	_, err = s.AppendEvents(ctx, "s1", nil, many(store.MaxEventBatch+1), store.DefaultMaxViewBytes)
	mustIs(t, err, store.ErrInvalid)
	r, err = s.AppendEvents(ctx, "s1", nil, many(store.MaxEventBatch), store.DefaultMaxViewBytes)
	must(t, err)
	mustEqual(t, "a full batch", len(r.Seqs), store.MaxEventBatch)
	// The control plane records the gap kind.
	cp, err := s.AppendEvents(ctx, "s1", nil, ev(store.EventKindTranscriptGapAccepted), store.DefaultMaxViewBytes)
	must(t, err)
	mustEqual(t, "control plane", cp.Seqs, []int64{4 + store.MaxEventBatch})
}

// testReleaseRepeated: a resent ReleaseLease of the holder that lost the
// lease is ok and changes nothing until another epoch is acquired.
func testReleaseRepeated(t *testing.T, b Backend) {
	s, _ := open(t, b)
	ctx := t.Context()
	f := seed(t, s)
	addWorker(t, s, "w2", "u1")
	createSession(t, s, f, "s1")
	f1 := acquire(t, s, "s1", "w1", "b1", t0)
	loss, err := s.ReleaseLease(ctx, f1)
	must(t, err)
	mustEqual(t, "released", loss.Repeated, false)
	resend := f1
	resend.ConnID, resend.Now = "new-conn", t0+5
	loss, err = s.ReleaseLease(ctx, resend)
	must(t, err)
	mustEqual(t, "resent", []any{loss.Repeated, loss.Released.WorkerID, loss.Interrupted}, []any{true, "", false})
	for _, other := range []store.Fence{
		{SessionID: "s1", Epoch: f1.Epoch, WorkerID: "w2", BootID: "b1", ConnID: "c", Now: t0 + 6},
		{SessionID: "s1", Epoch: f1.Epoch, WorkerID: "w1", BootID: "b2", ConnID: "c", Now: t0 + 6},
		{SessionID: "s1", Epoch: f1.Epoch + 1, WorkerID: "w1", BootID: "b1", ConnID: "c", Now: t0 + 6},
	} {
		_, err = s.ReleaseLease(ctx, other)
		mustFenced(t, err, f1.Epoch)
	}
	// Lost by expiry: the holder's late release is a resend too.
	f2 := acquire(t, s, "s1", "w1", "b2", t0+10)
	_, err = s.ExpireLeases(ctx, t0+10+ttl, 10)
	must(t, err)
	loss, err = s.ReleaseLease(ctx, at(f2, t0+10+ttl+1))
	must(t, err)
	mustEqual(t, "after expiry", loss.Repeated, true)
	// Another epoch acquired: the resend is fenced.
	f3 := acquire(t, s, "s1", "w2", "b9", t0+20+ttl)
	_, err = s.ReleaseLease(ctx, at(f2, t0+21+ttl))
	mustFenced(t, err, f3.Epoch)
}

// testAcquireFresh: a fresh acquisition by the holder takes the lease
// anew: next epoch, lease-loss rule applied and reported.
func testAcquireFresh(t *testing.T, b Backend) {
	s, _ := open(t, b)
	ctx := t.Context()
	f := seed(t, s)
	addWorker(t, s, "w2", "u1")
	createSession(t, s, f, "s1")
	old := acquire(t, s, "s1", "w1", "b1", t0)
	submit(t, s, newInput("s1", 1))
	_, err := s.TakeInputs(ctx, old)
	must(t, err)
	report(t, s, old, store.TurnReport{LocalSeq: 1, Phase: store.TurnStarted})
	req := leaseReq("s1", "w1", "b1", "c2", t0+1)
	req.Fresh = true
	r, err := s.AcquireLease(ctx, req)
	must(t, err)
	mustEqual(t, "fresh", []any{r.Lease.Epoch, r.Reattached, r.Loss != nil && r.Loss.Interrupted, r.Session.State},
		[]any{old.Epoch + 1, false, true, store.SessionIdle})
	_, err = s.CheckFence(ctx, at(old, t0+2))
	mustFenced(t, err, old.Epoch+1)
	next := store.Fence{SessionID: "s1", Epoch: r.Lease.Epoch, WorkerID: "w1", BootID: "b1", ConnID: "c2", Now: t0 + 2}
	taken, err := s.TakeInputs(ctx, next)
	must(t, err)
	mustEqual(t, "requeued input taken again", inputIDs(taken), []string{"s1-in1"})
	// Fresh by another worker while held: refused.
	req = leaseReq("s1", "w2", "b2", "c3", t0+3)
	req.Fresh = true
	_, err = s.AcquireLease(ctx, req)
	mustIs(t, err, store.ErrLeaseHeld)
	// On a read-only session a plain reattach still works.
	err = MakeReadOnly(ctx, s, "s1", t0+4)
	must(t, err)
	r, err = s.AcquireLease(ctx, leaseReq("s1", "w1", "b1", "c4", t0+5))
	must(t, err)
	mustEqual(t, "reattach on read-only", r.Reattached, true)
	// A non-holder is refused and changes nothing.
	req = leaseReq("s1", "w2", "b2", "c5", t0+6)
	req.Fresh = true
	_, err = s.AcquireLease(ctx, req)
	mustIs(t, err, store.ErrReadOnly)
	l, err := s.GetLease(ctx, "s1")
	must(t, err)
	mustEqual(t, "lease kept", []any{l.WorkerID, l.Epoch}, []any{"w1", next.Epoch})
	// The holder's fresh acquisition: refused, and the lease released for
	// it, so it is not left unreleasable.
	req = leaseReq("s1", "w1", "b1", "c6", t0+7)
	req.Fresh = true
	// In the caller's Tx, as the lease reply does: a result with a nil
	// error, so the Tx commits the release.
	must(t, s.Tx(ctx, func(ctx context.Context, tx store.Ops) error {
		var err error
		r, err = tx.AcquireLease(ctx, req)
		return err
	}))
	mustIs(t, r.Refusal, store.ErrReadOnly)
	mustEqual(t, "released for it", []any{r.Released, r.Loss != nil, r.Loss.Released.Epoch, r.Session.State},
		[]any{true, true, next.Epoch, store.SessionReadOnly})
	l, err = s.GetLease(ctx, "s1")
	must(t, err)
	mustEqual(t, "lease gone", []any{l.WorkerID, l.Epoch}, []any{"", next.Epoch})
	// Its resent release is recognized; a second fresh attempt is only a
	// refusal.
	loss, err := s.ReleaseLease(ctx, at(next, t0+8))
	must(t, err)
	mustEqual(t, "resend", loss.Repeated, true)
	r, err = s.AcquireLease(ctx, req)
	mustIs(t, err, store.ErrReadOnly)
	mustEqual(t, "nothing more", []any{r.Loss, r.Released}, []any{(*store.LeaseLoss)(nil), false})

	// A broken session: the fresh holder's lease is released too, the
	// session stays broken and the refusal is ErrBroken.
	createSession(t, s, f, "s2")
	b1 := acquireOn(t, s, "s2", "w1", "b1", "c1", t0)
	report(t, s, b1, store.TurnReport{LocalSeq: 1, Phase: store.TurnEnded, Outcome: store.TurnError, TranscriptIncomplete: true})
	req = leaseReq("s2", "w1", "b1", "c2", t0+1)
	req.Fresh = true
	r, err = s.AcquireLease(ctx, req)
	must(t, err)
	mustIs(t, r.Refusal, store.ErrBroken)
	mustEqual(t, "broken released", []any{r.Released, r.Session.State}, []any{true, store.SessionBroken})
	l, err = s.GetLease(ctx, "s2")
	must(t, err)
	mustEqual(t, "broken lease gone", l.WorkerID, "")
	// A non-fresh reattach is refused only for a non-holder.
	_, err = s.AcquireLease(ctx, leaseReq("s2", "w1", "b1", "c3", t0+2))
	mustIs(t, err, store.ErrBroken)
}

// testExtendLeasesAfterRestart: every held lease, expired or not, is
// extended to at least the given expiry; released leases are untouched.
func testExtendLeasesAfterRestart(t *testing.T, b Backend) {
	s, _ := open(t, b)
	ctx := t.Context()
	f := seed(t, s)
	for _, id := range []string{"s1", "s2", "s3"} {
		createSession(t, s, f, id)
	}
	acquire(t, s, "s1", "w1", "b1", t0) // expires t0+ttl
	f2 := acquire(t, s, "s2", "w1", "b1", t0)
	_, err := s.ExtendLeases(ctx, []store.LeaseKey{{SessionID: "s2", Epoch: f2.Epoch, WorkerID: "w1", BootID: "b1", ConnID: f2.ConnID}}, t0, t0+100*ttl)
	must(t, err)
	f3 := acquire(t, s, "s3", "w1", "b1", t0)
	_, err = s.ReleaseLease(ctx, f3)
	must(t, err)
	restart := t0 + 10*ttl // down far longer than a lease lifetime
	n := extendAfterRestart(t, s, restart, restart+ttl, store.MaxPageSize)
	mustEqual(t, "extended", n, 1)
	losses, err := s.ExpireLeases(ctx, restart, 10)
	must(t, err)
	mustEqual(t, "nothing expires at restart", len(losses), 0)
	for id, want := range map[string]int64{"s1": restart + ttl, "s2": t0 + 100*ttl, "s3": 0} {
		l, err := s.GetLease(ctx, id)
		must(t, err)
		mustEqual(t, "expiry of "+id, l.ExpiresAt, want)
	}
	res, err := s.ResumeLeases(ctx, "w1", "b1", "c-new", []store.SessionEpoch{{SessionID: "s1", Epoch: 1}}, restart+1, restart+1+ttl)
	must(t, err)
	must(t, res[0].Err)
}

// testRecoverSession: accepting a broken session's transcript gap revokes
// its lease, returns it to idle or queued and records the gap event.
func testRecoverSession(t *testing.T, b Backend) {
	s, _ := open(t, b)
	ctx := t.Context()
	f := seed(t, s)
	createSession(t, s, f, "s1")
	fence := acquire(t, s, "s1", "w1", "b1", t0)
	_, err := s.RecoverSession(ctx, "s1", true, t0+1, store.DefaultMaxViewBytes)
	mustIs(t, err, store.ErrNotBroken)
	report(t, s, fence, store.TurnReport{LocalSeq: 1, Phase: store.TurnEnded, Outcome: store.TurnError, TranscriptIncomplete: true})
	submit(t, s, newInput("s1", 1))
	_, err = s.RecoverSession(ctx, "s1", false, t0+2, store.DefaultMaxViewBytes)
	mustIs(t, err, store.ErrInvalid)
	mustEqual(t, "still broken", getSession(t, s, "s1").State, store.SessionBroken)
	r, err := s.RecoverSession(ctx, "s1", true, t0+3, store.DefaultMaxViewBytes)
	must(t, err)
	mustEqual(t, "recovered", []any{r.Session.State, r.Loss != nil, r.Loss.Released.Epoch, r.Loss.Session.State},
		[]any{store.SessionQueued, true, fence.Epoch, store.SessionQueued})
	page, err := s.ReadEvents(ctx, store.EventFilter{SessionID: "s1", Limit: 10, MaxBytes: 1 << 20})
	must(t, err)
	mustEqual(t, "gap event", []any{len(page.Events), page.Events[0].Kind, page.Events[0].Seq}, []any{1, store.EventKindTranscriptGapAccepted, r.EventSeq})
	// The revoked epoch is fenced; the next holder takes the next one.
	_, err = s.TakeInputs(ctx, at(fence, t0+4))
	mustFenced(t, err, fence.Epoch)
	mustEqual(t, "next epoch", acquire(t, s, "s1", "w1", "b2", t0+5).Epoch, fence.Epoch+1)

	// Without a lease or pending work: idle, no loss.
	createSession(t, s, f, "s2")
	f2 := acquire(t, s, "s2", "w1", "b1", t0)
	report(t, s, f2, store.TurnReport{LocalSeq: 1, Phase: store.TurnEnded, Outcome: store.TurnError, TranscriptIncomplete: true})
	_, err = s.ReleaseLease(ctx, f2)
	must(t, err)
	r, err = s.RecoverSession(ctx, "s2", true, t0+6, store.DefaultMaxViewBytes)
	must(t, err)
	mustEqual(t, "idle", []any{r.Session.State, r.Loss}, []any{store.SessionIdle, (*store.LeaseLoss)(nil)})
	_, err = s.RecoverSession(ctx, "ghost", true, t0, store.DefaultMaxViewBytes)
	mustIs(t, err, store.ErrNotFound)
}

// testTranscriptGapMark: the mark is a gap the user accepted and the model
// has not been told of. Breaking does not set it, recovery sets it to the
// turn that broke, repair never touches it, and only an acknowledgement
// of the equal value clears it.
func testTranscriptGapMark(t *testing.T, b Backend) {
	s, _ := open(t, b)
	ctx := t.Context()
	f := seed(t, s)
	addWorker(t, s, "w2", "u1")
	addWorker(t, s, "w3", "u1")
	createSession(t, s, f, "s1")
	fence := acquire(t, s, "s1", "w1", "b1", t0)
	gap := func() int64 { return getSession(t, s, "s1").TranscriptGapTurnNo }
	incomplete := func(fe store.Fence, seq int64) int64 {
		t.Helper()
		return report(t, s, fe, store.TurnReport{LocalSeq: seq, Phase: store.TurnEnded, Outcome: store.TurnError, TranscriptIncomplete: true}).Turn.TurnNo
	}
	broke := incomplete(fence, 1)
	incomplete(fence, 2) // still broken: not the turn that broke
	mustEqual(t, "a break alone is not the mark", gap(), int64(0))

	// Recovery: the turn that broke, kept for the next holder.
	r, err := s.RecoverSession(ctx, "s1", true, t0+1, store.DefaultMaxViewBytes)
	must(t, err)
	mustEqual(t, "set by recovery", r.Session.TranscriptGapTurnNo, broke)
	a, err := s.AcquireLease(ctx, leaseReq("s1", "w2", "b2", "c2", t0+2))
	must(t, err)
	mustEqual(t, "in the lease reply", a.Session.TranscriptGapTurnNo, broke)
	next := store.Fence{SessionID: "s1", Epoch: a.Lease.Epoch, WorkerID: "w2", BootID: "b2", ConnID: "c2", Now: t0 + 3}
	// 0 acknowledges nothing; another value changes nothing.
	must(t, s.PatchSessionRecords(ctx, next, store.RecordsPatch{Persisted: store.TurnPersisted{GapNoticeTurnNo: 0}}))
	report(t, s, next, store.TurnReport{LocalSeq: 1, Phase: store.TurnEnded, Persisted: store.TurnPersisted{GapNoticeTurnNo: broke + 1}})
	mustEqual(t, "unequal ack", gap(), broke)
	// Another break and its repair leave the mark alone.
	incomplete(next, 2)
	mustEqual(t, "break keeps the mark", gap(), broke)
	_, _, err = s.TranscriptRepaired(ctx, next)
	must(t, err)
	mustEqual(t, "repair keeps the mark", gap(), broke)
	must(t, s.PatchSessionRecords(ctx, next, store.RecordsPatch{Persisted: store.TurnPersisted{GapNoticeTurnNo: broke}}))
	mustEqual(t, "acknowledged by patch", gap(), int64(0))

	// A later break, after the repair, is a new turn that broke.
	broke2 := incomplete(next, 3)
	r, err = s.RecoverSession(ctx, "s1", true, t0+4, store.DefaultMaxViewBytes)
	must(t, err)
	mustEqual(t, "second recovery", r.Session.TranscriptGapTurnNo, broke2)
	a, err = s.AcquireLease(ctx, leaseReq("s1", "w3", "b3", "c3", t0+5))
	must(t, err)
	last := store.Fence{SessionID: "s1", Epoch: a.Lease.Epoch, WorkerID: "w3", BootID: "b3", ConnID: "c3", Now: t0 + 6}
	report(t, s, last, store.TurnReport{LocalSeq: 1, Phase: store.TurnEnded, Persisted: store.TurnPersisted{GapNoticeTurnNo: broke2}})
	mustEqual(t, "acknowledged by ENDED", gap(), int64(0))

	// Where an acknowledgement is not allowed.
	_, err = s.ReportTurn(ctx, last, store.TurnReport{LocalSeq: 2, Phase: store.TurnStarted, Origin: store.TurnFromInput, At: t0 + 7,
		Persisted: store.TurnPersisted{GapNoticeTurnNo: 1}})
	mustIs(t, err, store.ErrInvalid)
	_, err = s.ReportTurn(ctx, last, store.TurnReport{LocalSeq: 2, Phase: store.TurnEnded, Outcome: store.TurnError, At: t0 + 7,
		TranscriptIncomplete: true, Origin: store.TurnFromInput, Persisted: store.TurnPersisted{GapNoticeTurnNo: 1}})
	mustIs(t, err, store.ErrInvalid)
	mustIs(t, s.PatchSessionRecords(ctx, last, store.RecordsPatch{Persisted: store.TurnPersisted{GapNoticeTurnNo: -1}}), store.ErrInvalid)
}

// testTurnRules: STARTED takes the epoch's next local_seq and closes an
// unended predecessor as interrupted; a late ENDED for that turn applies
// its marks and transcript state but keeps its outcome; an ENDED for a
// turn never started is refused. Recovery's LastTurnInterrupted means a
// turn closed without ENDED by a lost lease, until a turn starts.
func testTurnRules(t *testing.T, b Backend) {
	s, _ := open(t, b)
	ctx := t.Context()
	f := seed(t, s)
	addWorker(t, s, "w2", "u1")
	createSession(t, s, f, "s1")
	fence := acquire(t, s, "s1", "w1", "b1", t0)
	turn := func(seq int64, ph store.TurnPhase, at int64, p store.TurnPersisted, incomplete bool) (store.TurnReported, error) {
		return s.ReportTurn(ctx, fence, store.TurnReport{LocalSeq: seq, Phase: ph, Origin: store.TurnFromInput,
			Outcome: func() store.TurnOutcome {
				if seq == 1 && ph == store.TurnEnded {
					return store.TurnStopped
				}
				return store.TurnCompleted
			}(), Usage: store.TurnUsage{InputTokens: 7}, At: at, Persisted: p, TranscriptIncomplete: incomplete})
	}
	_, err := turn(2, store.TurnStarted, t0+1, store.TurnPersisted{}, false)
	mustIs(t, err, store.ErrInvalid) // the first is 1
	_, err = turn(1, store.TurnEnded, t0+1, store.TurnPersisted{}, false)
	mustIs(t, err, store.ErrInvalid) // never started
	must(t, errOf(turn(1, store.TurnStarted, t0+1, store.TurnPersisted{}, false)))
	r, err := turn(1, store.TurnStarted, t0+2, store.TurnPersisted{}, false)
	must(t, err)
	mustEqual(t, "repeat", []any{r.Duplicate, r.Session.TurnCount}, []any{true, int64(1)})
	_, err = turn(3, store.TurnStarted, t0+2, store.TurnPersisted{}, false)
	mustIs(t, err, store.ErrInvalid) // skips 2

	// STARTED 2 closes turn 1, whose ENDED never came.
	submit(t, s, newInput("s1", 1))
	_, err = s.TakeInputs(ctx, fence)
	must(t, err)
	r, err = turn(2, store.TurnStarted, t0+3, store.TurnPersisted{}, false)
	must(t, err)
	turns, err := s.ListTurns(ctx, store.TurnFilter{SessionID: "s1", Limit: 10})
	must(t, err)
	mustEqual(t, "closed by its successor", []any{turns[0].Outcome, turns[0].EndedAt, r.Session.State, r.Session.LastTurnOutcome},
		[]any{store.TurnInterrupted, t0 + 3, store.SessionRunning, store.TurnInterrupted})
	checkTurnBoundary(t, s, "s1", 1, t0+3, store.TurnInterrupted)
	rec, err := s.GetRecovery(ctx, fence)
	must(t, err)
	mustEqual(t, "a turn has started since", rec.LastTurnInterrupted, false)
	// Its late ENDED: marks applied and usage recorded, outcome and end
	// time kept.
	r, err = turn(1, store.TurnEnded, t0+4, store.TurnPersisted{InputIDs: []string{"s1-in1"}}, false)
	must(t, err)
	mustEqual(t, "late ENDED", []any{r.Duplicate, r.Turn.Outcome, r.Turn.EndedAt, r.Turn.Usage, r.Session.Usage, r.Session.State},
		[]any{false, store.TurnInterrupted, t0 + 3, store.TurnUsage{InputTokens: 7}, store.TurnUsage{InputTokens: 7}, store.SessionRunning})
	taken, err := s.TakeInputs(ctx, fence)
	must(t, err)
	mustEqual(t, "marks applied", len(taken), 0)
	r, err = turn(1, store.TurnEnded, t0+5, store.TurnPersisted{}, false)
	must(t, err)
	mustEqual(t, "repeated late ENDED", r.Duplicate, true)
	checkTurnBoundary(t, s, "s1", 1, t0+3, store.TurnInterrupted)
	r, err = turn(2, store.TurnEnded, t0+6, store.TurnPersisted{}, false)
	must(t, err)
	mustEqual(t, "turn 2 ends", []any{r.Session.State, r.Session.Usage.InputTokens, r.Session.LastTurnOutcome},
		[]any{store.SessionIdle, int64(14), store.TurnCompleted})

	// A worker-reported INTERRUPTED outcome is not "closed without ENDED".
	must(t, errOf(turn(3, store.TurnStarted, t0+7, store.TurnPersisted{}, false)))
	_, err = s.ReportTurn(ctx, fence, store.TurnReport{LocalSeq: 3, Phase: store.TurnEnded, Outcome: store.TurnInterrupted, At: t0 + 8})
	must(t, err)
	rec, err = s.GetRecovery(ctx, fence)
	must(t, err)
	mustEqual(t, "reported interrupt", rec.LastTurnInterrupted, false)
	// A confirmed user stop has its own outcome and the same recovery rule.
	must(t, errOf(turn(4, store.TurnStarted, t0+8, store.TurnPersisted{}, false)))
	stopped, err := s.ReportTurn(ctx, fence, store.TurnReport{LocalSeq: 4, Phase: store.TurnEnded, Outcome: store.TurnStopped, At: t0 + 9})
	must(t, err)
	mustEqual(t, "confirmed stop", stopped.Session.LastTurnOutcome, store.TurnStopped)
	rec, err = s.GetRecovery(ctx, fence)
	must(t, err)
	mustEqual(t, "reported stop", rec.LastTurnInterrupted, false)
	// A late incomplete ENDED of a closed turn still breaks the session,
	// with that turn as the one that broke it.
	must(t, errOf(turn(5, store.TurnStarted, t0+9, store.TurnPersisted{}, false)))
	must(t, errOf(turn(6, store.TurnStarted, t0+10, store.TurnPersisted{}, false))) // closes 5
	r, err = turn(5, store.TurnEnded, t0+11, store.TurnPersisted{}, true)
	must(t, err)
	mustEqual(t, "late incomplete", []any{r.Session.State, r.Turn.Outcome}, []any{store.SessionBroken, store.TurnInterrupted})

	// A lease lost mid-turn: the next holder's recovery says so until a
	// turn starts; local_seq starts over in the new epoch.
	_, err = s.ExpireLeases(ctx, t0+ttl, 10)
	must(t, err)
	rr, err := s.RecoverSession(ctx, "s1", true, t0+ttl+1, store.DefaultMaxViewBytes)
	must(t, err)
	mustEqual(t, "the turn that broke", rr.Session.TranscriptGapTurnNo, r.Turn.TurnNo)
	next := at(acquire(t, s, "s1", "w2", "b2", t0+ttl+2), t0+ttl+3)
	rec, err = s.GetRecovery(ctx, next)
	must(t, err)
	mustEqual(t, "closed by lease loss", rec.LastTurnInterrupted, true)
	_, err = s.ReportTurn(ctx, next, store.TurnReport{LocalSeq: 6, Phase: store.TurnStarted, Origin: store.TurnFromInput, At: t0 + ttl + 3})
	mustIs(t, err, store.ErrInvalid)
	report(t, s, next, store.TurnReport{LocalSeq: 1, Phase: store.TurnStarted})
	rec, err = s.GetRecovery(ctx, next)
	must(t, err)
	mustEqual(t, "a turn started", rec.LastTurnInterrupted, false)
}

// testRepairOutsideBroken: TranscriptRepaired changes nothing in any state
// but broken.
func testRepairOutsideBroken(t *testing.T, b Backend) {
	s, _ := open(t, b)
	ctx := t.Context()
	f := seed(t, s)
	createSession(t, s, f, "s1")
	fence := acquire(t, s, "s1", "w1", "b1", t0)
	check := func(want store.SessionState) {
		t.Helper()
		before := getSession(t, s, "s1")
		mustEqual(t, "state before", before.State, want)
		after, repaired, err := s.TranscriptRepaired(ctx, at(fence, t0+50))
		must(t, err)
		mustEqual(t, "unchanged by repair", after, before)
		mustEqual(t, "no repair reported", repaired, false)
	}
	check(store.SessionIdle)
	report(t, s, fence, store.TurnReport{LocalSeq: 1, Phase: store.TurnStarted})
	check(store.SessionRunning)
	err := MakeReadOnly(ctx, s, "s1", t0+2)
	must(t, err)
	check(store.SessionReadOnly)
}

// testUnpersistedCallCap: admission refuses a session's call past
// MaxUnpersistedSessionCalls model calls not yet persisted. Project context
// still uses an active slot but has no model result to recover or persist.
func testUnpersistedCallCap(t *testing.T, b Backend) {
	s, _ := open(t, b)
	ctx := t.Context()
	f := seed(t, s)
	createSession(t, s, f, "s1")
	fence := acquire(t, s, "s1", "w1", "b1", t0)
	projectContext := newCall("context", f)
	projectContext.Tool, projectContext.ToolUseID = "project_context", "circus-context-1"
	must(t, s.AdmitSessionCall(ctx, fence, projectContext.CallID, 1, true))
	createIn(t, s, projectContext, store.CallRunning)
	mustIs(t, s.AdmitSessionCall(ctx, fence, "next", 1, false), store.ErrTooManyCalls)
	mustIs(t, s.AdmitSessionCall(ctx, fence, "next-context", 1, true), store.ErrTooManyCalls)
	changed, err := s.TransitionCall(ctx, projectContext.CallID, store.CallExpect{States: []store.CallState{store.CallRunning}}, store.CallCompleted, store.CallPatch{})
	must(t, err)
	mustEqual(t, "context completed", changed, true)
	next := acquire(t, s, "s1", "w1", "b2", t0+ttl)
	mustEqual(t, "new lease epoch", next.Epoch, fence.Epoch+1)
	fence = next
	rec, err := s.GetRecovery(ctx, fence)
	must(t, err)
	mustEqual(t, "recovery call count", len(rec.Calls), 0)
	page, err := s.ListCalls(ctx, store.CallFilter{SessionID: "s1", Recovery: true, Limit: 1})
	must(t, err)
	mustEqual(t, "paged recovery call count", len(page), 0)
	mustEqual(t, "context still queryable", getCall(t, s, projectContext.CallID).State, store.CallCompleted)
	sample := newCall("output-read", f)
	sample.Tool, sample.ToolUseID = "bash", "circus-output-sample"
	createIn(t, s, sample, store.CallRunning)
	pruned, err := s.PruneOutputCalls(ctx, t0+ttl, 1)
	must(t, err)
	mustEqual(t, "running sample retained", pruned, 0)
	_, err = s.TransitionCall(ctx, sample.CallID, store.CallExpect{States: []store.CallState{store.CallRunning}},
		store.CallCompleted, store.CallPatch{FinishedAt: t0 + ttl})
	must(t, err)
	rec, err = s.GetRecovery(ctx, fence)
	must(t, err)
	mustEqual(t, "settled sample excluded from recovery", len(rec.Calls), 0)
	// Admission still has room for the last model call at the same boundary.
	must(t, s.Tx(ctx, func(ctx context.Context, tx store.Ops) error {
		for i := range store.MaxUnpersistedSessionCalls - 1 {
			sessionCall(t, tx, f, fmt.Sprint("c", i), "s1", store.CallCompleted)
		}
		return nil
	}))
	must(t, s.AdmitSessionCall(ctx, fence, "next", store.DefaultMaxActiveSessionCalls, false))
	sessionCall(t, s, f, "last", "s1", store.CallCompleted)
	mustIs(t, s.AdmitSessionCall(ctx, fence, "next", store.DefaultMaxActiveSessionCalls, false), store.ErrTooManyCalls)
	must(t, s.AdmitSessionCall(ctx, fence, "next-context", store.DefaultMaxActiveSessionCalls, true))
	pruned, err = s.PruneOutputCalls(ctx, t0+ttl-1, 1)
	must(t, err)
	mustEqual(t, "sample within its reconnect window retained", pruned, 0)
	pruned, err = s.PruneOutputCalls(ctx, t0+ttl, 1)
	must(t, err)
	mustEqual(t, "settled output sample pruned", pruned, 1)
	_, err = s.GetCall(ctx, sample.CallID)
	mustIs(t, err, store.ErrNotFound)
	mustEqual(t, "model call still exists", getCall(t, s, "c0").State, store.CallCompleted)
	// An existing call does not count against itself.
	must(t, s.AdmitSessionCall(ctx, fence, "last", store.DefaultMaxActiveSessionCalls, false))
	// Persisting one makes room.
	report(t, s, fence, store.TurnReport{LocalSeq: 1, Phase: store.TurnEnded, Persisted: store.TurnPersisted{CallIDs: []string{"c0"}}})
	must(t, s.AdmitSessionCall(ctx, fence, "next", store.DefaultMaxActiveSessionCalls, false))
}

// testTranscriptFullInTx: a charge cap's refusal stops the session, and the
// stop commits in the caller's Tx because the refusal is a result.
func testTranscriptFullInTx(t *testing.T, b Backend) {
	s, _ := open(t, b)
	ctx := t.Context()
	f := seed(t, s)
	createSession(t, s, f, "s1")
	fence := acquire(t, s, "s1", "w1", "b1", t0)
	q := store.TranscriptQuota{MaxEntryBytes: 100, MaxSessionBytes: 100}
	var r store.TranscriptAppended
	must(t, s.Tx(ctx, func(ctx context.Context, tx store.Ops) error {
		var err error
		r, err = tx.AppendTranscript(ctx, fence, store.TranscriptBatch{BatchSeq: 1, Entries: []store.TranscriptEntry{{JSON: []byte(strings.Repeat("x", 200))}}}, q)
		return err
	}))
	mustIs(t, r.FullReason, store.ErrTranscriptFull)
	sess := getSession(t, s, "s1")
	mustEqual(t, "read-only", []any{r.Full, r.BecameReadOnly, r.Inserted, sess.State, sess.TranscriptBytes}, []any{true, true, 0, store.SessionReadOnly, int64(0)})
	// A repeat leaves the read-only state unchanged.
	again, err := s.AppendTranscript(ctx, fence, store.TranscriptBatch{BatchSeq: 1, Entries: []store.TranscriptEntry{{JSON: []byte(strings.Repeat("x", 200))}}}, q)
	must(t, err)
	mustEqual(t, "full again", []any{again.Full, again.BecameReadOnly}, []any{true, false})
	// The holder may still flush what fits.
	ok, err := s.AppendTranscript(ctx, fence, store.TranscriptBatch{BatchSeq: 1, Entries: []store.TranscriptEntry{{JSON: []byte("{}")}}}, q)
	must(t, err)
	mustEqual(t, "flush after the stop", []any{ok.Inserted, ok.Full}, []any{1, false})
}

// A successor interrupts the previous turn and drops its unused grant.
func testGrantReplayTrim(t *testing.T, b Backend) {
	s, _ := open(t, b)
	ctx := t.Context()
	f := seed(t, s)
	createSession(t, s, f, "s1")
	fence := at(acquire(t, s, "s1", "w1", "b1", t0), t0+1)
	approveGrant(t, s, fence, "g0", "g0", t0+10)
	bindRetries(t, s, fence, 1, "retry-g0")
	must(t, s.PatchSessionRecords(ctx, fence, store.RecordsPatch{Persisted: store.TurnPersisted{InputIDs: []string{"retry-g0"}}}))
	report(t, s, fence, store.TurnReport{Phase: store.TurnStarted, LocalSeq: 2})
	ok, err := s.ConsumeGrant(ctx, fence, store.GrantKey{Tool: "bash", DeviceID: "d1", MatchKey: mk("g0")}, "tu-g0", 2)
	must(t, err)
	mustEqual(t, "not available to successor", ok, false)
	recs, err := s.GetSessionRecords(ctx, fence, records(store.RecordGrants))
	must(t, err)
	mustEqual(t, "unused grant dropped", len(recs.Grants), 0)
}

// testHasLiveLease: a worker boot has a live lease while it holds one that
// has not expired.
func testHasLiveLease(t *testing.T, b Backend) {
	s, _ := open(t, b)
	ctx := t.Context()
	f := seed(t, s)
	createSession(t, s, f, "s1")
	live := func(boot string, now int64) bool {
		ok, err := s.HasLiveLease(ctx, "w1", boot, now)
		must(t, err)
		return ok
	}
	mustEqual(t, "before", live("b1", t0), false)
	fence := acquire(t, s, "s1", "w1", "b1", t0)
	mustEqual(t, "held", []bool{live("b1", t0), live("b2", t0), live("b1", t0+ttl)}, []bool{true, false, false})
	_, err := s.ReleaseLease(ctx, fence)
	must(t, err)
	mustEqual(t, "released", live("b1", t0), false)
	_, err = s.HasLiveLease(ctx, "", "b1", t0)
	mustIs(t, err, store.ErrInvalid)
}

// testRegisterSessionJob: the control plane registers a session call's
// device job without a fence; calls outside a session are skipped.
func testRegisterSessionJob(t *testing.T, b Backend) {
	s, _ := open(t, b)
	ctx := t.Context()
	f := seed(t, s)
	createSession(t, s, f, "s1")
	fence := acquire(t, s, "s1", "w1", "b1", t0)
	sessionCall(t, s, f, "c1", "s1", store.CallCompleted)
	sessionCall(t, s, f, "loose", "no-such-session", store.CallCompleted)
	sessionCall(t, s, f, "early", "s1", store.CallAccepted)
	ok, err := s.RegisterSessionJob(ctx, store.SessionJob{CallID: "c1", JobID: "j1", ToolUseID: "tu", Description: "d", OutputPath: "/out", CreatedAt: t0})
	must(t, err)
	mustEqual(t, "registered", ok, true)
	for _, id := range []string{"loose", "early", "ghost"} {
		ok, err := s.RegisterSessionJob(ctx, store.SessionJob{CallID: id, JobID: "j"})
		must(t, err)
		mustEqual(t, "skipped "+id, ok, false)
	}
	r, err := s.GetSessionRecords(ctx, fence, store.RecordsRequest{Sections: store.RecordJobs, MaxBytes: 1 << 20})
	must(t, err)
	mustEqual(t, "jobs", len(r.Jobs), 1)
	mustEqual(t, "job", []any{r.Jobs[0].CallID, r.Jobs[0].JobID, r.Jobs[0].DeviceID, r.Jobs[0].OutputPath}, []any{"c1", "j1", "d1", "/out"})
	_, err = s.RegisterSessionJob(ctx, store.SessionJob{CallID: "c1", JobID: ""})
	mustIs(t, err, store.ErrInvalid)

	// A repeat with an empty description or output path keeps the stored
	// ones; non-empty ones replace them.
	ok, err = s.RegisterSessionJob(ctx, store.SessionJob{CallID: "c1", JobID: "j1", ToolUseID: "tu"})
	must(t, err)
	mustEqual(t, "repeat", ok, true)
	r, err = s.GetSessionRecords(ctx, fence, store.RecordsRequest{Sections: store.RecordJobs, MaxBytes: 1 << 20})
	must(t, err)
	mustEqual(t, "kept", []string{r.Jobs[0].Description, r.Jobs[0].OutputPath}, []string{"d", "/out"})
	ok, err = s.RegisterSessionJob(ctx, store.SessionJob{CallID: "c1", JobID: "j1", ToolUseID: "tu", Description: "d2", OutputPath: "/out2"})
	must(t, err)
	mustEqual(t, "replace", ok, true)
	r, err = s.GetSessionRecords(ctx, fence, store.RecordsRequest{Sections: store.RecordJobs, MaxBytes: 1 << 20})
	must(t, err)
	mustEqual(t, "replaced", []string{r.Jobs[0].Description, r.Jobs[0].OutputPath}, []string{"d2", "/out2"})
	ok, err = s.RegisterSessionJob(ctx, store.SessionJob{CallID: "c1", JobID: "j1", ToolUseID: "tu", Description: "d", OutputPath: "/out"})
	must(t, err)
	mustEqual(t, "restore", ok, true)

	// The same device job under another call of the session: ErrExists,
	// nothing written.
	sessionCall(t, s, f, "c2", "s1", store.CallCompleted)
	_, err = s.RegisterSessionJob(ctx, store.SessionJob{CallID: "c2", JobID: "j1"})
	mustIs(t, err, store.ErrExists)
	r, err = s.GetSessionRecords(ctx, fence, store.RecordsRequest{Sections: store.RecordJobs, MaxBytes: 1 << 20})
	must(t, err)
	mustEqual(t, "after the conflict", []string{r.Jobs[0].CallID, fmt.Sprint(len(r.Jobs))}, []string{"c1", "1"})

	// A call of another user naming the session registers nothing.
	must(t, s.CreateUser(ctx, store.User{ID: "u2", Name: "other", CreatedAt: t0}))
	must(t, s.CreateIdentity(ctx, store.Identity{Kind: store.KindDevice, ID: "d2", UserID: "u2", Name: "desk", MachineID: "m2", CreatedAt: t0}))
	foreign := newCall("foreign", f)
	foreign.UserID, foreign.DeviceID, foreign.SessionID, foreign.ToolUseID = "u2", "d2", "s1", "tu-foreign"
	createIn(t, s, foreign, store.CallCompleted)
	ok, err = s.RegisterSessionJob(ctx, store.SessionJob{CallID: "foreign", JobID: "j9", Description: "foreign text"})
	must(t, err)
	mustEqual(t, "another user's call", ok, false)
	r, err = s.GetSessionRecords(ctx, fence, store.RecordsRequest{Sections: store.RecordJobs, MaxBytes: 1 << 20})
	must(t, err)
	mustEqual(t, "jobs after another user's call", len(r.Jobs), 1)

	// Exactly MaxSessionJobs rows; one more is refused with nothing
	// written, and a repeat at the cap still updates.
	first := 0
	if b.LargeFixtures != nil {
		first = store.MaxSessionJobs - 2
		b.LargeFixtures.SessionJobs(t, s, fence, f.device, first)
	}
	must(t, s.Tx(ctx, func(ctx context.Context, tx store.Ops) error {
		for i := first; i < store.MaxSessionJobs; i++ {
			sessionCall(t, tx, f, fmt.Sprint("cap", i), "s1", store.CallCompleted)
		}
		return nil
	}))
	for i := first; i < store.MaxSessionJobs-1; i++ {
		ok, err := s.RegisterSessionJob(ctx, store.SessionJob{CallID: fmt.Sprint("cap", i), JobID: fmt.Sprint("k", i)})
		must(t, err)
		mustEqual(t, "under the cap", ok, true)
	}
	last := fmt.Sprint("cap", store.MaxSessionJobs-1)
	_, err = s.RegisterSessionJob(ctx, store.SessionJob{CallID: last, JobID: "over"})
	mustIs(t, err, store.ErrLimit)
	ok, err = s.RegisterSessionJob(ctx, store.SessionJob{CallID: "c1", JobID: "j1", OutputPath: "/again"})
	must(t, err)
	mustEqual(t, "repeat at the cap", ok, true)
	all, err := s.GetSessionRecords(ctx, fence, store.RecordsRequest{Sections: store.RecordJobs, MaxBytes: store.MaxTranscriptPageBytes})
	must(t, err)
	mustEqual(t, "jobs at the cap", []any{len(all.Jobs), all.Next == nil}, []any{store.MaxSessionJobs, true})
	for _, j := range all.Jobs {
		if j.CallID == last {
			t.Fatalf("refused job written: %+v", j)
		}
		if j.CallID == "c1" && j.OutputPath != "/again" {
			t.Fatalf("repeat not applied: %+v", j)
		}
	}
}

func testGrantHandoff(t *testing.T, b Backend) {
	s, _ := open(t, b)
	ctx := t.Context()
	f := seed(t, s)
	createSession(t, s, f, "s1")
	first := acquire(t, s, "s1", "w1", "b1", t0)
	approveGrant(t, s, first, "active", "command", t0+1)
	approveGrant(t, s, first, "queued", "command", t0+2)
	bindRetries(t, s, first, 1, "retry-active", "retry-queued")
	must(t, s.PatchSessionRecords(ctx, first, store.RecordsPatch{Persisted: store.TurnPersisted{InputIDs: []string{"retry-active"}}}))
	addWorker(t, s, "w2", "u1")
	second := acquire(t, s, "s1", "w2", "b2", t0+86400000)
	recs, err := s.GetSessionRecords(ctx, second, records(store.RecordGrants))
	must(t, err)
	mustEqual(t, "only the undelivered retry crosses epochs", len(recs.Grants), 1)
	mustEqual(t, "queued retry", recs.Grants[0].InputID, "retry-queued")
	bindRetries(t, s, second, 1, "retry-queued")
	key := store.GrantKey{Tool: "bash", DeviceID: "d1", MatchKey: mk("command")}
	ok, err := s.ConsumeGrant(ctx, second, key, "old", 1)
	must(t, err)
	mustEqual(t, "late call cannot spend new grant", ok, false)
	ok, err = s.ConsumeGrant(ctx, second, key, "new", 2)
	must(t, err)
	mustEqual(t, "grant survived queue", ok, true)
	approveGrant(t, s, second, "pending", "command", second.Now+1)
	must(t, MakeReadOnly(ctx, s, "s1", second.Now+2))
	recs, err = s.GetSessionRecords(ctx, second, records(store.RecordGrants))
	must(t, err)
	mustEqual(t, "read-only revokes queued grant", len(recs.Grants), 0)
}

func testGrantRedelivery(t *testing.T, b Backend) {
	s, _ := open(t, b)
	ctx := t.Context()
	f := seed(t, s)
	createSession(t, s, f, "s1")
	fence := acquire(t, s, "s1", "w1", "b1", t0)
	approveGrant(t, s, fence, "retry", "command", t0+1)
	key := store.GrantKey{Tool: "bash", DeviceID: "d1", MatchKey: mk("command")}
	for i, outcome := range []store.TurnOutcome{store.TurnStopped, store.TurnError} {
		seq := int64(i + 1)
		bindRetries(t, s, fence, seq, "retry-retry")
		report(t, s, fence, store.TurnReport{Phase: store.TurnEnded, LocalSeq: seq, Outcome: outcome})
		ok, err := s.ConsumeGrant(ctx, fence, key, "late", seq)
		must(t, err)
		mustEqual(t, "unbound between attempts", ok, false)
	}
	bindRetries(t, s, fence, 3, "retry-retry")
	ok, err := s.ConsumeGrant(ctx, fence, key, "use", 3)
	must(t, err)
	mustEqual(t, "redelivered retry", ok, true)
	report(t, s, fence, store.TurnReport{Phase: store.TurnEnded, LocalSeq: 3, Outcome: store.TurnError})
	bindRetries(t, s, fence, 4, "retry-retry")
	ok, err = s.ConsumeGrant(ctx, fence, key, "other", 4)
	must(t, err)
	mustEqual(t, "consumption survives failed persistence", ok, false)
	for _, project := range []bool{false, true} {
		id := fmt.Sprint("del-", project)
		createSession(t, s, f, id)
		hold := acquire(t, s, id, "w1", "b1", t0)
		_, err := s.RequestApproval(ctx, hold, newApproval(id, "cmd"))
		must(t, err)
		if project {
			must(t, s.MarkProjectDeleting(ctx, "u1", "session-project", t0+20))
		} else {
			must(t, s.MarkSessionDeleting(ctx, id, t0+20))
		}
		a, err := s.GetApproval(ctx, id)
		must(t, err)
		mustEqual(t, "deletion closes tool", a.State, store.ApprovalExpired)
		sess, err := s.GetSessionIncludingDeleting(ctx, id, t0+20)
		must(t, err)
		mustEqual(t, "deletion records resolution", sess.LastEventSeq, int64(1))
	}
}
