package ledgersnap

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"time"

	"github.com/EricWvi/circus/internal/daemon/workspace"
)

// OpenMemorySnapshot looks up a locator-form path and returns a pinned,
// owned memory directory. A nil file and nil error mean no path binding
// exists. The caller closes a returned file.
func (s *Service) OpenMemorySnapshot(ctx context.Context, path string) (*os.File, error) {
	session := filepath.Dir(path)
	name := filepath.Base(session)
	if filepath.Base(path) != "memory" || filepath.Base(filepath.Dir(session)) != ".circus" ||
		len(name) > 48 || !sessionNamePattern.MatchString(name) {
		return nil, nil
	}
	statePath, f := s.statePath()
	if f != nil {
		return nil, fmt.Errorf("snapshot ownership could not be verified: %s", f.detail)
	}
	state, err := openAbsolute(statePath, nil)
	if errors.Is(err, os.ErrNotExist) {
		return nil, nil
	}
	if err != nil {
		return nil, fmt.Errorf("snapshot ownership could not be verified: %w", err)
	}
	defer closeChain(state)

	key, err := readMemoryBinding(state, memoryBindingName(path))
	if errors.Is(err, os.ErrNotExist) {
		return nil, nil
	}
	if err != nil {
		return nil, fmt.Errorf("snapshot ownership could not be verified: %w", err)
	}
	wait, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	lock, err := workspace.LockSharedBeside(wait, state.File, key)
	if err != nil {
		return nil, fmt.Errorf("snapshot ownership could not be verified: wait for snapshot lock: %w", err)
	}
	defer lock.Release()

	o, err := readOwner(state, key+".owner")
	if err != nil {
		return nil, fmt.Errorf("snapshot ownership could not be verified: %w", err)
	}
	if !o.Locator.memory() || o.Locator.path() != path {
		return nil, fmt.Errorf("snapshot ownership could not be verified: binding does not match %q", path)
	}
	c := &call{s: s, locator: o.Locator, id: key, path: path, state: state, owner: o}
	defer c.closeLayout()
	if f := c.openLayout(); f != nil {
		return nil, fmt.Errorf("snapshot ownership could not be verified: %s", f.detail)
	}
	if c.target == nil {
		return nil, fmt.Errorf("snapshot ownership could not be verified: memory snapshot %q is missing", path)
	}
	if f := c.verifyTarget(); f != nil {
		return nil, fmt.Errorf("snapshot ownership could not be verified: %s", f.detail)
	}
	dir := c.target.File
	c.target = nil
	return dir, nil
}
