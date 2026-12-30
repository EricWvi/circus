package wire

import (
	"fmt"
	"unicode/utf8"

	circusv1 "github.com/EricWvi/circus/gen/go/circus/v1"
	"google.golang.org/protobuf/encoding/protowire"
	"google.golang.org/protobuf/proto"
	"google.golang.org/protobuf/reflect/protoreflect"
)

// Kind selects the role and direction of a serialized envelope.
type Kind uint8

const (
	DaemonUplink Kind = iota + 1
	DaemonDownlink
	WorkerUplink
	WorkerDownlink
)

func (k Kind) newMessage() proto.Message {
	switch k {
	case DaemonUplink:
		return &circusv1.DaemonUplink{}
	case DaemonDownlink:
		return &circusv1.DaemonDownlink{}
	case WorkerUplink:
		return &circusv1.WorkerUplink{}
	case WorkerDownlink:
		return &circusv1.WorkerDownlink{}
	default:
		return nil
	}
}

// Transport resource limits, independent of application ID validation.
const (
	MaxMetadataBytes        = 64 << 10
	MaxSnapshotBytes        = 8 << 20
	MaxSnapshotJobs         = 4096
	MaxDirectoryResultBytes = 4 << 20
	MaxDirectoryEntries     = 1000
	// MaxLedgerSnapshotFiles caps the files of one ledger snapshot call
	// or result: a project holds at most 4096 decisions.
	MaxLedgerSnapshotFiles = 4096
	MaxDecodeNodes         = 8192
	MaxDecodeFields        = 65536
	// Leave room for a replayed DeviceResult inside CallAck and its
	// enclosing messages, empty ToolOutput and environment.
	MaxProjectContextFiles = MaxDecodeNodes - 7
	// MaxTranscriptBatchBytes bounds the encoded entries of one
	// AppendTranscript batch, unless the batch is a single larger entry.
	MaxTranscriptBatchBytes = 8 << 20
)

// Decode is for a bounded raw handshake or envelope. It scans wire structure
// before allocating generated messages. Unknown non-group fields are retained;
// duplicate envelope payloads, groups and excessive structure are rejected.
// Link applies its negotiated fragment limit; raw Decode uses the default.
func Decode(k Kind, data []byte, maxBytes int) (proto.Message, error) {
	m, _, err := decode(k, data, maxBytes, DefaultMaxFragmentBytes)
	return m, err
}

type decodeBudget struct {
	tunnelID      string
	payload       protoreflect.Name
	requestID     uint64
	transferID    string
	nodes, fields int
	repeated      [len(repeatedLimits)]int
	resultBytes   int
	linkBytes     int
	agentOp       bool
	sessionOp     protoreflect.Name
	appendBytes   int
	appendEntries int
}

func (b decodeBudget) cost(n int) int {
	return int(decodedCost(int64(n), int64(b.nodes), int64(b.fields)))
}
func maxMessageCost(n int) int {
	return int(decodedCost(int64(n), MaxDecodeNodes, MaxDecodeFields))
}

func payloadLimit(name protoreflect.Name, fragmentBytes, messageBytes int) int {
	if isTunnel(name) {
		if name == "codex_tunnel_data" {
			return min(fragmentBytes, CodexTunnelDataEnvelope)
		}
		return min(fragmentBytes, CodexTunnelControlBytes)
	}
	if isLibrary(name) {
		return min(fragmentBytes, DefaultMaxFragmentBytes)
	}
	switch name {
	case "dispatch_call", "submit_call", "result", "call_status", "call_ack", "call_update", "session", "session_reply", "agent", "agent_reply", "issue", "issue_reply", "raw_file", "raw_file_result", "scan_native_memory", "scan_native_memory_result":
		return messageBytes
	case "terminal_report":
		return MaxSnapshotBytes
	case "terminal_input":
		return MaxMetadataBytes + 128
	case "terminal_frame":
		return min(fragmentBytes, (32<<10)+256)
	case "job_snapshot":
		return MaxSnapshotBytes
	case "device_query_result":
		return MaxDirectoryResultBytes
	case "fragment":
		return fragmentBytes + FrameOverhead
	default:
		return MaxMetadataBytes
	}
}
func scan(k Kind, data []byte, maxBytes, fragmentBytes int) (decodeBudget, error) {
	var budget decodeBudget
	m := k.newMessage()
	if m == nil || maxBytes <= 0 || len(data) > maxBytes {
		return budget, protocol("invalid kind or envelope size")
	}
	descriptor := m.ProtoReflect().Descriptor()
	payloads := 0
	var name protoreflect.Name
	rest := data
	for len(rest) > 0 {
		number, typ, n := protowire.ConsumeTag(rest)
		if n < 0 {
			return budget, protocol("invalid envelope tag")
		}
		rest = rest[n:]
		length := protowire.ConsumeFieldValue(number, typ, rest)
		if length < 0 {
			return budget, protocol("invalid envelope field")
		}
		// Only members of the payload oneof are payloads; other known envelope
		// fields (the worker link's request_id) are checked by scanMessage.
		if field := descriptor.Fields().ByNumber(protoreflect.FieldNumber(number)); field != nil && field.ContainingOneof() != nil {
			name = field.Name()
			payloads++
			if payloads > 1 || typ != protowire.BytesType || len(data) > payloadLimit(field.Name(), fragmentBytes, maxBytes) {
				return budget, protocol("payload size or multiplicity limit")
			}
		} else if k == WorkerUplink && field != nil && field.Name() == "request_id" && typ == protowire.VarintType {
			budget.requestID, _ = protowire.ConsumeVarint(rest)
		}
		rest = rest[length:]
	}
	if payloads != 1 {
		return budget, protocol("missing envelope payload")
	}
	budget.payload = name
	if err := scanMessage(descriptor, data, 0, &budget); err != nil {
		return budget, err
	}
	if name == "session" {
		// Only transcript appends and event batches may exceed metadata size.
		if budget.sessionOp != "append_transcript" && budget.sessionOp != "publish_events" && len(data) > MaxMetadataBytes {
			return budget, protocol("session metadata size limit")
		}
		if budget.appendBytes > MaxTranscriptBatchBytes && budget.appendEntries != 1 {
			return budget, protocol("transcript batch size limit")
		}
	}
	switch name {
	case "call_status", "call_ack", "call_update":
		// Completed statuses, duplicate acks and worker updates may contain a
		// full DeviceResult. Only that embedded output is exempt from the tight
		// metadata allowance; presence of an empty result cannot bypass it.
		if len(data)-budget.resultBytes > MaxMetadataBytes {
			return budget, protocol("status metadata size limit")
		}
	}
	return budget, nil
}
func scanMessage(d protoreflect.MessageDescriptor, data []byte, depth int, b *decodeBudget) error {
	var usageWindows, usageEfforts, usageSpeeds, modelEfforts, modelTiers int
	var issueComments, issueDependencies, issueParticipants, issueKeywords int
	var teamAgents, teamIssues int
	b.nodes++
	if depth >= 32 || b.nodes > MaxDecodeNodes {
		return protocol("message element limit")
	}
	for len(data) > 0 {
		number, typ, n := protowire.ConsumeTag(data)
		if n < 0 || number <= 0 || typ == protowire.StartGroupType || typ == protowire.EndGroupType {
			return protocol("invalid protobuf tag or group")
		}
		data = data[n:]
		b.fields++
		if b.fields > MaxDecodeFields {
			return protocol("field count limit")
		}
		field := d.Fields().ByNumber(protoreflect.FieldNumber(number))
		size := protowire.ConsumeFieldValue(number, typ, data)
		if size < 0 {
			return protocol("malformed protobuf field")
		}
		if field != nil {
			if d.FullName() == "circus.v1.SessionRequest" && field.ContainingOneof() != nil {
				// Exactly one op: protobuf would let a later op replace an
				// earlier one, so an oversized patch could pass as an append.
				if b.sessionOp != "" {
					return protocol("multiple session operations")
				}
				b.sessionOp = field.Name()
			}
			if d.FullName() == "circus.v1.AgentRequest" && field.ContainingOneof() != nil {
				if b.agentOp {
					return protocol("multiple agent operations")
				}
				b.agentOp = true
			}
			if limit := agentFieldLimit(field.FullName()); limit != 0 {
				if raw, _ := protowire.ConsumeBytes(data); typ != protowire.BytesType || len(raw) > limit {
					return protocol("agent field size limit: %s", field.FullName())
				}
			}
			switch field.FullName() {
			case "circus.v1.CodexTunnelOpen.tunnel_id", "circus.v1.CodexTunnelOpenResult.tunnel_id",
				"circus.v1.CodexTunnelData.tunnel_id", "circus.v1.CodexTunnelAck.tunnel_id", "circus.v1.CodexTunnelCredit.tunnel_id",
				"circus.v1.CodexTunnelSuspended.tunnel_id", "circus.v1.CodexTunnelClose.tunnel_id":
				raw, _ := protowire.ConsumeBytes(data)
				b.tunnelID = ""
				if typ == protowire.BytesType {
					if !utf8.Valid(raw) {
						return protocol("invalid UTF-8 in tunnel id")
					}
					if len(raw) == 36 {
						b.tunnelID = string(raw)
					}
				}
			case "circus.v1.SessionFileEntry.link_target":
				raw, _ := protowire.ConsumeBytes(data)
				b.linkBytes += len(raw)
				if typ != protowire.BytesType || len(raw) > MaxSessionLinkTargetBytes || b.linkBytes > MaxSessionListingLinkBytes {
					return protocol("session link target size limit")
				}
			case "circus.v1.AttachmentTransferRequest.request_id":
				if typ == protowire.VarintType {
					b.requestID, _ = protowire.ConsumeVarint(data)
				}
			case "circus.v1.AttachmentTransferRequest.transfer_id":
				if typ == protowire.BytesType {
					raw, _ := protowire.ConsumeBytes(data)
					if len(raw) <= 128 {
						b.transferID = string(raw)
					} else {
						b.transferID = ""
					}
				}
			case "circus.v1.AttachmentTransferRequest.WriteChunk.data", "circus.v1.AttachmentTransferReply.Chunk.data", "circus.v1.AttachmentReply.Chunk.data":
				if raw, _ := protowire.ConsumeBytes(data); len(raw) > LibraryChunkBytes {
					return protocol("Library chunk size limit")
				}
			}
			if field.FullName() == "circus.v1.AppendTranscript.entries" {
				b.appendEntries++
				b.appendBytes += n + size
			}
			if field.IsList() {
				// The usage filter uses packed enums. Existing enum lists
				// are unpacked and still require the varint wire type.
				usageAgents := field.FullName() == "circus.v1.AgentRequest.Usage.agents"
				if field.Kind() == protoreflect.EnumKind && typ != protowire.VarintType && !(usageAgents && typ == protowire.BytesType) {
					return protocol("packed repeated enum is not supported")
				}
				elements := 1
				if field.IsPacked() && typ == protowire.BytesType {
					if field.Kind() != protoreflect.Uint64Kind && !usageAgents {
						return protocol("unsupported packed repeated field: %s", field.FullName())
					}
					elements = packedVarintCount(data, MaxDecodeFields-b.fields+1)
					if elements < 0 {
						return protocol("malformed or oversized packed field: %s", field.FullName())
					}
					b.fields += max(0, elements-1)
				}
				if slot, limit := repeatedLimit(field.FullName()); slot >= 0 {
					count := &b.repeated[slot]
					switch field.FullName() {
					case "circus.v1.AgentReply.Team.Entry.busy_agents":
						count = &teamAgents
					case "circus.v1.AgentReply.Team.BusyAgent.issue_numbers":
						count = &teamIssues
					case "circus.v1.IssueReply.UpdatesResult.Entry.comments":
						count = &issueComments
					case "circus.v1.IssueReply.BriefResult.Entry.open_dependencies":
						count = &issueDependencies
					case "circus.v1.IssueReply.BriefResult.Entry.participants":
						count = &issueParticipants
					case "circus.v1.IssueReply.SearchResult.Hit.matched":
						count = &issueKeywords
					case "circus.v1.AgentReply.Usage.Entry.windows":
						count = &usageWindows
					case "circus.v1.AgentReply.Usage.Entry.efforts":
						count = &usageEfforts
					case "circus.v1.AgentReply.Usage.Entry.speeds":
						count = &usageSpeeds
					case "circus.v1.OfferedModel.supported_efforts":
						count = &modelEfforts
					case "circus.v1.OfferedModel.supported_speeds":
						count = &modelTiers

					}
					if b.payload == "models_report" ||
						((b.payload == "provider_report" || b.payload == "codex_provider_report") && field.FullName() == "circus.v1.ProviderUsage.windows") {
						// Report handlers apply the content bounds. The envelope's
						// size, node and field caps still apply.
						limit = MaxDecodeFields
					}
					*count += elements
					if *count > limit {
						return protocol("repeated field limit: %s", field.FullName())
					}
				}
			}
			if field.Message() != nil {
				if typ != protowire.BytesType {
					return protocol("invalid message wire type")
				}
				inner, n := protowire.ConsumeBytes(data)
				if n < 0 {
					return protocol("malformed message")
				}
				if field.Message().FullName() == "circus.v1.JobEvent" && len(inner) > MaxMetadataBytes {
					return protocol("job event size limit")
				}
				if field.Message().FullName() == "circus.v1.DeviceResult" {
					b.resultBytes += len(inner)
				}
				if err := scanMessage(field.Message(), inner, depth+1, b); err != nil {
					return err
				}
			}
		}
		data = data[size:]
	}
	return nil
}

// Count elements before protobuf allocates a slice for a packed varint
// field. The caller has already charged the tag as one field occurrence.
func packedVarintCount(data []byte, limit int) int {
	packed, n := protowire.ConsumeBytes(data)
	if n < 0 {
		return -1
	}
	count := 0
	for len(packed) > 0 {
		_, n := protowire.ConsumeVarint(packed)
		count++
		if n < 0 || count > limit {
			return -1
		}
		packed = packed[n:]
	}
	return count
}

func agentFieldLimit(field protoreflect.FullName) int {
	switch field {
	case "circus.v1.AgentRequest.Create.prompt", "circus.v1.AgentRequest.Send.text":
		return 256 << 10
	case "circus.v1.AgentRequest.session_id":
		return 128
	case "circus.v1.AgentRequest.Create.name", "circus.v1.AgentRequest.Send.name", "circus.v1.AgentRequest.Stop.name",
		"circus.v1.AgentRequest.Shutdown.name", "circus.v1.AgentRequest.Read.name":
		return 48
	case "circus.v1.AgentRequest.Create.model", "circus.v1.AgentRequest.Create.base":
		return 256
	case "circus.v1.AgentRequest.Create.effort", "circus.v1.AgentRequest.Create.speed":
		return 16
	case "circus.v1.AgentRequest.Read.page_token":
		return 512
	}
	return 0
}

func decode(k Kind, data []byte, maxBytes, fragmentBytes int) (proto.Message, int, error) {
	b, err := scan(k, data, maxBytes, fragmentBytes)
	if err != nil {
		return nil, 0, err
	}
	m := k.newMessage()
	if err := (proto.UnmarshalOptions{RecursionLimit: 32}).Unmarshal(data, m); err != nil {
		return nil, 0, protocol("malformed protobuf: %v", err)
	}
	return m, b.cost(len(data)), nil
}

func payload(m proto.Message) protoreflect.FieldDescriptor {
	if m == nil || !m.ProtoReflect().IsValid() {
		return nil
	}
	r := m.ProtoReflect()
	o := r.Descriptor().Oneofs().ByName("payload")
	if o == nil {
		return nil
	}
	return r.WhichOneof(o)
}

func body(m proto.Message) proto.Message {
	f := payload(m)
	if f == nil {
		return nil
	}
	return m.ProtoReflect().Get(f).Message().Interface()
}

func wrap(k Kind, name protoreflect.Name, b proto.Message) proto.Message {
	m := k.newMessage()
	r := m.ProtoReflect()
	f := r.Descriptor().Fields().ByName(name)
	r.Set(f, protoreflect.ValueOfMessage(b.ProtoReflect()))
	return m
}

// ProtocolError indicates malformed framing; the connection cannot be reused.
type ProtocolError struct{ Reason string }

func (e *ProtocolError) Error() string { return "wire protocol: " + e.Reason }
func protocol(format string, args ...any) error {
	return &ProtocolError{Reason: fmt.Sprintf(format, args...)}
}
