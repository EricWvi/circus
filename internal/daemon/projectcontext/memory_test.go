//go:build unix

package projectcontext

import (
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"unicode/utf8"

	pb "github.com/EricWvi/circus/gen/go/circus/v1"
	"github.com/EricWvi/circus/internal/memoryfmt"
	"golang.org/x/sys/unix"
)

func TestProjectContextMemoryIndex(t *testing.T) {
	const read = pb.ProjectContextResult_MemoryIndex_OUTCOME_READ
	const absent = pb.ProjectContextResult_MemoryIndex_OUTCOME_ABSENT
	const failed = pb.ProjectContextResult_MemoryIndex_OUTCOME_FAILED
	const limit = memoryfmt.MaxIndexReadBytes
	prefix := strings.Repeat("a", limit-1)
	base, err := filepath.EvalSymlinks(contextDir(t))
	if err != nil {
		t.Fatal(err)
	}
	cwd := filepath.Join(base, "project")
	writeContext(t, filepath.Join(cwd, "CLAUDE.md"), "project instructions")
	tests := []struct {
		name      string
		content   *string
		want      string
		outcome   pb.ProjectContextResult_MemoryIndex_Outcome
		truncated bool
		special   string
	}{
		{name: "absent", outcome: absent},
		{name: "differently spelled index", special: "lowercase", outcome: absent},
		{name: "empty", content: new(""), outcome: read},
		{name: "original bytes", content: new("@other.md\r\n\x00"), want: "@other.md\r\n\x00", outcome: read},
		{name: "exactly 64 KiB", content: new(prefix + "z"), want: prefix + "z", outcome: read},
		{name: "partial code point", content: new(prefix + "界"), want: prefix, outcome: read, truncated: true},
		{name: "complete code point at limit", content: new(prefix[:limit-3] + "界" + "x"), want: prefix[:limit-3] + "界", outcome: read, truncated: true},
		{name: "invalid UTF-8", content: new("abc\xff"), outcome: failed},
		{name: "invalid UTF-8 at truncation boundary", content: new(prefix + "\xffx"), outcome: failed},
		{name: "incomplete at EOF", content: new(prefix + "\xe7"), outcome: failed},
		{name: "directory at index", special: "directory", outcome: failed},
		{name: "FIFO at index", special: "fifo", outcome: failed},
		{name: "index symlink", special: "symlink", outcome: failed},
		{name: "dangling index symlink", special: "dangling", outcome: failed},
		{name: "memory directory symlink", special: "parent symlink", outcome: failed},
		{name: "missing memory directory", special: "missing", outcome: failed},
		{name: "long error detail", special: "long", outcome: failed},
		{name: "relative memory directory", special: "relative", outcome: failed},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			memory, err := os.MkdirTemp(base, "memory-")
			if err != nil {
				t.Fatal(err)
			}
			index := filepath.Join(memory, memoryfmt.Index)
			writeContext(t, filepath.Join(memory, "other.md"), "must not be loaded")
			if tc.content != nil {
				writeContext(t, index, *tc.content)
			}
			var setupErr error
			switch tc.special {
			case "directory":
				setupErr = os.Mkdir(index, 0700)
			case "fifo":
				setupErr = unix.Mkfifo(index, 0600)
			case "symlink":
				setupErr = os.Symlink("other.md", index)
			case "dangling":
				setupErr = os.Symlink("missing", index)
			case "parent symlink":
				alias := memory + "-alias"
				setupErr = os.Symlink(memory, alias)
				memory = filepath.Join(alias, "child")
				writeContext(t, filepath.Join(memory, memoryfmt.Index), "must not be followed")
			case "missing":
				memory = filepath.Join(memory, "missing")
			case "long":
				memory = filepath.Join(memory, strings.Repeat("界", 750))
			case "lowercase":
				writeContext(t, filepath.Join(memory, "memory.md"), "not the index")
			case "relative":
				memory = "relative"
			}
			if setupErr != nil {
				t.Fatal(setupErr)
			}
			result := runMemoryContext(t, base, cwd, memory)
			context := result.GetProjectContext()
			if result.GetOutput().GetIsError() || context.GetEnvironment() == nil || len(context.GetFiles()) != 1 ||
				context.GetFiles()[0].GetContent() != "project instructions" {
				t.Fatalf("context: %v", result)
			}
			got := context.GetMemoryIndex()
			if got.GetOutcome() != tc.outcome || got.GetTruncated() != tc.truncated || string(got.GetContent()) != tc.want {
				t.Fatalf("memory index: %s, truncated=%t, %d bytes, %q", got.GetOutcome(), got.GetTruncated(), len(got.GetContent()), got.GetErrorDetail())
			}
			if detail := got.GetErrorDetail(); (detail != "") != (tc.outcome == failed) || len(detail) > 1024 || !utf8.ValidString(detail) {
				t.Fatalf("error detail (%d bytes): %q", len(detail), detail)
			}
		})
	}
	if r := runMemoryContext(t, base, cwd, ""); r.GetProjectContext().GetMemoryIndex() != nil {
		t.Fatal("memory index present without a memory directory")
	}
	if r := runMemoryContext(t, base, filepath.Join(base, "bad-cwd"), base); !r.GetOutput().GetIsError() || r.GetProjectContext() != nil {
		t.Fatalf("invalid cwd: %v", r)
	}
}

func runMemoryContext(t *testing.T, home, cwd, memory string) *pb.DeviceResult {
	t.Helper()
	r, err := New(home, "/bin/bash").Run(t.Context(), &pb.DeviceCall{
		Tool: &pb.DeviceCall_ProjectContext{ProjectContext: &pb.ProjectContextRequest{Cwd: cwd, MemoryDir: memory}},
	})
	if err != nil {
		t.Fatal(err)
	}
	return r
}

func TestProjectContextBoundsMemoryIndexEnumeration(t *testing.T) {
	root, err := filepath.EvalSymlinks(contextDir(t))
	if err != nil {
		t.Fatal(err)
	}
	work, memory := filepath.Join(root, "work"), filepath.Join(root, "memory")
	writeContext(t, filepath.Join(work, "CLAUDE.md"), "instruction")
	writeContext(t, filepath.Join(memory, "MEMORY.md"), "exact index")
	for n := 0; n < maxMemoryIndexEntries-1; n++ {
		f, err := os.Create(filepath.Join(memory, fmt.Sprintf("%04x.md", n)))
		if err != nil {
			t.Fatal(err)
		}
		if err := f.Close(); err != nil {
			t.Fatal(err)
		}
	}
	atLimit := runMemoryContext(t, root, work, memory).GetProjectContext().GetMemoryIndex()
	if atLimit.GetOutcome() != pb.ProjectContextResult_MemoryIndex_OUTCOME_READ || string(atLimit.GetContent()) != "exact index" {
		t.Fatalf("index at the enumeration limit: %v", atLimit)
	}
	writeContext(t, filepath.Join(memory, "one-more.md"), "")
	result := runMemoryContext(t, root, work, memory)
	detail := result.GetProjectContext()
	index := detail.GetMemoryIndex()
	if index.GetOutcome() != pb.ProjectContextResult_MemoryIndex_OUTCOME_FAILED || !strings.Contains(index.GetErrorDetail(), "4096-entry") ||
		result.GetOutput().GetIsError() || detail.GetEnvironment() == nil || len(detail.GetFiles()) != 1 || detail.GetFiles()[0].GetContent() != "instruction" {
		t.Fatalf("context over the enumeration limit: %v", result)
	}
}
