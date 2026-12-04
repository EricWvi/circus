package fakeworker

import (
	"encoding/json"
	"slices"
	"strings"
	"testing"
	"time"

	pb "github.com/EricWvi/circus/gen/go/circus/v1"
	"github.com/EricWvi/circus/internal/clock"
	"github.com/EricWvi/circus/internal/testutil/wait"
)

func TestContextCommands(t *testing.T) {
	for _, tc := range []struct {
		cmd     string
		notices []string
		used    int
		stop    string
	}{
		{"context 80", nil, 800000, ""}, {"context 95", nil, 950000, ""},
		{"compact", []string{"status", "status", "compact_boundary"}, 3000, ""},
		{"compact auto", []string{"status", "status", "compact_boundary"}, 0, ""},
		{"retry", []string{"api_retry", "api_retry", "api_retry"}, 0, ""},
		{"retry 2", []string{"api_retry", "api_retry"}, 0, ""},
		{"ratelimit", []string{"rate_limit_event"}, 0, "stop_sequence"},
		{"ratelimit warning", []string{"rate_limit_event"}, 0, ""},
		{"refusal", []string{"informational"}, 0, ""},
		{"refusal none", []string{"informational", "model_refusal_no_fallback"}, 0, "refusal"},
		{"refusal fallback", []string{"informational", "model_refusal_fallback"}, 0, ""},
	} {
		t.Run(tc.cmd, func(t *testing.T) {
			f := &fakeLink{inputs: []*input{userInput("in-1", "/fake "+tc.cmd)}, clock: RecordingClock{clock.New()}}
			if tc.cmd == "refusal fallback" {
				f.inputs = append(f.inputs, userInput("in-2", "next turn"))
				f.env = []*pb.SessionReply_LaunchEnv_Var{{Name: "ANTHROPIC_DEFAULT_FABLE_MODEL", Value: "opus"}}
			}
			f.run(t)
			var names []string
			for _, e := range f.events {
				if e.Kind != pb.SessionEvent_KIND_SDK_NOTICE {
					continue
				}
				var m map[string]any
				if err := json.Unmarshal([]byte(e.Json), &m); err != nil {
					t.Fatal(err)
				}
				name, _ := m["subtype"].(string)
				if name == "" {
					name = m["type"].(string)
				}
				if name == "status" && m["status"] == "requesting" && e.Ephemeral {
					continue
				}
				names = append(names, name)
				if name == "rate_limit_event" {
					info := m["rate_limit_info"].(map[string]any)
					reset := float64(clock.New().Now().Add(time.Hour).Unix())
					w := info["unifiedWindows"].(map[string]any)[info["rateLimitType"].(string)].(map[string]any)
					if info["resetsAt"] != reset || w["resetsAt"] != reset {
						t.Fatal(info)
					}
				}
				if e.Ephemeral != (name == "status" || name == "api_retry") {
					t.Fatalf("notice durability: %v", e)
				}
				if name == "api_retry" && m["attempt"] != float64(len(names)) {
					t.Fatal(m)
				}
				if name == "compact_boundary" && m["compact_metadata"].(map[string]any)["duration_ms"] != float64(2000) {
					t.Fatal(m)
				}
				if name == "model_refusal_fallback" {
					parts := f.kinds(pb.SessionEvent_KIND_ASSISTANT)
					found := false
					for _, report := range f.states {
						for _, model := range report.Models {
							found = found || model.ModelId == m["fallback_model"]
						}
					}
					if !found || m["content"] == "" {
						t.Fatal("missing reported fallback model or notice text")
					}
					if m["retracted_message_uuids"].([]any)[0] != parts[1]["uuid"] || m["fallback_model"] == m["original_model"] || m["fallback_model"] != parts[2]["message"].(map[string]any)["model"] || m["fallback_model"] != parts[3]["message"].(map[string]any)["model"] {
						t.Fatal(m)
					}
				}
			}
			if !slices.Equal(names, tc.notices) {
				t.Fatalf("notices %v, want %v", names, tc.notices)
			}
			contexts := f.kinds(pb.SessionEvent_KIND_CONTEXT)
			if len(contexts) == 0 {
				t.Fatal("missing durable context")
			}
			last := contexts[len(contexts)-1]
			if last["selected_model"] != "sonnet" || last["max_tokens"] != float64(contextWindow) || last["compact_at_tokens"] != float64(967000) || (tc.used > 0 && last["used_tokens"] != float64(tc.used)) {
				t.Fatal(last)
			}
			if tc.cmd == "refusal fallback" && (last["model"] != f.kinds(pb.SessionEvent_KIND_SDK_NOTICE)[1]["fallback_model"]) {
				t.Fatal(contexts)
			}
			result := f.kinds(pb.SessionEvent_KIND_RESULT)[0]
			if tc.cmd == "compact" || tc.cmd == "compact auto" {
				var sequence []string
				for _, e := range f.events {
					var m map[string]any
					if err := json.Unmarshal([]byte(e.Json), &m); err != nil {
						t.Fatal(err)
					}
					switch e.Kind {
					case pb.SessionEvent_KIND_SDK_NOTICE:
						if m["subtype"] == "compact_boundary" {
							sequence = append(sequence, "boundary")
						}
						if m["status"] == "compacting" || m["compact_result"] == "success" {
							sequence = append(sequence, "status")
						}
					case pb.SessionEvent_KIND_TURN_STARTED:
						sequence = append(sequence, "start")
					case pb.SessionEvent_KIND_CONTEXT:
						if !e.Ephemeral {
							sequence = append(sequence, "snapshot")
						}
					case pb.SessionEvent_KIND_RESULT:
						sequence = append(sequence, "result")
					}
				}
				want := []string{"status", "status", "start", "boundary", "snapshot", "result", "snapshot"}
				if tc.cmd == "compact auto" {
					want[0], want[2] = "start", "status"
				}
				if !slices.Equal(sequence, want) {
					t.Fatalf("sequence %v, want %v", sequence, want)
				}
			}
			if tc.cmd == "refusal fallback" {
				models := result["modelUsage"].(map[string]any)
				since := result["model_usage_since_last_result"].(map[string]any)
				var input, output float64
				for _, row := range since {
					delta := row.(map[string]any)
					input += delta["inputTokens"].(float64)
					output += delta["outputTokens"].(float64)
				}
				usage := result["usage"].(map[string]any)
				if len(since) != 2 || input != usage["input_tokens"] || output != usage["output_tokens"] {
					t.Fatal("per-model deltas disagree with result usage")
				}
				if len(models) != 2 {
					t.Fatalf("cumulative models %v", models)
				}
			}
			if tc.cmd == "compact" || tc.cmd == "ratelimit" {
				usage := result["usage"].(map[string]any)
				if usage["input_tokens"] != float64(0) || usage["output_tokens"] != float64(0) || len(result["modelUsage"].(map[string]any)) != 0 {
					t.Fatal("unexpected billed model usage")
				}
				if tc.cmd == "compact" && (result["stop_reason"] != nil || result["result"] != "") {
					t.Fatal("unexpected manual compact result")
				}
			}
			if result["is_error"] != (tc.stop != "") || (tc.stop != "" && result["stop_reason"] != tc.stop) {
				t.Fatal(result)
			}
		})
	}
}

func TestContextEstimatePerResponse(t *testing.T) {
	f := &fakeLink{inputs: []*input{userInput("in-1", "/fake compact auto"), userInput("in-2", "/fake think")}, clock: RecordingClock{clock.New()}}
	f.run(t)
	known := false
	seen := map[string]bool{}
	var expected, actual []float64
	for _, e := range f.events {
		var payload map[string]any
		if err := json.Unmarshal([]byte(e.Json), &payload); err != nil {
			t.Fatal(err)
		}
		switch e.Kind {
		case pb.SessionEvent_KIND_CONTEXT:
			if payload["selected_model"] != "sonnet" {
				t.Fatalf("context selection %v, want sonnet", payload["selected_model"])
			}
			if e.Ephemeral {
				actual = append(actual, payload["used_tokens"].(float64))
			} else {
				known = true
			}
		case pb.SessionEvent_KIND_ASSISTANT:
			if e.Ephemeral {
				continue
			}
			msg := payload["message"].(map[string]any)
			id := msg["id"].(string)
			if known && !seen[id] {
				u := msg["usage"].(map[string]any)
				expected = append(expected, u["input_tokens"].(float64)+u["cache_creation_input_tokens"].(float64)+u["cache_read_input_tokens"].(float64))
			}
			seen[id] = true
		}
	}
	if len(expected) == 0 || !slices.Equal(actual, expected) {
		t.Fatalf("estimates %v, want %v", actual, expected)
	}
}

func TestManualCompactOwnTurn(t *testing.T) {
	for _, first := range []bool{true, false} {
		note := userInput("note", "note")
		note.Kind = pb.SessionReply_Inputs_Input_KIND_NOTE
		compact, ordinary := userInput("compact", "/fake compact "), userInput("hello", "hello")
		inputs := []*input{note, compact, ordinary}
		if !first {
			inputs = []*input{ordinary, note, compact}
		}
		f := &fakeLink{inputs: inputs, clock: RecordingClock{clock.New()}, ended: 2}
		f.run(t)
		var order []string
		for _, e := range f.events {
			if e.Kind == pb.SessionEvent_KIND_TURN_STARTED {
				order = append(order, "start")
			}
			if e.Kind == pb.SessionEvent_KIND_SDK_NOTICE && strings.Contains(e.Json, `"status":"compacting"`) {
				order = append(order, "compact")
			}
		}
		want := []string{"compact", "start", "start"}
		index := 0
		if !first {
			want = []string{"start", "compact", "start"}
			index = 1
		}
		r := f.kinds(pb.SessionEvent_KIND_RESULT)
		if !slices.Equal(order, want) || len(r) != 2 || r[index]["result"] != "" || r[index]["stop_reason"] != nil ||
			r[1-index]["result"] == "" || r[1-index]["stop_reason"] != "end_turn" {
			t.Fatalf("unexpected compact ordering or results: %v", order)
		}
	}
}

type compactGate struct {
	RecordingClock
	started chan struct{}
	resume  chan time.Time
}

func (c compactGate) After(d time.Duration) <-chan time.Time {
	if d == 2*time.Second {
		close(c.started)
		return c.resume
	}
	return c.RecordingClock.After(d)
}

func TestManualCompactFinishesBeforeNow(t *testing.T) {
	c := compactGate{RecordingClock{clock.New()}, make(chan struct{}), make(chan time.Time, 1)}
	f := &fakeLink{inputs: []*input{userInput("compact", "/fake compact")}, clock: c, hints: make(chan *pb.WorkerEvent, 1), ended: 2}
	f.runWhile(t, func() {
		wait.Recv(t, c.started)
		now := userInput("next", "new")
		now.Priority = pb.InputPriority_INPUT_PRIORITY_NOW
		f.mu.Lock()
		f.inputs = []*input{now}
		f.mu.Unlock()
		f.hints <- inputNudge()
		wait.For(t, func() bool { f.mu.Lock(); defer f.mu.Unlock(); return len(f.inputs) == 0 })
		c.resume <- c.Now()
	})
	var sequence []string
	for _, e := range f.events {
		switch e.Kind {
		case pb.SessionEvent_KIND_SDK_NOTICE:
			if strings.Contains(e.Json, `"compact_result":"success"`) {
				sequence = append(sequence, "success")
			}
			if strings.Contains(e.Json, `"subtype":"compact_boundary"`) {
				sequence = append(sequence, "boundary")
			}
		case pb.SessionEvent_KIND_RESULT:
			sequence = append(sequence, "result")
		}
	}
	if !slices.Equal(sequence, []string{"success", "boundary", "result", "result"}) {
		t.Fatal(sequence)
	}
}

func TestInterruptedManualCompactStops(t *testing.T) {
	c := compactGate{RecordingClock{clock.New()}, make(chan struct{}), make(chan time.Time, 1)}
	f := &fakeLink{inputs: []*input{userInput("compact", "/fake compact")}, clock: c, hints: make(chan *pb.WorkerEvent, 1)}
	f.runWhile(t, func() {
		wait.Recv(t, c.started)
		f.mu.Lock()
		turn := f.turns
		f.mu.Unlock()
		if turn != 1 {
			t.Fatalf("compaction must have a running turn to interrupt, got turn %d", turn)
		}
		f.hints <- &pb.WorkerEvent{Event: &pb.WorkerEvent_Nudge_{Nudge: &pb.WorkerEvent_Nudge{
			SessionId: linkSessionID, Reasons: []pb.WorkerEvent_Nudge_Reason{pb.WorkerEvent_Nudge_REASON_INTERRUPT}, InterruptTurnNo: turn,
		}}}
	})
	report := f.reports[len(f.reports)-1]
	if report.GetOutcome() != pb.TurnOutcome_TURN_OUTCOME_STOPPED {
		t.Fatalf("compaction ended as %v, want STOPPED", report.GetOutcome())
	}
	for _, e := range f.events {
		if e.GetKind() == pb.SessionEvent_KIND_SDK_NOTICE && (strings.Contains(e.GetJson(), `"compact_result":"success"`) ||
			strings.Contains(e.GetJson(), `"subtype":"compact_boundary"`)) {
			t.Fatalf("interrupted compaction published success: %s", e.GetJson())
		}
	}
}

func TestUsageCheckpointRejectsNegativeNewModel(t *testing.T) {
	s := session{totalUsage: usageTotals{Models: map[string]tokenCounts{"existing": {Input: 1}}}}
	if err := s.loadUsage(`{"models":{"existing":{"input_tokens":1},"new":{"output_tokens":-1}}}`); err == nil {
		t.Fatal("accepted negative usage for new model")
	}
}

func TestInputSelection(t *testing.T) {
	s := session{model: "sonnet", effort: "high", reportedModels: []*pb.ResolvedModel{{Value: "opus", ModelId: "actual-opus"}}}
	s.totalUsage.Selection = "sonnet"
	in := userInput("in-1", "hello")
	model, clear := "opus", ""
	in.Model = &model
	s.selectInput(in)
	if s.totalUsage.Selection != "opus" || s.model != "actual-opus" || s.effort != "high" {
		t.Fatalf("selected %s, actual %s, effort %s", s.totalUsage.Selection, s.model, s.effort)
	}
	in.Model = nil
	in.Effort = &clear
	s.selectInput(in)
	if s.effort != "" || s.model != "actual-opus" {
		t.Fatalf("after clear: %q, %q", s.model, s.effort)
	}
}
