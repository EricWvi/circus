package wire_test

import (
	"fmt"
	"strings"
	"testing"

	circusv1 "github.com/EricWvi/circus/gen/go/circus/v1"
	"github.com/EricWvi/circus/internal/wire"
	"google.golang.org/protobuf/proto"
	"google.golang.org/protobuf/reflect/protoreflect"
)

func TestEnvelopeSchemaAndPolicyCoverage(t *testing.T) {
	// codec.go charges 256 bytes/node and 64 bytes/field. Packed uint64
	// and agent usage enum values are each counted. Other packed kinds and maps need scanner
	// support before being added. TestRepeatedLimitsMatchSchema checks the caps.
	seen := map[protoreflect.FullName]bool{}
	var walk func(protoreflect.MessageDescriptor)
	walk = func(d protoreflect.MessageDescriptor) {
		if seen[d.FullName()] {
			return
		}
		seen[d.FullName()] = true
		for i := 0; i < d.Fields().Len(); i++ {
			f := d.Fields().Get(i)
			if f.IsMap() || (f.IsPacked() && f.Kind() != protoreflect.Uint64Kind && f.FullName() != "circus.v1.AgentRequest.Usage.agents") {
				t.Errorf("update scanner cost for %s", f.FullName())
			}
			if f.Message() != nil {
				walk(f.Message())
			}
		}
	}
	for _, m := range []proto.Message{&circusv1.DaemonUplink{}, &circusv1.DaemonDownlink{}, &circusv1.WorkerUplink{}, &circusv1.WorkerDownlink{}} {
		r := m.ProtoReflect()
		walk(r.Descriptor())
		fields := r.Descriptor().Fields()
		for i := 0; i < fields.Len(); i++ {
			f := fields.Get(i)
			if f.ContainingOneof() == nil {
				continue // envelope metadata (request_id), not a payload
			}
			body := r.NewField(f).Message()
			// A distinct, nonempty call ID per payload catches a constant key.
			callID := string(r.Descriptor().Name()) + "/" + string(f.Name())
			holder := body
			if inner := body.Descriptor().Fields().ByName("call"); inner != nil && inner.Message() != nil {
				holder = body.Mutable(inner).Message()
			}
			if id := holder.Descriptor().Fields().ByName("call_id"); id != nil {
				holder.Set(id, protoreflect.ValueOfString(callID))
			}
			if id := body.Descriptor().Fields().ByName("session_id"); (f.Name() == "session" || f.Name() == "attachment" || f.Name() == "issue") && id != nil {
				body.Set(id, protoreflect.ValueOfString(callID))
			}
			if id := body.Descriptor().Fields().ByName("transfer_id"); id != nil {
				body.Set(id, protoreflect.ValueOfString("transfer-test"))
			}
			queryID := string(f.Name()) + "-test"
			if f.Name() == "device_query" || f.Name() == "device_query_result" || f.Name() == "cancel_device_query" {
				body.Set(body.Descriptor().Fields().ByName("request_id"), protoreflect.ValueOfString(queryID))
			}
			if id := body.Descriptor().Fields().ByName("provider_id"); id != nil {
				body.Set(id, protoreflect.ValueOfString("provider-test"))
			}
			const tunnelID = "f985b278-b03a-4a5b-aba6-8d683520736c"
			tunnel := strings.Contains(string(f.Name()), "codex_tunnel")
			if tunnel {
				h := body
				if f.Name() == "open_codex_tunnel" {
					h = body.Mutable(body.Descriptor().Fields().ByName("open")).Message()
				}
				h.Set(h.Descriptor().Fields().ByName("tunnel_id"), protoreflect.ValueOfString(tunnelID))
			}
			r.Set(f, protoreflect.ValueOfMessage(body))
			class, key, err := wire.Classify(m)
			expected := wire.Data
			switch f.Name() {
			case "heartbeat", "go_away", "call_ack":
				expected = wire.Control
			case "list_jobs", "stop_session_jobs", "unwatch", "attach", "resume_leases":
				expected = wire.Barrier
			case "terminal_frame", "open_codex_tunnel", "codex_tunnel_open", "codex_tunnel_open_result", "codex_tunnel_data", "codex_tunnel_ack", "codex_tunnel_credit", "codex_tunnel_suspended", "codex_tunnel_close":
				expected = wire.Tunnel
			}
			if tunnel {
				if key != "codex_tunnel/"+tunnelID {
					t.Errorf("tunnel ordering key for %s: %q", f.FullName(), key)
				}
			}
			if class != expected {
				t.Errorf("class for %s: %v", f.FullName(), class)
			}
			switch f.Name() {
			case "device_query", "device_query_result", "cancel_device_query":
				if key != "device_query/"+queryID {
					t.Errorf("device query ordering key for %s: %q", f.FullName(), key)
				}
			case "session":
				if key != "session/"+callID {
					t.Errorf("session ordering key for %s: %q", f.FullName(), key)
				}
			case "issue":
				if key != "issue/"+callID {
					t.Errorf("issue ordering key for %s: %q", f.FullName(), key)
				}
			case "attachment":
				if key != "attachment/"+callID {
					t.Errorf("Library ordering key for %s: %q", f.FullName(), key)
				}
			case "attachment_transfer", "cancel_attachment_transfer", "attachment_transfer_request", "attachment_transfer_result":
				if key != "attachment/transfer-test" {
					t.Errorf("Library transfer ordering key for %s: %q", f.FullName(), key)
				}
			case "models_report", "codex_provider_report", "codex_account_update", "codex_account_command":
				if key != "provider/provider-test" {
					t.Errorf("provider ordering key for %s: %q", f.FullName(), key)
				}
			case "get_launch_env", "attach", "resume_leases", "list_devices", "report_agents", "session_reply", "issue_reply", "raw_file", "raw_file_result", "scan_native_memory", "scan_native_memory_result", "attachment_transfer_reply", "attachment_reply", "worker_event", "update_machine", "update_failed":
				if key != "" {
					t.Errorf("unexpected ordering key for %s: %q", f.FullName(), key)
				}
			case "dispatch_call", "submit_call", "cancel_call", "call_query", "call_update", "call_output", "call_output_wanted":
				if key != "call/"+callID {
					t.Errorf("call ordering key for %s: %q, want %q", f.FullName(), key, "call/"+callID)
				}
			}
			if err != nil {
				t.Errorf("%s: %v", f.FullName(), err)
			}
		}
	}
	if _, _, err := wire.Classify(&circusv1.DeviceResult{}); err == nil {
		t.Fatal("non-envelope classified")
	}
}

// TestHelloFeatures: both links read the first 32 entries, each 1-64
// bytes of [a-z0-9_.]; the rest is ignored.
func TestHelloFeatures(t *testing.T) {
	var list []string
	for i := range 32 {
		list = append(list, fmt.Sprintf("f%d", i))
	}
	list = append(list, wire.FeatureMachineUpdate)
	if _, ok := wire.HelloFeatures(list)[wire.FeatureMachineUpdate]; ok {
		t.Error("the 33rd feature counted")
	}
	got := wire.HelloFeatures([]string{wire.FeatureMachineUpdate, "", "Upper", strings.Repeat("a", 65), "a.b_c9"})
	if len(got) != 2 {
		t.Errorf("features = %v", got)
	}
	for _, name := range []string{wire.FeatureMachineUpdate, "a.b_c9"} {
		if _, ok := got[name]; !ok {
			t.Errorf("%q missing from %v", name, got)
		}
	}
}
