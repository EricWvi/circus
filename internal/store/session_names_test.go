package store

import (
	"errors"
	"testing"
)

func TestSessionNamesAvoidReservedSnapshotEntries(t *testing.T) {
	for _, name := range []string{"worktrees", "tmp", "local", "library", "attachments", ".snapshot-staging", ".agent"} {
		if err := CheckSessionName(name); !errors.Is(err, ErrInvalid) {
			t.Errorf("accepted reserved name %q: %v", name, err)
		}
	}
	for _, name := range []string{"local-notes", "tmp-work", DrawSessionName()} {
		if err := CheckSessionName(name); err != nil {
			t.Errorf("valid name %q: %v", name, err)
		}
	}
}
