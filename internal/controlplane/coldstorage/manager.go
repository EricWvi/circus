// Package coldstorage runs the daily session maintenance job. Each scheduled
// or catch-up run removes expired drafts, auto-archives eligible sessions, then moves idle transcripts
// between SQLite and object storage.
package coldstorage

import (
	"bytes"
	"context"
	"errors"
	"io"
	"log/slog"
	"sync"
	"time"

	"github.com/EricWvi/circus/internal/controlplane/sessions"
	"github.com/EricWvi/circus/internal/objstore"
	"github.com/EricWvi/circus/internal/store"
)

const (
	candidateBatch = 32
	restoreLimit   = 4
)

type Config struct {
	PackAfter  time.Duration `yaml:"pack_after"`
	ClearAfter time.Duration `yaml:"clear_after"`
}

func (c Config) Defaults() Config {
	if c.PackAfter == 0 {
		c.PackAfter = 14 * 24 * time.Hour
	}
	if c.ClearAfter == 0 {
		c.ClearAfter = 30 * 24 * time.Hour
	}
	return c
}

type Objects interface {
	NewObjectSpool(int64) (objstore.Spool, error)
	PublishObject(context.Context, store.LibraryObjectKey, int64, io.Reader, func() error) error
	OpenObject(context.Context, store.LibraryObjectKey) (io.ReadCloser, int64, error)
}

type Manager struct {
	st              store.Store
	objects         Objects
	transferStall   time.Duration
	cfg             Config
	now             func() time.Time
	log             *slog.Logger
	wake            chan struct{}
	changed         func(string)
	freed           func(string)
	deleteDraft     func(context.Context, string, int64) error
	filterTerminals func([]string) ([]string, func())
	archiveBus      sessions.Events
	archiveWaker    sessions.Waker
	wakeKeepalive   func()
}

func New(st store.Store, objects Objects, cfg Config, now func() time.Time, log *slog.Logger, changed, freed func(string)) *Manager {
	return &Manager{st: st, objects: objects, transferStall: time.Minute, cfg: cfg.Defaults(), now: now, log: log,
		wake: make(chan struct{}, 1), changed: changed, freed: freed}
}

// SetDraftDeletion connects the same guarded deletion path as DeleteSession.
func (m *Manager) SetDraftDeletion(remove func(context.Context, string, int64) error) {
	m.deleteDraft = remove
}

// SetTerminalFilter installs the gate for daily archive batches before startup.
func (m *Manager) SetTerminalFilter(filter func([]string) ([]string, func())) {
	m.filterTerminals = filter
}

// SetArchiveCacheEvents connects cache switch events before the daily scan starts.
func (m *Manager) SetArchiveCacheEvents(bus sessions.Events, waker sessions.Waker, wake func()) {
	m.archiveBus, m.archiveWaker, m.wakeKeepalive = bus, waker, wake
}

func (m *Manager) WakeRestores() {
	select {
	case m.wake <- struct{}{}:
	default:
	}
}

type DailyResult struct {
	Failed, Corrupt, Deferred int
}

func (m *Manager) RunDaily(ctx context.Context, watching func(string) bool) (result DailyResult, err error) {
	now := m.now()
	m.expireDrafts(ctx, now)
	m.autoArchive(ctx, now.UnixMilli(), watching)
	if err := m.drainPruning(ctx); err != nil {
		return result, err
	}

	for _, phase := range []struct {
		stage store.StorageStage
		age   time.Duration
		run   func(context.Context, store.ColdSession) error
	}{
		{store.StorageActive, m.cfg.PackAfter, m.pack},
		{store.StoragePacked, m.cfg.ClearAfter, m.clear},
	} {
		before := now.Add(-phase.age).UnixMilli()
		var after *store.SessionCursor
		for ctx.Err() == nil {
			rows, err := m.st.ListColdCandidates(ctx, phase.stage, before, after, candidateBatch)
			if err != nil {
				return result, err
			}
			for _, s := range rows {
				if ctx.Err() != nil {
					return result, ctx.Err()
				}
				if s.DailyRetryAt > m.now().UnixMilli() {
					result.Deferred++
					continue
				}
				if err := phase.run(ctx, s); err != nil && ctx.Err() == nil {
					if errors.Is(err, errCorrupt) {
						broken, markErr := m.markCorrupt(ctx, s, err)
						if markErr == nil {
							if broken {
								result.Corrupt++
							}
							continue
						}
						err = errors.Join(err, markErr)
					}
					result.Failed++
					m.log.WarnContext(ctx, "cold storage session skipped", "session_id", s.ID, "stage", s.Stage, "error", err)
					if retryErr := m.st.DeferColdCandidate(ctx, s, m.now().Add(time.Hour).UnixMilli()); retryErr != nil {
						return result, errors.Join(err, retryErr)
					}
				}
			}
			if len(rows) < candidateBatch {
				break
			}
			last := rows[len(rows)-1]
			after = &store.SessionCursor{LastActivityAt: last.LastActivityAt, ID: last.ID}
		}
	}
	before := now.Add(-m.cfg.ClearAfter).UnixMilli()
	for ctx.Err() == nil {
		user, err := m.st.ClearColdAttachmentBatch(ctx, before, m.now().UnixMilli())
		if err != nil {
			return result, err
		}
		if user == "" {
			break
		}
		m.freed(user)
	}
	return result, ctx.Err()
}

func (m *Manager) pack(ctx context.Context, s store.ColdSession) error {
	paths, err := m.st.ReadPackSubpaths(ctx, s.ID)
	if err != nil {
		return err
	}
	var count int64
	for _, path := range paths {
		count += path.LastSeq
	}
	return m.publish(ctx, s, count, func(enc *packEncoder) ([]store.PackSubpath, error) {
		var total int64
		for _, path := range paths {
			p := store.TranscriptPageRequest{Subpath: path.Subpath, Limit: store.ColdBatchRows, MaxBytes: store.ColdBatchBytes}
			for p.AfterSeq < path.LastSeq {
				rows, err := m.st.ReadPackEntries(ctx, s.ID, p)
				if err != nil {
					return nil, err
				}
				if len(rows) == 0 {
					return nil, errors.New("transcript changed during packing")
				}
				for _, row := range rows {
					if row.Seq != p.AfterSeq+1 || row.Seq > path.LastSeq {
						return nil, errors.New("transcript changed during packing")
					}
					if err := enc.entry(row); err != nil {
						return nil, err
					}
					total += store.TranscriptCharge(row.TranscriptEntry)
					p.AfterSeq = row.Seq
				}
			}
		}
		if total != s.TranscriptBytes {
			return nil, errors.New("transcript size changed during packing")
		}
		return paths, ctx.Err()
	}, func(key store.LibraryObjectKey, size int64, _ []store.PackSubpath) error {
		later := count > store.ColdBatchRows || s.TranscriptBytes > store.ColdBatchBytes
		ok, err := m.st.PackSession(ctx, s, key, size, m.now().UnixMilli(), later)
		if err != nil || !ok || !later {
			return err
		}
		s.Pack = key.SHA256
		return m.prune(ctx, s, false)
	})
}

// A process exit can leave physical rows from a committed pack, or from
// an abandoned restore. Each batch rechecks the pack and current restore.
func (m *Manager) drainPruning(ctx context.Context) error {
	for ctx.Err() == nil {
		rows, err := m.st.ListColdPruning(ctx, candidateBatch)
		if err != nil || len(rows) == 0 {
			return err
		}
		for _, s := range rows {
			if err := m.prune(ctx, s, false); err != nil {
				return err
			}
		}
	}
	return ctx.Err()
}

func (m *Manager) prune(ctx context.Context, s store.ColdSession, discardRestore bool) error {
	for ctx.Err() == nil {
		done, err := m.st.PruneSessionPack(ctx, s, discardRestore)
		if err != nil || done {
			return err
		}
	}
	return ctx.Err()
}

func (m *Manager) clear(ctx context.Context, s store.ColdSession) error {
	f, err := m.fetch(ctx, s)
	if err != nil {
		return err
	}
	defer f.Close()
	pack, err := readPack(ctx, f, s.TranscriptBytes)
	if err != nil {
		return err
	}
	defer pack.z.Close()

	clearedBytes := make(map[string]int64)
	var badEntries int
	return m.publish(ctx, s, pack.count, func(enc *packEncoder) ([]store.PackSubpath, error) {
		for range pack.count {
			if ctx.Err() != nil {
				return nil, ctx.Err()
			}
			e, err := pack.next()
			if err != nil {
				return nil, err
			}
			payload, bad := e.JSON, false
			switch {
			case s.Agent == store.AgentCodex && e.Subpath == codexRolloutSubpath:
				payload, bad = clearCodexRollout(e.JSON)
			case s.Agent != store.AgentCodex:
				payload, bad = ClearEntry(e.JSON)
			}
			if bad {
				badEntries++
			}
			e.JSON = payload
			clearedBytes[e.Subpath] += store.TranscriptCharge(e.TranscriptEntry)
			if err := enc.entry(e); err != nil {
				return nil, err
			}
		}
		paths, err := pack.finish(s.TranscriptBytes)
		for i := range paths {
			paths[i].Bytes = clearedBytes[paths[i].Subpath]
		}
		return paths, err
	}, func(key store.LibraryObjectKey, size int64, paths []store.PackSubpath) error {
		done, badEvents, err := m.clearEvents(ctx, s)
		if err != nil || !done {
			return err
		}
		ok, err := m.st.ClearSessionPack(ctx, s, key, size, m.now().UnixMilli(), paths)
		if err != nil || !ok {
			return err
		}
		if badEntries+badEvents > 0 {
			m.log.WarnContext(ctx, "cold storage skipped invalid JSON", "session_id", s.ID,
				"transcript_entries", badEntries, "view_events", badEvents)
		}
		m.freed(s.UserID)
		s.Pack = key.SHA256
		return m.prune(ctx, s, false)
	})
}

// View batches are guarded by the same snapshot as the pack swap. The
// session remains cold throughout. If work arrives, the swap is abandoned
// and the restore uses the existing pack. Already cleared view rows are safe.
func (m *Manager) clearEvents(ctx context.Context, s store.ColdSession) (bool, int, error) {
	f := store.EventFilter{SessionID: s.ID, Limit: store.MaxPageSize, MaxBytes: store.ColdBatchBytes / 2}
	var badCount int
	for f.AfterSeq < s.LastEventSeq {
		page, err := m.st.ReadEvents(ctx, f)
		if err != nil {
			return false, badCount, err
		}
		if len(page.Events) == 0 {
			break
		}
		events := make([]store.ColdEvent, 0, len(page.Events))
		batchBytes := 0
		for _, e := range page.Events {
			if e.Seq > s.LastEventSeq {
				return false, badCount, nil
			}
			f.AfterSeq = e.Seq
			if e.Truncated {
				continue
			}
			var payload []byte
			var bad bool
			switch {
			case s.Agent == store.AgentCodex:
				payload, bad = clearCodexView(e.Payload, e.Kind)
			case e.Kind == userEvent || e.Kind == permissionDenied || e.Kind == store.EventKindBgTaskOutput || e.Kind == bgTaskEnded:
				payload, bad = clearJSON(e.Payload, e.Kind)
			default:
				continue
			}
			if bad {
				badCount++
			}
			if bytes.Equal(payload, e.Payload) {
				continue
			}
			cost := len(payload) + len(e.Payload)
			if batchBytes+cost > store.ColdBatchBytes && len(events) > 0 {
				ok, err := m.st.RewriteColdView(ctx, s, events)
				if err != nil || !ok {
					return false, badCount, err
				}
				events = events[:0]
				batchBytes = 0
			}
			events = append(events, store.ColdEvent{Seq: e.Seq, OldBytes: len(e.Payload), Payload: payload})
			batchBytes += cost
		}
		if len(events) > 0 {
			ok, err := m.st.RewriteColdView(ctx, s, events)
			if err != nil || !ok {
				return false, badCount, err
			}
		}
	}
	return true, badCount, nil
}

func (m *Manager) markCorrupt(ctx context.Context, s store.ColdSession, cause error) (bool, error) {
	ok, err := m.st.BreakSessionPack(ctx, s, m.now().UnixMilli())
	if ok {
		m.log.ErrorContext(ctx, "session transcript pack is corrupt", "session_id", s.ID, "error", cause)
		m.changed(s.ID)
	}
	return ok, err
}

// RunRestores uses SQLite as its durable queue. In-memory work consists only
// of the active slots. Polling covers restart, dropped wakes and retry times.
func (m *Manager) RunRestores(ctx context.Context) {
	var group sync.WaitGroup
	defer group.Wait()
	group.Go(func() {
		if err := m.drainPruning(ctx); err != nil && ctx.Err() == nil {
			m.log.WarnContext(ctx, "interrupted cold transcript cleanup will retry", "error", err)
		}
	})
	tick := time.NewTicker(250 * time.Millisecond)
	defer tick.Stop()
	active := make(map[string]bool, restoreLimit)
	done := make(chan string, restoreLimit)
	for ctx.Err() == nil {
		if len(active) < restoreLimit {
			rows, err := m.st.ListSessionRestores(ctx, m.now().UnixMilli(), restoreLimit)
			if err != nil && ctx.Err() == nil {
				m.log.WarnContext(ctx, "list transcript restores", "error", err)
			}
			for _, s := range rows {
				if len(active) == restoreLimit {
					break
				}
				if active[s.ID] {
					continue
				}
				active[s.ID] = true
				group.Go(func() {
					m.tryRestore(ctx, s)
					done <- s.ID
				})
			}
		}
		select {
		case <-ctx.Done():
		case <-tick.C:
		case <-m.wake:
		case id := <-done:
			delete(active, id)
		}
	}
}

func (m *Manager) tryRestore(parent context.Context, s store.ColdSession) {
	err := m.restore(parent, s)
	if err == nil || parent.Err() != nil {
		return
	}
	if errors.Is(err, errCorrupt) {
		_, markErr := m.markCorrupt(parent, s, err)
		if markErr == nil {
			return
		}
		err = errors.Join(err, markErr)
	}
	delay := min(max(2*s.RestoreDelay, int64(1000)), int64(60_000))
	retryErr := m.st.RetrySessionPack(parent, s, m.now().UnixMilli()+delay, delay)
	m.log.WarnContext(parent, "transcript restore will retry", "session_id", s.ID, "retry_delay_ms", delay, "error", errors.Join(err, retryErr))
	if retryErr != nil {
		timer := time.NewTimer(time.Second)
		defer timer.Stop()
		select {
		case <-parent.Done():
		case <-timer.C:
		}
	}
}

func (m *Manager) restore(ctx context.Context, s store.ColdSession) error {
	f, err := m.fetch(ctx, s)
	if err != nil {
		return err
	}
	defer f.Close()
	pack, err := readPack(ctx, f, s.TranscriptBytes)
	if err != nil {
		return err
	}
	defer pack.z.Close()
	// Work can arrive after packing commits while its deletion batches
	// are still running. Drain those rows and any abandoned restore before
	// inserting, then publish the complete transcript in the final batch.
	if err := m.prune(ctx, s, true); err != nil {
		return err
	}
	completed := false
	defer func() {
		if !completed && ctx.Err() == nil {
			if err := m.prune(ctx, s, true); err != nil {
				m.log.WarnContext(ctx, "abandoned transcript restore cleanup deferred", "session_id", s.ID, "error", err)
			}
		}
	}()

	entries := make([]store.PackEntry, 0, store.ColdBatchRows)
	var size int64
	for range pack.count {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		e, err := pack.next()
		if err != nil {
			return err
		}
		charge := store.TranscriptCharge(e.TranscriptEntry)
		if len(entries) == cap(entries) || (len(entries) > 0 && size+charge > store.ColdBatchBytes) {
			ok, err := m.st.RestoreSessionPack(ctx, s, entries, nil, m.now().UnixMilli())
			if err != nil || !ok {
				return err
			}
			clear(entries)
			entries = entries[:0]
			size = 0
		}
		entries = append(entries, e)
		size += charge
	}
	paths, err := pack.finish(s.TranscriptBytes)
	if err != nil {
		return err
	}
	ok, err := m.st.RestoreSessionPack(ctx, s, entries, paths, m.now().UnixMilli())
	if ok {
		completed = true
		m.changed(s.ID)
	}
	return err
}
