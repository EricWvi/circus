package controlplane_test

import (
	"net/http"
	"strconv"
	"testing"
	"time"

	"connectrpc.com/connect"
	circusv1 "github.com/EricWvi/circus/gen/go/circus/v1"
	"github.com/EricWvi/circus/gen/go/circus/v1/circusv1connect"
	"github.com/EricWvi/circus/internal/controlplane"
	"github.com/EricWvi/circus/internal/store"
	"github.com/EricWvi/circus/internal/testutil/providertest"
)

// TestServerTimeHeader: Web API responses carry the server's configured
// clock, not the host's: a unary RPC, a server stream and a Library HTTP
// transfer, with Config.Now five hours ahead of the real time.
func TestServerTimeHeader(t *testing.T) {
	const skew = 5 * time.Hour
	ahead := func() time.Time { return time.Now().Add(skew) }
	h := newServer(t, controlplane.Config{Now: ahead}, nil)
	client, owner := h.machineBrowser(t, true)
	ctx := t.Context()

	check := func(t *testing.T, what string, header http.Header, before, after time.Time) {
		t.Helper()
		raw := header.Get(controlplane.ServerTimeHeader)
		ms, err := strconv.ParseInt(raw, 10, 64)
		if err != nil {
			t.Fatalf("%s: %s = %q", what, controlplane.ServerTimeHeader, raw)
		}
		if lo, hi := before.Add(skew).UnixMilli(), after.Add(skew).UnixMilli(); ms < lo || ms > hi {
			t.Fatalf("%s: server time %d, want within [%d, %d] (the configured clock)", what, ms, lo, hi)
		}
	}

	if err := h.st.CreateIdentity(ctx, store.Identity{Kind: store.KindDevice, ID: "d1", UserID: owner, Name: "box", MachineID: "m1", OS: "linux", CreatedAt: ahead().UnixMilli()}); err != nil {
		t.Fatal(err)
	}
	before := time.Now()
	project, err := circusv1connect.NewProjectServiceClient(client, h.base).CreateProject(ctx, connect.NewRequest(&circusv1.CreateProjectRequest{
		Name: "Project", Locations: []*circusv1.Project_Location{{Device: "box", Path: "/work"}},
	}))
	if err != nil {
		t.Fatal(err)
	}
	check(t, "unary RPC", project.Header(), before, time.Now())

	h.addModelCatalog(t, ctx, client, owner)
	sessions := circusv1connect.NewSessionServiceClient(client, h.base)
	created, err := sessions.CreateSession(ctx, connect.NewRequest(&circusv1.CreateSessionRequest{ClientRequestId: "create-session", ProjectId: project.Msg.GetProject().GetProjectId(), Config: providertest.Config()}))
	if err != nil {
		t.Fatal(err)
	}
	id := created.Msg.GetSession().GetSessionId()
	if _, err := sessions.SendMessage(ctx, connect.NewRequest(&circusv1.SendMessageRequest{SessionId: id, ClientMsgId: "m1", Text: "hello"})); err != nil {
		t.Fatal(err)
	}
	before = time.Now()
	stream, err := sessions.WatchSession(ctx, connect.NewRequest(&circusv1.WatchSessionRequest{SessionId: id}))
	if err != nil {
		t.Fatal(err)
	}
	defer stream.Close()
	if !stream.Receive() {
		t.Fatalf("watch: %v", stream.Err())
	}
	check(t, "server stream", stream.ResponseHeader(), before, time.Now())

	before = time.Now()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, h.base+"/v1/library/items/lib_0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b", nil)
	if err != nil {
		t.Fatal(err)
	}
	res, err := client.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	_ = res.Body.Close()
	if res.StatusCode != http.StatusNotFound {
		t.Fatalf("Library download of a missing item: status %d", res.StatusCode)
	}
	check(t, "Library HTTP", res.Header, before, time.Now())
}
