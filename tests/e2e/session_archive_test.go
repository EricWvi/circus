//go:build e2e && linux

package e2e

import (
	"testing"

	"connectrpc.com/connect"
	pb "github.com/EricWvi/circus/gen/go/circus/v1"
	"github.com/EricWvi/circus/internal/clock"
	"github.com/EricWvi/circus/internal/testutil/fakeworker"
)

func TestSessionArchive(t *testing.T) {
	h := newHarness(t)
	api, project := browserSessionAPI(t, h)
	startScriptedWorker(t, h, fakeworker.RecordingClock{Fake: clock.New()})
	s := openFakeSession(t, api, project)
	checkList := func(archived, present bool) {
		t.Helper()
		list, err := api.ListSessions(s.ctx, connect.NewRequest(&pb.ListSessionsRequest{Archived: archived}))
		must(t, err)
		rows := list.Msg.GetSessions()
		if !present && len(rows) == 0 {
			return
		}
		if present && len(rows) == 1 && rows[0].GetSessionId() == s.id && (rows[0].GetArchivedAtUnixMs() != 0) == archived {
			return
		}
		t.Fatalf("archived=%t, want session present=%t: %v", archived, present, rows)
	}
	checkList(false, true)
	_, err := api.SetSessionsArchived(s.ctx, connect.NewRequest(&pb.SetSessionsArchivedRequest{
		SessionIds: []string{s.id}, Archived: true,
	}))
	must(t, err)
	checkList(false, false)
	checkList(true, true)

	w := s.watch(0)
	w.expect(pb.SessionEvent_KIND_UNSPECIFIED)
	s.send("hello from an archived session", pb.InputPriority_INPUT_PRIORITY_NORMAL)
	checkList(false, true)
	checkList(true, false)
	w.until(contains(pb.SessionEvent_KIND_RESULT, "You said"))
	got := s.state(pb.Session_STATE_IDLE, pb.TurnOutcome_TURN_OUTCOME_COMPLETED)
	if got.GetTurnCount() != 1 {
		t.Fatalf("turn count = %d, want 1", got.GetTurnCount())
	}
}
