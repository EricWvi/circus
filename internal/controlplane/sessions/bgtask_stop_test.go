package sessions_test

import (
	"slices"
	"strings"
	"testing"

	circusv1 "github.com/EricWvi/circus/gen/go/circus/v1"
	"github.com/EricWvi/circus/internal/store"
	wc "github.com/EricWvi/circus/internal/testutil/workerclient"
)

const reasonBgtaskStop = circusv1.WorkerEvent_Nudge_REASON_BGTASK_STOP

// firstNudge returns the next Nudge for id, skipping other hints.
func firstNudge(t *testing.T, ev wc.Events, id string) *circusv1.WorkerEvent_Nudge {
	t.Helper()
	for {
		if n := next(t, ev).GetNudge(); n.GetSessionId() == id {
			return n
		}
	}
}

func stopIDs(t *testing.T, c *wc.Client, epoch uint64) []string {
	t.Helper()
	return call(t, c, wc.State("s1", epoch, circusv1.GetSessionState_SECTION_BGTASK_STOPS)).GetState().GetState().GetBgtaskStopIds()
}

// TestBgTaskStopReason: a stop request nudges BGTASK_STOP, which stays
// pending (re-sent after ResumeLeases) until the holder reads
// SECTION_BGTASK_STOPS; the section lists requested tasks until they end,
// and a resumption raises the reason again while one is listed.
func TestBgTaskStopReason(t *testing.T) {
	f := newFixture(t)
	c, ev, epoch := held(t, f)
	// INPUT is cleared for good: any later Nudge is about the stops.
	call(t, c, wc.TakeInputs("s1", epoch))
	wantOk(t, call(t, c, wc.Patch("s1", epoch, &circusv1.PatchSessionState{BgtasksStarted: []*circusv1.PatchSessionState_BackgroundTask{
		{TaskId: "t1", Kind: "local_bash"}, {TaskId: "t2", Kind: "local_bash"},
	}})), false)
	if ids := stopIDs(t, c, epoch); len(ids) != 0 {
		t.Fatalf("stops before any request: %v", ids)
	}
	_, err := f.st.RequestBgTaskStop(t.Context(), "s1", "t1", ms(f))
	must(t, err)
	f.svc.Wake("s1", reasonBgtaskStop)
	nudge(t, ev, "s1", reasonBgtaskStop)

	// Not read yet: a resumption re-sends it.
	c2 := f.dial(0, "boot-a")
	ev2 := f.attach(c2, 1)
	if !call2resume(t, c2, "s1", epoch) {
		t.Fatal("resume")
	}
	nudge(t, ev2, "s1", reasonBgtaskStop)
	if ids := stopIDs(t, c2, epoch); !slices.Equal(ids, []string{"t1"}) {
		t.Fatalf("stops = %v, want [t1]", ids)
	}
	f.settle()

	// Read, and the task ended: nothing pending, nothing listed, and a
	// resumption raises nothing (the next Nudge is the INPUT below).
	wantOk(t, call(t, c2, wc.Patch("s1", epoch, &circusv1.PatchSessionState{BgtasksEnded: []string{"t1"}})), false)
	if ids := stopIDs(t, c2, epoch); len(ids) != 0 {
		t.Fatalf("stops after the end: %v", ids)
	}
	c3 := f.dial(0, "boot-a")
	ev3 := f.attach(c3, 1)
	if !call2resume(t, c3, "s1", epoch) {
		t.Fatal("resume")
	}
	f.settle()
	f.svc.Wake("s1", circusv1.WorkerEvent_Nudge_REASON_INPUT)
	if n := firstNudge(t, ev3, "s1"); hasReason(n, reasonBgtaskStop) {
		t.Fatalf("BGTASK_STOP raised without a request: %v", n)
	}

	// Read but not ended: a resumption raises it again (a holder that read
	// it before a restart of the control plane may not have acted on it).
	_, err = f.st.RequestBgTaskStop(t.Context(), "s1", "t2", ms(f))
	must(t, err)
	if ids := stopIDs(t, c3, epoch); !slices.Equal(ids, []string{"t2"}) {
		t.Fatalf("stops = %v, want [t2]", ids)
	}
	c4 := f.dial(0, "boot-a")
	ev4 := f.attach(c4, 1)
	if !call2resume(t, c4, "s1", epoch) {
		t.Fatal("resume")
	}
	nudge(t, ev4, "s1", reasonBgtaskStop)
}

// TestNudgeCarriesEveryReason: all pending reasons reach the holder even
// when they exceed the per-frame cap.
func TestNudgeCarriesEveryReason(t *testing.T) {
	f := newFixture(t)
	_, ev, _ := held(t, f)
	all := []circusv1.WorkerEvent_Nudge_Reason{circusv1.WorkerEvent_Nudge_REASON_INPUT, circusv1.WorkerEvent_Nudge_REASON_JOB,
		circusv1.WorkerEvent_Nudge_REASON_INTERRUPT, circusv1.WorkerEvent_Nudge_REASON_APPROVAL, circusv1.WorkerEvent_Nudge_REASON_RELEASE,
		reasonBgtaskStop, circusv1.WorkerEvent_Nudge_REASON_KEEPALIVE}
	f.svc.Wake("s1", all...)
	seen := make(map[circusv1.WorkerEvent_Nudge_Reason]bool)
	for len(seen) < len(all) {
		n := firstNudge(t, ev, "s1")
		for _, reason := range n.GetReasons() {
			if !slices.Contains(all, reason) {
				t.Fatalf("unexpected nudge reason: %v", reason)
			}
			seen[reason] = true
		}
	}
}

// TestBgTaskOutputEphemeralOnly: an ephemeral BGTASK_OUTPUT reaches the
// watchers live; a durable one drops its batch.
func TestBgTaskOutputEphemeralOnly(t *testing.T) {
	f := newFixture(t)
	c, _, epoch := held(t, f)
	before := f.get("s1")
	output := `{"task_id":"t1","tool_use_id":"tu","output":"hi\n","total_bytes":3,"truncated":false}`
	wantOk(t, call(t, c, wc.Publish("s1", epoch, 1,
		&circusv1.PublishEvents_Event{Kind: circusv1.SessionEvent_KIND_BGTASK_OUTPUT, Json: output, Ephemeral: true})), false)
	if live := f.bus.live(); len(live) != 1 || live[0].GetKind() != circusv1.SessionEvent_KIND_BGTASK_OUTPUT || live[0].GetPayloadJson() != output {
		t.Fatalf("live %v", live)
	}
	// Over the live payload cap: announced truncated, without its bytes.
	big := `{"output":"` + strings.Repeat("x", store.MaxEventPayloadBytes) + `"}`
	wantOk(t, call(t, c, wc.Publish("s1", epoch, 2,
		&circusv1.PublishEvents_Event{Kind: circusv1.SessionEvent_KIND_BGTASK_OUTPUT, Json: big, Ephemeral: true})), false)
	if live := f.bus.live(); len(live) != 2 || !live[1].GetTruncated() || live[1].GetPayloadJson() != "" {
		t.Fatalf("live %v", live[1:])
	}
	wantRejected(t, call(t, c, wc.Publish("s1", epoch, 3,
		&circusv1.PublishEvents_Event{Kind: circusv1.SessionEvent_KIND_ASSISTANT, Json: `{}`},
		&circusv1.PublishEvents_Event{Kind: circusv1.SessionEvent_KIND_BGTASK_OUTPUT, Json: output})), circusv1.SessionReply_Rejected_CODE_INVALID)
	if after := f.get("s1"); len(f.bus.live()) != 2 || after.LastEventSeq != before.LastEventSeq ||
		after.DroppedEventBatches != before.DroppedEventBatches+1 {
		t.Fatal("a durable BGTASK_OUTPUT was published")
	}
}

func TestContextAndSDKNoticeEvents(t *testing.T) {
	f := newFixture(t)
	c, _, epoch := held(t, f)
	seq := f.get("s1").LastEventSeq
	for i, k := range []circusv1.SessionEvent_Kind{circusv1.SessionEvent_KIND_CONTEXT, circusv1.SessionEvent_KIND_SDK_NOTICE} {
		wantOk(t, call(t, c, wc.Publish("s1", epoch, uint64(i+1),
			&circusv1.PublishEvents_Event{Kind: k, Json: `{"live":true}`, Ephemeral: true},
			&circusv1.PublishEvents_Event{Kind: k, Json: `{"stored":true}`},
			&circusv1.PublishEvents_Event{Kind: k, Json: strings.Repeat(" ", store.MaxEventPayloadBytes) + "{}"})), false)
		live := f.bus.live()
		if len(live) != i+1 || live[i].GetKind() != k || live[i].GetSeq() != 0 || live[i].GetPayloadJson() != `{"live":true}` {
			t.Fatalf("live events: %v", live)
		}
		page, err := f.st.ReadEvents(t.Context(), store.EventFilter{SessionID: "s1", AfterSeq: seq, Limit: 3, MaxBytes: 1 << 20})
		must(t, err)
		kind := strings.TrimPrefix(k.String(), "KIND_")
		if len(page.Events) != 2 || page.Events[0].Kind != kind || string(page.Events[0].Payload) != `{"stored":true}` || page.Events[1].Kind != kind || !page.Events[1].Truncated || len(page.Events[1].Payload) != 0 {
			t.Fatalf("replay: %+v", page)
		}
		seq = page.Events[1].Seq
	}
}

func TestToolOutputEphemeralOnly(t *testing.T) {
	f := newFixture(t)
	c, _, epoch := held(t, f)
	before := f.get("s1").LastEventSeq
	const kind = circusv1.SessionEvent_KIND_TOOL_OUTPUT
	const output = `{"tool_use_id":"tu","output":"hi","total_bytes":"2","truncated":false}`
	wantOk(t, call(t, c, wc.Publish("s1", epoch, 1,
		&circusv1.PublishEvents_Event{Kind: kind, Json: output, Ephemeral: true})), false)
	wantRejected(t, call(t, c, wc.Publish("s1", epoch, 2,
		&circusv1.PublishEvents_Event{Kind: kind, Json: output})), circusv1.SessionReply_Rejected_CODE_INVALID)
	if live := f.bus.live(); len(live) != 1 || live[0].GetKind() != kind || live[0].GetPayloadJson() != output || f.get("s1").LastEventSeq != before {
		t.Fatalf("expected live output only, got %v", live)
	}
}
