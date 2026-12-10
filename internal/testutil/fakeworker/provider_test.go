package fakeworker

import (
	"slices"
	"testing"
	"time"

	pb "github.com/EricWvi/circus/gen/go/circus/v1"
)

func TestProviderReports(t *testing.T) {
	f := &fakeLink{
		inputs: []*input{userInput("in-1", "hello")},
		env: []*pb.SessionReply_LaunchEnv_Var{
			{Name: "ANTHROPIC_DEFAULT_OPUS_MODEL", Value: OpusModel + "[1m]"}, {Name: "ANTHROPIC_DEFAULT_HAIKU_MODEL", Value: "gateway-haiku"},
			{Name: "ANTHROPIC_DEFAULT_FABLE_MODEL", Value: "opus"},
		},
		wantStates: 1,
	}
	f.run(t)
	f.mu.Lock()
	defer f.mu.Unlock()
	var models []string
	var usages []*pb.ProviderUsage
	for _, r := range f.states {
		if r.GetSessionId() != linkSessionID || r.GetEpoch() != 1 {
			t.Fatalf("report for %q at epoch %d", r.GetSessionId(), r.GetEpoch())
		}
		if r.GetUsage() != nil {
			usages = append(usages, r.GetUsage())
		}
	}
	if len(f.models) != 1 {
		t.Fatalf("got %d model reports, want one at launch", len(f.models))
	}
	for _, m := range f.models[0].GetModels() {
		models = append(models, m.GetModelId()+"/"+m.GetDisplayName())
	}
	if want := []string{"opus/", OpusModel + "[1m]/", SonnetModel + "/Sonnet 5.5", "gateway-haiku/"}; !slices.Equal(models, want) {
		t.Fatalf("models %v, want %v", models, want)
	}
	if len(usages) != 1 {
		t.Fatalf("%d usage reports, want one for the reply", len(usages))
	}
	if u := usages[0]; len(u.GetWindows()) != 2 || u.GetWindows()[0].GetName() != "five_hour" || u.GetWindows()[1].GetName() != "seven_day" ||
		u.GetObservedAtUnixMs() != 0 || u.GetWindows()[0].GetResetsAtUnixMs() <= u.GetObservedAtUnixMs() {
		t.Fatalf("usage %v", u)
	}
}

// TestUsageMoves: each reply's utilization differs from the last, stays
// within 0 and 1, and the windows reset after now.
func TestUsageMoves(t *testing.T) {
	now := time.UnixMilli(1_796_045_536_138)
	prev := usageAfter(0, now)
	for n := int64(1); n < 100; n++ {
		u := usageAfter(n, now)
		for i, w := range u.GetWindows() {
			if w.GetUtilization() == prev.GetWindows()[i].GetUtilization() || w.GetUtilization() < 0 || w.GetUtilization() >= 1 ||
				w.GetResetsAtUnixMs() <= now.UnixMilli() {
				t.Fatalf("reply %d: %v after %v", n, w, prev.GetWindows()[i])
			}
		}
		prev = u
	}
}
