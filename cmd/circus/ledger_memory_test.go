package main

import (
	"bytes"
	"context"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"connectrpc.com/connect"
	pb "github.com/EricWvi/circus/gen/go/circus/v1"
	"github.com/EricWvi/circus/gen/go/circus/v1/circusv1connect"
	"github.com/EricWvi/circus/internal/store"
)

type cliMemoryServer struct {
	circusv1connect.UnimplementedLedgerChangesetServiceHandler
	t *testing.T
}

func cliMemoryChangeset() *pb.Changeset {
	return &pb.Changeset{ChangesetId: "memory-change", ProjectId: "p1", Kind: pb.RepositoryKind_REPOSITORY_KIND_MEMORY}
}

func (s cliMemoryServer) OpenChangeset(_ context.Context, req *connect.Request[pb.OpenChangesetRequest]) (*connect.Response[pb.OpenChangesetResponse], error) {
	if req.Msg.GetKind() != pb.RepositoryKind_REPOSITORY_KIND_MEMORY {
		s.t.Error("open omitted memory kind")
	}
	return connect.NewResponse(&pb.OpenChangesetResponse{Changeset: cliMemoryChangeset()}), nil
}

func (s cliMemoryServer) GetChangeset(context.Context, *connect.Request[pb.GetChangesetRequest]) (*connect.Response[pb.GetChangesetResponse], error) {
	return connect.NewResponse(&pb.GetChangesetResponse{Changeset: cliMemoryChangeset()}), nil
}

func (s cliMemoryServer) ReadChangesetBase(context.Context, *connect.Request[pb.ReadChangesetBaseRequest]) (*connect.Response[pb.ReadChangesetBaseResponse], error) {
	return connect.NewResponse(&pb.ReadChangesetBaseResponse{Files: []*pb.LedgerFile{{Path: "MEMORY.md", Content: "Index"}}}), nil
}

func (s cliMemoryServer) CheckChangeset(_ context.Context, req *connect.Request[pb.CheckChangesetRequest]) (*connect.Response[pb.CheckChangesetResponse], error) {
	files := req.Msg.GetChanges()
	if req.Msg.GetKind() != pb.RepositoryKind_REPOSITORY_KIND_MEMORY || len(files) != 2 ||
		files[0].GetPath() != "MEMORY.md" || !files[0].GetDeleted() || files[1].GetPath() != "Topic.md" || files[1].GetContent() != "D?a stays literal" {
		s.t.Errorf("check changes: %v", req.Msg)
	}
	return connect.NewResponse(&pb.CheckChangesetResponse{Changeset: cliMemoryChangeset(), FastForward: true}), nil
}

func (s cliMemoryServer) ListChangesets(_ context.Context, req *connect.Request[pb.ListChangesetsRequest]) (*connect.Response[pb.ListChangesetsResponse], error) {
	if req.Msg.GetKind() != pb.RepositoryKind_REPOSITORY_KIND_MEMORY {
		s.t.Error("list omitted memory kind")
	}
	return connect.NewResponse(&pb.ListChangesetsResponse{Changesets: []*pb.Changeset{cliMemoryChangeset()}}), nil
}

func (s cliMemoryServer) ReadMainLine(_ context.Context, req *connect.Request[pb.ReadMainLineRequest]) (*connect.Response[pb.ReadMainLineResponse], error) {
	want := pb.RepositoryKind_REPOSITORY_KIND_MEMORY
	if req.Msg.GetProject() == "ledger" {
		want = pb.RepositoryKind_REPOSITORY_KIND_LEDGER
	}
	if req.Msg.GetKind() != want {
		s.t.Errorf("export kind = %v, want %v", req.Msg.GetKind(), want)
	}
	out := &pb.ReadMainLineResponse{ProjectId: req.Msg.GetProject(), Commit: strings.Repeat("a", 40)}
	if req.Msg.GetPageToken() == "" {
		out.NextPageToken = "next"
		out.Files = []*pb.LedgerFile{{Path: "Topic.md", Content: "D?a stays literal"}}
	}
	return connect.NewResponse(out), nil
}

func TestLedgerCLIMemory(t *testing.T) {
	_, handler := circusv1connect.NewLedgerChangesetServiceHandler(cliMemoryServer{t: t})
	server := httptest.NewServer(handler)
	t.Cleanup(server.Close)
	ctx := t.Context()
	var out bytes.Buffer
	cli := &ledgerCLI{api: circusv1connect.NewLedgerChangesetServiceClient(server.Client(), server.URL),
		stateDir: t.TempDir(), out: &out, err: &out, kind: store.MemoryKind}
	if err := cli.open(ctx, "p1", ""); err != nil {
		t.Fatal(err)
	}
	id := cliMemoryChangeset().GetChangesetId()
	local := filepath.Join(cli.stateDir, id)
	if err := os.Remove(filepath.Join(local, "MEMORY.md")); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(local, "Topic.md"), []byte("D?a stays literal"), 0o600); err != nil {
		t.Fatal(err)
	}
	// The id selects the repository even when the command defaults to Ledger.
	cli.kind = store.LedgerKind
	if _, err := cli.check(ctx, id, false); err != nil {
		t.Fatal(err)
	}
	cli.kind = store.MemoryKind
	if err := cli.list(ctx, "p1", pb.Changeset_STATE_UNSPECIFIED, ""); err != nil {
		t.Fatal(err)
	}
	export := filepath.Join(t.TempDir(), "export")
	if err := cli.export(ctx, "p1", export); err != nil {
		t.Fatal(err)
	}
	cli.kind = 0
	if err := cli.export(ctx, "ledger", filepath.Join(t.TempDir(), "ledger-export")); err != nil {
		t.Fatal(err)
	}
	files, err := os.ReadDir(export)
	if err != nil || len(files) != 1 || files[0].Name() != "Topic.md" {
		t.Fatalf("exported files: %v %v", files, err)
	}
}
