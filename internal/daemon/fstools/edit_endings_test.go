package fstools

import (
	"context"
	"math/rand"
	"strings"
	"testing"
)

func TestEditLineEndings(t *testing.T) {
	for _, tc := range []struct {
		name, raw, old, new, want string
		all                       bool
	}{
		{"CRLF", "a\r\nb\r\n", "a", "A\nB", "A\r\nB\r\nb\r\n", false},
		{"LF", "a\nb\n", "a", "A\nB", "A\nB\nb\n", false},
		{"mixed", "a\r\nb\nc\r\n", "b\nc", "B\nC", "a\r\nB\nC\n", false},
		{"multiline without terminal LF", "a\r\nb\nc\r\nd", "b\nc", "B\nC\nD", "a\r\nB\nC\nD\nd", false},
		{"replace all", "a\r\nb\na\nb\r\n", "a\nb", "X\nY", "X\nY\nX\nY\n", true},
		{"separate blocks", "a\r\nb\r\na\nb\r\n", "a", "A", "A\r\nb\r\nA\nb\r\n", true},
		{"adjacent changes", "a\r\na\na\r\na\r\n", "a", "A", "A\nA\nA\nA\n", true},
		{"copy following CRLF", "a\nb\r\nc\nd", "a", "a\nb", "a\nb\r\nb\nc\nd", false},
		{"copy following mixed", "a\r\nb\nc\r\nd", "a", "a\nb\nc", "a\r\nb\nc\r\nb\r\nc\r\nd", false},
		{"extra CR fallback", "a\r\r\nb\nc\r\nd\r\n", "b", "B", "a\r\nB\r\nc\r\nd\r\n", false},
		{"unterminated", "a\r\nb", "b", "B", "a\r\nB", false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			normalized := strings.ReplaceAll(tc.raw, "\r\n", "\n")
			got, count, _, err := replaceText(context.Background(), tc.raw, normalized, tc.old, tc.new, tc.all, lineEnding(tc.raw))
			if err != nil || count != strings.Count(normalized, tc.old) || got != tc.want {
				t.Fatalf("got %q, %d matches, %v; want %q", got, count, err, tc.want)
			}
		})
	}
}

// Build the expected bytes from the individual source lines, independently
// of the match and diff cursors. Each edit has at least one context line.
func TestEditContextRandomized(t *testing.T) {
	rng := rand.New(rand.NewSource(348))
	for trial := range 300000 {
		all := rng.Intn(2) == 0
		n := 1
		if all {
			n += 1 + rng.Intn(3)
		}
		ends := make([]string, 3*n)
		for i := range ends {
			ends[i] = []string{"\n", "\r\n"}[rng.Intn(2)]
		}
		if rng.Intn(2) == 0 {
			ends[len(ends)-1] = ""
		}
		prefix := []string{"", "before\rtext\n", "before\r\r\n", "before\r\n"}[rng.Intn(4)]
		a := "a"
		if rng.Intn(2) == 0 {
			a = "a\rZ"
		}
		var source strings.Builder
		source.WriteString(prefix)
		for i := 0; i < len(ends); i += 3 {
			source.WriteString(a + ends[i] + "b" + ends[i+1] + "c" + ends[i+2])
		}
		raw := source.String()
		text := strings.ReplaceAll(raw, "\r\n", "\n")
		old := a + "\nb\nc"
		eol := lineEnding(raw)
		replacement := []string{a + "\nB\nc", a + "\nc", "A\nb\nC", a + "\nB\nB2\nc", "b", ""}[rng.Intn(6)]
		var want strings.Builder
		want.WriteString(prefix)
		for i := 0; i < len(ends); i += 3 {
			changed := func(end string) string {
				if end == "" {
					return ""
				}
				if eol == "\n" {
					return "\n"
				}
				return end
			}
			switch replacement {
			case a + "\nB\nc":
				want.WriteString(a + ends[i] + "B" + changed(ends[i+1]) + "c" + ends[i+2])
			case a + "\nc":
				want.WriteString(a + ends[i] + "c" + ends[i+2])
			case "A\nb\nC":
				// Adjacent copies put C and the next A in one changed run.
				first, last := changed(ends[i]), changed(ends[i+2])
				if i > 0 && ends[i-1] == "\n" {
					first = "\n"
				}
				if i+3 < len(ends) && ends[i+3] == "\n" {
					last = "\n"
				}
				want.WriteString("A" + first + "b" + ends[i+1] + "C" + last)
			case a + "\nB\nB2\nc":
				want.WriteString(a + ends[i] + "B" + changed(ends[i+1]) + "B2" + changed(ends[i+1]) + "c" + ends[i+2])
			case "b":
				want.WriteString("b")
				if ends[i+2] != "" {
					want.WriteString(ends[i+1])
				}
			case "":
				if ends[i+2] == "" && n > 1 {
					want.WriteString(a + ends[i] + "b" + ends[i+1] + "c")
				}
			}
		}
		expected := want.String()
		if strings.Contains(text, "\r\n") {
			pattern := old
			if replacement == "" && strings.Contains(text, old+"\n") {
				pattern += "\n"
			}
			expected = strings.ReplaceAll(text, pattern, replacement)
			if eol == "\r\n" {
				expected = strings.ReplaceAll(strings.ReplaceAll(expected, "\r\n", "\n"), "\n", eol)
			}
		}
		got, count, _, err := replaceText(t.Context(), raw, text, old, replacement, all, eol)
		if err != nil || count != n || got != expected {
			t.Fatalf("trial %d: %q replace %q with %q all=%v got %q (%d, %v), want %q", trial, raw, old, replacement, all, got, count, err, expected)
		}
	}
}

// A lone CRLF on an unchanged anchor distinguishes an aligned edit from
// the deterministic whole-block fallback in an LF-majority file.
func TestEditLineBudget(t *testing.T) {
	for _, tc := range []struct {
		old, new int
		align    bool
	}{
		{4096, 2, true}, {4097, 2, false}, {2, 4096, true}, {2, 4097, false},
		{1024, 1024, true}, {1024, 1025, false},
	} {
		raw := "anchor\r\n" + strings.Repeat("x\n", tc.old-1)
		old := strings.ReplaceAll(raw, "\r\n", "\n")
		replacement := "anchor\n" + strings.Repeat("y\n", tc.new-1)
		got, _ := replaceLiteral(raw, old, old, replacement, false, lineEnding(raw))
		want := replacement
		if tc.align {
			want = "anchor\r\n" + strings.Repeat("y\n", tc.new-1)
		}
		if got != want {
			t.Fatalf("%d x %d: expected alignment %v", tc.old, tc.new, tc.align)
		}
	}
}
