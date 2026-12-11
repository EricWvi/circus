package webapi_test

import (
	"context"
	"fmt"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"slices"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"connectrpc.com/connect"
	pb "github.com/EricWvi/circus/gen/go/circus/v1"
	"github.com/EricWvi/circus/gen/go/circus/v1/circusv1connect"
	"github.com/EricWvi/circus/internal/controlplane/webapi"
	"github.com/EricWvi/circus/internal/ledger"
	"github.com/EricWvi/circus/internal/store"
)

func memoryRepository(t *testing.T, cfg *webapi.Config) *ledger.Manager {
	t.Helper()
	memory, err := ledger.NewRepository(filepath.Join(t.TempDir(), "memory.db"), cfg.Store, store.MemoryKind, nil, nil)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = memory.Close(context.Background()) })
	cfg.Memory = memory
	return memory
}

func TestMemoryAPIAndChangesetKindIsolation(t *testing.T) {
	h, owner := newHarness(t, withWorkers, func(cfg *webapi.Config) { memoryRepository(t, cfg) })
	ctx := t.Context()
	project := owner.mustCreate(t, "Memory")
	otherProject := owner.mustCreate(t, "Other")
	worker := h.worker(t, h.owner.ID, "opener", false)
	integrator := h.worker(t, h.owner.ID, "integrator", true)
	const memoryKind = pb.RepositoryKind_REPOSITORY_KIND_MEMORY
	const ledgerKind = pb.RepositoryKind_REPOSITORY_KIND_LEDGER
	_, err := worker.OpenChangeset(ctx, connect.NewRequest(&pb.OpenChangesetRequest{Project: project.GetProjectId()}))
	wantCode(t, err, connect.CodeInvalidArgument)
	_, err = integrator.OpenChangeset(ctx, connect.NewRequest(&pb.OpenChangesetRequest{Project: project.GetProjectId(), Kind: ledgerKind}))
	wantLedgerOff(t, err)

	open := func() string {
		t.Helper()
		out, err := worker.OpenChangeset(ctx, connect.NewRequest(&pb.OpenChangesetRequest{Project: project.GetProjectId(), Kind: memoryKind}))
		if err != nil || out.Msg.GetChangeset().GetKind() != memoryKind {
			t.Fatalf("open memory: %v %v", out, err)
		}
		return out.Msg.GetChangeset().GetChangesetId()
	}
	check := func(id string, changes ...*pb.FileChange) {
		t.Helper()
		out, err := worker.CheckChangeset(ctx, connect.NewRequest(&pb.CheckChangesetRequest{ChangesetId: id, Changes: changes}))
		if err != nil || len(out.Msg.GetProblems()) != 0 {
			t.Fatalf("check memory: %v %v", out, err)
		}
	}
	merge := func(client circusv1connect.LedgerChangesetServiceClient, id string) string {
		t.Helper()
		out, err := client.MergeChangeset(ctx, connect.NewRequest(&pb.MergeChangesetRequest{ChangesetId: id}))
		if err != nil || len(out.Msg.GetNumbers()) != 0 {
			t.Fatalf("merge memory: %v %v", out, err)
		}
		return out.Msg.GetChangeset().GetMergedCommit()
	}
	first, behind := open(), open()
	check(first, content("MEMORY.md", "---\nname: Index\n---\nOverview"))
	head := merge(worker, first)
	kind := ledgerKind
	_, err = integrator.CheckChangeset(ctx, connect.NewRequest(&pb.CheckChangesetRequest{ChangesetId: behind, Kind: &kind}))
	wantCode(t, err, connect.CodeNotFound)
	check(behind, content("Topic.md", "Topic"))
	_, err = worker.MergeChangeset(ctx, connect.NewRequest(&pb.MergeChangesetRequest{ChangesetId: behind}))
	wantIntegratorRequired(t, err)
	head2 := merge(integrator, behind)
	exported, err := worker.ReadMainLine(ctx, connect.NewRequest(&pb.ReadMainLineRequest{Project: project.GetProjectId(), Kind: memoryKind}))
	if err != nil || exported.Msg.GetCommit() != head2 || len(exported.Msg.GetFiles()) != 2 ||
		exported.Msg.GetFiles()[0].GetPath() != "MEMORY.md" || exported.Msg.GetFiles()[1].GetPath() != "Topic.md" {
		t.Fatalf("memory main line: %v %v", exported, err)
	}

	toggle, err := owner.projects.UpdateProject(ctx, connect.NewRequest(&pb.UpdateProjectRequest{
		ProjectId: project.GetProjectId(), AutoMemory: new(false),
	}))
	if err != nil || toggle.Msg.GetProject().AutoMemory == nil || toggle.Msg.GetProject().GetAutoMemory() {
		t.Fatalf("auto memory update: %v %v", toggle, err)
	}
	api := circusv1connect.NewMemoryServiceClient(owner.http, h.server.URL)
	files, err := api.ListMemoryFiles(ctx, connect.NewRequest(&pb.ListMemoryFilesRequest{ProjectId: project.GetProjectId()}))
	if err != nil || files.Msg.GetHeadCommit() != head2 || len(files.Msg.GetFiles()) != 2 ||
		files.Msg.GetFiles()[0].GetPath() != "MEMORY.md" || files.Msg.GetFiles()[0].GetName() != "Index" ||
		files.Msg.GetFiles()[0].GetSessionName() != "" || files.Msg.GetFiles()[0].GetSessionId() != "" {
		t.Fatalf("file list with settings off: %v %v", files, err)
	}
	_, err = api.GetMemoryFile(ctx, connect.NewRequest(&pb.GetMemoryFileRequest{ProjectId: project.GetProjectId(), Path: "Topic.md", Commit: head}))
	wantCode(t, err, connect.CodeNotFound)
	_, err = api.GetMemoryFile(ctx, connect.NewRequest(&pb.GetMemoryFileRequest{ProjectId: project.GetProjectId(), Path: "MEMORY.md",
		Commit: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"}))
	wantCode(t, err, connect.CodeNotFound)
	_, err = api.GetMemoryFile(ctx, connect.NewRequest(&pb.GetMemoryFileRequest{ProjectId: project.GetProjectId(), Path: "bad/path.md"}))
	wantCode(t, err, connect.CodeInvalidArgument)

	page, err := api.ListMemoryHistory(ctx, connect.NewRequest(&pb.ListMemoryHistoryRequest{ProjectId: project.GetProjectId(), PageSize: 1}))
	if err != nil || len(page.Msg.GetCommits()) != 1 || page.Msg.GetNextPageToken() == "" ||
		(!slices.Equal(page.Msg.GetCommits()[0].GetChangedPaths(), []string{"Topic.md"}) ||
			page.Msg.GetCommits()[0].GetSessionId() != "" || page.Msg.GetCommits()[0].GetSessionName() != "") {
		t.Fatalf("first page: %v %v", page, err)
	}
	next := page.Msg.GetNextPageToken()
	_, err = api.ListMemoryHistory(ctx, connect.NewRequest(&pb.ListMemoryHistoryRequest{ProjectId: otherProject.GetProjectId(), PageToken: next}))
	wantCode(t, err, connect.CodeInvalidArgument)
	third := open()
	check(third, deleted("Topic.md"))
	merge(worker, third)
	page, err = api.ListMemoryHistory(ctx, connect.NewRequest(&pb.ListMemoryHistoryRequest{ProjectId: project.GetProjectId(), PageToken: next}))
	if err != nil || len(page.Msg.GetCommits()) != 1 || page.Msg.GetCommits()[0].GetCommit() != head || page.Msg.GetNextPageToken() != "" {
		t.Fatalf("pinned page: %v %v", page, err)
	}
	other := h.signIn(t, "other", "other@example.com")
	_, err = circusv1connect.NewMemoryServiceClient(other.http, h.server.URL).ListMemoryFiles(ctx,
		connect.NewRequest(&pb.ListMemoryFilesRequest{ProjectId: project.GetProjectId()}))
	wantCode(t, err, connect.CodeNotFound)
	req := connect.NewRequest(&pb.ListMemoryFilesRequest{ProjectId: project.GetProjectId()})
	req.Header().Set("Origin", "https://elsewhere.invalid")
	_, err = api.ListMemoryFiles(ctx, req)
	wantCode(t, err, connect.CodePermissionDenied)
}

type memorySessionReadCounter struct {
	store.Store
	reads atomic.Int32
}

func (s *memorySessionReadCounter) GetSessions(ctx context.Context, ids []string, now int64) ([]store.Session, error) {
	s.reads.Add(1)
	return s.Store.GetSessions(ctx, ids, now)
}

func TestMemorySessionNamesUseOneReadPerPage(t *testing.T) {
	var repo *ledger.Manager
	var counted *memorySessionReadCounter
	h, owner := newHarness(t, func(cfg *webapi.Config) {
		repo = memoryRepository(t, cfg)
		counted = &memorySessionReadCounter{Store: cfg.Store}
		cfg.Store = counted
	})
	ctx := t.Context()
	h.device(t, "d1", "box", "linux")
	project := owner.mustCreate(t, "Memory", loc("box", "/work")).GetProjectId()
	h.addSessionCatalog(t)
	active, deleted := owner.mustSession(t, project), owner.mustSession(t, project)
	merge := func(session *pb.Session, id, base string, paths ...string) string {
		t.Helper()
		var changes []ledger.SnapshotChange
		for _, p := range paths {
			changes = append(changes, ledger.SnapshotChange{Path: p, Content: []byte("remember")})
		}
		if _, err := repo.CheckSessionChangeset(ctx, ledger.SessionCheck{ProjectID: project, SessionID: session.GetSessionId(),
			NewChangesetID: id, ViewBase: base, SnapshotBase: base, Changes: changes}); err != nil {
			t.Fatal(err)
		}
		c, err := repo.MergeChangeset(ctx, id, ledger.MergeOptions{Author: "integrator"})
		if err != nil {
			t.Fatal(err)
		}
		return c.Merge.Commit
	}
	base := merge(active, "active-memory", "", "MEMORY.md", "Topic.md")
	merge(deleted, "deleted-memory", base, "Kept.md")
	now := h.clock.Load()
	if err := h.st.MarkSessionDeleting(ctx, deleted.GetSessionId(), now); err != nil {
		t.Fatal(err)
	}
	if err := h.st.DeleteSession(ctx, deleted.GetSessionId(), now); err != nil {
		t.Fatal(err)
	}
	checkOrigin := func(file string, id, name string) {
		t.Helper()
		want := active
		wantName := active.GetName()
		if file == "Kept.md" {
			want, wantName = deleted, ""
		}
		if id != want.GetSessionId() || name != wantName {
			t.Fatalf("%s origin = (%q, %q), want (%q, %q)", file, id, name, want.GetSessionId(), wantName)
		}
	}
	api := circusv1connect.NewMemoryServiceClient(owner.http, h.server.URL)
	before := counted.reads.Load()
	files, err := api.ListMemoryFiles(ctx, connect.NewRequest(&pb.ListMemoryFilesRequest{ProjectId: project}))
	if err != nil || len(files.Msg.GetFiles()) != 3 {
		t.Fatalf("memory files: %v %v", files, err)
	}
	for _, f := range files.Msg.GetFiles() {
		checkOrigin(f.GetPath(), f.GetSessionId(), f.GetSessionName())
	}
	if reads := counted.reads.Load() - before; reads != 1 {
		t.Fatalf("file list used %d session reads, want one", reads)
	}
	token := ""
	for _, file := range []string{"Kept.md", "MEMORY.md"} {
		before = counted.reads.Load()
		page, err := api.ListMemoryHistory(ctx, connect.NewRequest(&pb.ListMemoryHistoryRequest{
			ProjectId: project, PageSize: 1, PageToken: token,
		}))
		if err != nil || len(page.Msg.GetCommits()) != 1 {
			t.Fatalf("memory history page: %v %v", page, err)
		}
		c := page.Msg.GetCommits()[0]
		checkOrigin(file, c.GetSessionId(), c.GetSessionName())
		if reads := counted.reads.Load() - before; reads != 1 {
			t.Fatalf("history page used %d session reads, want one", reads)
		}
		token = page.Msg.GetNextPageToken()
	}
	if token != "" {
		t.Fatal("unexpected third history page")
	}
}

type pausedMemoryResponse struct {
	*httptest.ResponseRecorder
	writing chan<- struct{}
	resume  <-chan struct{}
}

func (w pausedMemoryResponse) Write(p []byte) (int, error) {
	w.writing <- struct{}{}
	<-w.resume
	return w.ResponseRecorder.Write(p)
}

func TestMemoryReadSlotHeldThroughResponseWrite(t *testing.T) {
	h, owner := newHarness(t)
	project := owner.mustCreate(t, "Memory")
	writing, resume, done := make(chan struct{}, 2), make(chan struct{}), make(chan struct{}, 2)
	defer func() {
		if resume != nil {
			close(resume)
		}
	}()
	request := func() *http.Request {
		r := httptest.NewRequest("POST", h.server.URL+circusv1connect.MemoryServiceListMemoryFilesProcedure,
			strings.NewReader(fmt.Sprintf(`{"projectId":%q}`, project.GetProjectId())))
		for _, cookie := range owner.http.Jar.Cookies(r.URL) {
			r.AddCookie(cookie)
		}
		r.Header.Set("Content-Type", "application/json")
		r.Header.Set("Connect-Protocol-Version", "1")
		r.Header.Set("Origin", h.server.URL)
		return r
	}
	for range 2 {
		w := pausedMemoryResponse{httptest.NewRecorder(), writing, resume}
		go func() {
			h.server.Config.Handler.ServeHTTP(w, request())
			done <- struct{}{}
		}()
	}
	for range 2 {
		select {
		case <-writing:
		case <-time.After(5 * time.Second):
			t.Fatal("responses did not reach Write")
		}
	}
	api := circusv1connect.NewMemoryServiceClient(owner.http, h.server.URL)
	req := func() *connect.Request[pb.ListMemoryFilesRequest] {
		return connect.NewRequest(&pb.ListMemoryFilesRequest{ProjectId: project.GetProjectId()})
	}
	_, err := api.ListMemoryFiles(t.Context(), req())
	wantCode(t, err, connect.CodeResourceExhausted)
	close(resume)
	resume = nil
	for range 2 {
		<-done
	}
	if _, err := api.ListMemoryFiles(t.Context(), req()); err != nil {
		t.Fatalf("slots were not released after writing responses: %v", err)
	}
}
