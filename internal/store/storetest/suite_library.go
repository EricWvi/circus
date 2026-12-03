package storetest

import (
	"context"
	"crypto/sha256"
	"errors"
	"fmt"
	"math"
	"testing"
	"time"

	"github.com/EricWvi/circus/internal/store"
)

func libraryTestObject(user string, content string) store.LibraryObject {
	return store.LibraryObject{
		LibraryObjectKey: store.LibraryObjectKey{UserID: user, SHA256: fmt.Sprintf("%x", sha256.Sum256([]byte(content)))},
		Encoding:         store.LibraryRaw, Size: int64(len(content)), StoredSize: int64(len(content)),
	}
}

func testLibrarySessionLease(t *testing.T, b Backend) {
	s, _ := open(t, b)
	f := seed(t, s)
	ctx := t.Context()
	const sessionID = "source"
	createSession(t, s, f, sessionID)
	fence := acquire(t, s, sessionID, f.worker.ID, "boot", t0)
	must(t, s.CheckLibraryLinkFence(ctx, at(fence, t0+ttl-1), f.user.ID))
	mustIs(t, s.CheckLibraryLinkFence(ctx, at(fence, t0+ttl), f.user.ID), store.ErrFenced)
	mustIs(t, s.CheckLibraryLinkFence(ctx, fence, "other-user"), store.ErrFenced)
	must(t, s.MarkSessionDeleting(ctx, sessionID, t0+1))
	mustIs(t, s.CheckLibraryLinkFence(ctx, at(fence, t0+1), f.user.ID), store.ErrDeleting)
}

func testLibraryMetadata(t *testing.T, b Backend) {
	s, _ := open(t, b)
	ctx := t.Context()
	const user, other = "u1", "u2"
	const capBytes = 30
	must(t, s.CreateUser(ctx, store.User{ID: user, Name: user, CreatedAt: t0}))
	must(t, s.CreateUser(ctx, store.User{ID: other, Name: other, CreatedAt: t0}))
	a, bObject := libraryTestObject(user, "aa"), libraryTestObject(user, "bb")
	for _, obj := range []store.LibraryObject{a, bObject, libraryTestObject(other, "aa")} {
		ready, err := s.StageLibraryObject(ctx, obj, t0)
		must(t, err)
		mustEqual(t, "new object invisible", ready, false)
	}
	up := store.LibraryUpload{ID: "upl_a", UserID: user, Name: "folder", ExpiresAt: t0 + 100, Files: []store.LibraryFileSpec{
		{Path: "a/x", Size: 2}, {Path: "a/y/z", Size: 2}, {Path: "a!", Size: 2}, {Path: "zero"},
	}}
	must(t, s.CreateLibraryUpload(ctx, up, capBytes, t0))
	usage := func(now int64) store.StorageUsage {
		t.Helper()
		u, err := s.GetStorageUsage(ctx, user, now)
		must(t, err)
		return u
	}
	mustEqual(t, "reservation", usage(t0).UploadBytes, int64(6))
	mustIs(t, s.CheckLibraryFileQuota(ctx, user, 25, capBytes, t0), store.ErrStorageFull)
	mustIs(t, s.CheckLibraryUploadFile(ctx, other, up.ID, "a/x", 2, t0), store.ErrNotFound)
	mustIs(t, s.CheckLibraryUploadFile(ctx, user, up.ID, "a/x", 1, t0), store.ErrInvalid)
	if _, err := s.CommitLibraryUpload(ctx, user, up.ID, "lib_folder", t0); err == nil || err.Error() != "missing file \"a!\"" {
		t.Fatalf("first missing path = %v", err)
	}
	must(t, s.SetLibraryUploadFile(ctx, user, up.ID, "a!", bObject.SHA256, 2, t0))
	for _, path := range []string{"a!", "a/x", "a/y/z", "a!"} {
		must(t, s.SetLibraryUploadFile(ctx, user, up.ID, path, a.SHA256, 2, t0+2))
	}
	zero := libraryTestObject(user, "")
	_, err := s.StageLibraryObject(ctx, zero, t0)
	must(t, err)
	must(t, s.SetLibraryUploadFile(ctx, user, up.ID, "zero", zero.SHA256, 0, t0))
	item, err := s.CommitLibraryUpload(ctx, user, up.ID, "lib_folder", t0+3)
	must(t, err)
	same, err := s.CommitLibraryUpload(ctx, user, up.ID, "lib_new", t0+101)
	must(t, err)
	mustEqual(t, "commit is idempotent past expiry", same, item)
	mustEqual(t, "commit transfers the charge", usage(t0+3), store.StorageUsage{FileBytes: 6})
	mustIs(t, s.CheckLibraryUploadFile(ctx, user, up.ID, "a/x", 2, t0+3), store.ErrLibraryUploadCommitted)
	entries, err := s.ListLibraryEntries(ctx, user, item.ID, "", "", 1)
	must(t, err)
	mustEqual(t, "first root page", entries, []store.LibraryEntry{{Path: "a", Size: 4, FileCount: 2, Directory: true}})
	entries, err = s.ListLibraryEntries(ctx, user, item.ID, "", "a", 3)
	must(t, err)
	mustEqual(t, "sibling after directory", entries, []store.LibraryEntry{{Path: "a!", SHA256: a.SHA256, Size: 2, FileCount: 1}, {Path: "zero", SHA256: zero.SHA256, FileCount: 1}})
	entries, err = s.ListLibraryEntries(ctx, user, item.ID, "a", "x", 3)
	must(t, err)
	mustEqual(t, "nested page sorted within prefix", entries, []store.LibraryEntry{{Path: "a/y", Size: 2, FileCount: 1, Directory: true}})
	_, err = s.ListLibraryEntries(ctx, user, item.ID, "a!", "", 3)
	mustIs(t, err, store.ErrNotFound)
	_, _, err = s.GetLibraryDownload(ctx, other, item.ID, "a!")
	mustIs(t, err, store.ErrNotFound)

	file := store.LibraryItem{ID: "lib_file", Name: item.Name, UserID: user, SHA256: a.SHA256, Kind: store.LibraryFile, Size: 2, FileCount: 1, CreatedAt: item.CreatedAt}
	must(t, s.CreateLibraryFile(ctx, file, capBytes))
	mustEqual(t, "dedup still charges full bytes", usage(t0+3).FileBytes, int64(8))
	items, err := s.ListLibraryItems(ctx, user, &store.LibraryCursor{Value: item.CreatedAt, ID: item.ID}, 1)
	must(t, err)
	mustEqual(t, "item tie cursor", items, []store.LibraryItem{file})
	_, err = s.DeleteLibraryItem(ctx, user, item.ID, t0+10)
	must(t, err)
	mustEqual(t, "logical delete frees space", usage(t0+10).FileBytes, int64(2))
	_, _, err = s.GetLibraryDownload(ctx, user, item.ID, "a!")
	mustIs(t, err, store.ErrNotFound)
	_, err = s.CommitLibraryUpload(ctx, user, up.ID, "lib_new", t0+11)
	mustIs(t, err, store.ErrNotFound)
	_, err = s.DeleteLibraryItem(ctx, user, file.ID, t0+20)
	must(t, err)
	unused, err := s.ListUnusedLibraryObjects(ctx, t0+10, 10)
	must(t, err)
	mustEqual(t, "zero age starts at last release, per user", unused, []store.LibraryObjectKey{{UserID: other, SHA256: a.SHA256}, bObject.LibraryObjectKey, zero.LibraryObjectKey})
	must(t, s.QueueLibraryObjectDeletion(ctx, a.LibraryObjectKey, t0+19))
	pending, err := s.HasLibraryObjectDeletion(ctx, a.LibraryObjectKey)
	must(t, err)
	mustEqual(t, "young zero-ref row retained", pending, false)
	must(t, s.QueueLibraryObjectDeletion(ctx, a.LibraryObjectKey, t0+20))
	pending, err = s.HasLibraryObjectDeletion(ctx, a.LibraryObjectKey)
	must(t, err)
	mustEqual(t, "eligible object queued", pending, true)
	ready, err := s.StageLibraryObject(ctx, a, t0+21)
	must(t, err)
	mustEqual(t, "re-staging after row deletion requires a new put", ready, false)
	pending, err = s.HasLibraryObjectDeletion(ctx, a.LibraryObjectKey)
	must(t, err)
	mustEqual(t, "re-stage clears pending deletion", pending, false)
	_, err = s.PurgeLibraryItems(ctx, 10)
	must(t, err)
}

func testLibraryReservations(t *testing.T, b Backend) {
	s, _ := open(t, b)
	fault := NewFaulty(s)
	ctx := t.Context()
	const user = "u1"
	must(t, s.CreateUser(ctx, store.User{ID: user, Name: user, CreatedAt: t0}))
	obj := libraryTestObject(user, "a")
	_, err := s.StageLibraryObject(ctx, obj, t0)
	must(t, err)
	for i := range store.MaxLibraryUploads {
		must(t, fault.CreateLibraryUpload(ctx, store.LibraryUpload{ID: fmt.Sprintf("upl_%d", i), UserID: user,
			Name: "folder", ExpiresAt: t0 + int64(i) + 5, Files: []store.LibraryFileSpec{{Path: "x", Size: 1}}}, 10, t0))
	}
	next := store.LibraryUpload{ID: "upl_next", UserID: user, Name: "folder", ExpiresAt: t0 + 30,
		Files: []store.LibraryFileSpec{{Path: "x", Size: 1}}}
	mustIs(t, fault.CreateLibraryUpload(ctx, next, 10, t0), store.ErrLimit)
	must(t, fault.SetLibraryUploadFile(ctx, user, "upl_0", "x", obj.SHA256, 1, t0))
	must(t, fault.SetLibraryUploadFile(ctx, user, "upl_1", "x", obj.SHA256, 1, t0))
	fault.FailWrite(2, errRollback)
	err = fault.Tx(ctx, func(ctx context.Context, tx store.Ops) error {
		if _, err := tx.AbortLibraryUpload(ctx, user, "upl_1", t0); err != nil {
			return err
		}
		return tx.CreateLibraryUpload(ctx, next, 10, t0)
	})
	mustIs(t, err, errRollback)
	u, err := fault.GetStorageUsage(ctx, user, t0+4)
	must(t, err)
	mustEqual(t, "failed transaction retains all reservations", u.UploadBytes, int64(4))
	u, err = fault.GetStorageUsage(ctx, user, t0+5)
	must(t, err)
	mustEqual(t, "elapsed reservation leaves quota immediately", u.UploadBytes, int64(3))
	expiredUser, err := fault.ExpireLibraryUpload(ctx, t0+5)
	must(t, err)
	mustEqual(t, "expiry reports affected user", expiredUser, user)
	unused, err := s.ListUnusedLibraryObjects(ctx, t0+5, 10)
	must(t, err)
	mustEqual(t, "rolled back abort kept the uploaded reference", len(unused), 0)
	freed, err := fault.AbortLibraryUpload(ctx, user, "upl_1", t0+5)
	must(t, err)
	mustEqual(t, "abort releases reservation", freed, int64(1))
	unused, err = s.ListUnusedLibraryObjects(ctx, t0+5, 10)
	must(t, err)
	mustEqual(t, "expiry and abort release both references", unused, []store.LibraryObjectKey{obj.LibraryObjectKey})
	must(t, fault.CreateLibraryUpload(ctx, next, 10, t0+5))
}

func testLibrarySessionStorage(t *testing.T, b Backend) {
	s, _ := open(t, b)
	ctx := t.Context()
	f := seed(t, s)
	for _, id := range []string{"small", "large", "tied", "deleting"} {
		createSession(t, s, f, id)
	}
	for _, id := range []string{"large", "tied", "deleting"} {
		fence := acquire(t, s, id, f.worker.ID, "boot", t0)
		appendEntries(t, s, fence, "", 1, entry("entry", "{}"))
	}
	must(t, s.MarkSessionDeleting(ctx, "deleting", t0+1))
	charge := store.TranscriptCharge(entry("entry", "{}"))
	rows, err := s.ListLibrarySessions(ctx, f.user.ID, nil, 1)
	must(t, err)
	if len(rows) != 1 || rows[0].ID != "tied" || rows[0].TranscriptBytes != charge {
		t.Fatalf("largest session page = %+v", rows)
	}
	rows, err = s.ListLibrarySessions(ctx, f.user.ID, &store.LibraryCursor{Value: charge, ID: "tied"}, 10)
	must(t, err)
	if len(rows) != 2 || rows[0].ID != "large" || rows[1].ID != "small" || rows[1].TranscriptBytes != 0 {
		t.Fatalf("remaining sessions = %+v", rows)
	}
	u, err := s.GetStorageUsage(ctx, f.user.ID, t0+2)
	must(t, err)
	mustEqual(t, "usage keeps bytes until the deleting session is removed", u.SessionBytes, 3*charge)
	mustIs(t, s.CheckLibraryFileQuota(ctx, f.user.ID, 1, 3*charge, t0+2), store.ErrStorageFull)
}

func testLibraryIdleAndReservedFiles(t *testing.T, b Backend) {
	s, _ := open(t, b)
	ctx := t.Context()
	f := seed(t, s)
	createSession(t, s, f, "usage")
	fence := acquire(t, s, "usage", f.worker.ID, "boot", t0)
	obj := libraryTestObject(f.user.ID, "x")
	_, err := s.StageLibraryObject(ctx, obj, t0)
	must(t, err)
	const quotaBytes = 2
	hard := t0 + (24 * time.Hour).Milliseconds()
	idle := store.LibraryUploadIdle.Milliseconds()
	up := store.LibraryUpload{ID: "upl_a", UserID: f.user.ID, Name: "folder", ExpiresAt: hard,
		Files: []store.LibraryFileSpec{{Path: "x", Size: 1}, {Path: "y", Size: 1}}}
	must(t, s.CreateLibraryUpload(ctx, up, quotaBytes, t0))
	appendEntries(t, s, fence, "", 1, entry("charge", "{}"))
	mustIs(t, s.CheckLibraryFileQuota(ctx, f.user.ID, 0, quotaBytes, t0), store.ErrStorageFull)
	must(t, s.CheckLibraryUploadFile(ctx, f.user.ID, up.ID, "x", 1, t0))
	must(t, s.SetLibraryUploadFile(ctx, f.user.ID, up.ID, "x", obj.SHA256, 1, t0+idle-10))
	must(t, s.SetLibraryUploadFile(ctx, f.user.ID, up.ID, "x", obj.SHA256, 1, t0+2*idle-20))
	_, err = s.CommitLibraryUpload(ctx, f.user.ID, up.ID, "lib_missing", t0+3*idle-30)
	var missing *store.MissingLibraryFile
	if !errors.As(err, &missing) || missing.Path != "y" {
		t.Fatalf("commit with pending file: %v", err)
	}
	for now := t0 + 4*idle - 40; now < hard; now += idle - 10 {
		must(t, s.SetLibraryUploadFile(ctx, f.user.ID, up.ID, "x", obj.SHA256, 1, now))
	}
	must(t, s.CheckLibraryUploadFile(ctx, f.user.ID, up.ID, "y", 1, hard-1))
	mustIs(t, s.CheckLibraryUploadFile(ctx, f.user.ID, up.ID, "y", 1, hard), store.ErrNotFound)
	user, err := s.ExpireLibraryUpload(ctx, hard)
	must(t, err)
	mustEqual(t, "hard expiry reports affected user", user, f.user.ID)
}

func testLibraryUserDeletion(t *testing.T, b Backend) {
	s, _ := open(t, b)
	ctx := t.Context()
	const user = "library-owner"
	must(t, s.CreateUser(ctx, store.User{ID: user, Name: user, CreatedAt: t0}))
	obj := libraryTestObject(user, "x")
	_, err := s.StageLibraryObject(ctx, obj, t0)
	must(t, err)
	must(t, s.CreateLibraryFile(ctx, store.LibraryItem{ID: "lib_file", UserID: user, Name: "doc",
		Kind: store.LibraryFile, SHA256: obj.SHA256, Size: 1, FileCount: 1, CreatedAt: t0}, 10))
	up := store.LibraryUpload{ID: "upl_a", UserID: user, Name: "folder", ExpiresAt: t0 + 1000,
		Files: []store.LibraryFileSpec{{Path: "x", Size: 1}}}
	must(t, s.CreateLibraryUpload(ctx, up, 10, t0))
	must(t, s.SetLibraryUploadFile(ctx, user, up.ID, "x", obj.SHA256, 1, t0))
	must(t, s.DeleteUser(ctx, user))
	_, err = s.GetUser(ctx, user)
	mustIs(t, err, store.ErrNotFound)
	_, err = s.GetLibraryItem(ctx, user, "lib_file")
	mustIs(t, err, store.ErrNotFound)
	mustIs(t, s.CheckLibraryUploadFile(ctx, user, up.ID, "x", 1, t0), store.ErrNotFound)
	deletions, err := s.ListLibraryObjectDeletions(ctx, math.MaxInt64, 10)
	must(t, err)
	mustEqual(t, "user deletion queues the physical object once", deletions, []store.LibraryObjectKey{obj.LibraryObjectKey})
}

func testLibraryCommitLostReply(t *testing.T, b Backend) {
	p := StartProcess(t, b, t.TempDir())
	ctx := t.Context()
	const user = "owner"
	must(t, p.Store().CreateUser(ctx, store.User{ID: user, Name: user, CreatedAt: t0}))
	obj := libraryTestObject(user, "x")
	_, err := p.Store().StageLibraryObject(ctx, obj, t0)
	must(t, err)
	up := store.LibraryUpload{ID: "upl_a", UserID: user, Name: "folder", ExpiresAt: t0 + 1000,
		Files: []store.LibraryFileSpec{{Path: "x", Size: 1}}}
	must(t, p.Store().CreateLibraryUpload(ctx, up, 10, t0))
	must(t, p.Store().SetLibraryUploadFile(ctx, user, up.ID, "x", obj.SHA256, 1, t0))
	p.CrashAfterWrite(1)
	_, err = p.Store().CommitLibraryUpload(ctx, user, up.ID, "lib_committed", t0)
	mustIs(t, err, ErrCrashed)
	p.Restart()
	item, err := p.Store().CommitLibraryUpload(ctx, user, up.ID, "lib_retry", t0+1)
	must(t, err)
	mustEqual(t, "retry returns the durable item", item.ID, "lib_committed")
	usage, err := p.Store().GetStorageUsage(ctx, user, t0+1)
	must(t, err)
	mustEqual(t, "one charge", usage, store.StorageUsage{FileBytes: 1})
}

func testLibraryPurgeBatches(t *testing.T, b Backend) {
	s, _ := open(t, b)
	ctx := t.Context()
	const user = "owner"
	must(t, s.CreateUser(ctx, store.User{ID: user, Name: user, CreatedAt: t0}))
	obj := libraryTestObject(user, "")
	_, err := s.StageLibraryObject(ctx, obj, t0)
	must(t, err)
	up := store.LibraryUpload{ID: "upl_a", UserID: user, Name: "folder", ExpiresAt: t0 + 1000}
	for i := range 5 {
		up.Files = append(up.Files, store.LibraryFileSpec{Path: fmt.Sprintf("file-%d", i)})
	}
	must(t, s.CreateLibraryUpload(ctx, up, 10, t0))
	for _, file := range up.Files {
		must(t, s.SetLibraryUploadFile(ctx, user, up.ID, file.Path, obj.SHA256, 0, t0))
	}
	_, err = s.CommitLibraryUpload(ctx, user, up.ID, "lib_folder", t0)
	must(t, err)
	_, err = s.DeleteLibraryItem(ctx, user, "lib_folder", t0)
	must(t, err)
	first, err := s.PurgeLibraryItems(ctx, 2)
	must(t, err)
	mustEqual(t, "purge removes two entries and keeps the nonempty item", first, 2)
	second, err := s.PurgeLibraryItems(ctx, 2)
	must(t, err)
	mustEqual(t, "second batch removes two entries", second, 2)
	last, err := s.PurgeLibraryItems(ctx, 2)
	must(t, err)
	mustEqual(t, "last entry and now-empty item are removed", last, 2)
}

func testLibraryInterruptedFileUpload(t *testing.T, b Backend) {
	s, _ := open(t, b)
	ctx := t.Context()
	const user = "owner"
	idle := store.LibraryUploadIdle.Milliseconds()
	hard := t0 + (24 * time.Hour).Milliseconds()
	must(t, s.CreateUser(ctx, store.User{ID: user, Name: user, CreatedAt: t0}))
	up := store.LibraryUpload{ID: "upl_interrupted", UserID: user, Name: "folder", ExpiresAt: hard,
		Files: []store.LibraryFileSpec{{Path: "x", Size: 1}}}
	must(t, s.CreateLibraryUpload(ctx, up, 10, t0))
	start := t0 + idle - 10
	f := store.LibraryUploadRequest{ID: "request", UserID: user, UploadID: up.ID, Path: "x", Size: 1}
	must(t, s.BeginLibraryUploadFile(ctx, f, start))

	// Startup clears requests belonging to a previous process and keeps
	// the idle deadline recorded when each request began.
	must(t, s.ClearLibraryUploadRequests(ctx))
	u, err := s.GetStorageUsage(ctx, user, start+idle-1)
	must(t, err)
	mustEqual(t, "start renews the durable idle deadline", u.UploadBytes, int64(1))
	expired, err := s.ExpireLibraryUpload(ctx, start+idle)
	must(t, err)
	mustEqual(t, "startup clears in-flight protection", expired, user)

	must(t, s.CreateLibraryUpload(ctx, up, 10, t0))
	must(t, s.BeginLibraryUploadFile(ctx, f, start))
	expired, err = s.ExpireLibraryUpload(ctx, hard)
	must(t, err)
	mustEqual(t, "hard expiry applies to an in-flight request", expired, user)
	must(t, s.FinishLibraryUploadFile(ctx, f.ID, hard))
}
