package ledger

import (
	"maps"
	"slices"

	"github.com/go-git/go-git/v5/plumbing"
)

// resolutionFiles compares resolved decisions by number after applying the
// same temporary reference rewriting and rendering used for publication.
func (r *repository) resolutionFiles(collected map[string]plumbing.Hash, base, main reference, merged []preparedDecision,
	resolved []string, numbers map[string]uint32) ([]string, error) {
	affected := make(map[uint32]bool)
	paths := make(map[string]bool)
	identity := func(p string, hash plumbing.Hash) (Decision, bool, error) {
		if hash.IsZero() || p == indexName {
			return Decision{}, false, nil
		}
		data, err := r.blob(hash, MaxChangesetBytes, nil)
		if err != nil {
			return Decision{}, false, err
		}
		d, err := Parse(rewriteTemporary(data, numbers))
		return d, err == nil, nil
	}
	for _, p := range resolved {
		paths[renamedPath(p, numbers)] = true
		if e, ok := base.byPath[p]; ok {
			affected[e.Number] = true
		}
		if e, ok := main.byPath[p]; ok {
			affected[e.Number] = true
		}
		d, ok, err := identity(p, collected[p])
		if err != nil {
			return nil, err
		}
		if ok {
			affected[d.Number] = true
		}
	}
	type rendered struct {
		path string
		blob plumbing.Hash
	}
	before := make(map[uint32]rendered)
	for _, p := range slices.Sorted(maps.Keys(collected)) {
		hash := collected[p]
		if base.files[p] == hash {
			if e, ok := base.byPath[p]; ok && affected[e.Number] {
				// An unchanged file is not rewritten by publication.
				before[e.Number] = rendered{p, hash}
			}
			continue
		}
		d, ok, err := identity(p, hash)
		if err != nil {
			return nil, err
		}
		if ok && affected[d.Number] {
			d.Dir = fileDir(p)
			data := append(appendHeader(nil, d.Number, d.Title), d.Body...)
			before[d.Number] = rendered{decisionPath(d), plumbing.ComputeHash(plumbing.BlobObject, data)}
		}
	}
	after := make(map[uint32]rendered, len(affected))
	for _, e := range merged {
		if affected[e.Number] || paths[e.Path] {
			after[e.Number] = rendered{e.Path, e.blob}
		}
	}
	out := make(map[string]bool)
	for n, a := range after {
		if b, exists := before[n]; !exists || a.blob != b.blob || a.path != b.path {
			out[a.path] = true
		}
	}
	for n, b := range before {
		if _, exists := after[n]; !exists {
			out[b.path] = true
		}
	}
	return slices.Sorted(maps.Keys(out)), nil
}
