//go:build e2e && linux

package e2e

import (
	"testing"

	"connectrpc.com/connect"
	pb "github.com/EricWvi/circus/gen/go/circus/v1"
	"github.com/EricWvi/circus/internal/clock"
	"github.com/EricWvi/circus/internal/testutil/fakeworker"
)

func TestSessionRead(t *testing.T) {
	h := newHarness(t)
	api, project := browserSessionAPI(t, h)
	startScriptedWorker(t, h, fakeworker.RecordingClock{Fake: clock.New()})
	s := openFakeSession(t, api, project)
	w := s.watch(0)
	w.expect(pb.SessionEvent_KIND_UNSPECIFIED)
	s.send("hello from a new turn", pb.InputPriority_INPUT_PRIORITY_NORMAL)
	started := w.until(func(e *pb.SessionEvent) bool {
		return !e.GetEphemeral() && e.GetKind() == pb.SessionEvent_KIND_TURN_STARTED
	})
	w.until(durableContains(pb.SessionEvent_KIND_RESULT, "You said"))
	w.expect(pb.SessionEvent_KIND_CONTEXT)
	s.state(pb.Session_STATE_IDLE, pb.TurnOutcome_TURN_OUTCOME_COMPLETED)

	listed := func() *pb.Session {
		t.Helper()
		list, err := api.ListSessions(s.ctx, connect.NewRequest(&pb.ListSessionsRequest{ProjectId: project}))
		must(t, err)
		rows := list.Msg.GetSessions()
		if len(rows) != 1 || rows[0].GetSessionId() != s.id {
			t.Fatalf("listed sessions = %v, want %s", rows, s.id)
		}
		return rows[0]
	}
	setRead := func(read bool) {
		t.Helper()
		_, err := api.SetSessionsRead(s.ctx, connect.NewRequest(&pb.SetSessionsReadRequest{SessionIds: []string{s.id}, Read: read}))
		must(t, err)
	}
	if got := listed(); !got.GetUnread() || got.GetReadSeq() != 0 {
		t.Fatalf("completed turn: unread=%t read_seq=%d", got.GetUnread(), got.GetReadSeq())
	}
	setRead(true)
	stored, err := h.st.GetSession(s.ctx, s.id, 1)
	must(t, err)
	if got := listed(); got.GetUnread() || got.GetReadSeq() != uint64(stored.LastEventSeq) {
		t.Fatalf("marked read: unread=%t read_seq=%d, last event=%d", got.GetUnread(), got.GetReadSeq(), stored.LastEventSeq)
	}
	setRead(false)
	if got := listed(); !got.GetUnread() || got.GetReadSeq() != started.GetSeq()-1 {
		t.Fatalf("marked unread: unread=%t read_seq=%d, turn start=%d", got.GetUnread(), got.GetReadSeq(), started.GetSeq())
	}
}
