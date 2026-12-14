package store

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"unicode/utf8"
)

const (
	MaxProjectIssues     = 10000
	MaxIssueComments     = 2000
	MaxIssueDependencies = 64
	MaxIssueChildren     = 1000
	MaxIssueBodyBytes    = 256 << 10
	IssuePreviewBytes    = 1024
	IssueBriefTextBytes  = 256
	MaxIssueCommentRead  = 50
	MaxBriefUnowned      = 50
	// A single worker reply cannot decode this many timeline messages.
	MaxIssueTimelinePreviews = 8192
	MaxIssueSearchHits       = 50
)

var (
	ErrIssueCycle          = errors.New("issue cycle")
	ErrIssueChildrenOpen   = errors.New("issue has open children")
	ErrIssueSummaryMissing = errors.New("put a line \"## 总结\" or \"## Summary\" first in the issue body")
	ErrIssueNotParticipant = errors.New("the calling agent does not participate in this issue")
)

type IssueType int32
type IssuePriority int32
type IssueState int32

const (
	IssueOpen IssueState = iota + 1
	IssueClosed
	IssueAll
)

func (t IssueType) Valid() bool     { return t >= 1 && t <= 3 }
func (p IssuePriority) Valid() bool { return p >= 1 && p <= 4 }

type Issue struct {
	ProjectID                string
	Number                   uint64
	Title, Body              string
	Type                     IssueType
	Priority                 IssuePriority
	Parent                   uint64
	Dependencies             []uint64
	AuthorID, AuthorName     string
	OwnerID, OwnerName       string
	CreatedAt, UpdatedAt     int64
	ClosedAt                 int64
	Children, ClosedChildren uint32
}

type IssuePatch struct {
	Title, Body                         *string
	Type                                *IssueType
	Priority                            *IssuePriority
	Parent                              *uint64
	AddDependencies, RemoveDependencies []uint64
}

type IssueRef struct {
	Number uint64
	Title  string
	Open   bool
}

type IssueParticipant struct {
	SessionID, Name string
	JoinedAt        int64
	State           SessionState
	Preparing       bool
}

type IssueCommentKind int32

const (
	IssueCommentUser IssueCommentKind = iota + 1
	IssueCommentOwnerChange
)

type IssueOwnerChange struct {
	PreviousID, PreviousName string
	NewID, NewName           string
}

type IssueComment struct {
	ID, AuthorID, AuthorName, Body string
	Number                         uint64
	CreatedAt, Sequence            int64
	Kind                           IssueCommentKind
	OwnerChange                    IssueOwnerChange
}

type IssueDetails struct {
	Issue
	ParentRef              *IssueRef
	ChildRefs, DependsRefs []IssueRef
	Participants           []IssueParticipant
	Comments               []IssueComment // Prefixes of at most IssuePreviewBytes+1 bytes.
}

type IssueCursor struct {
	UpdatedAt int64
	Number    uint64
}

type IssueFilter struct {
	ProjectID string
	State     IssueState
	Type      IssueType
	Priority  IssuePriority
	After     *IssueCursor
	Limit     int
}

type IssueUpdate struct {
	Number      uint64
	Title, Body *string
	Open        *bool
	Comments    []IssueComment
}

type IssueBriefEntry struct {
	Number, Parent           uint64
	Title                    string
	Type                     IssueType
	Priority                 IssuePriority
	Children, ClosedChildren uint32
	OpenDependencies         []IssueRef
	Participants             []IssueParticipant
	NewComments              uint32
	NewestComment            *IssueComment
}

type IssueSearchHit struct {
	IssueRef
	Matched []string
	Snippet string
}

type IssueOps interface {
	CreateIssue(ctx context.Context, issue Issue) (uint64, error)
	UpdateIssue(ctx context.Context, project string, number uint64, patch IssuePatch, now int64) error
	ChangeIssueOwner(ctx context.Context, project string, number uint64, actor, owner Session, beforeRelease *IssuePatch, now int64) (uint32, error)
	SetIssueClosed(ctx context.Context, project string, number uint64, closed bool, now int64) error
	AddIssueComment(ctx context.Context, project string, number uint64, author Session, body string, now int64) (string, error)
	RegisterIssueParticipant(ctx context.Context, project string, number uint64, agentID string, now int64) error

	GetIssue(ctx context.Context, project string, number uint64, previews bool) (IssueDetails, error)
	GetIssueComments(ctx context.Context, project string, number uint64, ids []string) ([]IssueComment, error)
	ListIssues(ctx context.Context, filter IssueFilter) ([]Issue, error)
	ListIssueComments(ctx context.Context, project string, number uint64, after int64, limit int) ([]IssueComment, error)
	// VisitIssueUpdates stops when visit returns false. A nonzero number selects one issue.
	VisitIssueUpdates(ctx context.Context, project, agentID string, number, after uint64, visit func(IssueUpdate) bool) error
	// VisitIssueBrief visits the forest in preorder and advances the mark even
	// when visit stops the traversal. An error from visit aborts the advance.
	VisitIssueBrief(ctx context.Context, project, authorID string, visit func(IssueBriefEntry, int) (bool, error)) error
	ListIssueBriefUnowned(ctx context.Context, project, owner string) (issues []IssueRef, totalUnowned, totalOwned int, err error)
	SearchIssues(ctx context.Context, project string, queries []string, includeClosed bool) ([]IssueSearchHit, error)
}

func CheckIssueTitle(s string) error {
	if len(s) == 0 || len(s) > 512 || !utf8.ValidString(s) || strings.ContainsAny(s, "\r\n\v\f\u0085\u2028\u2029") {
		return fmt.Errorf("%w: title must be one line of valid UTF-8, 1 to 512 bytes", ErrInvalid)
	}
	return nil
}

func CheckIssueBody(s string, comment bool) error {
	if !utf8.ValidString(s) || len(s) > MaxIssueBodyBytes {
		return fmt.Errorf("%w: body must be valid UTF-8 and at most 256 KiB", ErrInvalid)
	}
	if comment && s == "" {
		return fmt.Errorf("%w: comment body must contain at least one byte", ErrInvalid)
	}
	return nil
}

func ValidIssueCommentID(s string) bool {
	return len(s) == 8 && strings.IndexFunc(s, func(c rune) bool {
		return !(c >= 'a' && c <= 'z' || c >= '2' && c <= '7')
	}) == -1
}
