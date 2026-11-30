//go:build e2e && linux

package e2e

import (
	"bytes"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"

	"connectrpc.com/connect"
	pb "github.com/EricWvi/circus/gen/go/circus/v1"
	"github.com/EricWvi/circus/internal/testutil/fakemodel"
	testwait "github.com/EricWvi/circus/internal/testutil/wait"
	"google.golang.org/protobuf/proto"
)

// The real worker and Claude Code with providers: every endpoint the CLI
// could be pointed at (a provider, the worker's inherited environment, the
// user's or the project's settings) is a path prefix of one recording front
// before the fake model, so a request shows which endpoint, credential,
// model and effort it used. Fake keys only.

const (
	providerKey     = "sk-ant-api03-circus-e2e-provider-key"
	providerBearer  = "circus-e2e-provider-bearer-token"
	rotatedBearer   = "circus-e2e-provider-rotated-token"
	inheritedKey    = "sk-ant-api03-circus-e2e-inherited-key"
	inheritedOAuth  = "sk-ant-oat01-circus-e2e-inherited-oauth"
	customOneValue  = "circus-e2e-custom-one"
	customTwoValue  = "circus-e2e-custom-two"
	providerFable   = "provider-fable-model"
	providerOpus    = "provider-opus-model"
	providerSonnet  = "provider-sonnet-model"
	providerHaiku   = "provider-haiku-model"
	userSettingsKey = "sk-ant-api03-circus-e2e-user-settings-key"
)

// frontRecord is one request as the front saw it.
type frontRecord struct {
	Endpoint, Path, APIKey, Authorization, Model, Effort string
}

// recordingFront records the endpoint (first path segment), the
// credential headers, the model and the effort (output_config.effort) of
// every request, then hands it to the fake model without that segment.
type recordingFront struct {
	srv *httptest.Server
	mu  sync.Mutex
	all []frontRecord
}

func newRecordingFront(t *testing.T, fake *fakemodel.Server) *recordingFront {
	t.Helper()
	f := &recordingFront{}
	f.srv = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		endpoint, rest, _ := strings.Cut(strings.TrimPrefix(r.URL.Path, "/"), "/")
		body, err := io.ReadAll(io.LimitReader(r.Body, 32<<20))
		if err != nil {
			http.Error(w, err.Error(), http.StatusBadRequest)
			return
		}
		var m struct {
			Model        string `json:"model"`
			OutputConfig struct {
				Effort string `json:"effort"`
			} `json:"output_config"`
		}
		_ = json.Unmarshal(body, &m)
		f.mu.Lock()
		f.all = append(f.all, frontRecord{endpoint, "/" + rest, r.Header.Get("x-api-key"), r.Header.Get("authorization"), m.Model, m.OutputConfig.Effort})
		f.mu.Unlock()
		r.Body = io.NopCloser(bytes.NewReader(body))
		r.URL.Path, r.URL.RawPath = "/"+rest, ""
		fake.ServeHTTP(w, r)
	}))
	t.Cleanup(f.srv.Close)
	return f
}

func (f *recordingFront) url(endpoint string) string { return f.srv.URL + "/" + endpoint }

func (f *recordingFront) records() []frontRecord {
	f.mu.Lock()
	defer f.mu.Unlock()
	return append([]frontRecord(nil), f.all...)
}

// providerStack is a claudeStack with a recording front.
type providerStack struct {
	*claudeStack
	front *recordingFront
}

func newProviderStack(t *testing.T, main fakemodel.Handler, workerEnv ...string) *providerStack {
	t.Helper()
	s := &providerStack{claudeStack: newClaudeStack(t, fakemodel.Options{Main: main}, workerEnv...)}
	s.front = newRecordingFront(t, s.fake)
	return s
}

// startProviderWorker starts the worker with its inherited endpoint and key
// on the front's "inherited" endpoint, plus extra.
func (s *providerStack) startProviderWorker(extra ...string) *child {
	s.t.Helper()
	return s.startWorker(append([]string{"ANTHROPIC_BASE_URL=" + s.front.url("inherited"), "ANTHROPIC_API_KEY=" + inheritedKey}, extra...)...)
}

// providerSpec is a provider on the front's endpoint with the four alias
// models (so it offers those model ids, not the aliases) and two custom
// variables.
func (s *providerStack) providerSpec(name, endpoint string, scheme pb.Provider_ApiEndpoint_Scheme, key string) *pb.Provider {
	return &pb.Provider{
		Name: name, Kind: pb.Provider_KIND_CLAUDE_CODE,
		Credential: &pb.Provider_Api{Api: &pb.Provider_ApiEndpoint{
			BaseUrl: s.front.url(endpoint), Scheme: scheme, Key: key,
			FableModel: providerFable, OpusModel: providerOpus, SonnetModel: providerSonnet, HaikuModel: providerHaiku,
		}},
		Env: []*pb.Provider_EnvVar{
			{Name: "E2E_PROVIDER_CUSTOM_ONE", Value: proto.String(customOneValue)},
			{Name: "E2E_PROVIDER_CUSTOM_TWO", Value: proto.String(customTwoValue)},
		},
	}
}

// create creates a provider.
func (s *providerStack) create(spec *pb.Provider) *pb.Provider {
	s.t.Helper()
	res, err := s.provs.CreateProvider(s.ctx, connect.NewRequest(&pb.CreateProviderRequest{Provider: spec}))
	must(s.t, err)
	p := res.Msg.GetProvider()
	if got := strings.Join(p.GetModels(), " "); got != strings.Join([]string{providerFable, providerOpus, providerSonnet, providerHaiku}, " ") {
		s.t.Fatalf("provider's models %q", got)
	}
	return p
}

// use creates a provider and chooses it for the worker's Claude Code.
func (s *providerStack) use(spec *pb.Provider) *pb.Provider {
	s.t.Helper()
	p := s.create(spec)
	if w := s.choose(p.GetProviderId()); !providerChosen(w, p.GetProviderId()) {
		s.t.Fatalf("worker after choosing %s: %v", p.GetProviderId(), w)
	}
	return p
}

// providerChosen reports whether w's Claude Code uses provider id.
func providerChosen(w *pb.Worker, id string) bool {
	for _, a := range w.GetAgents() {
		if a.GetStatus().GetAgent() == pb.AgentKind_AGENT_KIND_CLAUDE_CODE {
			return a.GetProviderId() == id
		}
	}
	return false
}

// turn sends text and waits for the turn's result and the idle state.
func (s *providerStack) turn(sess *sessionBrowser, w *sessionWatch, text string) []*pb.SessionEvent {
	s.t.Helper()
	sess.send(text, pb.InputPriority_INPUT_PRIORITY_NORMAL)
	events := durableUntil(s.t, w, func(e *pb.SessionEvent) bool { return e.GetKind() == pb.SessionEvent_KIND_RESULT })
	sess.state(pb.Session_STATE_IDLE, pb.TurnOutcome_TURN_OUTCOME_COMPLETED)
	return events
}

// checkRequests requires every record to have used want's endpoint with
// exactly its credential headers, and every Messages request among them,
// at least one, to have asked for want's model and, unless want.Effort is
// empty (Claude Code's default), its effort.
func checkRequests(t *testing.T, records []frontRecord, want frontRecord) {
	t.Helper()
	messages := 0
	for _, r := range records {
		if r.Endpoint != want.Endpoint || r.APIKey != want.APIKey || r.Authorization != want.Authorization {
			t.Errorf("request %+v, want endpoint %q, x-api-key %q, authorization %q", r, want.Endpoint, want.APIKey, want.Authorization)
		}
		if r.Path == "/v1/messages" {
			messages++
			if r.Model != want.Model || (want.Effort != "" && r.Effort != want.Effort) {
				t.Errorf("request %+v, want model %q and effort %q", r, want.Model, want.Effort)
			}
		}
	}
	if messages == 0 {
		t.Errorf("no Messages request through the front: %+v", records)
	}
}

// checkFront requires every request of the fake to have come through the
// front.
func (s *providerStack) checkFront() {
	s.t.Helper()
	if n, m := len(s.fake.Requests()), len(s.front.records()); n != m {
		s.t.Errorf("the fake saw %d requests, the front %d: some bypassed the front", n, m)
	}
}

// envScript answers "show the environment" with a Bash `env`, then text;
// "say hello" with text; the newest marker of the conversation decides.
func envScript(log *scriptLog) fakemodel.Handler {
	return func(r *fakemodel.Request) *fakemodel.Response {
		switch {
		case r.Contains("show the environment"):
			if r.Assistants() == 0 {
				return fakemodel.Tools(fakemodel.Bash("toolu_env", "env | sort"))
			}
			if b, ok := r.ToolResult("toolu_env"); !ok || b.IsError {
				return log.fail("env: result %+v", b)
			}
			return fakemodel.Text("Environment shown.")
		case r.Contains("say hello"):
			return fakemodel.Text("Hello.")
		}
		return log.fail("unexpected request: %.300s", r.Last().Text())
	}
}

// checkToolEnv requires the env tool result of the session's request to
// show the provider's custom variables and no credential.
func (s *providerStack) checkToolEnv(marker string, secrets ...string) {
	s.t.Helper()
	r := s.waitFake(func(r *fakemodel.Request) bool { return r.Contains(marker) && r.Assistants() == 1 })
	b, ok := r.ToolResult("toolu_env")
	if !ok || b.IsError {
		s.t.Fatalf("env tool result %+v", b)
	}
	out := b.ResultText()
	for _, want := range []string{"E2E_PROVIDER_CUSTOM_ONE=" + customOneValue, "E2E_PROVIDER_CUSTOM_TWO=" + customTwoValue} {
		if !strings.Contains(out, want) {
			s.t.Errorf("the Bash environment lacks %s:\n%s", want, out)
		}
	}
	for _, name := range []string{"ANTHROPIC_API_KEY=", "ANTHROPIC_AUTH_TOKEN=", "CLAUDE_CODE_OAUTH_TOKEN="} {
		if strings.Contains(out, name) {
			s.t.Errorf("the Bash environment has %s:\n%s", name, out)
		}
	}
	for _, secret := range secrets {
		if strings.Contains(out, secret) {
			s.t.Errorf("the Bash environment shows a credential:\n%s", out)
		}
	}
}

// TestClaudeProviderSchemes: a provider with an x-api-key and one with a
// bearer token, each chosen for the worker in turn and used by a session
// of its own with one of its models (the first also with an effort): only
// that provider's endpoint and credential header, the session's model and
// its effort reach the fake, never the worker's inherited endpoint and
// key, and a Bash command sees the provider's custom variables but no
// credential.
func TestClaudeProviderSchemes(t *testing.T) {
	var log scriptLog
	s := newProviderStack(t, envScript(&log))
	s.startProviderWorker()
	xKey := s.create(s.providerSpec("x-api-key", "xkey", pb.Provider_ApiEndpoint_SCHEME_X_API_KEY, providerKey))
	bearer := s.create(s.providerSpec("bearer", "bearer", pb.Provider_ApiEndpoint_SCHEME_BEARER, providerBearer))

	for _, c := range []struct {
		name     string
		provider *pb.Provider
		want     frontRecord
	}{
		{"x-api-key", xKey, frontRecord{Endpoint: "xkey", APIKey: providerKey, Model: providerSonnet, Effort: "low"}},
		{"bearer", bearer, frontRecord{Endpoint: "bearer", Authorization: "Bearer " + providerBearer, Model: providerOpus}},
	} {
		t.Run(c.name, func(t *testing.T) {
			s.choose(c.provider.GetProviderId())
			sess := s.openConfig(&pb.SessionConfig{Model: c.want.Model, Effort: c.want.Effort})
			w := sess.watch(0)
			logOnFailure(t, w)
			w.expect(pb.SessionEvent_KIND_UNSPECIFIED)
			before := len(s.front.records())
			s.turn(sess, w, "show the environment of "+c.name)
			records := s.front.records()[before:]
			checkRequests(t, records, c.want)
			messages := 0
			for _, r := range records {
				if r.Path == "/v1/messages" {
					messages++
				}
			}
			if messages != 2 {
				t.Errorf("want 2 Messages requests (tool use, answer), got %+v", records)
			}
			if l, err := s.h.st.GetLease(s.ctx, sess.id); err != nil || l.ProviderID != c.provider.GetProviderId() {
				t.Fatalf("lease %+v, %v", l, err)
			}
			s.checkToolEnv("show the environment of "+c.name, providerKey, providerBearer, inheritedKey)
		})
	}
	s.checkFront()
	log.check(t)
}

// TestClaudeProviderConflictingConfig: the worker machine is configured
// against the provider: its inherited environment carries another key,
// endpoint and an OAuth token; the user's settings.json sets env, an
// apiKeyHelper and a model; the project's settings.local.json sets its own
// env and model. Only the provider's endpoint and key and the session's
// model are used.
func TestClaudeProviderConflictingConfig(t *testing.T) {
	var log scriptLog
	s := newProviderStack(t, envScript(&log))
	settings := map[string]any{
		"env": map[string]string{
			"ANTHROPIC_BASE_URL": s.front.url("user"), "ANTHROPIC_API_KEY": userSettingsKey,
			"ANTHROPIC_AUTH_TOKEN": "circus-e2e-user-settings-token", "ANTHROPIC_MODEL": "user-env-model",
			"ANTHROPIC_DEFAULT_OPUS_MODEL": "user-opus-model",
		},
		"apiKeyHelper": "echo sk-ant-api03-circus-e2e-helper-key",
		"model":        "user-settings-model",
	}
	data, err := json.Marshal(settings)
	must(t, err)
	must(t, os.WriteFile(filepath.Join(s.config, "settings.json"), data, 0o600))
	must(t, os.MkdirAll(filepath.Join(s.dir, ".claude"), 0o700))
	project := map[string]any{
		"env": map[string]string{
			"ANTHROPIC_BASE_URL": s.front.url("project"), "ANTHROPIC_API_KEY": "sk-ant-api03-circus-e2e-project-key",
			"ANTHROPIC_DEFAULT_OPUS_MODEL": "project-opus-model", "CLAUDE_CODE_USE_BEDROCK": "1",
		},
		"model": "project-settings-model",
	}
	data, err = json.Marshal(project)
	must(t, err)
	must(t, os.WriteFile(filepath.Join(s.dir, ".claude", "settings.local.json"), data, 0o600))
	s.startProviderWorker("CLAUDE_CODE_OAUTH_TOKEN="+inheritedOAuth, "CLAUDE_CODE_SUBAGENT_MODEL=inherited-subagent-model")
	s.use(s.providerSpec("x-api-key", "provider", pb.Provider_ApiEndpoint_SCHEME_X_API_KEY, providerKey))

	sess := s.openConfig(&pb.SessionConfig{Model: providerOpus})
	w := sess.watch(0)
	logOnFailure(t, w)
	w.expect(pb.SessionEvent_KIND_UNSPECIFIED)
	s.turn(sess, w, "show the environment despite the settings")
	checkRequests(t, s.front.records(), frontRecord{Endpoint: "provider", APIKey: providerKey, Model: providerOpus})
	s.checkFront()
	s.checkToolEnv("show the environment despite the settings", providerKey, inheritedKey, inheritedOAuth, userSettingsKey)
	log.check(t)
}

// TestClaudeProviderModelChange: a session whose model the worker's
// provider does not offer waits (MODEL_UNAVAILABLE) with no CLI and no
// request until UpdateSession gives it one the provider offers, with an
// effort; its CLI then asks for that model and effort. Another provider
// chosen for the worker leaves the held lease and its provider alone; a
// model and effort change while the session is idle revokes the lease, its
// CLI exits, and the next input runs in a new epoch under the worker's new
// provider with the new model and effort, resuming the conversation.
func TestClaudeProviderModelChange(t *testing.T) {
	var log scriptLog
	main := func(r *fakemodel.Request) *fakemodel.Response {
		switch {
		case r.Contains("second model input"):
			if r.Count("first model input") != 1 || r.Count("First answer.") != 1 {
				return log.fail("request after the change lacks the history: %.3000s", r.Text())
			}
			return fakemodel.Text("Second answer.")
		case r.Contains("first model input"):
			return fakemodel.Text("First answer.")
		}
		return log.fail("unexpected request: %.300s", r.Last().Text())
	}
	s := newProviderStack(t, main)
	s.startProviderWorker()
	one := s.use(s.providerSpec("one", "one", pb.Provider_ApiEndpoint_SCHEME_X_API_KEY, providerKey))
	// The provider maps the opus alias to a model id: it does not offer
	// "opus" itself.
	sess := s.openConfig(&pb.SessionConfig{Model: "opus"})
	w := sess.watch(0)
	logOnFailure(t, w)
	w.expect(pb.SessionEvent_KIND_UNSPECIFIED)
	sess.send("first model input", pb.InputPriority_INPUT_PRIORITY_NORMAL)
	testwait.For(t, func() bool {
		got, err := s.api.GetSession(s.ctx, connect.NewRequest(&pb.GetSessionRequest{SessionId: sess.id}))
		must(t, err)
		return got.Msg.GetState() == pb.Session_STATE_QUEUED && got.Msg.GetQueueReason() == pb.QueueReason_QUEUE_REASON_MODEL_UNAVAILABLE
	})
	if l, err := s.h.st.GetLease(s.ctx, sess.id); err != nil || l.Epoch != 0 {
		t.Fatalf("lease of a session no provider offers: %+v, %v", l, err)
	}
	if n := len(s.fake.Requests()); n != 0 {
		t.Fatalf("the fake got %d requests for an unoffered model", n)
	}
	for _, r := range s.cliRecords() {
		if r.SessionID == sess.id {
			t.Fatalf("a CLI started for an unoffered model: %+v", r)
		}
	}

	update := func(model, effort string) {
		t.Helper()
		res, err := s.api.UpdateSession(s.ctx, connect.NewRequest(&pb.UpdateSessionRequest{SessionId: sess.id, Model: proto.String(model), Effort: proto.String(effort)}))
		must(t, err)
		if res.Msg.GetConfig().GetModel() != model || res.Msg.GetConfig().GetEffort() != effort {
			t.Fatalf("updated %v", res.Msg)
		}
	}
	update(providerSonnet, "low")
	durableUntil(t, w, func(e *pb.SessionEvent) bool { return e.GetKind() == pb.SessionEvent_KIND_RESULT })
	sess.state(pb.Session_STATE_IDLE, pb.TurnOutcome_TURN_OUTCOME_COMPLETED)
	checkRequests(t, s.front.records(), frontRecord{Endpoint: "one", APIKey: providerKey, Model: providerSonnet, Effort: "low"})
	first := s.liveCLI(sess.id)
	held, err := s.h.st.GetLease(s.ctx, sess.id)
	must(t, err)
	if held.WorkerID != s.h.worker.PrincipalID || held.ProviderID != one.GetProviderId() {
		t.Fatalf("lease %+v", held)
	}

	// The worker's next leases use provider two; the held one keeps one.
	two := s.use(s.providerSpec("two", "two", pb.Provider_ApiEndpoint_SCHEME_BEARER, providerBearer))
	if l, err := s.h.st.GetLease(s.ctx, sess.id); err != nil || l.Epoch != held.Epoch || l.WorkerID != held.WorkerID || l.ProviderID != one.GetProviderId() {
		t.Fatalf("lease after another provider was chosen %+v, %v", l, err)
	}
	before := len(s.front.records())
	update(providerOpus, "medium")
	wait(t, 20*time.Second, func() bool {
		l, err := s.h.st.GetLease(s.ctx, sess.id)
		must(t, err)
		return l.WorkerID == "" && !processAlive(first.PID, first.Start)
	})
	if n := len(s.front.records()); n != before {
		t.Fatalf("the fake got %d requests from the change alone", n-before)
	}
	s.turn(sess, w, "second model input")
	again, err := s.h.st.GetLease(s.ctx, sess.id)
	must(t, err)
	if again.Epoch <= held.Epoch || again.ProviderID != two.GetProviderId() {
		t.Fatalf("lease before the change %+v, after %+v", held, again)
	}
	checkRequests(t, s.front.records()[before:], frontRecord{Endpoint: "two", Authorization: "Bearer " + providerBearer, Model: providerOpus, Effort: "medium"})
	s.checkFront()
	s.checkTranscript(sess.id)
	log.check(t)
}

// TestClaudeProviderResume: after an idle release, the provider's key is
// rotated and the next input resumes the session from the control plane's
// store; the SDK runs that CLI with a temporary config directory, and it
// uses the provider's new key.
func TestClaudeProviderResume(t *testing.T) {
	var log scriptLog
	answering := fakemodel.NewGate()
	main := func(r *fakemodel.Request) *fakemodel.Response {
		switch {
		case r.Contains("second provider input"):
			if r.Count("first provider input") != 1 || r.Count("First answer.") != 1 {
				return log.fail("resumed request lacks the history: %.3000s", r.Text())
			}
			return &fakemodel.Response{Text: "Second answer.", Hold: answering}
		case r.Contains("first provider input"):
			return fakemodel.Text("First answer.")
		}
		return log.fail("unexpected request: %.300s", r.Last().Text())
	}
	s := newProviderStack(t, main, "CIRCUS_WORKER_IDLE_SECONDS=1")
	s.startProviderWorker()
	p := s.use(s.providerSpec("bearer", "provider", pb.Provider_ApiEndpoint_SCHEME_BEARER, providerBearer))
	sess := s.openConfig(&pb.SessionConfig{Model: providerOpus})
	w := sess.watch(0)
	logOnFailure(t, w)
	w.expect(pb.SessionEvent_KIND_UNSPECIFIED)
	s.turn(sess, w, "first provider input")
	first := s.liveCLI(sess.id)
	held, err := s.h.st.GetLease(s.ctx, sess.id)
	must(t, err)
	wait(t, 20*time.Second, func() bool {
		l, err := s.h.st.GetLease(s.ctx, sess.id)
		must(t, err)
		return l.WorkerID == "" && !processAlive(first.PID, first.Start)
	})
	checkRequests(t, s.front.records(), frontRecord{Endpoint: "provider", Authorization: "Bearer " + providerBearer, Model: providerOpus})
	before := len(s.front.records())

	// A new key; the variables keep their stored values.
	p.GetApi().Key = rotatedBearer
	for _, v := range p.Env {
		v.Value = nil
	}
	_, err = s.provs.UpdateProvider(s.ctx, connect.NewRequest(&pb.UpdateProviderRequest{Provider: p}))
	must(t, err)

	sess.send("second provider input", pb.InputPriority_INPUT_PRIORITY_NORMAL)
	streamed(t, w, answering)
	// The resumed CLI runs with the SDK's temporary config directory.
	resumed := s.liveCLI(sess.id)
	if dir := resumeDirOf(t, s.claudeStack, resumed); !strings.Contains(filepath.Base(dir), "claude-resume-") {
		t.Fatalf("resumed CLI's config directory %q", dir)
	}
	answering.Release()
	durableUntil(t, w, func(e *pb.SessionEvent) bool { return e.GetKind() == pb.SessionEvent_KIND_RESULT })
	if state := sess.state(pb.Session_STATE_IDLE, pb.TurnOutcome_TURN_OUTCOME_COMPLETED); state.GetTurnCount() != 2 {
		t.Fatalf("after the resume: %v", state)
	}
	again, err := s.h.st.GetLease(s.ctx, sess.id)
	must(t, err)
	if again.Epoch <= held.Epoch {
		t.Fatalf("lease before the release %+v, after %+v", held, again)
	}
	checkRequests(t, s.front.records()[before:], frontRecord{Endpoint: "provider", Authorization: "Bearer " + rotatedBearer, Model: providerOpus})
	s.checkFront()
	s.checkTranscript(sess.id)
	log.check(t)
}

// resumeDirOf reads the SDK's resume directory from the worker's record of
// a CLI.
func resumeDirOf(t *testing.T, s *claudeStack, r cliRecord) string {
	t.Helper()
	data, err := os.ReadFile(filepath.Join(s.runtime, "circus-worker-"+strconv.Itoa(os.Getuid()), r.file))
	must(t, err)
	var rec struct {
		ResumeDir *struct {
			Dir string `json:"dir"`
		} `json:"resumeDir"`
	}
	must(t, json.Unmarshal(data, &rec))
	if rec.ResumeDir == nil {
		return ""
	}
	return rec.ResumeDir.Dir
}

// TestClaudeProviderFullAfterRestart: with max_sessions 1, the real
// worker gives an idle lease back as soon as another session its provider
// would run waits, also for a lease it resumed after a control-plane
// restart (whose resumption raises Nudge reasons the worker must
// acknowledge, JOB included), long before its idle timer (300 s). The
// released session's transcript keeps what the CLI wrote after its last
// result (cost-state).
func TestClaudeProviderFullAfterRestart(t *testing.T) {
	var log scriptLog
	main := func(r *fakemodel.Request) *fakemodel.Response {
		switch {
		case r.Contains("first of b"):
			return fakemodel.Text("B answered.")
		case r.Contains("first of a"):
			return fakemodel.Text("A answered.")
		}
		return log.fail("unexpected request: %.300s", r.Last().Text())
	}
	s := newProviderStack(t, main)
	s.startProviderWorker()
	spec := s.providerSpec("capped", "provider", pb.Provider_ApiEndpoint_SCHEME_BEARER, providerBearer)
	spec.MaxSessions = 1
	if p := s.use(spec); p.GetMaxSessions() != 1 {
		t.Fatalf("provider %v", p)
	}
	a := s.openConfig(&pb.SessionConfig{Model: providerOpus})
	wa := a.watch(0)
	logOnFailure(t, wa)
	wa.expect(pb.SessionEvent_KIND_UNSPECIFIED)
	s.turn(a, wa, "first of a")
	cli := s.liveCLI(a.id)
	before, err := s.h.st.GetLease(s.ctx, a.id)
	must(t, err)
	must(t, wa.stream.Close())

	s.h.server.signal(t, syscall.SIGTERM)
	must(t, s.h.server.wait(t, 10*time.Second))
	s.h.startServer(false)
	wait(t, 20*time.Second, func() bool {
		l, err := s.h.st.GetLease(s.ctx, a.id)
		must(t, err)
		return l.ConnID != "" && l.ConnID != before.ConnID
	})

	b := s.openConfig(&pb.SessionConfig{Model: providerOpus})
	wb := b.watch(0)
	logOnFailure(t, wb)
	wb.expect(pb.SessionEvent_KIND_UNSPECIFIED)
	begun := time.Now()
	s.turn(b, wb, "first of b")
	if took := time.Since(begun); took > 30*time.Second {
		t.Fatalf("b ran after %v", took)
	}
	released, err := s.h.st.GetLease(s.ctx, a.id)
	must(t, err)
	if released.WorkerID != "" || released.Epoch != before.Epoch {
		t.Fatalf("a's lease before the restart %+v, after b ran %+v", before, released)
	}
	reapExited(t, cli.PID, cli.Start, 20*time.Second)
	costState := false
	for _, e := range s.transcript(a.id) {
		costState = costState || (e.Subpath == "" && strings.Contains(e.JSON, `"type":"cost-state"`))
	}
	if !costState {
		t.Fatal("a's transcript lacks the CLI's cost-state")
	}
	checkRequests(t, s.front.records(), frontRecord{Endpoint: "provider", Authorization: "Bearer " + providerBearer, Model: providerOpus})
	s.checkFront()
	s.checkTranscript(a.id)
	s.checkTranscript(b.id)
	log.check(t)
}
