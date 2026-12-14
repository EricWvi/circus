package controlplane_test

import (
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"net/http"
	"net/http/cookiejar"
	"net/url"
	"path"
	"strings"
	"sync"
	"testing"
	"time"

	"connectrpc.com/connect"
	pb "github.com/EricWvi/circus/gen/go/circus/v1"
	"github.com/EricWvi/circus/gen/go/circus/v1/circusv1connect"
	"github.com/EricWvi/circus/internal/auth"
	"github.com/EricWvi/circus/internal/controlplane"
	"github.com/EricWvi/circus/internal/credfile"
	"github.com/EricWvi/circus/internal/ledger"
	"github.com/EricWvi/circus/internal/store"
	"github.com/EricWvi/circus/internal/store/sqlite"
	"github.com/EricWvi/circus/internal/store/sqlite/sqlitetest"
	"github.com/EricWvi/circus/internal/testutil/fakeworker"
	"github.com/EricWvi/circus/internal/testutil/providertest"
	"github.com/EricWvi/circus/internal/testutil/wait"
	"github.com/EricWvi/circus/internal/wire"
	"google.golang.org/protobuf/proto"
)

func TestSnapshotsAcrossFakeWorkerTurns(t *testing.T) {
	for _, kind := range []store.RepositoryKind{store.LedgerKind, store.MemoryKind} {
		t.Run(kind.String(), func(t *testing.T) { testSnapshotAcrossFakeWorkerTurns(t, kind) })
	}
}

func testSnapshotAcrossFakeWorkerTurns(t *testing.T, kind store.RepositoryKind) {
	dbPath := sqlitetest.Path(t)
	db, err := sqlite.Open(t.Context(), dbPath, sqlite.Options{})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = db.Close() })
	h := startServerOnStore(t, db, controlplane.Config{DBPath: dbPath}, nil)
	ctx := wait.Ctx(t)
	var token string
	for line := range strings.SplitSeq(h.logs.String(), "\n") {
		var entry struct{ URL string }
		if json.Unmarshal([]byte(line), &entry) == nil && entry.URL != "" {
			link, err := url.Parse(entry.URL)
			if err == nil {
				token = link.Query().Get("token")
			}
		}
	}
	jar, err := cookiejar.New(nil)
	if err != nil {
		t.Fatal(err)
	}
	httpClient := &http.Client{Jar: jar}
	t.Cleanup(httpClient.CloseIdleConnections)
	signed, err := circusv1connect.NewAuthServiceClient(httpClient, h.base).Setup(ctx,
		connect.NewRequest(&pb.SetupRequest{DisplayName: "Owner", Token: token, Email: "owner@example.com", Password: "password-123"}))
	if err != nil {
		t.Fatal(err)
	}
	owner := signed.Msg.GetUser().GetUserId()
	dev := h.enrollBox(t, ctx, owner, time.Now())
	daemon := h.attachTestDaemon(t, ctx, dev.Identity.ID, dev.Token)
	fake := serveSnapshotFixture(t, daemon, kind)
	workerToken, _, err := auth.CreateEnrollToken(ctx, db, owner, store.KindWorker, time.Hour, time.Now())
	if err != nil {
		t.Fatal(err)
	}
	worker, err := auth.Enroll(ctx, db, auth.EnrollRequest{Token: workerToken, Kind: store.KindWorker, Name: "writer", MachineID: "m2"}, time.Now())
	if err != nil {
		t.Fatal(err)
	}
	providerID := providertest.Use(ctx, t, circusv1connect.NewProviderServiceClient(httpClient, h.base),
		circusv1connect.NewMachineServiceClient(httpClient, h.base), "Gateway", worker.Identity.ID)
	projects := circusv1connect.NewProjectServiceClient(httpClient, h.base)
	const workRoot = "/project/nested"
	created, err := projects.CreateProject(ctx, connect.NewRequest(&pb.CreateProjectRequest{
		Name: "Project", Locations: []*pb.Project_Location{{Device: "box", Path: workRoot}},
	}))
	if err != nil {
		t.Fatal(err)
	}
	project := created.Msg.GetProject()
	enableLedger := kind == store.LedgerKind
	_, err = projects.UpdateProject(ctx, connect.NewRequest(&pb.UpdateProjectRequest{
		ProjectId: project.GetProjectId(), LedgerAndIssues: &enableLedger,
	}))
	if err != nil {
		t.Fatal(err)
	}
	providertest.Report(ctx, t, db, owner, worker.Identity.ID, providerID, providertest.Model)
	disconnectCatalog := h.attachModelCatalog(t, ctx, worker.Identity.ID, worker.Token)
	api := circusv1connect.NewSessionServiceClient(httpClient, h.base)
	makeSession := func(request string) *pb.Session {
		t.Helper()
		out, err := api.CreateSession(ctx, connect.NewRequest(&pb.CreateSessionRequest{ProjectId: project.GetProjectId(),
			ClientRequestId: request, Config: providertest.Config()}))
		if err != nil {
			t.Fatal(err)
		}
		return out.Msg.GetSession()
	}
	first, second := makeSession("first"), makeSession("second")
	disconnectCatalog()
	for _, s := range []*pb.Session{first, second} {
		var last store.SessionLedger
		var lookupErr error
		t.Cleanup(func() {
			if t.Failed() {
				t.Logf("last %s snapshot state: %+v (%v)", kind, last, lookupErr)
			}
		})
		wait.For(t, func() bool {
			l, err := db.GetSessionLedger(ctx, s.GetSessionId(), kind)
			if !errors.Is(err, context.DeadlineExceeded) {
				last, lookupErr = l, err
			}
			return lookupErr == nil && last.State == store.SessionLedgerReady && last.BaseCommit == ""
		})
	}
	type launch struct{ id, path string }
	launches := make(chan launch, 4)
	wctx, cancel := context.WithCancel(t.Context())
	done := make(chan error, 1)
	go func() {
		done <- fakeworker.Run(wctx, fakeworker.Options{URL: h.base, Credential: credfile.File{Role: credfile.RoleWorker,
			PrincipalID: worker.Identity.ID, Token: worker.Token}, Logger: slog.New(slog.DiscardHandler),
			AgentOps: func(id string, lease *pb.SessionReply_Lease, _ fakeworker.AgentRequester, _ func(context.Context) error) {
				if enableLedger {
					launches <- launch{id, lease.GetLedgerPath()}
				}
			},
			LaunchEnv: func(id string, reply *pb.SessionReply) {
				if kind == store.MemoryKind {
					launches <- launch{id, reply.GetLaunchEnv().GetMemoryPath()}
				}
			}})
	}()
	t.Cleanup(func() { cancel(); <-done })
	send := func(s *pb.Session, text string) {
		t.Helper()
		_, err := api.SendMessage(ctx, connect.NewRequest(&pb.SendMessageRequest{SessionId: s.GetSessionId(),
			ClientMsgId: "turn", Text: text}))
		if err != nil {
			t.Fatal(err)
		}
	}
	awaitLaunch := func(s *pb.Session) {
		t.Helper()
		select {
		case got := <-launches:
			want := path.Join(workRoot, ".circus", s.GetName(), kind.String())
			if got.id != s.GetSessionId() || got.path != want {
				t.Fatalf("launch %+v, want session %s at %s", got, s.GetSessionId(), want)
			}
		case <-ctx.Done():
			t.Fatal("fake worker did not launch")
		}
	}
	local, label, category := "Topic.md", "Topic.md", "memory_synced"
	data := "Remember this.\n"
	if enableLedger {
		local, label, category = "D?a-Topic.md", "D0 Topic", "ledger_synced"
		data = "---\nnumber: D?a\ntitle: Topic\n---\n\nRemember this.\n"
	}
	fake.mu.Lock()
	fake.edits[snapshotKey{first.GetSessionId(), kind}] = []*pb.CollectLedgerResult_Change{
		{Path: local, Change: &pb.CollectLedgerResult_Change_Content{Content: data}},
	}
	fake.sleepSnapshot = snapshotKey{second.GetSessionId(), kind}
	fake.mu.Unlock()
	send(first, "publish")
	awaitLaunch(first)
	if enableLedger {
		var id string
		wait.For(t, func() bool {
			l, err := db.GetSessionLedger(ctx, first.GetSessionId(), kind)
			id = l.ChangesetID
			return err == nil && id != "" && !l.CollectionDue()
		})
		_, err := circusv1connect.NewLedgerServiceClient(httpClient, h.base).MergeSessionLedger(ctx,
			connect.NewRequest(&pb.MergeSessionLedgerRequest{SessionId: first.GetSessionId(), ExpectedChangesetId: id}))
		if err != nil {
			t.Fatal(err)
		}
	}

	select {
	case <-fake.syncEntered:
	case <-ctx.Done():
		t.Fatal("idle snapshot was not scheduled")
	}
	send(second, "read synced snapshot")
	awaitLaunch(second)
	pending, err := db.PendingSessionInputs(ctx, second.GetSessionId())
	if err != nil || !pending {
		t.Fatalf("the user input escaped while installation was blocked: pending=%v, %v", pending, err)
	}
	close(fake.resumeSync)

	wait.For(t, func() bool {
		l, err := db.GetSessionLedger(ctx, second.GetSessionId(), kind)
		if err != nil || l.ViewCommit == "" || l.Pending != "" {
			return false
		}
		page, err := db.ReadEvents(ctx, store.EventFilter{SessionID: second.GetSessionId(), Limit: store.MaxPageSize,
			MaxBytes: store.MaxTranscriptPageBytes})
		if err != nil {
			return false
		}
		var noteAt, inputAt int64
		for _, event := range page.Events {
			payload := string(event.Payload)
			if event.Kind != "USER" {
				continue
			}
			if strings.Contains(payload, category) && strings.Contains(payload, "added "+label+" ("+first.GetName()+")") {
				noteAt = event.Seq
			}
			if strings.Contains(payload, "read synced snapshot") {
				inputAt = event.Seq
			}
		}
		return noteAt != 0 && inputAt > noteAt
	})
}

type snapshotKey struct {
	sessionID string
	kind      store.RepositoryKind
}

func keyForSnapshot(loc *pb.SnapshotLocator) snapshotKey {
	return snapshotKey{loc.GetSessionId(), store.RepositoryKind(loc.GetKind())}
}

type syncDaemonFixture struct {
	mu                      sync.Mutex
	edits                   map[snapshotKey][]*pb.CollectLedgerResult_Change
	sleepSnapshot           snapshotKey
	syncEntered, resumeSync chan struct{}
}

func serveSnapshotFixture(t *testing.T, daemon *wire.Link, kind store.RepositoryKind) *syncDaemonFixture {
	t.Helper()
	ctx, cancel := context.WithCancel(t.Context())
	fake := &syncDaemonFixture{edits: make(map[snapshotKey][]*pb.CollectLedgerResult_Change), syncEntered: make(chan struct{}),
		resumeSync: make(chan struct{})}
	done := make(chan struct{})
	t.Cleanup(func() { cancel(); <-done })
	go func() {
		defer close(done)
		locators := make(map[snapshotKey]*pb.SnapshotLocator)
		bases := make(map[snapshotKey]string)
		for {
			msg, err := daemon.Receive(ctx)
			if err != nil {
				return
			}
			call := msg.(*pb.DaemonDownlink).GetDispatchCall().GetCall()
			if call == nil {
				continue
			}
			res := &pb.DeviceResult{CallId: call.GetCallId(), Output: &pb.ToolOutput{}}
			var loc *pb.SnapshotLocator
			switch in := call.GetTool().(type) {
			case *pb.DeviceCall_PrepareLedger:
				loc = in.PrepareLedger.GetLocator()
				id := keyForSnapshot(loc)
				locators[id] = loc
				bases[id] = in.PrepareLedger.GetBaseCommit()
				if bases[id] != ledger.EmptyTreeID || !in.PrepareLedger.GetLast() {
					t.Error("expected one prepare chunk for the empty repository")
				}
				res.Detail = &pb.DeviceResult_PrepareLedger{PrepareLedger: &pb.PrepareLedgerResult{
					Outcome: pb.PrepareLedgerResult_OUTCOME_READY, Path: path.Join(loc.GetWorkRoot(), ".circus", loc.GetSessionName(), id.kind.String())}}
			case *pb.DeviceCall_CollectLedger:
				loc = in.CollectLedger.GetLocator()
				id := keyForSnapshot(loc)
				out := &pb.CollectLedgerResult{Outcome: pb.CollectLedgerResult_OUTCOME_COLLECTED, CurrentBaseCommit: bases[id]}
				fake.mu.Lock()
				out.Changes = fake.edits[id]
				fake.mu.Unlock()
				res.Detail = &pb.DeviceResult_CollectLedger{CollectLedger: out}
			case *pb.DeviceCall_RebaseLedger:
				loc = in.RebaseLedger.GetLocator()
				id := keyForSnapshot(loc)
				fake.mu.Lock()
				pause := fake.sleepSnapshot == id
				if pause {
					fake.sleepSnapshot = snapshotKey{}
				}
				delete(fake.edits, id)
				fake.mu.Unlock()
				if pause {
					close(fake.syncEntered)
					select {
					case <-fake.resumeSync:
					case <-ctx.Done():
						return
					}
				}
				bases[id] = in.RebaseLedger.GetBaseCommit()
				res.Detail = &pb.DeviceResult_RebaseLedger{RebaseLedger: &pb.RebaseLedgerResult{
					Outcome: pb.RebaseLedgerResult_OUTCOME_REBASED, CurrentBaseCommit: in.RebaseLedger.GetBaseCommit()}}
			case *pb.DeviceCall_ProjectContext:
				res.Detail = &pb.DeviceResult_ProjectContext{ProjectContext: &pb.ProjectContextResult{}}
			default:
				t.Errorf("unexpected fixture call %T", in)
			}
			if loc != nil {
				id := keyForSnapshot(loc)
				if (id.kind != kind && id.kind != store.MemoryKind) ||
					call.GetSessionId() != store.LedgerSnapshotSessionPrefix+id.sessionID || !proto.Equal(loc, locators[id]) {
					t.Errorf("invalid or changed snapshot locator %v", loc)
				}
			}
			if err := daemon.Send(ctx, &pb.DaemonUplink{Payload: &pb.DaemonUplink_Result{Result: res}}); err != nil {
				return
			}
		}
	}()
	return fake
}
