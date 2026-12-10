package codextunnel

import (
	"context"
	"testing"
	"time"

	pb "github.com/EricWvi/circus/gen/go/circus/v1"
	"github.com/EricWvi/circus/internal/clock"
	"github.com/EricWvi/circus/internal/store"
	"github.com/EricWvi/circus/internal/store/sqlite"
	"github.com/EricWvi/circus/internal/store/sqlite/sqlitetest"
	"github.com/EricWvi/circus/internal/testutil/wait"
)

func AssertAgentShutdownFencesData(t *testing.T, shutdown func(store.Store, *clock.Fake, *Relay, string, store.Fence)) {
	t.Helper()
	ctx := t.Context()
	db, err := sqlite.Open(ctx, sqlitetest.Path(t), sqlite.Options{})
	must(t, err)
	t.Cleanup(func() { must(t, db.Close()) })
	f := newRelayFixture(t)
	fence := leaseShutdownAgent(t, db, f)
	check := func(user, device, worker, boot, conn, credential string, now int64) (store.CodexTunnelAuthority, error) {
		return db.CodexTunnelAuthority(ctx, user, device, worker, boot, conn, credential, now)
	}
	f.st.set(check)
	f.order(f.open)
	f.opened(false, 0)

	// Block revalidation so the next credited Data frame tests the
	// authority cached at the instant the shutdown reply was returned.
	recheck, allowRead := context.WithCancel(ctx)
	defer allowRead()
	f.st.set(func(user, device, worker, boot, conn, credential string, now int64) (store.CodexTunnelAuthority, error) {
		<-recheck.Done()
		return check(user, device, worker, boot, conn, credential, now)
	})
	shutdown(db, f.clk, f.r, f.worker.ep.User, fence)
	child, err := db.GetSession(ctx, "child", fence.Now)
	must(t, err)
	if child.State != store.SessionReadOnly {
		t.Fatalf("shutdown left session %s", child.State)
	}
	f.data(f.worker, f.frame(1))
	var forwarded uint64
	wait.For(t, func() bool {
		f.r.mu.Lock()
		defer f.r.mu.Unlock()
		d := &f.r.routes[f.open.TunnelId].toDaemon
		forwarded = d.sent
		return d.pending != nil || forwarded != 0
	})
	if forwarded != 0 {
		t.Fatalf("forwarded data sequence %d after shutdown", forwarded)
	}
	allowRead()
	f.assertClosed(pb.CodexTunnelClose_REASON_LEASE_ENDED)
}

func leaseShutdownAgent(t *testing.T, db *sqlite.DB, f *relayFixture) store.Fence {
	t.Helper()
	ctx := t.Context()
	worker, dev := f.worker.ep, f.daemon.ep
	now := f.clk.Now().UnixMilli()
	must(t, db.CreateUser(ctx, store.User{ID: worker.User, Name: "user", CreatedAt: now}))
	for _, identity := range []store.Identity{
		{Kind: store.KindDevice, ID: dev.ID, UserID: dev.User, Name: "device", MachineID: "device-machine", CreatedAt: now},
		{Kind: store.KindWorker, ID: worker.ID, UserID: worker.User, Name: "worker", MachineID: "worker-machine", CreatedAt: now},
	} {
		must(t, db.CreateIdentity(ctx, identity))
	}
	_, err := db.SetConnected(ctx, store.KindWorker, worker.ID, worker.Boot, now)
	must(t, err)
	_, err = db.CreateProject(ctx, store.Project{ID: "project", UserID: worker.User, Name: "Project", CreatedAt: now, UpdatedAt: now})
	must(t, err)
	claude, err := db.CreateProvider(ctx, store.Provider{ID: "claude", UserID: worker.User, Name: "Claude", Kind: store.ProviderKindClaudeCode,
		Credential: store.ProviderCredentialAPI, Scheme: store.ProviderSchemeXAPIKey, BaseURL: "https://example.com", OpusModel: "model",
		Secrets: []byte("sealed"), CreatedAt: now, UpdatedAt: now})
	must(t, err)
	codex, err := db.CreateProvider(ctx, store.Provider{ID: "codex", UserID: worker.User, Name: "Codex", Kind: store.ProviderKindCodex,
		Credential: store.ProviderCredentialCodexAPIKey, Secrets: []byte("sealed"), CreatedAt: now, UpdatedAt: now})
	must(t, err)
	for _, p := range []store.Provider{claude, codex} {
		_, err = db.SetWorkerProviderModels(ctx, worker.ID, p.ID, now, "test", []store.OfferedModel{{ModelID: "model"}}, now)
		must(t, err)
	}
	_, err = db.SetWorkerAgentProvider(ctx, worker.User, worker.ID, store.AgentClaudeCode, claude.ID)
	must(t, err)
	_, err = db.SetWorkerAgentProvider(ctx, worker.User, worker.ID, store.AgentCodex, codex.ID)
	must(t, err)
	parent := store.Session{ID: "parent", ClientRequestID: "parent", UserID: worker.User, ProjectID: "project", ClaudeSessionID: "claude-parent",
		DefaultDeviceID: dev.ID, Agent: store.AgentClaudeCode, Model: "model", PermissionMode: "auto", CreatedAt: now}
	_, err = db.CreateSession(ctx, parent, nil, store.DefaultMaxSessionsPerUser)
	must(t, err)
	child := store.Session{ID: "child", Name: "child", ParentSessionID: parent.ID, UserID: worker.User, ProjectID: "project", ClaudeSessionID: "codex-child",
		DefaultDeviceID: dev.ID, Agent: store.AgentCodex, Model: "model", CreatedAt: now, AgentInfo: store.AgentInfo{ProviderID: codex.ID, Preparing: true}}
	created, err := db.CreateSession(ctx, child, nil, store.DefaultMaxSessionsPerUser)
	must(t, err)
	must(t, db.FinishAgentPreparation(ctx, created.Session, store.AgentInfo{Path: "/work/child"}, "", false, false, now))
	l := store.LeaseRequest{WorkerID: worker.ID, BootID: worker.Boot, ConnID: worker.Conn, Now: now, ExpiresAt: now + time.Minute.Milliseconds()}
	l.SessionID = child.ID
	_, err = db.AcquireLease(ctx, l)
	must(t, err)
	l.SessionID = parent.ID
	acquired, err := db.AcquireLease(ctx, l)
	must(t, err)
	return store.Fence{SessionID: parent.ID, WorkerID: worker.ID, BootID: worker.Boot, ConnID: worker.Conn, Epoch: acquired.Lease.Epoch, Now: now}
}
