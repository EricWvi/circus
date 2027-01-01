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

	main := getSession(t, s, "small")
	agent := newSession("agent", f)
	agent.ParentSessionID, agent.Name, agent.ClientRequestID, agent.StartDirectory = main.ID, "helper", "", "/work"
	_, err = s.CreateSession(ctx, agent, store.DefaultMaxSessionsPerUser)
	must(t, err)
	rows, err = s.ListLibrarySessions(ctx, f.user.ID, &store.LibraryCursor{Value: charge, ID: "large"}, 10)
	must(t, err)
	mustEqual(t, "empty transcripts", len(rows), 2)
	mustEqual(t, "main parent", rows[0].ParentSessionID, "")
	mustEqual(t, "main name", rows[0].Name, main.Name)
	mustEqual(t, "agent parent", rows[1].ParentSessionID, main.ID)
	mustEqual(t, "agent name", rows[1].Name, agent.Name)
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

func testAttachments(t *testing.T, b Backend) {
	s, _ := open(t, b)
	ctx := t.Context()
	f := seed(t, s)
	user := f.user.ID
	createSession(t, s, f, "main")
	createSession(t, s, f, "other")
	obj := libraryTestObject(user, "data")
	_, err := s.StageLibraryObject(ctx, obj, t0)
	must(t, err)
	file := store.LibraryItem{ID: "att_pending", UserID: user, Kind: store.LibraryFile, Name: "file", SHA256: obj.SHA256, FileCount: 1, Size: 4, CreatedAt: t0}
	_, err = s.CreateAttachmentFile(ctx, "", file, 4)
	must(t, err)
	file.ID = "att_next"
	_, err = s.CreateAttachmentFile(ctx, "main", file, 7)
	mustIs(t, err, store.ErrStorageFull)
	in := store.Input{InputID: "input", ClientMsgID: "msg", SessionID: "main", Kind: store.InputUser, Priority: store.InputNormal, CreatedAt: t0 + 1, AttachmentIDs: []string{"att_pending", "att_missing"}}
	_, err = s.SubmitInput(ctx, in)
	mustIs(t, err, store.ErrInputAttachment)
	in.AttachmentIDs = in.AttachmentIDs[:1]
	_, err = s.SubmitInput(ctx, in)
	must(t, err)
	in.SessionID = "other"
	_, err = s.SubmitInput(ctx, in)
	mustIs(t, err, store.ErrInputAttachment)
	copy := store.AttachmentCopy{UserID: user, SessionID: "main", Save: true, ID: "att_pending", NewID: "lib_saved", Version: 1, Now: t0 + 2, Quota: 8}
	saved, err := s.CopyAttachment(ctx, copy)
	must(t, err)
	mustEqual(t, "saved source", saved.SourceSessionID, "main")
	copy.NewID = "lib_another"
	_, err = s.CopyAttachment(ctx, copy)
	mustIs(t, err, store.ErrStorageFull)
	_, err = s.CreateAttachmentFile(ctx, "", file, 12)
	must(t, err)
	// A pending file cannot be bound on a later message, even before the
	// first message has been taken by a worker.
	in.SessionID, in.InputID, in.ClientMsgID, in.AttachmentIDs = "main", "second", "second", []string{file.ID}
	_, err = s.SubmitInput(ctx, in)
	mustIs(t, err, store.ErrInputAttachment)
	expiry := t0 + (24 * time.Hour).Milliseconds()
	beforeSweep, err := s.GetStorageUsage(ctx, user, expiry)
	must(t, err)
	mustEqual(t, "expired pending no longer counts before sweep", beforeSweep.AttachmentBytes, int64(4))
	expired, err := s.ExpireLibraryUpload(ctx, expiry)
	must(t, err)
	mustEqual(t, "expired pending", expired, user)
	u, err := s.GetStorageUsage(ctx, user, expiry)
	must(t, err)
	mustEqual(t, "two copies", u.Total(), int64(8))
	mustEqual(t, "attachment charge", u.AttachmentBytes, int64(4))
	must(t, s.MarkSessionDeleting(ctx, "main", expiry))
	must(t, s.DeleteSession(ctx, "main", expiry+store.DeletingLeaseGraceMs))
	u, err = s.GetStorageUsage(ctx, user, expiry)
	must(t, err)
	mustEqual(t, "saved copy survives", u.Total(), int64(4))
	_, _, err = s.GetLibraryDownload(ctx, user, saved.ID, "")
	must(t, err)
	_, err = s.DeleteLibraryItem(ctx, user, saved.ID, expiry)
	must(t, err)
	unused, err := s.ListUnusedLibraryObjects(ctx, expiry+store.DeletingLeaseGraceMs, 10)
	must(t, err)
	if len(unused) != 1 || unused[0] != obj.LibraryObjectKey {
		t.Fatalf("unreferenced objects = %v", unused)
	}
}

func testAttachmentVersions(t *testing.T, b Backend) {
	s, _ := open(t, b)
	ctx := t.Context()
	f := seed(t, s)
	user := f.user.ID
	createSession(t, s, f, "main")
	fence := acquire(t, s, "main", f.worker.ID, "boot", t0)
	obj := libraryTestObject(user, "data")
	_, err := s.StageLibraryObject(ctx, obj, t0)
	must(t, err)
	file := store.LibraryItem{ID: "att_user", UserID: user, Kind: store.LibraryFile, Name: "user", SHA256: obj.SHA256, FileCount: 1, Size: 4, CreatedAt: t0}
	_, err = s.CreateAttachmentFile(ctx, "main", file, 1000)
	must(t, err)
	publish := func(n int, update string) (store.LibraryItem, error) {
		u := store.LibraryLinkUpload{ID: fmt.Sprintf("wup_%d", n), Name: "model", UserID: user, SessionID: "main", Epoch: fence.Epoch, File: true, Count: 1, Size: 4, AttachmentID: update}
		must(t, s.CreateLibraryLinkUpload(ctx, u, 1000, t0))
		must(t, s.SetLibraryLinkUploadFile(ctx, u, "", obj.SHA256, obj.Size, t0))
		v, err := s.CommitLibraryLinkUpload(ctx, u, "att_model", t0)
		must(t, s.AbortLibraryLinkUpload(ctx, u, t0))
		return v, err
	}
	_, err = publish(0, file.ID)
	mustIs(t, err, store.ErrAttachmentImmutable)
	var id string
	for n := 1; n <= store.MaxAttachmentVersions; n++ {
		v, err := publish(n, id)
		must(t, err)
		id = v.ID
		if v.Source != "model" || int(v.Version) != n || len(v.Versions) != n {
			t.Fatalf("version %d = %+v", n, v)
		}
	}
	_, err = publish(101, id)
	mustIs(t, err, store.ErrVersionLimit)
	v, err := s.GetAttachment(ctx, user, "main", id, 1)
	must(t, err)
	mustEqual(t, "latest version", v.LatestVersion, uint32(100))
	mustEqual(t, "version selected", v.Version, uint32(1))
	sess, err := s.GetSession(ctx, "main", t0)
	must(t, err)
	mustEqual(t, "all versions charged", sess.AttachmentBytes, int64(404))
	mustEqual(t, "transcript unchanged", sess.TranscriptBytes, int64(0))
}

// Repeated hashes must stay referenced by each independent copy until its
// last member is gone. Exercise both directions and both cleanup paths.
func testAttachmentFolders(t *testing.T, b Backend) {
	s, _ := open(t, b)
	ctx := t.Context()
	user := seed(t, s)
	sid := "folder-session"
	createSession(t, s, user, sid)
	uid := user.user.ID
	obj := libraryTestObject(uid, "x")
	_, err := s.StageLibraryObject(ctx, obj, t0)
	must(t, err)
	const quota = 1 << 20
	folder := store.LibraryUpload{ID: "upl_tree", UserID: uid, Name: "tree", AttachmentSessionID: &sid, ExpiresAt: t0 + 100}
	for i := 0; i < store.ColdBatchRows+1; i++ {
		folder.Files = append(folder.Files, store.LibraryFileSpec{Path: fmt.Sprintf("dir/%04d", i), Size: 1})
	}
	must(t, s.CreateLibraryUpload(ctx, folder, quota, t0))
	must(t, s.Tx(ctx, func(ctx context.Context, tx store.Ops) error {
		for _, file := range folder.Files {
			if err := tx.SetLibraryUploadFile(ctx, uid, folder.ID, file.Path, obj.SHA256, 1, t0); err != nil {
				return err
			}
		}
		return nil
	}))
	a, err := s.CommitLibraryUpload(ctx, uid, folder.ID, "lib_tree", t0)
	must(t, err)
	checkSessionBytes := func(want int64) {
		t.Helper()
		session, err := s.GetSession(ctx, sid, t0+40)
		must(t, err)
		mustEqual(t, "session attachment bytes", session.AttachmentBytes, want)
	}
	checkSessionBytes(int64(len(folder.Files)))
	entries, err := s.ListLibraryEntries(ctx, uid, a.ContentID(), "", "", 1)
	must(t, err)
	mustEqual(t, "published folder", entries, []store.LibraryEntry{{Path: "dir", Directory: true, FileCount: len(folder.Files), Size: int64(len(folder.Files))}})
	saved, err := s.CopyAttachment(ctx, store.AttachmentCopy{Save: true, SessionID: sid, UserID: uid, ID: a.ID, NewID: "lib_saved", Now: t0, Quota: quota})
	must(t, err)
	stage := func(stage store.StorageStage) store.ColdSession {
		rows, err := s.ListColdCandidates(ctx, stage, t0+100, nil, 10)
		must(t, err)
		mustEqual(t, "candidate", len(rows), 1)
		return rows[0]
	}
	pack := libraryTestObject(uid, "packed")
	_, err = s.StageLibraryObject(ctx, pack, t0)
	must(t, err)
	ok, err := s.PackSession(ctx, stage(store.StorageActive), pack.LibraryObjectKey, pack.Size, t0+1, false)
	must(t, err)
	mustEqual(t, "packed", ok, true)
	ok, err = s.ClearSessionPack(ctx, stage(store.StoragePacked), pack.LibraryObjectKey, pack.Size, t0+2, nil)
	must(t, err)
	mustEqual(t, "cleared", ok, true)
	drain := func(before int64) int {
		steps := 0
		for {
			id, err := s.ClearColdAttachmentBatch(ctx, before, t0+20)
			must(t, err)
			if id == "" {
				return steps
			}
			steps++
			if steps > 10 {
				t.Fatal("cleanup did not finish")
			}
		}
	}
	if steps := drain(t0 + 2); steps < 3 {
		t.Fatalf("folder cleanup took %d batches", steps)
	}
	meta, err := s.GetAttachment(ctx, uid, sid, a.ID, 1)
	must(t, err)
	checkSessionBytes(0)
	mustEqual(t, "cleared time", meta.ClearedAt, t0+20)
	mustEqual(t, "retained size", meta.Size, int64(len(folder.Files)))
	_, _, err = s.GetLibraryDownload(ctx, uid, a.ContentID(), folder.Files[0].Path)
	mustIs(t, err, store.ErrNotFound)
	referenced := func() {
		unused, err := s.ListUnusedLibraryObjects(ctx, t0+100, 10)
		must(t, err)
		for _, key := range unused {
			if key == obj.LibraryObjectKey {
				t.Fatal("a live copy lost its object reference")
			}
		}
	}
	referenced()
	duplicate := func(id string) store.LibraryItem {
		copy, err := s.CopyAttachment(ctx, store.AttachmentCopy{SessionID: sid, UserID: uid, ID: saved.ID, NewID: id, Now: t0 + 30, Quota: quota})
		must(t, err)
		return copy
	}
	second := duplicate("att_recent")
	mustEqual(t, "new copy protected", drain(t0+29), 0)
	checkSessionBytes(int64(len(folder.Files)))
	if drain(t0+30) < 3 {
		t.Fatal("copy in cleared session not drained in batches")
	}
	checkSessionBytes(0)
	_, err = s.GetAttachment(ctx, uid, sid, second.ID, 1)
	must(t, err)
	referenced()
	third := duplicate("att_delete")
	_, err = s.DeleteLibraryItem(ctx, uid, saved.ID, t0+40)
	must(t, err)
	referenced()
	_, files, err := s.ListLibraryDownloads(ctx, uid, third.ContentID())
	must(t, err)
	mustEqual(t, "copied manifest", len(files), len(folder.Files))
	must(t, s.MarkSessionDeleting(ctx, sid, t0+50))
	deleted := t0 + 50 + store.DeletingLeaseGraceMs
	must(t, s.DeleteSession(ctx, sid, deleted))
	usage, err := s.GetStorageUsage(ctx, uid, deleted)
	must(t, err)
	mustEqual(t, "all charges released", usage.Total(), int64(0))
	unused, err := s.ListUnusedLibraryObjects(ctx, deleted, 10)
	must(t, err)
	for _, key := range unused {
		if key == obj.LibraryObjectKey {
			return
		}
	}
	t.Fatal("last folder deletion did not release all copies")
}

func testStoppedAttachment(t *testing.T, b Backend) {
	s, _ := open(t, b)
	ctx := t.Context()
	f := seed(t, s)
	createSession(t, s, f, "main")
	obj := libraryTestObject(f.user.ID, "picture")
	_, err := s.StageLibraryObject(ctx, obj, t0)
	must(t, err)
	file := store.LibraryItem{ID: "att_pic", UserID: f.user.ID, Kind: store.LibraryFile, Name: "pic", SHA256: obj.SHA256, FileCount: 1, Size: obj.Size, CreatedAt: t0}
	_, err = s.CreateAttachmentFile(ctx, "main", file, 100)
	must(t, err)
	initial := store.Input{InputID: "before", ClientMsgID: "first", SessionID: "main", Kind: store.InputUser, Priority: store.InputNormal, CreatedAt: t0, AttachmentIDs: []string{file.ID}}
	_, err = s.SubmitInput(ctx, initial)
	must(t, err)
	fence := acquire(t, s, "main", f.worker.ID, "boot", t0+1)
	inputs, err := s.TakeInputs(ctx, fence)
	must(t, err)
	mustEqual(t, "first delivery", len(inputs), 1)
	_, err = s.ReportTurn(ctx, fence, store.TurnReport{LocalSeq: 1, Phase: store.TurnStarted, Origin: store.TurnFromInput, At: t0 + 1})
	must(t, err)
	_, _, changed, err := s.InterruptSession(ctx, "main", t0+2)
	must(t, err)
	mustEqual(t, "interrupt targets transfer", changed, true)
	_, err = s.ReportTurn(ctx, at(fence, t0+3), store.TurnReport{LocalSeq: 1, Phase: store.TurnEnded, Outcome: store.TurnStopped, DeferredInputIDs: []string{"before"}, At: t0 + 3})
	must(t, err)
	retry, err := s.SubmitInput(ctx, initial)
	must(t, err)
	mustEqual(t, "retry keeps stopped input", retry.Created, false)
	inputs, err = s.TakeInputs(ctx, at(fence, t0+4))
	must(t, err)
	mustEqual(t, "stop waits for a new input", len(inputs), 0)
	_, err = s.SubmitInput(ctx, store.Input{InputID: "after", ClientMsgID: "next", SessionID: "main", Kind: store.InputUser, Priority: store.InputNormal, Text: "resume", CreatedAt: t0 + 5})
	must(t, err)
	inputs, err = s.TakeInputs(ctx, at(fence, t0+6))
	must(t, err)
	if len(inputs) != 2 || !inputs[0].Deferred || inputs[0].InputID != "before" || len(inputs[0].Attachments) != 1 || inputs[0].Attachments[0].ID != file.ID || inputs[1].InputID != "after" {
		t.Fatalf("redelivery = %+v", inputs)
	}
}
