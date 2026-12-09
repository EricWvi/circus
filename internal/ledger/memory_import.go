package ledger

import (
	"bytes"
	"context"
	"strings"

	"github.com/EricWvi/circus/internal/memoryfmt"
	"github.com/EricWvi/circus/internal/store"
)

// MemoryImportState describes the target main line for an import. Index is
// set only when an empty target already has a MEMORY.md to retain.
type MemoryImportState struct {
	Head  string
	Empty bool
	Index *memoryfmt.File
}

// MemoryImportState reads the head and its empty-memory state together.
func (m *Manager) MemoryImportState(ctx context.Context, projectID string) (state MemoryImportState, err error) {
	err = m.readMemory(ctx, projectID, func(r *repository) error {
		state, err = memoryImportState(ctx, r)
		return err
	})
	return state, err
}

// PublishMemoryImport prepares and publishes a complete replacement tree
// with the project's repository lock held. A nil tree declines to publish.
func (m *Manager) PublishMemoryImport(ctx context.Context, projectID string, options CommitOptions,
	prepare func(MemoryImportState) ([]memoryfmt.File, error),
) (string, error) {
	if m.kind != store.MemoryKind {
		return "", store.ErrInvalid
	}
	// The source path can take a full native path's length even before
	// quoting. This commit has no Ledger index entry to store its summary.
	// Git reserves ASCII angle brackets for the email address.
	options.Author = strings.NewReplacer("<", "＜", ">", "＞").Replace(options.Author)
	message, err := checkedCommitMessage(options, maxMessageBytes)
	if err != nil {
		return "", err
	}
	l, err := m.lockProject(ctx, projectID)
	if err != nil {
		return "", err
	}
	defer l.close()
	state, err := memoryImportState(ctx, l.r)
	if err != nil {
		return "", err
	}
	files, err := prepare(state)
	if err != nil || files == nil {
		return "", err
	}
	if !state.Empty || len(files) == 0 {
		return "", store.ErrInvalid
	}
	if ps := memoryfmt.CheckTree(files); len(ps) != 0 {
		return "", &ValidationError{Problems: memoryProblems(ps)}
	}
	return m.commitMemoryLocked(ctx, l, files, options, message)
}

func memoryImportState(ctx context.Context, r *repository) (MemoryImportState, error) {
	if r == nil {
		return MemoryImportState{Empty: true}, nil
	}
	head, err := r.head()
	if err != nil {
		return MemoryImportState{}, err
	}
	state := MemoryImportState{Head: commitID(head)}
	files, err := r.commitFiles(ctx, head, true)
	if err != nil {
		return state, err
	}
	if len(files) == 0 {
		state.Empty = true
	} else if hash, ok := files[memoryfmt.Index]; ok && len(files) == 1 {
		content, err := r.blob(hash, memoryfmt.MaxFileBytes, nil)
		if err != nil {
			return state, err
		}
		state.Empty = memoryIndexEmpty(content)
		if state.Empty {
			state.Index = &memoryfmt.File{Name: memoryfmt.Index, Content: content}
		}
	}
	return state, nil
}

func memoryIndexEmpty(content []byte) bool {
	for _, line := range bytes.FieldsFunc(content, func(r rune) bool { return r == '\r' || r == '\n' }) {
		line = bytes.TrimSpace(line)
		if len(line) != 0 && line[0] != '#' {
			return false
		}
	}
	return true
}
