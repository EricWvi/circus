package ledger

import (
	"slices"
	"testing"

	"github.com/EricWvi/circus/internal/memoryfmt"
	"github.com/go-git/go-git/v5/plumbing"
)

func TestMemoryImportEmptyState(t *testing.T) {
	decisions, db := openLedger(t, nil, "p1")
	m := memoryManager(t, decisions, db)
	ctx := t.Context()
	state, err := m.MemoryImportState(ctx, "p1")
	check(t, err)
	if !state.Empty || state.Head != "" || state.Index != nil {
		t.Fatalf("unborn state = %+v", state)
	}
	for _, tc := range []struct {
		name  string
		files []memoryfmt.File
		empty bool
		index *memoryfmt.File
	}{
		{name: "empty tree", empty: true},
		{name: "only headings and whitespace", empty: true, index: &memoryfmt.File{Name: memoryfmt.Index, Content: []byte("\r\n  #Heading\n\t#### heading\n \t\n")}},
		{name: "empty index", empty: true, index: &memoryfmt.File{Name: memoryfmt.Index}},
		{name: "index entry", files: []memoryfmt.File{{Name: memoryfmt.Index, Content: []byte("# Heading\n- [Topic](Topic.md)")}}},
		{name: "CR line ending", files: []memoryfmt.File{{Name: memoryfmt.Index, Content: []byte("# Heading\rindex text")}}},
		{name: "Setext underline", files: []memoryfmt.File{{Name: memoryfmt.Index, Content: []byte("---\n")}}},
		{name: "embedded hash", files: []memoryfmt.File{{Name: memoryfmt.Index, Content: []byte("word # heading\n")}}},
		{name: "other empty file", files: []memoryfmt.File{{Name: "Topic.md"}}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			files := slices.Clone(tc.files)
			if tc.index != nil {
				files = append(files, *tc.index)
			}
			head, err := m.CommitMemory(ctx, "p1", files, CommitOptions{Author: "test", Message: tc.name})
			check(t, err)
			state, err := m.MemoryImportState(ctx, "p1")
			check(t, err)
			if state.Head != head || state.Empty != tc.empty || (state.Index == nil) != (tc.index == nil) ||
				state.Index != nil && !slices.Equal(state.Index.Content, tc.index.Content) {
				t.Fatalf("state = %+v", state)
			}
		})
	}
}

func TestMemoryImportCommitMetadata(t *testing.T) {
	decisions, db := openLedger(t, nil, "p1")
	m := memoryManager(t, decisions, db)
	const message = "Import project memory from \"desk\" at \"/path\\nwith a newline\"\n\nCircus-Memory-Import: true"
	ctx := t.Context()
	head, err := m.PublishMemoryImport(ctx, "p1", CommitOptions{Author: "Importing <User>", Message: message},
		func(state MemoryImportState) ([]memoryfmt.File, error) {
			return []memoryfmt.File{{Name: "topic.md", Content: []byte("imported")}}, nil
		})
	check(t, err)
	repo, err := m.open(m.repoPath("p1"))
	check(t, err)
	defer repo.storage.Close()
	commit, err := repo.commit(plumbing.NewHash(head))
	check(t, err)
	if commit.Author.Name != "Importing ＜User＞" || commit.Author.Email != "ledger@circus.invalid" ||
		commit.Message != message+"\n" || len(commit.ParentHashes) != 0 {
		t.Fatalf("import commit = %+v", commit)
	}
}
