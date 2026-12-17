package sessions_test

import (
	"encoding/json"
	"maps"
	"testing"

	pb "github.com/EricWvi/circus/gen/go/circus/v1"
	"github.com/EricWvi/circus/internal/store"
	wc "github.com/EricWvi/circus/internal/testutil/workerclient"
)

func TestSettingsReports(t *testing.T) {
	f := newFixture(t)
	c, ev, epoch := held(t, f)
	call(t, c, wc.TakeInputs("s1", epoch))
	s := f.get("s1")
	s.PermissionMode, s.EffectivePermissionMode = "acceptEdits", nil
	s.Fast, s.EffectiveFast = true, nil
	must(t, f.st.SaveSettings(t.Context(), s))
	f.svc.Wake(s.ID, pb.WorkerEvent_Nudge_REASON_SETTINGS)
	nudge(t, ev, s.ID, pb.WorkerEvent_Nudge_REASON_SETTINGS)
	cfg := call(t, c, wc.State(s.ID, epoch, pb.GetSessionState_SECTION_SETTINGS)).GetState().GetState().GetSettings()
	if cfg.GetPermissionMode() != "acceptEdits" || !cfg.GetFast() || cfg.EffectiveFast != nil || cfg.EffectivePermissionMode != nil {
		t.Fatalf("choices = %v", cfg)
	}
	report := func(r *pb.ReportSettings) { wantOk(t, call(t, c, wc.Op(s.ID, epoch, r)), false) }
	mode := func(applied string) {
		report(&pb.ReportSettings{Setting: &pb.ReportSettings_PermissionMode{PermissionMode: &pb.ReportSettings_Mode{Applied: applied, Effective: "default"}}, Reason: "unavailable"})
	}
	fast := func(applied, effective bool) {
		report(&pb.ReportSettings{Setting: &pb.ReportSettings_Fast_{Fast: &pb.ReportSettings_Fast{Applied: applied, Effective: effective}}})
	}
	mode("auto")
	fast(false, false)
	if got := f.get(s.ID); got.EffectivePermissionMode != nil || got.EffectiveFast != nil || got.LastEventSeq != s.LastEventSeq {
		t.Fatal("stale reports changed session")
	}
	fast(true, true)
	mode("acceptEdits")
	mode("acceptEdits")
	if got := f.get(s.ID); got.PermissionMode != "default" || got.EffectivePermissionMode == nil || *got.EffectivePermissionMode != "default" || got.EffectiveFast == nil || !*got.EffectiveFast {
		t.Fatalf("effective settings = %+v", got)
	}
	fast(true, false)
	if got := f.get(s.ID); got.Fast || got.EffectiveFast == nil || *got.EffectiveFast {
		t.Fatal("fast mismatch was not reconciled")
	}
	page, err := f.st.ReadEvents(t.Context(), store.EventFilter{SessionID: s.ID, AfterSeq: s.LastEventSeq, Limit: 10, MaxBytes: 4096})
	must(t, err)
	if len(page.Events) != 2 {
		t.Fatalf("events: %v", page.Events)
	}
	want := []map[string]any{
		{"setting": "permission_mode", "chosen": "acceptEdits", "effective": "default", "reason": "unavailable"},
		{"setting": "fast", "chosen": true, "effective": false},
	}
	for i, event := range page.Events {
		var notice map[string]any
		must(t, json.Unmarshal(event.Payload, &notice))
		if event.Kind != store.EventKindSettingChanged || !maps.Equal(notice, want[i]) {
			t.Fatalf("unexpected notice: %v", notice)
		}
	}
}
