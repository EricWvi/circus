package ledger

import (
	"context"
	"fmt"
	"maps"
	"slices"

	"github.com/EricWvi/circus/internal/memoryfmt"
	"github.com/EricWvi/circus/internal/store"
	"github.com/go-git/go-git/v5/plumbing"
)

// EmptyTreeID is the SHA-1 Git empty tree used on the snapshot wire.
const EmptyTreeID = "4b825dc642cb6eb9a060e54bf8d69288fbee4904"

func (m *Manager) getChangeset(ctx context.Context, id string) (store.LedgerChangeset, error) {
	c, err := m.st.GetLedgerChangeset(ctx, id)
	if err == nil && c.Kind != m.kind {
		return store.LedgerChangeset{}, store.ErrNotFound
	}
	return c, err
}

func emptyReference(kind store.RepositoryKind) reference {
	if kind == store.MemoryKind {
		return reference{files: make(map[string]plumbing.Hash)}
	}
	return newReference(emptySnapshot())
}

func (m *Manager) emptyFiles(after string) []File {
	if m.kind == store.MemoryKind {
		return nil
	}
	return emptyFiles(after)
}

func (r *repository) conflicting(base, main, collected plumbing.Hash) bool {
	return base != main && (r.kind != store.MemoryKind || main != collected)
}

func (m *Manager) validate(ctx context.Context, r *repository, ref reference, changes []change) ([]Problem, map[string]string, error) {
	if m.kind == store.LedgerKind {
		problems, numbers := validateChanges(ref, changes)
		return problems, numbers, nil
	}
	files := maps.Clone(ref.files)
	contents := make(map[string][]byte, len(changes))
	for _, ch := range changes {
		if ch.deleted {
			delete(files, ch.path)
		} else {
			files[ch.path] = plumbing.ComputeHash(plumbing.BlobObject, ch.content)
			contents[ch.path] = ch.content
		}
	}
	problems, err := r.checkMemoryFiles(ctx, files, contents)
	return problems, nil, err
}

func memoryProblems(problems []memoryfmt.Problem) []Problem {
	var out []Problem
	for _, p := range problems {
		out = append(out, Problem{Path: p.Name, Message: p.Message})
	}
	return out
}

func (r *repository) checkMemoryFiles(ctx context.Context, files map[string]plumbing.Hash, contents map[string][]byte) ([]Problem, error) {
	list := make([]memoryfmt.File, 0, len(files))
	for _, p := range slices.Sorted(maps.Keys(files)) {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		data, ok := contents[p]
		if !ok {
			var err error
			data, err = r.blob(files[p], memoryfmt.MaxFileBytes, nil)
			if err != nil {
				return nil, fmt.Errorf("memory: read %q: %w", p, err)
			}
		}
		list = append(list, memoryfmt.File{Name: p, Content: data})
	}
	return memoryProblems(memoryfmt.CheckTree(list)), nil
}

func (r *repository) putFileTree(ctx context.Context, base map[string]plumbing.Hash, changes []change) (plumbing.Hash, error) {
	files := maps.Clone(base)
	for _, ch := range changes {
		if ch.deleted {
			delete(files, ch.path)
			continue
		}
		hash, err := r.putBlob(ch.content)
		if err != nil {
			return plumbing.ZeroHash, err
		}
		files[ch.path] = hash
	}
	list := make([]fileObject, 0, len(files))
	for p, h := range files {
		list = append(list, fileObject{path: p, hash: h})
	}
	sortedFiles(list)
	return r.writeTree(ctx, list, 0, nil)
}

// CommitMemory publishes the complete prepared memory tree on the main line.
func (m *Manager) CommitMemory(ctx context.Context, projectID string, files []memoryfmt.File, options CommitOptions) (string, error) {
	if m.kind != store.MemoryKind {
		return "", store.ErrInvalid
	}
	if ps := memoryfmt.CheckTree(files); len(ps) != 0 {
		return "", &ValidationError{Problems: memoryProblems(ps)}
	}
	message, err := commitMessage(options)
	if err != nil {
		return "", err
	}
	l, err := m.lockProject(ctx, projectID)
	if err != nil {
		return "", err
	}
	defer l.close()
	if l.r == nil {
		if err := l.createRepository(); err != nil {
			return "", err
		}
	}
	head, err := l.r.head()
	if err != nil {
		return "", err
	}
	changes := make([]change, 0, len(files))
	for _, f := range files {
		changes = append(changes, change{path: f.Name, content: f.Content})
	}
	tree, err := l.r.putFileTree(ctx, make(map[string]plumbing.Hash), changes)
	if err != nil {
		return "", err
	}
	return m.publish(ctx, projectID, publication{r: l.r, parent: head, fileTree: &tree, options: options, message: message})
}

// Head returns the current main-line commit, or empty before its first commit.
func (m *Manager) Head(ctx context.Context, projectID string) (string, error) {
	if err := m.CheckProject(ctx, projectID); err != nil {
		return "", err
	}
	release, err := m.acquire(ctx, projectID)
	if err != nil {
		return "", err
	}
	defer release()
	r, err := m.open(m.repoPath(projectID))
	if err != nil || r == nil {
		return "", err
	}
	defer r.storage.Close()
	head, err := r.head()
	return commitID(head), err
}

func changesetMessage(c store.LedgerChangeset) string {
	message := "Merge changeset " + c.ID
	if c.Kind == store.MemoryKind && c.SessionID != "" {
		message += "\n\nCircus-Session: " + c.SessionID
	}
	return message
}
