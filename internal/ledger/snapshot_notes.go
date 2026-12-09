package ledger

import (
	"context"
	"maps"
	"path"
	"slices"
	"strconv"
	"strings"

	"github.com/EricWvi/circus/internal/store"
	"github.com/go-git/go-git/v5/plumbing"
	"github.com/go-git/go-git/v5/plumbing/filemode"
	"github.com/go-git/go-git/v5/plumbing/object"
)

func decisionIdentity(p string, numbers map[string]uint32) (uint32, bool) {
	name, _, ok := strings.Cut(path.Base(p), "-")
	if !ok || !strings.HasPrefix(name, "D") {
		return 0, false
	}
	if letters, temporary := strings.CutPrefix(name, temporaryPrefix); temporary {
		n, assigned := numbers[letters]
		return n, assigned
	}
	n, err := strconv.ParseUint(name[1:], 10, 32)
	return uint32(n), err == nil
}

func changeKey(kind store.RepositoryKind, p string, numbers map[string]uint32) string {
	if kind == store.LedgerKind {
		if n, ok := decisionIdentity(p, numbers); ok {
			return numberName(n)
		}
		if letters, ok := nameLetters(p); ok {
			return temporaryPrefix + letters
		}
	}
	return p
}

type noteFile struct {
	path string
	blob plumbing.Hash
}

func noteFiles(kind store.RepositoryKind, files map[string]plumbing.Hash, numbers map[string]uint32, renamed map[string]string) map[string]noteFile {
	out := make(map[string]noteFile, len(files))
	for _, p := range slices.Sorted(maps.Keys(files)) {
		if kind == store.LedgerKind && !decisionFile(p) {
			continue
		}
		key := changeKey(kind, p, numbers)
		if q, moved := renamed[p]; moved {
			key = changeKey(kind, q, nil)
		}
		out[key] = noteFile{path: p, blob: files[p]}
	}
	return out
}

func (m *Manager) snapshotNoteEntries(r *repository, before, after map[string]plumbing.Hash, contents map[string][]byte, plan RebasePlan) (store.SnapshotChanges, error) {
	var changes store.SnapshotChanges
	old := noteFiles(m.kind, before, plan.Numbers, plan.Renamed)
	current := noteFiles(m.kind, after, nil, nil)
	for key, file := range current {
		if old[key] == file {
			continue
		}
		action := "added"
		if _, ok := old[key]; ok {
			action = "modified"
		}
		entry := store.SnapshotFileChange{Path: file.path, Action: action}
		if m.kind == store.LedgerKind {
			data, ok := contents[file.path]
			if !ok {
				var err error
				data, err = r.mainFile(file.path, file.blob, true)
				if err != nil {
					return changes, err
				}
			}
			entry.Number = key
			if d, _, err := parse(data, true); err == nil {
				entry.Title = d.Title
			}
		}
		changes.Files = append(changes.Files, entry)
	}
	if m.kind == store.MemoryKind {
		for p := range old {
			if _, exists := current[p]; !exists {
				changes.Files = append(changes.Files, store.SnapshotFileChange{Path: p, Action: "removed"})
			}
		}
	}
	changes.Bound(m.kind)
	return changes, nil
}

// attributeSnapshotNotes walks immutable published objects without holding
// the project's publication lock.
func (m *Manager) attributeSnapshotNotes(ctx context.Context, projectID, previous, view string, changes store.SnapshotChanges) (store.SnapshotChanges, error) {
	if len(changes.Files) == 0 {
		return changes, nil
	}
	r, err := m.open(m.repoPath(projectID))
	if err != nil {
		return changes, err
	}
	if r == nil {
		return changes, store.ErrNotFound
	}
	defer r.storage.Close()

	var history []*object.Commit
	ids := make(map[string]bool)
	for h := plumbing.NewHash(view); !h.IsZero() && h != plumbing.NewHash(previous); {
		if len(history) == store.SnapshotSourceLimit {
			changes.Commits = store.SnapshotSourceLimit + 1
			for i := range changes.Files {
				changes.Files[i].Sources = []string{store.SeveralSnapshotSources}
			}
			return changes, nil
		}
		if err := ctx.Err(); err != nil {
			return changes, err
		}
		c, err := r.commit(h)
		if err != nil {
			return changes, err
		}
		history = append(history, c)
		if id := sessionTrailer(c.Message); id != "" {
			ids[id] = true
		}
		h = plumbing.ZeroHash
		if len(c.ParentHashes) != 0 {
			h = c.ParentHashes[0]
		}
	}
	changes.Commits = len(history)
	names := make(map[string]string)
	for batch := range slices.Chunk(slices.Collect(maps.Keys(ids)), store.MaxSessionBatch) {
		sessions, err := m.st.GetSessions(ctx, batch, m.now().UnixMilli())
		if err != nil {
			return changes, err
		}
		for _, s := range sessions {
			if s.ProjectID == projectID {
				names[s.ID] = s.Name
			}
		}
	}
	source := func(c *object.Commit) string {
		if _, imported := commitTrailer(c.Message, "Circus-Memory-Import"); imported {
			return "a memory import"
		}
		if name := names[sessionTrailer(c.Message)]; name != "" {
			return name
		}
		return c.Author.Name
	}
	wanted := make(map[string]bool, len(changes.Files))
	dirs := make(map[string]bool)
	for _, e := range changes.Files {
		wanted[changeKey(m.kind, e.Path, nil)] = true
		if m.kind == store.MemoryKind {
			for dir := path.Dir(e.Path); dir != "."; dir = path.Dir(dir) {
				dirs[dir] = true
			}
		}
	}
	wantsDirectory := func(p string) bool {
		// Ledger identities can move to any directory.
		return m.kind == store.LedgerKind || dirs[p]
	}
	sources := make(map[string][]string)
	for i, c := range history {
		var parentTree plumbing.Hash
		if i+1 < len(history) {
			parentTree = history[i+1].TreeHash
		} else if len(c.ParentHashes) != 0 {
			parent, err := r.commit(c.ParentHashes[0])
			if err != nil {
				return changes, err
			}
			parentTree = parent.TreeHash
		}
		name := source(c)
		err := r.diffSnapshotTree(ctx, parentTree, c.TreeHash, "", wantsDirectory, func(p string) {
			key := changeKey(m.kind, p, nil)
			if wanted[key] && !slices.Contains(sources[key], name) {
				sources[key] = append(sources[key], name)
			}
		})
		if err != nil {
			return changes, err
		}
	}
	for i, e := range changes.Files {
		changes.Files[i].Sources = sources[changeKey(m.kind, e.Path, nil)]
		if len(changes.Files[i].Sources) == 0 && len(history) != 0 {
			// The merge may install an unchanged main-line resolution or
			// rewrite a reference in one of the session's later edits.
			changes.Files[i].Sources = []string{source(history[0])}
		}
	}
	return changes, nil
}

// diffSnapshotTree skips identical subtrees and reports changed file
// paths. The caller tracks just the decision identities or memory paths
// in the bounded note, without reading file contents or materializing
// complete historical snapshots.
func (r *repository) diffSnapshotTree(ctx context.Context, before, after plumbing.Hash, prefix string, wantsDirectory func(string) bool, visit func(string)) error {
	if before == after {
		return nil
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	entries := func(h plumbing.Hash) ([]object.TreeEntry, error) {
		if h.IsZero() {
			return nil, nil
		}
		t, err := r.tree(h)
		if err != nil {
			return nil, err
		}
		return t.Entries, nil
	}
	old, err := entries(before)
	if err != nil {
		return err
	}
	next, err := entries(after)
	if err != nil {
		return err
	}
	first := make(map[string]object.TreeEntry, len(old))
	for _, entry := range old {
		first[entry.Name] = entry
	}
	changed := func(p string, old, next object.TreeEntry) error {
		if old == next {
			return nil
		}
		var left, right plumbing.Hash
		if old.Mode == filemode.Dir {
			left = old.Hash
		}
		if next.Mode == filemode.Dir {
			right = next.Hash
		}
		if old.Mode == filemode.Regular || next.Mode == filemode.Regular {
			visit(p)
		}
		if left != right && wantsDirectory(p) {
			return r.diffSnapshotTree(ctx, left, right, p+"/", wantsDirectory, visit)
		}
		return nil
	}
	for _, entry := range next {
		if err := changed(prefix+entry.Name, first[entry.Name], entry); err != nil {
			return err
		}
		delete(first, entry.Name)
	}
	for _, entry := range first {
		if err := changed(prefix+entry.Name, entry, object.TreeEntry{}); err != nil {
			return err
		}
	}
	return nil
}
