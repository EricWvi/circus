package tooltext

import (
	"errors"
	"fmt"

	"github.com/EricWvi/circus/internal/store"
)

func InvalidName(name string) string {
	return fmt.Sprintf("The session name %.48q is reserved or invalid. Names must be 1 to %d bytes of lowercase letters and digits separated by single hyphens.", name, store.MaxSessionNameBytes)
}

// Never forward arbitrary wrapped text to the model.
func AgentLimit(name string, err error) string {
	if errors.Is(err, store.ErrModelQueueFull) {
		return fmt.Sprintf("The last input slot for %s requires an available model.", name)
	}
	var limit *store.LimitError
	if errors.As(err, &limit) {
		switch limit.What {
		case store.LimitSessions:
			return fmt.Sprintf("The user has reached the session limit of %d.", limit.Max)
		case store.LimitPendingInputs:
			return fmt.Sprintf("The input queue for %s is full with %d pending inputs.", name, limit.Count)
		case store.LimitPeerMessages:
			return fmt.Sprintf("Session %s has reached its limit of %d pending peer messages.", name, limit.Max)
		case store.LimitBusyAgents:
			return fmt.Sprintf("The main session has reached its limit of %d busy agents.", limit.Max)
		}
	}
	return "The agent operation exceeds a limit."
}

func IssueError(number uint64, err error) string {
	subject := "The issue"
	if number != 0 {
		subject = fmt.Sprintf("Issue #%d", number)
	}
	switch {
	case errors.Is(err, store.ErrInvalid):
		var reason store.InvalidReason
		if errors.As(err, &reason) {
			switch reason {
			case store.InvalidIssueTitle:
				return "The issue title must be one line of valid UTF-8, 1 to 512 bytes."
			case store.InvalidIssueBody:
				return "The body must be valid UTF-8 and at most 256 KiB."
			case store.InvalidEmptyComment:
				return "The comment body must contain at least one byte."
			case store.InvalidIssueNumber:
				return "An issue number is required."
			case store.InvalidDependencyNumbers:
				return "Dependency numbers must be distinct and nonzero."
			case store.InvalidIssueTypePriority:
				return "The issue type or priority is invalid."
			case store.InvalidDependencyOverlap:
				return "The same dependency cannot be added and removed together."
			case store.InvalidCommentCount:
				return "The request requires 1 to 50 distinct comment IDs."
			case store.InvalidCommentIDs:
				return "Comment IDs must be distinct and each match [a-z2-7]{8}."
			case store.InvalidQueryCount:
				return "The request requires 1 to 8 search queries."
			case store.InvalidSearchQuery:
				return "Each search query must be valid UTF-8, 1 to 256 bytes."
			case store.InvalidDuplicateQuery:
				return "Search queries must be distinct when case is ignored."
			}
		}
		return "The issue request is invalid."
	case errors.Is(err, store.ErrNotFound):
		var ref *store.IssueNotFoundError
		if errors.As(err, &ref) {
			if ref.CommentID == "" {
				return fmt.Sprintf("The requested issue #%d was not found in this project.", ref.Number)
			}
			if store.ValidIssueCommentID(ref.CommentID) {
				return fmt.Sprintf("The requested comment %s on issue #%d was not found in this project.", ref.CommentID, ref.Number)
			}
		}
		return "The requested issue or session was not found."
	case errors.Is(err, store.ErrLimit):
		var limit *store.LimitError
		if errors.As(err, &limit) {
			switch limit.What {
			case store.LimitDependencyList, store.LimitProjectIssues, store.LimitIssueChildren, store.LimitIssueDependencies, store.LimitIssueComments, store.LimitOwnershipChange:
				request := "The request"
				if number != 0 {
					request = fmt.Sprintf("The request for issue #%d", number)
				}
				return fmt.Sprintf("%s exceeds the limit of %d %s.", request, limit.Max, limit.What)
			}
		}
		return "The request exceeds an issue limit."
	case errors.Is(err, store.ErrIssueNotParticipant):
		return fmt.Sprintf("The calling agent does not participate in issue #%d.", number)
	case errors.Is(err, store.ErrIssueCycle):
		var cycle *store.IssueCycleError
		if errors.As(err, &cycle) && (cycle.Graph == "parent" || cycle.Graph == "dependency") && len(cycle.Path) > 1 {
			graph := cycle.Graph + " graph: " + store.FormatIssueNumbers(cycle.Path, " -> ")
			if len(graph) > 12000 {
				return subject + " would be part of an issue relation cycle."
			}
			return "The change would create a cycle in the " + graph + "."
		}
		return "The change would create an issue relation cycle."
	case errors.Is(err, store.ErrIssueChildrenOpen):
		var children *store.OpenChildrenError
		if errors.As(err, &children) && len(children.Numbers) > 0 {
			return subject + " has open direct children: " + store.FormatIssueNumbers(children.Numbers, ", ") + "."
		}
		return subject + " has open direct children."
	case errors.Is(err, store.ErrIssueSummaryMissing):
		return subject + " lacks the required summary heading."
	default:
		return IssueUnavailable
	}
}

func LibraryInvalid(err error) string {
	var reason store.InvalidReason
	if errors.As(err, &reason) {
		switch reason {
		case store.InvalidLibraryName:
			return "An attachment name must contain 1 to 255 UTF-8 bytes without slashes or control characters."
		case store.InvalidLibrarySegment:
			return "The attachment path contains an invalid relative segment."
		case store.InvalidAttachmentID:
			return "The attachment ID is invalid."
		case store.InvalidFileCount:
			return "An attachment folder must contain 1 to 10000 files."
		case store.InvalidFileSize:
			return "An attachment file must be between 0 and 2 GiB."
		case store.InvalidDuplicatePath:
			return "The upload contains a duplicate path."
		case store.InvalidParentFile:
			return "The upload lists a parent directory as a file."
		case store.InvalidDeclarationSize:
			return "The files exceed the declared upload size."
		case store.InvalidUploadChunk:
			return "The upload contains an undeclared path, an incorrect offset or an invalid chunk size."
		case store.InvalidLibraryPathLength:
			return fmt.Sprintf(LibraryPathLimit, store.MaxLibraryPathBytes)
		}
	}
	return InvalidLibrary
}
