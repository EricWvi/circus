package wire

import (
	"fmt"
	"io/fs"
	"strings"
	"unicode/utf8"

	circusv1 "github.com/EricWvi/circus/gen/go/circus/v1"
	"github.com/EricWvi/circus/internal/identifier"
	"google.golang.org/protobuf/proto"
	"google.golang.org/protobuf/reflect/protoreflect"
)

// FeatureListDirectory is the daemon Hello capability for directory queries.
const FeatureListDirectory = "device_query.list_directory"

// FeatureGitRemote is the daemon Hello capability for git remote queries.
const FeatureGitRemote = "device_query.git_remote"

const (
	FeatureSessionGit    = "device_query.session_git"
	MaxSessionGitChanges = 5000
	MaxSessionGitContent = 1 << 20
	// Three context lines on each side separate successive hunks by
	// at least seven unchanged lines, even for single-byte lines.
	MaxSessionGitHunks               = MaxSessionGitContent/7 + 1
	FeatureListSessionFiles          = "device_query.list_session_files"
	FeaturePreviewSessionFile        = "device_query.preview_session_file"
	FeatureSearchSessionFiles        = "device_query.search_session_files"
	FeatureSearchSessionFileContents = "device_query.search_session_file_contents"
	MaxSearchFiles                   = 200
	MaxSearchLines                   = 2000
	MaxSearchLineBytes               = 512
	MaxSessionFileEntries            = 5000
	MaxSessionLinkTargetBytes        = 4096
	MaxSessionListingLinkBytes       = 2 << 20
	SessionFileChunkBytes            = 192 << 10
)

// ValidSessionFilePath accepts the empty root and clean relative paths.
// Previews and transfers also accept an absolute path, including "/" itself.
func ValidSessionFilePath(path string, list bool) bool {
	if len(path) > 4096 || strings.ContainsRune(path, 0) {
		return false
	}
	if !list {
		path = strings.TrimPrefix(path, "/")
	}
	return path == "" || path != "." && fs.ValidPath(path)
}

// ValidSessionGitDiff requires a file relative to the repository root.
func ValidSessionGitDiff(path string, side circusv1.SessionGitSide) bool {
	return path != "" && ValidSessionFilePath(path, true) &&
		(side == circusv1.SessionGitSide_SESSION_GIT_SIDE_STAGED || side == circusv1.SessionGitSide_SESSION_GIT_SIDE_UNSTAGED)
}

// FileSearchInputError validates the same single-line input at both ends
// of the link. Leave regular expression diagnostics to ripgrep.
func FileSearchInputError(q *circusv1.DeviceQuery) string {
	names := q.GetSearchSessionFiles()
	value := q.GetSearchSessionFileContents().GetRequest().GetPattern()
	if names != nil {
		value = names.GetRequest().GetQuery()
	}
	if strings.ContainsAny(value, "\x00\r\n\v\f\u0085\u2028\u2029") {
		return "Search text cannot contain line breaks or NUL."
	}
	if names != nil {
		if len(value) > 256 || !utf8.ValidString(value) || strings.TrimSpace(value) == "" {
			return "Enter at least one term in up to 256 UTF-8 bytes."
		}
	} else if len(value) == 0 || len(value) > 1024 || !utf8.ValidString(value) {
		return "Enter a pattern of 1 to 1024 UTF-8 bytes."
	}
	return ""
}

// FeaturePrepareWorkspace is the daemon Hello capability for the
// PrepareWorkspaceRequest device call.
const FeaturePrepareWorkspace = "device_call.prepare_workspace"

// FeatureRemoveWorkspace is the daemon Hello capability for the
// RemoveWorkspaceRequest device call.
const FeatureRemoveWorkspace = "device_call.remove_workspace"

// FeatureMachineUpdate is the Hello capability, of either role, for
// UpdateMachine: the process runs as the installed user service.
const FeatureMachineUpdate = "machine_update"

// MaxHelloFeatures is how many Hello.features entries count; later ones
// are ignored.
const MaxHelloFeatures = 32

// HelloFeatures is the set of valid capabilities among the first
// MaxHelloFeatures entries of Hello.features: each 1-64 bytes of
// [a-z0-9_.]; others are ignored. Both links read features with it.
func HelloFeatures(features []string) map[string]struct{} {
	valid := make(map[string]struct{})
	for _, name := range features[:min(len(features), MaxHelloFeatures)] {
		if len(name) == 0 || len(name) > 64 {
			continue
		}
		if strings.IndexFunc(name, func(c rune) bool {
			return !(c >= 'a' && c <= 'z' || c >= '0' && c <= '9' || c == '_' || c == '.')
		}) == -1 {
			valid[strings.Clone(name)] = struct{}{}
		}
	}
	return valid
}

// DeviceQueryFeature returns the capability required by a recognized query.
func DeviceQueryFeature(q *circusv1.DeviceQuery) string {
	switch {
	case q.GetSessionGitStatus() != nil || q.GetSessionGitDiff() != nil:
		return FeatureSessionGit
	case q.GetSearchSessionFiles() != nil:
		return FeatureSearchSessionFiles
	case q.GetSearchSessionFileContents() != nil:
		return FeatureSearchSessionFileContents
	case q.GetListSessionFiles() != nil:
		return FeatureListSessionFiles
	case q.GetPreviewSessionFile() != nil:
		return FeaturePreviewSessionFile
	case q.GetListDirectory() != nil:
		return FeatureListDirectory
	case q.GetGitRemote() != nil:
		return FeatureGitRemote
	default:
		return ""
	}
}

// classify is the one scheduling table: Send's class and ordering key for
// every envelope payload. Raw handshake and transport-owned Fragment are
// classified too, but must still be sent on the raw Conn or by wire itself.
// Daemon job event keys are boot-wide; session operations share a session key.
// Call IDs are scoped to the link's principal; keys are not reused across links.
func classify(m proto.Message) (Class, string, error) {
	if m == nil || !m.ProtoReflect().IsValid() {
		return 0, "", fmt.Errorf("wire: missing envelope")
	}
	var name protoreflect.Name
	switch m.(type) {
	case *circusv1.DaemonUplink, *circusv1.DaemonDownlink, *circusv1.WorkerUplink, *circusv1.WorkerDownlink:
	default:
		return 0, "", fmt.Errorf("wire: unsupported envelope")
	}
	r := m.ProtoReflect()
	f := r.WhichOneof(r.Descriptor().Oneofs().ByName("payload"))
	if f == nil {
		return 0, "", fmt.Errorf("wire: missing payload")
	}
	name = f.Name()
	if name == "terminal_frame" {
		return Tunnel, "terminal/" + m.(*circusv1.DaemonUplink).GetTerminalFrame().GetOutput().GetTerminalId(), nil
	}
	if strings.HasPrefix(string(name), "terminal_") {
		return Data, "terminal/control", nil
	}
	if isTunnel(name) {
		b := body(m)
		if open, ok := b.(*circusv1.OpenCodexTunnel); ok {
			return Tunnel, tunnelKey(open.GetOpen().GetTunnelId()), nil
		}
		if frame, ok := b.(interface{ GetTunnelId() string }); ok {
			return Tunnel, tunnelKey(frame.GetTunnelId()), nil
		}
		return 0, "", fmt.Errorf("wire: missing tunnel payload")
	}
	switch name {
	case "heartbeat", "go_away", "call_ack":
		return Control, "", nil
	case "list_jobs", "stop_session_jobs", "unwatch", "attach", "resume_leases":
		// Unwatch frees a slot the client may reuse at once, so no later
		// operation may overtake it. Attach and ResumeLeases rebind the
		// connection's hints and leases: session operations and calls resent
		// after a reconnect must not overtake them, or they are fenced.
		return Barrier, "", nil
	case "job_event":
		return Data, "jobs/boot", nil
	case "dispatch_call":
		return Data, "call/" + m.(*circusv1.DaemonDownlink).GetDispatchCall().GetCall().GetCallId(), nil
	case "submit_call":
		return Data, "call/" + m.(*circusv1.WorkerUplink).GetSubmitCall().GetCall().GetCallId(), nil
	case "cancel_call", "call_query", "call_output", "call_output_wanted":
		b := r.Get(f).Message()
		id := b.Descriptor().Fields().ByName("call_id")
		return Data, "call/" + b.Get(id).String(), nil
	case "device_query", "device_query_result", "cancel_device_query":
		b := r.Get(f).Message()
		id := b.Get(b.Descriptor().Fields().ByName("request_id")).String()
		if !identifier.Valid(id, false) {
			return Data, "", nil
		}
		return Data, "device_query/" + id, nil
	case "call_update":
		return Data, "call/" + m.(*circusv1.WorkerDownlink).GetCallUpdate().GetCallId(), nil
	case "session":
		return Data, "session/" + m.(*circusv1.WorkerUplink).GetSession().GetSessionId(), nil
	case "agent":
		return Data, "agent/" + m.(*circusv1.WorkerUplink).GetAgent().GetSessionId(), nil
	case "issue":
		return Data, "issue/" + m.(*circusv1.WorkerUplink).GetIssue().GetSessionId(), nil
	case "attachment":
		return Data, "attachment/" + m.(*circusv1.WorkerUplink).GetAttachment().GetSessionId(), nil
	case "attachment_transfer", "cancel_attachment_transfer", "attachment_transfer_request", "attachment_transfer_result":
		id := body(m).(interface{ GetTransferId() string }).GetTransferId()
		return Data, libraryOrderingKey(id), nil
	case "models_report", "codex_provider_report", "codex_account_update", "codex_account_command":
		id := r.Get(f).Message().Get(f.Message().Fields().ByName("provider_id")).String()
		if !identifier.Valid(id, false) {
			return Data, "", nil
		}
		return Data, "provider/" + id, nil
	case "get_launch_env", "attachment_transfer_reply", "attachment_reply", "agent_reply", "issue_reply", "raw_file", "raw_file_result", "scan_native_memory", "scan_native_memory_result", "list_devices", "report_agents", "session_reply", "worker_event", "update_machine", "update_failed", "provider_report":
		return Data, "", nil
	case "hello", "welcome", "reject", "fragment", "result", "call_status", "job_snapshot":
		return Data, "", nil
	default:
		return 0, "", fmt.Errorf("wire: unclassified payload %s", f.FullName())
	}
}

func libraryOrderingKey(id string) string {
	if !identifier.Valid(id, false) {
		return ""
	}
	return "attachment/" + id
}

func isLibrary(name protoreflect.Name) bool {
	switch name {
	case "attachment", "attachment_reply", "attachment_transfer", "cancel_attachment_transfer",
		"attachment_transfer_request", "attachment_transfer_reply", "attachment_transfer_result":
		return true
	}
	return false
}
