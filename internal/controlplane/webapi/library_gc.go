package webapi

import (
	"context"
	"errors"
	"sync"
	"time"

	"github.com/EricWvi/circus/internal/objstore"
	"github.com/EricWvi/circus/internal/store"
)

type libraryKeyLocks struct {
	mu     sync.Mutex
	active map[store.LibraryObjectKey]*libraryKeyLock
}

type libraryKeyLock struct {
	held chan struct{}
	refs int
}

func (m *libraryKeyLocks) acquire(ctx context.Context, key store.LibraryObjectKey) (func(), error) {
	m.mu.Lock()
	lock := m.active[key]
	if lock == nil {
		lock = &libraryKeyLock{held: make(chan struct{}, 1)}
		m.active[key] = lock
	}
	lock.refs++
	m.mu.Unlock()

	release := func() {
		m.mu.Lock()
		defer m.mu.Unlock()
		lock.refs--
		if lock.refs == 0 {
			delete(m.active, key)
		}
	}
	select {
	case lock.held <- struct{}{}:
		return func() { <-lock.held; release() }, nil
	case <-ctx.Done():
		release()
		return nil, ctx.Err()
	}
}

// Sweep drains bounded batches until there is no work or the timer's
// sweep context expires. It never keeps SQLite locked during storage I/O.
func (l *Library) Sweep(ctx context.Context) error {
	const batch = 128
	now := l.cfg.Now()
	through := now.Add(-store.LibraryObjectGrace).UnixMilli()
	var sweepErr error
	backendErr := l.checkBackend(ctx)
	for ctx.Err() == nil {
		user, expiryErr := l.cfg.Store.ExpireLibraryUpload(ctx, now.UnixMilli())
		if user != "" && expiryErr == nil {
			l.cfg.StorageChanged(user)
		}
		purged, purgeErr := l.cfg.Store.PurgeLibraryItems(ctx, batch)
		if expiryErr != nil || purgeErr != nil {
			return errors.Join(sweepErr, backendErr, expiryErr, purgeErr)
		}
		var count int
		if backendErr == nil {
			unused, err := l.cfg.Store.ListUnusedLibraryObjects(ctx, through, batch)
			if err != nil {
				return errors.Join(sweepErr, err)
			}
			deletions, err := l.cfg.Store.ListLibraryObjectDeletions(ctx, now.UnixMilli(), batch)
			if err != nil {
				return errors.Join(sweepErr, err)
			}
			count = len(unused) + len(deletions)
			err = l.collectBatch(ctx, through, unused, deletions)
			if sweepErr == nil {
				sweepErr = err
			}
			// Failed deletes are deferred in the queue. Stop if no
			// metadata was ready and the remaining work is contended.
			if err != nil && count < batch && user == "" && purged == 0 {
				break
			}
		}
		if count == 0 && user == "" && purged == 0 {
			break
		}
	}
	return errors.Join(sweepErr, backendErr, ctx.Err())
}

func (l *Library) collectBatch(ctx context.Context, through int64, unused, deletions []store.LibraryObjectKey) error {
	// Eight workers keep remote request latency from blocking the sweep.
	// Limit the workers to the candidate count and release the group before
	// listing another batch.
	count := len(unused) + len(deletions)
	var group sync.WaitGroup
	var mu sync.Mutex
	var firstErr error
	next := 0
	for range min(8, count) {
		group.Go(func() {
			for ctx.Err() == nil {
				mu.Lock()
				i := next
				next++
				mu.Unlock()
				if i >= count {
					return
				}
				var err error
				if i < len(unused) {
					err = l.collectObject(ctx, unused[i], through, true)
				} else {
					err = l.collectObject(ctx, deletions[i-len(unused)], through, false)
				}
				if err != nil {
					mu.Lock()
					if firstErr == nil {
						firstErr = err
					}
					mu.Unlock()
				}
			}
		})
	}
	group.Wait()
	return firstErr
}

func (l *Library) collectObject(ctx context.Context, key store.LibraryObjectKey, through int64, queue bool) error {
	// An S3 timeout or another request holding the key must not stall the
	// whole sweep. A later sweep retries from the database.
	ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	unlock, err := l.keys.acquire(ctx, key)
	if err != nil {
		return err
	}
	defer unlock()

	if queue {
		if err := l.cfg.Store.QueueLibraryObjectDeletion(ctx, key, through); err != nil {
			return err
		}
	}
	pending, err := l.cfg.Store.HasLibraryObjectDeletion(ctx, key)
	if err != nil || !pending {
		return err
	}
	l.pinsMu.Lock()
	pinned := l.pins[key] != 0
	l.pinsMu.Unlock()
	// After the row is gone, no new download can pin this key. A stream
	// that took a snapshot earlier still holds its pins until it closes.
	if pinned {
		return l.cfg.Store.RetryLibraryObjectDeletion(ctx, key, l.cfg.Now().Add(time.Minute).UnixMilli())
	}
	if err := l.cfg.Objects.Delete(ctx, objstore.Key(key.UserID, key.SHA256)); err != nil {
		// If the request timed out, use the sweep's lifetime to record the
		// retry. The persisted record also covers crashes after row deletion.
		retry, cancel := context.WithTimeout(context.WithoutCancel(ctx), time.Second)
		defer cancel()
		return errors.Join(err, l.cfg.Store.RetryLibraryObjectDeletion(retry, key, l.cfg.Now().Add(time.Minute).UnixMilli()))
	}
	return l.cfg.Store.FinishLibraryObjectDeletion(ctx, key)
}
