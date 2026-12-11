package controlplane_test

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"net/http/cookiejar"
	"net/url"
	"strings"
	"testing"
	"time"

	"connectrpc.com/connect"
	circusv1 "github.com/EricWvi/circus/gen/go/circus/v1"
	"github.com/EricWvi/circus/gen/go/circus/v1/circusv1connect"
	"github.com/EricWvi/circus/internal/auth"
	"github.com/EricWvi/circus/internal/controlplane"
	"github.com/EricWvi/circus/internal/credfile"
	"github.com/EricWvi/circus/internal/store"
	"github.com/EricWvi/circus/internal/testutil/fakeworker"
	"github.com/EricWvi/circus/internal/testutil/providertest"
	"github.com/EricWvi/circus/internal/testutil/wait"
	"google.golang.org/protobuf/proto"
)

// TestLeaseProviderSharesTheClock: the Web API judges a lease on the
// scheduler's clock, not on Config.Now: with Config.Now two hours ahead of
// the scheduler's (real) time, the lease a worker took is live for the
// scheduler, and GetSession tells its provider.
func TestLeaseProviderSharesTheClock(t *testing.T) {
	ahead := func() time.Time { return time.Now().Add(2 * time.Hour) }
	h := newServer(t, controlplane.Config{Now: ahead}, nil)
	ctx := wait.Ctx(t)
	var token string
	for line := range strings.SplitSeq(h.logs.String(), "\n") {
		var rec struct {
			URL string `json:"url"`
		}
		if json.Unmarshal([]byte(line), &rec) == nil && rec.URL != "" {
			u, _ := url.Parse(rec.URL)
			token = u.Query().Get("token")
		}
	}
	jar, _ := cookiejar.New(nil)
	client := &http.Client{Jar: jar}
	t.Cleanup(client.CloseIdleConnections)
	setup, err := circusv1connect.NewAuthServiceClient(client, h.base).Setup(ctx, connect.NewRequest(&circusv1.SetupRequest{DisplayName: "Admin", Token: token, Email: "admin@example.com", Password: "password-123"}))
	if err != nil {
		t.Fatal(err)
	}
	owner := setup.Msg.GetUser().GetUserId()
	daemon := h.enrollBox(t, ctx, owner, ahead())
	h.attachTestDaemon(t, ctx, daemon.Identity.ID, daemon.Token)
	enrollToken, _, err := auth.CreateEnrollToken(ctx, h.st, owner, store.KindWorker, time.Hour, ahead())
	if err != nil {
		t.Fatal(err)
	}
	worker, err := auth.Enroll(ctx, h.st, auth.EnrollRequest{Token: enrollToken, Kind: store.KindWorker, Name: "w", MachineID: "m2"}, ahead())
	if err != nil {
		t.Fatal(err)
	}
	machines := circusv1connect.NewMachineServiceClient(client, h.base)
	pid := providertest.Use(ctx, t, circusv1connect.NewProviderServiceClient(client, h.base), machines, "Gateway", worker.Identity.ID)
	project, err := circusv1connect.NewProjectServiceClient(client, h.base).CreateProject(ctx, connect.NewRequest(&circusv1.CreateProjectRequest{
		Name: "Project", Locations: []*circusv1.Project_Location{{Device: "box", Path: "/work"}},
	}))
	if err != nil {
		t.Fatal(err)
	}
	providertest.Report(ctx, t, h.st, owner, worker.Identity.ID, pid, providertest.Model)
	disconnectCatalog := h.attachModelCatalog(t, ctx, worker.Identity.ID, worker.Token)
	api := circusv1connect.NewSessionServiceClient(client, h.base)
	sess, err := api.CreateSession(ctx, connect.NewRequest(&circusv1.CreateSessionRequest{ClientRequestId: "c", ProjectId: project.Msg.GetProject().GetProjectId(),
		Config: &circusv1.SessionConfig{Model: providertest.Model}}))
	if err != nil {
		t.Fatal(err)
	}
	id := sess.Msg.GetSession().GetSessionId()
	disconnectCatalog()
	wctx, cancel := context.WithCancel(context.Background())
	done := make(chan error, 1)
	go func() {
		done <- fakeworker.Run(wctx, fakeworker.Options{
			Credential:  credfile.File{ControlPlaneURL: h.base, Role: credfile.RoleWorker, PrincipalID: worker.Identity.ID, Token: worker.Token},
			StreamDelay: time.Millisecond, IdleRelease: time.Hour, Logger: slog.New(slog.NewTextHandler(io.Discard, nil)),
		})
	}()
	t.Cleanup(func() {
		cancel()
		if err := wait.Recv(t, done); !errors.Is(err, context.Canceled) {
			t.Errorf("fake worker: %v", err)
		}
	})
	if _, err := api.SendMessage(ctx, connect.NewRequest(&circusv1.SendMessageRequest{SessionId: id, ClientMsgId: "m1", Text: "hello"})); err != nil {
		t.Fatal(err)
	}
	wait.For(t, func() bool {
		s, err := api.GetSession(ctx, connect.NewRequest(&circusv1.GetSessionRequest{SessionId: id}))
		return err == nil && s.Msg.GetLastTurnOutcome() == circusv1.TurnOutcome_TURN_OUTCOME_COMPLETED
	})
	// The idle lease is held (an hour's idle release).
	s, err := api.GetSession(ctx, connect.NewRequest(&circusv1.GetSessionRequest{SessionId: id}))
	if err != nil {
		t.Fatal(err)
	}
	if s.Msg.GetLeaseProviderId() != pid {
		t.Fatalf("lease provider %q, want %q", s.Msg.GetLeaseProviderId(), pid)
	}
	list, err := api.ListSessions(ctx, connect.NewRequest(&circusv1.ListSessionsRequest{}))
	if err != nil {
		t.Fatal(err)
	}
	if ss := list.Msg.GetSessions(); len(ss) != 1 || ss[0].GetLeaseProviderId() != pid {
		t.Fatalf("listed lease provider %v, want %q", ss, pid)
	}
	// A send checks this live lease even while the Web API clock is ahead.
	if _, err := api.SendMessage(ctx, connect.NewRequest(&circusv1.SendMessageRequest{SessionId: id, ClientMsgId: "unoffered", Text: "hello", Model: proto.String("unoffered")})); connect.CodeOf(err) != connect.CodeFailedPrecondition {
		t.Fatalf("unoffered model on a live lease: %v", err)
	}
	// So do the writes that return the session.
	updated, err := api.UpdateSession(ctx, connect.NewRequest(&circusv1.UpdateSessionRequest{SessionId: id, Title: proto.String("renamed")}))
	if err != nil {
		t.Fatal(err)
	}
	if updated.Msg.GetLeaseProviderId() != pid {
		t.Fatalf("updated lease provider %q, want %q", updated.Msg.GetLeaseProviderId(), pid)
	}
	replay, err := api.CreateSession(ctx, connect.NewRequest(&circusv1.CreateSessionRequest{ClientRequestId: "c", ProjectId: project.Msg.GetProject().GetProjectId(),
		Config: &circusv1.SessionConfig{Model: providertest.Model}}))
	if err != nil {
		t.Fatal(err)
	}
	if got := replay.Msg.GetSession(); got.GetSessionId() != id || got.GetLeaseProviderId() != pid {
		t.Fatalf("replayed create: session %q, lease provider %q", got.GetSessionId(), got.GetLeaseProviderId())
	}
}
