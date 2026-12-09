package ledger

import (
	"context"
	"errors"
	"fmt"
	"slices"
	"strings"
	"testing"

	"github.com/EricWvi/circus/internal/memoryfmt"
	"github.com/EricWvi/circus/internal/store"
	"github.com/EricWvi/circus/internal/testutil/wait"
	"github.com/go-git/go-git/v5/plumbing"
)

func TestSnapshotSourcesAndMergeAuthors(t *testing.T) {
	ledger, db := openLedger(t, nil, "project")
	ctx := t.Context()
	now := baseTime.UnixMilli()
	check(t, db.CreateIdentity(ctx, store.Identity{Kind: store.KindDevice, ID: "device", UserID: "owner", Name: "box", MachineID: "desk", CreatedAt: now}))
	check(t, db.CreateIdentity(ctx, store.Identity{Kind: store.KindWorker, ID: "worker-1", UserID: "owner", Name: "opener", MachineID: "host", CreatedAt: now}))
	create := func(id string) string {
		t.Helper()
		created, err := db.CreateSession(ctx, store.Session{ID: id, UserID: "owner", ProjectID: "project",
			ClientRequestID: id, ClaudeSessionID: "cli-" + id, DefaultDeviceID: "device", CreatedAt: now}, nil, 10)
		check(t, err)
		return created.Session.Name
	}
	oldName := create("old")
	liveName := create("live")
	m := memoryManager(t, ledger, db)

	publish := func(author, msg, topic string, remove bool) string {
		t.Helper()
		files := []memoryfmt.File{{Name: "Topic.md", Content: []byte(topic)}}
		if !remove {
			files = append(files, memoryfmt.File{Name: "Removed.md", Content: []byte("remove later")})
		}
		id, err := m.CommitMemory(ctx, "project", files, CommitOptions{Author: author, Message: msg})
		check(t, err)
		return id
	}
	base := publish("circus", "Initial tree", "base", false)
	imported := publish("owner", "Import memory\n\nCircus-Memory-Import: device", "import", true)
	open := openCS(t, m, "project")
	checkCS(t, m, open.ID, edit("Topic.md", []byte("opener edit")))
	openerMerge := mergeCS(t, m, open.ID, MergeOptions{Author: "different worker"})
	merge := func(id, view, body string) store.LedgerChangeset {
		t.Helper()
		res := sessionCheck(t, m, id, view, view, content("Topic.md", []byte(body)))
		return mergeCS(t, m, res.Changeset.ID, MergeOptions{Author: "ignored", Integrator: func() string { return "integrator" },
			CodeCommit: strings.Repeat("e", 40)})
	}
	deleted := merge("old", openerMerge.Merge.Commit, "session edit")
	latest := merge("live", deleted.Merge.Commit, "latest edit")
	check(t, db.MarkSessionDeleting(ctx, "old", now+1))
	check(t, db.DeleteSession(ctx, "old", now+2))

	plan, err := m.PlanSnapshotSync(ctx, "project", base, base)
	check(t, err)
	if plan.View != latest.Merge.Commit || plan.Target != plan.View || len(plan.Changes.Files) != 2 || plan.Changes.Commits != 4 {
		t.Fatalf("sync plan %+v", plan)
	}
	removed, topic := plan.Changes.Files[0], plan.Changes.Files[1]
	if removed.Path != "Removed.md" || removed.Action != "removed" || !slices.Equal(removed.Sources, []string{"a memory import"}) ||
		topic.Action != "modified" || !slices.Equal(topic.Sources, []string{liveName, oldName, "opener", "a memory import"}) {
		t.Fatalf("sources %+v", plan.Changes)
	}
	hist, _, err := m.ListMemoryHistory(ctx, "project", "", 10)
	check(t, err)
	if hist[0].Author != liveName || hist[0].SessionID != "live" || hist[0].Summary != "Merge changeset "+latest.ID ||
		hist[1].Author != oldName || hist[2].Author != "opener" || hist[2].SessionID != "" || hist[3].ID != imported {
		t.Fatalf("memory history %+v", hist)
	}
	verify := func(repo *Manager, id string) {
		t.Helper()
		r, err := repo.open(repo.repoPath("project"))
		check(t, err)
		defer r.storage.Close()
		commit, err := r.commit(plumbing.NewHash(id))
		check(t, err)
		want := "\n\nCode-Commit: " + strings.Repeat("e", 40) + "\nCircus-Integrator: integrator\nCircus-Session: live\n"
		if commit.Author.Name != liveName || commit.Author.Email != "ledger@circus.invalid" || !strings.HasSuffix(commit.Message, want) {
			t.Fatalf("author %v, message %q", commit.Author, commit.Message)
		}
	}
	verify(m, latest.Merge.Commit)

	decision := doc("D?a", "Topic", "ledger.")
	res := sessionCheck(t, ledger, "live", "", "", content("D?a-Topic.md", decision))
	ledgerMerge := mergeCS(t, ledger, res.Changeset.ID, MergeOptions{Integrator: func() string { return "integrator" }, CodeCommit: strings.Repeat("e", 40)})
	verify(ledger, ledgerMerge.Merge.Commit)
	versions, _, err := db.ListLedgerHistory(ctx, "project", 0, "", 10)
	check(t, err)
	if len(versions) != 1 || versions[0].SessionID != "live" || versions[0].Author != liveName {
		t.Fatalf("decision history %+v", versions)
	}
}

func TestSnapshotSourcesWalkLimit(t *testing.T) {
	ledger, db := openLedger(t, nil, "project")
	m := memoryManager(t, ledger, db)
	ctx := t.Context()
	seed := func(text string) string {
		t.Helper()
		id, err := m.CommitMemory(ctx, "project", []memoryfmt.File{{Name: "Topic.md", Content: []byte(text)}},
			CommitOptions{Author: "circus", Message: "Create snapshot"})
		check(t, err)
		return id
	}
	base, current := seed("previous"), seed("current")
	l, err := m.lockProject(ctx, "project")
	check(t, err)
	head, err := l.r.commit(plumbing.NewHash(current))
	check(t, err)
	for i := 1; i <= store.SnapshotSourceLimit; i++ {
		head.ParentHashes = []plumbing.Hash{head.Hash}
		head.Message = fmt.Sprintf("Checkpoint %d\n", i)
		o := l.r.storage.NewEncodedObject()
		check(t, head.Encode(o))
		hash, err := l.r.storage.SetEncodedObject(o)
		check(t, err)
		if i >= store.SnapshotSourceLimit-1 {
			ok, err := l.r.setMain(plumbing.NewHash(current), hash)
			check(t, err)
			if !ok {
				t.Fatal("main did not advance")
			}
			current = hash.String()
		}
		head.Hash = hash
		if i == store.SnapshotSourceLimit-1 {
			before, err := l.r.commitFiles(ctx, plumbing.NewHash(base), true)
			check(t, err)
			after, err := l.r.commitFiles(ctx, hash, true)
			check(t, err)
			entries, err := m.snapshotNoteEntries(l.r, before, after, nil, RebasePlan{})
			check(t, err)
			got, err := m.attributeSnapshotNotes(ctx, "project", base, current, entries)
			check(t, err)
			if got.Commits != store.SnapshotSourceLimit || len(got.Files) != 1 || !slices.Equal(got.Files[0].Sources, []string{"circus"}) {
				t.Fatalf("at the limit: %+v", got)
			}
		}
	}
	l.close()

	plan, err := m.PlanSnapshotSync(ctx, "project", base, base)
	check(t, err)
	if plan.Changes.Commits != store.SnapshotSourceLimit+1 || len(plan.Changes.Files) != 1 ||
		!slices.Equal(plan.Changes.Files[0].Sources, []string{store.SeveralSnapshotSources}) {
		t.Fatalf("past the limit: %+v", plan.Changes)
	}
}

type rejectSnapshotHeadOnce struct {
	store.LedgerOps
	err error
}

func (s *rejectSnapshotHeadOnce) SetSnapshotMainHead(ctx context.Context, id string, kind store.RepositoryKind, head string) error {
	if err := s.err; err != nil {
		s.err = nil
		return err
	}
	return s.LedgerOps.SetSnapshotMainHead(ctx, id, kind, head)
}

func TestPublicationRepairsStoredSnapshotHead(t *testing.T) {
	for _, kind := range []store.RepositoryKind{store.LedgerKind, store.MemoryKind} {
		t.Run(kind.String(), func(t *testing.T) {
			m, db := openLedger(t, nil, "project")
			if kind == store.MemoryKind {
				m = memoryManager(t, m, db)
			}
			ctx := t.Context()
			publish := func(text string) (string, error) {
				opts := CommitOptions{Author: "author", Message: "Publish snapshot"}
				if kind == store.MemoryKind {
					return m.CommitMemory(ctx, "project", []memoryfmt.File{{Name: "Shared.md", Content: []byte(text)}}, opts)
				}
				return m.CommitMain(ctx, "project", []Decision{{Number: 0, Title: "Shared", Body: []byte(text)}}, opts)
			}
			previous, err := publish("Initial contents")
			check(t, err)
			refused := errors.New("could not store published head")
			m.st = &rejectSnapshotHeadOnce{LedgerOps: db, err: refused}
			type advance struct {
				head, stored string
				err          error
			}
			advances := make(chan advance, 1)
			m.OnMainLineAdvanced(func(ctx context.Context, id string, k store.RepositoryKind, head string) {
				got, err := db.GetSnapshotMainHead(ctx, id, k)
				advances <- advance{head, got, err}
			})
			head, err := publish("New contents")
			if !errors.Is(err, refused) || head == previous || head == "" {
				t.Fatalf("publication head = %s, previous = %s, err = %v", head, previous, err)
			}
			got := wait.Recv(t, advances)
			check(t, got.err)
			if got.head != head || got.stored != head {
				t.Fatalf("notification %s, cache %s, want %s", got.head, got.stored, head)
			}
		})
	}
}
