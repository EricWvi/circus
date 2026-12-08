package ledgersnap

import (
	"context"
	"errors"
	"io"
	"os"
	"strings"
	"sync"
	"time"

	"github.com/EricWvi/circus/internal/daemon/workspace"
	"github.com/EricWvi/circus/internal/ledger/snapshot"
	"golang.org/x/sys/unix"
)

const (
	cleanupEntries = 1024
	cleanupTime    = 2 * time.Second
)

type stagingCleanup struct {
	cancel context.CancelFunc
	done   chan struct{}
	mu     sync.Mutex
	cursor *os.File // Open directory stream, resumed on the next tick.
	next   string   // Owner found at the end of the previous budget.
}

// StartBackground ties one maintenance loop to the dispatcher that owns
// the snapshot tools. File operations here never take a snapshot call slot.
func (t *prepareTool) StartBackground() {
	ctx, cancel := context.WithCancel(context.Background())
	s := t.s
	s.cleanup.cancel = cancel
	s.cleanup.done = make(chan struct{})
	go func() {
		defer close(s.cleanup.done)
		defer s.closeCleanupCursor()
		timer := time.NewTimer(StagingTTL)
		defer timer.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-timer.C:
				run, cancel := context.WithTimeout(ctx, cleanupTime)
				s.cleanupBatch(run, cleanupEntries)
				cancel()
				timer.Reset(StagingTTL)
			}
		}
	}()
}

// Shutdown stops the maintenance loop and closes its directory cursor.
func (t *prepareTool) Shutdown(ctx context.Context) error {
	s := t.s
	if s.cleanup.cancel == nil {
		return nil
	}
	s.cleanup.cancel()
	select {
	case <-s.cleanup.done:
		return nil
	case <-ctx.Done():
		return ctx.Err()
	}
}

func (s *Service) closeCleanupCursor() {
	s.cleanup.mu.Lock()
	defer s.cleanup.mu.Unlock()
	s.cleanup.resetCursor()
}

func (c *stagingCleanup) resetCursor() {
	if c.cursor != nil {
		_ = c.cursor.Close()
		c.cursor = nil
	}
	c.next = ""
}

func (s *Service) cleanupBatch(ctx context.Context, remaining int) {
	s.cleanup.mu.Lock()
	defer s.cleanup.mu.Unlock()
	path, f := s.statePath()
	if f != nil || ctx.Err() != nil {
		return
	}
	state, err := openAbsolute(path, nil)
	if err != nil {
		s.cleanup.resetCursor()
		return
	}
	defer closeChain(state)
	if s.cleanup.cursor != nil {
		got, err := s.cleanup.cursor.Stat()
		want, statErr := state.Stat()
		if err != nil || statErr != nil || !os.SameFile(got, want) {
			s.cleanup.resetCursor()
		}
	}
	if s.cleanup.cursor == nil {
		fd, err := unix.Openat(state.fd(), ".", dirFlags, 0)
		if err != nil {
			return
		}
		s.cleanup.cursor = os.NewFile(uintptr(fd), state.Name())
	}
	if s.cleanup.next != "" && remaining > 0 && ctx.Err() == nil {
		name := s.cleanup.next
		s.cleanup.next = ""
		s.expireOwnedStage(ctx, state, name, &remaining)
	}
	for remaining > 0 && ctx.Err() == nil {
		names, err := s.cleanup.cursor.Readdirnames(1)
		if len(names) != 0 {
			remaining--
			if remaining == 0 || ctx.Err() != nil {
				s.cleanup.next = names[0]
				return
			}
			s.expireOwnedStage(ctx, state, names[0], &remaining)
		}
		if err != nil || len(names) == 0 {
			s.cleanup.resetCursor()
			if err != nil && !errors.Is(err, io.EOF) {
				s.opts.Logger.Warn("scan snapshot ownership", "error", err)
			}
			return
		}
	}
}

func (s *Service) expireOwnedStage(ctx context.Context, state *directory, name string, remaining *int) {
	key, ok := strings.CutSuffix(name, ".owner")
	if !ok || !snapshot.ValidHash(key) || *remaining == 0 || ctx.Err() != nil {
		return
	}
	lock, err := workspace.LockBeside(state.File, key)
	if err != nil {
		return
	}
	defer lock.Release()
	o, err := readOwner(state, name)
	if err != nil || o.StageName == "" {
		return
	}
	c := &call{s: s, locator: o.Locator, id: key, path: o.Locator.path(), state: state, owner: o}
	defer c.closeLayout()
	if f := c.openLayout(); f != nil {
		return
	}
	if f := c.openStage(); f != nil {
		return
	}
	if c.stage == nil && time.Since(o.StageSince) < StagingTTL {
		return
	}
	if c.stage != nil {
		info, err := c.stage.Stat()
		if err != nil || time.Since(info.ModTime()) < StagingTTL {
			return
		}
		if o.Recovery {
			var st unix.Stat_t
			if err := unix.Fstatat(c.stage.fd(), asideName, &st, unix.AT_SYMLINK_NOFOLLOW); !errors.Is(err, unix.ENOENT) {
				return // Keep possible uncollected data, even for a missing target.
			}
		}
		if f := c.checkStageChildren(); f != nil {
			return
		}
		if err := c.removeExpiredStage(ctx, remaining); err != nil {
			if !errors.Is(err, workspace.ErrRemovalBudget) && ctx.Err() == nil {
				s.opts.Logger.Warn("remove expired snapshot staging", "session_id", c.SessionID, "error", err)
			}
			return
		}
	}
	o.StageName, o.StageSince, o.Stage, o.Recovery = "", time.Time{}, persistentIdentity{}, false
	if !o.Pending {
		o.TreeName, o.Tree = "", persistentIdentity{}
	}
	// A pending tree may have been installed and moved out of view. Keep
	// its ownership proof, candidate and published manifest for retry.
	if err := c.saveOwner(o); err != nil {
		s.opts.Logger.Warn("clear expired staging ownership", "session_id", c.SessionID, "error", err)
	}
}

func (c *call) removeExpiredStage(ctx context.Context, remaining *int) error {
	if err := c.stage.revalidate(); err != nil {
		return err
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	// Invalidate the chunk sequence before a partial deletion can leave
	// one of its trees or path records missing.
	if err := snapshot.CheckMount(c.stage.fd(), c.stage.fd(), chunkStateName); err == nil {
		*remaining--
		if err := unix.Unlinkat(c.stage.fd(), chunkStateName, 0); err != nil && !errors.Is(err, unix.ENOENT) {
			return err
		}
		if err := snapshot.SyncDir(c.stage.fd()); err != nil {
			return err
		}
	} else if !errors.Is(err, unix.ENOENT) {
		return err
	}
	if err := workspace.RemovePinnedTreeLimited(ctx, c.staging.fd(), c.stage.File, c.stage.name, remaining); err != nil {
		return err
	}
	return snapshot.SyncDir(c.staging.fd())
}
