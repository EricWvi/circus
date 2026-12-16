package tooltext

import (
	"fmt"
	"maps"
	"os"
	"slices"
	"strings"
	"testing"

	pb "github.com/EricWvi/circus/gen/go/circus/v1"
	"github.com/EricWvi/circus/internal/store"
)

func TestRejections(t *testing.T) {
	messages := []string{
		fmt.Sprintf(Shutdown, "otter"),
		fmt.Sprintf(Full, "otter"),
		fmt.Sprintf(ThreadLost, "otter"),
		fmt.Sprintf(AgentMissing, "otter"),
		fmt.Sprintf(NameTaken, "otter"),
		AgentUnavailable,
		MainOnly,
		NoAgents,
		fmt.Sprintf(MainDeleting, "otter"),
		Kinds,
		IssuesOff,
		fmt.Sprintf(IssueMissing, 12),
		fmt.Sprintf(Model, "example"),
		fmt.Sprintf(Effort, "high", "example"),
		fmt.Sprintf(Effort, "ultra", "claude-example"),
		fmt.Sprintf(Offline, "otter"),
		fmt.Sprintf(StartDir, "otter"),
		fmt.Sprintf(TeamLimit, "main", 524288),
		fmt.Sprintf(PeerMissing, "otter"),
		fmt.Sprintf(Deleting, "otter"),
		fmt.Sprintf(Archived, "otter"),
		fmt.Sprintf(ReadOnly, "otter"),
		fmt.Sprintf(SessionMissing, "otter"),
		fmt.Sprintf(SessionAlive, "otter"),
		fmt.Sprintf(TurnMissing, "otter", 12, 12),
		fmt.Sprintf(PageToken, "otter", 12),
		fmt.Sprintf(PageOffset, "otter", 12),
		Unsupported,
		fmt.Sprintf(Preparation, "otter", Workspace(pb.WorkspaceError_WORKSPACE_ERROR_SETUP_FAILED)),
		IssueUnavailable,
		ProjectDeleting,
		IssueMain,
		AgentUpdates,
		fmt.Sprintf(IssueReplyLimit, 1048576),
		Body,
		MissingOperation,
		UpdateNumber,
		UpdateToken,
		fmt.Sprintf(NoIssues, "otter"),
		fmt.Sprintf(Unowned, 12),
		fmt.Sprintf(Owned, "otter", 12),
		fmt.Sprintf(OwnerAlive, "otter", 12),
		fmt.Sprintf(TargetArchived, "otter"),
		OwnerConflict,
		fmt.Sprintf(FileRoot, "example"),
		FilePath,
		OutsideRoot,
		Reserved,
		NoContent,
		Markdown,
		ByteCount,
		DeviceBusy,
		FileLimit,
		FileUnavailable,
		DeviceUnavailable,
		InvalidLease,
		Canceled,
		LibraryDeleting,
		LibraryMissing,
		LibraryUnavailable,
		fmt.Sprintf(Uploads, store.MaxLibraryUploads),
		fmt.Sprintf(Quota, 1073741824),
		LibraryBusy,
		fmt.Sprintf(LibraryNameLimit, store.MaxLibraryNameBytes),
		fmt.Sprintf(LibraryPathLimit, store.MaxLibraryPathBytes),
		DevicePathLimit,
		fmt.Sprintf(LibraryCountLimit, store.MaxLibraryFiles),
		fmt.Sprintf(Downloads, 8, 64),
		InvalidLibrary,
		fmt.Sprintf(DeviceDirectory, "otter"),
		fmt.Sprintf(LibraryDevice, "otter"),
		UnexpectedTransfer,
		InvalidIssue,
		IssueBusy,
		LibraryReplyLimit,
		AgentBusy,
		fmt.Sprintf(InvalidModel, "example"),
		MissingAgentOperation,
		MessageSize,
		InvalidAgent,
		fmt.Sprintf(MainMissing, "otter"),
		fmt.Sprintf(ItemLimit, store.MaxLibraryItems),
		fmt.Sprintf(LibraryFileLimit, store.MaxLibraryFileBytes),
		fmt.Sprintf(MissingFile, "example"),
		fmt.Sprintf(SetupOutput, "Build failed"),
		AgentTargetMissing,
		fmt.Sprintf(InvalidTarget, "otter"),
		InvalidName("bad name"),
		WorkspaceFailure(pb.WorkspaceError_WORKSPACE_ERROR_IO, "fatal: cannot lock ref 'refs/heads/agent/otter'\ncleanup failed (remove branch)"),
		fmt.Sprintf(PeerThreadLost, "otter"),
		LibraryPage,
		AgentLimit("otter", store.ErrLimit),
		AgentLimit("otter", fmt.Errorf("%w: private diagnostic", store.ErrLimit)),
		AgentLimit("otter", store.ErrModelQueueFull),
		AgentLimit("otter", fmt.Errorf("%w: user %q has 25 sessions", store.ErrLimit, "private")),
		AgentLimit("otter", fmt.Errorf("%w: 16 inputs not yet persisted", store.ErrLimit)),
		AgentLimit("otter", fmt.Errorf("%w: otter has 31 unpersisted peer messages", store.ErrLimit)),
		IssueError(12, fmt.Errorf("query: %w", fmt.Errorf("%w: issue #99", store.ErrNotFound))),
		IssueError(12, fmt.Errorf("%w: comment abcdefgh on issue #12", store.ErrNotFound)),
		IssueError(12, fmt.Errorf("%w: at most 64 dependencies per list", store.ErrLimit)),
		IssueError(0, fmt.Errorf("%w: at most 64 dependencies per list", store.ErrLimit)),
		IssueError(12, store.ErrIssueNotParticipant),
		IssueError(12, fmt.Errorf("%w: parent graph: #12 -> #2 -> #12", store.ErrIssueCycle)),
		IssueError(12, fmt.Errorf("%w: close these direct children first: #4, #5", store.ErrIssueChildrenOpen)),
		IssueError(12, store.ErrIssueSummaryMissing),
	}
	for _, kind := range []error{store.ErrInvalid, store.ErrNotFound, store.ErrLimit, store.ErrIssueCycle, store.ErrIssueChildrenOpen} {
		messages = append(messages, IssueError(12, fmt.Errorf("%w: private diagnostic", kind)))
	}
	for _, reason := range slices.Sorted(maps.Keys(invalidIssue)) {
		messages = append(messages, IssueError(12, fmt.Errorf("%w: %s", store.ErrInvalid, reason)))
	}
	for _, reason := range slices.Sorted(maps.Keys(invalidLibrary)) {
		messages = append(messages, LibraryInvalid(fmt.Errorf("%w: %s", store.ErrInvalid, reason)))
	}
	for _, code := range slices.Sorted(maps.Keys(pb.WorkspaceError_name)) {
		messages = append(messages, Workspace(pb.WorkspaceError(code)))
	}
	for _, code := range slices.Sorted(maps.Keys(pb.RawFileResult_Failure_Code_name)) {
		messages = append(messages, FileFailure("report.md", pb.RawFileResult_Failure_Code(code)))
	}
	for _, msg := range messages {
		if !strings.HasSuffix(msg, ".") || msg[0] < 'A' || msg[0] > 'Z' || strings.Contains(msg, "private") || strings.Contains(msg, "store:") || strings.Contains(msg, "CODE_") || strings.Contains(msg, "WORKSPACE_ERROR_") {
			t.Errorf("invalid rejection: %q", msg)
		}
	}
	got := strings.Join(messages, "\n") + "\n"
	want, err := os.ReadFile("testdata/rejections.txt")
	if err != nil {
		t.Fatal(err)
	}
	if got != string(want) {
		t.Errorf("rejection wording changed, got:\n%s", got)
	}
}
