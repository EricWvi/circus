package calls_test

import (
	"context"
	"reflect"
	"testing"
	"time"

	pb "github.com/EricWvi/circus/gen/go/circus/v1"
	"github.com/EricWvi/circus/internal/controlplane/calls"
	"github.com/EricWvi/circus/internal/controlplane/gateway"
	"github.com/EricWvi/circus/internal/controlplane/sessions"
	"github.com/EricWvi/circus/internal/store"
	"github.com/EricWvi/circus/internal/wire"
)

func TestWatchForegroundOutput(t *testing.T) {
	bus := sessions.NewBus(sessions.DefaultBusOptions())
	defer bus.Close()
	j := newJobFixture(t, func(c *calls.Config, _ *gateway.Config) { c.Ephemeral = bus.Ephemeral })
	durable := func() store.EventPage {
		page, err := j.db.ReadEvents(j.ctx, store.EventFilter{SessionID: "s", Limit: 100, MaxBytes: 1 << 20})
		must(t, err)
		return page
	}
	before := durable()
	dispatch := func(id string) {
		call := background(id, "s")
		call.GetBash().RunInBackground = false
		sub, err := j.router.SubmitSession(j.ctx, "u", "desk", call, calls.Admission{
			Epoch: uint64(j.fence.Epoch), ToolUseID: "tool-" + id, WorkerID: "w", BootID: "b", ConnID: "conn",
		})
		must(t, err)
		t.Cleanup(func() { _ = sub.Close() })
		j.dispatched(id)
		j.running(j.link, id)
	}
	want := func(id string, wanted bool) {
		t.Helper()
		msg := receive(t, j.ctx, j.link)
		if m := msg.GetCallOutputWanted(); m.GetCallId() != id || m.Wanted != wanted {
			t.Fatalf("want %s interest %t, got %v", id, wanted, msg)
		}
	}
	watch := func(session string) (*sessions.Watcher, func()) {
		w, err := bus.Watch(session, "u")
		must(t, err)
		stop := j.router.WatchOutput(session)
		return w, func() { stop(); w.Close() }
	}
	other, closeOther := watch("other")
	defer closeOther()
	dispatch("first")
	// Subsequent dispatches also serve as barriers for unexpected interest.
	j.submitAdmitted("background")
	j.result(j.link, "background")
	j.waitState("background", store.CallCompleted)
	a, closeA := watch("s")
	want("first", true)
	b, closeB := watch("s")
	want("first", true)
	dispatch("second")
	want("second", true)
	conn, ok, err := j.registry.Lookup(j.ctx, "d")
	if err != nil || !ok {
		t.Fatal(err)
	}
	report := &pb.CallOutput{CallId: "first", Output: "tail\n", TotalBytes: 12345, Truncated: true}
	stale := conn
	stale.Target.ConnectionID = "old"
	j.router.OnCallOutput(stale, report)
	for _, w := range []*sessions.Watcher{a, b} {
		if items, err := w.Take(); err != nil || len(items) != 0 {
			t.Fatalf("superseded connection published output: %v, %v", items, err)
		}
	}
	send(t, j.ctx, j.link, &pb.DaemonUplink{Payload: &pb.DaemonUplink_CallOutput{CallOutput: report}})
	select {
	case <-a.Ready():
	case <-j.ctx.Done():
		t.Fatal("missing live output")
	}
	j.result(j.link, "first")
	j.waitState("first", store.CallCompleted)
	j.router.OnCallOutput(conn, report)
	for _, w := range []*sessions.Watcher{a, b} {
		items, err := w.Take()
		must(t, err)
		if len(items) != 1 {
			t.Fatalf("reports: %v", items)
		}
		e := items[0].Event
		if e.GetSeq() != 0 || !e.GetEphemeral() || e.Kind != pb.SessionEvent_KIND_TOOL_OUTPUT ||
			e.PayloadJson != `{"tool_use_id":"tool-first","output":"tail\n","total_bytes":"12345","truncated":true}` {
			t.Fatalf("live event: %v", e)
		}
	}
	if items, err := other.Take(); err != nil || len(items) != 0 {
		t.Fatalf("other session: %v, %v", items, err)
	}
	// A same-boot reconnect restores interest from the running status.
	j.disconnect(j.link)
	j.link = j.open("boot")
	if got := receive(t, j.ctx, j.link).GetCallQuery().GetCallId(); got != "second" {
		t.Fatalf("query for %q", got)
	}
	j.finishSync(j.link)
	running := statusRunning("second")
	running.GetCallStatus().ForegroundBash = true
	send(t, j.ctx, j.link, running)
	want("second", true)
	closeA()
	j.submitAdmitted("another-background")
	j.result(j.link, "another-background")
	j.waitState("another-background", store.CallCompleted)
	closeB()
	want("second", false)
	j.result(j.link, "second")
	j.waitState("second", store.CallCompleted)
	if !reflect.DeepEqual(before, durable()) {
		t.Fatal("live output changed durable events")
	}
}

func TestOutputInterestRetriesBusyLink(t *testing.T) {
	j := newJobFixture(t, func(c *calls.Config, _ *gateway.Config) {
		c.Ephemeral = func(string, *pb.SessionEvent) {}
		sender := c.Sender
		busy := false
		c.Sender = calls.SenderFunc(func(ctx context.Context, target gateway.Target, msg *pb.DaemonDownlink) error {
			if msg.GetCallOutputWanted() != nil {
				busy = !busy
				if busy {
					return wire.ErrBusy
				}
			}
			return sender.Deliver(ctx, target, msg)
		})
	})
	call := background("live", "s")
	call.GetBash().RunInBackground = false
	sub, err := j.router.SubmitSession(j.ctx, "u", "desk", call, calls.Admission{
		Epoch: uint64(j.fence.Epoch), ToolUseID: "tu", WorkerID: "w", BootID: "b", ConnID: "conn",
	})
	must(t, err)
	defer sub.Close()
	j.dispatched("live")
	closeStream := j.router.WatchOutput("s")
	for _, want := range []bool{true, false} {
		if !want {
			closeStream()
		}
		eventually(t, func() bool {
			j.advance(time.Second)
			msg, ok := tryReceive(t, j.ctx, j.link, 10*time.Millisecond)
			if ok && (msg.GetCallOutputWanted().GetCallId() != "live" || msg.GetCallOutputWanted().Wanted != want) {
				t.Fatalf("unexpected retry %v", msg)
			}
			return ok
		})
	}
	j.result(j.link, "live")
	j.waitState("live", store.CallCompleted)
}
