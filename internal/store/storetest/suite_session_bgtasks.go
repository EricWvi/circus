package storetest

import (
	"testing"

	"github.com/EricWvi/circus/internal/store"
)

// testBgTaskStops: a stop request lives on its running task's row, is
// idempotent, shows in the records and resumptions, and goes with the row
// (bgtasks_ended, or a persisted loss notice); BGTASK_OUTPUT is ephemeral
// only.
func testBgTaskStops(t *testing.T, b Backend) {
	s, _ := open(t, b)
	ctx := t.Context()
	f := seed(t, s)
	createSession(t, s, f, "s1")
	fence := acquire(t, s, "s1", "w1", "b1", t0)
	stops := func() map[string]int64 {
		t.Helper()
		r, err := s.GetSessionRecords(ctx, fence, records(store.RecordBgTasks))
		must(t, err)
		out := map[string]int64{}
		for _, task := range r.BgTasks {
			out[task.TaskID] = task.StopRequestedAt
		}
		return out
	}
	resumed := func(now int64) bool {
		t.Helper()
		res, err := s.ResumeLeases(ctx, "w1", "b1", "b1-c", []store.SessionEpoch{{SessionID: "s1", Epoch: fence.Epoch}}, now, now+ttl)
		must(t, err)
		must(t, res[0].Err)
		return res[0].BgTaskStops
	}

	_, err := s.RequestBgTaskStop(ctx, "absent", "t1", t0)
	mustIs(t, err, store.ErrNotFound)
	_, err = s.RequestBgTaskStop(ctx, "s1", "t1", t0)
	mustIs(t, err, store.ErrNotFound)
	_, err = s.RequestBgTaskStop(ctx, "s1", "t1", 0)
	mustIs(t, err, store.ErrInvalid)

	must(t, s.PatchSessionRecords(ctx, fence, store.RecordsPatch{BgTasksStarted: []store.BgTask{
		{TaskID: "t1", Kind: "local_bash"}, {TaskID: "t2", Kind: "local_bash"}, {TaskID: "t3", Kind: "local_bash"},
	}}))
	mustEqual(t, "no request yet", resumed(t0+1), false)
	changed, err := s.RequestBgTaskStop(ctx, "s1", "t1", t0+2)
	must(t, err)
	mustEqual(t, "first request", changed, true)
	changed, err = s.RequestBgTaskStop(ctx, "s1", "t1", t0+3)
	must(t, err)
	mustEqual(t, "repeat", changed, false)
	changed, err = s.RequestBgTaskStop(ctx, "s1", "t3", t0+4)
	must(t, err)
	mustEqual(t, "second task", changed, true)
	mustEqual(t, "requests", stops(), map[string]int64{"t1": t0 + 2, "t2": 0, "t3": t0 + 4})
	mustEqual(t, "resumption reports them", resumed(t0+5), true)
	// Past the lease's expiry, before anything reclaims it: its holder is
	// gone, and so is the CLI that ran the task.
	_, err = s.RequestBgTaskStop(ctx, "s1", "t2", t0+5+ttl)
	mustIs(t, err, store.ErrNotFound)
	_, err = s.RequestBgTaskStop(ctx, "s1", "t1", t0+5+ttl-1)
	must(t, err)

	// The task's end ends its request.
	must(t, s.PatchSessionRecords(ctx, at(fence, t0+6), store.RecordsPatch{BgTasksEnded: []string{"t1"}}))
	_, err = s.RequestBgTaskStop(ctx, "s1", "t1", t0+7)
	mustIs(t, err, store.ErrNotFound)
	mustEqual(t, "t1 gone", stops(), map[string]int64{"t2": 0, "t3": t0 + 4})

	// So does a persisted loss notice of a task of an earlier epoch.
	_, err = s.ReleaseLease(ctx, at(fence, t0+8))
	must(t, err)
	// Released: the CLI that ran them is gone; their rows wait for the
	// next holder's loss notice, but they no longer run.
	_, err = s.RequestBgTaskStop(ctx, "s1", "t2", t0+9)
	mustIs(t, err, store.ErrNotFound)
	fence = acquire(t, s, "s1", "w1", "b2", t0+10)
	// Recorded under an earlier epoch: lost, not running.
	_, err = s.RequestBgTaskStop(ctx, "s1", "t2", t0+10)
	mustIs(t, err, store.ErrNotFound)
	rec, err := s.GetRecovery(ctx, fence)
	must(t, err)
	mustEqual(t, "lost tasks keep their requests", len(rec.LostBgTasks), 2)
	for _, task := range rec.LostBgTasks {
		if task.TaskID == "t3" {
			mustEqual(t, "lost t3 requested", task.StopRequestedAt, t0+4)
		}
	}
	// The device job survived the holder. Re-register it without clearing
	// the stop request that arrived before the takeover.
	must(t, s.PatchSessionRecords(ctx, fence, store.RecordsPatch{BgTasksStarted: []store.BgTask{{TaskID: "t3", Kind: "local_bash"}}}))
	mustEqual(t, "restored job keeps the request", stops()["t3"], t0+4)
	changed, err = s.RequestBgTaskStop(ctx, "s1", "t3", t0+10)
	must(t, err)
	mustEqual(t, "accepted duplicate stop on the new epoch", changed, false)
	must(t, s.PatchSessionRecords(ctx, fence, store.RecordsPatch{BgTasksStarted: []store.BgTask{{TaskID: "t2", Kind: "local_bash"}}}))
	changed, err = s.RequestBgTaskStop(ctx, "s1", "t2", t0+10)
	must(t, err)
	mustEqual(t, "accepted new stop after takeover", changed, true)
	report(t, s, at(fence, t0+11), store.TurnReport{LocalSeq: 1, Phase: store.TurnStarted})
	report(t, s, at(fence, t0+12), store.TurnReport{LocalSeq: 1, Phase: store.TurnEnded, Persisted: store.TurnPersisted{BgTaskIDs: []string{"t3"}}})
	_, err = s.RequestBgTaskStop(ctx, "s1", "t3", t0+13)
	mustIs(t, err, store.ErrNotFound)
	mustEqual(t, "t3 gone", stops(), map[string]int64{"t2": t0 + 10})

	// A task of a read-only session does not run, whatever its lease.
	must(t, s.PatchSessionRecords(ctx, at(fence, t0+13), store.RecordsPatch{BgTasksStarted: []store.BgTask{{TaskID: "t4", Kind: "local_bash"}}}))
	changed, err = s.RequestBgTaskStop(ctx, "s1", "t4", t0+13)
	must(t, err)
	mustEqual(t, "running task", changed, true)
	err = MakeReadOnly(ctx, s, "s1", t0+13)
	must(t, err)
	_, err = s.RequestBgTaskStop(ctx, "s1", "t4", t0+13)
	mustIs(t, err, store.ErrNotFound)

	// A durable BGTASK_OUTPUT drops its batch; the control plane never
	// hands an ephemeral one to the store.
	r, err := s.AppendEvents(ctx, "s1", &store.EventPublish{Fence: at(fence, t0+14), BatchSeq: 1},
		[]store.EventInput{{Kind: "ASSISTANT", Payload: []byte(`{}`), At: t0 + 14}, {Kind: store.EventKindBgTaskOutput, Payload: []byte(`{}`), At: t0 + 14}},
		store.DefaultMaxViewBytes)
	must(t, err)
	mustIs(t, r.DropReason, store.ErrInvalid)
	mustEqual(t, "dropped", []any{r.Dropped, getSession(t, s, "s1").DroppedEventBatches}, []any{true, int64(1)})
}
