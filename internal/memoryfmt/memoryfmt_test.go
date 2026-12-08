package memoryfmt

import (
	"strings"
	"testing"
)

func TestValidName(t *testing.T) {
	for name, want := range map[string]bool{
		"MEMORY.md": true, "user_role.md": true, "a-b.c.md": true,
		".md": false, "x.MD": false, "a/b.md": false, "a b.md": false, "é.md": false,
		"x.md.txt": false, "": false, strings.Repeat("a", 253) + ".md": false, strings.Repeat("a", 252) + ".md": true,
	} {
		if got := ValidName(name); got != want {
			t.Errorf("ValidName(%q) = %v, want %v", name, got, want)
		}
	}
}

func TestCheckTree(t *testing.T) {
	ok := []File{{Index, []byte("- [a](a.md)\n")}, {"a.md", []byte("---\nname: a\n---\nbody\n")}}
	if ps := CheckTree(ok); len(ps) != 0 {
		t.Fatalf("valid tree: %v", ps)
	}
	if ps := CheckTree(nil); len(ps) != 0 {
		t.Fatalf("empty tree: %v", ps)
	}
	bad := []File{
		{"A.md", nil}, {"a.md", nil},
		{"big.md", make([]byte, MaxFileBytes+1)},
		{"bin.md", []byte{0xff}},
		{"dir/x.md", nil},
	}
	ps := CheckTree(bad)
	want := []string{"a.md", "big.md", "bin.md", "dir/x.md"}
	if len(ps) != len(want) {
		t.Fatalf("problems = %v, want one each for %v", ps, want)
	}
	for i, n := range want {
		if ps[i].Name != n {
			t.Errorf("problem %d names %q, want %q", i, ps[i].Name, n)
		}
	}
	many := make([]File, MaxFiles+1)
	for i := range many {
		many[i] = File{Name: strings.Repeat("x", i+1) + ".md"}
	}
	if ps := CheckTree(many); len(ps) != 1 || ps[0].Name != "" {
		t.Fatalf("too many files: %v", ps)
	}
	huge := make([]File, 33)
	for i := range huge {
		huge[i] = File{Name: strings.Repeat("y", i+1) + ".md", Content: make([]byte, MaxFileBytes)}
	}
	if ps := CheckTree(huge); len(ps) != 1 || !strings.Contains(ps[0].Message, "in total") {
		t.Fatalf("too large: %v", ps)
	}
}

func TestFoldKeyOnlyFoldsASCII(t *testing.T) {
	if got := FoldKey("K.A-Z.MD"); got != "K.a-z.md" {
		t.Fatalf("FoldKey = %q", got)
	}
	if got := FoldKey("\xffA.md"); got != "\xffa.md" {
		t.Fatalf("FoldKey of invalid UTF-8 = %q", got)
	}
}
