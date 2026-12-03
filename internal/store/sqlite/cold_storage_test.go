package sqlite

import (
	"strings"
	"testing"

	"github.com/EricWvi/circus/internal/store"
)

func TestColdJobQueuesRestore(t *testing.T) {
	d := openSeeded(t, t.TempDir(), Options{})
	defer d.Close()
	ctx := t.Context()
	const now = int64(1_700_000_000_000)
	must := func(err error) {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
	}
	must(d.CreateUser(ctx, store.User{ID: "u", Name: "u", CreatedAt: now}))
	must(d.CreateIdentity(ctx, store.Identity{Kind: store.KindDevice, ID: "d", UserID: "u", Name: "d", MachineID: "m", CreatedAt: now}))
	_, err := d.CreateProject(ctx, store.Project{ID: "p", UserID: "u", Name: "Project", CreatedAt: now, UpdatedAt: now})
	must(err)
	key := store.LibraryObjectKey{UserID: "u", SHA256: strings.Repeat("a", 64)}
	_, err = d.StageLibraryObject(ctx, store.LibraryObject{LibraryObjectKey: key, Encoding: store.LibraryRaw, Size: 1, StoredSize: 1}, now)
	must(err)

	for _, id := range []string{"end", "first-report-terminal", "registered-after-end", "registered-new-job-id"} {
		_, err := d.CreateSession(ctx, store.Session{ID: id, ClientRequestID: id, UserID: "u", ProjectID: "p",
			ClaudeSessionID: id, DefaultDeviceID: "d", CreatedAt: now}, nil, 10)
		must(err)
		ok, err := d.PackSession(ctx, store.ColdSession{ID: id, UserID: "u", Stage: store.StorageActive, LastActivityAt: now},
			key, 1, now, false)
		must(err)
		if !ok {
			t.Fatalf("pack %s declined", id)
		}
		j := store.Job{DeviceID: "d", BootID: "b", JobID: id, UserID: "u", SessionID: id, State: store.JobRunning, LastSeq: 1}
		register := func(jobID string) {
			t.Helper()
			_, err := d.exec(ctx, `INSERT INTO session_jobs (session_id, call_id, device_id, boot_id, job_id, created_at)
				VALUES (?,?,'d','b',?,?) ON CONFLICT (session_id, call_id) DO UPDATE SET job_id = excluded.job_id`, id, id, jobID, now)
			must(err)
		}
		switch id {
		case "end", "first-report-terminal":
			register(id)
		case "registered-new-job-id":
			register("previous-id")
		}
		if id == "end" {
			_, err = d.PutJob(ctx, j)
			must(err)
			s, err := d.GetSession(ctx, id, now)
			must(err)
			if s.State != store.SessionIdle {
				t.Fatalf("running job queued cold session: %s", s.State)
			}
		}
		j.State = store.JobExited
		j.LastSeq++
		_, err = d.PutJob(ctx, j)
		must(err)
		if id == "registered-after-end" || id == "registered-new-job-id" {
			register(id)
		}
		s, err := d.GetSession(ctx, id, now)
		must(err)
		if s.State != store.SessionQueued || !s.StorageStage.Cold() {
			t.Fatalf("%s: pending job notice did not queue a cold restore: %s, %s", id, s.State, s.StorageStage)
		}
	}
	rows, err := d.ListSessionRestores(ctx, now, 10)
	must(err)
	if len(rows) != 4 {
		t.Fatalf("queued restore count = %d, want 4", len(rows))
	}
}

func TestColdViewRechecksEventsAtBatchAndSwap(t *testing.T) {
	d := openSeeded(t, t.TempDir(), Options{})
	defer d.Close()
	ctx := t.Context()
	const now = int64(1_700_000_000_000)
	must := func(err error) {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
	}
	must(d.CreateUser(ctx, store.User{ID: "u", Name: "u", CreatedAt: now}))
	must(d.CreateIdentity(ctx, store.Identity{Kind: store.KindDevice, ID: "d", UserID: "u", Name: "d", MachineID: "m", CreatedAt: now}))
	_, err := d.CreateProject(ctx, store.Project{ID: "p", UserID: "u", Name: "Project", CreatedAt: now, UpdatedAt: now})
	must(err)
	_, err = d.CreateSession(ctx, store.Session{ID: "s", UserID: "u", ProjectID: "p", ClientRequestID: "s",
		DefaultDeviceID: "d", ClaudeSessionID: "s", CreatedAt: now}, nil, 10)
	must(err)
	old := []byte(`"old view"`)
	_, err = d.AppendEvents(ctx, "s", nil, []store.EventInput{{At: now, Kind: "USER", Payload: old}}, store.DefaultMaxViewBytes)
	must(err)
	key := store.LibraryObjectKey{UserID: "u", SHA256: strings.Repeat("a", 64)}
	_, err = d.StageLibraryObject(ctx, store.LibraryObject{LibraryObjectKey: key, Encoding: store.LibraryRaw, Size: 1, StoredSize: 1}, now)
	must(err)
	s := store.ColdSession{ID: "s", UserID: "u", Stage: store.StorageActive, LastActivityAt: now, LastEventSeq: 1}
	ok, err := d.PackSession(ctx, s, key, 1, now, false)
	must(err)
	if !ok {
		t.Fatal("could not pack the fixture")
	}
	s.Stage, s.Pack = store.StoragePacked, key.SHA256
	batch := []store.ColdEvent{{Seq: 1, OldBytes: len(old), Payload: []byte(`"redacted"`)}}
	ok, err = d.RewriteColdView(ctx, s, batch)
	must(err)
	if !ok {
		t.Fatal("first view batch did not apply")
	}
	// A workspace event advances the view without moving last_activity_at.
	_, err = d.AppendEvents(ctx, "s", nil, []store.EventInput{{At: now + 1, Kind: store.EventKindWorkspace, Payload: []byte(`{}`)}}, store.DefaultMaxViewBytes)
	must(err)
	ok, err = d.RewriteColdView(ctx, s, batch)
	must(err)
	if ok {
		t.Fatal("stale view batch was applied")
	}
	ok, err = d.ClearSessionPack(ctx, s, key, 1, now+2, nil)
	must(err)
	if ok {
		t.Fatal("pack swapped after a new event arrived")
	}
	// A near-limit row may grow when short output becomes the placeholder.
	fresh, err := d.GetSession(ctx, "s", now+2)
	must(err)
	s.LastEventSeq = fresh.LastEventSeq
	oversize := []store.ColdEvent{{Seq: 1, OldBytes: len(batch[0].Payload), Payload: make([]byte, store.MaxEventPayloadBytes+1)}}
	ok, err = d.RewriteColdView(ctx, s, oversize)
	must(err)
	if !ok {
		t.Fatal("oversized replacement prevented the rewrite")
	}
	events, err := d.ReadEvents(ctx, store.EventFilter{SessionID: "s", Limit: 10, MaxBytes: store.MaxTranscriptPageBytes})
	must(err)
	if len(events.Events) != 2 || !events.Events[0].Truncated || events.Events[0].PayloadBytes != store.MaxEventPayloadBytes+1 {
		t.Fatalf("oversized row representation: %+v", events)
	}
	fresh, err = d.GetSession(ctx, "s", now+2)
	must(err)
	if fresh.ViewBytes != 2 {
		t.Fatalf("view charge = %d, want two bytes from the remaining row", fresh.ViewBytes)
	}
}
