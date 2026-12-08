package fstools

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"

	pb "github.com/EricWvi/circus/gen/go/circus/v1"
)

func TestFileToolsAllowedRoot(t *testing.T) {
	base, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	root, outside := filepath.Join(base, "project"), filepath.Join(base, "outside")
	for _, dir := range []string{filepath.Join(root, "inside"), outside} {
		if err := os.MkdirAll(dir, 0o755); err != nil {
			t.Fatal(err)
		}
	}
	for alias, target := range map[string]string{"in": filepath.Join(root, "inside"), "out": outside} {
		if err := os.Symlink(target, filepath.Join(root, alias)); err != nil {
			t.Fatal(err)
		}
	}
	for _, tc := range []struct {
		name, tool, alias string
		restrict, create  bool
	}{
		{"read inside", "read", "in", true, false},
		{"write inside", "write", "in", true, false},
		{"edit inside", "edit", "in", true, false},
		{"new file inside", "write", "in", true, true},
		{"read outside", "read", "out", true, false},
		{"write outside", "write", "out", true, false},
		{"edit outside", "edit", "out", true, false},
		{"new file outside", "write", "out", true, true},
		{"new edit outside", "edit", "out", true, true},
		{"unrestricted read", "read", "out", false, false},
		{"unrestricted write", "write", "out", false, false},
		{"unrestricted edit", "edit", "out", false, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			name := strings.ReplaceAll(tc.name, " ", "-") + ".txt"
			if tc.create {
				name = filepath.Join("new-dir-"+name, name)
			}
			realDir := filepath.Join(root, "inside")
			if tc.alias == "out" {
				realDir = outside
			}
			real := filepath.Join(realDir, name)
			path := filepath.Join(tc.alias, name)
			const original = "original"
			const replacement = "replacement"
			old := original
			if tc.create {
				old = ""
			} else if err := os.WriteFile(real, []byte(original), 0o644); err != nil {
				t.Fatal(err)
			}
			var allowed string
			if tc.restrict {
				allowed = root
			}
			res, err := runFileTool(t.Context(), tc.tool, root, path, allowed, old, replacement)
			if err != nil {
				t.Fatal(err)
			}
			out := res.GetOutput()
			denied := tc.alias == "out" && tc.restrict
			if out.GetIsError() != denied {
				t.Fatalf("wanted denial %t, got %v", denied, out)
			}
			if denied {
				want := fmt.Sprintf("%s resolves to %s, which is outside the working directory %s. Use the real path; access outside the working directory needs the user's approval.", path, real, root)
				if got := out.GetContent()[0].GetText(); got != want {
					t.Fatalf("denial = %q, want %q", got, want)
				}
			}
			if denied && tc.create {
				if _, err := os.Stat(filepath.Dir(real)); !os.IsNotExist(err) {
					t.Fatalf("outside parent should not be created, stat returned %v", err)
				}
				return
			}
			got, err := os.ReadFile(real)
			if err != nil {
				t.Fatal(err)
			}
			want := original
			if !denied && tc.tool != "read" {
				want = replacement
			}
			if string(got) != want {
				t.Fatalf("file = %q, want %q", got, want)
			}
		})
	}
}

func TestAllowedRootRejectsSymlinkSwapAfterResolution(t *testing.T) {
	base, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	root, outside := filepath.Join(base, "project"), filepath.Join(base, "outside")
	subdir := filepath.Join(root, "sub")
	for _, dir := range []string{subdir, outside} {
		if err := os.MkdirAll(dir, 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(dir, "file"), []byte("original"), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	// Resolve the root through a symlink and then swap a validated child directory.
	alias := filepath.Join(base, "alias")
	if err := os.Symlink(root, alias); err != nil {
		t.Fatal(err)
	}
	target, err := targetFile(filepath.Join(alias, "sub", "file"), "sub/file", alias, true)
	if err != nil {
		t.Fatal(err)
	}
	defer target.close()
	if err := os.Rename(subdir, filepath.Join(root, "moved")); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink("../outside", subdir); err != nil {
		t.Fatal(err)
	}
	if f, err := target.files.openFile(target.name, os.O_RDONLY, 0); err == nil {
		_ = f.Close()
		t.Error("open followed the swapped directory link")
	}
	if err := target.files.writeFile(t.Context(), target.name, []byte("replacement"), nil); err == nil {
		t.Error("write followed the swapped directory link")
	}
	if err := target.files.rename("moved/file", target.name); err == nil {
		t.Error("rename followed the swapped directory link")
	}
	got, err := os.ReadFile(filepath.Join(outside, "file"))
	if err != nil || string(got) != "original" {
		t.Fatalf("outside file = %q, err = %v", got, err)
	}
}

func TestAllowedRootResolvesMissingTargetThroughRelativeLinks(t *testing.T) {
	base, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	root, outside := filepath.Join(base, "project"), filepath.Join(base, "outside")
	inner := filepath.Join(outside, "inner")
	for _, dir := range []string{root, inner} {
		if err := os.MkdirAll(dir, 0o755); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.Symlink(inner, filepath.Join(root, "hop")); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink("hop"+string(filepath.Separator)+".."+string(filepath.Separator)+"new.txt", filepath.Join(root, "alias")); err != nil {
		t.Fatal(err)
	}
	res, err := runFileTool(t.Context(), "write", root, "alias", root, "", "replacement")
	if err != nil {
		t.Fatal(err)
	}
	want := fmt.Sprintf("alias resolves to %s, which is outside the working directory %s. Use the real path; access outside the working directory needs the user's approval.", filepath.Join(outside, "new.txt"), root)
	out := res.GetOutput()
	if !out.GetIsError() || out.GetContent()[0].GetText() != want {
		t.Fatalf("got %v, want %q", out, want)
	}
}

func runFileTool(ctx context.Context, tool, cwd, path, allowed, old, next string) (*pb.DeviceResult, error) {
	switch tool {
	case "read":
		return NewRead().Run(ctx, &pb.DeviceCall{Tool: &pb.DeviceCall_Read{
			Read: &pb.ReadRequest{Cwd: cwd, Path: path, AllowedRoot: allowed},
		}})
	case "write":
		return NewWrite().Run(ctx, &pb.DeviceCall{Tool: &pb.DeviceCall_Write{
			Write: &pb.WriteRequest{Cwd: cwd, Path: path, AllowedRoot: allowed, Content: next},
		}})
	case "edit":
		return NewEdit().Run(ctx, &pb.DeviceCall{Tool: &pb.DeviceCall_Edit{
			Edit: &pb.EditRequest{Cwd: cwd, Path: path, AllowedRoot: allowed, OldString: old, NewString: next},
		}})
	default:
		return nil, fmt.Errorf("unknown tool: %s", tool)
	}
}

func TestMainSessionSnapshotReadScope(t *testing.T) {
	base, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	cwd := filepath.Join(base, "agent-worktree")
	if err := os.Mkdir(cwd, 0700); err != nil {
		t.Fatal(err)
	}
	for _, kind := range []string{"ledger", "memory"} {
		t.Run(kind, func(t *testing.T) {
			root := filepath.Join(base, "main-worktree", ".circus", "main-session", kind)
			if err := os.MkdirAll(root, 0700); err != nil {
				t.Fatal(err)
			}
			path := filepath.Join(root, "notes.md")
			if err := os.WriteFile(path, []byte("main session notes"), 0600); err != nil {
				t.Fatal(err)
			}
			read, err := runFileTool(t.Context(), "read", cwd, path, root, "", "")
			if err != nil || read.GetOutput().GetIsError() || !strings.Contains(read.GetOutput().GetContent()[0].GetText(), "main session notes") {
				t.Fatalf("read from snapshot: %v, %v", read, err)
			}
			if err := os.Symlink(filepath.Join(root, ".."), filepath.Join(root, "escape")); err != nil {
				t.Fatal(err)
			}
			escape, err := runFileTool(t.Context(), "read", cwd, filepath.Join(root, "escape", "outside.md"), root, "", "")
			if err != nil || !escape.GetOutput().GetIsError() || !strings.Contains(escape.GetOutput().GetContent()[0].GetText(), "outside the working directory") {
				t.Fatalf("read through snapshot symlink: %v, %v", escape, err)
			}
			// Each write tool receives only its own request's confinement.
			for _, tool := range []string{"write", "edit"} {
				result, err := runFileTool(t.Context(), tool, cwd, path, cwd, "main session notes", "agent edit")
				if err != nil || !result.GetOutput().GetIsError() ||
					!strings.Contains(result.GetOutput().GetContent()[0].GetText(), "outside the working directory") {
					t.Fatalf("%s inherited read scope: %v, %v", tool, result, err)
				}
			}
			if data, err := os.ReadFile(path); err != nil || string(data) != "main session notes" {
				t.Fatalf("snapshot after writes: %q, %v", data, err)
			}
		})
	}
}
