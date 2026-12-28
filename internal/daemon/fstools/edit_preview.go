package fstools

import (
	"fmt"
	"strings"

	"github.com/EricWvi/circus/internal/textutil"
)

// An Edit without a prior Read shows the file header and three lines
// around each change. Walk the result once, retaining only the preview.
// In particular, a replacement can expand to millions of empty lines.
func editPreview(before, after, old, replacement string) string {
	if old == "" {
		return ""
	}
	pattern := deletionPattern(before, old, replacement)
	first, changed, unchanged := previewChange(old, replacement)
	added := strings.Count(replacement, "\n")
	const heading = "\n\nYou may not have seen this part of the file. Its first lines and the lines around your edit:"
	var body strings.Builder
	line, anchor, last, shown := 0, 1, 0, 0
	hidden, visible := false, false
	// Advance over gaps without materializing a line index. Overlapping
	// windows share their lines, including multiple matches on one line.
	emit := func(from, through int, inserted string) {
		offset := 0
		for line < through && after != "" && shown <= 30 {
			var value string
			value, after, _ = strings.Cut(after, "\n")
			value = strings.TrimSuffix(value, "\r")
			line++
			if line > 3 && line < from {
				continue
			}
			if inserted != "" {
				var part string
				part, inserted, _ = strings.Cut(inserted, "\n")
				keep := unchanged[offset]
				offset += len(part) + 1
				if !keep && part == value {
					hidden = true
					last = line
					continue
				}
			}
			if shown == 30 {
				body.WriteString("\n...")
				shown++
				return
			}
			if hidden {
				body.WriteString("\n[your edit]")
				hidden = false
			} else if line > last+1 {
				body.WriteString("\n...")
			}
			fmt.Fprintf(&body, "\n%d\t%s", line, previewLine(value))
			visible = visible || textutil.TrimJS(value) != ""
			last = line
			shown++
		}
	}
	end := 3
	for after != "" && shown <= 30 {
		prefix, rest, found := strings.Cut(before, pattern)
		if !found {
			break
		}
		anchor += strings.Count(prefix, "\n")
		start := anchor + first
		// Close the previous window before skipping the gap to this one.
		emit(line+1, min(end, start-1), "")
		emit(start-3, start-1, "")
		// Only whole lines supplied by this edit are redundant. Keep lines
		// that still show surrounding text, including partial replacements.
		n := editLineCount(changed)
		if replacement == "" && (!strings.HasSuffix(pattern, "\n") || prefix != "" && !strings.HasSuffix(prefix, "\n")) && rest != "" {
			// Deleting a suffix can consume the LF and join two lines.
			n = 1
		}
		emit(start, start+n-1, changed)
		if strings.HasSuffix(changed, "\n") && !strings.HasSuffix(pattern, "\n") && strings.HasPrefix(rest, "\n") {
			// The original terminator follows the inserted one.
			emit(start+n, start+n, "\n")
			n++
		}
		end = start + n + 2
		anchor += added
		before = rest
	}
	emit(line+1, end, "")
	if !visible {
		return ""
	}
	return heading + textutil.TrimJSRight(body.String())
}

// Align once per replacement, including terminators. A matching inner
// line belongs to the excerpt even between two changed runs. Offsets
// are relative to the changed slice, reused across replace_all matches.
func previewChange(old, replacement string) (int, string, map[int]bool) {
	first := 0
	for old != "" && replacement != "" {
		n := lineLength(old)
		if n != lineLength(replacement) || old[:n] != replacement[:n] {
			break
		}
		first++
		old, replacement = old[n:], replacement[n:]
	}
	for old != "" && replacement != "" {
		i := strings.LastIndexByte(old[:len(old)-1], '\n') + 1
		j := strings.LastIndexByte(replacement[:len(replacement)-1], '\n') + 1
		if old[i:] != replacement[j:] {
			break
		}
		old, replacement = old[:i], replacement[:j]
	}
	n, m := editLineCount(old), editLineCount(replacement)
	var unchanged map[int]bool
	if n > 1 && m > 1 && withinEditBudget(n, m) {
		unchanged = make(map[int]bool)
		alignLines(old, replacement, n, m, func(_, offset, _ int) {
			unchanged[offset] = true
		})
	}
	return first, replacement, unchanged
}

// Count UTF-16 code units without allocating a second copy of a long line.
func previewLine(s string) string {
	if len(s) <= 200 {
		return s
	}
	units, cut, kept := 0, len(s), 0
	for i, r := range s {
		units++
		if r > 0xffff {
			units++
		}
		if units > 200 && cut == len(s) {
			cut = i
		}
		if units <= 200 {
			kept = units
		}
	}
	if cut == len(s) {
		return s
	}
	return fmt.Sprintf("%s… [+%d chars]", s[:cut], units-kept)
}
