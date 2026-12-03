package webapi_test

import (
	"fmt"
	"strings"
	"testing"

	"connectrpc.com/connect"
	circusv1 "github.com/EricWvi/circus/gen/go/circus/v1"
	"github.com/EricWvi/circus/internal/controlplane/webapi"
	"github.com/EricWvi/circus/internal/store"
	"github.com/EricWvi/circus/internal/store/storetest"
)

func (c *client) setArchived(t *testing.T, archived bool, ids ...string) error {
	t.Helper()
	_, err := c.sessions.SetSessionsArchived(t.Context(), connect.NewRequest(&circusv1.SetSessionsArchivedRequest{
		SessionIds: ids, Archived: archived,
	}))
	return err
}

func (h *harness) checkArchiveTimes(t *testing.T, id string, archived, unarchived int64) {
	t.Helper()
	s, err := h.st.GetSession(t.Context(), id, h.clock.Load())
	if err != nil {
		t.Fatal(err)
	}
	if s.ArchivedAt != archived || s.UnarchivedAt != unarchived {
		t.Fatalf("archive times = (%d, %d), want (%d, %d)", s.ArchivedAt, s.UnarchivedAt, archived, unarchived)
	}
}

func TestSetSessionsArchived(t *testing.T) {
	h, super := newHarness(t)
	ctx := t.Context()
	p, a := sessionSetup(t, h, super)
	b := super.mustSession(t, p.ProjectId)
	active := super.mustSession(t, p.ProjectId)
	bob := h.signIn(t, "bob", "bob@example.com")
	h.foreignSession(t, "bob", "bob-project", "bob-session")
	id := a.SessionId

	wantCode(t, h.browser(t).setArchived(t, true, id), connect.CodeUnauthenticated)
	wantField(t, super.setArchived(t, true), connect.CodeInvalidArgument, "session_ids")
	wantField(t, super.setArchived(t, true, id, id), connect.CodeInvalidArgument, "session_ids")
	wantField(t, super.setArchived(t, true, id, strings.Repeat("s", store.MaxIDBytes+1)), connect.CodeInvalidArgument, "session_id")
	wantCode(t, super.setArchived(t, true, id, ""), connect.CodeNotFound)
	batch := make([]string, store.MaxSessionArchiveBatch+1)
	for i := range batch {
		batch[i] = fmt.Sprintf("missing-%d", i)
	}
	wantCode(t, super.setArchived(t, true, batch[:len(batch)-1]...), connect.CodeNotFound)
	wantField(t, super.setArchived(t, true, batch...), connect.CodeInvalidArgument, "session_ids")
	wantCode(t, bob.setArchived(t, true, "bob-session", id), connect.CodeNotFound)
	wantCode(t, super.setArchived(t, true, id, "bob-session"), connect.CodeNotFound)
	h.checkArchiveTimes(t, id, 0, 0)
	h.checkArchiveTimes(t, "bob-session", 0, 0)

	h.startTurn(t, h.lease(t, id), 1)
	h.makeReadOnly(t, b.SessionId)
	before := super.getSession(t, id)
	events := len(h.events(t, id))
	archivedAt := h.clock.Add(1000)
	if err := super.setArchived(t, true, id, b.SessionId); err != nil {
		t.Fatal(err)
	}
	got := super.getSession(t, id)
	if got.ArchivedAtUnixMs != archivedAt || got.State != before.State || got.LastActivityAtUnixMs != before.LastActivityAtUnixMs {
		t.Fatalf("archived session = %v, before = %v", got, before)
	}
	if n := len(h.events(t, id)); n != events {
		t.Fatalf("archiving added %d events", n-events)
	}
	renamed, err := super.sessions.UpdateSession(ctx, connect.NewRequest(&circusv1.UpdateSessionRequest{SessionId: id, Title: new("Renamed")}))
	if err != nil || renamed.Msg.GetArchivedAtUnixMs() != archivedAt || renamed.Msg.GetTitle() != "Renamed" {
		t.Fatalf("rename archived session = %v, %v", renamed, err)
	}
	list, err := super.sessions.ListSessions(ctx, connect.NewRequest(&circusv1.ListSessionsRequest{ProjectId: p.ProjectId, Archived: true}))
	if err != nil || len(list.Msg.GetSessions()) != 2 {
		t.Fatalf("archived sessions = %v, %v", list, err)
	}
	for _, s := range list.Msg.Sessions {
		if s.ArchivedAtUnixMs != archivedAt {
			t.Fatalf("archive time missing in list: %v", s)
		}
	}
	list, err = super.sessions.ListSessions(ctx, connect.NewRequest(&circusv1.ListSessionsRequest{ProjectId: p.ProjectId}))
	if err != nil || len(list.Msg.GetSessions()) != 1 || list.Msg.Sessions[0].SessionId != active.SessionId {
		t.Fatalf("unarchived sessions = %v, %v", list, err)
	}
	wantCalls(t, "archive wakes nothing", h.waker.take())

	_, err = super.sessions.DeleteSession(ctx, connect.NewRequest(&circusv1.DeleteSessionRequest{SessionId: b.SessionId}))
	if err != nil {
		t.Fatal(err)
	}
	wantCode(t, super.setArchived(t, false, id, b.SessionId), connect.CodeNotFound)
	h.checkArchiveTimes(t, id, archivedAt, 0)
	if err := super.setArchived(t, false, id); err != nil {
		t.Fatal(err)
	}
	h.checkArchiveTimes(t, id, 0, h.clock.Load())
}

func TestAutomaticUnarchiveRollback(t *testing.T) {
	for _, name := range []string{"SendMessage", "ResolveApproval"} {
		t.Run(name, func(t *testing.T) {
			var faulty *storetest.Faulty
			h, super := newHarness(t, func(cfg *webapi.Config) {
				faulty = storetest.NewFaulty(cfg.Store)
				cfg.Store = faulty
			})
			ctx := t.Context()
			_, sess := sessionSetup(t, h, super)
			id := sess.SessionId
			if err := super.setArchived(t, true, id); err != nil {
				t.Fatal(err)
			}
			at := h.clock.Load()
			request := func() error {
				_, err := super.send(t, id, "m1", "hello")
				return err
			}
			if name == "ResolveApproval" {
				h.requestApproval(t, h.lease(t, id), "ap1", 600_000)
				request = func() error {
					_, err := super.sessions.ResolveApproval(ctx, connect.NewRequest(&circusv1.ResolveApprovalRequest{ApprovalId: "ap1"}))
					return err
				}
			}

			// Fail the commit after the input or resolution, the unarchive,
			// and the event writes. SendMessage also records the event seq.
			commit := 4
			if name == "SendMessage" {
				commit = 5
			}
			faulty.FailWrite(commit, nil)
			wantCode(t, request(), connect.CodeInternal)
			h.checkArchiveTimes(t, id, at, 0)
			if err := request(); err != nil {
				t.Fatal(err)
			}
			// The retry must still insert the input or change the approval.
			h.checkArchiveTimes(t, id, 0, at)
		})
	}
}
