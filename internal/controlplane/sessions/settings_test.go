package sessions_test

import (
	"encoding/json"
	"maps"
	"strings"
	"testing"

	pb "github.com/EricWvi/circus/gen/go/circus/v1"
	"github.com/EricWvi/circus/internal/store"
	"github.com/EricWvi/circus/internal/testutil/wait"
	wc "github.com/EricWvi/circus/internal/testutil/workerclient"
)

func TestSettingsReports(t *testing.T) {
	f := newFixture(t)
	c, ev, epoch := held(t, f)
	call(t, c, wc.TakeInputs("s1", epoch))
	s := f.get("s1")
	s.PermissionMode, s.EffectivePermissionMode = "acceptEdits", nil
	s.Speed, s.EffectiveSpeed = "fast", nil
	must(t, f.st.SaveSettings(t.Context(), s))
	f.svc.Wake(s.ID, pb.WorkerEvent_Nudge_REASON_SETTINGS)
	nudge(t, ev, s.ID, pb.WorkerEvent_Nudge_REASON_SETTINGS)
	cfg := call(t, c, wc.State(s.ID, epoch, pb.GetSessionState_SECTION_SETTINGS)).GetState().GetState().GetSettings()
	if cfg.GetPermissionMode() != "acceptEdits" || cfg.GetSpeed() != "fast" || cfg.EffectiveSpeed != nil || cfg.EffectivePermissionMode != nil {
		t.Fatalf("choices = %v", cfg)
	}
	report := func(r *pb.ReportSettings) { wantOk(t, call(t, c, wc.Op(s.ID, epoch, r)), false) }
	mode := func(applied string) {
		report(&pb.ReportSettings{Setting: &pb.ReportSettings_PermissionMode{PermissionMode: &pb.ReportSettings_Mode{Applied: applied, Effective: "default"}}, Reason: "unavailable"})
	}
	fast := func(applied, effective string) {
		report(&pb.ReportSettings{Setting: &pb.ReportSettings_Speed_{Speed: &pb.ReportSettings_Speed{Applied: applied, Effective: effective}}})
	}
	mode("auto")
	fast("standard", "standard")
	if got := f.get(s.ID); got.EffectivePermissionMode != nil || got.EffectiveSpeed != nil || got.LastEventSeq != s.LastEventSeq {
		t.Fatal("stale reports changed session")
	}
	fast("fast", "fast")
	mode("acceptEdits")
	mode("acceptEdits")
	if got := f.get(s.ID); got.PermissionMode != "default" || got.EffectivePermissionMode == nil || *got.EffectivePermissionMode != "default" || got.EffectiveSpeed == nil || *got.EffectiveSpeed != "fast" {
		t.Fatalf("effective settings = %+v", got)
	}
	fast("fast", "standard")
	if got := f.get(s.ID); got.Speed != "standard" || got.EffectiveSpeed == nil || *got.EffectiveSpeed != "standard" {
		t.Fatal("fast mismatch was not reconciled")
	}
	page, err := f.st.ReadEvents(t.Context(), store.EventFilter{SessionID: s.ID, AfterSeq: s.LastEventSeq, Limit: 10, MaxBytes: 4096})
	must(t, err)
	if len(page.Events) != 2 {
		t.Fatalf("events: %v", page.Events)
	}
	want := []map[string]any{
		{"setting": "permission_mode", "chosen": "acceptEdits", "effective": "default", "reason": "unavailable"},
		{"setting": "speed", "chosen": "fast", "effective": "standard"},
	}
	for i, event := range page.Events {
		var notice map[string]any
		must(t, json.Unmarshal(event.Payload, &notice))
		if event.Kind != store.EventKindSettingChanged || !maps.Equal(notice, want[i]) {
			t.Fatalf("unexpected notice: %v", notice)
		}
	}
}

func TestLeaseRepairsStaleSelection(t *testing.T) {
	f := newFixture(t)
	f.session("main", 0)
	main := f.get("main")
	main.Speed = "fast"
	must(t, f.st.SaveSettings(t.Context(), main))
	effort := "max"
	_, err := f.st.SubmitInput(t.Context(), store.Input{SessionID: "main", InputID: "input", ClientMsgID: "input", Kind: store.InputUser, Text: "go", Priority: store.InputNormal, Effort: &effort, CreatedAt: ms(f)})
	must(t, err)
	p := f.stored(baseProvider)
	ok, err := f.st.SetWorkerProviderModels(t.Context(), f.workers[0].Identity.ID, p.ID, p.UpdatedAt, "new", []store.OfferedModel{{ModelID: "m", SupportedEfforts: []string{"high", "low"}}}, ms(f))
	must(t, err)
	if !ok {
		t.Fatal("model report was not stored")
	}
	c := f.dial(0, "boot")
	ev := f.attach(c, 1)
	f.svc.Wake("main", pb.WorkerEvent_Nudge_REASON_INPUT)
	offerTo(t, ev, "main")
	lease := call(t, c, wc.Acquire("main", true)).GetLease()
	if cfg := lease.GetConfig(); cfg.GetSpeed() != "standard" || cfg.GetEffort() != "high" {
		t.Fatalf("repaired lease = %v", lease)
	}
	inputs := call(t, c, wc.TakeInputs("main", lease.Epoch)).GetInputs().GetInputs()
	if len(inputs) != 1 || inputs[0].GetEffort() != "high" {
		t.Fatalf("delivered selections = %v", inputs)
	}
	page, err := f.st.ReadEvents(t.Context(), store.EventFilter{SessionID: "main", Limit: 10, MaxBytes: 4096})
	must(t, err)
	want := map[string][2]string{"speed": {"fast", "standard"}, "effort": {"max", "high"}}
	for _, event := range page.Events {
		if event.Kind != store.EventKindSettingChanged {
			continue
		}
		var n struct{ Setting, Chosen, Effective, Reason string }
		must(t, json.Unmarshal(event.Payload, &n))
		if want[n.Setting] != [2]string{n.Chosen, n.Effective} || n.Reason != "model_unsupported" {
			t.Fatalf("notice = %+v", n)
		}
		delete(want, n.Setting)
	}
	if len(want) != 0 {
		t.Fatalf("missing notices: %v", want)
	}
}

func TestAgentLosesFastBetweenTurns(t *testing.T) {
	f := newFixture(t)
	f.session("parent", 1)
	p := f.codexProvider("platform", "")
	f.useCodex(f.workers[0].Identity.ID, p.ID)
	c := f.dial(0, "codex")
	ev := f.attachWith(c, codexAttach())
	sendModels(t, c, p, codexModels("ultra"))
	f.codexSessionInMode("child", false)
	offerTo(t, ev, "child")
	epoch := acquire(t, c, "child")
	turn(t, c, "child", epoch, 1)
	models := codexModels("high")
	models[0].SupportedSpeeds = nil
	sendModels(t, c, p, models)
	wait.For(t, func() bool { return f.stored(p.ID).OffersOn(f.workers[0].Identity.ID, codexTestModel, "high") })
	f.input("child", "second", store.InputNormal)
	wantRejected(t, call(t, c, wc.TakeInputs("child", epoch)), pb.SessionReply_Rejected_CODE_PROVIDER_UNAVAILABLE)
	wantOk(t, call(t, c, wc.Release("child", epoch, pb.ReleaseLease_REASON_RELEASED)), false)
	offerTo(t, ev, "child")
	lease := call(t, c, wc.Acquire("child", true)).GetLease()
	if cfg := lease.GetConfig(); cfg.GetSpeed() != "standard" || cfg.GetEffort() != "high" {
		t.Fatalf("repaired agent lease = %v", lease)
	}
	if got := call(t, c, wc.TakeInputs("child", lease.Epoch)).GetInputs().GetInputs(); len(got) != 1 || got[0].Text != "second" {
		t.Fatalf("retaken input = %v", got)
	}
	turn(t, c, "child", lease.Epoch, 1)
	if got := f.get("child").AgentInfo.Speed; got == nil || got.State != "standard" || got.Reason != "model_unsupported" {
		t.Fatalf("reported speed = %+v", got)
	}
	parent := f.dial(1, "claude")
	hints := f.attach(parent, 1)
	offerTo(t, hints, "parent")
	notes := call(t, parent, wc.TakeInputs("parent", acquire(t, parent, "parent"))).GetInputs().GetInputs()
	const line = "<speed>standard (model_unsupported)</speed>"
	if len(notes) != 2 || strings.Count(notes[0].Text+notes[1].Text, line) != 1 {
		t.Fatalf("agent notes = %v", notes)
	}
}
