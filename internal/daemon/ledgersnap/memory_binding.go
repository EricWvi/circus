package ledgersnap

import (
	"errors"
	"fmt"

	"github.com/EricWvi/circus/internal/daemon/workspace"
	"github.com/EricWvi/circus/internal/ledger/snapshot"
	"golang.org/x/sys/unix"
)

var errMemoryPathOwned = errors.New("the memory path is bound to another snapshot")

func memoryBindingName(path string) string { return snapshot.Hash(path) + ".memory-path" }

func readMemoryBinding(state *directory, name string) (string, error) {
	// ENOENT is a lookup miss only when the index entry itself was
	// absent. An entry that cannot be opened or verified is an error.
	var st unix.Stat_t
	if err := unix.Fstatat(state.fd(), name, &st, unix.AT_SYMLINK_NOFOLLOW); err != nil {
		return "", err
	}
	data, err := readSmall(state.File, name, 64)
	if err != nil {
		return "", fmt.Errorf("read memory path binding: %v", err)
	}
	key := string(data)
	if !snapshot.ValidHash(key) {
		return "", errors.New("invalid memory path binding")
	}
	return key, nil
}

// ensureMemoryBinding publishes the path-to-owner index durably before
// the owner record. A crash between the writes leaves a reservation that
// cannot authorize a read, and the same owner can finish it on retry.
func (c *call) ensureMemoryBinding() error {
	name := memoryBindingName(c.path)
	key, err := readMemoryBinding(c.state, name)
	if err == nil && key == c.id {
		return snapshot.SyncDir(c.state.fd())
	}
	if err != nil && !errors.Is(err, unix.ENOENT) {
		return err
	}

	pathLock, err := workspace.LockBeside(c.state.File, name)
	if err != nil {
		return err
	}
	defer pathLock.Release()
	key, err = readMemoryBinding(c.state, name)
	switch {
	case errors.Is(err, unix.ENOENT):
	case err != nil:
		return err
	case key == c.id:
		return snapshot.SyncDir(c.state.fd())
	default:
		// A dangling reservation can be reclaimed only with its owner's
		// lock, so it cannot be stolen between reservation and publication.
		other, err := workspace.LockBeside(c.state.File, key)
		if errors.Is(err, workspace.ErrLockBusy) {
			return errMemoryPathOwned
		}
		if err != nil {
			return err
		}
		defer other.Release()
		if _, err := readOwner(c.state, key+".owner"); err == nil {
			return errMemoryPathOwned
		} else if !errors.Is(err, unix.ENOENT) {
			return fmt.Errorf("check previous memory owner: %w", err)
		}
		if err := snapshot.SyncDir(c.state.fd()); err != nil {
			return err
		}
	}
	return writeRecord(c.state.File, name, []byte(c.id))
}

// removeOwnership keeps the path reservation until owner removal is
// durable. An interruption can leave a reservation that fails closed.
func (c *call) removeOwnership() error {
	var binding string
	if c.memory() {
		name := memoryBindingName(c.path)
		pathLock, err := workspace.LockBeside(c.state.File, name)
		if err != nil {
			return err
		}
		defer pathLock.Release()
		key, err := readMemoryBinding(c.state, name)
		if err != nil && !errors.Is(err, unix.ENOENT) {
			return err
		}
		if key == c.id {
			binding = name
		}
	}
	err := unix.Unlinkat(c.state.fd(), c.recordName(), 0)
	if err != nil && !errors.Is(err, unix.ENOENT) {
		return err
	}
	if err == nil || binding != "" {
		if err := snapshot.SyncDir(c.state.fd()); err != nil {
			return err
		}
	}
	if binding == "" {
		return nil
	}
	if err := unix.Unlinkat(c.state.fd(), binding, 0); err != nil {
		return err
	}
	return snapshot.SyncDir(c.state.fd())
}
