package storetest

import (
	"fmt"
	"strings"
	"testing"

	"github.com/EricWvi/circus/internal/store"
)

func testSessionCLIAlive(t *testing.T, b Backend) {
	s, _ := open(t, b)
	ctx := t.Context()
	f := seed(t, s)
	createSession(t, s, f, "main")
	check := func(label string, at int64, want bool) {
		t.Helper()
		alive, err := s.SessionCLIAlive(ctx, "main", at)
		must(t, err)
		mustEqual(t, label, alive, want)
	}
	check("idle without a lease", t0, false)
	submit(t, s, newInput("main", 1))
	check("queued without a lease", t0+1, false)
	old := acquire(t, s, "main", "w1", "boot", t0+2)
	check("idle with no attached connection but current lease", t0+2, true)
	report(t, s, old, store.TurnReport{LocalSeq: 1, Phase: store.TurnStarted})
	check("running with a lease", t0+3, true)
	must(t, s.SetSessionsArchived(ctx, f.user.ID, []string{"main"}, true, t0+4))
	check("archived with a lease", t0+4, false)
	must(t, s.SetSessionsArchived(ctx, f.user.ID, []string{"main"}, false, t0+5))
	check("unarchived with a lease", t0+5, true)
	req := leaseReq("main", "w1", "boot", "fresh", t0+6)
	req.Fresh = true
	req.ExpiresAt = t0 + 7
	fresh, err := s.AcquireLease(ctx, req)
	must(t, err)
	mustEqual(t, "new epoch", fresh.Lease.Epoch, old.Epoch+1)
	check("new epoch before expiry", t0+6, true)
	check("current epoch expires even while old expiry would be later", t0+7, false)

	next := acquire(t, s, "main", "w1", "next-boot", t0+8)
	_, err = s.ReleaseLease(ctx, at(next, t0+9))
	must(t, err)
	check("released", t0+9, false)
	acquire(t, s, "main", "w1", "revoked-boot", t0+10)
	_, err = s.ReleaseWorkerLeases(ctx, "w1", "current-boot", t0+11, 1)
	must(t, err)
	check("revoked", t0+11, false)

	createSession(t, s, f, "keepalive")
	must(t, s.SaveSessionCache(ctx, "keepalive", true, store.SessionCache{
		State: store.CacheScheduled, ProviderID: baseProvider, Model: "cached-model", NextAt: t0 + 11, ExpiresAt: t0 + 22, Until: t0 + 30,
	}))
	req = leaseReq("keepalive", "w1", "current-boot", "keepalive-conn", t0+12)
	req.KeepaliveOnly = true
	provider := getProvider(t, s, f.user.ID, baseProvider, t0+12)
	reportModels(t, s, provider, "w1", "different-model")
	mustIs(t, errOf(s.AcquireLease(ctx, req)), store.ErrModelNotOffered)
	// A keepalive-only holder needs the cache's model, not the session's.
	reportModels(t, s, provider, "w1", "model")
	mustIs(t, errOf(s.AcquireLease(ctx, req)), store.ErrModelNotOffered)
	reportModels(t, s, provider, "w1", "cached-model")
	keepalive, err := s.AcquireLease(ctx, req)
	must(t, err)
	mustEqual(t, "keeps only the CLI", keepalive.Lease.KeepaliveOnly, true)
	mustEqual(t, "keepalive protects from idle release", keepalive.Session.KeepaliveHold(), true)
	alive, err := s.SessionCLIAlive(ctx, "keepalive", t0+13)
	must(t, err)
	mustEqual(t, "keepalive-only counts", alive, true)

	reportModels(t, s, provider, "w1", "model")
	last := acquire(t, s, "main", "w1", "current-boot", t0+14)
	must(t, s.MarkSessionDeleting(ctx, "main", t0+15))
	check("deleting with a lease", t0+15, false)
	_, err = s.ReleaseLease(ctx, at(last, t0+15))
	must(t, err)
	must(t, s.DeleteSession(ctx, "main", t0+16))
	check("deleted", t0+16, false)
}

func testPeerInputPersistence(t *testing.T, b Backend) {
	s, dir := open(t, b)
	ctx := t.Context()
	f := seed(t, s)
	createSession(t, s, f, "main")
	holder := acquire(t, s, "main", "w1", "boot", t0)
	take := func(now int64) []store.Input {
		t.Helper()
		batch, err := s.TakeInputs(ctx, at(holder, now))
		must(t, err)
		return batch
	}
	peer := func(id string, now int64) store.Input {
		return store.Input{SessionID: holder.SessionID, InputID: id, ClientMsgID: id, Kind: store.InputNote,
			Priority: store.InputNormal, Text: "note", Note: "peer_message", CreatedAt: now}
	}
	for i := 1; i <= store.MaxPeerTurns; i++ {
		now := t0 + int64(i)
		in := peer(fmt.Sprintf("peer-%d", i), now)
		submit(t, s, in)
		mustEqual(t, "new peer batch", len(take(now)), 1)
		mustEqual(t, "retry batch", len(take(now)), 1)
		appendEntries(t, s, at(holder, now), "", int64(i), entry(in.InputID, `{"type":"user"}`))
		must(t, s.PatchSessionRecords(ctx, at(holder, now), store.RecordsPatch{
			Persisted: store.TurnPersisted{InputIDs: []string{in.InputID}},
		}))
	}
	s = reopen(t, b, dir)
	mustEqual(t, "durable peer turn count", getSession(t, s, "main").PeerTurnCount, store.MaxPeerTurns)
	now := t0 + 20
	// Historical timestamps, then input IDs, determine queue order.
	for i := range store.MaxPeerNotes {
		submit(t, s, peer(fmt.Sprintf("held-%02d", i), now-int64(i)))
	}
	mustEqual(t, "no peer deliveries above the limit", len(take(now)), 0)
	user := newInput("main", 100)
	user.CreatedAt = now + 1
	submit(t, s, user)
	batch := take(now + 1)
	mustEqual(t, "peer batch leaves a user slot", len(batch), store.MaxOpenInputs)
	for i, in := range batch[:store.MaxPeerNotes] {
		mustEqual(t, "held peers in historical queue order", in.InputID, fmt.Sprintf("held-%02d", store.MaxPeerNotes-1-i))
	}
	mustEqual(t, "user delivered", batch[len(batch)-1].Kind, store.InputUser)
	mustEqual(t, "user resets peer counter", getSession(t, s, "main").PeerTurnCount, 0)
	mustAgentLimit(t, errOf(s.SubmitInput(ctx, peer("too-many", now))), "Session otter has reached its limit of 31 pending peer messages.")
	mustEqual(t, "outstanding inputs still bound the retry", len(take(now+1)), store.MaxOpenInputs)
}

func peerNote(session, id string, now int64) store.Input {
	return store.Input{SessionID: session, InputID: id, ClientMsgID: id, Note: "peer_message",
		Kind: store.InputNote, Priority: store.InputNormal, Text: "peer note", CreatedAt: now}
}

func testPeerRedelivery(t *testing.T, b Backend) {
	s, _ := open(t, b)
	ctx := t.Context()
	f := seed(t, s)
	createSession(t, s, f, "main")
	note := peerNote("main", "peer", t0)
	submit(t, s, note)
	for i := range 4 {
		now := t0 + int64(i)
		holder := acquire(t, s, "main", f.worker.ID, "boot", now)
		mustEqual(t, "new epoch", holder.Epoch, int64(i+1))
		taken, err := s.TakeInputs(ctx, holder)
		must(t, err)
		mustEqual(t, "peer deliveries", inputIDs(taken), []string{note.InputID})
		mustEqual(t, "peer turn count after redelivery", getSession(t, s, "main").PeerTurnCount, 1)
		_, err = s.ReleaseLease(ctx, holder)
		must(t, err)
	}
}

func testPeerUnarchiveWithoutLease(t *testing.T, b Backend) {
	s, _ := open(t, b)
	ctx := t.Context()
	f := seed(t, s)
	for _, count := range []int{store.MaxPeerTurns - 1, store.MaxPeerTurns} {
		id := fmt.Sprintf("main-%d", count)
		createSession(t, s, f, id)
		holder := acquire(t, s, id, f.worker.ID, "boot", t0)
		for i := range count {
			now := t0 + int64(i)
			note := peerNote(id, fmt.Sprintf("%s-peer-%d", id, i), now)
			submit(t, s, note)
			taken, err := s.TakeInputs(ctx, at(holder, now))
			must(t, err)
			mustEqual(t, "peer starter", inputIDs(taken), []string{note.InputID})
			must(t, s.PatchSessionRecords(ctx, at(holder, now), store.RecordsPatch{Persisted: store.TurnPersisted{InputIDs: inputIDs(taken)}}))
		}
		now := t0 + 10
		submit(t, s, peerNote(id, id+"-pending", now))
		must(t, s.SetSessionsArchived(ctx, f.user.ID, []string{id}, true, now))
		_, err := s.ReleaseLease(ctx, at(holder, now))
		must(t, err)
		mustEqual(t, "archived peer-only session", getSession(t, s, id).State, store.SessionIdle)
		lease, err := s.GetLease(ctx, id)
		must(t, err)
		mustEqual(t, "holder after release", lease.WorkerID, "")
		must(t, s.SetSessionsArchived(ctx, f.user.ID, []string{id}, false, now+1))
		want := store.SessionIdle
		if count < store.MaxPeerTurns {
			want = store.SessionQueued
		}
		mustEqual(t, "unarchive respects peer limit", getSession(t, s, id).State, want)
	}
}

func testInputDeliveryOrderAndBudget(t *testing.T, b Backend) {
	s, dir := open(t, b)
	ctx := t.Context()
	f := seed(t, s)
	createSession(t, s, f, "main")
	holder := acquire(t, s, "main", f.worker.ID, "boot", t0+100)
	take := func() []store.Input {
		t.Helper()
		taken, err := s.TakeInputs(ctx, holder)
		must(t, err)
		return taken
	}
	user := newInput("main", 80)
	submit(t, s, user)
	mustEqual(t, "first delivery", inputIDs(take()), []string{user.InputID})
	stop := peerNote("main", "agent-stop", t0+1)
	stop.Note = "agent_stopped"
	submit(t, s, stop)
	submit(t, s, peerNote("main", "peer", t0+2))
	want := []string{user.InputID, stop.InputID, "peer"}
	taken := take()
	mustEqual(t, "original delivery then older agent note before peer", inputIDs(taken), want)
	s = reopen(t, b, dir)
	mustEqual(t, "retry at the same millisecond after reopening", inputIDs(take()), want)
	must(t, s.PatchSessionRecords(ctx, holder, store.RecordsPatch{Persisted: store.TurnPersisted{InputIDs: want}}))
	for i := 1; i <= 9; i++ {
		next := newInput("main", i)
		next.Text = strings.Repeat("é", store.MaxInputTextBytes/2)
		submit(t, s, next)
	}
	taken = take()
	mustEqual(t, "2 MiB of UTF-8 bytes", len(taken), 8)
	mustEqual(t, "the next input stays pending on a retry", inputIDs(take()), inputIDs(taken))
	must(t, s.PatchSessionRecords(ctx, holder, store.RecordsPatch{Persisted: store.TurnPersisted{InputIDs: inputIDs(taken)}}))
	mustEqual(t, "the ninth input is still available", inputIDs(take()), []string{newInput("main", 9).InputID})
}
