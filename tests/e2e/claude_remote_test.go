//go:build e2e && linux

package e2e

import (
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"connectrpc.com/connect"
	pb "github.com/EricWvi/circus/gen/go/circus/v1"
	"github.com/EricWvi/circus/internal/auth"
	"github.com/EricWvi/circus/internal/credfile"
	"github.com/EricWvi/circus/internal/store"
	"github.com/EricWvi/circus/internal/testutil/fakemodel"
	"github.com/google/uuid"
)

func TestClaudeRemoteFileSymlinks(t *testing.T) {
	const file = "file.txt"
	const marker = "Check remote file symlinks"
	const projectText = "text from the project"
	const outsideText = "text from outside the project"
	uses := []fakemodel.ToolUse{
		fakemodel.Use("toolu_inside", "mcp__device__read", map[string]any{"file_path": "in/" + file}),
		fakemodel.Use("toolu_read", "mcp__device__read", map[string]any{"file_path": "out/" + file}),
		fakemodel.Use("toolu_write", "mcp__device__write", map[string]any{"file_path": "out/new.txt", "content": "replacement"}),
		fakemodel.Use("toolu_edit", "mcp__device__edit", map[string]any{"file_path": "out/" + file, "old_string": outsideText, "new_string": "replacement"}),
	}
	var project, outside string
	var log scriptLog
	main := func(r *fakemodel.Request) *fakemodel.Response {
		// Check earlier results before issuing the next call.
		for i, use := range uses {
			result, ok := r.ToolResult(use.ID)
			if !ok {
				return fakemodel.Tools(use)
			}
			if i == 0 {
				if result.IsError || !strings.Contains(result.ResultText(), projectText) {
					return log.fail("inside read: %+v", result)
				}
				continue
			}
			path := file
			if i == 2 {
				path = "new.txt"
			}
			want := fmt.Sprintf("out/%s resolves to %s, which is outside the working directory %s. Use the real path; access outside the working directory needs the user's approval.", path, filepath.Join(outside, path), project)
			if !result.IsError || !strings.Contains(result.ResultText(), want) || strings.Contains(result.ResultText(), outsideText) {
				return log.fail("%s: %+v, want %q", use.ID, result, want)
			}
		}
		return fakemodel.Text("All remote file checks completed.")
	}
	s := newClaudeStack(t, fakemodel.Options{
		Main: main,
		IsMain: func(r *fakemodel.Request) bool {
			return r.Path == "/v1/messages" && r.HasTool("mcp__device__read") && r.Contains(marker)
		},
	})
	project = s.dir
	outside, err := os.MkdirTemp(outsideDir, "outside-project-")
	must(t, err)
	t.Cleanup(func() { _ = os.RemoveAll(outside) })
	inside := filepath.Join(project, "inside")
	must(t, os.Mkdir(inside, 0o700))
	must(t, os.WriteFile(filepath.Join(inside, file), []byte(projectText), 0o600))
	must(t, os.WriteFile(filepath.Join(outside, file), []byte(outsideText), 0o600))
	must(t, os.Symlink(inside, filepath.Join(project, "in")))
	must(t, os.Symlink(outside, filepath.Join(project, "out")))

	s.enrollRemoteWorker()
	s.startWorker()
	created, err := s.api.CreateSession(s.ctx, connect.NewRequest(&pb.CreateSessionRequest{
		Orchestrator:    true,
		ClientRequestId: uuid.NewString(), ProjectId: s.project, PinnedWorkerId: &s.h.worker.PrincipalID,
		Config: &pb.SessionConfig{Model: claudeModel, PermissionMode: "acceptEdits"},
	}))
	must(t, err)
	session := created.Msg.GetSession()
	if session.GetConfig().GetLocal() || session.GetPinnedWorkerId() != s.h.worker.PrincipalID {
		t.Fatalf("expected a remote session pinned to the remote worker: %v", session)
	}
	sess := &sessionBrowser{t: t, ctx: s.ctx, api: s.api, id: session.GetSessionId()}
	w := sess.watch(0)
	logOnFailure(t, w)
	w.expect(pb.SessionEvent_KIND_UNSPECIFIED)
	sess.send(marker, pb.InputPriority_INPUT_PRIORITY_NORMAL)
	events := durableUntil(t, w, func(e *pb.SessionEvent) bool { return e.GetKind() == pb.SessionEvent_KIND_RESULT })
	log.check(t)
	for _, use := range uses {
		resultFor(t, events, use.ID)
	}
	sess.state(pb.Session_STATE_IDLE, pb.TurnOutcome_TURN_OUTCOME_COMPLETED)
	if got := readFile(t, filepath.Join(outside, file)); got != outsideText {
		t.Fatalf("outside file changed to %q", got)
	}
	if _, err := os.Stat(filepath.Join(outside, "new.txt")); !os.IsNotExist(err) {
		t.Fatalf("outside file should not be created, stat returned %v", err)
	}
}

func (s *claudeStack) enrollRemoteWorker() {
	s.t.Helper()
	// Start the worker as a machine distinct from the desk daemon's.
	token, _, err := auth.CreateEnrollToken(s.ctx, s.h.st, s.h.user(), store.KindWorker, time.Hour, time.Now())
	must(s.t, err)
	worker, err := auth.Enroll(s.ctx, s.h.st, auth.EnrollRequest{
		Token: token, Kind: store.KindWorker, Name: "remote", MachineID: "remote-worker", OS: "linux", Arch: "amd64",
	}, time.Now())
	must(s.t, err)
	devices, err := s.h.st.ListIdentities(s.ctx, store.KindDevice, s.h.user())
	must(s.t, err)
	if len(devices) != 1 || devices[0].MachineID == "" || devices[0].MachineID == worker.Identity.MachineID {
		s.t.Fatal("expected the daemon and worker to have distinct machine IDs")
	}
	s.h.worker = credfile.File{ControlPlaneURL: s.h.base, Role: credfile.RoleWorker, PrincipalID: worker.Identity.ID, Token: worker.Token}
	must(s.t, credfile.Save(filepath.Join(s.h.dir, "config", "circus", "worker.json"), s.h.worker))
	// The worker reports its machine in every Hello: an instance of its own
	// makes it another machine than the desk daemon's, and lets it run
	// beside a worker of this machine (one worker per machine).
	s.workerEnv = append(s.workerEnv, "CIRCUS_INSTANCE=remote-worker")
	s.choose(s.providerID)
}

func (s *claudeStack) openRemote(mode string) *sessionBrowser {
	s.t.Helper()
	return s.openPlaced(&pb.SessionConfig{Model: claudeModel, PermissionMode: mode}, false)
}
