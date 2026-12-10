//go:build e2e && linux

package e2e

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"slices"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"connectrpc.com/connect"
	pb "github.com/EricWvi/circus/gen/go/circus/v1"
	"github.com/EricWvi/circus/gen/go/circus/v1/circusv1connect"
	"github.com/EricWvi/circus/internal/auth"
	"github.com/EricWvi/circus/internal/clock"
	"github.com/EricWvi/circus/internal/credfile"
	"github.com/EricWvi/circus/internal/store"
	"github.com/EricWvi/circus/internal/testutil/fakeworker"
	"github.com/EricWvi/circus/internal/testutil/providertest"
	testwait "github.com/EricWvi/circus/internal/testutil/wait"
	"github.com/EricWvi/circus/internal/testutil/workerclient"
	"github.com/google/uuid"
	"google.golang.org/protobuf/proto"
)

// providerWorld is a harness with three workers on machines of their own,
// none of which has chosen a provider yet, a device without a worker (so
// its sessions are not local) and the browser's clients.
type providerWorld struct {
	h        *harness
	projects circusv1connect.ProjectServiceClient
	sessions circusv1connect.SessionServiceClient
	provs    circusv1connect.ProviderServiceClient
	machines circusv1connect.MachineServiceClient
	workers  map[string]credfile.File // by name
	project  string

	mu sync.Mutex
	// envs records each GetLaunchEnv reply a fake worker got, by session;
	// offers and acquired record the worker of every Offer and every
	// acquisition, by session.
	envs     map[string][]launch
	offers   map[string][]string
	acquired map[string][]string
}

type launch struct {
	worker string
	reply  *pb.SessionReply
}

// String names the variables but never shows a value: a test's failure
// must not print a credential.
func (l launch) String() string {
	var names []string
	for _, v := range l.reply.GetLaunchEnv().GetEnv() {
		names = append(names, v.GetName())
	}
	return l.worker + ":" + l.reply.GetLaunchEnv().GetProviderId() + "[" + strings.Join(names, " ") + "]" + l.reply.GetRejected().GetCode().String()
}

// once checks that session id was offered only to workers in offered,
// acquired exactly once and started exactly once, by worker (any worker
// when ""), with exactly env from provider; it returns that worker.
func (w *providerWorld) once(t *testing.T, what, id, worker, provider, env string, offered ...string) string {
	t.Helper()
	w.mu.Lock()
	defer w.mu.Unlock()
	ls, acq, offers := w.envs[id], w.acquired[id], w.offers[id]
	if len(acq) != 1 || len(ls) != 1 || (worker != "" && acq[0] != worker) || ls[0].worker != acq[0] ||
		strings.Join(envOf(ls[0].reply), " ") != env || ls[0].reply.GetLaunchEnv().GetProviderId() != provider {
		t.Fatalf("%s: acquisitions %v, launches %v", what, acq, ls)
	}
	for _, o := range offers {
		if len(offered) > 0 && !slices.Contains(offered, o) {
			t.Fatalf("%s: offered to %v, want only %v", what, offers, offered)
		}
	}
	return acq[0]
}

func newProviderWorld(t *testing.T) *providerWorld {
	t.Helper()
	h := newHarness(t)
	w := &providerWorld{h: h, workers: map[string]credfile.File{}, envs: map[string][]launch{}, offers: map[string][]string{}, acquired: map[string][]string{}}
	browser := h.browser()
	ctx := testwait.Ctx(t)
	w.projects = circusv1connect.NewProjectServiceClient(browser, h.base)
	w.sessions = circusv1connect.NewSessionServiceClient(browser, h.base)
	w.provs = circusv1connect.NewProviderServiceClient(browser, h.base)
	w.machines = circusv1connect.NewMachineServiceClient(browser, h.base)
	for _, name := range []string{"alpha", "beta", "gamma"} {
		token, _, err := auth.CreateEnrollToken(ctx, h.st, h.user(), store.KindWorker, time.Hour, time.Now())
		must(t, err)
		e, err := auth.Enroll(ctx, h.st, auth.EnrollRequest{Token: token, Kind: store.KindWorker, Name: name, MachineID: "machine-" + name, OS: "linux", Arch: "amd64"}, time.Now())
		must(t, err)
		w.workers[name] = credfile.File{ControlPlaneURL: h.base, Role: credfile.RoleWorker, PrincipalID: e.Identity.ID, Token: e.Token}
	}
	token, _, err := auth.CreateEnrollToken(ctx, h.st, h.user(), store.KindDevice, time.Hour, time.Now())
	must(t, err)
	solo, err := auth.Enroll(ctx, h.st, auth.EnrollRequest{Token: token, Kind: store.KindDevice, Name: "solo", MachineID: "machine-solo", OS: "linux", Arch: "amd64"}, time.Now())
	must(t, err)
	// Its daemon keeps the sessions' ledger snapshots, whose preparation
	// a session's first turn waits for.
	ledgerOnlyDaemon(t, h, solo.Identity.ID, solo.Token)
	p, err := w.projects.CreateProject(ctx, connect.NewRequest(&pb.CreateProjectRequest{Name: "Providers", Locations: []*pb.Project_Location{{Device: "solo", Path: h.dir}}}))
	must(t, err)
	w.project = p.Msg.GetProject().GetProjectId()
	setLedgerEnabled(t, ctx, w.projects, w.project, true)
	return w
}

// run starts a fake worker as name until the test ends.
func (w *providerWorld) run(t *testing.T, name string, idle time.Duration) {
	t.Helper()
	w.runWith(t, name, idle, nil)
}

// runWith is run with clk as the fake worker's clock (the real one when
// nil).
func (w *providerWorld) runWith(t *testing.T, name string, idle time.Duration, clk clock.Clock) {
	t.Helper()
	ctx, cancel := context.WithCancel(t.Context())
	done := make(chan error, 1)
	go func() {
		done <- fakeworker.Run(ctx, fakeworker.Options{
			Name: name, Credential: w.workers[name], MaxSessions: 4, IdleRelease: idle, StreamDelay: 20 * time.Millisecond, Clock: clk,
			Logger: slog.New(slog.NewTextHandler(io.Discard, nil)),
			LaunchEnv: func(id string, r *pb.SessionReply) {
				w.mu.Lock()
				defer w.mu.Unlock()
				w.envs[id] = append(w.envs[id], launch{worker: name, reply: r})
			},
			Offer: func(id string) {
				w.mu.Lock()
				defer w.mu.Unlock()
				w.offers[id] = append(w.offers[id], name)
			},
			Acquired: func(id string, _ uint64) {
				w.mu.Lock()
				defer w.mu.Unlock()
				w.acquired[id] = append(w.acquired[id], name)
			},
		})
	}()
	t.Cleanup(func() {
		cancel()
		if err := testwait.Recv(t, done); !errors.Is(err, context.Canceled) {
			t.Errorf("fake worker %s exited: %v", name, err)
		}
	})
}

func (w *providerWorld) launches(id string) []launch {
	w.mu.Lock()
	defer w.mu.Unlock()
	return append([]launch(nil), w.envs[id]...)
}

// provider creates p, chooses it for the Claude Code of workers (by
// name) and returns it as GetProvider then has it.
func (w *providerWorld) provider(t *testing.T, p *pb.Provider, workers ...string) *pb.Provider {
	t.Helper()
	res, err := w.provs.CreateProvider(testwait.Ctx(t), connect.NewRequest(&pb.CreateProviderRequest{Provider: p}))
	must(t, err)
	id := res.Msg.GetProvider().GetProviderId()
	for _, name := range workers {
		w.choose(t, name, id)
	}
	got, err := w.provs.GetProvider(testwait.Ctx(t), connect.NewRequest(&pb.GetProviderRequest{ProviderId: id}))
	must(t, err)
	return got.Msg.GetProvider()
}

// choose chooses provider id for the Claude Code of worker name.
func (w *providerWorld) choose(t *testing.T, name, id string) {
	t.Helper()
	providertest.Choose(testwait.Ctx(t), t, w.machines, w.worker(name), id)
}

// update replaces p's fields, keeping its stored secrets (write-only, an
// update without them keeps them).
func (w *providerWorld) update(t *testing.T, p *pb.Provider) *pb.Provider {
	t.Helper()
	p = proto.Clone(p).(*pb.Provider)
	p.GetApi().Key = ""
	for _, v := range p.Env {
		v.Value = nil
	}
	res, err := w.provs.UpdateProvider(testwait.Ctx(t), connect.NewRequest(&pb.UpdateProviderRequest{Provider: p}))
	must(t, err)
	return res.Msg.GetProvider()
}

// session creates a session with model, pinned to worker pin unless pin
// is "".
func (w *providerWorld) session(t *testing.T, model, pin string) *sessionBrowser {
	t.Helper()
	ctx, cancel := context.WithTimeout(t.Context(), 60*time.Second)
	t.Cleanup(cancel)
	req := &pb.CreateSessionRequest{ClientRequestId: uuid.NewString(), ProjectId: w.project, Config: &pb.SessionConfig{Model: model}}
	if pin != "" {
		req.PinnedWorkerId = proto.String(w.worker(pin))
	}
	res, err := w.sessions.CreateSession(ctx, connect.NewRequest(req))
	must(t, err)
	if got := res.Msg.GetSession().GetConfig().GetModel(); got != model {
		t.Fatalf("created session's model %q, want %q", got, model)
	}
	return &sessionBrowser{t: t, ctx: ctx, api: w.sessions, id: res.Msg.GetSession().GetSessionId()}
}

func sendModel(t *testing.T, s *sessionBrowser, text, model string, effort *string) error {
	t.Helper()
	_, err := s.api.SendMessage(s.ctx, connect.NewRequest(&pb.SendMessageRequest{SessionId: s.id, ClientMsgId: uuid.NewString(), Text: text, Model: &model, Effort: effort}))
	return err
}

// queuedWith waits until s is queued with reason.
func (w *providerWorld) queuedWith(t *testing.T, s *sessionBrowser, reason pb.QueueReason) *pb.Session {
	t.Helper()
	var got *pb.Session
	// A session can read QUEUED before the scheduler has evaluated it; the
	// reason is recorded by that evaluation, so wait for both.
	testwait.For(t, func() bool {
		res, err := w.sessions.GetSession(s.ctx, connect.NewRequest(&pb.GetSessionRequest{SessionId: s.id}))
		must(t, err)
		got = res.Msg
		return got.GetState() == pb.Session_STATE_QUEUED && got.GetQueueReason() == reason
	})
	return got
}

func (w *providerWorld) worker(name string) string { return w.workers[name].PrincipalID }

func apiProvider(name string, scheme pb.Provider_ApiEndpoint_Scheme, key string) *pb.Provider {
	return &pb.Provider{Name: name, Kind: pb.Provider_KIND_CLAUDE_CODE, Credential: &pb.Provider_Api{Api: &pb.Provider_ApiEndpoint{Scheme: scheme, Key: key}}}
}

func envOf(r *pb.SessionReply) []string {
	var out []string
	for _, v := range r.GetLaunchEnv().GetEnv() {
		out = append(out, v.GetName()+"="+v.GetValue())
	}
	return out
}

// queueReason returns the queue_reason of a KIND_QUEUE event.
func queueReason(t *testing.T, e *pb.SessionEvent) string {
	t.Helper()
	var p struct {
		QueueReason string `json:"queue_reason"`
	}
	must(t, json.Unmarshal([]byte(e.GetPayloadJson()), &p))
	return p.QueueReason
}

// TestProviderScheduling drives providers end to end with fake workers: the
// worker's provider and the session's model decide where a session runs,
// max_sessions queues the next session with PROVIDER_FULL until a lease
// ends, and GetLaunchEnv returns exactly the provider's variables.
func TestProviderScheduling(t *testing.T) {
	w := newProviderWorld(t)
	// Alpha uses the CLI defaults.
	xKey := w.provider(t, apiProvider("x-api-key", pb.Provider_ApiEndpoint_SCHEME_X_API_KEY, "sk-fake-x-key"), "alpha")
	if len(xKey.GetWorkerModels()) != 0 || !slices.Equal(xKey.GetWorkerIds(), []string{w.worker("alpha")}) {
		t.Fatalf("x-api-key provider %v", xKey)
	}
	// beta's maps every alias (two to the same id) and allows one lease.
	bearer := apiProvider("bearer", pb.Provider_ApiEndpoint_SCHEME_BEARER, "fake-bearer-token")
	bearer.GetApi().BaseUrl = "https://gateway.example/anthropic"
	bearer.GetApi().FableModel, bearer.GetApi().OpusModel, bearer.GetApi().SonnetModel, bearer.GetApi().HaikuModel = "fable-fake", "opus-fake", "sonnet-fake", "opus-fake"
	bearer.Env = []*pb.Provider_EnvVar{{Name: "FAKE_REGION", Value: proto.String("fake-east")}, {Name: "FAKE_EMPTY", Value: proto.String("")}}
	bearer.MaxSessions = 1
	full := w.provider(t, bearer, "beta")
	w.run(t, "alpha", 500*time.Millisecond)
	w.run(t, "beta", 500*time.Millisecond)
	w.waitModels(t, xKey, "alpha", fakeworker.FableModel, fakeworker.OpusModel, fakeworker.SonnetModel, fakeworker.HaikuModel)
	w.waitModels(t, full, "beta", "fable-fake", "opus-fake", "sonnet-fake")

	// Only alpha's provider offers the default Sonnet model: alpha runs it, with exactly
	// the endpoint key.
	s := w.session(t, fakeworker.SonnetModel, "")
	s.send("hello x", pb.InputPriority_INPUT_PRIORITY_NORMAL)
	s.state(pb.Session_STATE_IDLE, pb.TurnOutcome_TURN_OUTCOME_COMPLETED)
	// beta is attached with room, but only alpha is offered the session.
	w.once(t, "x-api-key", s.id, "alpha", xKey.GetProviderId(), "ANTHROPIC_API_KEY=sk-fake-x-key", "alpha")

	// max_sessions 1: the second session waits with PROVIDER_FULL while
	// the first holds its lease, then runs once it is released.
	first, second := w.session(t, "opus-fake", ""), w.session(t, "opus-fake", "")
	firstWatch, secondWatch := first.watch(0), second.watch(0)
	firstWatch.expect(pb.SessionEvent_KIND_UNSPECIFIED)
	secondWatch.expect(pb.SessionEvent_KIND_UNSPECIFIED)
	first.send("/fake slow 2", pb.InputPriority_INPUT_PRIORITY_NORMAL)
	firstWatch.expect(pb.SessionEvent_KIND_INPUT_ACCEPTED)
	firstWatch.expect(pb.SessionEvent_KIND_TURN_STARTED)
	held, err := w.h.st.GetLease(first.ctx, first.id)
	must(t, err)
	if held.WorkerID != w.worker("beta") || held.ProviderID != full.GetProviderId() {
		t.Fatalf("first's lease %+v", held)
	}
	second.send("after the first", pb.InputPriority_INPUT_PRIORITY_NORMAL)
	secondWatch.expect(pb.SessionEvent_KIND_INPUT_ACCEPTED)
	queued := secondWatch.until(func(e *pb.SessionEvent) bool { return e.GetKind() == pb.SessionEvent_KIND_QUEUE })
	if !queued.GetEphemeral() || queued.GetSeq() != 0 || queueReason(t, queued) != "provider_full" {
		t.Fatalf("queue event %v", queued)
	}
	if got := second.state(pb.Session_STATE_QUEUED, pb.TurnOutcome_TURN_OUTCOME_UNSPECIFIED); got.GetQueueReason() != pb.QueueReason_QUEUE_REASON_PROVIDER_FULL {
		t.Fatalf("queued session %v", got)
	}
	cleared := secondWatch.until(func(e *pb.SessionEvent) bool { return e.GetKind() == pb.SessionEvent_KIND_QUEUE })
	if queueReason(t, cleared) != "unspecified" {
		t.Fatalf("queue event %v", cleared)
	}
	second.state(pb.Session_STATE_IDLE, pb.TurnOutcome_TURN_OUTCOME_COMPLETED)
	first.state(pb.Session_STATE_IDLE, pb.TurnOutcome_TURN_OUTCOME_COMPLETED)
	const bearerEnv = "ANTHROPIC_BASE_URL=https://gateway.example/anthropic ANTHROPIC_AUTH_TOKEN=fake-bearer-token " +
		"ANTHROPIC_DEFAULT_FABLE_MODEL=fable-fake ANTHROPIC_DEFAULT_OPUS_MODEL=opus-fake ANTHROPIC_DEFAULT_SONNET_MODEL=sonnet-fake " +
		"ANTHROPIC_DEFAULT_HAIKU_MODEL=opus-fake FAKE_REGION=fake-east FAKE_EMPTY="
	for _, id := range []string{first.id, second.id} {
		w.once(t, "bearer", id, "beta", full.GetProviderId(), bearerEnv, "beta")
	}

	// A provider in use cannot be deleted.
	_, err = w.provs.DeleteProvider(s.ctx, connect.NewRequest(&pb.DeleteProviderRequest{ProviderId: xKey.GetProviderId()}))
	if connect.CodeOf(err) != connect.CodeFailedPrecondition {
		t.Fatalf("delete a provider in use: %v", err)
	}
}

// TestProviderChoiceAndModel: a worker without a provider runs nothing
// (NO_PROVIDER) until one is chosen for it; a session whose model the
// worker's provider does not offer waits (MODEL_UNAVAILABLE) until
// another message selects an offered model. A held lease keeps its provider.
func TestProviderChoiceAndModel(t *testing.T) {
	w := newProviderWorld(t)
	onAlpha := w.provider(t, apiProvider("on alpha", pb.Provider_ApiEndpoint_SCHEME_X_API_KEY, "sk-fake-alpha"), "alpha")
	betaSpec := apiProvider("on beta", pb.Provider_ApiEndpoint_SCHEME_X_API_KEY, "sk-fake-beta")
	betaSpec.GetApi().SonnetModel = "beta-sonnet"
	onBeta := w.provider(t, betaSpec, "beta")
	w.run(t, "alpha", time.Hour)
	w.run(t, "beta", time.Hour)
	w.run(t, "gamma", time.Hour)
	w.waitModels(t, onAlpha, "alpha", fakeworker.FableModel, fakeworker.OpusModel, fakeworker.SonnetModel, fakeworker.HaikuModel)
	w.waitModels(t, onBeta, "beta", fakeworker.FableModel, fakeworker.OpusModel, "beta-sonnet", fakeworker.HaikuModel)

	// gamma runs no session until it has a provider; then with that
	// provider's environment.
	pinned := w.session(t, fakeworker.SonnetModel, "gamma")
	pinned.send("hello gamma", pb.InputPriority_INPUT_PRIORITY_NORMAL)
	w.queuedWith(t, pinned, pb.QueueReason_QUEUE_REASON_NO_PROVIDER)
	w.choose(t, "gamma", onAlpha.GetProviderId())
	pinned.state(pb.Session_STATE_IDLE, pb.TurnOutcome_TURN_OUTCOME_COMPLETED)
	w.once(t, "gamma's provider", pinned.id, "gamma", onAlpha.GetProviderId(), "ANTHROPIC_API_KEY=sk-fake-alpha", "gamma")

	// gamma's provider does not offer beta-sonnet; with the default Opus model it runs.
	unoffered := w.session(t, "beta-sonnet", "gamma")
	unoffered.send("which model", pb.InputPriority_INPUT_PRIORITY_NORMAL)
	w.queuedWith(t, unoffered, pb.QueueReason_QUEUE_REASON_MODEL_UNAVAILABLE)
	must(t, sendModel(t, unoffered, "try opus", fakeworker.OpusModel, nil))
	if got := unoffered.state(pb.Session_STATE_IDLE, pb.TurnOutcome_TURN_OUTCOME_COMPLETED); got.GetConfig().GetModel() != fakeworker.OpusModel {
		t.Fatalf("after the model change %v", got)
	}
	w.once(t, "after the model change", unoffered.id, "gamma", onAlpha.GetProviderId(), "ANTHROPIC_API_KEY=sk-fake-alpha", "gamma")

	// Unpinned Sonnet: only alpha and gamma offer it.
	s := w.session(t, fakeworker.SonnetModel, "")
	s.send("hello", pb.InputPriority_INPUT_PRIORITY_NORMAL)
	s.state(pb.Session_STATE_IDLE, pb.TurnOutcome_TURN_OUTCOME_COMPLETED)
	before := w.once(t, "before the change", s.id, "", onAlpha.GetProviderId(), "ANTHROPIC_API_KEY=sk-fake-alpha", "alpha", "gamma")
	held, err := w.h.st.GetLease(s.ctx, s.id)
	must(t, err)
	if held.WorkerID != w.worker(before) || held.ProviderID != onAlpha.GetProviderId() {
		t.Fatalf("lease %+v", held)
	}
	if err := sendModel(t, s, "try beta", "beta-sonnet", nil); connect.CodeOf(err) != connect.CodeFailedPrecondition {
		t.Fatalf("unoffered model: %v", err)
	}
	if after, err := w.h.st.GetLease(s.ctx, s.id); err != nil || after.Epoch != held.Epoch || after.ProviderID != held.ProviderID || after.WorkerID != held.WorkerID {
		t.Fatalf("lease after refusal %+v, %v", after, err)
	}
}

func TestRunningMessageChangesModel(t *testing.T) {
	w := newProviderWorld(t)
	w.provider(t, apiProvider("local", pb.Provider_ApiEndpoint_SCHEME_X_API_KEY, "fake"), "alpha")
	hold := holdClock{entered: make(chan struct{}, 1), release: make(chan time.Time)}
	w.runWith(t, "alpha", time.Hour, hold)
	t.Cleanup(hold.open)
	s := w.session(t, fakeworker.SonnetModel, "alpha")
	watch := s.watch(0)
	watch.expect(pb.SessionEvent_KIND_UNSPECIFIED)
	s.send("/fake slow 44", pb.InputPriority_INPUT_PRIORITY_NORMAL)
	watch.expect(pb.SessionEvent_KIND_INPUT_ACCEPTED)
	watch.expect(pb.SessionEvent_KIND_TURN_STARTED)
	testwait.Recv(t, hold.entered)
	held, err := w.h.st.GetLease(s.ctx, s.id)
	must(t, err)
	must(t, sendModel(t, s, "use opus", fakeworker.OpusModel, proto.String("high")))
	// Observe the take without competing with the scheduler and worker for
	// SQLite's writer lock while the first turn is held.
	db, err := sql.Open("sqlite", "file:"+w.h.db+"?mode=ro&_pragma=busy_timeout(5000)")
	must(t, err)
	defer db.Close()
	testwait.For(t, func() bool {
		var taken bool
		must(t, db.QueryRowContext(s.ctx, `SELECT EXISTS (SELECT 1 FROM session_inputs
			WHERE session_id = ? AND text = ? AND taken_epoch = ? AND state = 'taken')`,
			s.id, "use opus", held.Epoch).Scan(&taken))
		return taken
	})
	hold.open()
	durableUntil(t, watch, func(e *pb.SessionEvent) bool {
		return e.GetKind() == pb.SessionEvent_KIND_CONTEXT && eventString(t, e, "selected_model") == fakeworker.OpusModel
	})
	got := s.state(pb.Session_STATE_IDLE, pb.TurnOutcome_TURN_OUTCOME_COMPLETED)
	after, err := w.h.st.GetLease(s.ctx, s.id)
	must(t, err)
	if got.GetTurnCount() != 1 || after.Epoch != held.Epoch || after.WorkerID != held.WorkerID || after.ProviderID != held.ProviderID {
		t.Fatalf("turns %d, lease before %+v after %+v", got.GetTurnCount(), held, after)
	}
}

// TestProviderChangesAndLeases: a scripted holder (worker gamma, no fake
// worker) keeps its lease and its lease's provider when the worker chooses
// another provider, and when its provider stops offering the session's
// model; that one's next GetLaunchEnv passes the fence and is
// PROVIDER_UNAVAILABLE, and, released with REASON_PROVIDER, the session
// queues with MODEL_UNAVAILABLE until its model is offered again.
func TestProviderChangesAndLeases(t *testing.T) {
	w := newProviderWorld(t)
	spec := apiProvider("on gamma", pb.Provider_ApiEndpoint_SCHEME_BEARER, "fake-gamma-token")
	spec.GetApi().SonnetModel = "gamma-sonnet"
	onGamma := w.provider(t, spec, "gamma")
	other := w.provider(t, apiProvider("other", pb.Provider_ApiEndpoint_SCHEME_X_API_KEY, "sk-fake-other"))

	gamma := w.workers["gamma"]
	ctx := testwait.Ctx(t)
	c, err := workerclient.Dial(ctx, workerclient.Options{URL: w.h.base, Token: gamma.Token, PrincipalID: gamma.PrincipalID, BootID: uuid.Must(uuid.NewV7()).String()})
	must(t, err)
	t.Cleanup(func() { _ = c.Close() })
	hints, err := c.Attach(ctx, &pb.Attach{MaxSessions: 1, Agents: workerclient.ClaudeInstalled()})
	must(t, err)
	reportScriptedModels(t, ctx, c, hints, onGamma.GetProviderId(), "gamma-sonnet")
	scripted := w.session(t, "gamma-sonnet", "gamma")
	scripted.send("hello gamma", pb.InputPriority_INPUT_PRIORITY_NORMAL)
	for {
		e, err := hints.Next(ctx)
		must(t, err)
		if e.GetOffer().GetSessionId() == scripted.id {
			break
		}
	}
	op := func(req *pb.SessionRequest) *pb.SessionReply {
		t.Helper()
		r, err := c.Session(ctx, req)
		must(t, err)
		return r
	}
	lease := op(workerclient.Acquire(scripted.id, true)).GetLease()
	if lease.GetEpoch() == 0 || lease.GetConfig().GetModel() != "gamma-sonnet" {
		t.Fatalf("lease %v", lease)
	}
	const gammaEnv = "ANTHROPIC_AUTH_TOKEN=fake-gamma-token ANTHROPIC_DEFAULT_SONNET_MODEL=gamma-sonnet"
	if env := envOf(op(workerclient.LaunchEnv(scripted.id, lease.GetEpoch()))); strings.Join(env, " ") != gammaEnv {
		t.Fatalf("gamma env %v", env)
	}
	// Another provider for the worker leaves the held lease alone: its next
	// CLI still starts with the lease's provider.
	w.choose(t, "gamma", other.GetProviderId())
	if r := op(workerclient.LaunchEnv(scripted.id, lease.GetEpoch())); strings.Join(envOf(r), " ") != gammaEnv ||
		r.GetLaunchEnv().GetProviderId() != onGamma.GetProviderId() {
		t.Fatalf("GetLaunchEnv after another provider was chosen = %v", r)
	}
	// Neither provider can be deleted: a lease holds the first, which no
	// worker uses now, and a worker uses the other.
	got, err := w.provs.GetProvider(ctx, connect.NewRequest(&pb.GetProviderRequest{ProviderId: onGamma.GetProviderId()}))
	must(t, err)
	if len(got.Msg.GetProvider().GetWorkerIds()) != 0 || got.Msg.GetProvider().GetLeasedSessions() != 1 {
		t.Fatalf("the lease's provider %v", got.Msg.GetProvider())
	}
	for _, p := range []*pb.Provider{onGamma, other} {
		_, err := w.provs.DeleteProvider(ctx, connect.NewRequest(&pb.DeleteProviderRequest{ProviderId: p.GetProviderId()}))
		if connect.CodeOf(err) != connect.CodeFailedPrecondition {
			t.Fatalf("delete provider %s: %v", p.GetName(), err)
		}
	}
	w.choose(t, "gamma", onGamma.GetProviderId())

	// The provider stops offering the session's model: nothing is
	// revoked, but the next CLI start is refused.
	changed := proto.Clone(onGamma).(*pb.Provider)
	changed.GetApi().SonnetModel = "gamma-sonnet-2"
	changed = w.update(t, changed)
	if len(changed.GetWorkerModels()) != 0 {
		t.Fatalf("models after the update %v", changed.GetWorkerModels())
	}
	r := op(workerclient.LaunchEnv(scripted.id, lease.GetEpoch()))
	if r.GetRejected().GetCode() != pb.SessionReply_Rejected_CODE_PROVIDER_UNAVAILABLE {
		t.Fatalf("GetLaunchEnv after the model went away = %v", r)
	}
	if l, err := w.h.st.GetLease(ctx, scripted.id); err != nil || l.WorkerID != gamma.PrincipalID || l.Epoch != int64(lease.GetEpoch()) {
		t.Fatalf("the update touched the lease: %+v, %v", l, err)
	}
	if op(workerclient.Release(scripted.id, lease.GetEpoch(), pb.ReleaseLease_REASON_PROVIDER)).GetOk() == nil {
		t.Fatal("release refused")
	}
	w.queuedWith(t, scripted, pb.QueueReason_QUEUE_REASON_MODEL_UNAVAILABLE)
	// No LeaseRevoked reached the holder for that lease.
	for {
		hctx, cancel := context.WithTimeout(ctx, 100*time.Millisecond)
		e, err := hints.Next(hctx)
		cancel()
		if err != nil {
			break
		}
		if e.GetLeaseRevoked().GetSessionId() == scripted.id {
			t.Fatalf("lease revoked: %v", e)
		}
	}

	// With a model the provider offers, the session is offered again and
	// its next CLI starts with the provider's new environment.
	read, err := c.Open(ctx, &pb.WorkerUplink{Payload: &pb.WorkerUplink_GetLaunchEnv{
		GetLaunchEnv: &pb.GetLaunchEnv{ProviderId: changed.GetProviderId()},
	}})
	must(t, err)
	reply, err := (workerclient.Reply{Stream: read}).Wait(ctx)
	must(t, err)
	if reply.GetLaunchEnv().GetProviderUpdatedAtUnixMs() != changed.GetUpdatedAtUnixMs() {
		t.Fatalf("updated launch environment has version %d", reply.GetLaunchEnv().GetProviderUpdatedAtUnixMs())
	}
	must(t, c.SendRaw(ctx, workerclient.ModelsReport(&pb.ModelsReport{
		ProviderId: changed.GetProviderId(), ProviderUpdatedAtUnixMs: reply.GetLaunchEnv().GetProviderUpdatedAtUnixMs(),
		AgentVersion: "cli", Models: []*pb.OfferedModel{{ModelId: "gamma-sonnet-2"}},
	})))
	must(t, sendModel(t, scripted, "use the available model", "gamma-sonnet-2", nil))
	for {
		e, err := hints.Next(ctx)
		must(t, err)
		if e.GetOffer().GetSessionId() == scripted.id {
			break
		}
	}
	again := op(workerclient.Acquire(scripted.id, true)).GetLease()
	if again.GetEpoch() <= lease.GetEpoch() || again.GetConfig().GetModel() != "gamma-sonnet-2" {
		t.Fatalf("lease after the model change %v", again)
	}
	if env := envOf(op(workerclient.LaunchEnv(scripted.id, again.GetEpoch()))); strings.Join(env, " ") != "ANTHROPIC_AUTH_TOKEN=fake-gamma-token ANTHROPIC_DEFAULT_SONNET_MODEL=gamma-sonnet-2" {
		t.Fatalf("gamma env after the model change %v", env)
	}
}

// TestProviderFullReleasesIdleLease: with max_sessions 1, a session queued
// behind an idle session of the same provider starts promptly: the
// control plane asks the fake worker for the idle lease (ReleaseIdle)
// instead of waiting for its idle timer (an hour here). A holder whose
// session runs a turn keeps it: the waiting session starts once that turn
// has ended, which completes rather than being interrupted.
func TestProviderFullReleasesIdleLease(t *testing.T) {
	w := newProviderWorld(t)
	capped := apiProvider("capped", pb.Provider_ApiEndpoint_SCHEME_X_API_KEY, "sk-fake-capped")
	capped.MaxSessions = 1
	w.provider(t, capped, "alpha")
	w.run(t, "alpha", time.Hour)

	a := w.session(t, fakeworker.SonnetModel, "")
	a.send("hello a", pb.InputPriority_INPUT_PRIORITY_NORMAL)
	a.state(pb.Session_STATE_IDLE, pb.TurnOutcome_TURN_OUTCOME_COMPLETED)
	held, err := w.h.st.GetLease(a.ctx, a.id)
	must(t, err)
	if !held.Live(time.Now().UnixMilli()) {
		t.Fatalf("a's lease after its turn: %+v", held)
	}

	// b waits for the cap only until a's idle lease is given back.
	b := w.session(t, fakeworker.SonnetModel, "")
	begun := time.Now()
	b.send("hello b", pb.InputPriority_INPUT_PRIORITY_NORMAL)
	b.state(pb.Session_STATE_IDLE, pb.TurnOutcome_TURN_OUTCOME_COMPLETED)
	if took := time.Since(begun); took > 10*time.Second {
		t.Fatalf("b started after %v", took)
	}
	if l, err := w.h.st.GetLease(a.ctx, a.id); err != nil || l.WorkerID != "" || l.Epoch != held.Epoch {
		t.Fatalf("a's lease after b started: %+v, %v", l, err)
	}
	if got := a.state(pb.Session_STATE_IDLE, pb.TurnOutcome_TURN_OUTCOME_COMPLETED); got.GetTurnCount() != 1 {
		t.Fatalf("a after its release: %v", got)
	}

	// a runs a slow turn (b's idle lease is asked back for it); b's next
	// input waits while that turn runs.
	aWatch := a.watch(0)
	a.send("/fake slow 2", pb.InputPriority_INPUT_PRIORITY_NORMAL)
	started := 0
	aWatch.until(func(e *pb.SessionEvent) bool {
		if e.GetKind() == pb.SessionEvent_KIND_TURN_STARTED && !e.GetEphemeral() {
			started++
		}
		return started == 2
	})
	running, err := w.h.st.GetLease(a.ctx, a.id)
	must(t, err)
	b.send("after a", pb.InputPriority_INPUT_PRIORITY_NORMAL)
	// b can read QUEUED before the scheduler has evaluated it; the reason
	// is recorded by that evaluation, so wait for both.
	testwait.For(t, func() bool {
		got, err := w.sessions.GetSession(b.ctx, connect.NewRequest(&pb.GetSessionRequest{SessionId: b.id}))
		must(t, err)
		if got.Msg.GetTurnCount() != 1 {
			t.Fatalf("b while a runs: %v", got.Msg)
		}
		return got.Msg.GetState() == pb.Session_STATE_QUEUED && got.Msg.GetLastTurnOutcome() == pb.TurnOutcome_TURN_OUTCOME_COMPLETED &&
			got.Msg.GetQueueReason() == pb.QueueReason_QUEUE_REASON_PROVIDER_FULL
	})
	// a's turn completes on the lease it started with; then b runs.
	if got := a.state(pb.Session_STATE_IDLE, pb.TurnOutcome_TURN_OUTCOME_COMPLETED); got.GetTurnCount() != 2 {
		t.Fatalf("a after its slow turn: %v", got)
	}
	testwait.For(t, func() bool {
		got, err := w.sessions.GetSession(b.ctx, connect.NewRequest(&pb.GetSessionRequest{SessionId: b.id}))
		must(t, err)
		return got.Msg.GetTurnCount() == 2 && got.Msg.GetState() == pb.Session_STATE_IDLE
	})
	if l, err := w.h.st.GetLease(a.ctx, a.id); err != nil || l.Epoch != running.Epoch || running.WorkerID == "" {
		t.Fatalf("a's lease: during its turn %+v, after %+v, %v", running, l, err)
	}
	for _, e := range aWatch.all {
		if e.GetKind() == pb.SessionEvent_KIND_TURN_INTERRUPTED {
			t.Fatalf("a's turn was interrupted: %v", e)
		}
	}
}

func workerModelList(p *pb.Provider, worker string) []*pb.OfferedModel {
	for _, row := range p.GetWorkerModels() {
		if row.GetWorkerId() == worker {
			return row.GetModels()
		}
	}
	return nil
}

func (w *providerWorld) waitModels(t *testing.T, p *pb.Provider, worker string, ids ...string) {
	t.Helper()
	testwait.For(t, func() bool {
		res, err := w.provs.GetProvider(testwait.Ctx(t), connect.NewRequest(&pb.GetProviderRequest{ProviderId: p.GetProviderId()}))
		must(t, err)
		var got []string
		for _, m := range workerModelList(res.Msg.GetProvider(), w.worker(worker)) {
			got = append(got, m.GetModelId())
		}
		return slices.Equal(got, ids)
	})
}

func reportScriptedModels(t *testing.T, ctx context.Context, c *workerclient.Client, events workerclient.Events, provider, model string) {
	t.Helper()
	for {
		e, err := events.NextEvent(ctx)
		must(t, err)
		for _, want := range e.GetProvidersWanted().GetProviders() {
			if want.GetProviderId() == provider {
				must(t, c.SendRaw(ctx, workerclient.ModelsReport(&pb.ModelsReport{
					ProviderId: provider, ProviderUpdatedAtUnixMs: want.GetProviderUpdatedAtUnixMs(), AgentVersion: "cli",
					Models: []*pb.OfferedModel{{ModelId: model}},
				})))
				return
			}
		}
	}
}

func TestFakeWorkerQuotaScheduling(t *testing.T) {
	h := newHarness(t)
	browser := h.browser()
	api := circusv1connect.NewSessionServiceClient(browser, h.base)
	projects := circusv1connect.NewProjectServiceClient(browser, h.base)
	provs := circusv1connect.NewProviderServiceClient(browser, h.base)
	ctx := testwait.Ctx(t)
	reset := time.Now().Add(time.Hour).UnixMilli()
	window := &pb.ProviderUsage_Window{
		Name: "model_sonnet", ModelScoped: true, ModelMatch: providertest.Model, DurationMinutes: 10080,
		Utilization: 1, ResetsAtUnixMs: reset, Status: pb.ProviderUsage_Window_STATUS_REJECTED,
	}
	replyWindow := &pb.ProviderUsage_Window{
		Name: "model_opus", ModelScoped: true, ModelMatch: fakeworker.OpusModel, DurationMinutes: 10080,
		Utilization: 0.55, ResetsAtUnixMs: reset, Status: pb.ProviderUsage_Window_STATUS_ALLOWED,
	}
	var reports atomic.Int32
	startFakeWorker(t, h, fakeworker.Options{
		ProviderUsage: func(string) *pb.ProviderUsage {
			if reports.Add(1) == 1 {
				return &pb.ProviderUsage{Windows: []*pb.ProviderUsage_Window{window}}
			}
			return &pb.ProviderUsage{Windows: []*pb.ProviderUsage_Window{replyWindow}}
		},
	})
	waitUsage := func(want ...*pb.ProviderUsage_Window) {
		t.Helper()
		testwait.For(t, func() bool {
			res, err := provs.GetProvider(ctx, connect.NewRequest(&pb.GetProviderRequest{ProviderId: h.providerID}))
			must(t, err)
			u := res.Msg.GetProvider().GetUsage()
			return u.GetObservedAtUnixMs() > 0 && slices.EqualFunc(u.GetWindows(), want,
				func(a, b *pb.ProviderUsage_Window) bool { return proto.Equal(a, b) })
		})
	}
	project, err := projects.CreateProject(ctx, connect.NewRequest(&pb.CreateProjectRequest{
		Name: "Quota scheduling", Locations: []*pb.Project_Location{{Device: "desk", Path: t.TempDir()}},
	}))
	must(t, err)
	projectID := project.Msg.GetProject().GetProjectId()
	reporter := openFakeSession(t, api, projectID)
	reporter.send("Report usage for this model", pb.InputPriority_INPUT_PRIORITY_NORMAL)
	reporter.state(pb.Session_STATE_IDLE, pb.TurnOutcome_TURN_OUTCOME_COMPLETED)
	waitUsage(window)

	s := openFakeSession(t, api, projectID)
	w := s.watch(0)
	logOnFailure(t, w)
	s.send("Wait for quota", pb.InputPriority_INPUT_PRIORITY_NORMAL)
	queued := w.until(func(e *pb.SessionEvent) bool {
		return e.GetKind() == pb.SessionEvent_KIND_QUEUE && queueReason(t, e) == "quota_exhausted"
	})
	if at := eventString(t, queued, "resets_at_unix_ms"); at != strconv.FormatInt(reset, 10) {
		t.Fatalf("queue event reset = %q, want %d", at, reset)
	}
	session, err := api.GetSession(ctx, connect.NewRequest(&pb.GetSessionRequest{SessionId: s.id}))
	must(t, err)
	list, err := api.ListSessions(ctx, connect.NewRequest(&pb.ListSessionsRequest{ProjectId: projectID}))
	must(t, err)
	if session.Msg.GetQueueResetsAtUnixMs() != reset || !slices.ContainsFunc(list.Msg.GetSessions(), func(got *pb.Session) bool {
		return got.GetSessionId() == s.id && got.GetQueueResetsAtUnixMs() == reset
	}) {
		t.Fatalf("GetSession and ListSessions should show reset %d, got %v and %v", reset, session.Msg, list.Msg)
	}
	must(t, sendModel(t, s, "Select an unrestricted model", fakeworker.OpusModel, nil))
	s.state(pb.Session_STATE_IDLE, pb.TurnOutcome_TURN_OUTCOME_COMPLETED)
	waitUsage(replyWindow, window)
}
