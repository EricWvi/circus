package wire

import (
	"strings"
	"testing"

	circusv1 "github.com/EricWvi/circus/gen/go/circus/v1"
	"google.golang.org/protobuf/proto"
	"google.golang.org/protobuf/reflect/protoreflect"
	"google.golang.org/protobuf/reflect/protoregistry"
	"google.golang.org/protobuf/types/dynamicpb"
)

// Every repeatedLimits entry names a real repeated field, and every repeated
// field reachable from an envelope has an entry, with exceptions for
// lists that need to be checked by their application handler.
func TestRepeatedLimitsMatchSchema(t *testing.T) {
	inTable := map[protoreflect.FullName]bool{}
	for _, r := range repeatedLimits {
		d, err := protoregistry.GlobalFiles.FindDescriptorByName(r.name)
		if err != nil {
			t.Errorf("%s: %v", r.name, err)
			continue
		}
		if f, ok := d.(protoreflect.FieldDescriptor); !ok || !f.IsList() {
			t.Errorf("%s is not a repeated field", r.name)
		}
		inTable[r.name] = true
	}
	seen := map[protoreflect.FullName]bool{}
	var walk func(protoreflect.MessageDescriptor)
	walk = func(d protoreflect.MessageDescriptor) {
		if seen[d.FullName()] {
			return
		}
		seen[d.FullName()] = true
		for i := 0; i < d.Fields().Len(); i++ {
			f := d.Fields().Get(i)
			// The handshake ignores excess features. An open refuses extra
			// artifacts with a typed INVALID. Both are bounded by their
			// envelope size before allocating decoded fields.
			exempt := f.FullName() == "circus.v1.Hello.features" || f.FullName() == "circus.v1.CodexTunnelOpen.artifacts" || f.FullName() == "circus.v1.ModelsReport.models"
			if f.IsList() && !inTable[f.FullName()] && !exempt {
				t.Errorf("repeated field %s has no entry in repeatedLimits", f.FullName())
			}
			if f.Message() != nil {
				walk(f.Message())
			}
		}
	}
	for _, m := range []proto.Message{&circusv1.DaemonUplink{}, &circusv1.DaemonDownlink{}, &circusv1.WorkerUplink{}, &circusv1.WorkerDownlink{}, &circusv1.ListSessionsResponse{}, &circusv1.ListApprovalsResponse{}} {
		walk(m.ProtoReflect().Descriptor())
	}
}

// Exercise each registered cap at its boundary, using the shortest envelope
// path to the field. This checks both the pre-allocation scanner and Charge.
func TestRepeatedLimitBoundaries(t *testing.T) {
	for _, rule := range repeatedLimits {
		t.Run(string(rule.name), func(t *testing.T) {
			var root proto.Message
			var path []protoreflect.FieldDescriptor
			var kind Kind
			for _, k := range []Kind{DaemonUplink, DaemonDownlink, WorkerUplink, WorkerDownlink} {
				// Worker report lists are checked by the report handler.
				// Exercise the catalog transport limits on a Usage reply.
				if k == WorkerUplink && (strings.HasPrefix(string(rule.name), "circus.v1.OfferedModel.") || rule.name == "circus.v1.ProviderUsage.windows") {
					continue
				}
				m := k.newMessage()
				if p := pathToField(m.ProtoReflect().Descriptor(), rule.name, map[protoreflect.FullName]bool{}); p != nil {
					root, path, kind = m, p, k
					break
				}
			}
			if root == nil {
				// User-facing RPC responses are not link envelopes.
				d, err := protoregistry.GlobalFiles.FindDescriptorByName(rule.name)
				if err != nil {
					t.Fatal(err)
				}
				f := d.(protoreflect.FieldDescriptor)
				root = dynamicpb.NewMessage(f.ContainingMessage())
				path = []protoreflect.FieldDescriptor{f}
			}
			m := root.ProtoReflect()
			for _, f := range path[:len(path)-1] {
				if f.IsList() {
					m = m.Mutable(f).List().AppendMutable().Message()
				} else {
					m = m.Mutable(f).Message()
				}
			}
			list := m.Mutable(path[len(path)-1]).List()
			for range rule.limit {
				list.Append(list.NewElement())
			}
			if _, err := Charge(root, DefaultMaxMessageBytes); err != nil {
				t.Fatalf("boundary rejected by Charge: %v", err)
			}
			if kind != 0 {
				data, err := proto.Marshal(root)
				if err != nil {
					t.Fatal(err)
				}
				if _, err := Decode(kind, data, DefaultMaxMessageBytes); err != nil {
					t.Fatalf("boundary rejected by Decode: %v", err)
				}
			}
			list.Append(list.NewElement())
			if _, err := Charge(root, DefaultMaxMessageBytes); err == nil {
				t.Fatal("Charge accepted excess elements")
			}
			if kind != 0 {
				data, err := proto.Marshal(root)
				if err != nil {
					t.Fatal(err)
				}
				if _, err := Decode(kind, data, DefaultMaxMessageBytes); err == nil {
					t.Fatal("Decode accepted excess elements")
				}
			}
		})
	}
}

func pathToField(d protoreflect.MessageDescriptor, target protoreflect.FullName, seen map[protoreflect.FullName]bool) []protoreflect.FieldDescriptor {
	if seen[d.FullName()] {
		return nil
	}
	seen[d.FullName()] = true
	defer delete(seen, d.FullName())
	var best []protoreflect.FieldDescriptor
	for i := 0; i < d.Fields().Len(); i++ {
		f := d.Fields().Get(i)
		if f.FullName() == target {
			return []protoreflect.FieldDescriptor{f}
		}
		if f.Message() != nil {
			if path := pathToField(f.Message(), target, seen); path != nil && (best == nil || len(path)+1 < len(best)) {
				best = append([]protoreflect.FieldDescriptor{f}, path...)
			}
		}
	}
	return best
}

// The caps are copied literally from docs/wire/transport.md, "Decode limits" ("Structure
// limits"), so changing a value in repeatedLimits without the document, or
// the reverse, fails here. Do not derive these numbers from the table.
func TestRepeatedLimitsMatchWireDoc(t *testing.T) {
	want := map[protoreflect.FullName]int{
		"circus.v1.CheckTerminalBusyRequest.terminal_ids": 8,
		"circus.v1.TerminalResult.busy_terminal_ids":      8,
		"circus.v1.TerminalReport.live":                   4094, "circus.v1.TerminalReport.exited": 8190,
		"circus.v1.JobSnapshot.jobs":                        4096,
		"circus.v1.ListDirectoryResult.entries":             1000,
		"circus.v1.ListSessionFilesResponse.entries":        5000,
		"circus.v1.SessionGitStatus.conflicts":              5000,
		"circus.v1.SessionGitStatus.staged":                 5000,
		"circus.v1.SessionGitStatus.unstaged":               5000,
		"circus.v1.GetSessionGitDiffResponse.hunks":         8186,
		"circus.v1.SearchSessionFilesResponse.paths":        200,
		"circus.v1.SearchSessionFileContentsResponse.files": 200,
		"circus.v1.SessionFileContentMatches.lines":         2000,
		"circus.v1.SessionFileLineMatch.ranges":             8187,
		"circus.v1.ScanNativeMemoryResult.Scan.files":       200,
		"circus.v1.ScanNativeMemoryResult.Scan.skipped":     200,
		"circus.v1.ToolOutput.content":                      128,
		"circus.v1.ProjectContextResult.files":              8185,
		"circus.v1.BashRequest.working_dirs":                256,
		"circus.v1.CallUpdate.DeviceOffline.online_devices": 256,
		"circus.v1.WorkerEvent.Nudge.reasons":               6,
		"circus.v1.GetSessionState.sections":                7,
		"circus.v1.PatchSessionState.cwds":                  256,
		"circus.v1.SessionState.cwds":                       256,
		"circus.v1.PatchSessionState.files":                 4096,
		"circus.v1.SessionState.files":                      4096,
		"circus.v1.AppendTranscript.entries":                8189,
		"circus.v1.SessionReply.TranscriptPage.entries":     8189,
		"circus.v1.ReportTurn.deferred_input_ids":           32,
		"circus.v1.ReportTurn.approval_input_ids":           32,
		"circus.v1.ReportTurn.Persisted.input_ids":          32,
		"circus.v1.SessionReply.Inputs.Input.attachments":   320,
		"circus.v1.LibraryItem.versions":                    8000,
		"circus.v1.SessionReply.Inputs.inputs":              32,
		"circus.v1.ReportTurn.Persisted.call_ids":           1024,
		"circus.v1.ReportTurn.Persisted.jobs":               1024,
		"circus.v1.ReportTurn.Persisted.late_call_ids":      16,
		"circus.v1.PatchSessionState.awaiting_call_ids":     16,
		"circus.v1.PatchSessionState.returned_call_ids":     1024,
		"circus.v1.PatchSessionState.handed_jobs":           1024,
		"circus.v1.PatchSessionState.bgtasks_started":       64,
		"circus.v1.PatchSessionState.bgtasks_ended":         64,
		"circus.v1.SessionState.jobs":                       1024,
		"circus.v1.SessionState.calls":                      1040,
		"circus.v1.Recovery.calls":                          1040,
		"circus.v1.SessionState.grants":                     32,
		"circus.v1.Recovery.lost_bgtasks":                   64,
		"circus.v1.SessionState.bgtask_stop_ids":            64,
		"circus.v1.PublishEvents.events":                    128,
		"circus.v1.ResumeLeases.leases":                     64,
		"circus.v1.Attach.agents":                           16,
		"circus.v1.ReportAgents.agents":                     16,
		"circus.v1.WorkerEvent.AgentsWanted.agents":         16,
		"circus.v1.SessionReply.Resumed.leases":             64,
		"circus.v1.SessionReply.TranscriptKeys.subpaths":    1024,
		"circus.v1.SessionReply.Devices.devices":            256,
		"circus.v1.SessionReply.LaunchEnv.env":              72,
		"circus.v1.ListSessionsResponse.sessions":           1000,
		"circus.v1.ListApprovalsResponse.approvals":         32,
		"circus.v1.PrepareLedgerRequest.files":              4096,
		"circus.v1.CollectLedgerRequest.known":              4096,
		"circus.v1.CollectLedgerResult.changes":             4096,
		"circus.v1.CollectLedgerResult.reverted":            4096,
		"circus.v1.CollectLedgerResult.problems":            1024,
		"circus.v1.RebaseLedgerRequest.edits":               4096,
		"circus.v1.RebaseLedgerRequest.known":               4096,
		"circus.v1.AgentReply.Team.sessions":                100,
		"circus.v1.AgentReply.Team.Entry.busy_agents":       8,
		"circus.v1.AgentReply.Team.BusyAgent.issue_numbers": 16,
		"circus.v1.IssueReply.BriefResult.unowned_issues":   50,
		"circus.v1.AgentRequest.Usage.agents":               65534,
		"circus.v1.AgentReply.Usage.entries":                128,
		"circus.v1.AgentReply.Usage.Entry.windows":          16,
		"circus.v1.AgentReply.Usage.Entry.efforts":          8,
		"circus.v1.AgentReply.Agents.agents":                1000,
		"circus.v1.CodexTunnelOpen.artifacts":               64,
		"circus.v1.OfferedModel.supported_efforts":          8,
		"circus.v1.OfferedModel.supported_speeds":           2,
		"circus.v1.AgentReply.Usage.Entry.speeds":           2,
		"circus.v1.WorkerEvent.ProvidersWanted.providers":   33,
		"circus.v1.AttachmentReply.Items.items":             100,
		"circus.v1.ListFolderEntriesResponse.entries":       200,
		"circus.v1.AttachmentReply.Entries.entries":         200,
		"circus.v1.ProviderUsage.windows":                   16,

		"circus.v1.AttachmentTransferRequest.DeclareFiles.files": 1000,

		"circus.v1.IssueRequest.Create.depends_on":                 65534,
		"circus.v1.IssueRequest.Update.add_depends_on":             65534,
		"circus.v1.IssueRequest.Update.remove_depends_on":          65534,
		"circus.v1.IssueRequest.Comments.comment_ids":              65534,
		"circus.v1.IssueRequest.Search.queries":                    65534,
		"circus.v1.Issue.depends_on":                               64,
		"circus.v1.IssueReply.ReadResult.children":                 1000,
		"circus.v1.IssueReply.ReadResult.dependencies":             64,
		"circus.v1.IssueReply.ReadResult.participants":             8189,
		"circus.v1.IssueReply.ReadResult.comments":                 8188,
		"circus.v1.IssueReply.CommentsResult.comments":             50,
		"circus.v1.IssueReply.UpdatesResult.issues":                8189,
		"circus.v1.IssueReply.UpdatesResult.Entry.comments":        8188,
		"circus.v1.IssueReply.BriefResult.issues":                  8189,
		"circus.v1.IssueReply.BriefResult.Entry.open_dependencies": 64,
		"circus.v1.IssueReply.BriefResult.Entry.participants":      8188,
		"circus.v1.IssueReply.SearchResult.hits":                   50,
		"circus.v1.IssueReply.SearchResult.Hit.matched":            8,
	}
	got := map[protoreflect.FullName]int{}
	for _, r := range repeatedLimits {
		got[r.name] = r.limit
	}
	for name, limit := range want {
		if got[name] != limit {
			t.Errorf("%s: cap %d, docs/wire/transport.md says %d", name, got[name], limit)
		}
	}
	for name, limit := range got {
		if _, ok := want[name]; !ok {
			t.Errorf("%s: cap %d is not in docs/wire/transport.md", name, limit)
		}
	}
}

func TestBriefRelationLimitsApplyToEachEntry(t *testing.T) {
	first := &circusv1.IssueReply_BriefResult_Entry{}
	for i := range 64 {
		first.OpenDependencies = append(first.OpenDependencies, &circusv1.IssueReference{Number: uint64(i + 1)})
	}
	result := &circusv1.IssueReply_BriefResult{Issues: []*circusv1.IssueReply_BriefResult_Entry{first, proto.CloneOf(first)}}
	m := &circusv1.WorkerDownlink{RequestId: 1, Payload: &circusv1.WorkerDownlink_IssueReply{
		IssueReply: &circusv1.IssueReply{Result: &circusv1.IssueReply_Brief{Brief: result}},
	}}
	raw, err := proto.Marshal(m)
	if err != nil {
		t.Fatal(err)
	}
	if _, err = Decode(WorkerDownlink, raw, DefaultMaxMessageBytes); err != nil {
		t.Fatal(err)
	}
	if _, err = Charge(m, DefaultMaxMessageBytes); err != nil {
		t.Fatal(err)
	}
}

func TestSearchKeywordLimitAppliesToEachHit(t *testing.T) {
	hit := &circusv1.IssueReply_SearchResult_Hit{Matched: []string{"a", "b", "c", "d", "e", "f", "g", "h"}}
	result := &circusv1.IssueReply_SearchResult{Hits: []*circusv1.IssueReply_SearchResult_Hit{hit, proto.CloneOf(hit)}}
	m := &circusv1.WorkerDownlink{RequestId: 1, Payload: &circusv1.WorkerDownlink_IssueReply{
		IssueReply: &circusv1.IssueReply{Result: &circusv1.IssueReply_Search{Search: result}},
	}}
	raw, err := proto.Marshal(m)
	if err != nil {
		t.Fatal(err)
	}
	if _, err = Decode(WorkerDownlink, raw, DefaultMaxMessageBytes); err != nil {
		t.Fatal(err)
	}
	if _, err = Charge(m, DefaultMaxMessageBytes); err != nil {
		t.Fatal(err)
	}

	result.Hits = result.Hits[:1]
	hit.Matched = append(hit.Matched, "i")
	raw, err = proto.Marshal(m)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := Decode(WorkerDownlink, raw, DefaultMaxMessageBytes); err == nil ||
		!strings.Contains(err.Error(), "repeated field limit: circus.v1.IssueReply.SearchResult.Hit.matched") {
		t.Fatalf("Decode error = %v, want matched keyword limit", err)
	}
}
