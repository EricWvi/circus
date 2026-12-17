package tooltext

import (
	"errors"
	"fmt"
	"regexp"
	"strings"

	"github.com/EricWvi/circus/internal/store"
)

func InvalidName(name string) string {
	return fmt.Sprintf("The session name %.48q is reserved or invalid. Names must be 1 to %d bytes of lowercase letters and digits separated by single hyphens.", name, store.MaxSessionNameBytes)
}

// Store errors have no structured fields for these counts and references.
// Only recognize known detail formats. Never forward arbitrary wrapped text.
var (
	sessionCount = regexp.MustCompile(`^user ".+" has ([0-9]+) sessions$`)
	inputCount   = regexp.MustCompile(`^([0-9]+) inputs not yet persisted$`)
	peerCount    = regexp.MustCompile(`^[a-z0-9-]+ has ([0-9]+) unpersisted peer messages$`)
	issueRef     = regexp.MustCompile(`^(comment [a-z2-7]{8} on )?issue #[0-9]+$`)
	issueLimit   = regexp.MustCompile(`^at most [0-9]+ (dependencies per list|issues per project|direct children per issue|direct dependencies per issue|comments per issue|issues in an ownership change)$`)
	cycle        = regexp.MustCompile(`^(parent|dependency) graph: #[0-9]+( -> #[0-9]+)+$`)
	children     = regexp.MustCompile(`^#[0-9]+(, #[0-9]+)*$`)
)

func detail(err, kind error) string {
	for ; err != nil; err = errors.Unwrap(err) {
		if errors.Unwrap(err) == kind {
			if s, ok := strings.CutPrefix(err.Error(), kind.Error()+": "); ok {
				return s
			}
		}
	}
	return ""
}

func AgentLimit(name string, err error) string {
	d := detail(err, store.ErrLimit)
	if errors.Is(err, store.ErrModelQueueFull) {
		return fmt.Sprintf("The last input slot for %s requires an available model.", name)
	}
	if m := sessionCount.FindStringSubmatch(d); m != nil {
		return fmt.Sprintf("The user has reached the session limit of %s.", m[1])
	}
	if m := inputCount.FindStringSubmatch(d); m != nil {
		return fmt.Sprintf("The input queue for %s is full with %s pending inputs.", name, m[1])
	}
	if peerCount.MatchString(d) {
		return fmt.Sprintf("Session %s has reached its limit of %d pending peer messages.", name, store.MaxPeerNotes)
	}
	if d == "" {
		return fmt.Sprintf("The main session has reached its limit of %d busy agents.", store.MaxBusyAgents)
	}
	return "The agent operation exceeds a limit."
}

var invalidIssue = map[string]string{
	"title must be one line of valid UTF-8, 1 to 512 bytes":   "The issue title must be one line of valid UTF-8, 1 to 512 bytes.",
	"body must be valid UTF-8 and at most 256 KiB":            "The body must be valid UTF-8 and at most 256 KiB.",
	"comment body must contain at least one byte":             "The comment body must contain at least one byte.",
	"issue number is required":                                "An issue number is required.",
	"dependency numbers must be distinct and nonzero":         "Dependency numbers must be distinct and nonzero.",
	"type and priority must be recognized, nonzero values":    "The issue type or priority is invalid.",
	"dependency add and remove lists must be disjoint":        "The same dependency cannot be added and removed together.",
	"give 1 to 50 distinct comment ids":                       "The request requires 1 to 50 distinct comment IDs.",
	"comment ids must be distinct and each match [a-z2-7]{8}": "Comment IDs must be distinct and each match [a-z2-7]{8}.",
	"give 1 to 8 search queries":                              "The request requires 1 to 8 search queries.",
	"search query must be valid UTF-8, 1 to 256 bytes":        "Each search query must be valid UTF-8, 1 to 256 bytes.",
	"search queries must be distinct after case folding":      "Search queries must be distinct when case is ignored.",
}

func IssueError(number uint64, err error) string {
	subject := "The issue"
	if number != 0 {
		subject = fmt.Sprintf("Issue #%d", number)
	}
	switch {
	case errors.Is(err, store.ErrInvalid):
		if msg := invalidIssue[detail(err, store.ErrInvalid)]; msg != "" {
			return msg
		}
		return "The issue request is invalid."
	case errors.Is(err, store.ErrNotFound):
		if ref := detail(err, store.ErrNotFound); issueRef.MatchString(ref) {
			return "The requested " + ref + " was not found in this project."
		}
		return "The requested issue or session was not found."
	case errors.Is(err, store.ErrLimit):
		if limit := detail(err, store.ErrLimit); issueLimit.MatchString(limit) {
			request := "The request"
			if number != 0 {
				request = fmt.Sprintf("The request for issue #%d", number)
			}
			return request + " exceeds the limit of " + strings.TrimPrefix(limit, "at most ") + "."
		}
		return "The request exceeds an issue limit."
	case errors.Is(err, store.ErrIssueNotParticipant):
		return fmt.Sprintf("The calling agent does not participate in issue #%d.", number)
	case errors.Is(err, store.ErrIssueCycle):
		if graph := detail(err, store.ErrIssueCycle); cycle.MatchString(graph) {
			if len(graph) > 12000 {
				return subject + " would be part of an issue relation cycle."
			}
			return "The change would create a cycle in the " + graph + "."
		}
		return "The change would create an issue relation cycle."
	case errors.Is(err, store.ErrIssueChildrenOpen):
		if list := strings.TrimPrefix(detail(err, store.ErrIssueChildrenOpen), "close these direct children first: "); children.MatchString(list) {
			return subject + " has open direct children: " + list + "."
		}
		return subject + " has open direct children."
	case errors.Is(err, store.ErrIssueSummaryMissing):
		return subject + " lacks the required summary heading."
	default:
		return IssueUnavailable
	}
}

var invalidLibrary = map[string]string{
	"name must be 1–255 UTF-8 bytes without slashes or control characters": "An attachment name must contain 1 to 255 UTF-8 bytes without slashes or control characters.",
	"path must contain valid relative segments":                            "The attachment path contains an invalid relative segment.",
	"invalid att id":                              "The attachment ID is invalid.",
	"a folder must contain 1–10000 files":         "An attachment folder must contain 1 to 10000 files.",
	"file size must be between 0 and 2 GiB":       "An attachment file must be between 0 and 2 GiB.",
	"duplicate path":                              "The upload contains a duplicate path.",
	"a parent directory is declared as a file":    "The upload lists a parent directory as a file.",
	"declarations exceed total_bytes":             "The files exceed the declared upload size.",
	"undeclared path, wrong offset or chunk size": "The upload contains an undeclared path, an incorrect offset or an invalid chunk size.",
}

func LibraryInvalid(err error) string {
	if msg := invalidLibrary[detail(err, store.ErrInvalid)]; msg != "" {
		return msg
	}
	return InvalidLibrary
}
