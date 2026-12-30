package ripgrep

import (
	"cmp"
	"context"
	"path"
	"slices"
	"strings"
	"time"
)

const (
	cacheTTL     = 5 * time.Second
	maxRoots     = 4
	maxFiles     = 100_000
	maxPathBytes = 8 << 20
)

type listing struct {
	root      string
	expires   time.Time
	paths     []string
	truncated bool
}

func (e *Engine) list(ctx context.Context, exe, root string, visit func(string)) (bool, error) {
	e.mu.Lock()
	for _, cached := range e.cache {
		if cached.root == root && time.Now().Before(cached.expires) {
			e.mu.Unlock()
			for _, name := range cached.paths {
				if err := ctx.Err(); err != nil {
					return true, err
				}
				visit(name)
			}
			return cached.truncated, nil
		}
	}
	e.mu.Unlock()

	l := listing{root: root}
	total := 0
	count := 0
	var err error
	l.truncated, err = run(ctx, exe, root, true, []string{"--files", "--null"}, func(data []byte) (bool, error) {
		name := relative(string(data))
		count++
		total += len(name)
		if total > maxPathBytes {
			return false, nil
		}
		if name != "" {
			l.paths = append(l.paths, name)
			visit(name)
		}
		return count < maxFiles && total < maxPathBytes, nil
	})
	if err == nil {
		e.mu.Lock()
		l.expires = time.Now().Add(cacheTTL)
		e.cache = slices.DeleteFunc(e.cache, func(old listing) bool { return old.root == root || !old.expires.After(time.Now()) })
		if len(e.cache) == maxRoots {
			e.cache = slices.Delete(e.cache, 0, 1)
		}
		e.cache = append(e.cache, l)
		e.mu.Unlock()
	}
	return l.truncated, err
}

type ranked struct {
	name     string
	baseHits int
	ordered  bool
}

func rank(name string, terms []string) (ranked, bool) {
	lower := strings.ToLower(name)
	base := path.Base(lower)
	r := ranked{name: name, ordered: true}
	rest := lower
	for _, term := range terms {
		if !strings.Contains(lower, term) {
			return ranked{}, false
		}
		if strings.Contains(base, term) {
			r.baseHits++
		}
		if r.ordered {
			_, rest, r.ordered = strings.Cut(rest, term)
		}
	}
	return r, true
}

func compare(a, b ranked) int {
	if a.baseHits != b.baseHits {
		return b.baseHits - a.baseHits
	}
	if a.ordered != b.ordered {
		if a.ordered {
			return -1
		}
		return 1
	}
	return cmp.Or(len(a.name)-len(b.name), strings.Compare(a.name, b.name))
}

// Files matches all whitespace-separated terms in relative paths.
func (e *Engine) Files(ctx context.Context, root, query string, limit int) ([]string, bool, error) {
	exe, err := executable(e.StateDir)
	if err != nil {
		return nil, false, ErrUnavailable
	}
	terms := strings.Fields(strings.ToLower(query))
	var best []ranked
	extra := false
	cut, err := e.list(ctx, exe, root, func(name string) {
		r, ok := rank(name, terms)
		if !ok {
			return
		}
		i, _ := slices.BinarySearchFunc(best, r, compare)
		if len(best) == limit {
			extra = true
			if i == limit {
				return
			}
			best = best[:limit-1]
		}
		best = slices.Insert(best, i, r)
	})
	paths := make([]string, len(best))
	for i, r := range best {
		paths[i] = r.name
	}
	return paths, cut || extra, err
}
