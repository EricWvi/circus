package fakeworker_test

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/http/cookiejar"
	"net/url"
	"os"
	"path/filepath"
	"reflect"
	"regexp"
	"slices"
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
	"github.com/EricWvi/circus/internal/controlplane"
	"github.com/EricWvi/circus/internal/credfile"
	"github.com/EricWvi/circus/internal/daemon"
	"github.com/EricWvi/circus/internal/daemon/bashtool"
	"github.com/EricWvi/circus/internal/daemon/jobs"
	"github.com/EricWvi/circus/internal/daemon/link"
	"github.com/EricWvi/circus/internal/store"
	"github.com/EricWvi/circus/internal/store/sqlite"
	"github.com/EricWvi/circus/internal/store/sqlite/sqlitetest"
	"github.com/EricWvi/circus/internal/testutil/fakeworker"
	"github.com/EricWvi/circus/internal/testutil/providertest"
	"github.com/google/uuid"
)

var updateWebFixture = flag.Bool("update", false, "rewrite the Web UI's recording of the fake worker's session events")

// webFixture is what the Web UI's transcript reducer is tested against
// (web/src/lib/session-events/transcript.test.ts).
const webFixture = "../../../web/src/lib/session-events/fake-worker.fixture.json"

// TestWebEventFixture records, for each scripted scenario, what WatchSession
// streams from a real control plane while the fake worker serves the
// session and a real daemon runs its tools, and compares it with the Web
// UI's fixture: a change of the event shapes fails here until the fixture
// is regenerated with -update (and the Web tests run against it).
//
// Ids are numbered; timestamps, durations and usage keep only their JSON
// type. The recording omits watch heartbeats, cache metadata and live
// Bash previews. Each scenario runs in a session of its own.
func TestWebEventFixture(t *testing.T) {
	if testing.Short() {
		t.Skip("records live sessions for about a minute")
	}
	env := startStack(t)
	got := map[string]recording{}
	for _, sc := range webScenarios {
		t.Run(sc.name, func(t *testing.T) {
			got[sc.name] = env.record(t, sc)
		})
	}
	if t.Failed() {
		return
	}
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	enc.SetIndent("", " ")
	if err := enc.Encode(got); err != nil {
		t.Fatal(err)
	}
	want := buf.Bytes()
	if *updateWebFixture {
		if err := os.WriteFile(webFixture, want, 0o644); err != nil {
			t.Fatal(err)
		}
		return
	}
	file, err := os.ReadFile(webFixture)
	if err != nil {
		t.Fatal(err)
	}
	// Compare the scenarios exercised by the worker. The Web fixture can
	// also contain recordings for tests maintained on the Web side.
	var recorded map[string]json.RawMessage
	if err := json.Unmarshal(file, &recorded); err != nil {
		t.Fatal(err)
	}
	for _, sc := range webScenarios {
		var expected recording
		if err := json.Unmarshal(recorded[sc.name], &expected); err != nil {
			t.Fatalf("read fixture scenario %s: %v", sc.name, err)
		}
		gotJSON, err := json.Marshal(got[sc.name])
		if err != nil {
			t.Fatal(err)
		}
		wantJSON, err := json.Marshal(expected)
		if err != nil {
			t.Fatal(err)
		}
		if !bytes.Equal(gotJSON, wantJSON) {
			t.Errorf("scenario %s differs from %s\nrecorded: %s\ncurrent:  %s", sc.name, webFixture, wantJSON, gotJSON)
		}
	}
}

type recording struct {
	Final  final          `json:"final"`
	Events []fixtureEvent `json:"events"`
}

type final struct {
	State                string `json:"state"`
	LastTurnOutcome      string `json:"lastTurnOutcome"`
	PendingApprovalCount uint32 `json:"pendingApprovalCount"`
}

type fixtureEvent struct {
	Seq       uint64 `json:"seq"`
	Kind      string `json:"kind"`
	Ephemeral bool   `json:"ephemeral"`
	Truncated bool   `json:"truncated"`
	Payload   any    `json:"payload"`
}

type scenario struct {
	name string
	run  func(s *liveSession)
}

const (
	kindResult   = pb.SessionEvent_KIND_RESULT
	kindAssist   = pb.SessionEvent_KIND_ASSISTANT
	kindPending  = pb.SessionEvent_KIND_APPROVAL_PENDING
	kindResolved = pb.SessionEvent_KIND_APPROVAL_RESOLVED
)

// The scenarios that interrupt a turn act right after the first streamed
// chunk of `/fake slow 20`, whose chunks are five seconds apart, or while
// `sleep 20` runs (the longest sleep Bash allows): what was recorded doesn't depend on how fast the machine
// is.
var webScenarios = []scenario{
	{"modelChange", func(s *liveSession) {
		s.send("first reply")
		s.await(count(kindResult, 1))
		s.call(func(ctx context.Context) error {
			model, effort := fakeworker.OpusModel, "high"
			_, err := s.api.SendMessage(ctx, connect.NewRequest(&pb.SendMessageRequest{SessionId: s.id, ClientMsgId: uuid.NewString(), Text: "second reply", Model: &model, Effort: &effort}))
			return err
		})
		s.await(count(kindResult, 2))
	}},
	{"context80", func(s *liveSession) { s.send("/fake context 80"); s.await(count(kindResult, 1)) }},
	{"context95", func(s *liveSession) { s.send("/fake context 95"); s.await(count(kindResult, 1)) }},
	{"compact", func(s *liveSession) { s.send("/fake compact"); s.await(count(kindResult, 1)) }},
	{"autocompact", func(s *liveSession) { s.send("/fake compact auto"); s.await(count(kindResult, 1)) }},
	{"retry", func(s *liveSession) { s.send("/fake retry"); s.await(count(kindResult, 1)) }},
	{"ratelimit", func(s *liveSession) { s.send("/fake ratelimit"); s.await(count(kindResult, 1)) }},
	{"ratelimit_warning", func(s *liveSession) { s.send("/fake ratelimit warning"); s.await(count(kindResult, 1)) }},
	{"refusal", func(s *liveSession) { s.send("/fake refusal"); s.await(count(kindResult, 1)) }},
	{"refusal_fallback", func(s *liveSession) {
		s.send("/fake refusal fallback")
		s.await(count(kindResult, 1))
		s.send("next turn")
		s.await(count(kindResult, 2))
	}},
	{"refusal_none", func(s *liveSession) { s.send("/fake refusal none"); s.await(count(kindResult, 1)) }},
	{"text", func(s *liveSession) { s.send("hello"); s.await(count(kindResult, 1)) }},
	{"think", func(s *liveSession) { s.send("/fake think"); s.await(count(kindResult, 1)) }},
	{"tool", func(s *liveSession) { s.send("/fake bash echo hi"); s.await(count(kindResult, 1)) }},
	{"parallel_tools", func(s *liveSession) { s.send("/fake parallel echo hi"); s.await(count(kindResult, 1)) }},
	{"truncated_tool_result", func(s *liveSession) {
		// Over the 256 KiB view payload cap: stored truncated, without bytes.
		s.send("/fake large 300000")
		s.await(count(kindResult, 1))
	}},
	{"deny", func(s *liveSession) {
		s.send("/fake approve echo denied")
		s.await(count(kindResult, 1))
		s.resolve(false, nil)
		s.await(count(kindResolved, 1))
	}},
	{"ask", func(s *liveSession) {
		s.send("/fake ask")
		s.await(count(kindResult, 1))
		s.answer([]*pb.QuestionAnswer{
			{Question: "Which color should the button be?", Selected: []string{"Blue"}},
			{Question: "Which features do you want?", Selected: []string{"Dark mode", "Export"}, Other: `and "keyboard" shortcuts`},
		})
		s.await(count(kindResult, 2))
	}},
	{"ask_dismiss", func(s *liveSession) {
		s.send("/fake ask")
		s.await(count(kindResult, 1))
		s.resolve(false, nil)
		s.await(count(kindResolved, 1))
	}},
	{"interrupt", func(s *liveSession) {
		s.send("/fake slow 20")
		s.await(textDelta)
		s.call(func(ctx context.Context) error {
			_, err := s.api.Interrupt(ctx, connect.NewRequest(&pb.InterruptRequest{SessionId: s.id}))
			return err
		})
		s.await(count(pb.SessionEvent_KIND_TURN_STOPPED, 1))
	}},
	{"interrupt_tool", func(s *liveSession) {
		s.send("/fake bash sleep 20")
		s.await(func(e []*pb.SessionEvent) bool { return has(e, kindAssist, `"tool_use"`) })
		s.awaitCallRunning()
		s.call(func(ctx context.Context) error {
			_, err := s.api.Interrupt(ctx, connect.NewRequest(&pb.InterruptRequest{SessionId: s.id}))
			return err
		})
		s.await(count(pb.SessionEvent_KIND_TURN_STOPPED, 1))
	}},
	{"now", func(s *liveSession) {
		s.send("/fake slow 20")
		s.await(textDelta)
		s.sendWith("right now", pb.InputPriority_INPUT_PRIORITY_NOW)
		s.await(count(kindResult, 2))
	}},
	{"crash", func(s *liveSession) {
		s.send("/fake crash")
		s.await(count(pb.SessionEvent_KIND_TURN_INTERRUPTED, 1))
		// The next scenario starts with the worker back.
		s.awaitWorker()
	}},
	{"crash_recover", func(s *liveSession) {
		s.send("/fake crash")
		s.await(count(pb.SessionEvent_KIND_TURN_INTERRUPTED, 1))
		s.awaitWorker()
		s.send("after the crash")
		s.await(count(kindResult, 1))
	}},
	{"broken", func(s *liveSession) {
		s.send("hello")
		s.await(count(kindResult, 1))
		s.send("/fake break")
		s.awaitState(pb.Session_STATE_BROKEN)
		s.send("queued while broken")
		s.call(func(ctx context.Context) error {
			_, err := s.api.RecoverSession(ctx, connect.NewRequest(&pb.RecoverSessionRequest{SessionId: s.id, AcceptTranscriptGap: true}))
			return err
		})
		s.await(count(kindResult, 3))
	}},
	{"error", func(s *liveSession) { s.send("/fake error"); s.await(count(kindResult, 1)) }},
	// Run last because moving the clock also affects leases.
	{"approve", func(s *liveSession) {
		s.send("/fake approve echo approved")
		s.await(count(kindResult, 1))
		s.call(func(ctx context.Context) error {
			_, err := s.api.UpdateSession(ctx, connect.NewRequest(&pb.UpdateSessionRequest{
				SessionId: s.id, PermissionMode: new("auto"),
			}))
			return err
		})
		s.awaitCondition("Auto mode applied", func() bool {
			return s.session().GetConfig().GetEffectivePermissionMode() == "auto"
		})
		s.await(func(events []*pb.SessionEvent) bool {
			return slices.ContainsFunc(events, fakeworker.IsAutoModeNotice)
		})
		s.env.skew.Add(int64(11 * time.Minute))
		s.resolve(true, nil)
		s.await(count(kindResult, 2))
	}},
}

func count(kind pb.SessionEvent_Kind, n int) func([]*pb.SessionEvent) bool {
	return func(events []*pb.SessionEvent) bool {
		seen := 0
		for _, e := range events {
			if e.GetKind() == kind && !e.GetEphemeral() {
				seen++
			}
		}
		return seen >= n
	}
}

func has(events []*pb.SessionEvent, kind pb.SessionEvent_Kind, text string) bool {
	for _, e := range events {
		if e.GetKind() == kind && !e.GetEphemeral() && strings.Contains(e.GetPayloadJson(), text) {
			return true
		}
	}
	return false
}

func textDelta(events []*pb.SessionEvent) bool {
	for _, e := range events {
		if e.GetEphemeral() && strings.Contains(e.GetPayloadJson(), `"text_delta"`) {
			return true
		}
	}
	return false
}

// stack is a control plane with one Web user, a daemon (device "box") and
// the fake worker, all in this process.
type stack struct {
	api        circusv1connect.SessionServiceClient
	store      store.Store
	project    string
	worker     string
	providerID string
	providers  circusv1connect.ProviderServiceClient
	// work is the project's directory on the device, where Bash runs.
	work string
	// skew moves the control plane's clock forward.
	skew atomic.Int64
}

func startStack(t *testing.T) *stack {
	t.Helper()
	env := &stack{}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Minute)
	t.Cleanup(cancel)
	dir := t.TempDir()
	dbPath := filepath.Join(dir, "circus.db")
	sqlitetest.Seed(t, dbPath)
	st, err := sqlite.Open(ctx, dbPath, sqlite.Options{})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = st.Close() })
	env.store = st
	logs := &syncBuffer{}
	srv, err := controlplane.New(ctx, st, controlplane.Config{
		Listen: "127.0.0.1:0", DevInsecure: true, LogOutput: logs,
		Now: func() time.Time { return time.Now().Add(time.Duration(env.skew.Load())) },
	})
	if err != nil {
		t.Fatal(err)
	}
	if err := srv.Start(); err != nil {
		t.Fatal(err)
	}
	base := "http://" + srv.Addr().String()

	jar, _ := cookiejar.New(nil)
	client := &http.Client{Jar: jar}
	setup, err := circusv1connect.NewAuthServiceClient(client, base).Setup(ctx, connect.NewRequest(&pb.SetupRequest{DisplayName: "Admin",
		Token: setupToken(t, logs.String()), Email: "web@example.com", Password: "password-123",
	}))
	if err != nil {
		t.Fatal(err)
	}
	userID := setup.Msg.GetUser().GetUserId()
	enroll := func(kind store.PrincipalKind, name string) credfile.File {
		token, _, err := auth.CreateEnrollToken(ctx, st, userID, kind, time.Hour, time.Now())
		if err != nil {
			t.Fatal(err)
		}
		e, err := auth.Enroll(ctx, st, auth.EnrollRequest{Token: token, Kind: kind, Name: name, MachineID: "machine-" + name, OS: "linux", Arch: "amd64"}, time.Now())
		if err != nil {
			t.Fatal(err)
		}
		role := credfile.RoleWorker
		if kind == store.KindDevice {
			role = credfile.RoleDaemon
		}
		return credfile.File{ControlPlaneURL: base, Role: role, PrincipalID: e.Identity.ID, Token: e.Token}
	}
	quiet := slog.New(slog.NewTextHandler(io.Discard, nil))

	runCtx, stop := context.WithCancel(ctx)
	var wg sync.WaitGroup
	daemon, err := link.New(link.Options{
		Credentials: enroll(store.KindDevice, "box"), Logger: quiet,
		MachineIDSource: func(context.Context) (string, error) { return "machine-box", nil },
		// Nothing of the daemon's lands in the real home directory.
		Tools: func(m *jobs.Manager) []daemon.Tool {
			return daemon.DefaultTools(m, bashtool.Options{
				Home: filepath.Join(dir, "home"), StateDir: filepath.Join(dir, "state"), TempDir: filepath.Join(dir, "tmp"),
			})
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	wg.Go(func() {
		if err := daemon.Run(runCtx); err != nil && !errors.Is(err, context.Canceled) {
			t.Errorf("daemon: %v", err)
		}
	})
	worker := enroll(store.KindWorker, "worker")
	env.worker = worker.PrincipalID
	env.providers = circusv1connect.NewProviderServiceClient(client, base)
	env.providerID = providertest.Use(ctx, t, env.providers, circusv1connect.NewMachineServiceClient(client, base), "fixture", env.worker)
	wg.Go(func() {
		err := fakeworker.Run(runCtx, fakeworker.Options{Credential: worker, MaxSessions: 32, StreamDelay: 20 * time.Millisecond, NoticeClock: fakeworker.RecordingClock{Fake: clock.New()}, Logger: quiet})
		if err != nil && !errors.Is(err, context.Canceled) {
			t.Errorf("fake worker: %v", err)
		}
	})
	t.Cleanup(func() {
		stop()
		wg.Wait()
		shutdown, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		_ = srv.Shutdown(shutdown)
		client.CloseIdleConnections()
	})

	work := filepath.Join(dir, "work")
	for _, d := range []string{work, filepath.Join(dir, "home"), filepath.Join(dir, "state"), filepath.Join(dir, "tmp")} {
		if err := os.MkdirAll(d, 0o755); err != nil {
			t.Fatal(err)
		}
	}
	project, err := circusv1connect.NewProjectServiceClient(client, base).CreateProject(ctx, connect.NewRequest(&pb.CreateProjectRequest{
		Name: "fixture", Locations: []*pb.Project_Location{{Device: "box", Path: work}},
	}))
	if err != nil {
		t.Fatal(err)
	}
	env.api = circusv1connect.NewSessionServiceClient(client, base)
	env.project = project.Msg.GetProject().GetProjectId()
	env.work = work
	env.probe(ctx, t)
	return env
}

// probe runs a turn in a session of its own and returns once it completed,
// which proves the worker attached: an Offer goes only to an attached
// connection of the worker's current boot. A recorded session queued while
// the worker is not attached would wait with QUEUE_REASON_WORKER_OFFLINE,
// and its KIND_QUEUE events would enter the recording. That holds before
// the first scenario and after a scripted crash, whose new boot releases
// the old boot's leases (interrupting its turn) in its handshake, before it
// attaches.
func (env *stack) probe(ctx context.Context, t *testing.T) {
	t.Helper()
	for {
		provider, err := env.providers.GetProvider(ctx, connect.NewRequest(&pb.GetProviderRequest{ProviderId: env.providerID}))
		if err != nil {
			t.Fatal(err)
		}
		if slices.ContainsFunc(provider.Msg.GetProvider().GetWorkerModels(), func(w *pb.WorkerModels) bool {
			return w.GetWorkerId() == env.worker && slices.ContainsFunc(w.GetModels(), func(m *pb.OfferedModel) bool {
				return m.GetModelId() == providertest.Model
			})
		}) {
			break
		}
		select {
		case <-ctx.Done():
			t.Fatal("the worker did not report the probe model")
		case <-time.After(20 * time.Millisecond):
		}
	}
	probe, err := env.api.CreateSession(ctx, connect.NewRequest(&pb.CreateSessionRequest{ProjectId: env.project, ClientRequestId: uuid.NewString(), Config: providertest.Config()}))
	if err != nil {
		t.Fatal(err)
	}
	if _, err := env.api.SendMessage(ctx, connect.NewRequest(&pb.SendMessageRequest{SessionId: probe.Msg.GetSession().GetSessionId(), ClientMsgId: "probe", Text: "probe"})); err != nil {
		t.Fatal(err)
	}
	for {
		got, err := env.api.GetSession(ctx, connect.NewRequest(&pb.GetSessionRequest{SessionId: probe.Msg.GetSession().GetSessionId()}))
		if err != nil {
			t.Fatal(err)
		}
		if got.Msg.GetLastTurnOutcome() == pb.TurnOutcome_TURN_OUTCOME_COMPLETED {
			return
		}
		select {
		case <-ctx.Done():
			t.Fatal("the probe turn did not complete")
		case <-time.After(20 * time.Millisecond):
		}
	}
}

func setupToken(t *testing.T, logs string) string {
	t.Helper()
	for line := range strings.SplitSeq(logs, "\n") {
		var rec struct {
			URL string `json:"url"`
		}
		if json.Unmarshal([]byte(line), &rec) == nil && rec.URL != "" {
			u, err := url.Parse(rec.URL)
			if err == nil && u.Query().Get("token") != "" {
				return u.Query().Get("token")
			}
		}
	}
	t.Fatal("no setup link in the server log")
	return ""
}

type syncBuffer struct {
	mu  sync.Mutex
	buf bytes.Buffer
}

func (b *syncBuffer) Write(p []byte) (int, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.Write(p)
}

func (b *syncBuffer) String() string {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.String()
}

// liveSession is one scenario's session and what its stream has sent.
type liveSession struct {
	t   *testing.T
	env *stack
	api circusv1connect.SessionServiceClient
	ctx context.Context
	id  string

	mu     sync.Mutex
	events []*pb.SessionEvent
	more   chan struct{}
}

func (env *stack) record(t *testing.T, sc scenario) recording {
	ctx, cancel := context.WithTimeout(context.Background(), time.Minute)
	defer cancel()
	config := providertest.Config()
	if sc.name == "approve" || sc.name == "deny" {
		config.PermissionMode = "default"
	}
	created, err := env.api.CreateSession(ctx, connect.NewRequest(&pb.CreateSessionRequest{ProjectId: env.project, ClientRequestId: uuid.NewString(), Config: config}))
	if err != nil {
		t.Fatal(err)
	}
	s := &liveSession{t: t, env: env, api: env.api, ctx: ctx, id: created.Msg.GetSession().GetSessionId(), more: make(chan struct{}, 1)}
	watchCtx, stopWatch := context.WithCancel(ctx)
	defer stopWatch()
	stream, err := env.api.WatchSession(watchCtx, connect.NewRequest(&pb.WatchSessionRequest{SessionId: s.id}))
	if err != nil {
		t.Fatal(err)
	}
	done := make(chan struct{})
	go func() {
		defer close(done)
		for stream.Receive() {
			s.mu.Lock()
			s.events = append(s.events, stream.Msg())
			s.mu.Unlock()
			select {
			case s.more <- struct{}{}:
			default:
			}
		}
	}()
	// The stream opens with a keepalive.
	s.await(func(e []*pb.SessionEvent) bool { return len(e) > 0 })
	sc.run(s)
	var last *pb.Session
	s.awaitCondition("session settled", func() bool {
		last = s.session()
		return last.GetState() != pb.Session_STATE_RUNNING && last.GetState() != pb.Session_STATE_QUEUED
	})
	// The settled session's durable cursor includes the result, context
	// and any terminal boundary. Wait for the watch to deliver through it.
	row, err := env.store.GetSession(ctx, s.id, time.Now().Add(time.Duration(env.skew.Load())).UnixMilli())
	if err != nil {
		t.Fatal(err)
	}
	s.await(func(events []*pb.SessionEvent) bool {
		return slices.ContainsFunc(events, func(e *pb.SessionEvent) bool { return e.GetSeq() == uint64(row.LastEventSeq) })
	})
	stopWatch()
	<-done
	_ = stream.Close()
	return recording{
		Final: final{
			State: last.GetState().String(), LastTurnOutcome: last.GetLastTurnOutcome().String(),
			PendingApprovalCount: last.GetPendingApprovalCount(),
		},
		Events: normalize(t, s.events),
	}
}

func (s *liveSession) call(run func(context.Context) error) {
	s.t.Helper()
	if err := run(s.ctx); err != nil {
		s.t.Fatal(err)
	}
}

func (s *liveSession) send(text string) { s.sendWith(text, pb.InputPriority_INPUT_PRIORITY_NORMAL) }

func (s *liveSession) sendWith(text string, priority pb.InputPriority) {
	s.t.Helper()
	s.call(func(ctx context.Context) error {
		_, err := s.api.SendMessage(ctx, connect.NewRequest(&pb.SendMessageRequest{
			SessionId: s.id, ClientMsgId: uuid.NewString(), Text: text, Priority: priority,
		}))
		return err
	})
}

// resolve answers the session's latest pending approval; expected accepts an error the call may return.
func (s *liveSession) resolve(approve bool, expected func(error) bool) {
	s.t.Helper()
	s.resolveWith(approve, nil, expected)
}

// answer answers the session's last question approval.
func (s *liveSession) answer(answers []*pb.QuestionAnswer) {
	s.t.Helper()
	s.resolveWith(true, answers, nil)
}

func (s *liveSession) resolveWith(approve bool, answers []*pb.QuestionAnswer, expected func(error) bool) {
	s.t.Helper()
	s.mu.Lock()
	var id string
	for _, e := range s.events {
		if e.GetKind() == kindPending {
			var p struct {
				ApprovalID string `json:"approval_id"`
			}
			if err := json.Unmarshal([]byte(e.GetPayloadJson()), &p); err != nil {
				s.t.Fatal(err)
			}
			id = p.ApprovalID
		}
	}
	s.mu.Unlock()
	_, err := s.api.ResolveApproval(s.ctx, connect.NewRequest(&pb.ResolveApprovalRequest{ApprovalId: id, Approve: approve, Answers: answers}))
	if err != nil && (expected == nil || !expected(err)) {
		s.t.Fatal(err)
	}
}

func (s *liveSession) session() *pb.Session {
	s.t.Helper()
	res, err := s.api.GetSession(s.ctx, connect.NewRequest(&pb.GetSessionRequest{SessionId: s.id}))
	if err != nil {
		s.t.Fatal(err)
	}
	return res.Msg
}

// awaitWorker returns once the worker is attached again after a scripted
// crash (see probe).
func (s *liveSession) awaitWorker() {
	s.t.Helper()
	s.env.probe(s.ctx, s.t)
	s.await(func(events []*pb.SessionEvent) bool {
		return slices.ContainsFunc(events, func(e *pb.SessionEvent) bool {
			return e.GetKind() == pb.SessionEvent_KIND_WORKER && e.GetPayloadJson() == `{"disconnected_at_unix_ms":"0"}`
		})
	})
}

func (s *liveSession) awaitCallRunning() {
	s.t.Helper()
	s.awaitCondition("daemon accepted the tool call", func() bool {
		calls, err := s.env.store.ListCalls(s.ctx, store.CallFilter{
			SessionID: s.id, States: []store.CallState{store.CallRunning}, Limit: 1,
		})
		if err != nil {
			s.t.Fatal(err)
		}
		return len(calls) != 0
	})
}

func (s *liveSession) awaitState(state pb.Session_State) {
	s.t.Helper()
	s.awaitCondition(state.String(), func() bool { return s.session().GetState() == state })
}

func (s *liveSession) awaitCondition(description string, done func() bool) {
	s.t.Helper()
	tick := time.NewTicker(50 * time.Millisecond)
	defer tick.Stop()
	for !done() {
		select {
		case <-s.ctx.Done():
			s.t.Fatalf("condition did not become true: %s", description)
		case <-tick.C:
		}
	}
}

func (s *liveSession) await(done func([]*pb.SessionEvent) bool) {
	s.t.Helper()
	for {
		s.mu.Lock()
		ok := done(s.events)
		s.mu.Unlock()
		if ok {
			return
		}
		select {
		case <-s.more:
		case <-s.ctx.Done():
			var kinds []string
			s.mu.Lock()
			for _, e := range s.events {
				kinds = append(kinds, fmt.Sprintf("%s:%.120s", e.GetKind(), e.GetPayloadJson()))
			}
			s.mu.Unlock()
			s.t.Fatalf("stream did not get there; events:\n%s", strings.Join(kinds, "\n"))
		}
	}
}

var uuidPattern = regexp.MustCompile(`[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}`)

// normalize drops keepalives, numbers ids by first use, replaces the values
// of unstable fields by type markers (fakeworker.MaskUnstable) and a
// nonzero worker disconnect time by "1".
func normalize(t *testing.T, events []*pb.SessionEvent) []fixtureEvent {
	ids := map[string]string{}
	out := []fixtureEvent{}
	for _, e := range events {
		if (e.GetKind() == pb.SessionEvent_KIND_UNSPECIFIED && e.GetPayloadJson() == "") || e.GetKind() == pb.SessionEvent_KIND_CACHE {
			continue
		}
		// A short command can finish before its preview arrives. Exclude
		// previews before numbering IDs for both comparison and -update.
		if e.GetEphemeral() && e.GetKind() == pb.SessionEvent_KIND_TOOL_OUTPUT {
			continue
		}
		if e.GetKind() == pb.SessionEvent_KIND_WORKER && e.GetPayloadJson() != `{"disconnected_at_unix_ms":"0"}` {
			e = &pb.SessionEvent{Seq: e.GetSeq(), Kind: e.GetKind(), Ephemeral: e.GetEphemeral(), PayloadJson: `{"disconnected_at_unix_ms":"1"}`}
		}
		var payload any
		if raw := e.GetPayloadJson(); raw != "" {
			raw = uuidPattern.ReplaceAllStringFunc(raw, func(id string) string {
				if n, ok := ids[id]; ok {
					return n
				}
				n := fmt.Sprintf("00000000-0000-4000-8000-%012d", len(ids)+1)
				ids[id] = n
				return n
			})
			if err := json.Unmarshal([]byte(raw), &payload); err != nil {
				t.Fatalf("payload of %v: %v", e, err)
			}
			payload = fakeworker.MaskUnstable(payload)
		}
		out = append(out, fixtureEvent{
			Seq: e.GetSeq(), Kind: e.GetKind().String(), Ephemeral: e.GetEphemeral(), Truncated: e.GetTruncated(), Payload: payload,
		})
	}
	return out
}

func TestNormalizeWithAndWithoutBashPreview(t *testing.T) {
	use := &pb.SessionEvent{Seq: 1, Kind: kindAssist, PayloadJson: `{"type":"tool_use","id":"toolu_hi"}`}
	preview := &pb.SessionEvent{Kind: pb.SessionEvent_KIND_TOOL_OUTPUT, Ephemeral: true,
		PayloadJson: `{"output":"hi\n","tool_use_id":"toolu_hi","total_bytes":"3","truncated":false}`}
	result := &pb.SessionEvent{Seq: 2, Kind: pb.SessionEvent_KIND_USER,
		PayloadJson: `{"type":"tool_result","tool_use_id":"toolu_hi"}`}
	delta := &pb.SessionEvent{Kind: kindAssist, Ephemeral: true, PayloadJson: `{"type":"stream_event"}`}
	without := normalize(t, []*pb.SessionEvent{use, result, delta})
	with := normalize(t, []*pb.SessionEvent{use, preview, result, delta})
	if len(without) != 3 || !without[2].Ephemeral || !reflect.DeepEqual(with, without) {
		t.Fatalf("recordings with and without a preview: %+v, %+v", with, without)
	}
}
