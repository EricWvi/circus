package coldstorage

import (
	"bytes"
	"context"
	"crypto/sha256"
	"database/sql"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"os"
	"strings"
	"testing"
	"testing/synctest"
	"time"

	"github.com/EricWvi/circus/internal/objstore"
	"github.com/EricWvi/circus/internal/store"
	"github.com/EricWvi/circus/internal/store/sqlite"
	"github.com/EricWvi/circus/internal/store/sqlite/sqlitetest"
	"github.com/klauspost/compress/zstd"
)

func TestPackV1Sample(t *testing.T) {
	f, err := os.Open("testdata/transcript-v1.zst")
	requireOK(t, err)
	defer f.Close()
	raw := []byte(`{"type":"example","value":"sample"}`)
	want := int64(len(raw) + len("row") + store.TranscriptEntryOverhead)
	p, err := readPack(t.Context(), f, want)
	requireOK(t, err)
	defer p.z.Close()
	e, err := p.next()
	requireOK(t, err)
	if p.count != 1 || e.Seq != 1 || e.Epoch != 4 || e.Subpath != "subagent" || e.UUID != "row" ||
		e.SourceUUID != "source" || !bytes.Equal(e.JSON, raw) {
		t.Fatalf("v1 entry = %+v", e)
	}
	paths, err := p.finish(want)
	requireOK(t, err)
	if len(paths) != 1 || paths[0].Subpath != "subagent" || paths[0].LastSeq != 1 || paths[0].Bytes != want ||
		paths[0].BatchEpoch != 4 || paths[0].LastBatchSeq != 2 {
		t.Fatalf("v1 subpaths = %+v", paths)
	}
}

func requireOK(t *testing.T, err error) {
	t.Helper()
	if err != nil {
		t.Fatal(err)
	}
}

type memoryObjects struct {
	st   store.Store
	dir  string
	data map[store.LibraryObjectKey][]byte
	open func(context.Context) (io.ReadCloser, int64, error)
}

func (o *memoryObjects) OpenObject(ctx context.Context, key store.LibraryObjectKey) (io.ReadCloser, int64, error) {
	if o.open != nil {
		return o.open(ctx)
	}
	data, ok := o.data[key]
	if !ok {
		return nil, 0, objstore.ErrNotFound
	}
	return io.NopCloser(bytes.NewReader(data)), int64(len(data)), nil
}

func (o *memoryObjects) NewObjectSpool(_ int64) (objstore.Spool, error) {
	f, err := os.CreateTemp(o.dir, "pack-")
	if err != nil {
		return nil, err
	}
	if err := os.Remove(f.Name()); err != nil {
		f.Close()
		return nil, err
	}
	return f, nil
}

func (o *memoryObjects) PublishObject(ctx context.Context, key store.LibraryObjectKey, size int64, r io.Reader, attach func() error) error {
	data, err := io.ReadAll(r)
	if err != nil {
		return err
	}
	if _, err := o.st.StageLibraryObject(ctx,
		store.LibraryObject{LibraryObjectKey: key, Size: size, StoredSize: size, Encoding: store.LibraryRaw}, 42); err != nil {
		return err
	}
	o.data[key] = data
	return attach()
}

const fixtureTime = int64(1_700_000_000_000)

func newColdFixture(t *testing.T, kind ...store.AgentKind) (*Manager, *sqlite.DB, *sql.DB, *memoryObjects) {
	t.Helper()
	agent := store.AgentClaudeCode
	if len(kind) > 0 {
		agent = kind[0]
	}
	ctx := t.Context()
	path := sqlitetest.Path(t)
	st, err := sqlite.Open(ctx, path, sqlite.Options{})
	requireOK(t, err)
	t.Cleanup(func() { st.Close() })
	raw, err := sql.Open("sqlite", "file:"+path+"?_pragma=busy_timeout(5000)")
	requireOK(t, err)
	t.Cleanup(func() { raw.Close() })
	requireOK(t, st.CreateUser(ctx, store.User{ID: "u", Name: "u", CreatedAt: fixtureTime}))
	requireOK(t, st.CreateIdentity(ctx, store.Identity{Kind: store.KindDevice, ID: "d", UserID: "u", Name: "d", MachineID: "m", CreatedAt: fixtureTime}))
	_, err = st.CreateProject(ctx, store.Project{ID: "p", UserID: "u", Name: "Project", CreatedAt: fixtureTime, UpdatedAt: fixtureTime})
	requireOK(t, err)
	_, err = st.CreateSession(ctx, store.Session{ID: "s", UserID: "u", ProjectID: "p", ClientRequestID: "s",
		DeviceID: "d", ClaudeSessionID: "s", CreatedAt: fixtureTime, Agent: agent, Effort: "medium"}, 10)
	requireOK(t, err)
	o := &memoryObjects{st: st, dir: t.TempDir(), data: make(map[store.LibraryObjectKey][]byte)}
	m := New(st, o, Config{PackAfter: time.Second, ClearAfter: 2 * time.Second}, func() time.Time {
		return time.UnixMilli(fixtureTime + 3000)
	}, slog.New(slog.NewTextHandler(io.Discard, nil)), func(string) {}, func(string) {})
	return m, st, raw, o
}

func seedColdTranscript(t *testing.T, m *Manager, raw *sql.DB, data []byte, count int, subpaths ...string) {
	t.Helper()
	var subpath string
	if len(subpaths) > 0 {
		subpath = subpaths[0]
	}
	ctx := t.Context()
	charge := store.TranscriptCharge(store.TranscriptEntry{JSON: data})
	tx, err := raw.BeginTx(ctx, nil)
	requireOK(t, err)
	defer tx.Rollback()
	exec := func(query string, args ...any) {
		t.Helper()
		_, err := tx.ExecContext(ctx, query, args...)
		requireOK(t, err)
	}
	exec(`INSERT INTO transcript_subpaths (session_id, subpath, last_seq, bytes) VALUES ('s',?,?,?)`, subpath, count, int64(count)*charge)
	for i := 1; i <= count; i++ {
		exec(`INSERT INTO transcript_entries (session_id, subpath, seq, entry, bytes, epoch) VALUES ('s',?,?,?,?,1)`, subpath, i, data, charge)
	}
	exec(`UPDATE sessions SET transcript_bytes = ? WHERE session_id = 's'`, int64(count)*charge)
	exec(`UPDATE users SET transcript_bytes = ? WHERE id = 'u'`, int64(count)*charge)
	requireOK(t, tx.Commit())
	candidates, err := m.st.ListColdCandidates(ctx, store.StorageActive, fixtureTime+1000, nil, 1)
	requireOK(t, err)
	if len(candidates) != 1 {
		t.Fatal("expected an active session to pack")
	}
	requireOK(t, m.pack(ctx, candidates[0]))
}

func queueColdRestore(t *testing.T, st store.Store) store.ColdSession {
	t.Helper()
	_, err := st.SubmitInput(t.Context(), store.Input{InputID: "input", SessionID: "s", ClientMsgID: "input",
		Kind: store.InputUser, Priority: store.InputNormal, Text: "resume", CreatedAt: fixtureTime + 1000})
	requireOK(t, err)
	rows, err := st.ListSessionRestores(t.Context(), fixtureTime+1000, 1)
	requireOK(t, err)
	if len(rows) != 1 {
		t.Fatal("expected one queued restore")
	}
	return rows[0]
}

func TestRestoreRejectsWrongDigestOfValidPack(t *testing.T) {
	m, st, db, o := newColdFixture(t)
	seedColdTranscript(t, m, db, []byte(`"keep"`), 1)
	s := queueColdRestore(t, st)
	key := store.LibraryObjectKey{UserID: s.UserID, SHA256: s.Pack}
	original := o.data[key]
	// Change a byte in the decoded entry. Recompress so the frame checksum,
	// encoded size, row count and logical byte counts are all still valid.
	dec, err := zstd.NewReader(nil)
	requireOK(t, err)
	plain, err := dec.DecodeAll(original, nil)
	dec.Close()
	requireOK(t, err)
	var encoded bytes.Buffer
	z, err := zstd.NewWriter(&encoded, zstd.WithEncoderConcurrency(1), zstd.WithEncoderCRC(true))
	requireOK(t, err)
	_, err = z.Write(bytes.Replace(plain, []byte("keep"), []byte("peep"), 1))
	requireOK(t, err)
	requireOK(t, z.Close())
	alt := encoded.Bytes()
	if len(alt) != len(original) || bytes.Equal(alt, original) {
		t.Fatalf("alternate compressed pack size = %d, original = %d", len(alt), len(original))
	}
	reader, err := readPack(t.Context(), bytes.NewReader(alt), s.TranscriptBytes)
	requireOK(t, err)
	e, err := reader.next()
	requireOK(t, err)
	_, err = reader.finish(s.TranscriptBytes)
	reader.z.Close()
	requireOK(t, err)
	if string(e.JSON) != `"peep"` {
		t.Fatal("alternate pack did not contain the new entry")
	}
	o.data[key] = alt
	m.tryRestore(t.Context(), s)
	got, err := st.GetSession(t.Context(), s.ID, m.now().UnixMilli())
	requireOK(t, err)
	if got.State != store.SessionBroken || got.StorageStage != store.StoragePacked {
		t.Fatalf("wrong digest was not rejected: %s/%s", got.State, got.StorageStage)
	}
	rows, err := st.ReadPackEntries(t.Context(), s.ID, store.TranscriptPageRequest{Limit: 10, MaxBytes: 1024})
	requireOK(t, err)
	if len(rows) != 0 {
		t.Fatal("bad digest reached SQLite")
	}
}

func TestRestoreRetriesStorageFailures(t *testing.T) {
	m, st, db, o := newColdFixture(t)
	seedColdTranscript(t, m, db, []byte(`"keep"`), 1)
	s := queueColdRestore(t, st)
	key := store.LibraryObjectKey{UserID: s.UserID, SHA256: s.Pack}
	saved := o.data[key]
	delete(o.data, key)
	m.tryRestore(t.Context(), s)
	now := m.now().UnixMilli()
	due, err := st.ListSessionRestores(t.Context(), now, 1)
	requireOK(t, err)
	waiting, err := st.ListSessionRestores(t.Context(), now+1000, 1)
	requireOK(t, err)
	if len(due) != 0 || len(waiting) != 1 || waiting[0].RestoreDelay != 1000 {
		t.Fatalf("missing object was not deferred for retry: due=%v, waiting=%v", due, waiting)
	}
	o.open = func(context.Context) (io.ReadCloser, int64, error) {
		return io.NopCloser(io.MultiReader(bytes.NewReader(saved[:4]), failedRead{})), int64(len(saved)), nil
	}
	m.tryRestore(t.Context(), waiting[0])
	due, err = st.ListSessionRestores(t.Context(), now+1999, 1)
	requireOK(t, err)
	waiting, err = st.ListSessionRestores(t.Context(), now+2000, 1)
	requireOK(t, err)
	if len(due) != 0 || len(waiting) != 1 || waiting[0].RestoreDelay != 2000 {
		t.Fatalf("failed read was not deferred for retry: due=%v, waiting=%v", due, waiting)
	}
	o.open = nil
	o.data[key] = saved
	m.tryRestore(t.Context(), waiting[0])
	got, err := st.GetSession(t.Context(), s.ID, now+2000)
	requireOK(t, err)
	if got.StorageStage != store.StorageActive {
		t.Fatal("restore did not recover after storage returned")
	}
}

type failedRead struct{}

func (failedRead) Read([]byte) (int, error) { return 0, io.ErrUnexpectedEOF }

func TestRestoreDrainsRowsAndReleasesPack(t *testing.T) {
	m, st, raw, _ := newColdFixture(t)
	seedColdTranscript(t, m, raw, []byte(`"original"`), 2)
	s := queueColdRestore(t, st)
	ctx := t.Context()
	// Simulate the last physical pack-delete batch still on disk.
	_, err := raw.ExecContext(ctx, `UPDATE sessions SET cold_pruning = 1 WHERE session_id = 's'`)
	requireOK(t, err)
	_, err = raw.ExecContext(ctx, `INSERT INTO transcript_entries (session_id, subpath, seq, entry, bytes, epoch)
		VALUES ('s','',2,X'30',65,1)`)
	requireOK(t, err)
	requireOK(t, m.restore(ctx, s))
	rows, err := st.ReadPackEntries(ctx, s.ID, store.TranscriptPageRequest{Limit: 10, MaxBytes: 1024})
	requireOK(t, err)
	if len(rows) != 2 || string(rows[0].JSON) != `"original"` || string(rows[1].JSON) != `"original"` {
		t.Fatalf("leftover rows interfered with restore: %+v", rows)
	}
	unused, err := st.ListUnusedLibraryObjects(ctx, m.now().UnixMilli(), 10)
	requireOK(t, err)
	if len(unused) != 1 || unused[0].SHA256 != s.Pack {
		t.Fatalf("restored pack still referenced: unused=%v", unused)
	}
}

func TestRestoreReplacesAbandonedRows(t *testing.T) {
	m, st, db, _ := newColdFixture(t)
	seedColdTranscript(t, m, db, []byte(`"fresh"`), 2)
	s := queueColdRestore(t, st)
	ctx := t.Context()
	old := store.PackEntry{TranscriptEntry: store.TranscriptEntry{Seq: 1, Epoch: 1, JSON: []byte(`"stale"`)}}
	ok, err := st.RestoreSessionPack(ctx, s, []store.PackEntry{old}, nil, m.now().UnixMilli())
	requireOK(t, err)
	if !ok {
		t.Fatal("could not simulate interrupted restore")
	}
	requireOK(t, m.restore(ctx, s))
	rows, err := st.ReadPackEntries(ctx, s.ID, store.TranscriptPageRequest{Limit: 10, MaxBytes: 1024})
	requireOK(t, err)
	if len(rows) != 2 || string(rows[0].JSON) != `"fresh"` {
		t.Fatalf("abandoned restore rows survived: %+v", rows)
	}
}

func TestDailyMarksCorruptPack(t *testing.T) {
	m, st, db, o := newColdFixture(t)
	seedColdTranscript(t, m, db, []byte(`"history"`), 1)
	s, err := st.GetSession(t.Context(), "s", m.now().UnixMilli())
	requireOK(t, err)
	key := store.LibraryObjectKey{UserID: s.UserID, SHA256: s.TranscriptPack}
	o.data[key][0] ^= 1
	result, err := m.RunDaily(t.Context(), func(string) bool { return false })
	requireOK(t, err)
	s, err = st.GetSession(t.Context(), "s", m.now().UnixMilli())
	requireOK(t, err)
	if result.Corrupt != 1 || result.Failed != 0 || s.State != store.SessionBroken {
		t.Fatalf("daily run did not report and mark a corrupt pack: %+v, state=%s", result, s.State)
	}
}

func TestPackTransferDeadlineTracksReadProgress(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		ctx, cancel := context.WithCancelCause(t.Context())
		defer cancel(nil)
		reader := transferReader{ctx: ctx, cancel: cancel, stall: time.Minute, Reader: readFunc(func(p []byte) (int, error) {
			select {
			case <-time.After(50 * time.Second):
				p[0] = 'x'
				return 1, nil
			case <-ctx.Done():
				return 0, context.Cause(ctx)
			}
		})}
		if n, err := io.CopyN(io.Discard, reader, 7); n != 7 || err != nil {
			t.Fatalf("slow transfer with progress stopped at %d bytes: %v", n, err)
		}
		reader.Reader = readFunc(func([]byte) (int, error) {
			select {
			case <-time.After(61 * time.Second):
				return 0, io.EOF
			case <-ctx.Done():
				return 0, context.Cause(ctx)
			}
		})
		if _, err := reader.Read(make([]byte, 1)); !errors.Is(err, errTransferStalled) {
			t.Fatalf("stalled transfer error = %v", err)
		}
	})
}

type readFunc func([]byte) (int, error)

func (f readFunc) Read(p []byte) (int, error) { return f(p) }

type completedRestore struct {
	store.Store
	finished, retried bool
}

func (s *completedRestore) PruneSessionPack(context.Context, store.ColdSession, bool) (bool, error) {
	return true, nil
}
func (s *completedRestore) RestoreSessionPack(_ context.Context, _ store.ColdSession, _ []store.PackEntry, finalPaths []store.PackSubpath, _ int64) (bool, error) {
	s.finished = finalPaths != nil
	return true, nil
}
func (s *completedRestore) RetrySessionPack(context.Context, store.ColdSession, int64, int64) error {
	s.retried = true
	return nil
}

func TestRestoreFinishesSlowTransfer(t *testing.T) {
	sample, err := os.ReadFile("testdata/transcript-v1.zst")
	requireOK(t, err)
	dir := t.TempDir()
	synctest.Test(t, func(t *testing.T) {
		st := new(completedRestore)
		o := &memoryObjects{dir: dir, open: func(ctx context.Context) (io.ReadCloser, int64, error) {
			src := bytes.NewReader(sample)
			return io.NopCloser(readFunc(func(p []byte) (int, error) {
				select {
				case <-time.After(5 * time.Second):
					return src.Read(p[:1])
				case <-ctx.Done():
					return 0, context.Cause(ctx)
				}
			})), int64(len(sample)), nil
		}}
		m := New(st, o, Config{}, time.Now, slog.New(slog.DiscardHandler), func(string) {}, func(string) {})
		start := time.Now()
		m.tryRestore(t.Context(), store.ColdSession{ID: "s", UserID: "u", Stage: store.StoragePacked,
			Pack: fmt.Sprintf("%x", sha256.Sum256(sample)), TranscriptBytes: int64(len(`{"type":"example","value":"sample"}`) + 3 + store.TranscriptEntryOverhead)})
		if time.Since(start) < 5*time.Minute || !st.finished || st.retried {
			t.Fatalf("steady transfer failed after %v: finished=%v, retried=%v", time.Since(start), st.finished, st.retried)
		}
	})
}

type timedViewStore struct {
	store.Store
	calls   int
	longest time.Duration
}

func (s *timedViewStore) RewriteColdView(ctx context.Context, snapshot store.ColdSession, events []store.ColdEvent) (bool, error) {
	start := time.Now()
	ok, err := s.Store.RewriteColdView(ctx, snapshot, events)
	s.longest = max(s.longest, time.Since(start))
	s.calls++
	return ok, err
}

func seedToolView(t *testing.T, st store.Store, count, size int) {
	t.Helper()
	payload := []byte(`{"message":{"content":[{"type":"tool_result","tool_use_id":"tool","content":"` +
		strings.Repeat("x", size) + `"}]}}`)
	page := make([]store.EventInput, min(count, 64))
	for i := range page {
		page[i] = store.EventInput{At: fixtureTime, Kind: "USER", Payload: payload}
	}
	for count > 0 {
		batch := page[:min(count, len(page))]
		_, err := st.AppendEvents(t.Context(), "s", nil, batch, store.DefaultMaxViewBytes)
		requireOK(t, err)
		count -= len(batch)
	}
}

func TestClearViewWritesBoundedBatches(t *testing.T) {
	m, st, db, _ := newColdFixture(t)
	seedToolView(t, st, 48, 240<<10)
	seedColdTranscript(t, m, db, []byte(`"old"`), 1)
	recording := &timedViewStore{Store: st}
	m.st = recording
	result, err := m.RunDaily(t.Context(), func(string) bool { return false })
	requireOK(t, err)
	s, err := st.GetSession(t.Context(), "s", m.now().UnixMilli())
	requireOK(t, err)
	if result != (DailyResult{}) || s.StorageStage != store.StorageCleared || recording.calls < 2 || s.ViewBytes > 48*256 {
		t.Fatalf("large view was not rewritten in batches: result=%+v stage=%s charge=%d batches=%d", result, s.StorageStage, s.ViewBytes, recording.calls)
	}
}

func TestColdStorageClearsCodexPackAndView(t *testing.T) {
	m, st, db, _ := newColdFixture(t, store.AgentCodex)
	ctx := t.Context()
	rollout, err := os.ReadFile("testdata/codex-rollout.jsonl")
	requireOK(t, err)
	line, _, _ := bytes.Cut(rollout, []byte("\n"))
	_, err = st.AppendEvents(ctx, "s", nil, []store.EventInput{{
		At: fixtureTime, Kind: store.EventKindCodexItem, Format: "codex",
		Payload: []byte(`{"type":"commandExecution","id":"call_1","aggregatedOutput":"SENSITIVE_STDOUT"}`),
	}}, store.DefaultMaxViewBytes)
	requireOK(t, err)
	seedColdTranscript(t, m, db, line, 1, codexRolloutSubpath)

	_, err = m.RunDaily(ctx, func(string) bool { return false })
	requireOK(t, err)
	session, err := st.GetSession(ctx, "s", m.now().UnixMilli())
	requireOK(t, err)
	if session.StorageStage != store.StorageCleared {
		t.Fatalf("Codex pack stage = %s", session.StorageStage)
	}
	requireOK(t, m.restore(ctx, queueColdRestore(t, st)))
	entries, err := st.ReadPackEntries(ctx, "s", store.TranscriptPageRequest{Subpath: codexRolloutSubpath, Limit: 1, MaxBytes: store.MaxTranscriptPageBytes})
	requireOK(t, err)
	if len(entries) != 1 || !bytes.Contains(entries[0].JSON, []byte(Placeholder)) || bytes.Contains(entries[0].JSON, []byte("SENSITIVE_")) {
		t.Fatalf("restored rollout = %+v", entries)
	}
	events, err := st.ReadEvents(ctx, store.EventFilter{SessionID: "s", Limit: 10, MaxBytes: store.MaxTranscriptPageBytes})
	requireOK(t, err)
	const want = `{"aggregatedOutput":"` + Placeholder + `","id":"call_1","type":"commandExecution"}`
	if len(events.Events) != 1 || string(events.Events[0].Payload) != want {
		t.Fatalf("cleared Codex view = %+v", events.Events)
	}
}

type pruneAfterRestoreBatch struct {
	store.Store
	prune func(context.Context, store.ColdSession) error
}

func (s pruneAfterRestoreBatch) RestoreSessionPack(ctx context.Context, session store.ColdSession, entries []store.PackEntry, finalPaths []store.PackSubpath, now int64) (bool, error) {
	ok, err := s.Store.RestoreSessionPack(ctx, session, entries, finalPaths, now)
	if err == nil && ok && finalPaths == nil {
		err = s.prune(ctx, session)
	}
	return ok, err
}

func TestRestoreCompletenessAcrossPruning(t *testing.T) {
	for _, goesIdle := range []bool{false, true} {
		t.Run(fmt.Sprintf("idle=%t", goesIdle), func(t *testing.T) {
			m, st, db, _ := newColdFixture(t)
			seedColdTranscript(t, m, db, []byte(`"transcript"`), store.ColdBatchRows+1)
			s := queueColdRestore(t, st)
			m.st = pruneAfterRestoreBatch{Store: st, prune: func(ctx context.Context, c store.ColdSession) error {
				if goesIdle {
					if _, err := db.ExecContext(ctx, "UPDATE sessions SET state = 'idle' WHERE session_id = 's'"); err != nil {
						return err
					}
				}
				if _, err := st.PruneSessionPack(ctx, c, false); err != nil {
					return err
				}
				if goesIdle {
					_, err := db.ExecContext(ctx, "UPDATE sessions SET state = 'queued' WHERE session_id = 's'")
					return err
				}
				return nil
			}}
			ctx := t.Context()
			err := m.restore(ctx, s)
			got, readErr := st.GetSession(ctx, s.ID, m.now().UnixMilli())
			requireOK(t, readErr)
			if !goesIdle {
				if err != nil || got.StorageStage != store.StorageActive {
					t.Fatalf("queued restore was interrupted by pruning: stage=%s err=%v", got.StorageStage, err)
				}
				return
			}
			if err == nil || got.StorageStage != store.StoragePacked || got.TranscriptPack != s.Pack {
				t.Fatalf("incomplete restore accepted: stage=%s pack=%q err=%v", got.StorageStage, got.TranscriptPack, err)
			}
			_, err = st.GetLibraryObject(ctx, store.LibraryObjectKey{UserID: s.UserID, SHA256: s.Pack})
			requireOK(t, err)
			m.st = st
			requireOK(t, m.restore(ctx, s))
			rows, err := st.ReadPackEntries(ctx, s.ID, store.TranscriptPageRequest{Limit: 1, MaxBytes: 1024, AfterSeq: store.ColdBatchRows})
			requireOK(t, err)
			if len(rows) != 1 || rows[0].Seq != store.ColdBatchRows+1 {
				t.Fatalf("retry did not restore the last row: %+v", rows)
			}
		})
	}
}

type failingDailySpool struct {
	Objects
	attempts int
}

func (o *failingDailySpool) NewObjectSpool(int64) (objstore.Spool, error) {
	o.attempts++
	return nil, store.ErrDiskFull
}

func TestColdDailyFailureWaitsAnHour(t *testing.T) {
	for _, stage := range []store.StorageStage{store.StorageActive, store.StoragePacked} {
		t.Run(string(stage), func(t *testing.T) {
			m, st, db, o := newColdFixture(t)
			if stage == store.StoragePacked {
				seedColdTranscript(t, m, db, []byte(`"old"`), 1)
			}
			failure := &failingDailySpool{Objects: o}
			start := m.now()
			now := start
			m = New(st, failure, m.cfg, func() time.Time { return now }, m.log, m.changed, m.freed)
			result, err := m.RunDaily(t.Context(), func(string) bool { return false })
			requireOK(t, err)
			if result.Failed != 1 || failure.attempts != 1 {
				t.Fatalf("first candidate failure: %+v, attempts=%d", result, failure.attempts)
			}
			// A replacement manager must observe the cooldown in SQLite.
			m = New(st, failure, m.cfg, m.now, m.log, m.changed, m.freed)
			for _, step := range []time.Duration{10 * time.Minute, 50 * time.Minute, time.Hour - time.Millisecond} {
				now = start.Add(step)
				result, err := m.RunDaily(t.Context(), func(string) bool { return false })
				requireOK(t, err)
				if failure.attempts != 1 {
					t.Fatalf("candidate retried after %v, want at least an hour", step)
				}
				if result.Deferred != 1 || result.Failed != 0 {
					t.Fatalf("candidate cooldown was not visible to the timer: %+v", result)
				}
			}
			now = start.Add(time.Hour)
			result, err = m.RunDaily(t.Context(), func(string) bool { return false })
			requireOK(t, err)
			if result.Failed != 1 || failure.attempts != 2 {
				t.Fatalf("candidate did not retry after an hour: %+v, attempts=%d", result, failure.attempts)
			}
		})
	}
}
