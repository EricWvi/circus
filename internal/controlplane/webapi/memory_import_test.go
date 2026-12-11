package webapi_test

import (
	"context"
	"errors"
	"fmt"
	"path/filepath"
	"slices"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"connectrpc.com/connect"
	pb "github.com/EricWvi/circus/gen/go/circus/v1"
	"github.com/EricWvi/circus/gen/go/circus/v1/circusv1connect"
	"github.com/EricWvi/circus/internal/controlplane/gateway"
	"github.com/EricWvi/circus/internal/controlplane/webapi"
	"github.com/EricWvi/circus/internal/ledger"
	"github.com/EricWvi/circus/internal/memoryfmt"
	"github.com/EricWvi/circus/internal/store"
	"github.com/go-git/go-git/v5"
	"github.com/go-git/go-git/v5/plumbing"
	"google.golang.org/protobuf/proto"
)

const importNativeDir = "/home/daemon/.claude/projects/-project\nnative/memory"

func testNativeScan(files ...*pb.ScanNativeMemoryResult_File) *pb.ScanNativeMemoryResult {
	return &pb.ScanNativeMemoryResult{Outcome: &pb.ScanNativeMemoryResult_Scan_{
		Scan: &pb.ScanNativeMemoryResult_Scan{NativeDir: importNativeDir, Files: files},
	}}
}

func TestMemoryImportRPCs(t *testing.T) {
	repoRoot := t.TempDir()
	var source atomic.Pointer[webapi.ScanNativeMemoryFunc]
	var memory *ledger.Manager
	type advance struct {
		id   string
		kind store.RepositoryKind
		head string
	}
	advances := make(chan advance, 8)
	h, owner := newHarness(t, func(cfg *webapi.Config) {
		var err error
		memory, err = ledger.NewRepository(filepath.Join(repoRoot, "memory.db"), cfg.Store, store.MemoryKind, nil, nil)
		workspaceCheck(t, err)
		t.Cleanup(func() { _ = memory.Close(context.Background()) })
		cfg.Memory = memory
		cfg.ScanNativeMemory = func(ctx context.Context, user, device, path string) (*pb.ScanNativeMemoryResult, error) {
			return (*source.Load())(ctx, user, device, path)
		}
		memory.OnMainLineAdvanced(func(_ context.Context, id string, kind store.RepositoryKind, head string) {
			advances <- advance{id, kind, head}
		})
	})
	ctx := t.Context()
	h.device(t, "import-device", "desk", "linux")
	h.setOnline("import-device", true)
	assertAdvance := func(t *testing.T, project, head string) {
		t.Helper()
		select {
		case got := <-advances:
			if got != (advance{project, store.MemoryKind, head}) {
				t.Fatalf("main-line notification = %v", got)
			}
		default:
			t.Fatal("missing main-line notification")
		}
	}
	rpc := circusv1connect.NewMemoryServiceClient(owner.http, h.server.URL)
	newProject := func(t *testing.T) (project, location string) {
		t.Helper()
		p := owner.mustCreate(t, strings.ReplaceAll(t.Name(), "/", " "), &pb.Project_Location{Device: "desk", Path: "/project"})
		return p.GetProjectId(), p.GetLocations()[0].GetLocationId()
	}
	setSource := func(files ...*pb.ScanNativeMemoryResult_File) {
		source.Store(new(webapi.ScanNativeMemoryFunc(func(_ context.Context, user, device, path string) (*pb.ScanNativeMemoryResult, error) {
			if user != h.owner.ID || device != "import-device" || path != "/project" {
				return nil, fmt.Errorf("unexpected scan target %q %q %q", user, device, path)
			}
			return testNativeScan(files...), nil
		})))
	}
	previewRequest := func(project, location string) (*connect.Response[pb.PreviewMemoryImportResponse], error) {
		return rpc.PreviewMemoryImport(ctx, connect.NewRequest(&pb.PreviewMemoryImportRequest{ProjectId: project, LocationId: location}))
	}
	preview := func(t *testing.T, project, location string) *pb.PreviewMemoryImportResponse_Preview {
		t.Helper()
		out, err := previewRequest(project, location)
		if err != nil || out.Msg.GetPreview() == nil {
			t.Fatalf("preview = %v, %v", out, err)
		}
		return out.Msg.GetPreview()
	}
	importRequest := func(t *testing.T, project, location string, p *pb.PreviewMemoryImportResponse_Preview) *pb.ImportMemoryResponse {
		t.Helper()
		out, err := rpc.ImportMemory(ctx, connect.NewRequest(&pb.ImportMemoryRequest{ProjectId: project, LocationId: location,
			ExpectedHeadCommit: p.GetHeadCommit(), ExpectedFingerprint: p.GetFingerprint()}))
		if err != nil {
			t.Fatal(err)
		}
		return out.Msg
	}
	putIndex := func(t *testing.T, project, body string) string {
		t.Helper()
		head, err := memory.CommitMemory(ctx, project, []memoryfmt.File{{Name: memoryfmt.Index, Content: []byte(body)}},
			ledger.CommitOptions{Author: "test", Message: "Seed index"})
		if err != nil {
			t.Fatal(err)
		}
		assertAdvance(t, project, head)
		return head
	}
	assertHead := func(t *testing.T, project, want string) {
		t.Helper()
		head, err := memory.Head(ctx, project)
		if err != nil || head != want {
			t.Fatalf("head = %q, %v; want %q", head, err, want)
		}
	}
	topic := &pb.ScanNativeMemoryResult_File{Name: "topic.md", Content: []byte("topic\r\n")}
	for _, tc := range []struct {
		name      string
		useNative bool
	}{
		{name: "retain index"},
		{name: "replace index", useNative: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			project, location := newProject(t)
			head := putIndex(t, project, "# Seed\r\n")
			files := []*pb.ScanNativeMemoryResult_File{topic}
			expectedIndex := "# Seed\r\n"
			if tc.useNative {
				expectedIndex = "# Native\n- [Topic](topic.md)\n"
				files = append(files, &pb.ScanNativeMemoryResult_File{Name: memoryfmt.Index, Content: []byte(expectedIndex)})
			} else {
				files = append(files, &pb.ScanNativeMemoryResult_File{Name: "memory.md", Content: []byte("collision")})
			}
			setSource(files...)
			p := preview(t, project, location)
			if !p.GetMemoryEmpty() || p.GetHeadCommit() != head || p.GetLocationId() != location ||
				p.GetLocationPath() != "/project" || p.GetDevice() != "desk" || p.GetNativeDir() != importNativeDir {
				t.Fatalf("preview = %v", p)
			}
			if tc.useNative && (len(p.GetFiles()) != 2 || p.GetFiles()[0].GetName() != memoryfmt.Index) ||
				!tc.useNative && (len(p.GetFiles()) != 1 || len(p.GetSkipped()) != 1 ||
					p.GetSkipped()[0].GetReason() != pb.NativeMemorySkippedFile_REASON_CASE_COLLISION) {
				t.Fatalf("preview files and skips = %v", p)
			}
			res := importRequest(t, project, location, p)
			if res.GetCommit() == "" {
				t.Fatalf("import = %v", res)
			}
			repo, err := git.PlainOpen(filepath.Join(repoRoot, "memory", project+".git"))
			workspaceCheck(t, err)
			commit, err := repo.CommitObject(plumbing.NewHash(res.GetCommit()))
			workspaceCheck(t, err)
			first, trailer, _ := strings.Cut(commit.Message, "\n\n")
			if commit.Author.Name != h.owner.DisplayName || commit.Author.Email != "ledger@circus.invalid" ||
				first != "Import project memory from \"desk\" at "+fmt.Sprintf("%q", importNativeDir) ||
				trailer != "Circus-Memory-Import: true\n" {
				t.Fatalf("import Git metadata = %v, %q", commit.Author, commit.Message)
			}
			assertAdvance(t, project, res.GetCommit())
			_, stored, err := memory.ListMemoryFiles(ctx, project)
			if err != nil || len(stored) != 2 || stored[0].Path != memoryfmt.Index || stored[1].Path != topic.GetName() {
				t.Fatalf("imported files = %v, %v", stored, err)
			}
			pathContent := map[string]string{memoryfmt.Index: expectedIndex, topic.GetName(): string(topic.GetContent())}
			for path, expected := range pathContent {
				commit, data, err := memory.GetMemoryFile(ctx, project, path, "")
				if err != nil || commit != res.GetCommit() || string(data) != expected {
					t.Fatalf("imported %s = %q at %s, %v", path, data, commit, err)
				}
			}
			p = preview(t, project, location)
			res = importRequest(t, project, location, p)
			if res.GetFailure().GetCode() != pb.MemoryImportFailure_CODE_MEMORY_NOT_EMPTY {
				t.Fatalf("repeat import = %v", res)
			}
			assertHead(t, project, p.GetHeadCommit())
		})
	}

	t.Run("location identity", func(t *testing.T) {
		h.device(t, "other-device", "other", "linux")
		p := owner.mustCreate(t, "Location identity", &pb.Project_Location{Device: "desk", Path: "/one"},
			&pb.Project_Location{Device: "other", Path: "/two"})
		before := p.GetLocations()
		edited, err := owner.update(t, &pb.UpdateProjectRequest{ProjectId: p.GetProjectId(), Locations: &pb.UpdateProjectRequest_LocationList{Locations: []*pb.Project_Location{
			{Device: "other", Path: "/two", LocationId: "ignored"},
			{Device: "desk", Path: "/one"},
			{Device: "desk", Path: "/two"},
			{Device: "other", Path: "/three"},
		}},
		})
		if err != nil {
			t.Fatal(err)
		}
		after := edited.GetLocations()
		if after[0].GetLocationId() != before[1].GetLocationId() || after[1].GetLocationId() != before[0].GetLocationId() ||
			after[2].GetLocationId() == before[1].GetLocationId() || after[3].GetLocationId() == before[1].GetLocationId() {
			t.Fatalf("ids before = %v, after = %v", before, after)
		}
	})

	t.Run("stale preview", func(t *testing.T) {
		for _, reason := range []string{"head moved", "file changed", "location rebound", "rebound and scan failed"} {
			t.Run(reason, func(t *testing.T) {
				project, location := newProject(t)
				setSource(topic)
				p := preview(t, project, location)
				var head string
				switch reason {
				case "head moved":
					head = putIndex(t, project, "# New heading")
				case "file changed":
					setSource(&pb.ScanNativeMemoryResult_File{Name: topic.GetName(), Content: []byte("new bytes")})
				case "location rebound", "rebound and scan failed":
					source.Store(new(webapi.ScanNativeMemoryFunc(func(ctx context.Context, user, device, path string) (*pb.ScanNativeMemoryResult, error) {
						_, err := h.st.UpdateProject(ctx, user, project, store.ProjectPatch{UpdatedAt: h.clock.Add(1),
							Locations: []store.ProjectLocation{{DeviceID: device, Path: "/rebound"}}})
						if err == nil && reason == "rebound and scan failed" {
							return &pb.ScanNativeMemoryResult{Outcome: &pb.ScanNativeMemoryResult_Failure{
								Failure: &pb.MemoryImportFailure{Code: pb.MemoryImportFailure_CODE_NATIVE_DIRECTORY_MISSING},
							}}, nil
						}
						return testNativeScan(topic), err
					})))
				}
				got := importRequest(t, project, location, p)
				if got.GetFailure().GetCode() != pb.MemoryImportFailure_CODE_CHANGED {
					t.Fatalf("stale import = %v", got)
				}
				if reason == "location rebound" || reason == "rebound and scan failed" {
					out, err := previewRequest(project, location)
					if err != nil || out.Msg.GetFailure().GetCode() != pb.MemoryImportFailure_CODE_LOCATION_NOT_IN_PROJECT {
						t.Fatalf("old location id = %v, %v", out, err)
					}
				}
				assertHead(t, project, head)
			})
		}
	})

	t.Run("nothing to import", func(t *testing.T) {
		project, location := newProject(t)
		head := putIndex(t, project, "# Keep")
		setSource()
		p := preview(t, project, location)
		got := importRequest(t, project, location, p)
		if len(p.GetFiles()) != 0 || got.GetFailure().GetCode() != pb.MemoryImportFailure_CODE_NOTHING_TO_IMPORT {
			t.Fatalf("empty scan = %v, import = %v", p, got)
		}
		assertHead(t, project, head)
	})

	t.Run("retained index over limit", func(t *testing.T) {
		project, location := newProject(t)
		head := putIndex(t, project, "# Keep")
		files := make([]*pb.ScanNativeMemoryResult_File, memoryfmt.MaxFiles)
		for i := range files {
			files[i] = &pb.ScanNativeMemoryResult_File{Name: fmt.Sprintf("file%03d.md", i)}
		}
		setSource(files...)
		out, err := previewRequest(project, location)
		if err != nil || out.Msg.GetFailure().GetCode() != pb.MemoryImportFailure_CODE_OVER_LIMIT ||
			out.Msg.GetFailure().GetFileCount() != memoryfmt.MaxFiles+1 || out.Msg.GetFailure().GetTotalBytes() != 6 {
			t.Fatalf("retained index limit = %v, %v", out, err)
		}
		assertHead(t, project, head)
	})

	t.Run("scan failures propagate", func(t *testing.T) {
		project, location := newProject(t)
		setSource(topic)
		p := preview(t, project, location)
		for _, code := range []pb.MemoryImportFailure_Code{
			pb.MemoryImportFailure_CODE_INVALID_REQUEST, pb.MemoryImportFailure_CODE_NOT_GIT_REPOSITORY,
			pb.MemoryImportFailure_CODE_NATIVE_DIRECTORY_MISSING, pb.MemoryImportFailure_CODE_UNREADABLE,
			pb.MemoryImportFailure_CODE_BUSY, pb.MemoryImportFailure_CODE_IO, pb.MemoryImportFailure_CODE_OVER_LIMIT,
		} {
			failure := &pb.MemoryImportFailure{Code: code, Message: "diagnostic", NativeDir: importNativeDir, FileCount: 201, TotalBytes: 12345}
			want := proto.CloneOf(failure)
			if code != pb.MemoryImportFailure_CODE_OVER_LIMIT {
				want.FileCount, want.TotalBytes = 0, 0
			}
			source.Store(new(webapi.ScanNativeMemoryFunc(func(context.Context, string, string, string) (*pb.ScanNativeMemoryResult, error) {
				return &pb.ScanNativeMemoryResult{Outcome: &pb.ScanNativeMemoryResult_Failure{Failure: failure}}, nil
			})))
			out, err := previewRequest(project, location)
			if err != nil || !proto.Equal(out.Msg.GetFailure(), want) {
				t.Fatalf("daemon failure %v: preview = %v, %v", code, out, err)
			}
			if got := importRequest(t, project, location, p); !proto.Equal(got.GetFailure(), want) {
				t.Fatalf("daemon failure %v: import = %v", code, got)
			}
		}
		for _, code := range []pb.MemoryImportFailure_Code{0, 8, 99, 100, 105, -1, 999} {
			source.Store(new(webapi.ScanNativeMemoryFunc(func(context.Context, string, string, string) (*pb.ScanNativeMemoryResult, error) {
				return &pb.ScanNativeMemoryResult{Outcome: &pb.ScanNativeMemoryResult_Failure{
					Failure: &pb.MemoryImportFailure{Code: code, NativeDir: importNativeDir, FileCount: 201, TotalBytes: 12345},
				}}, nil
			})))
			ret := importRequest(t, project, location, p).GetFailure()
			if ret.GetCode() != pb.MemoryImportFailure_CODE_IO || ret.GetFileCount() != 0 || ret.GetTotalBytes() != 0 ||
				ret.GetNativeDir() != importNativeDir {
				t.Fatalf("invalid daemon failure %d mapped to %v", code, ret)
			}
		}
		for _, tc := range []struct {
			err  error
			code pb.MemoryImportFailure_Code
		}{
			{gateway.ErrDeviceOffline, pb.MemoryImportFailure_CODE_DEVICE_OFFLINE},
			{gateway.ErrQueryLinkClosed, pb.MemoryImportFailure_CODE_DEVICE_OFFLINE},
			{context.DeadlineExceeded, pb.MemoryImportFailure_CODE_TIMEOUT},
			{errors.New("transport I/O"), pb.MemoryImportFailure_CODE_IO},
		} {
			source.Store(new(webapi.ScanNativeMemoryFunc(func(context.Context, string, string, string) (*pb.ScanNativeMemoryResult, error) {
				return nil, tc.err
			})))
			if got := importRequest(t, project, location, p); got.GetFailure().GetCode() != tc.code {
				t.Fatalf("transport error %v: import = %v", tc.err, got)
			}
		}
		assertHead(t, project, "")
	})

	t.Run("owner only", func(t *testing.T) {
		project, location := newProject(t)
		stranger := h.signIn(t, "stranger", "stranger@example.com")
		otherRPC := circusv1connect.NewMemoryServiceClient(stranger.http, h.server.URL)
		for _, id := range []string{project, "missing"} {
			want := connect.CodePermissionDenied
			if id == "missing" {
				want = connect.CodeNotFound
			}
			_, err := otherRPC.PreviewMemoryImport(ctx, connect.NewRequest(&pb.PreviewMemoryImportRequest{ProjectId: id, LocationId: location}))
			wantCode(t, err, want)
			_, err = otherRPC.ImportMemory(ctx, connect.NewRequest(&pb.ImportMemoryRequest{ProjectId: id, LocationId: location}))
			wantCode(t, err, want)
		}
		_, err := otherRPC.ListOpenMemoryChangesets(ctx, connect.NewRequest(&pb.ListOpenMemoryChangesetsRequest{ProjectId: project}))
		wantCode(t, err, connect.CodeNotFound)
		_, err = previewRequest(project, "")
		wantCode(t, err, connect.CodeInvalidArgument)
		if fieldOf(err) != "location_id" {
			t.Fatalf("preview field violation = %v", err)
		}
		for _, tc := range []struct{ location, fingerprint, head, field string }{
			{"", strings.Repeat("a", 64), "", "location_id"},
			{location, "INVALID", "", "expected_fingerprint"},
			{location, strings.Repeat("a", 64), "INVALID", "expected_head_commit"},
		} {
			_, err := rpc.ImportMemory(ctx, connect.NewRequest(&pb.ImportMemoryRequest{ProjectId: project,
				LocationId: tc.location, ExpectedFingerprint: tc.fingerprint, ExpectedHeadCommit: tc.head,
			}))
			wantCode(t, err, connect.CodeInvalidArgument)
			if fieldOf(err) != tc.field {
				t.Fatalf("import field violation = %v, want field %q", err, tc.field)
			}
		}
		workspaceCheck(t, h.st.MarkProjectDeleting(ctx, h.owner.ID, project, h.clock.Add(1)))
		_, err = previewRequest(project, location)
		wantCode(t, err, connect.CodeNotFound)
		_, err = rpc.ImportMemory(ctx, connect.NewRequest(&pb.ImportMemoryRequest{ProjectId: project, LocationId: location,
			ExpectedFingerprint: strings.Repeat("a", 64),
		}))
		wantCode(t, err, connect.CodeNotFound)
		assertHead(t, project, "")
	})

	t.Run("revoked device", func(t *testing.T) {
		project, location := newProject(t)
		setSource(topic)
		p := preview(t, project, location)
		source.Store(new(webapi.ScanNativeMemoryFunc(func(scanCtx context.Context, _, device, _ string) (*pb.ScanNativeMemoryResult, error) {
			if deleted, err := h.st.DeleteIdentity(scanCtx, store.KindDevice, device, h.clock.Add(1)); err != nil || !deleted {
				return nil, fmt.Errorf("revoke device: deleted = %v, err = %v", deleted, err)
			}
			return testNativeScan(topic), nil
		})))
		for range 2 {
			got := importRequest(t, project, location, p)
			if got.GetFailure().GetCode() != pb.MemoryImportFailure_CODE_DEVICE_OFFLINE {
				t.Fatalf("revoked device = %v", got)
			}
		}
		assertHead(t, project, "")
	})
	if len(advances) != 0 {
		t.Fatalf("unexpected main-line notifications: %d", len(advances))
	}
}

func TestMemoryImportDefaultLocation(t *testing.T) {
	const deviceID = "import-default-device"
	var memory *ledger.Manager
	var scans atomic.Int32
	h, owner := newHarness(t, func(cfg *webapi.Config) {
		memory = memoryRepository(t, cfg)
		cfg.ScanNativeMemory = func(ctx context.Context, _, id, path string) (*pb.ScanNativeMemoryResult, error) {
			scans.Add(1)
			if id != deviceID || path != "/home/user/"+deviceID {
				return nil, fmt.Errorf("unexpected scan %q %q", id, path)
			}
			if deadline, ok := ctx.Deadline(); !ok || time.Until(deadline) > 10*time.Second {
				return nil, fmt.Errorf("scan deadline %v does not leave 10 seconds of a 20-second request", deadline)
			}
			return testNativeScan(&pb.ScanNativeMemoryResult_File{Name: "topic.md"}), nil
		}
	})
	ctx := t.Context()
	h.device(t, deviceID, "desk", "linux")
	project := owner.mustCreate(t, "Default workspace import", &pb.Project_Location{Device: "desk"})
	loc := project.GetLocations()[0]
	rpc := circusv1connect.NewMemoryServiceClient(owner.http, h.server.URL)
	request := &pb.PreviewMemoryImportRequest{ProjectId: project.GetProjectId(), LocationId: loc.GetLocationId()}
	offline, err := rpc.PreviewMemoryImport(ctx, connect.NewRequest(request))
	if err != nil || offline.Msg.GetFailure().GetCode() != pb.MemoryImportFailure_CODE_DEVICE_OFFLINE {
		t.Fatalf("offline workspace preview = %v, %v", offline, err)
	}
	h.setOnline(deviceID, true)
	for _, setup := range []func(){
		func() {},
		func() { h.prepareWorkspace(t, project.GetProjectId(), deviceID) },
	} {
		setup()
		out, err := rpc.PreviewMemoryImport(ctx, connect.NewRequest(request))
		if err != nil || out.Msg.GetFailure().GetCode() != pb.MemoryImportFailure_CODE_NOT_GIT_REPOSITORY {
			t.Fatalf("unready workspace preview = %v, %v", out, err)
		}
	}
	if scans.Load() != 0 {
		t.Fatalf("scanned an unready workspace")
	}
	workspace, err := h.st.GetWorkspace(ctx, project.GetProjectId(), deviceID)
	workspaceCheck(t, err)
	ready := h.markWorkspaceReady(t, workspace)
	ctx, cancel := context.WithTimeout(ctx, 20*time.Second)
	defer cancel()
	out, err := rpc.PreviewMemoryImport(ctx, connect.NewRequest(request))
	if err != nil || out.Msg.GetPreview().GetLocationPath() != ready.Path {
		t.Fatalf("default workspace preview = %v, %v", out, err)
	}
	res, err := rpc.ImportMemory(ctx, connect.NewRequest(&pb.ImportMemoryRequest{
		ProjectId: project.GetProjectId(), LocationId: loc.GetLocationId(), ExpectedFingerprint: out.Msg.GetPreview().GetFingerprint(),
	}))
	if err != nil || res.Msg.GetCommit() == "" {
		t.Fatalf("default workspace import = %v, %v", res, err)
	}
	head, err := memory.Head(ctx, project.GetProjectId())
	if err != nil || head != res.Msg.GetCommit() {
		t.Fatalf("default workspace head = %q, %v", head, err)
	}
}

func TestListOpenMemoryChangesetsRPC(t *testing.T) {
	var memory *ledger.Manager
	h, owner := newHarness(t, func(cfg *webapi.Config) { memory = memoryRepository(t, cfg) })
	ctx := t.Context()
	h.device(t, "d1", "box", "linux")
	project := owner.mustCreate(t, "Memory changesets", loc("box", "/work"))
	id := project.GetProjectId()
	head, err := memory.CommitMemory(ctx, id, []memoryfmt.File{{Name: "original.md"}}, ledger.CommitOptions{Author: "test", Message: "original"})
	if err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{"z", "a"} {
		if err := h.st.CreateLedgerChangeset(ctx, store.LedgerChangeset{ID: name, ProjectID: id, Kind: store.MemoryKind,
			State: store.LedgerChangesetOpen, CreatedAt: 1, UpdatedAt: 1, BaseCommit: head, OpenerWorkerID: "opener", Archived: true}); err != nil {
			t.Fatal(err)
		}
	}
	checked, err := memory.CheckChangeset(ctx, "a", "opener", []ledger.Change{
		{Path: "original.md", Deleted: true}, {Path: "invalid.txt", Content: []byte("wrong extension")},
	})
	if err != nil || len(checked.Problems) != 1 {
		t.Fatalf("check changeset = %v, %v", checked, err)
	}
	h.addSessionCatalog(t)
	session := owner.mustSession(t, id)
	sessionID := session.GetSessionId()
	collected, err := memory.CheckSessionChangeset(ctx, ledger.SessionCheck{ProjectID: id, SessionID: sessionID,
		NewChangesetID: "session-memory", ViewBase: head, SnapshotBase: head,
		Changes: []ledger.SnapshotChange{{Path: "note.md", Content: []byte("remember")}},
	})
	workspaceCheck(t, err)
	now := h.clock.Load()
	workspaceCheck(t, h.st.CreateSessionLedger(ctx, store.SessionLedger{
		SessionID: sessionID, ProjectID: id, UserID: h.owner.ID, DeviceID: "d1",
		Kind: store.MemoryKind, State: store.SessionLedgerReady, Path: "/work/.circus/" + session.GetName() + "/memory",
		BaseCommit: head, ViewCommit: head, CollectedAt: now, CreatedAt: now, UpdatedAt: now,
		Known: collected.Known, ChangeCount: 1, ProblemCount: 3,
	}))
	_, err = memory.CommitMemory(ctx, id, []memoryfmt.File{{Name: "other.md"}}, ledger.CommitOptions{Author: "test", Message: "advanced"})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := memory.OpenChangeset(ctx, id, "latest", "opener"); err != nil {
		t.Fatal(err)
	}
	rpc := circusv1connect.NewMemoryServiceClient(owner.http, h.server.URL)
	res, err := rpc.ListOpenMemoryChangesets(ctx, connect.NewRequest(&pb.ListOpenMemoryChangesetsRequest{ProjectId: id}))
	if err != nil {
		t.Fatal(err)
	}
	var ids []string
	rows := res.Msg.GetChangesets()
	for _, row := range rows {
		ids = append(ids, row.GetChangesetId())
		if row.GetChangesetId() == "session-memory" {
			if row.GetSessionId() != sessionID || row.GetSessionName() != session.GetName() ||
				row.GetCollectedAtUnixMs() != now || row.GetProblemCount() != 3 || row.GetChangeCount() != 1 || row.GetFastForward() {
				t.Fatalf("session changeset summary = %v", row)
			}
		} else if row.GetSessionId() != "" || row.GetSessionName() != "" || row.GetCollectedAtUnixMs() != 0 {
			t.Fatalf("worker changeset origin = %v", row)
		}
		if row.GetChangesetId() == "latest" && !row.GetFastForward() {
			t.Fatalf("latest changeset cannot fast-forward: %v", row)
		}
	}
	if len(ids) != 4 || !slices.Equal(ids[2:], []string{"a", "z"}) ||
		!slices.Contains(ids[:2], "latest") || !slices.Contains(ids[:2], "session-memory") ||
		rows[2].GetFastForward() || rows[3].GetFastForward() ||
		rows[2].GetChangeCount() != 2 || rows[2].GetProblemCount() != 1 || rows[3].GetChangeCount() != 0 {
		t.Fatalf("open changesets = %v", rows)
	}
}
