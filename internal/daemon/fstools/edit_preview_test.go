package fstools

import (
	"strings"
	"testing"
)

// Native 2.1.358 excerpts after the introductory line, with no prior Read.
func TestEditPreview(t *testing.T) {
	for _, tc := range []struct{ name, before, old, replacement, want string }{
		{"distant replacements", "old\nline1\nline2\nline3\nline4\nline5\nline6\nline7\nline8\nline9\nline10\nold\nend", "old", "new",
			"[your edit]\n2\tline1\n3\tline2\n4\tline3\n...\n9\tline8\n10\tline9\n11\tline10\n[your edit]\n13\tend"},
		{"unchanged context", "a\nb\nc\n", "a\nb\nc", "a\nB\nc", "1\ta\n[your edit]\n3\tc"},
		{"insert between anchors", "before\na\nb\nafter", "a\nb", "a\nX\nb", "1\tbefore\n2\ta\n[your edit]\n4\tb\n5\tafter"},
		{"blank context", "a\nb\n\nc\nd", "b\n\nc", "B\n\nC", "1\ta\n[your edit]\n3\t\n[your edit]\n5\td"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			after := strings.ReplaceAll(tc.before, tc.old, tc.replacement)
			_, got, ok := strings.Cut(editPreview(tc.before, after, tc.old, tc.replacement), "around your edit:\n")
			if !ok || got != tc.want {
				t.Fatalf("got %q, want %q", got, tc.want)
			}
		})
	}
}
