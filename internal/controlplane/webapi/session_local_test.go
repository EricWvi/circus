package webapi_test

import (
	"context"
	"log/slog"
	"testing"

	"connectrpc.com/connect"
	circusv1 "github.com/EricWvi/circus/gen/go/circus/v1"
	"github.com/EricWvi/circus/internal/controlplane/sessions"
	"github.com/EricWvi/circus/internal/controlplane/webapi"
	"github.com/EricWvi/circus/internal/store"
	"github.com/EricWvi/circus/internal/testutil/workerclient"
	"github.com/google/uuid"
	"google.golang.org/protobuf/proto"
)

// localWorker is a worker identity a local-mode test starts with.
type localWorker struct {
	id, machine string
	// connectedAt is the last connection (0: never connected).
	connectedAt int64
	installed   bool
	provider    bool // the provider offering testModel
	deleted     bool
	revoked     bool
	other       bool // a worker of another user
	hostBoot    string
}

// addWorker creates w, with a credential, as a worker of the super user
// (or of user "other").
func (h *harness) addWorker(t *testing.T, w localWorker) {
	t.Helper()
	ctx := t.Context()
	user := h.owner.ID
	if w.other {
		user = "other"
		if _, err := h.st.GetUser(ctx, user); err != nil {
			if err := h.st.CreateUser(ctx, store.User{ID: user, Email: "other@example.com", Role: store.RoleUser, CreatedAt: h.clock.Load()}); err != nil {
				t.Fatal(err)
			}
		}
	}
	now := h.clock.Load()
	if err := h.st.CreateIdentity(ctx, store.Identity{Kind: store.KindWorker, ID: w.id, UserID: user, Name: w.id, MachineID: w.machine, CreatedAt: now}); err != nil {
		t.Fatal(err)
	}
	if err := h.st.CreateCredential(ctx, store.Credential{ID: "cred-" + w.id, Kind: store.KindWorker, PrincipalID: w.id, TokenHash: []byte("hash-" + w.id), CreatedAt: now}); err != nil {
		t.Fatal(err)
	}
	boot := "boot-" + w.id
	if w.installed {
		h.reportAgents(t, w.id, claudeStatus(store.AgentInstalled, "2.0", "2.0"))
		boot = "boot"
	}
	if w.connectedAt != 0 {
		if _, err := h.st.SetConnected(ctx, store.KindWorker, w.id, boot, w.connectedAt); err != nil {
			t.Fatal(err)
		}
	}
	if w.provider {
		h.leaseProvider(t, w.id)
	}
	if w.revoked {
		if _, err := h.st.RevokeCredentials(ctx, store.KindWorker, w.id, now); err != nil {
			t.Fatal(err)
		}
	}
	if w.deleted {
		if _, err := h.st.DeleteIdentity(ctx, store.KindWorker, w.id, now); err != nil {
			t.Fatal(err)
		}
	}
}

func localPlacementHarness(t *testing.T) (*harness, *client, *sessions.Service) {
	t.Helper()
	var scheduler *sessions.Service
	h, browser := newHarness(t, func(cfg *webapi.Config) {
		var err error
		scheduler, err = sessions.New(sessions.Config{Store: cfg.Store, Bus: cfg.Bus, Secrets: cfg.Secrets,
			InstanceID: "placement", Logger: slog.New(slog.DiscardHandler)})
		if err != nil {
			t.Fatal(err)
		}
		cfg.Scheduler, cfg.Hosts = scheduler, scheduler.Hosts
		t.Cleanup(func() {
			if err := scheduler.Close(context.Background()); err != nil {
				t.Error(err)
			}
		})
	})
	return h, browser, scheduler
}

func attachPlacementWorker(t *testing.T, scheduler *sessions.Service, userID string, w localWorker) *sessions.Conn {
	t.Helper()
	c, err := scheduler.Connect(t.Context(), sessions.ConnInfo{WorkerID: w.id, UserID: userID, BootID: uuid.Must(uuid.NewV7()).String(),
		MachineID: w.machine, HostBootID: w.hostBoot})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(c.Close)
	a := &circusv1.Attach{MaxSessions: 1}
	if w.installed {
		a.Agents = workerclient.ClaudeInstalled()
	}
	if err := c.Attach(t.Context(), a, func(context.Context, *circusv1.WorkerEvent) error { return nil }); err != nil {
		t.Fatal(err)
	}
	return c
}

// TestCreateSessionLocalMode covers explicit pins and model-aware placement
// on the device's machine. A pin is local by the scheduler's rule: on the
// device's machine (the worker may be offline), not duplicated.
func TestCreateSessionLocalMode(t *testing.T) {
	// The device d1 is on machine m-d1.
	const here, elsewhere = "m-d1", "m-far"
	for _, tc := range []struct {
		name       string
		workers    []localWorker
		pin        string
		model      string
		otherModel string // worker reporting a different model on the same provider
		local      bool   // the client sets config.local
		field      string
		code       connect.Code
		wantPin    string
		want       bool
	}{
		{name: "no worker"},
		{name: "same machine without a provider", workers: []localWorker{{id: "w1", machine: here, connectedAt: 200, installed: true}}},
		{name: "same machine without the model", workers: []localWorker{
			{id: "w1", machine: here, connectedAt: 200, installed: true, provider: true},
			{id: "w2", machine: elsewhere, connectedAt: 200, installed: true, provider: true},
		}, model: "other-model", otherModel: "w2"},
		{name: "same machine with the model", workers: []localWorker{{id: "w1", machine: here, connectedAt: 200, installed: true, provider: true}}, want: true},
		{name: "offline worker on the machine with a stored model", workers: []localWorker{{id: "w1", machine: here, installed: true, provider: true}}},
		{name: "same machine without an installed agent", workers: []localWorker{{id: "w1", machine: here, connectedAt: 200, provider: true}}},
		{name: "worker on another machine", workers: []localWorker{{id: "w1", machine: elsewhere}}},
		{name: "deleted worker", workers: []localWorker{{id: "w1", machine: here, deleted: true}}},
		{name: "revoked worker", workers: []localWorker{{id: "w1", machine: here, installed: true, provider: true, revoked: true}}},
		{name: "worker of another user", workers: []localWorker{{id: "w1", machine: here, other: true}}},
		{name: "explicit pin on the machine", workers: []localWorker{{id: "w1", machine: here}, {id: "w2", machine: elsewhere, connectedAt: 500}},
			pin: "w1", wantPin: "w1", want: true},
		{name: "explicit pin on a duplicated machine", workers: []localWorker{
			{id: "w1", machine: here, connectedAt: 500, hostBoot: "hb-1"},
			{id: "w2", machine: here, connectedAt: 500, hostBoot: "hb-2"},
		}, pin: "w1", wantPin: "w1"},
		{name: "explicit pin off the machine", workers: []localWorker{{id: "w1", machine: here}, {id: "w2", machine: elsewhere}},
			pin: "w2", wantPin: "w2"},
		{name: "explicit pin to a deleted worker", workers: []localWorker{{id: "w1", machine: here, deleted: true}},
			pin: "w1", field: "pinned_worker_id", code: connect.CodeInvalidArgument},
		{name: "client sets local", workers: []localWorker{{id: "w1", machine: here}},
			local: true, field: "config.local", code: connect.CodeInvalidArgument},
	} {
		t.Run(tc.name, func(t *testing.T) {
			h, super, scheduler := localPlacementHarness(t)
			h.addSessionCatalog(t)
			h.device(t, "d1", "box", "linux")
			for _, w := range tc.workers {
				h.addWorker(t, w)
				if w.connectedAt != 0 && !w.revoked && !w.deleted && !w.other {
					attachPlacementWorker(t, scheduler, h.owner.ID, w)
				}
			}
			if tc.otherModel != "" {
				p, err := h.st.GetProvider(t.Context(), h.owner.ID, "lease-provider", h.clock.Load())
				if err != nil {
					t.Fatal(err)
				}
				ok, err := h.st.SetWorkerProviderModels(t.Context(), tc.otherModel, p.ID, p.UpdatedAt, "test",
					[]store.OfferedModel{{ModelID: "other-model"}}, h.clock.Load())
				if err != nil || !ok {
					t.Fatalf("replace model report: %v, %v", ok, err)
				}
			}
			p := super.mustCreate(t, "Project", loc("box", "/work"))
			req := &circusv1.CreateSessionRequest{ProjectId: p.ProjectId, ClientRequestId: "key", Config: &circusv1.SessionConfig{Local: tc.local, Model: tc.model}}
			if tc.pin != "" {
				req.PinnedWorkerId = new(tc.pin)
			}
			got, err := super.createSession(t, req)
			if tc.field != "" {
				wantField(t, err, tc.code, tc.field)
				return
			}
			if err != nil {
				t.Fatal(err)
			}
			if got.GetPinnedWorkerId() != tc.wantPin || got.GetConfig().GetLocal() != tc.want {
				t.Fatalf("created pin %q local %v, want %q %v", got.GetPinnedWorkerId(), got.GetConfig().GetLocal(), tc.wantPin, tc.want)
			}
			read := super.getSession(t, got.SessionId)
			if !proto.Equal(read, got) {
				t.Fatalf("GetSession = %v, want %v", read, got)
			}
		})
	}
}

// TestCreateSessionLocalRepeat verifies that a replay preserves the first mode
// after the candidate workers change.
func TestCreateSessionLocalRepeat(t *testing.T) {
	h, super, scheduler := localPlacementHarness(t)
	h.addSessionCatalog(t)
	h.device(t, "d1", "box", "linux")
	p := super.mustCreate(t, "Project", loc("box", "/work"))
	remote := &circusv1.CreateSessionRequest{ProjectId: p.ProjectId, ClientRequestId: "remote"}
	first, err := super.createSession(t, remote)
	if err != nil || first.GetConfig().GetLocal() || first.GetPinnedWorkerId() != "" {
		t.Fatalf("first = %v, %v", first, err)
	}

	// A worker appears on the machine: the repeat still returns the
	// remote session; a new request gets a local one.
	w := localWorker{id: "w1", machine: "m-d1", installed: true, provider: true}
	h.addWorker(t, w)
	c := attachPlacementWorker(t, scheduler, h.owner.ID, w)
	again, err := super.createSession(t, remote)
	if err != nil || !proto.Equal(again, first) {
		t.Fatalf("repeat after a worker appeared = %v, %v, want %v", again, err, first)
	}
	unpinned := &circusv1.CreateSessionRequest{ProjectId: p.ProjectId, ClientRequestId: "local"}
	local, err := super.createSession(t, unpinned)
	if err != nil || !local.GetConfig().GetLocal() || local.GetPinnedWorkerId() != "" {
		t.Fatalf("local = %v, %v", local, err)
	}

	// Adding a pin conflicts with the original request. The original still
	// replays after the local worker disconnects.
	named := proto.CloneOf(unpinned)
	named.PinnedWorkerId = new("w1")
	_, err = super.createSession(t, named)
	wantField(t, err, connect.CodeAlreadyExists, "client_request_id")
	c.Close()
	h.addWorker(t, localWorker{id: "w2", machine: "m-d1"})
	again, err = super.createSession(t, unpinned)
	if err != nil || !proto.Equal(again, local) {
		t.Fatalf("repeat after the worker changed = %v, %v, want %v", again, err, local)
	}

	// An explicit pin is compared as sent.
	explicit := &circusv1.CreateSessionRequest{ProjectId: p.ProjectId, ClientRequestId: "explicit", PinnedWorkerId: new("w2")}
	pinned, err := super.createSession(t, explicit)
	if err != nil || !pinned.GetConfig().GetLocal() || pinned.GetPinnedWorkerId() != "w2" {
		t.Fatalf("pinned = %v, %v", pinned, err)
	}
	again, err = super.createSession(t, explicit)
	if err != nil || !proto.Equal(again, pinned) {
		t.Fatalf("explicit repeat = %v, %v, want %v", again, err, pinned)
	}
	unnamed := proto.CloneOf(explicit)
	unnamed.PinnedWorkerId = nil
	_, err = super.createSession(t, unnamed)
	wantField(t, err, connect.CodeAlreadyExists, "client_request_id")
}

func TestSelectionUsesOneEligibleReport(t *testing.T) {
	h, b, scheduler := localPlacementHarness(t)
	h.addSessionCatalog(t)
	h.device(t, "d1", "box", "linux")
	w := localWorker{id: "local", machine: "m-d1", connectedAt: 200, installed: true, provider: true}
	h.addWorker(t, w)
	attachPlacementWorker(t, scheduler, h.owner.ID, w)
	p, err := h.st.GetProvider(t.Context(), h.owner.ID, "lease-provider", h.clock.Load())
	if err != nil {
		t.Fatal(err)
	}
	report := func(worker string, models ...store.OfferedModel) {
		ok, err := h.st.SetWorkerProviderModels(t.Context(), worker, p.ID, p.UpdatedAt, "test", models, h.clock.Add(1))
		if err != nil || !ok {
			t.Fatalf("report = %v, %v", ok, err)
		}
	}
	report("catalog-worker", store.OfferedModel{ModelID: "split", SupportedEfforts: []string{"max"}}, store.OfferedModel{ModelID: "next", SupportedSpeeds: []string{"fast"}, SupportedEfforts: []string{"max"}})
	report("local", store.OfferedModel{ModelID: "split", SupportedSpeeds: []string{"fast"}, SupportedEfforts: []string{"low"}}, store.OfferedModel{ModelID: "next", SupportedEfforts: []string{"high"}}, store.OfferedModel{ModelID: "fixed"})
	project := b.mustCreate(t, "selection", loc("box", "/work"))
	create := func(model, speed, effort, pin string) (*circusv1.Session, error) {
		req := &circusv1.CreateSessionRequest{ProjectId: project.ProjectId, ClientRequestId: uuid.NewString(), Config: &circusv1.SessionConfig{Model: model, Speed: speed, Effort: effort}}
		if pin != "" {
			req.PinnedWorkerId = &pin
		}
		return b.createSession(t, req)
	}
	_, err = create("split", "fast", "max", "")
	wantField(t, err, connect.CodeInvalidArgument, "config.effort")
	_, err = create("split", "fast", "", "catalog-worker")
	wantField(t, err, connect.CodeInvalidArgument, "config.speed")
	fixed, err := create("fixed", "", "medium", "")
	if err != nil || fixed.GetConfig().Effort != "medium" {
		t.Fatalf("fixed effort = %v, %v", fixed, err)
	}
	session, err := create("split", "fast", "", "")
	if err != nil || !session.GetConfig().Local || session.Config.Effort != "low" {
		t.Fatalf("start effort = %v, %v", session, err)
	}
	id := session.SessionId
	send := func(effort *string) error {
		_, err := b.sessions.SendMessage(t.Context(), connect.NewRequest(&circusv1.SendMessageRequest{SessionId: id, ClientMsgId: uuid.NewString(), Text: "next", Model: new("next"), Effort: effort}))
		return err
	}
	wantField(t, send(new("max")), connect.CodeInvalidArgument, "effort")
	if err := send(nil); err != nil {
		t.Fatal(err)
	}
	if got := b.getSession(t, id).Config; got.Speed != "standard" || got.Effort != "high" {
		t.Fatalf("local fallback = %v", got)
	}
	_, err = b.sessions.UpdateSession(t.Context(), connect.NewRequest(&circusv1.UpdateSessionRequest{SessionId: id, Speed: new("fast")}))
	wantField(t, err, connect.CodeInvalidArgument, "speed")
}
