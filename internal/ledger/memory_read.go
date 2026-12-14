package ledger

import (
	"context"
	"encoding/base64"
	"errors"
	"maps"
	"slices"
	"strings"
	"unicode/utf8"

	"github.com/EricWvi/circus/internal/memoryfmt"
	"github.com/EricWvi/circus/internal/store"
	"github.com/go-git/go-git/v5/plumbing"
	"github.com/go-git/go-git/v5/plumbing/object"
	"gopkg.in/yaml.v3"
)

type MemoryFile struct {
	Path                    string
	Size                    uint64
	Name, Description, Type *string
	UpdatedAt               int64
	SessionID               string
}

type MemoryCommit struct {
	ID, SessionID, Author, Summary string
	CommittedAt                    int64
	ChangedPaths                   []string
}

func (m *Manager) readMemory(ctx context.Context, projectID string, read func(*repository) error) error {
	if m.kind != store.MemoryKind {
		return store.ErrInvalid
	}
	if err := m.CheckProject(ctx, projectID); err != nil {
		return err
	}
	release, err := m.acquire(ctx, projectID)
	if err != nil {
		return err
	}
	defer release()
	r, err := m.open(m.repoPath(projectID))
	if err != nil {
		return err
	}
	if r != nil {
		defer r.storage.Close()
	}
	return read(r)
}

func (m *Manager) ListMemoryFiles(ctx context.Context, projectID string) (head string, files []MemoryFile, err error) {
	err = m.readMemory(ctx, projectID, func(r *repository) error {
		if r == nil {
			return nil
		}
		h, err := r.head()
		if err != nil || h.IsZero() {
			return err
		}
		current, err := r.commit(h)
		if err != nil {
			return err
		}
		head = h.String()
		hashes, err := r.commitFiles(ctx, h, false)
		if err != nil {
			return err
		}
		paths := slices.Sorted(maps.Keys(hashes))
		if i := slices.Index(paths, memoryfmt.Index); i > 0 {
			copy(paths[1:i+1], paths[:i])
			paths[0] = memoryfmt.Index
		}
		unresolved := make(map[string]int, len(paths))
		for _, p := range paths {
			data, err := r.blob(hashes[p], memoryfmt.MaxFileBytes, nil)
			if err != nil {
				return err
			}
			name, desc, kind := memoryFrontMatter(string(data))
			unresolved[p] = len(files)
			files = append(files, MemoryFile{Path: p, Size: uint64(len(data)), Name: name, Description: desc, Type: kind})
		}
		for n := 0; n < 1000 && len(unresolved) > 0; n++ {
			parent, previous, err := r.memoryParent(ctx, current)
			if err != nil {
				return err
			}
			for p, i := range unresolved {
				if previous[p] != hashes[p] {
					files[i].UpdatedAt = current.Committer.When.UnixMilli()
					files[i].SessionID = sessionTrailer(current.Message)
					delete(unresolved, p)
				}
			}
			current, hashes = parent, previous
		}
		return nil
	})
	return head, files, err
}

func (m *Manager) GetMemoryFile(ctx context.Context, projectID, path, commit string) (read string, content []byte, err error) {
	err = m.readMemory(ctx, projectID, func(r *repository) error {
		if r == nil || commit != "" && !store.IsLedgerCommitID(commit) {
			return store.ErrNotFound
		}
		c, err := r.mainCommit(ctx, commit)
		if err != nil {
			return err
		}
		files, err := r.commitFiles(ctx, c.Hash, false)
		if err != nil {
			return err
		}
		h, ok := files[path]
		if !ok {
			return store.ErrNotFound
		}
		read = c.Hash.String()
		content, err = r.blob(h, memoryfmt.MaxFileBytes, nil)
		return err
	})
	return read, content, err
}

var ErrMemoryHistoryCursor = errors.New("invalid memory history page token")

// ListMemoryHistory accepts a cursor only on the project's current first-parent
// line. That commit pins the rest of the traversal even as main advances.
func (m *Manager) ListMemoryHistory(ctx context.Context, projectID, token string, limit int) (entries []MemoryCommit, next string, err error) {
	var start string
	if token != "" {
		if len(token) > 384 {
			return nil, "", ErrMemoryHistoryCursor
		}
		raw, err := base64.RawURLEncoding.Strict().DecodeString(token)
		if err != nil {
			return nil, "", ErrMemoryHistoryCursor
		}
		project, commit, ok := strings.Cut(string(raw), "\x00")
		if !ok || project != projectID || !store.IsLedgerCommitID(commit) {
			return nil, "", ErrMemoryHistoryCursor
		}
		start = commit
	}
	err = m.readMemory(ctx, projectID, func(r *repository) error {
		if r == nil {
			if token != "" {
				return ErrMemoryHistoryCursor
			}
			return nil
		}
		c, err := r.mainCommit(ctx, start)
		if errors.Is(err, store.ErrNotFound) {
			if token != "" {
				return ErrMemoryHistoryCursor
			}
			return nil
		}
		if err != nil {
			return err
		}
		files, err := r.memoryHashes(ctx, c)
		if err != nil {
			return err
		}
		for c != nil && len(entries) < limit {
			parent, previous, err := r.memoryParent(ctx, c)
			if err != nil {
				return err
			}
			entries = append(entries, MemoryCommit{ID: c.Hash.String(), CommittedAt: c.Committer.When.UnixMilli(),
				SessionID: sessionTrailer(c.Message), Author: c.Author.Name, Summary: summary(c.Message), ChangedPaths: diff(previous, files)})
			c, files = parent, previous
		}
		if c != nil {
			next = base64.RawURLEncoding.EncodeToString([]byte(projectID + "\x00" + c.Hash.String()))
		}
		return nil
	})
	return entries, next, err
}

func (r *repository) firstParent(ctx context.Context, c *object.Commit) (*object.Commit, error) {
	if err := ctx.Err(); err != nil || len(c.ParentHashes) == 0 {
		return nil, err
	}
	return r.commit(c.ParentHashes[0])
}

func (r *repository) memoryParent(ctx context.Context, c *object.Commit) (*object.Commit, map[string]plumbing.Hash, error) {
	p, err := r.firstParent(ctx, c)
	if err != nil || p == nil {
		return p, nil, err
	}
	files, err := r.memoryHashes(ctx, p)
	return p, files, err
}

func (r *repository) memoryHashes(ctx context.Context, c *object.Commit) (map[string]plumbing.Hash, error) {
	files := make(map[string]plumbing.Hash)
	err := r.walkFiles(ctx, c.TreeHash, "", func(f fileObject) error {
		if len(files) >= memoryfmt.MaxFiles || !memoryfmt.ValidName(f.path) {
			return store.ErrInvalid
		}
		files[f.path] = f.hash
		return nil
	})
	return files, err
}

func sessionTrailer(message string) string {
	id, _ := commitTrailer(message, "Circus-Session")
	if store.CheckID("session id", id) == nil {
		return id
	}
	return ""
}

func memoryFrontMatter(text string) (name, description, kind *string) {
	first, rest, ok := strings.Cut(strings.TrimPrefix(text, "\ufeff"), "\n")
	if !ok || strings.TrimSuffix(first, "\r") != "---" {
		return nil, nil, nil
	}
	offset := 0
	for line := range strings.SplitSeq(rest, "\n") {
		marker := strings.TrimSuffix(line, "\r")
		if marker == "---" || marker == "..." {
			var data yaml.Node
			if err := yaml.Unmarshal([]byte(rest[:offset]), &data); err != nil || len(data.Content) != 1 {
				return nil, nil, nil
			}
			root := data.Content[0]
			if root.Kind != yaml.MappingNode {
				return nil, nil, nil
			}
			fields, ok := stringFields(root)
			if !ok {
				return nil, nil, nil
			}
			// Claude Code writes the type under metadata; a top-level type
			// is the fallback.
			kind = fields["type"]
			if metadata := mappingValue(root, "metadata"); metadata != nil {
				if nested, ok := stringFields(metadata); ok && nested["type"] != nil {
					kind = nested["type"]
				}
			}
			return fields["name"], fields["description"], kind
		}
		offset += len(line) + 1
	}
	return nil, nil, nil
}

// stringFields returns the mapping's UTF-8 string scalar values by key;
// it fails when a key repeats.
func stringFields(mapping *yaml.Node) (map[string]*string, bool) {
	fields := make(map[string]*string)
	seen := make(map[string]bool)
	for i := 0; i+1 < len(mapping.Content); i += 2 {
		key, value := mapping.Content[i], mapping.Content[i+1]
		if key.Kind != yaml.ScalarNode || key.ShortTag() != "!!str" {
			continue
		}
		if seen[key.Value] {
			return nil, false
		}
		seen[key.Value] = true
		if value.Kind == yaml.ScalarNode && value.ShortTag() == "!!str" && utf8.ValidString(value.Value) {
			fields[key.Value] = &value.Value
		}
	}
	return fields, true
}

// mappingValue returns the mapping stored under key, or nil.
func mappingValue(mapping *yaml.Node, key string) *yaml.Node {
	for i := 0; i+1 < len(mapping.Content); i += 2 {
		k, v := mapping.Content[i], mapping.Content[i+1]
		if k.Kind == yaml.ScalarNode && k.ShortTag() == "!!str" && k.Value == key && v.Kind == yaml.MappingNode {
			return v
		}
	}
	return nil
}
