package sessions_test

import (
	"errors"
	"path"
	"testing"

	pb "github.com/EricWvi/circus/gen/go/circus/v1"
	"github.com/EricWvi/circus/internal/controlplane/sessions"
	"github.com/EricWvi/circus/internal/store"
	wc "github.com/EricWvi/circus/internal/testutil/workerclient"
)

func TestAgentSnapshotPathsAndLaunchBinding(t *testing.T) {
	f := newFixture(t)
	ctx := t.Context()
	f.session("parent", -1)
	parent := f.get("parent")
	var ledgerPath, memoryPath string
	for _, kind := range []store.RepositoryKind{store.LedgerKind, store.MemoryKind} {
		p := path.Join("/work", ".circus", parent.Name, kind.String())
		must(t, f.st.CreateSessionLedger(ctx, store.SessionLedger{SessionID: parent.ID, ProjectID: parent.ProjectID,
			UserID: parent.UserID, DeviceID: parent.DeviceID, Kind: kind, WorkRoot: "/work", SessionName: parent.Name,
			State: store.SessionLedgerReady, Path: p, CreatedAt: ms(f), UpdatedAt: ms(f)}))
		if kind == store.LedgerKind {
			ledgerPath = p
		} else {
			memoryPath = p
		}
	}
	child := store.Session{ID: "child", Name: "helper", ParentSessionID: parent.ID, ProjectID: parent.ProjectID,
		UserID: parent.UserID, DeviceID: parent.DeviceID, ClaudeSessionID: "claude-child",
		Model: parent.Model, CreatedAt: ms(f), AgentInfo: store.AgentInfo{Preparing: true}}
	res, err := f.st.CreateSession(ctx, child, store.DefaultMaxSessionsPerUser)
	must(t, err)
	must(t, f.st.FinishAgentPreparation(ctx, res.Session, store.AgentInfo{Path: "/agent-worktree"}, ms(f)))
	c := f.dial(0, "boot")
	ev := f.attach(c, 8)
	f.input(child.ID, "1", store.InputNormal)
	offerTo(t, ev, child.ID)
	reply := call(t, c, wc.Acquire(child.ID, true))
	assign := reply.GetLease()
	if !assign.GetSnapshotPathsReadOnly() || assign.GetLedgerPath() != ledgerPath || assign.GetMemoryPath() != memoryPath {
		t.Fatalf("agent snapshot paths: %v", assign)
	}
	l := f.lease(child.ID)
	fence := store.Fence{SessionID: child.ID, WorkerID: l.WorkerID, BootID: l.BootID, ConnID: l.ConnID, Epoch: l.Epoch, Now: ms(f)}
	projectContext := func(path string) *pb.DeviceCall {
		return &pb.DeviceCall{Tool: &pb.DeviceCall_ProjectContext{ProjectContext: &pb.ProjectContextRequest{MemoryDir: path}}}
	}
	scopedRead := func(path string) *pb.DeviceCall {
		return &pb.DeviceCall{Tool: &pb.DeviceCall_Read{Read: &pb.ReadRequest{AllowedRoot: path}}}
	}
	assert := func(dev string, req *pb.DeviceCall, expected bool) {
		t.Helper()
		ok, err := sessions.AllowSnapshotRead(ctx, f.st, fence, dev, req)
		var wantErr error
		if dev == "other-device" {
			wantErr = sessions.ErrSessionDeviceMismatch
		}
		if !errors.Is(err, wantErr) || ok != expected {
			t.Fatalf("scoped call %v to %s: %v %v, want %v %v", req, dev, ok, err, expected, wantErr)
		}
	}
	must(t, f.st.CreateIdentity(ctx, store.Identity{Kind: store.KindDevice, ID: "other", Name: "other-device", UserID: parent.UserID, MachineID: "other-machine", CreatedAt: ms(f)}))
	device := f.device.Name
	assert(device, &pb.DeviceCall{}, true)
	assert("other-device", &pb.DeviceCall{}, false)
	assert("other-device", scopedRead("/agent-worktree"), false)
	assert(device, projectContext(memoryPath), true)
	assert(device, projectContext(ledgerPath), false)
	assert("other-device", projectContext(memoryPath), false)
	assert(device, scopedRead(ledgerPath), true)
	assert(device, scopedRead(memoryPath), true)
	assert(device, scopedRead("/agent-worktree"), true)
	assert(device, scopedRead("/work"), false)
	assert("other-device", scopedRead(memoryPath), false)
	_, err = f.st.UpdateProject(ctx, parent.UserID, parent.ProjectID, store.ProjectPatch{AutoMemory: new(false), UpdatedAt: ms(f)})
	must(t, err)
	launch := call(t, c, wc.LaunchEnv(child.ID, assign.GetEpoch())).GetLaunchEnv()
	if launch == nil || launch.GetMemoryPath() != "" {
		t.Fatalf("disabled launch memory assignment: %v", launch)
	}
	assert(device, projectContext(memoryPath), false)
	assert(device, scopedRead(memoryPath), false)
	assert(device, scopedRead(ledgerPath), true)
	_, err = f.st.UpdateProject(ctx, parent.UserID, parent.ProjectID, store.ProjectPatch{AutoMemory: new(true), UpdatedAt: ms(f)})
	must(t, err)
	launch = call(t, c, wc.LaunchEnv(child.ID, assign.GetEpoch())).GetLaunchEnv()
	if launch == nil || launch.GetMemoryPath() != memoryPath {
		t.Fatalf("enabled launch memory assignment: %v", launch)
	}
	assert(device, projectContext(memoryPath), true)
}

func TestMainReadAllowsLeaseStartDirectoryAfterLocationChange(t *testing.T) {
	f := newFixture(t)
	ctx := t.Context()
	f.session("parent", -1)
	c := f.dial(0, "boot")
	ev := f.attach(c, 8)
	f.input("parent", "1", store.InputNormal)
	offerTo(t, ev, "parent")
	call(t, c, wc.Acquire("parent", true))
	lease := f.lease("parent")
	_, err := f.st.UpdateProject(ctx, f.user.ID, "p1", store.ProjectPatch{
		Locations: []store.ProjectLocation{{DeviceID: f.device.ID, Path: "/new-location"}}, UpdatedAt: ms(f),
	})
	must(t, err)
	fence := store.Fence{SessionID: "parent", WorkerID: lease.WorkerID, BootID: lease.BootID,
		ConnID: lease.ConnID, Epoch: lease.Epoch, Now: ms(f)}
	// The daemon still checks containment under the root the worker used.
	ok, err := sessions.AllowSnapshotRead(ctx, f.st, fence, f.device.Name,
		&pb.DeviceCall{Tool: &pb.DeviceCall_Read{Read: &pb.ReadRequest{AllowedRoot: "/work"}}})
	if err != nil || !ok {
		t.Fatalf("main read in its original start directory: %v %v", ok, err)
	}
}

func TestCodexAgentMemorySnapshot(t *testing.T) {
	f := newFixture(t)
	ctx := t.Context()
	provider := f.codexProvider("remote-provider", "")
	f.useCodex(f.workers[0].Identity.ID, provider.ID)
	c := f.dial(0, "remote-codex")
	ev := f.attachWith(c, codexAttach())
	codexDiscovery(t, ev, provider.ID)
	sendModels(t, c, provider, codexModels("ultra"))
	f.session("parent", -1)
	parent := f.get("parent")
	memoryPath := "/work/.circus/parent/memory"
	must(t, f.st.CreateSessionLedger(ctx, store.SessionLedger{
		SessionID: parent.ID, ProjectID: parent.ProjectID, UserID: parent.UserID, DeviceID: parent.DeviceID,
		Kind: store.MemoryKind, WorkRoot: "/work", SessionName: parent.Name, State: store.SessionLedgerReady,
		Path: memoryPath, CreatedAt: ms(f), UpdatedAt: ms(f),
	}))
	f.codexSessionInMode("enabled", false)
	offerTo(t, ev, "enabled")
	lease := call(t, c, wc.Acquire("enabled", true)).GetLease()
	if lease.GetConfig().GetLocal() || !lease.GetSnapshotPathsReadOnly() || lease.GetMemoryPath() != memoryPath {
		t.Fatalf("enabled remote Codex lease: %v", lease)
	}
	stored := f.lease("enabled")
	fence := store.Fence{SessionID: "enabled", WorkerID: stored.WorkerID, BootID: stored.BootID,
		ConnID: stored.ConnID, Epoch: stored.Epoch, Now: ms(f)}
	assertRead := func(device, directory string, want bool) {
		t.Helper()
		allowed, err := sessions.AllowSnapshotRead(ctx, f.st, fence, device, &pb.DeviceCall{
			Tool: &pb.DeviceCall_ProjectContext{ProjectContext: &pb.ProjectContextRequest{MemoryDir: directory}},
		})
		if err != nil || allowed != want {
			t.Fatalf("project context on %q with path %q = %v, %v, want %v", device, directory, allowed, err, want)
		}
	}
	assertRead(f.device.Name, memoryPath, true)
	assertRead(f.device.Name, "/work/.circus/other/memory", false)
	assertRead("other-device", memoryPath, false)

	_, err := f.st.UpdateProject(ctx, parent.UserID, parent.ProjectID, store.ProjectPatch{AutoMemory: new(false), UpdatedAt: ms(f)})
	must(t, err)
	launch := call(t, c, wc.LaunchEnv("enabled", lease.GetEpoch())).GetLaunchEnv()
	if launch == nil {
		t.Fatal("missing Codex launch environment")
	}
	if got := launch.GetMemoryPath(); got != "" {
		t.Fatalf("Codex launch memory path = %q, want empty", got)
	}
	assertRead(f.device.Name, memoryPath, true)
	inputs := call(t, c, wc.TakeInputs("enabled", lease.GetEpoch())).GetInputs().GetInputs()
	if len(inputs) != 1 {
		t.Fatalf("enabled Codex inputs: %v", inputs)
	}
	wantOk(t, call(t, c, wc.Patch("enabled", lease.GetEpoch(), &pb.PatchSessionState{Persisted: &pb.ReportTurn_Persisted{
		InputIds: []string{inputs[0].GetInputId()},
	}})), false)
	wantOk(t, call(t, c, wc.Release("enabled", lease.GetEpoch(), pb.ReleaseLease_REASON_IDLE)), false)

	f.codexSessionInMode("disabled", false)
	offerTo(t, ev, "disabled")
	lease = call(t, c, wc.Acquire("disabled", true)).GetLease()
	if lease == nil || lease.GetMemoryPath() != "" {
		t.Fatalf("disabled Codex lease: %v", lease)
	}
}
