package store

import (
	"fmt"
	"strings"
)

// InvalidReason identifies a validation failure independently of its diagnostic.
type InvalidReason uint8

const (
	InvalidIssueTitle InvalidReason = iota + 1
	InvalidIssueBody
	InvalidEmptyComment
	InvalidIssueNumber
	InvalidDependencyNumbers
	InvalidIssueTypePriority
	InvalidDependencyOverlap
	InvalidCommentCount
	InvalidCommentIDs
	InvalidQueryCount
	InvalidSearchQuery
	InvalidDuplicateQuery
	InvalidLibraryName
	InvalidLibrarySegment
	InvalidAttachmentID
	InvalidFileCount
	InvalidFileSize
	InvalidDuplicatePath
	InvalidParentFile
	InvalidDeclarationSize
	InvalidUploadChunk
	InvalidLibraryPathLength
)

func (r InvalidReason) Unwrap() error { return ErrInvalid }
func (r InvalidReason) Error() string {
	var detail string
	switch r {
	case InvalidIssueTitle:
		detail = "title must be one line of valid UTF-8, 1 to 512 bytes"
	case InvalidIssueBody:
		detail = "body must be valid UTF-8 and at most 256 KiB"
	case InvalidEmptyComment:
		detail = "comment body must contain at least one byte"
	case InvalidIssueNumber:
		detail = "issue number is required"
	case InvalidDependencyNumbers:
		detail = "dependency numbers must be distinct and nonzero"
	case InvalidIssueTypePriority:
		detail = "type and priority must be recognized, nonzero values"
	case InvalidDependencyOverlap:
		detail = "dependency add and remove lists must be disjoint"
	case InvalidCommentCount:
		detail = "give 1 to 50 distinct comment ids"
	case InvalidCommentIDs:
		detail = "comment ids must be distinct and each match [a-z2-7]{8}"
	case InvalidQueryCount:
		detail = "give 1 to 8 search queries"
	case InvalidSearchQuery:
		detail = "search query must be valid UTF-8, 1 to 256 bytes"
	case InvalidDuplicateQuery:
		detail = "search queries must be distinct after case folding"
	case InvalidLibraryName:
		detail = "name must be 1–255 UTF-8 bytes without slashes or control characters"
	case InvalidLibrarySegment:
		detail = "path must contain valid relative segments"
	case InvalidAttachmentID:
		detail = "invalid att id"
	case InvalidFileCount:
		detail = "a folder must contain 1–10000 files"
	case InvalidFileSize:
		detail = "file size must be between 0 and 2 GiB"
	case InvalidDuplicatePath:
		detail = "duplicate path"
	case InvalidParentFile:
		detail = "a parent directory is declared as a file"
	case InvalidDeclarationSize:
		detail = "declarations exceed total_bytes"
	case InvalidUploadChunk:
		detail = "undeclared path, wrong offset or chunk size"
	case InvalidLibraryPathLength:
		detail = "path exceeds 1024 bytes"
	default:
		return ErrInvalid.Error()
	}
	return ErrInvalid.Error() + ": " + detail
}

type LimitKind string

const (
	LimitSessions          LimitKind = "sessions"
	LimitPendingInputs     LimitKind = "pending inputs"
	LimitPeerMessages      LimitKind = "pending peer messages"
	LimitBusyAgents        LimitKind = "busy agents"
	LimitDependencyList    LimitKind = "dependencies per list"
	LimitProjectIssues     LimitKind = "issues per project"
	LimitIssueChildren     LimitKind = "direct children per issue"
	LimitIssueDependencies LimitKind = "direct dependencies per issue"
	LimitIssueComments     LimitKind = "comments per issue"
	LimitOwnershipChange   LimitKind = "issues in an ownership change"
)

type LimitError struct {
	What  LimitKind
	Max   int
	Count int // Current usage, which can exceed Max.
}

func (e *LimitError) Unwrap() error { return ErrLimit }
func (e *LimitError) Error() string {
	if e.What == LimitPendingInputs {
		return fmt.Sprintf("%v: %d inputs not yet persisted", ErrLimit, e.Count)
	}
	return fmt.Sprintf("%v: at most %d %s", ErrLimit, e.Max, e.What)
}

type IssueNotFoundError struct {
	Number    uint64
	CommentID string
}

func (e *IssueNotFoundError) Unwrap() error { return ErrNotFound }
func (e *IssueNotFoundError) Error() string {
	if e.CommentID != "" {
		return fmt.Sprintf("%v: comment %s on issue #%d", ErrNotFound, e.CommentID, e.Number)
	}
	return fmt.Sprintf("%v: issue #%d", ErrNotFound, e.Number)
}

type IssueCycleError struct {
	Graph string
	Path  []uint64
}

func (e *IssueCycleError) Unwrap() error { return ErrIssueCycle }
func (e *IssueCycleError) Error() string {
	return fmt.Sprintf("%v: %s graph: %s", ErrIssueCycle, e.Graph, FormatIssueNumbers(e.Path, " -> "))
}

type OpenChildrenError struct{ Numbers []uint64 }

func (e *OpenChildrenError) Unwrap() error { return ErrIssueChildrenOpen }
func (e *OpenChildrenError) Error() string {
	return fmt.Sprintf("%v: close these direct children first: %s", ErrIssueChildrenOpen, FormatIssueNumbers(e.Numbers, ", "))
}

func FormatIssueNumbers(numbers []uint64, sep string) string {
	parts := make([]string, len(numbers))
	for i, n := range numbers {
		parts[i] = fmt.Sprintf("#%d", n)
	}
	return strings.Join(parts, sep)
}
