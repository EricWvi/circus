package prompts

import (
	"fmt"
	"strconv"
	"strings"
)

// Markers start the text of every snapshot note. The worker pushes these
// notes as the user's own messages, not as synthetic ones; the system
// prompt's ledger section (worker/src/prompts/ledger.ts) tells the agent
// that a message starting with LedgerMarker comes from the ledger
// collector.
const (
	LedgerMarker = "[circus ledger] "
	MemoryMarker = "[circus memory] "
)

// maxListed bounds the problems or files one note lists.
const maxListed = 100

// maxReasonBytes bounds the discard reason a note quotes.
const maxReasonBytes = 300

// Problem is a problem of a snapshot's files; Path is "" or "." for one
// of the whole snapshot.
type Problem struct {
	Path, Message string
}

// SnapshotChange is a changed file of a snapshot: a Ledger note names it
// by Number and Title, a memory note by Path. Sources are the sessions or
// changesets the change came from.
type SnapshotChange struct {
	Path, Number, Title, Action string
	Sources                     []string
}

// SnapshotSyncFailed is the problem of a snapshot circus could not bring up
// to date. diagnostic is quoted as data.
func SnapshotSyncFailed(diagnostic string) string {
	return "circus could not bring the snapshot up to date with the main line and will retry later. Diagnostic quoted as data. " +
		strconv.QuoteToGraphic(diagnostic)
}

// LedgerSnapshotChanged tells the agent the Ledger snapshot at path
// changed: the files changed, and dropped more whose entries were not
// kept. The text is at most maxBytes long if its fixed parts fit.
func LedgerSnapshotChanged(path string, files []SnapshotChange, dropped, maxBytes int) string {
	return snapshotChanged(false, path, files, dropped, maxBytes)
}

// MemorySnapshotChanged is LedgerSnapshotChanged for a memory snapshot.
func MemorySnapshotChanged(path string, files []SnapshotChange, dropped, maxBytes int) string {
	return snapshotChanged(true, path, files, dropped, maxBytes)
}

func snapshotChanged(memory bool, path string, files []SnapshotChange, dropped, maxBytes int) string {
	var b strings.Builder
	marker := LedgerMarker
	if memory {
		marker = MemoryMarker
	}
	total := len(files) + dropped
	fmt.Fprintf(&b, "%sThe snapshot at %s changed (%s).\n", marker, path, fmt.Sprintf("%d %s", total, plural(total, "entry", "entries")))
	// The Ledger's INDEX.md is never in context; the memory index is.
	suffix := "\nRe-read INDEX.md and affected decision files before relying on them."
	if dropped > 0 {
		suffix = "\nRe-read the whole snapshot, starting with INDEX.md."
	}
	if memory {
		suffix = "\nRe-read affected files before relying on them. The index already loaded in context has not been refreshed."
		if containsPath(files, "MEMORY.md") {
			suffix = "\nRe-read affected files, including MEMORY.md. The index already loaded in context has not been refreshed."
		}
		if dropped > 0 {
			suffix = "\nRe-read the whole snapshot. The index already loaded in context has not been refreshed."
		}
	}
	omitted := func(n int) string {
		if n == 0 {
			return ""
		}
		noun := plural(n, "decision", "decisions")
		if memory {
			noun = plural(n, "file", "files")
		}
		return fmt.Sprintf("… %d more %s changed.\n", n, noun)
	}
	shown := 0
	for _, entry := range files[:min(len(files), maxListed)] {
		label := entry.Path
		if !memory {
			label = strings.TrimSpace(entry.Number + " " + entry.Title)
		}
		line := "- " + entry.Action + " " + label
		if len(entry.Sources) != 0 {
			line += " (" + strings.Join(entry.Sources, ", ") + ")"
		}
		line += "\n"
		if b.Len()+len(line)+len(omitted(total-shown-1))+len(suffix) > maxBytes {
			break
		}
		b.WriteString(line)
		shown++
	}
	b.WriteString(omitted(total - shown))
	b.WriteString(suffix)
	return b.String()
}

func containsPath(files []SnapshotChange, path string) bool {
	for _, f := range files {
		if f.Path == path {
			return true
		}
	}
	return false
}

// plural picks the noun form for n.
func plural(n int, one, many string) string {
	if n == 1 {
		return one
	}
	return many
}
