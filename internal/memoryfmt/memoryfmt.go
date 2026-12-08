// Package memoryfmt holds the file rules of a project's memory repository
// (proto RepositoryKind REPOSITORY_KIND_MEMORY): a flat directory of
// UTF-8 Markdown files with Claude Code's native auto-memory layout, where
// MEMORY.md is the index the CLI loads and an ordinary file otherwise.
// The control plane and the daemon share these rules.
package memoryfmt

import (
	"fmt"
	"strings"
	"unicode/utf8"
)

const (
	// Index is the file Claude Code loads into every session.
	Index = "MEMORY.md"
	// MaxFiles is the most files a memory tree may hold.
	MaxFiles = 200
	// MaxFileBytes is the largest file.
	MaxFileBytes = 64 << 10
	// MaxTotalBytes is the most bytes of all files together.
	MaxTotalBytes = 2 << 20
	// MaxIndexReadBytes is the most of MEMORY.md a remote session's
	// index read returns.
	MaxIndexReadBytes = 64 << 10
)

// ValidName reports whether name is a valid memory file name: one path
// component matching [A-Za-z0-9._-]+\.md, at most 255 bytes, not "." or
// "..", and not only the extension.
func ValidName(name string) bool {
	if len(name) > 255 || len(name) <= len(".md") || !strings.HasSuffix(name, ".md") {
		return false
	}
	for i := 0; i < len(name); i++ {
		c := name[i]
		if !(c >= 'a' && c <= 'z' || c >= 'A' && c <= 'Z' || c >= '0' && c <= '9' || c == '.' || c == '_' || c == '-') {
			return false
		}
	}
	return true
}

// FoldKey folds ASCII letters. Invalid names may also participate in a
// collision during a scan, so leave non-ASCII bytes unchanged.
func FoldKey(name string) string {
	for i := range len(name) {
		if name[i] >= 'A' && name[i] <= 'Z' {
			folded := []byte(name)
			for j := i; j < len(folded); j++ {
				if folded[j] >= 'A' && folded[j] <= 'Z' {
					folded[j] += 'a' - 'A'
				}
			}
			return string(folded)
		}
	}
	return name
}

// File is one file of a memory tree.
type File struct {
	Name    string
	Content []byte
}

// Problem is one rule a tree breaks. Name is empty for a whole-tree problem.
type Problem struct {
	Name    string
	Message string
}

// CheckFile checks one file's name and content.
func CheckFile(name string, content []byte) []Problem {
	var ps []Problem
	if !ValidName(name) {
		ps = append(ps, Problem{name, `not a valid memory file name: use one file name of letters, digits, ".", "_" or "-" ending in ".md", with no directories`})
	}
	if len(content) > MaxFileBytes {
		ps = append(ps, Problem{name, fmt.Sprintf("file is %d bytes; a memory file holds at most %d", len(content), MaxFileBytes)})
	} else if !utf8.Valid(content) {
		ps = append(ps, Problem{name, "file is not valid UTF-8 text"})
	}
	return ps
}

// CheckTree checks a complete tree: every file, name collisions under case
// folding, the file count and the total size. Problems come in name order
// as given, whole-tree problems last.
func CheckTree(files []File) []Problem {
	var ps []Problem
	seen := make(map[string]string, len(files))
	total := 0
	for _, f := range files {
		ps = append(ps, CheckFile(f.Name, f.Content)...)
		k := FoldKey(f.Name)
		if other, ok := seen[k]; ok {
			ps = append(ps, Problem{f.Name, fmt.Sprintf("name differs from %s only in case; they are one file on some file systems", other)})
		} else {
			seen[k] = f.Name
		}
		total += len(f.Content)
	}
	for _, message := range TreeLimitProblems(len(files), int64(total)) {
		ps = append(ps, Problem{"", message})
	}
	return ps
}

// TreeLimitProblems checks the count and total size of a memory tree.
func TreeLimitProblems(count int, bytes int64) []string {
	var problems []string
	if count > MaxFiles {
		problems = append(problems, fmt.Sprintf("memory holds %d files; at most %d are allowed", count, MaxFiles))
	}
	if bytes > MaxTotalBytes {
		problems = append(problems, fmt.Sprintf("memory holds %d bytes; at most %d are allowed in total", bytes, MaxTotalBytes))
	}
	return problems
}
