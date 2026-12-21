package webapi_test

import (
	"testing"

	"connectrpc.com/connect"
	pb "github.com/EricWvi/circus/gen/go/circus/v1"
	"github.com/EricWvi/circus/internal/store"
	"google.golang.org/protobuf/proto"
)

func codexSessionProject(t *testing.T, h *harness, browser *client) string {
	t.Helper()
	h.addSessionCatalog(t)
	h.addWorker(t, localWorker{id: "codex-worker", machine: "remote"})
	h.setWorkerOnline("codex-worker", true)
	now := h.clock.Load()
	p, err := h.st.CreateProvider(t.Context(), store.Provider{ID: "codex", UserID: h.owner.ID, Name: "Codex",
		Kind: store.ProviderKindCodex, Credential: store.ProviderCredentialCodexAPIKey, Secrets: []byte("sealed"), CreatedAt: now, UpdatedAt: now})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := h.st.SetWorkerAgentProvider(t.Context(), h.owner.ID, "codex-worker", store.AgentCodex, p.ID); err != nil {
		t.Fatal(err)
	}
	if ok, err := h.st.SetWorkerProviderModels(t.Context(), "codex-worker", p.ID, p.UpdatedAt, "test",
		[]store.OfferedModel{
			{ModelID: "codex-one", SupportedSpeeds: []string{"fast", "ultrafast"}, SupportedEfforts: []string{"minimal", "high"}, DefaultEffort: "high"},
			{ModelID: "codex-two", SupportedSpeeds: []string{"fast"}, SupportedEfforts: []string{"low"}, DefaultEffort: "low"},
			{ModelID: "no-default", SupportedEfforts: []string{"low", "medium"}},
			{ModelID: "no-medium", SupportedEfforts: []string{"high", "low"}},
			{ModelID: "invalid-no-medium", SupportedEfforts: []string{"minimal", "low"}, DefaultEffort: "high"},
			{ModelID: "no-efforts"},
			{ModelID: "unsupported-default", SupportedEfforts: []string{"medium"}, DefaultEffort: "high"},
		}, now); err != nil || !ok {
		t.Fatalf("report Codex models: %v, %v", ok, err)
	}
	h.device(t, "d1", "box", "linux")
	return browser.mustCreate(t, "Codex Project", loc("box", "/work")).ProjectId
}

func TestCodexStartingEffort(t *testing.T) {
	h, browser := newHarness(t)
	project := codexSessionProject(t, h, browser)
	for model, want := range map[string]string{
		"codex-one": "high", "no-default": "medium", "unsupported-default": "medium",
		"no-medium": "high", "invalid-no-medium": "minimal", "no-efforts": "medium",
	} {
		req := &pb.CreateSessionRequest{ClientRequestId: model, ProjectId: project, Config: &pb.SessionConfig{Model: model}}
		for range 2 {
			got, err := browser.createSession(t, req)
			if err != nil || got.GetConfig().GetEffort() != want {
				t.Fatalf("%s: got %v, %v, want %s", model, got, err, want)
			}
		}
	}
}

func TestCodexStartingEffortOnLease(t *testing.T) {
	h, browser := newHarness(t)
	project := codexSessionProject(t, h, browser)
	session, err := browser.createSession(t, &pb.CreateSessionRequest{ClientRequestId: "leased", ProjectId: project, Config: &pb.SessionConfig{Model: "no-medium"}})
	if err != nil {
		t.Fatal(err)
	}
	id, now := session.GetSessionId(), h.clock.Load()
	_, err = h.st.AcquireLease(t.Context(), store.LeaseRequest{SessionID: id, WorkerID: "codex-worker", BootID: "boot", ConnID: "conn", Now: now, ExpiresAt: now + 60_000, Fresh: true})
	if err != nil {
		t.Fatal(err)
	}
	_, err = browser.sessions.SendMessage(t.Context(), connect.NewRequest(&pb.SendMessageRequest{
		SessionId: id, ClientMsgId: "switch", Text: "switch", Model: proto.String("invalid-no-medium"),
	}))
	if err != nil {
		t.Fatal(err)
	}
	if got := browser.getSession(t, id).GetConfig().GetEffort(); got != "minimal" {
		t.Fatalf("switched effort = %q, want minimal", got)
	}
}

func TestCreateCodexMainSession(t *testing.T) {
	h, browser := newHarness(t)
	project := codexSessionProject(t, h, browser)
	req := &pb.CreateSessionRequest{ClientRequestId: "key", ProjectId: project,
		Config: &pb.SessionConfig{Model: "codex-one", Effort: "minimal", Speed: "fast", PermissionMode: "ask"}}
	for _, tc := range []struct {
		field  string
		change func(*pb.CreateSessionRequest)
	}{
		{"config.model", func(r *pb.CreateSessionRequest) { r.Config.Model = "nonexistent" }},
		{"config.agent", func(r *pb.CreateSessionRequest) { r.Config.Agent = pb.AgentKind_AGENT_KIND_CLAUDE_CODE }},
		{"config.effort", func(r *pb.CreateSessionRequest) { r.Config.Effort = "ultra" }},
		{"config.permission_mode", func(r *pb.CreateSessionRequest) { r.Config.PermissionMode = "bypassPermissions" }},
		{"pinned_worker_id", func(r *pb.CreateSessionRequest) { r.PinnedWorkerId = proto.String("codex-worker") }},
	} {
		t.Run(tc.field, func(t *testing.T) {
			bad := proto.CloneOf(req)
			tc.change(bad)
			_, err := browser.createSession(t, bad)
			wantField(t, err, connect.CodeInvalidArgument, tc.field)
		})
	}
	first, err := browser.createSession(t, req)
	if err != nil {
		t.Fatal(err)
	}
	cfg := first.GetConfig()
	if cfg.GetAgent() != pb.AgentKind_AGENT_KIND_CODEX || cfg.GetModel() != "codex-one" || cfg.GetEffort() != "minimal" ||
		cfg.GetSpeed() != "fast" || cfg.GetPermissionMode() != "ask" || first.GetPinnedWorkerId() != "" {
		t.Fatalf("created session %v", first)
	}
	req.Config.Agent = pb.AgentKind_AGENT_KIND_CODEX
	again, err := browser.createSession(t, req)
	if err != nil || !proto.Equal(again, first) {
		t.Fatalf("create replay = %v, %v", again, err)
	}
	h.setWorkerOnline("codex-worker", false)
	again, err = browser.createSession(t, req)
	if err != nil || !proto.Equal(again, first) {
		t.Fatalf("create replay after disconnect = %v, %v", again, err)
	}
	req.Config.Speed = "standard"
	_, err = browser.createSession(t, req)
	wantField(t, err, connect.CodeAlreadyExists, "client_request_id")
	h.setWorkerOnline("codex-worker", true)

	for _, mode := range []string{"auto-review", "", "full-access"} {
		req.ClientRequestId, req.Config.PermissionMode = "mode-"+mode, mode
		got, err := browser.createSession(t, req)
		want := mode
		if mode == "full-access" {
			want = ""
		}
		if err != nil || got.GetConfig().GetPermissionMode() != want {
			t.Fatalf("mode %q = %v, %v", mode, got, err)
		}
	}

	_, err = browser.sessions.UpdateSession(t.Context(), connect.NewRequest(&pb.UpdateSessionRequest{
		SessionId: first.GetSessionId(), Keepalive: proto.Bool(true),
	}))
	wantCode(t, err, connect.CodeFailedPrecondition)
	if browser.getSession(t, first.GetSessionId()).GetKeepalive() {
		t.Fatal("Codex keepalive was enabled")
	}
}

func TestUpdateCodexMainSettings(t *testing.T) {
	h, browser := newHarness(t)
	project := codexSessionProject(t, h, browser)
	create := &pb.CreateSessionRequest{ClientRequestId: "first", ProjectId: project,
		Config: &pb.SessionConfig{Model: "codex-one", Effort: "high", Speed: "fast", PermissionMode: "ask"}}
	first, err := browser.createSession(t, create)
	if err != nil {
		t.Fatal(err)
	}
	id := first.GetSessionId()
	update := func(mode *string, fast *string) error {
		_, err := browser.sessions.UpdateSession(t.Context(), connect.NewRequest(&pb.UpdateSessionRequest{SessionId: id, PermissionMode: mode, Speed: fast}))
		return err
	}
	send := func(key string, model, effort *string) error {
		_, err := browser.sessions.SendMessage(t.Context(), connect.NewRequest(&pb.SendMessageRequest{
			SessionId: id, ClientMsgId: key, Text: key, Model: model, Effort: effort,
		}))
		return err
	}
	wantField(t, send("bad", proto.String(testModel), nil), connect.CodeInvalidArgument, "model")
	wantField(t, send("bad", nil, proto.String("low")), connect.CodeInvalidArgument, "effort")
	wantField(t, update(proto.String("auto"), nil), connect.CodeInvalidArgument, "permission_mode")

	if err := send("first", nil, nil); err != nil {
		t.Fatal(err)
	}
	h.waker.take()
	if err := update(proto.String("full-access"), proto.String("standard")); err != nil {
		t.Fatal(err)
	}
	wantCalls(t, "reschedule speed change", h.waker.take(), id+":")
	if err := send("second", proto.String("codex-two"), nil); err != nil {
		t.Fatal(err)
	}
	if err := send("third", nil, nil); err != nil {
		t.Fatal(err)
	}
	if err := send("first", nil, nil); err != nil {
		t.Fatal(err)
	}
	wantField(t, send("first", proto.String("codex-two"), nil), connect.CodeAlreadyExists, "client_msg_id")

	got, err := browser.createSession(t, create)
	if err != nil || got.GetSessionId() != id || got.GetConfig().GetSpeed() != "standard" || got.GetConfig().GetPermissionMode() != "" ||
		got.Config.EffectiveSpeed == nil || *got.Config.EffectiveSpeed != "standard" || got.Config.EffectivePermissionMode == nil || *got.Config.EffectivePermissionMode != "" ||
		got.GetConfig().GetModel() != "codex-two" || got.GetConfig().GetEffort() != "low" {
		t.Fatalf("replay after update = %v, %v", got, err)
	}

	now := h.clock.Load()
	acquired, err := h.st.AcquireLease(t.Context(), store.LeaseRequest{
		SessionID: id, WorkerID: "codex-worker", BootID: "boot", ConnID: "conn", Now: now, ExpiresAt: now + 60_000, Fresh: true,
	})
	if err != nil {
		t.Fatal(err)
	}
	wantField(t, send("not-offered", proto.String("not-offered"), nil), connect.CodeFailedPrecondition, "model")
	wantField(t, send("not-offered", nil, proto.String("high")), connect.CodeInvalidArgument, "effort")
	f := store.Fence{SessionID: id, WorkerID: "codex-worker", BootID: "boot", ConnID: "conn", Epoch: acquired.Lease.Epoch, Now: now}
	inputs, err := h.st.TakeInputs(t.Context(), f)
	if err != nil || len(inputs) != 3 {
		t.Fatalf("take inputs = %+v, %v", inputs, err)
	}
	for _, in := range inputs[:2] {
		if in.Model == nil || *in.Model != "codex-two" || in.Effort == nil || *in.Effort != "low" {
			t.Fatalf("effective selections on %q = %+v", in.ClientMsgID, in)
		}
	}
	if in := inputs[2]; in.Model != nil || in.Effort != nil {
		t.Fatalf("omitted settings on %q = %+v", in.ClientMsgID, in)
	}

	if err := update(proto.String("auto-review"), proto.String("fast")); err != nil {
		t.Fatal(err)
	}
	if err := send("fourth", nil, nil); err != nil {
		t.Fatal(err)
	}
	replayed, err := h.st.TakeInputs(t.Context(), f)
	if err != nil || len(replayed) != 4 {
		t.Fatalf("retake inputs = %+v, %v", replayed, err)
	}
	if in := replayed[0]; in.Model == nil || *in.Model != "codex-two" {
		t.Fatalf("retake changed delivered selection: %+v", in)
	}
	if cfg := browser.getSession(t, id).Config; cfg.PermissionMode != "auto-review" || cfg.Speed != "fast" || cfg.EffectiveSpeed != nil || cfg.EffectivePermissionMode != nil {
		t.Fatalf("pending settings = %v", cfg)
	}

	child := store.Session{ID: "codex-child", ProjectID: project, UserID: h.owner.ID, DeviceID: "d1",
		ClaudeSessionID: "child-thread", ParentSessionID: id, Name: "codex-child", CreatedAt: now,
		Agent: store.AgentCodex, Model: "codex-two", Effort: "low", StartDirectory: "/work"}
	if _, err := h.st.CreateSession(t.Context(), child, store.DefaultMaxSessionsPerUser); err != nil {
		t.Fatal(err)
	}
	id = child.ID
	wantField(t, update(proto.String("ask"), nil), connect.CodeInvalidArgument, "permission_mode")
	wantField(t, update(nil, proto.String("standard")), connect.CodeInvalidArgument, "speed")
	wantCode(t, send("bad", nil, nil), connect.CodeFailedPrecondition)

	claude := browser.mustSession(t, project)
	id = claude.GetSessionId()
	wantField(t, send("bad", proto.String("codex-one"), nil), connect.CodeInvalidArgument, "model")
	for _, bad := range []string{"plan", "ask", "unknown"} {
		wantField(t, update(proto.String(bad), nil), connect.CodeInvalidArgument, "permission_mode")
	}
	if err := update(proto.String("acceptEdits"), proto.String("fast")); err != nil {
		t.Fatal(err)
	}
	if cfg := browser.getSession(t, id).Config; cfg.GetEffectivePermissionMode() != "acceptEdits" || cfg.GetEffectiveSpeed() != "fast" {
		t.Fatalf("Claude settings = %v", cfg)
	}
}

func TestCodexSelectionWithOfflineWorker(t *testing.T) {
	h, browser := newHarness(t)
	project := codexSessionProject(t, h, browser)
	h.setWorkerOnline("codex-worker", false)
	session, err := browser.createSession(t, &pb.CreateSessionRequest{ClientRequestId: "offline", ProjectId: project,
		Config: &pb.SessionConfig{Model: "codex-one", Effort: "high"}})
	if err != nil {
		t.Fatal(err)
	}
	id := session.GetSessionId()
	if session.GetConfig().GetAgent() != pb.AgentKind_AGENT_KIND_CODEX {
		t.Fatalf("offline creation = %v", session)
	}
	send := func(key, effort string) error {
		_, err := browser.sessions.SendMessage(t.Context(), connect.NewRequest(&pb.SendMessageRequest{
			SessionId: id, ClientMsgId: key, Text: key, Model: proto.String("codex-one"), Effort: proto.String(effort),
		}))
		return err
	}
	for _, selection := range []string{"high", "minimal"} {
		if err := send(selection, selection); err != nil {
			t.Fatalf("send effort %s with worker offline: %v", selection, err)
		}
	}
	wantField(t, send("unsupported", "low"), connect.CodeInvalidArgument, "effort")
	if got := browser.getSession(t, id); got.GetState() != pb.Session_STATE_QUEUED || got.GetConfig().GetEffort() != "minimal" {
		t.Fatalf("queued session = %v", got)
	}

	// Existing settings remain usable after the provider changes its catalog.
	now := h.clock.Add(1)
	p, err := h.st.GetProvider(t.Context(), h.owner.ID, "codex", now)
	if err != nil {
		t.Fatal(err)
	}
	if ok, err := h.st.SetWorkerProviderModels(t.Context(), "codex-worker", p.ID, p.UpdatedAt, "test",
		[]store.OfferedModel{{ModelID: "codex-two"}}, now); err != nil || !ok {
		t.Fatalf("replace report: %v, %v", ok, err)
	}
	if err := send("keep current", "minimal"); err != nil {
		t.Fatal(err)
	}
}

func TestCodexSelectionWithReboundWorker(t *testing.T) {
	h, browser := newHarness(t)
	project := codexSessionProject(t, h, browser)
	ctx := t.Context()
	session, err := browser.createSession(t, &pb.CreateSessionRequest{ClientRequestId: "leased", ProjectId: project,
		Config: &pb.SessionConfig{Model: "codex-one", Effort: "high"}})
	if err != nil {
		t.Fatal(err)
	}
	id, now := session.GetSessionId(), h.clock.Load()
	lease, err := h.st.AcquireLease(ctx, store.LeaseRequest{SessionID: id, WorkerID: "codex-worker",
		BootID: "boot", ConnID: "conn", Now: now, ExpiresAt: now + 60_000, Fresh: true})
	if err != nil || lease.Lease.ProviderID != "codex" {
		t.Fatalf("original lease = %v, %v", lease, err)
	}
	replacement, err := h.st.CreateProvider(ctx, store.Provider{ID: "another-codex", UserID: h.owner.ID, Name: "Codex new",
		Kind: store.ProviderKindCodex, Credential: store.ProviderCredentialCodexAPIKey, Secrets: []byte("sealed"), CreatedAt: now, UpdatedAt: now})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := h.st.SetWorkerAgentProvider(ctx, h.owner.ID, "codex-worker", store.AgentCodex, replacement.ID); err != nil {
		t.Fatal(err)
	}
	if ok, err := h.st.SetWorkerProviderModels(ctx, "codex-worker", replacement.ID, replacement.UpdatedAt, "test",
		[]store.OfferedModel{{ModelID: "codex-one", SupportedEfforts: []string{"low"}, DefaultEffort: "low"}}, now); err != nil || !ok {
		t.Fatalf("report replacement models: %v, %v", ok, err)
	}
	send := func(effort string) error {
		_, err := browser.sessions.SendMessage(ctx, connect.NewRequest(&pb.SendMessageRequest{
			SessionId: id, ClientMsgId: effort, Text: effort, Model: proto.String("codex-one"), Effort: proto.String(effort),
		}))
		return err
	}
	for _, effort := range []string{"high", "minimal"} {
		if err := send(effort); err != nil {
			t.Fatalf("send effort %s after rebinding: %v", effort, err)
		}
	}
	wantField(t, send("low"), connect.CodeInvalidArgument, "effort")
	if got := browser.getSession(t, id); got.GetLeaseProviderId() != "codex" || got.GetConfig().GetEffort() != "minimal" {
		t.Fatalf("session after provider reassignment = %v", got)
	}
	_, err = browser.sessions.SendMessage(ctx, connect.NewRequest(&pb.SendMessageRequest{
		SessionId: id, ClientMsgId: "reset", Text: "reset", Effort: proto.String(""),
	}))
	if err != nil || browser.getSession(t, id).GetConfig().GetEffort() != "high" {
		t.Fatalf("expected the leased provider's default effort: %v", err)
	}
}

func TestSpeedSelectionAndModelFallback(t *testing.T) {
	h, b := newHarness(t)
	project := codexSessionProject(t, h, b)
	create := func(model, speed string) (*pb.Session, error) {
		return b.createSession(t, &pb.CreateSessionRequest{ProjectId: project, ClientRequestId: model + speed, Config: &pb.SessionConfig{Model: model, Speed: speed}})
	}
	for _, model := range []string{"codex-two", testModel} {
		_, err := create(model, "ultrafast")
		wantField(t, err, connect.CodeInvalidArgument, "config.speed")
	}
	s, err := create("codex-one", "")
	if err != nil || s.GetConfig().GetSpeed() != "standard" {
		t.Fatalf("default speed: %v %v", s, err)
	}
	send := func(id, model string, speed *string) error {
		_, err := b.sessions.SendMessage(t.Context(), connect.NewRequest(&pb.SendMessageRequest{SessionId: s.SessionId, ClientMsgId: id, Text: id, Model: &model, Speed: speed}))
		return err
	}
	if err := send("one", "codex-one", proto.String("ultrafast")); err != nil {
		t.Fatal(err)
	}
	wantField(t, send("bad", "codex-two", proto.String("ultrafast")), connect.CodeInvalidArgument, "speed")
	if got := b.getSession(t, s.SessionId).Config.Speed; got != "ultrafast" {
		t.Fatal(got)
	}
	if err := send("two", "codex-two", nil); err != nil {
		t.Fatal(err)
	}
	if err := send("one", "codex-one", proto.String("ultrafast")); err != nil {
		t.Fatal(err)
	}
	if cfg := b.getSession(t, s.SessionId).Config; cfg.Speed != "standard" || cfg.GetEffectiveSpeed() != "standard" || cfg.Model != "codex-two" {
		t.Fatal(cfg)
	}
}
