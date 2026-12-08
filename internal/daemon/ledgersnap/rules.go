package ledgersnap

import (
	"cmp"
	"maps"
	"slices"

	"github.com/EricWvi/circus/internal/ledger/snapshot"
	"github.com/EricWvi/circus/internal/memoryfmt"
)

func (l locator) validPath(path string) bool {
	if l.memory() {
		return memoryfmt.ValidName(path)
	}
	return snapshot.ValidPath(path)
}

func (l locator) maxBytes(path string) int {
	if l.memory() {
		return memoryfmt.MaxFileBytes
	}
	return snapshot.MaxBytes(path)
}

func (l locator) collision(paths []string) *failure {
	if l.memory() {
		seen := make(map[string]string, len(paths))
		for _, p := range paths {
			key := memoryfmt.FoldKey(p)
			if other, ok := seen[key]; ok && other != p {
				return fail(errInvalidRequest, "paths %q and %q differ only in case", other, p)
			}
			seen[key] = p
		}
		return nil
	}
	if foldsNames {
		return collision(paths)
	}
	return nil
}

// memorySizes returns the sizes of the current files from the base and scan.
func (p *rebasePlan) memorySizes(res *snapshot.Result) map[string]int64 {
	sizes := make(map[string]int64, len(p.base.Files))
	for _, e := range p.base.Files {
		sizes[e.Path] = e.Size
	}
	for _, change := range res.Changes {
		if change.Deleted {
			delete(sizes, change.Path)
		} else {
			sizes[change.Path] = change.Size
		}
	}
	return sizes
}

// checkMemoryRebase validates the requested final tree before edits run.
func (p *rebasePlan) checkMemoryRebase(current map[string]int64) *failure {
	sizes := maps.Clone(current)
	for path, e := range p.edits {
		if e.GetDeleted() {
			delete(sizes, path)
		} else {
			sizes[path] = int64(len(e.GetContent()))
		}
	}
	var total int64
	paths := make([]string, 0, len(sizes))
	for path, size := range sizes {
		paths = append(paths, path)
		total += size
	}
	if problems := memoryfmt.TreeLimitProblems(len(paths), total); len(problems) != 0 {
		return fail(errInvalidRequest, "%s", problems[0])
	}
	slices.Sort(paths)
	return (locator{Kind: "memory"}).collision(paths)
}

// orderMemoryEdits releases space first so a partially applied rebase
// still obeys the file and byte limits when it is retried.
func orderMemoryEdits(pending []*rebaseEdit, current map[string]int64) {
	order := func(e *rebaseEdit) int {
		switch {
		case e.GetDeleted():
			return 0
		case e.ExpectedSha256 != "" && int64(len(e.GetContent())) <= current[e.Path]:
			return 1
		default:
			return 2
		}
	}
	slices.SortStableFunc(pending, func(a, b *rebaseEdit) int { return cmp.Compare(order(a), order(b)) })
}
