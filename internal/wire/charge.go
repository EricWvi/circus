package wire

import (
	"fmt"
	"github.com/EricWvi/circus/gen/go/circus/v1"
	"strings"

	"github.com/EricWvi/circus/internal/memoryfmt"
	"google.golang.org/protobuf/proto"
	"google.golang.org/protobuf/reflect/protoreflect"
)

// repeatedLimits caps the element count of every repeated field in the
// schema, matched by full name. The decoder and Charge both use it.
var repeatedLimits = [...]struct {
	name  protoreflect.FullName
	limit int
}{
	{"circus.v1.CheckTerminalBusyRequest.terminal_ids", 8},
	{"circus.v1.TerminalResult.busy_terminal_ids", 8},
	{"circus.v1.TerminalReport.live", 4094}, {"circus.v1.TerminalReport.exited", 8190},
	{"circus.v1.JobSnapshot.jobs", MaxSnapshotJobs},
	{"circus.v1.ListDirectoryResult.entries", MaxDirectoryEntries},
	{"circus.v1.ListSessionFilesResponse.entries", MaxSessionFileEntries},
	{"circus.v1.SessionGitStatus.conflicts", MaxSessionGitChanges},
	{"circus.v1.SessionGitStatus.staged", MaxSessionGitChanges},
	{"circus.v1.SessionGitStatus.unstaged", MaxSessionGitChanges},
	{"circus.v1.GetSessionGitDiffResponse.hunks", MaxDecodeNodes - 6},
	{"circus.v1.SearchSessionFilesResponse.paths", MaxSearchFiles},
	{"circus.v1.SearchSessionFileContentsResponse.files", MaxSearchFiles},
	{"circus.v1.SessionFileContentMatches.lines", MaxSearchLines},
	{"circus.v1.SessionFileLineMatch.ranges", MaxDecodeNodes - 5},
	{"circus.v1.ScanNativeMemoryResult.Scan.files", memoryfmt.MaxFiles},
	{"circus.v1.ScanNativeMemoryResult.Scan.skipped", memoryfmt.MaxFiles},
	{"circus.v1.ToolOutput.content", 128},
	{"circus.v1.ProjectContextResult.files", MaxProjectContextFiles},
	{"circus.v1.BashRequest.working_dirs", 256},
	{"circus.v1.CallUpdate.DeviceOffline.online_devices", 256},
	{"circus.v1.WorkerEvent.Nudge.reasons", 6},
	{"circus.v1.AppendTranscript.entries", MaxDecodeNodes - 3},
	{"circus.v1.ReportTurn.deferred_input_ids", 32},
	{"circus.v1.ReportTurn.approval_input_ids", 32},
	{"circus.v1.ReportTurn.Persisted.input_ids", 32},
	{"circus.v1.ReportTurn.Persisted.call_ids", 1024},
	{"circus.v1.ReportTurn.Persisted.jobs", 1024},
	{"circus.v1.ReportTurn.Persisted.late_call_ids", 16},
	{"circus.v1.PatchSessionState.cwds", 256},
	{"circus.v1.PatchSessionState.files", 4096},
	{"circus.v1.PatchSessionState.returned_call_ids", 1024},
	{"circus.v1.PatchSessionState.bgtasks_started", 64},
	{"circus.v1.PatchSessionState.bgtasks_ended", 64},
	{"circus.v1.PatchSessionState.handed_jobs", 1024},
	{"circus.v1.PatchSessionState.awaiting_call_ids", 16},
	{"circus.v1.GetSessionState.sections", 7},
	{"circus.v1.SessionState.cwds", 256},
	{"circus.v1.SessionState.files", 4096},
	{"circus.v1.SessionState.jobs", 1024},
	{"circus.v1.SessionState.calls", 1040},
	{"circus.v1.SessionState.grants", 32},
	{"circus.v1.SessionState.bgtask_stop_ids", 64},
	{"circus.v1.Recovery.calls", 1040},
	{"circus.v1.Recovery.lost_bgtasks", 64},
	{"circus.v1.PublishEvents.events", 128},
	{"circus.v1.ResumeLeases.leases", 64},
	{"circus.v1.CodexTunnelOpen.artifacts", 64},
	{"circus.v1.Attach.agents", 16},
	{"circus.v1.ReportAgents.agents", 16},
	{"circus.v1.WorkerEvent.AgentsWanted.agents", 16},
	{"circus.v1.SessionReply.TranscriptPage.entries", MaxDecodeNodes - 3},
	{"circus.v1.SessionReply.TranscriptKeys.subpaths", 1024},
	{"circus.v1.SessionReply.Inputs.inputs", 32},
	{"circus.v1.SessionReply.Inputs.Input.attachments", 320},
	{"circus.v1.LibraryItem.versions", 8000},
	{"circus.v1.SessionReply.Devices.devices", 256},
	{"circus.v1.SessionReply.Resumed.leases", 64},
	{"circus.v1.SessionReply.LaunchEnv.env", 72},

	{"circus.v1.AttachmentTransferRequest.DeclareFiles.files", 1000},
	{"circus.v1.AttachmentReply.Items.items", 100},
	{"circus.v1.AgentRequest.Usage.agents", MaxDecodeFields - 2},
	{"circus.v1.AgentReply.Usage.entries", 128},
	{"circus.v1.AgentReply.Usage.Entry.windows", 16},
	{"circus.v1.AgentReply.Usage.Entry.efforts", 8},
	{"circus.v1.AgentReply.Usage.Entry.speeds", 2},
	{"circus.v1.OfferedModel.supported_efforts", 8},
	{"circus.v1.OfferedModel.supported_speeds", 2},
	{"circus.v1.WorkerEvent.ProvidersWanted.providers", 33},
	{"circus.v1.AgentReply.Agents.agents", 1000},
	{"circus.v1.AgentReply.Team.sessions", 100},
	{"circus.v1.AgentReply.Team.Entry.busy_agents", 8},
	{"circus.v1.AgentReply.Team.BusyAgent.issue_numbers", 16},
	{"circus.v1.AttachmentReply.Entries.entries", 200},
	{"circus.v1.ListFolderEntriesResponse.entries", 200},
	{"circus.v1.ProviderUsage.windows", 16},
	{"circus.v1.ListSessionsResponse.sessions", 1000},
	{"circus.v1.ListApprovalsResponse.approvals", 32},
	{"circus.v1.PrepareLedgerRequest.files", MaxLedgerSnapshotFiles},
	{"circus.v1.CollectLedgerRequest.known", MaxLedgerSnapshotFiles},
	{"circus.v1.CollectLedgerResult.changes", MaxLedgerSnapshotFiles},
	{"circus.v1.CollectLedgerResult.reverted", MaxLedgerSnapshotFiles},
	{"circus.v1.CollectLedgerResult.problems", 1024},
	{"circus.v1.RebaseLedgerRequest.edits", MaxLedgerSnapshotFiles},

	// Request list bounds leave the application room to return its own
	// rejection for values above the business limits.
	{"circus.v1.IssueRequest.Create.depends_on", MaxDecodeFields - 2},
	{"circus.v1.IssueRequest.Update.add_depends_on", MaxDecodeFields - 2},
	{"circus.v1.IssueRequest.Update.remove_depends_on", MaxDecodeFields - 2},
	{"circus.v1.IssueRequest.Comments.comment_ids", MaxDecodeFields - 2},
	{"circus.v1.IssueRequest.Search.queries", MaxDecodeFields - 2},
	{"circus.v1.Issue.depends_on", 64},
	{"circus.v1.IssueReply.ReadResult.children", 1000},
	{"circus.v1.IssueReply.ReadResult.dependencies", 64},
	{"circus.v1.IssueReply.ReadResult.participants", MaxDecodeNodes - 3},
	{"circus.v1.IssueReply.ReadResult.comments", MaxDecodeNodes - 4},

	{"circus.v1.IssueReply.CommentsResult.comments", 50},
	{"circus.v1.IssueReply.UpdatesResult.issues", MaxDecodeNodes - 3},
	{"circus.v1.IssueReply.UpdatesResult.Entry.comments", MaxDecodeNodes - 4},

	{"circus.v1.IssueReply.BriefResult.issues", MaxDecodeNodes - 3},
	{"circus.v1.IssueReply.BriefResult.unowned_issues", 50},
	{"circus.v1.IssueReply.BriefResult.Entry.open_dependencies", 64},
	{"circus.v1.IssueReply.BriefResult.Entry.participants", MaxDecodeNodes - 4},
	{"circus.v1.IssueReply.SearchResult.hits", 50},
	{"circus.v1.IssueReply.SearchResult.Hit.matched", 8},
	{"circus.v1.RebaseLedgerRequest.known", MaxLedgerSnapshotFiles},
}

// repeatedLimit returns the slot of a capped repeated field in
// repeatedLimits and its cap, or -1 and MaxDecodeFields for any other field.
func repeatedLimit(name protoreflect.FullName) (slot, limit int) {
	for i, r := range repeatedLimits {
		if r.name == name {
			return i, r.limit
		}
	}
	return -1, MaxDecodeFields
}

// decodedCost is the one estimate of the live memory a decoded message owns:
// retained copies, objects, pointer/string slices and size classes for an
// encoded size n with the given node and field counts. It is deliberately
// conservative; never rely on proto.Size for retained memory.
func decodedCost(n, nodes, fields int64) int64 { return 2*n + 256*nodes + 64*fields + 4096 }

// Charge validates the tree bounds of a message built in process (depth,
// nodes, fields, repeated-field caps, maxBytes) before Size or cloning, and
// returns its decoded cost. Its recursive walk has depth <= 64 and retains no
// message after return. Received data uses the pre-Unmarshal scanner instead.
func Charge(m proto.Message, maxBytes int) (int64, error) {
	if m == nil || !m.ProtoReflect().IsValid() || maxBytes < 1 {
		return 0, fmt.Errorf("charge: invalid message")
	}
	nodes, fields := int64(0), int64(0)
	payload := int64(0)
	var linkBytes int
	var walk func(protoreflect.Message, int) error
	walk = func(msg protoreflect.Message, depth int) error {
		nodes++
		if depth > 64 || nodes > MaxDecodeNodes {
			return fmt.Errorf("charge: message tree too deep or wide")
		}
		payload += int64(len(msg.GetUnknown()))
		var failure error
		msg.Range(func(f protoreflect.FieldDescriptor, v protoreflect.Value) bool {
			count := 1
			if f.IsList() {
				count = v.List().Len()
			}
			fields += int64(count)
			_, limit := repeatedLimit(f.FullName())
			if count > limit || fields > MaxDecodeFields || f.IsMap() {
				failure = fmt.Errorf("charge: repeated field limit: %s", f.FullName())
				return false
			}
			visit := func(v protoreflect.Value) error {
				switch f.Kind() {
				case protoreflect.MessageKind:
					return walk(v.Message(), depth+1)
				case protoreflect.StringKind:
					if f.FullName() == "circus.v1.SessionFileEntry.link_target" {
						linkBytes += len(v.String())
						if len(v.String()) > MaxSessionLinkTargetBytes || linkBytes > MaxSessionListingLinkBytes {
							return ErrTooLarge
						}
					}
					payload += int64(len(v.String()))
				case protoreflect.BytesKind:
					payload += int64(len(v.Bytes()))
				}
				return nil
			}
			if f.IsList() {
				for i := 0; i < count; i++ {
					if failure = visit(v.List().Get(i)); failure != nil {
						break
					}
				}
			} else {
				failure = visit(v)
			}
			if payload > int64(maxBytes) {
				failure = ErrTooLarge
			}
			return failure == nil
		})
		return failure
	}
	if err := walk(m.ProtoReflect(), 0); err != nil {
		return 0, err
	}
	n := proto.Size(m)
	if n > maxBytes {
		return 0, ErrTooLarge
	}
	return decodedCost(int64(n), nodes, fields), nil
}

// CloneOwned copies a message whose tree has already passed Charge, including
// string backing storage. proto.Clone alone can retain an arbitrarily large
// caller-owned backing string through a tiny substring. The bounded walk owns
// only the cloned protobuf tree and at most 64 stack frames.
func CloneOwned(m proto.Message) proto.Message {
	out := proto.Clone(m)
	var detach func(protoreflect.Message)
	detach = func(msg protoreflect.Message) {
		msg.Range(func(f protoreflect.FieldDescriptor, v protoreflect.Value) bool {
			if f.IsList() {
				list := v.List()
				for i := 0; i < list.Len(); i++ {
					if f.Kind() == protoreflect.StringKind {
						list.Set(i, protoreflect.ValueOfString(strings.Clone(list.Get(i).String())))
					} else if f.Kind() == protoreflect.MessageKind {
						detach(list.Get(i).Message())
					}
				}
			} else if f.Kind() == protoreflect.StringKind {
				msg.Set(f, protoreflect.ValueOfString(strings.Clone(v.String())))
			} else if f.Kind() == protoreflect.MessageKind {
				detach(v.Message())
			}
			return true
		})
	}
	detach(out.ProtoReflect())
	return out
}

// Terminal reports whether a CallUpdate is an actual call outcome. Unknown
// and the operation-scoped NOT_FOUND answer do not settle a call.
func Terminal(u *circusv1.CallUpdate) bool {
	if r := u.GetRejected(); r != nil && r.GetCode() == circusv1.CallUpdate_Rejected_CODE_NOT_FOUND {
		return false
	}
	return u.GetResult() != nil || u.GetOffline() != nil || u.GetLost() != nil || u.GetRejected() != nil || u.GetCancelled() != nil
}
