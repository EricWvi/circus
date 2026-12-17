//go:build e2e && linux

package e2e

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"connectrpc.com/connect"
	pb "github.com/EricWvi/circus/gen/go/circus/v1"
	"github.com/EricWvi/circus/gen/go/circus/v1/circusv1connect"
	"github.com/EricWvi/circus/internal/controlplane/coldstorage"
	"github.com/EricWvi/circus/internal/controlplane/timers"
	"github.com/EricWvi/circus/internal/objstore"
	"github.com/EricWvi/circus/internal/store"
	"github.com/EricWvi/circus/internal/testutil/fakeworker"
	testwait "github.com/EricWvi/circus/internal/testutil/wait"
	"github.com/johannesboyne/gofakes3"
	"github.com/johannesboyne/gofakes3/backend/s3mem"
)

const coldBucket = "test-cold-storage"

type coldObjectGate struct {
	entered chan struct{}
	release chan struct{}
}

type coldHarness struct {
	*harness
	browser     libraryBrowser
	api         circusv1connect.SessionServiceClient
	project     string
	backend     *s3mem.Backend
	putGate     atomic.Pointer[coldObjectGate]
	getGate     atomic.Pointer[coldObjectGate]
	gets        atomic.Int32
	unavailable atomic.Bool

	mu     sync.Mutex
	loaded map[string][]string
}

func newColdHarness(t *testing.T) *coldHarness {
	t.Helper()
	c := &coldHarness{backend: s3mem.New(), loaded: make(map[string][]string)}
	must(t, c.backend.CreateBucket(coldBucket))
	handler := gofakes3.New(c.backend).Server()
	s3 := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method == http.MethodPut {
			if gate := c.putGate.Swap(nil); gate != nil {
				close(gate.entered)
				select {
				case <-gate.release:
				case <-r.Context().Done():
					return
				}
			}
		}
		if r.Method == http.MethodGet && strings.Contains(r.URL.Path, "/objects/") {
			c.gets.Add(1)
			if gate := c.getGate.Load(); gate != nil {
				gate.entered <- struct{}{}
				select {
				case <-gate.release:
				case <-r.Context().Done():
					return
				}
			}
			if c.unavailable.Load() {
				w.Header().Set("Content-Type", "application/xml")
				w.WriteHeader(http.StatusNotFound)
				_, _ = io.WriteString(w, "<Error><Code>NoSuchBucket</Code><Message>Test bucket unavailable</Message></Error>")
				return
			}
		}
		handler.ServeHTTP(w, r)
	}))
	t.Cleanup(s3.Close)
	creds := filepath.Join(t.TempDir(), "s3-credentials.json")
	must(t, os.WriteFile(creds, []byte(`{"access_key_id":"test-id","secret_access_key":"test-secret"}`), 0o600))
	c.harness = newHarnessWithConfig(t, true, nil, fmt.Sprintf(`cold_storage: {pack_after: 1ms, clear_after: 10s}
storage:
  backend: s3
  s3: {endpoint: %q, credentials_file: %q, bucket: %q, region: us-east-1, path_style: true}
`, s3.URL, creds, coldBucket))
	testwait.For(t, func() bool {
		job, err := c.st.ColdStorageJob(t.Context())
		must(t, err)
		return job.FinishedAt > 0
	})
	c.browser = newLibraryBrowser(c.harness)
	c.api, c.project = browserSessionAPI(t, c.harness)

	ctx, cancel := context.WithCancel(t.Context())
	done := make(chan error, 1)
	go func() {
		done <- fakeworker.Run(ctx, fakeworker.Options{
			Credential: c.worker, MaxSessions: 1, IdleRelease: 20 * time.Millisecond, StreamDelay: time.Millisecond,
			Logger: slog.New(slog.NewTextHandler(io.Discard, nil)),
			TranscriptLoaded: func(id string, entry *pb.TranscriptEntry) {
				c.mu.Lock()
				defer c.mu.Unlock()
				c.loaded[id] = append(c.loaded[id], entry.GetJson())
			},
		})
	}()
	t.Cleanup(func() {
		cancel()
		if err := testwait.Recv(t, done); !errors.Is(err, context.Canceled) {
			t.Errorf("fake worker exited: %v", err)
		}
	})
	return c
}

func (c *coldHarness) session() *sessionBrowser {
	c.t.Helper()
	return openFakeSession(c.t, c.api, c.project)
}

func (c *coldHarness) idle(s *sessionBrowser) {
	c.t.Helper()
	s.state(pb.Session_STATE_IDLE, pb.TurnOutcome_TURN_OUTCOME_COMPLETED)
	testwait.For(c.t, func() bool {
		l, err := c.st.GetLease(s.ctx, s.id)
		must(c.t, err)
		return !l.Live(time.Now().UnixMilli())
	})
}

func (c *coldHarness) runDaily() func() {
	c.t.Helper()
	ctx := testwait.Ctx(c.t)
	before, err := c.st.ColdStorageJob(ctx)
	must(c.t, err)
	must(c.t, c.st.SetTimer(ctx, timers.ColdStorage, "daily", time.Now().UnixMilli()))
	return func() {
		c.t.Helper()
		testwait.For(c.t, func() bool {
			job, err := c.st.ColdStorageJob(ctx)
			must(c.t, err)
			return job.FinishedAt > before.FinishedAt
		})
	}
}

func (c *coldHarness) stage(s *sessionBrowser, want pb.SessionStorage_Stage) *pb.SessionStorage {
	c.t.Helper()
	rows, err := c.browser.api.ListSessionStorage(s.ctx, connect.NewRequest(&pb.ListSessionStorageRequest{}))
	must(c.t, err)
	for _, row := range rows.Msg.GetSessions() {
		if row.GetSessionId() == s.id {
			if row.GetStage() != want {
				c.t.Fatalf("stage = %v, want %v", row.GetStage(), want)
			}
			return row
		}
	}
	c.t.Fatal("session absent from Library storage")
	return nil
}

func (c *coldHarness) history(s *sessionBrowser) []string {
	c.t.Helper()
	paths, err := c.st.ReadPackSubpaths(s.ctx, s.id)
	must(c.t, err)
	var all []string
	for _, path := range paths {
		page := store.TranscriptPageRequest{Subpath: path.Subpath, Limit: store.ColdBatchRows, MaxBytes: store.ColdBatchBytes}
		for {
			rows, err := c.st.ReadPackEntries(s.ctx, s.id, page)
			must(c.t, err)
			if len(rows) == 0 {
				break
			}
			for _, row := range rows {
				all = append(all, string(row.JSON))
			}
			page.AfterSeq = rows[len(rows)-1].Seq
		}
	}
	return all
}

func (c *coldHarness) sawHistory(s *sessionBrowser) []string {
	c.mu.Lock()
	defer c.mu.Unlock()
	result := c.loaded[s.id]
	delete(c.loaded, s.id)
	return result
}

func (c *coldHarness) packHash(s *sessionBrowser) string {
	c.t.Helper()
	state, err := c.st.GetSession(s.ctx, s.id, time.Now().UnixMilli())
	must(c.t, err)
	if state.TranscriptPack == "" {
		c.t.Fatal("session has no pack")
	}
	return state.TranscriptPack
}

func (c *coldHarness) restoring(s *sessionBrowser) {
	c.t.Helper()
	r, err := c.api.GetSession(s.ctx, connect.NewRequest(&pb.GetSessionRequest{SessionId: s.id}))
	must(c.t, err)
	if r.Msg.GetState() != pb.Session_STATE_QUEUED || r.Msg.GetQueueReason() != pb.QueueReason_QUEUE_REASON_RESTORING {
		c.t.Fatalf("restoring session = %v", r.Msg)
	}
	now := time.Now().UnixMilli()
	_, err = c.st.AcquireLease(s.ctx, store.LeaseRequest{SessionID: s.id, WorkerID: c.worker.PrincipalID,
		BootID: "cold-test", ConnID: "cold-test", Now: now, ExpiresAt: now + 1_000})
	if !errors.Is(err, store.ErrLeaseHeld) {
		c.t.Fatalf("AcquireLease while restoring = %v, want ErrLeaseHeld", err)
	}
	rows, err := c.st.ListSessions(s.ctx, store.SessionFilter{UserID: c.userID, Runnable: true, Now: now, Limit: 10})
	must(c.t, err)
	for _, row := range rows {
		if row.ID == s.id {
			c.t.Fatal("a restoring session was listed as runnable")
		}
	}
}

func TestSessionColdStorage(t *testing.T) {
	t.Run("recheck activity, pack and restore", func(t *testing.T) {
		c := newColdHarness(t)
		s := c.session()
		s.send("before packing", pb.InputPriority_INPUT_PRIORITY_NORMAL)
		c.idle(s)
		gate := &coldObjectGate{entered: make(chan struct{}), release: make(chan struct{})}
		c.putGate.Store(gate)
		release := sync.OnceFunc(func() { close(gate.release) })
		t.Cleanup(release)
		finished := c.runDaily()
		testwait.Recv(t, gate.entered)
		s.send("activity during upload", pb.InputPriority_INPUT_PRIORITY_NORMAL)
		c.idle(s)
		want := c.history(s)
		if !strings.Contains(strings.Join(want, "\n"), "activity during upload") {
			t.Fatal("new activity was not persisted before releasing the upload")
		}
		release()
		finished()
		c.stage(s, pb.SessionStorage_STAGE_ACTIVE)
		if got := c.history(s); !reflect.DeepEqual(got, want) {
			t.Fatal("the rejected pack changed transcript rows")
		}
		c.sawHistory(s)
		usage := c.browser.usage(0, 0).GetSessionBytes()

		c.runDaily()()
		row := c.stage(s, pb.SessionStorage_STAGE_PACKED)
		if row.GetTranscriptBytes() != usage || c.browser.usage(0, 0).GetSessionBytes() != usage || len(c.history(s)) != 0 {
			t.Fatal("packing changed usage or left transcript rows")
		}
		reads := c.gets.Load()
		w := s.watch(0)
		w.until(durableContains(pb.SessionEvent_KIND_USER, "activity during upload"))
		s.state(pb.Session_STATE_IDLE, pb.TurnOutcome_TURN_OUTCOME_COMPLETED)
		if c.gets.Load() != reads {
			t.Fatal("viewing a packed session fetched its transcript")
		}

		c.unavailable.Store(true)
		s.send("after restoring", pb.InputPriority_INPUT_PRIORITY_NORMAL)
		w.until(contains(pb.SessionEvent_KIND_QUEUE, `"queue_reason":"restoring"`))
		c.restoring(s)
		testwait.For(t, func() bool {
			rows, err := c.st.ListSessionRestores(s.ctx, time.Now().Add(time.Hour).UnixMilli(), 1)
			must(t, err)
			return len(rows) == 1 && rows[0].ID == s.id && rows[0].RestoreDelay > 0
		})
		c.restoring(s)
		c.unavailable.Store(false)
		w.until(durableContains(pb.SessionEvent_KIND_RESULT, "after restoring"))
		c.idle(s)
		c.stage(s, pb.SessionStorage_STAGE_ACTIVE)
		if got := c.sawHistory(s); !reflect.DeepEqual(got, want) {
			t.Fatalf("worker loaded %d entries, want the original %d entries in order", len(got), len(want))
		}
	})

	t.Run("clear tool results in the view and resumed transcript", func(t *testing.T) {
		c := newColdHarness(t)
		s := c.session()
		w := s.watch(0)
		s.send("/fake bash printf 'PRIVATE_%s' TOOL_OUTPUT; head -c 4096 /dev/zero | tr '\\000' x", pb.InputPriority_INPUT_PRIORITY_NORMAL)
		output := w.until(durableContains(pb.SessionEvent_KIND_USER, "PRIVATE_TOOL_OUTPUT"))
		c.idle(s)
		s.send("/fake job printf 'PRIVATE_%s' BACKGROUND_OUTPUT", pb.InputPriority_INPUT_PRIORITY_NORMAL)
		background := w.until(durableContains(pb.SessionEvent_KIND_BGTASK_ENDED, "PRIVATE_BACKGROUND_OUTPUT"))
		c.idle(s)

		// Captured from the SDK SessionStore while a Read tool call was
		// running against a local API. Only paths and branch are normalized.
		queued, err := os.ReadFile("testdata/queued-command.json")
		must(t, err)
		var wantQueued map[string]any
		must(t, json.Unmarshal(queued, &wantQueued))
		queuedID := wantQueued["uuid"].(string)
		appendColdFixture(t, c, s, "", []store.TranscriptEntry{{UUID: queuedID, JSON: queued}})
		prompt := wantQueued["attachment"].(map[string]any)["prompt"].([]any)
		prompt[0] = map[string]any{"type": "text", "text": coldstorage.Placeholder}

		// Include a subagent result and an opaque malformed SDK entry.
		now := time.Now().UnixMilli()
		appendColdFixture(t, c, s, "subagents/agent-a.jsonl", []store.TranscriptEntry{
			{UUID: "sub-result", JSON: []byte(`{"type":"user","toolUseResult":{"stdout":"SUBAGENT_OUTPUT"},"message":{"content":[{"type":"tool_result","tool_use_id":"sub-tool","is_error":true,"content":"SUBAGENT_OUTPUT"}]}}`)},
			{UUID: "opaque", JSON: []byte("malformed-opaque")},
		})

		source := c.browser.put("retained.txt", "attachment")
		copied, err := c.browser.api.CopyLibraryAttachment(s.ctx, connect.NewRequest(&pb.CopyLibraryAttachmentRequest{SessionId: s.id, ItemId: source.GetItemId()}))
		must(t, err)
		c.browser.remove(source.GetItemId())
		id := copied.Msg.GetAttachment().GetItemId()
		if c.browser.usage(0, 0).GetAttachmentBytes() != 10 {
			t.Fatal("missing attachment charge before packing")
		}
		before := c.browser.usage(0, 0).GetSessionBytes()
		c.runDaily()()
		c.stage(s, pb.SessionStorage_STAGE_PACKED)
		db, err := sql.Open("sqlite", "file:"+c.db+"?_pragma=busy_timeout(5000)")
		must(t, err)
		defer db.Close()
		_, err = db.ExecContext(s.ctx, "UPDATE sessions SET last_activity_at = ? WHERE session_id = ?", now-20_000, s.id)
		must(t, err)

		c.runDaily()()
		row := c.stage(s, pb.SessionStorage_STAGE_CLEARED)
		meta, err := c.browser.api.GetAttachment(s.ctx, connect.NewRequest(&pb.GetAttachmentRequest{SessionId: s.id, AttachmentId: id}))
		must(t, err)
		if meta.Msg.GetAttachment().GetClearedAtUnixMs() != 0 || row.GetAttachmentBytes() != 10 {
			t.Fatalf("fresh attachment cleared with old transcript: %v", meta.Msg)
		}
		// The session is already cleared when the attachment itself ages out.
		_, err = db.ExecContext(s.ctx, "UPDATE session_attachments SET created_at=? WHERE id=?", now-20_000, id)
		must(t, err)
		_, err = db.ExecContext(s.ctx, "UPDATE attachment_versions SET created_at=? WHERE attachment_id=?", now-20_000, id)
		must(t, err)
		c.runDaily()()
		row = c.stage(s, pb.SessionStorage_STAGE_CLEARED)
		meta, err = c.browser.api.GetAttachment(s.ctx, connect.NewRequest(&pb.GetAttachmentRequest{SessionId: s.id, AttachmentId: id}))
		must(t, err)
		if meta.Msg.GetAttachment().GetClearedAtUnixMs() == 0 || meta.Msg.GetAttachment().GetVersions()[0].GetSizeBytes() != 10 || row.GetAttachmentBytes() != 0 || c.browser.usage(0, 0).GetAttachmentBytes() != 0 {
			t.Fatalf("cleared attachment = %v", meta.Msg)
		}
		_, err = c.browser.api.SaveAttachment(s.ctx, connect.NewRequest(&pb.SaveAttachmentRequest{SessionId: s.id, AttachmentId: id}))
		if connect.CodeOf(err) != connect.CodeFailedPrecondition {
			t.Fatalf("save cleared = %v", err)
		}
		after := c.browser.usage(0, 0).GetSessionBytes()
		if after <= 0 || after >= before || row.GetTranscriptBytes() != after || len(c.history(s)) != 0 {
			t.Fatalf("cleared usage %d, packed usage %d, storage %v", after, before, row)
		}
		replay := s.watch(output.GetSeq() - 1)
		got := replay.until(durableContains(pb.SessionEvent_KIND_USER, coldstorage.Placeholder))
		if got.GetSeq() != output.GetSeq() || strings.Contains(got.GetPayloadJson(), "PRIVATE_TOOL_OUTPUT") {
			t.Fatalf("cleared view = %s", got.GetPayloadJson())
		}
		clearedBackground := replay.until(durableContains(pb.SessionEvent_KIND_BGTASK_ENDED, "circus_output"))
		if clearedBackground.GetSeq() != background.GetSeq() ||
			!strings.Contains(clearedBackground.GetPayloadJson(), coldstorage.Placeholder) ||
			strings.Contains(clearedBackground.GetPayloadJson(), "PRIVATE_BACKGROUND_OUTPUT") {
			t.Fatalf("cleared background view = %s", clearedBackground.GetPayloadJson())
		}
		var viewBytes, sumBytes, payloadBytes int
		must(t, db.QueryRowContext(s.ctx, `SELECT view_bytes, (SELECT SUM(length(payload)) FROM session_events WHERE session_id = ?1),
			(SELECT payload_bytes FROM session_events WHERE session_id = ?1 AND seq = ?2) FROM sessions WHERE session_id = ?1`,
			s.id, output.GetSeq()).Scan(&viewBytes, &sumBytes, &payloadBytes))
		if viewBytes != sumBytes || payloadBytes != len(got.GetPayloadJson()) {
			t.Fatal("cleared view byte counts differ from stored payloads")
		}

		c.sawHistory(s) // The background job already resumed the original transcript once.
		s.send("continue after clearing", pb.InputPriority_INPUT_PRIORITY_NORMAL)
		replay.until(durableContains(pb.SessionEvent_KIND_RESULT, "continue after clearing"))
		c.idle(s)
		history := c.sawHistory(s)
		var resumed map[string]any
		for _, row := range history {
			if strings.Contains(row, queuedID) {
				must(t, json.Unmarshal([]byte(row), &resumed))
				break
			}
		}
		if !reflect.DeepEqual(resumed, wantQueued) {
			t.Fatalf("resumed queued command = %v, want %v", resumed, wantQueued)
		}
		loaded := strings.Join(history, "\n")
		for _, token := range []string{coldstorage.Placeholder, `"tool_use_id":"sub-tool"`, `"is_error":true`, "malformed-opaque"} {
			if !strings.Contains(loaded, token) {
				t.Fatalf("worker did not load %q", token)
			}
		}
		for _, row := range history {
			if strings.Contains(row, `"type":"tool_result"`) &&
				(strings.Contains(row, "SUBAGENT_OUTPUT") || strings.Contains(row, "PRIVATE_TOOL_OUTPUT")) {
				t.Fatal("worker loaded original tool output in a tool result")
			}
		}
	})

	t.Run("bounded restore queue and large pack", func(t *testing.T) {
		c := newColdHarness(t)
		sessions := make([]*sessionBrowser, 5)
		history := make([][]string, len(sessions))
		for i := range sessions {
			s := c.session()
			sessions[i] = s
			n := 1
			if i == 0 {
				n = store.ColdBatchRows + 1
			}
			entries := make([]store.TranscriptEntry, n)
			for j := range entries {
				entries[j] = store.TranscriptEntry{UUID: fmt.Sprintf("row-%d", j),
					JSON: []byte(fmt.Sprintf(`{"type":"metadata","session":%d,"row":%d}`, i, j))}
			}
			appendColdFixture(t, c, s, "", entries)
			history[i] = c.history(s)
		}
		c.runDaily()()
		for _, s := range sessions {
			c.stage(s, pb.SessionStorage_STAGE_PACKED)
			if len(c.history(s)) != 0 {
				t.Fatal("packed session retained transcript rows")
			}
		}

		gate := &coldObjectGate{entered: make(chan struct{}, len(sessions)), release: make(chan struct{})}
		c.getGate.Store(gate)
		release := sync.OnceFunc(func() {
			c.getGate.Store(nil)
			close(gate.release)
		})
		t.Cleanup(release)
		for _, s := range sessions {
			s.send("continue", pb.InputPriority_INPUT_PRIORITY_NORMAL)
			c.restoring(s)
		}
		for range 4 {
			testwait.Recv(t, gate.entered)
		}
		select {
		case <-gate.entered:
			t.Fatal("more than four packs were fetched concurrently")
		case <-time.After(500 * time.Millisecond):
		}
		release()
		for i, s := range sessions {
			c.idle(s)
			if got := c.sawHistory(s); !reflect.DeepEqual(got, history[i]) {
				t.Fatalf("session %d resumed with %d rows, want all %d rows", i, len(got), len(history[i]))
			}
		}
	})

	t.Run("corruption and deletion", func(t *testing.T) {
		c := newColdHarness(t)
		s := c.session()
		s.send("history before corruption", pb.InputPriority_INPUT_PRIORITY_NORMAL)
		c.idle(s)
		c.runDaily()()
		c.stage(s, pb.SessionStorage_STAGE_PACKED)
		key := objstore.Key(c.userID, c.packHash(s))
		bad := "invalid zstd pack"
		_, err := c.backend.PutObject(coldBucket, key, map[string]string{"Last-Modified": time.Now().UTC().Format(http.TimeFormat)}, strings.NewReader(bad), int64(len(bad)), nil)
		must(t, err)
		s.send("continue with an empty transcript", pb.InputPriority_INPUT_PRIORITY_NORMAL)
		s.state(pb.Session_STATE_BROKEN, pb.TurnOutcome_TURN_OUTCOME_COMPLETED)
		_, err = c.api.RecoverSession(s.ctx, connect.NewRequest(&pb.RecoverSessionRequest{SessionId: s.id, AcceptTranscriptGap: true}))
		must(t, err)
		w := s.watch(0)
		w.until(durableContains(pb.SessionEvent_KIND_RESULT, "continue with an empty transcript"))
		c.idle(s)
		if got := c.sawHistory(s); len(got) != 0 {
			t.Fatal("recovering corrupt history loaded transcript rows")
		}

		c.runDaily()()
		c.stage(s, pb.SessionStorage_STAGE_PACKED)
		sha := c.packHash(s)
		_, err = c.api.DeleteSession(s.ctx, connect.NewRequest(&pb.DeleteSessionRequest{SessionId: s.id}))
		must(t, err)
		testwait.For(t, func() bool {
			_, err := c.st.GetSessionIncludingDeleting(s.ctx, s.id, time.Now().UnixMilli())
			return errors.Is(err, store.ErrNotFound)
		})
		ref := store.LibraryObjectKey{UserID: c.userID, SHA256: sha}
		must(t, c.st.QueueLibraryObjectDeletion(s.ctx, ref, time.Now().UnixMilli()))
		// Bring collection forward without changing the production grace period.
		must(t, c.st.SetTimer(s.ctx, timers.LibraryCleanup, "purge", time.Now().UnixMilli()))
		testwait.For(t, func() bool {
			_, err := c.backend.HeadObject(coldBucket, objstore.Key(c.userID, sha))
			return gofakes3.HasErrorCode(err, gofakes3.ErrNoSuchKey)
		})
	})
}

func appendColdFixture(t *testing.T, c *coldHarness, s *sessionBrowser, subpath string, entries []store.TranscriptEntry) {
	t.Helper()
	c.waitForMemorySnapshot(t, s.id)
	now := time.Now().UnixMilli()
	r, err := c.st.AcquireLease(s.ctx, store.LeaseRequest{SessionID: s.id, WorkerID: c.worker.PrincipalID, BootID: "test-boot",
		ConnID: "test-conn", Now: now, ExpiresAt: now + 10000, Local: true})
	must(t, err)
	f := store.Fence{SessionID: s.id, WorkerID: r.Lease.WorkerID, BootID: r.Lease.BootID, ConnID: r.Lease.ConnID, Epoch: r.Lease.Epoch, Now: now}
	_, err = c.st.AppendTranscript(s.ctx, f, store.TranscriptBatch{Subpath: subpath, BatchSeq: 1, Entries: entries},
		store.TranscriptQuota{MaxEntryBytes: store.MaxTranscriptPageBytes, MaxSessionBytes: store.DefaultMaxTranscriptBytes})
	must(t, err)
	_, err = c.st.ReleaseLease(s.ctx, f)
	must(t, err)
}
