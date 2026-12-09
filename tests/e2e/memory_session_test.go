//go:build e2e && linux

package e2e

import (
	"context"
	"errors"
	"net/http"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"connectrpc.com/connect"
	pb "github.com/EricWvi/circus/gen/go/circus/v1"
	"github.com/EricWvi/circus/gen/go/circus/v1/circusv1connect"
	"github.com/EricWvi/circus/internal/auth"
	"github.com/EricWvi/circus/internal/credfile"
	"github.com/EricWvi/circus/internal/store"
	"github.com/EricWvi/circus/internal/testutil/fakeworker"
	"github.com/EricWvi/circus/internal/testutil/providertest"
	testwait "github.com/EricWvi/circus/internal/testutil/wait"
	"github.com/google/uuid"
)

func openSnapshotSession(t *testing.T, h *harness, ctx context.Context, browser *http.Client, project string) *sessionLedgerHarness {
	t.Helper()
	sessions := circusv1connect.NewSessionServiceClient(browser, h.base)
	res, err := sessions.CreateSession(ctx, connect.NewRequest(&pb.CreateSessionRequest{
		ClientRequestId: uuid.NewString(), ProjectId: project, Config: sessionConfig(),
	}))
	must(t, err)
	return &sessionLedgerHarness{t: t, h: h, ctx: ctx, sessions: sessions,
		ledger: circusv1connect.NewLedgerServiceClient(browser, h.base), id: res.Msg.GetSession().GetSessionId()}
}

func (s *sessionLedgerHarness) waitMemory(what string, ready func(store.SessionLedger) bool) store.SessionLedger {
	s.t.Helper()
	var row store.SessionLedger
	s.waitFor(what, func() bool {
		var err error
		row, err = s.h.st.GetSessionLedger(s.ctx, s.id, store.MemoryKind)
		must(s.t, err)
		return ready(row)
	})
	return row
}

// waitForMemorySnapshot is for fixtures that acquire a lease directly in
// the store, before the scheduler has offered the session to a worker.
func (h *harness) waitForMemorySnapshot(t *testing.T, sessionID string) {
	t.Helper()
	testwait.For(t, func() bool {
		row, err := h.st.GetSessionLedger(t.Context(), sessionID, store.MemoryKind)
		must(t, err)
		return row.State == store.SessionLedgerReady
	})
}

func (s *sessionLedgerHarness) checkSnapshots(root string, ledger, memory bool) string {
	s.t.Helper()
	dir := filepath.Join(root, ".circus", s.session().GetName())
	for _, entry := range []struct {
		kind store.RepositoryKind
		want bool
	}{{store.LedgerKind, ledger}, {store.MemoryKind, memory}} {
		path := filepath.Join(dir, entry.kind.String())
		if !entry.want {
			_, err := s.h.st.GetSessionLedger(s.ctx, s.id, entry.kind)
			if !errors.Is(err, store.ErrNotFound) {
				s.t.Fatalf("disabled %s snapshot: %v", entry.kind, err)
			}
			requireAgentPathMissing(s.t, path)
			continue
		}
		s.waitFor(entry.kind.String()+" snapshot ready", func() bool {
			row, err := s.h.st.GetSessionLedger(s.ctx, s.id, entry.kind)
			must(s.t, err)
			if row.State != store.SessionLedgerReady {
				return false
			}
			if row.Path != path {
				s.t.Fatalf("%s snapshot at %q, want %q", entry.kind, row.Path, path)
			}
			return true
		})
		info, err := os.Stat(path)
		must(s.t, err)
		if !info.IsDir() {
			s.t.Fatalf("snapshot path %q is not a directory", path)
		}
	}
	return dir
}

func (s *sessionLedgerHarness) writeMemory(dir string, files map[string]string) store.SessionLedger {
	s.t.Helper()
	quote := func(word string) string { return "'" + strings.ReplaceAll(word, "'", "'\\''") + "'" }
	var commands []string
	for name, content := range files {
		commands = append(commands, "printf '%s' "+quote(content)+" > "+quote(filepath.Join(dir, "memory", name)))
	}
	start := time.Now().UnixMilli()
	s.turn("/fake bash " + strings.Join(commands, " && "))
	return s.waitMemory("collected memory", func(row store.SessionLedger) bool {
		return row.CollectedAt >= start && !row.CollectionDue() && row.Pending == ""
	})
}

func TestSessionProjectMemory(t *testing.T) {
	h := newHarness(t)
	ctx := t.Context()
	browser := h.browser()
	projects := circusv1connect.NewProjectServiceClient(browser, h.base)
	memory := circusv1connect.NewMemoryServiceClient(browser, h.base)
	changesets := snapshotChangesetsClient(h.base)
	root := filepath.Join(h.dir, "project")
	must(t, os.Mkdir(root, 0o700))
	initAgentRepo(t, root)
	created, err := projects.CreateProject(ctx, connect.NewRequest(&pb.CreateProjectRequest{
		Name: "Project memory", Locations: []*pb.Project_Location{{Device: "desk", Path: root}},
	}))
	must(t, err)
	project := created.Msg.GetProject().GetProjectId()
	settings := func(ledger, autoMemory bool) {
		t.Helper()
		_, err := projects.UpdateProject(ctx, connect.NewRequest(&pb.UpdateProjectRequest{
			ProjectId: project, LedgerEnabled: &ledger, AutoMemory: &autoMemory,
		}))
		must(t, err)
	}
	open := func() *sessionLedgerHarness { return openSnapshotSession(t, h, ctx, browser, project) }
	settings(true, true)
	first := open()
	firstDir := first.checkSnapshots(root, true, true)
	ignore, err := os.Stat(filepath.Join(root, ".circus", ".gitignore"))
	must(t, err)
	if !ignore.Mode().IsRegular() {
		t.Fatal(".circus/.gitignore is not a regular file")
	}
	agentGit(t, root, "check-ignore", filepath.Join(firstDir, "ledger", "INDEX.md"), filepath.Join(firstDir, "memory", "MEMORY.md"))
	settings(true, false)
	open().checkSnapshots(root, true, false)
	settings(false, true)
	second := open()
	secondDir := second.checkSnapshots(root, false, true)
	dirty := open()
	dirtyDir := dirty.checkSnapshots(root, false, true)
	startScriptedWorkerAtCapacity(t, h, nil, 3)

	const index = "MEMORY.md"
	const firstBody = "# Shared project memory\n\nUse the Makefile.\n"
	const secondBody = "# Project notes\n\nCheck the build log.\n"
	const topicBody = "Build logs go under the temporary directory.\n"
	const resolvedBody = firstBody + "Check the build log.\n"
	list := func() *pb.ListMemoryFilesResponse {
		t.Helper()
		files, err := memory.ListMemoryFiles(ctx, connect.NewRequest(&pb.ListMemoryFilesRequest{ProjectId: project}))
		must(t, err)
		return files.Msg
	}
	content := func(path, body string) {
		t.Helper()
		got, err := memory.GetMemoryFile(ctx, connect.NewRequest(&pb.GetMemoryFileRequest{ProjectId: project, Path: path}))
		must(t, err)
		if got.Msg.GetContent() != body {
			t.Fatalf("main %s = %q, want %q", path, got.Msg.GetContent(), body)
		}
	}
	// The idle second snapshot has local writes when the first publishes.
	// The sync collection opens its changeset against the old view.
	must(t, os.WriteFile(filepath.Join(secondDir, "memory", index), []byte(secondBody), 0o600))
	must(t, os.WriteFile(filepath.Join(secondDir, "memory", "Build.md"), []byte(topicBody), 0o600))
	must(t, os.WriteFile(filepath.Join(dirtyDir, "memory", "Draft.md"), []byte("Keep this draft separate.\n"), 0o600))
	first.writeMemory(firstDir, map[string]string{index: firstBody})
	// The automatic merge may still be starting when the collection first
	// arrives. Wait for the published head to be installed on the device.
	first.waitMemory("automatic memory merge and rebase", func(row store.SessionLedger) bool {
		return row.BaseCommit != "" && row.Pending == "" && row.ChangesetID == ""
	})
	files := list()
	if len(files.GetFiles()) != 1 || files.GetFiles()[0].GetPath() != index || files.GetFiles()[0].GetSessionName() != first.session().GetName() {
		t.Fatalf("memory files after the automatic merge: %v", files)
	}
	content(index, firstBody)
	history, err := memory.ListMemoryHistory(ctx, connect.NewRequest(&pb.ListMemoryHistoryRequest{ProjectId: project}))
	must(t, err)
	commits := history.Msg.GetCommits()
	if len(commits) != 1 || commits[0].GetCommit() != files.GetHeadCommit() || commits[0].GetSessionId() != first.id ||
		commits[0].GetSessionName() != first.session().GetName() || !slices.Equal(commits[0].GetChangedPaths(), []string{index}) {
		t.Fatalf("memory history: %v", history.Msg)
	}
	// A following turn would deliver any deferred notice from the merge.
	first.turn("Continue after the automatic merge.")
	for _, category := range []string{"ledger_merged", "ledger_discarded", "ledger_problems"} {
		if notes := first.snapshotNotes(category, ""); len(notes) != 0 {
			t.Fatalf("automatic merge delivered a note: %v", notes)
		}
	}

	row := second.waitMemory("uncollected edits freeze sync", func(row store.SessionLedger) bool {
		return row.ChangesetID != "" && row.Pending == ""
	})
	if row.ChangesetID == "" || row.ChangeCount != 2 || row.ProblemCount != 0 || row.BaseCommit != "" {
		t.Fatalf("divergent memory changeset: %+v", row)
	}
	if got := list(); got.GetHeadCommit() != files.GetHeadCommit() || len(got.GetFiles()) != 1 {
		t.Fatalf("part of the divergent changeset reached main: %v", got)
	}
	deleteSession := func(s *sessionLedgerHarness, discard bool) error {
		_, err := s.sessions.DeleteSession(ctx, connect.NewRequest(&pb.DeleteSessionRequest{
			SessionId: s.id, DiscardLedgerChanges: discard,
		}))
		return err
	}
	if err := deleteSession(second, false); preconditionType(t, err) != "LEDGER_CHANGES" || !strings.Contains(err.Error(), "memory") {
		t.Fatalf("deleting a session with unmerged memory: %v", err)
	}
	kind := pb.RepositoryKind_REPOSITORY_KIND_MEMORY
	merge := func(resolved []*pb.FileChange) (*connect.Response[pb.MergeChangesetResponse], error) {
		req := connect.NewRequest(&pb.MergeChangesetRequest{ChangesetId: row.ChangesetID, Kind: &kind, Resolved: resolved})
		req.Header().Set("Authorization", "Bearer "+h.worker.Token)
		return changesets.MergeChangeset(ctx, req)
	}
	if _, err := merge(nil); connect.CodeOf(err) != connect.CodePermissionDenied {
		t.Fatalf("merge without integrator grant: %v", err)
	}
	_, err = circusv1connect.NewMachineServiceClient(browser, h.base).SetWorkerGrant(ctx,
		connect.NewRequest(&pb.SetWorkerGrantRequest{WorkerId: h.worker.PrincipalID, Integrator: true}))
	must(t, err)
	check := connect.NewRequest(&pb.CheckChangesetRequest{ChangesetId: row.ChangesetID, Kind: &kind})
	check.Header().Set("Authorization", "Bearer "+h.worker.Token)
	checked, err := changesets.CheckChangeset(ctx, check)
	must(t, err)
	if conflicts := checked.Msg.GetConflicts(); checked.Msg.GetFastForward() || checked.Msg.GetChangeset().GetState() != pb.Changeset_STATE_OPEN ||
		len(conflicts) != 1 || conflicts[0].GetPath() != index {
		t.Fatalf("integrator check: %v", checked.Msg)
	}
	merged, err := merge([]*pb.FileChange{{Path: index, Change: &pb.FileChange_Content{Content: resolvedBody}}})
	must(t, err)
	if merged.Msg.GetChangeset().GetState() != pb.Changeset_STATE_MERGED {
		t.Fatalf("integrator merge: %v", merged.Msg)
	}
	second.waitMemory("integrator rebase", func(got store.SessionLedger) bool {
		return got.BaseCommit != row.BaseCommit && got.Pending == "" && got.ChangesetID == ""
	})
	data, err := os.ReadFile(filepath.Join(secondDir, "memory", index))
	must(t, err)
	if string(data) != resolvedBody {
		t.Fatalf("rebased memory index = %q, want %q", data, resolvedBody)
	}
	content(index, resolvedBody)
	content("Build.md", topicBody)
	start := time.Now().UnixMilli()
	second.turn("Continue after the integrator merge.")
	notes := second.snapshotNotes("ledger_merged", "[circus memory] ")
	if len(notes) != 1 || !strings.Contains(string(notes[0].Payload), "modified MEMORY.md") ||
		!strings.Contains(string(notes[0].Payload), "including MEMORY.md") {
		t.Fatalf("integrator merge notes: %v", notes)
	}
	second.waitMemory("clean memory collection after the note", func(row store.SessionLedger) bool {
		return row.CollectedAt >= start && !row.CollectionDue() && row.ChangesetID == ""
	})
	// Keep collection due by finishing a turn while the device is offline.
	h.stopDaemon()
	second.turn("Continue while the device is offline.")
	second.waitMemory("memory collection due without an open changeset", func(row store.SessionLedger) bool {
		return row.CollectionDue() && row.ChangesetID == ""
	})
	must(t, deleteSession(second, false))
	h.restartDaemon()
	second.waitFor("clean snapshot removed", func() bool {
		_, err := os.Lstat(filepath.Join(secondDir, "memory"))
		return errors.Is(err, os.ErrNotExist)
	})
	dirtyRow := dirty.waitMemory("draft keeps its old view", func(row store.SessionLedger) bool {
		return row.ChangesetID != "" && row.Pending == ""
	})
	if dirtyRow.ChangesetID == "" || dirtyRow.ChangeCount != 1 {
		t.Fatalf("draft changeset: %+v", dirtyRow)
	}
	if err := deleteSession(dirty, false); preconditionType(t, err) != "LEDGER_CHANGES" {
		t.Fatalf("deleting a session with a memory draft: %v", err)
	}
	must(t, deleteSession(dirty, true))
	dirty.waitFor("dirty snapshot removed and changeset discarded", func() bool {
		c, err := h.st.GetLedgerChangeset(ctx, dirtyRow.ChangesetID)
		must(t, err)
		_, statErr := os.Lstat(filepath.Join(dirtyDir, "memory"))
		return c.State == store.LedgerChangesetDiscarded && errors.Is(statErr, os.ErrNotExist)
	})
}

func TestRemoteAgentProjectMemory(t *testing.T) {
	h := newHarness(t)
	browser := h.browser()
	ctx := t.Context()
	token, _, err := auth.CreateEnrollToken(ctx, h.st, h.user(), store.KindWorker, time.Hour, time.Now())
	must(t, err)
	remote, err := auth.Enroll(ctx, h.st, auth.EnrollRequest{
		Token: token, Kind: store.KindWorker, Name: "remote", MachineID: "remote-machine", OS: "linux", Arch: "amd64",
	}, time.Now())
	must(t, err)
	h.worker = credfile.File{ControlPlaneURL: h.base, Role: credfile.RoleWorker, PrincipalID: remote.Identity.ID, Token: remote.Token}
	machines := circusv1connect.NewMachineServiceClient(browser, h.base)
	providertest.Choose(ctx, t, machines, h.worker.PrincipalID, h.providerID)
	type acquisition struct {
		lease   *pb.SessionReply_Lease
		request fakeworker.AgentRequester
	}
	var leases sync.Map
	startFakeWorker(t, h, fakeworker.Options{MaxSessions: 4,
		AgentOps: func(id string, lease *pb.SessionReply_Lease, request fakeworker.AgentRequester, _ func(context.Context) error) {
			leases.Store(id, acquisition{lease, request})
		},
	})
	acquired := func(s *sessionLedgerHarness) acquisition {
		t.Helper()
		got, ok := leases.Load(s.id)
		if !ok {
			t.Fatalf("no lease acquired by %s", s.id)
		}
		return got.(acquisition)
	}
	projects := circusv1connect.NewProjectServiceClient(browser, h.base)
	for _, variant := range []string{"direct", "symlinked ancestor"} {
		t.Run(variant, func(t *testing.T) {
			parent := t.TempDir()
			actual := filepath.Join(parent, "repo")
			must(t, os.Mkdir(actual, 0o700))
			initAgentRepo(t, actual)
			root := actual
			if variant == "symlinked ancestor" {
				alias := filepath.Join(h.dir, "alias")
				must(t, os.Symlink(parent, alias))
				root = filepath.Join(alias, "repo")
			}
			project, err := projects.CreateProject(t.Context(), connect.NewRequest(&pb.CreateProjectRequest{
				Name: variant, Locations: []*pb.Project_Location{{Device: "desk", Path: root}},
			}))
			must(t, err)
			id := project.Msg.GetProject().GetProjectId()
			setLedgerEnabled(t, t.Context(), projects, id, true)
			main := openSnapshotSession(t, h, t.Context(), browser, id)
			dir := main.checkSnapshots(root, true, true)
			const indexBody = "Run the project's shared test command."
			main.writeMemory(dir, map[string]string{"MEMORY.md": indexBody})
			mainLease := acquired(main)
			if lease := mainLease.lease; lease.GetConfig().GetLocal() || lease.GetSnapshotPathsReadOnly() ||
				lease.GetLedgerPath() != filepath.Join(dir, "ledger") || lease.GetMemoryPath() != filepath.Join(dir, "memory") {
				t.Fatalf("main lease snapshot paths: %v", lease)
			}
			agents := &daemonAgentTest{t: t, h: h, request: mainLease.request}
			created := agents.create(agents.createRequest("reader", "/fake memory-index"))
			agent := &sessionLedgerHarness{t: t, h: h, ctx: t.Context(), sessions: main.sessions, id: created.GetSessionId()}
			agent.waitFor("remote agent's index read", func() bool {
				s := agent.session()
				return s.GetTurnCount() > 0 && s.GetState() == pb.Session_STATE_IDLE
			})
			lease := acquired(agent).lease
			if lease.GetConfig().GetLocal() || !lease.GetSnapshotPathsReadOnly() ||
				lease.GetLedgerPath() != mainLease.lease.GetLedgerPath() || lease.GetMemoryPath() != mainLease.lease.GetMemoryPath() {
				t.Fatalf("agent lease snapshot paths: %v", lease)
			}
			cwds := lease.GetConfig().GetCwds()
			if len(cwds) == 0 {
				t.Fatal("agent lease has no start directory")
			}
			agent.checkSnapshots(cwds[0].GetCwd(), false, false)
			for _, kind := range []string{"ledger", "memory"} {
				requireAgentPathMissing(t, filepath.Join(root, ".circus", agent.session().GetName(), kind))
			}
			if !slices.ContainsFunc(agent.events(), func(e store.SessionEvent) bool {
				return e.Kind == "ASSISTANT" && strings.Contains(string(e.Payload), "memory index: "+indexBody)
			}) {
				t.Fatalf("agent did not receive the main session's memory index: %v", agent.events())
			}
		})
	}
}
