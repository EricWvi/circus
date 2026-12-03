package webapi_test

import (
	"fmt"
	"strings"
	"testing"

	"connectrpc.com/connect"
	circusv1 "github.com/EricWvi/circus/gen/go/circus/v1"
	"github.com/EricWvi/circus/internal/store"
)

func TestSetSessionsRead(t *testing.T) {
	h, super := newHarness(t)
	_, sess := sessionSetup(t, h, super)
	ctx := t.Context()
	id := sess.GetSessionId()
	setRead := func(c *client, ids ...string) error {
		_, err := c.sessions.SetSessionsRead(ctx, connect.NewRequest(&circusv1.SetSessionsReadRequest{SessionIds: ids}))
		return err
	}
	wantCode(t, setRead(h.browser(t), id), connect.CodeUnauthenticated)
	wantField(t, setRead(super), connect.CodeInvalidArgument, "session_ids")
	wantField(t, setRead(super, id, id), connect.CodeInvalidArgument, "session_ids")
	wantField(t, setRead(super, strings.Repeat("s", store.MaxIDBytes+1)), connect.CodeInvalidArgument, "session_id")
	wantCode(t, setRead(super, id, ""), connect.CodeNotFound)
	batch := make([]string, store.MaxSessionBatch+1)
	for i := range batch {
		batch[i] = fmt.Sprintf("missing-%d", i)
	}
	wantCode(t, setRead(super, batch[:store.MaxSessionBatch]...), connect.CodeNotFound)
	wantField(t, setRead(super, batch...), connect.CodeInvalidArgument, "session_ids")
	if super.getSession(t, id).GetUnread() {
		t.Fatal("rejected batch marked session unread")
	}

	events := []store.EventInput{{Kind: "USER", At: h.clock.Load()}, {Kind: "TURN_STARTED", At: h.clock.Load()}}
	if _, err := h.st.AppendEvents(ctx, id, nil, events, store.DefaultMaxViewBytes); err != nil {
		t.Fatal(err)
	}
	if err := setRead(super, id); err != nil {
		t.Fatal(err)
	}
	updated, err := super.sessions.UpdateSession(ctx, connect.NewRequest(&circusv1.UpdateSessionRequest{SessionId: id, Title: new("Renamed")}))
	if err != nil {
		t.Fatal(err)
	}
	for _, got := range []*circusv1.Session{updated.Msg, super.getSession(t, id)} {
		if !got.GetUnread() || got.GetReadSeq() != 1 {
			t.Fatalf("unread fields: %v", got)
		}
	}
	if n := len(h.events(t, id)); n != len(events) {
		t.Fatalf("set read or rename added %d events", n-len(events))
	}
}
