package fstools

import "strings"

// Limit both line storage and LCS work per affected block. Count lines
// before splitting, including a final unterminated line, never a phantom
// empty line after a final LF.
const (
	maxEditLines = 4096
	maxEditCells = 1 << 20
)

func editLineCount(s string) int {
	n := strings.Count(s, "\n")
	if s != "" && !strings.HasSuffix(s, "\n") {
		n++
	}
	return n
}

// A replacement uses the original run's terminators. For an insertion
// or a missing final terminator, consult the preceding source line. At
// the beginning of the file the following line supplies the ending.
func changedCRLF(removed, previous, next string) bool {
	if strings.Count(removed, "\n") != strings.Count(removed, "\r\n") {
		return false
	}
	if strings.HasSuffix(removed, "\n") {
		return true
	}
	if previous != "" {
		return strings.HasSuffix(previous, "\r\n")
	}
	first, _, found := strings.Cut(next, "\n")
	return !found || strings.HasSuffix(first, "\r")
}

// Match whole LF-normalized lines, including their terminators. Intern
// lines so each LCS cell compares two integers even for long common prefixes.
func alignLines(before, after string, n, m int, match func(oldEnd, newEnd, length int)) {
	ids := make(map[string]int, n)
	old := make([]int, 0, n)
	for line := range strings.SplitAfterSeq(before, "\n") {
		if line == "" {
			continue
		}
		if ids[line] == 0 {
			ids[line] = len(ids) + 1
		}
		old = append(old, ids[line])
	}
	next := make([]int, 0, m)
	for line := range strings.SplitAfterSeq(after, "\n") {
		if line != "" {
			next = append(next, ids[line])
		}
	}
	stride := m + 1
	lengths := make([]uint16, (n+1)*stride)
	for i := n - 1; i >= 0; i-- {
		for j := m - 1; j >= 0; j-- {
			k := i*stride + j
			if old[i] == next[j] {
				lengths[k] = 1 + lengths[k+stride+1]
			} else {
				lengths[k] = max(lengths[k+stride], lengths[k+1])
			}
		}
	}
	// Consume equality immediately (keep the earliest duplicate). Prefer
	// deleting an old line on ties, so an adjacent swap keeps the second.
	i, j, oldEnd, newEnd := 0, 0, 0, 0
	for i < n && j < m {
		k := i*stride + j
		if old[i] == next[j] {
			length := lineLength(before[oldEnd:])
			match(oldEnd, newEnd, length)
			oldEnd += length
			newEnd += length
			i++
			j++
		} else if lengths[k+stride] >= lengths[k+1] {
			oldEnd += lineLength(before[oldEnd:])
			i++
		} else {
			newEnd += lineLength(after[newEnd:])
			j++
		}
	}
}

func lineLength(s string) int {
	if i := strings.IndexByte(s, '\n'); i >= 0 {
		return i + 1
	}
	return len(s)
}

func withinEditBudget(n, m int) bool {
	return n <= maxEditLines && m <= maxEditLines && n*m <= maxEditCells
}

// Stop at the next match, the first different line, when the inserted
// text's own lines are used up, or at the budget.
func repeatedPrefix(before, after, added, following string) int {
	n, m := editLineCount(before), editLineCount(after)
	size := 0
	for len(added) > 0 && withinEditBudget(n+1, m+1) {
		end := strings.IndexByte(added, '\n') + 1
		if end == 0 || !strings.HasPrefix(following, added[:end]) {
			break
		}
		size += end
		added, following = added[end:], following[end:]
		n++
		m++
	}
	return size
}

func writeEditLines(out *strings.Builder, previous, raw, before, after, eol string, blockCRLF bool) {
	n, m := editLineCount(before), editLineCount(after)
	// No wall-clock cutoff. Over budget, write one changed run with the
	// same ending policy, preserving every byte outside the block.
	if !withinEditBudget(n, m) || n == 0 || m == 0 {
		writeChanged(out, after, blockCRLF)
		return
	}
	oldPos, newPos := 0, 0
	writeRun := func(i, j int) {
		removed, rest := takeLines(raw, before[oldPos:i])
		added := after[newPos:j]
		if added != "" {
			writeChanged(out, added, eol == "\r\n" && changedCRLF(removed, previous, rest))
		}
		raw = rest
	}
	alignLines(before, after, n, m, func(i, j, length int) {
		writeRun(i, j)
		previous, raw = takeLines(raw, before[i:i+length])
		out.WriteString(previous)
		oldPos, newPos = i+length, j+length
	})
	writeRun(len(before), len(after))
}
