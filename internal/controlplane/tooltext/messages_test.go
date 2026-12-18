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
		fmt.Sprintf(InvalidCwd, "/missing", "no such file or directory"),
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
		AttachmentCleared,
		AttachmentImmutable,
		VersionLimit,
		LibraryMissing,
		LibraryUnavailable,
		fmt.Sprintf(Uploads, store.MaxLibraryUploads),
		fmt.Sprintf(Quota, 1073741824),
		Busy,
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
		AttachmentReplyLimit,
		fmt.Sprintf(InvalidModel, "example"),
		MissingAgentOperation,
		MessageSize,
		InvalidAgent,
		fmt.Sprintf(MainMissing, "otter"),
		fmt.Sprintf(ItemLimit, store.MaxSessionAttachments),
		fmt.Sprintf(LibraryFileLimit, store.MaxLibraryFileBytes),
		fmt.Sprintf(MissingFile, "example"),
		AgentTargetMissing,
		fmt.Sprintf(InvalidTarget, "otter"),
		InvalidName("bad name"),
		fmt.Sprintf(PeerThreadLost, "otter"),
		LibraryPage,
		AgentLimit("otter", &store.LimitError{What: store.LimitBusyAgents, Max: store.MaxBusyAgents}),
		AgentLimit("otter", store.ErrLimit),
		AgentLimit("otter", store.ErrModelQueueFull),
		AgentLimit("otter", &store.LimitError{What: store.LimitSessions, Max: 25}),
		// This snapshot illustrates a queue size independent of the live capacity.
		AgentLimit("otter", &store.LimitError{What: store.LimitPendingInputs, Count: 16}),
		AgentLimit("otter", &store.LimitError{What: store.LimitPeerMessages, Max: store.MaxPeerNotes}),
	}
	messages = append(messages, issueRejections(t)...)
	messages = append(messages,
		LibraryInvalid(fileError(nil)),
		LibraryInvalid(fileError([]store.LibraryFileSpec{{Path: "a/b"}, {Path: "a"}})),
		LibraryInvalid(store.InvalidDeclarationSize),
		LibraryInvalid(fileError([]store.LibraryFileSpec{{Path: "a"}, {Path: "a"}})),
		LibraryInvalid(fileError([]store.LibraryFileSpec{{Path: "a", Size: -1}})),
		LibraryInvalid(store.CheckLibraryID("bad", "att_")),
		LibraryInvalid(store.CheckLibraryName("/")),
		LibraryInvalid(store.CheckLibraryPath("a/..")),
		LibraryInvalid(store.InvalidUploadChunk),
	)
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
