package projectcontext

import (
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"testing"

	circusv1 "github.com/EricWvi/circus/gen/go/circus/v1"
)

// Also exercised by worker/test/project-instructions.test.ts.
func TestProjectInstructionVectors(t *testing.T) {
	var vectors []struct {
		Name, Cwd, Home, Git string
		Padding, Numbered    int
		Files, Symlinks      map[string]string
		Expected             []struct {
			Path, Content    string
			Parent           string `json:"imported_by"`
			Truncated, Error bool
			Repeat           int
		}
	}
	data, err := os.ReadFile("testdata/vectors.json")
	if err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal(data, &vectors); err != nil {
		t.Fatal(err)
	}
	for _, v := range vectors {
		t.Run(v.Name, func(t *testing.T) {
			root := contextDir(t)
			// Never discover the checkout containing these fixtures.
			t.Setenv("GIT_CEILING_DIRECTORIES", root)
			path := func(name string) string {
				if name == "" {
					return ""
				}
				return filepath.Join(root, name)
			}
			cwd := path(v.Cwd)
			if err := os.MkdirAll(cwd, 0o700); err != nil {
				t.Fatal(err)
			}
			if v.Git != "" {
				if out, err := exec.CommandContext(t.Context(), "git", "init", "--template=", path(v.Git)).CombinedOutput(); err != nil {
					t.Fatalf("git init: %v: %s", err, out)
				}
			}
			home := cwd
			if v.Home != "" {
				home = path(v.Home)
			}
			// Expand large fixtures without storing thousands of files in JSON.
			var imports []string
			for i := 1; i <= v.Numbered; i++ {
				name := strconv.Itoa(i)
				imports = append(imports, "@"+name)
				writeContext(t, filepath.Join(cwd, name), "")
			}
			expand := strings.NewReplacer("{root}", root, "{256KiB}", strings.Repeat("x", 256<<10),
				"{padding}", strings.Repeat("x", v.Padding), "{imports}", strings.Join(imports, " ")).Replace
			for name, content := range v.Files {
				writeContext(t, path(name), expand(content))
			}
			for name, target := range v.Symlinks {
				if err := os.Symlink(target, path(name)); err != nil {
					t.Fatal(err)
				}
			}
			files := runContext(t, home, cwd).GetProjectContext().GetFiles()
			index := 0
			for _, want := range v.Expected {
				for i := 1; i <= max(1, want.Repeat); i++ {
					if index >= len(files) {
						t.Fatalf("missing entry %d", index)
					}
					got := files[index]
					name := strings.ReplaceAll(want.Path, "{i}", strconv.Itoa(i))
					if got.Scope != circusv1.ProjectContextResult_ContextFile_SCOPE_PROJECT ||
						got.Path != path(name) || got.ImportedBy != path(want.Parent) ||
						got.Content != expand(want.Content) || got.Truncated != want.Truncated || (got.Error != "") != want.Error {
						t.Fatalf("entry %d: got %.250q, want %+v", index, got.String(), want)
					}
					index++
				}
			}
			if len(files) != index {
				t.Fatalf("got %d entries, want %d", len(files), index)
			}
		})
	}
}
