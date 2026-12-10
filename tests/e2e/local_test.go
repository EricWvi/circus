//go:build e2e && linux

package e2e

import (
	"context"
	"errors"
	"io"
	"log/slog"
	"slices"
	"testing"
	"time"

	"connectrpc.com/connect"
	pb "github.com/EricWvi/circus/gen/go/circus/v1"
	"github.com/EricWvi/circus/gen/go/circus/v1/circusv1connect"
	"github.com/EricWvi/circus/internal/auth"
	"github.com/EricWvi/circus/internal/credfile"
	"github.com/EricWvi/circus/internal/store"
	"github.com/EricWvi/circus/internal/testutil/fakeworker"
	"github.com/EricWvi/circus/internal/testutil/providertest"
	testwait "github.com/EricWvi/circus/internal/testutil/wait"
	"github.com/EricWvi/circus/internal/testutil/workerclient"
	"github.com/google/uuid"
)

// TestLocalMode: the worker `circus join --role both` enrolled shares the
// daemon's machine, so a session created without a worker is local and
// pinned to it when its installed agent offers the model. A local session
// waits for its pinned worker even when another worker offers the model.
func TestLocalMode(t *testing.T) {
	h := newHarness(t)
	h.reportInstalledWorker()
	api, project := browserSessionAPI(t, h)
	ctx := testwait.Ctx(t)
	browser := h.browser()
	machines := circusv1connect.NewMachineServiceClient(browser, h.base)
	providers := circusv1connect.NewProviderServiceClient(browser, h.base)

	token, _, err := auth.CreateEnrollToken(ctx, h.st, h.user(), store.KindWorker, time.Hour, time.Now())
	must(t, err)
	e, err := auth.Enroll(ctx, h.st, auth.EnrollRequest{Token: token, Kind: store.KindWorker, Name: "far", MachineID: "another-machine", OS: "linux", Arch: "amd64"}, time.Now())
	must(t, err)
	far := credfile.File{ControlPlaneURL: h.base, Role: credfile.RoleWorker, PrincipalID: e.Identity.ID, Token: e.Token}
	providertest.Choose(ctx, t, machines, far.PrincipalID, h.providerID)

	create := func(pin string) *sessionBrowser {
		t.Helper()
		req := &pb.CreateSessionRequest{ClientRequestId: uuid.NewString(), ProjectId: project, Config: sessionConfig()}
		if pin != "" {
			req.PinnedWorkerId = &pin
		}
		res, err := api.CreateSession(ctx, connect.NewRequest(req))
		must(t, err)
		s := &sessionBrowser{t: t, ctx: ctx, api: api, id: res.Msg.GetSession().GetSessionId()}
		got, err := api.GetSession(ctx, connect.NewRequest(&pb.GetSessionRequest{SessionId: s.id}))
		must(t, err)
		if got.Msg.GetPinnedWorkerId() != res.Msg.GetSession().GetPinnedWorkerId() || got.Msg.GetConfig().GetLocal() != res.Msg.GetSession().GetConfig().GetLocal() {
			t.Fatalf("GetSession %v, created %v", got.Msg, res.Msg.GetSession())
		}
		return s
	}
	spec := providertest.Spec("Different model", "sk-other")
	spec.GetApi().SonnetModel = "other-model"
	different, err := providers.CreateProvider(ctx, connect.NewRequest(&pb.CreateProviderRequest{Provider: spec}))
	must(t, err)
	providertest.Choose(ctx, t, machines, h.worker.PrincipalID, different.Msg.GetProvider().GetProviderId())
	unpinned := create("")
	if s := unpinned.state(pb.Session_STATE_IDLE, pb.TurnOutcome_TURN_OUTCOME_UNSPECIFIED); s.GetConfig().GetLocal() || s.GetPinnedWorkerId() != "" {
		t.Fatalf("session whose model is unavailable on the device's machine = %v", s)
	}
	requestedLocal := create(h.worker.PrincipalID)
	if s := requestedLocal.state(pb.Session_STATE_IDLE, pb.TurnOutcome_TURN_OUTCOME_UNSPECIFIED); !s.GetConfig().GetLocal() || s.GetPinnedWorkerId() != h.worker.PrincipalID {
		t.Fatalf("session with an explicit pin on the device's machine = %v", s)
	}
	providertest.Choose(ctx, t, machines, h.worker.PrincipalID, h.providerID)
	local := create("")
	if s := local.state(pb.Session_STATE_IDLE, pb.TurnOutcome_TURN_OUTCOME_UNSPECIFIED); !s.GetConfig().GetLocal() || s.GetPinnedWorkerId() != h.worker.PrincipalID {
		t.Fatalf("session without a worker = %v, want local on %s", s, h.worker.PrincipalID)
	}
	remote := create(far.PrincipalID)
	if s := remote.state(pb.Session_STATE_IDLE, pb.TurnOutcome_TURN_OUTCOME_UNSPECIFIED); s.GetConfig().GetLocal() || s.GetPinnedWorkerId() != far.PrincipalID {
		t.Fatalf("session on another machine = %v", s)
	}

	run := func(cred credfile.File) {
		t.Helper()
		ctx, cancel := context.WithCancel(t.Context())
		done := make(chan error, 1)
		go func() {
			done <- fakeworker.Run(ctx, fakeworker.Options{Credential: cred, MaxSessions: 4, Logger: slog.New(slog.NewTextHandler(io.Discard, nil))})
		}()
		t.Cleanup(func() {
			cancel()
			if err := testwait.Recv(t, done); !errors.Is(err, context.Canceled) {
				t.Errorf("fake worker %s exited: %v", cred.PrincipalID, err)
			}
		})
	}

	// Only the far worker runs: the remote session completes, the local
	// one waits for its own worker.
	run(far)
	local.send("hello local", pb.InputPriority_INPUT_PRIORITY_NORMAL)
	unpinned.send("hello unpinned", pb.InputPriority_INPUT_PRIORITY_NORMAL)
	remote.send("hello remote", pb.InputPriority_INPUT_PRIORITY_NORMAL)
	unpinned.state(pb.Session_STATE_IDLE, pb.TurnOutcome_TURN_OUTCOME_COMPLETED)
	remote.state(pb.Session_STATE_IDLE, pb.TurnOutcome_TURN_OUTCOME_COMPLETED)
	if s := local.state(pb.Session_STATE_QUEUED, pb.TurnOutcome_TURN_OUTCOME_UNSPECIFIED); s.GetTurnCount() != 0 {
		t.Fatalf("local session ran elsewhere: %v", s)
	}

	run(h.worker)
	local.state(pb.Session_STATE_IDLE, pb.TurnOutcome_TURN_OUTCOME_COMPLETED)
}

// reportInstalledWorker records an installed agent before a test that
// creates sessions while the worker is offline.
func (h *harness) reportInstalledWorker() {
	h.t.Helper()
	providers := circusv1connect.NewProviderServiceClient(h.browser(), h.base)
	ctx := testwait.Ctx(h.t)
	c, err := workerclient.Dial(ctx, workerclient.Options{
		URL: h.base, Token: h.worker.Token, PrincipalID: h.worker.PrincipalID, BootID: uuid.Must(uuid.NewV7()).String(),
	})
	must(h.t, err)
	defer c.Close()
	ev, err := c.Attach(ctx, &pb.Attach{MaxSessions: 1, Agents: workerclient.ClaudeInstalled()})
	must(h.t, err)
	e, err := ev.NextEvent(ctx)
	must(h.t, err)
	if e.GetAgentsWanted() == nil {
		h.t.Fatalf("worker Attach = %v, want AgentsWanted", e)
	}
	reportScriptedModels(h.t, ctx, c, ev, h.providerID, providertest.Model)
	// Poll through the server so a second SQLite handle does not compete
	// with the background writer for the database lock.
	testwait.For(h.t, func() bool {
		res, err := providers.GetProvider(ctx, connect.NewRequest(&pb.GetProviderRequest{ProviderId: h.providerID}))
		must(h.t, err)
		return slices.ContainsFunc(workerModelList(res.Msg.GetProvider(), h.worker.PrincipalID), func(model *pb.OfferedModel) bool {
			return model.GetModelId() == providertest.Model
		})
	})
}
