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

func TestMemorySnapshotAcrossFakeWorkerTurns(t *testing.T) {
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
	serveMemorySnapshotFixture(t, daemon)
	workerToken, _, err := auth.CreateEnrollToken(ctx, db, owner, store.KindWorker, time.Hour, time.Now())
	if err != nil {
		t.Fatal(err)
	}
	worker, err := auth.Enroll(ctx, db, auth.EnrollRequest{Token: workerToken, Kind: store.KindWorker, Name: "writer", MachineID: "m2"}, time.Now())
	if err != nil {
		t.Fatal(err)
	}
	providertest.Use(ctx, t, circusv1connect.NewProviderServiceClient(httpClient, h.base),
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
	for _, s := range []*pb.Session{first, second} {
		var last store.SessionLedger
		var lookupErr error
		t.Cleanup(func() {
			if t.Failed() {
				t.Logf("last memory snapshot state: %+v (%v)", last, lookupErr)
			}
		})
		wait.For(t, func() bool {
			l, err := db.GetSessionLedger(ctx, s.GetSessionId(), store.MemoryKind)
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
			LaunchEnv: func(id string, reply *pb.SessionReply) { launches <- launch{id, reply.GetLaunchEnv().GetMemoryPath()} }})
	}()
	t.Cleanup(func() { cancel(); <-done })
	turn := func(s *pb.Session) {
		t.Helper()
		_, err := api.SendMessage(ctx, connect.NewRequest(&pb.SendMessageRequest{SessionId: s.GetSessionId(),
			ClientMsgId: "turn", Text: "hello"}))
		if err != nil {
			t.Fatal(err)
		}
		select {
		case got := <-launches:
			if want := path.Join(workRoot, ".circus", s.GetName(), "memory"); got.id != s.GetSessionId() || got.path != want {
				t.Fatalf("launch path %+v, want %s for %s", got, want, s.GetSessionId())
			}
		case <-ctx.Done():
			t.Fatal("fake worker did not launch")
		}
	}
	turn(first)
	memory := circusv1connect.NewMemoryServiceClient(httpClient, h.base)
	wait.For(t, func() bool {
		l, err := db.GetSessionLedger(ctx, first.GetSessionId(), store.MemoryKind)
		return err == nil && l.BaseCommit != "" && l.Pending == "" && !l.CollectionDue()
	})
	turn(second)
	wait.For(t, func() bool {
		l, err := db.GetSessionLedger(ctx, second.GetSessionId(), store.MemoryKind)
		return err == nil && l.ChangesetID != "" && !l.CollectionDue()
	})
	history, err := memory.ListMemoryHistory(ctx, connect.NewRequest(&pb.ListMemoryHistoryRequest{ProjectId: project.GetProjectId()}))
	if err != nil || len(history.Msg.GetCommits()) != 1 || history.Msg.GetCommits()[0].GetSessionId() != first.GetSessionId() {
		t.Fatalf("memory history: %v %v", history, err)
	}
}

func serveMemorySnapshotFixture(t *testing.T, daemon *wire.Link) {
	t.Helper()
	ctx, cancel := context.WithCancel(t.Context())
	done := make(chan struct{})
	t.Cleanup(func() { cancel(); <-done })
	go func() {
		defer close(done)
		locators := make(map[string]*pb.SnapshotLocator)
		bases := make(map[string]string)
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
				id := loc.GetSessionId()
				locators[id] = loc
				bases[id] = in.PrepareLedger.GetBaseCommit()
				if bases[id] != ledger.EmptyTreeID || len(in.PrepareLedger.GetFiles()) != 0 || !in.PrepareLedger.GetLast() {
					t.Error("expected one empty memory prepare chunk")
				}
				res.Detail = &pb.DeviceResult_PrepareLedger{PrepareLedger: &pb.PrepareLedgerResult{
					Outcome: pb.PrepareLedgerResult_OUTCOME_READY, Path: path.Join(loc.GetWorkRoot(), ".circus", loc.GetSessionName(), "memory")}}
			case *pb.DeviceCall_CollectLedger:
				loc = in.CollectLedger.GetLocator()
				out := &pb.CollectLedgerResult{Outcome: pb.CollectLedgerResult_OUTCOME_COLLECTED, CurrentBaseCommit: bases[loc.GetSessionId()]}
				if out.CurrentBaseCommit == ledger.EmptyTreeID {
					out.Changes = []*pb.CollectLedgerResult_Change{{Path: loc.GetSessionName() + ".md",
						Change: &pb.CollectLedgerResult_Change_Content{Content: "Remember this.\n"}}}
				}
				res.Detail = &pb.DeviceResult_CollectLedger{CollectLedger: out}
			case *pb.DeviceCall_RebaseLedger:
				loc = in.RebaseLedger.GetLocator()
				bases[loc.GetSessionId()] = in.RebaseLedger.GetBaseCommit()
				res.Detail = &pb.DeviceResult_RebaseLedger{RebaseLedger: &pb.RebaseLedgerResult{
					Outcome: pb.RebaseLedgerResult_OUTCOME_REBASED, CurrentBaseCommit: in.RebaseLedger.GetBaseCommit()}}
			case *pb.DeviceCall_ProjectContext:
				res.Detail = &pb.DeviceResult_ProjectContext{ProjectContext: &pb.ProjectContextResult{}}
			default:
				t.Errorf("unexpected fixture call %T", in)
			}
			if loc != nil && (loc.GetKind() != pb.RepositoryKind_REPOSITORY_KIND_MEMORY ||
				call.GetSessionId() != store.LedgerSnapshotSessionPrefix+loc.GetSessionId() || !proto.Equal(loc, locators[loc.GetSessionId()])) {
				t.Errorf("invalid or changed snapshot locator %v", loc)
			}
			if err := daemon.Send(ctx, &pb.DaemonUplink{Payload: &pb.DaemonUplink_Result{Result: res}}); err != nil {
				return
			}
		}
	}()
}
