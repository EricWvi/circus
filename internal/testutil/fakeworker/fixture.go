package fakeworker

import (
	"encoding/json"
	"time"

	pb "github.com/EricWvi/circus/gen/go/circus/v1"
	"github.com/EricWvi/circus/internal/clock"
)

// IsAutoModeNotice identifies the CLI status both approval scenarios wait for.
func IsAutoModeNotice(e *pb.SessionEvent) bool {
	if e.GetKind() != pb.SessionEvent_KIND_SDK_NOTICE || !e.GetEphemeral() {
		return false
	}
	var notice struct{ Type, Subtype, PermissionMode string }
	return json.Unmarshal([]byte(e.GetPayloadJson()), &notice) == nil &&
		notice.Type == "system" && notice.Subtype == "status" && notice.PermissionMode == "auto"
}

// RecordingClock advances script delays synchronously from a fixed time.
// Long-lived timers remain armed until the simulated clock reaches them.
type RecordingClock struct{ *clock.Fake }

func (c RecordingClock) After(d time.Duration) <-chan time.Time {
	if d <= 2*time.Second {
		c.Advance(d)
		return c.Fake.After(0)
	}
	return c.Fake.After(d)
}

// UnstableFields are the session event payload fields whose values change
// from run to run (or are bulky metrics) in the Web UI's recording of the
// fake worker (web/src/lib/session-events/fake-worker.fixture.json). The
// recording keeps them as type markers (MaskUnstable), and the e2e tests
// mask the real worker's events the same way before comparing them with it.
var UnstableFields = map[string]bool{
	"timestamp": true, "written_at": true, "duration_ms": true, "duration_api_ms": true, "thinking_duration_ms": true, "total_cost_usd": true,
	"usage": true, "modelUsage": true, "diagnostics": true, "context_management": true, "container": true,
}

// MaskUnstable replaces, in place and at any depth, the values of
// UnstableFields by type markers: a string becomes "<string>", a number 0
// and a boolean false; objects keep their keys and arrays their elements,
// masked the same way; null stays null. The key and its JSON type remain.
func MaskUnstable(v any) any {
	switch v := v.(type) {
	case map[string]any:
		for k, child := range v {
			if UnstableFields[k] {
				v[k] = typeMarker(child)
			} else {
				v[k] = MaskUnstable(child)
			}
		}
	case []any:
		for i, child := range v {
			v[i] = MaskUnstable(child)
		}
	}
	return v
}

func typeMarker(v any) any {
	switch v := v.(type) {
	case string:
		return "<string>"
	case float64:
		return float64(0)
	case bool:
		return false
	case map[string]any:
		for k, child := range v {
			v[k] = typeMarker(child)
		}
	case []any:
		for i, child := range v {
			v[i] = typeMarker(child)
		}
	}
	return v
}
