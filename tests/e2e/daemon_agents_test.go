//go:build e2e && linux

package e2e

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"

	"connectrpc.com/connect"
	pb "github.com/EricWvi/circus/gen/go/circus/v1"
	"github.com/EricWvi/circus/gen/go/circus/v1/circusv1connect"
	"github.com/EricWvi/circus/internal/auth"
	"github.com/EricWvi/circus/internal/gitenv"
	"github.com/EricWvi/circus/internal/store"
	"github.com/EricWvi/circus/internal/testutil/fakeworker"
	"github.com/EricWvi/circus/internal/testutil/providertest"
	testwait "github.com/EricWvi/circus/internal/testutil/wait"
	"google.golang.org/protobuf/proto"
)

func agentGit(t *testing.T, dir string, args ...string) string {
	t.Helper()
	cmd := exec.CommandContext(testwait.Ctx(t), "git", args...)
	cmd.Dir = dir
	cmd.Env = append(gitenv.WithoutRepository(os.Environ()), "GIT_CONFIG_GLOBAL="+os.DevNull, "GIT_CONFIG_NOSYSTEM=1")
	out, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("git %v in %s: %v\n%s", args, dir, err, out)
	}
	return strings.TrimSpace(string(out))
}

func initAgentRepo(t *testing.T, dir string) string {
	t.Helper()
	agentGit(t, dir, "init", "--quiet", "--template=")
	agentGit(t, dir, "symbolic-ref", "HEAD", "refs/heads/main")
	agentGit(t, dir, "-c", "user.name=E2E", "-c", "user.email=e2e@example.test", "commit", "--quiet", "--allow-empty", "-m", "Initial commit")
	return agentGit(t, dir, "rev-parse", "HEAD")
}

func agentWorktree(dir, name string) string {
	return filepath.Join(dir, ".circus", "worktrees", name)
}

func checkAgentWorktree(t *testing.T, dir, name string) {
	t.Helper()
	path := agentWorktree(dir, name)
	info, err := os.Stat(path)
	must(t, err)
	if !info.IsDir() {
		t.Fatalf("worktree path %s is not a directory", path)
	}
	if got := agentGit(t, path, "symbolic-ref", "--short", "HEAD"); got != "agent/"+name {
		t.Fatalf("worktree branch = %q, want agent/%s", got, name)
	}
	ignore, err := os.Stat(filepath.Join(dir, ".circus", ".gitignore"))
	must(t, err)
	if !ignore.Mode().IsRegular() {
		t.Fatal(".circus/.gitignore is not a regular file")
	}
	agentGit(t, dir, "check-ignore", ".circus/worktrees/"+name)
}

func requireAgentPathMissing(t *testing.T, path string) {
	t.Helper()
	if _, err := os.Lstat(path); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("expected %s to be absent, stat error = %v", path, err)
	}
}

type daemonAgentTest struct {
	t       *testing.T
	h       *harness
	main    *sessionBrowser
	watch   *sessionWatch
	request fakeworker.AgentRequester
}

// Reuse the processes across cases. Each case gets its own project and main
// session, so names, inputs and worktrees are independent.
type daemonAgentStack struct {
	h       *harness
	browser *http.Client
	ops     sync.Map // Main session ID to fakeworker.AgentRequester.
}

func newDaemonAgentStack(t *testing.T, env ...string) *daemonAgentStack {
	t.Helper()
	return newDaemonAgentStackWithWorker(t, fakeworker.Options{}, env...)
}

func newDaemonAgentStackWithWorker(t *testing.T, opts fakeworker.Options, env ...string) *daemonAgentStack {
	t.Helper()
	return startDaemonAgentStack(t, newHarnessWithEnv(t, true, env), opts)
}

func startDaemonAgentStack(t *testing.T, h *harness, opts fakeworker.Options) *daemonAgentStack {
	t.Helper()
	s := &daemonAgentStack{h: h, browser: h.browser()}
	observe := opts.AgentOps
	opts.AgentOps = func(id string, lease *pb.SessionReply_Lease, request fakeworker.AgentRequester, release func(context.Context) error) {
		if lease.GetIdentity().GetParentSessionName() == "" {
			s.ops.Store(id, request)
		}
		if observe != nil {
			observe(id, lease, request, release)
		}
	}
	startFakeWorker(t, h, opts)
	return s
}

func (s *daemonAgentStack) open(t *testing.T, dir, script string) *daemonAgentTest {
	t.Helper()
	return s.openProject(t, dir, script, false)
}

func (s *daemonAgentStack) openProject(t *testing.T, dir, script string, ledgerAndIssues bool) *daemonAgentTest {
	t.Helper()
	projects := circusv1connect.NewProjectServiceClient(s.browser, s.h.base)
	api := circusv1connect.NewSessionServiceClient(s.browser, s.h.base)
	project, err := projects.CreateProject(testwait.Ctx(t), connect.NewRequest(&pb.CreateProjectRequest{
		Name: filepath.Base(t.Name()), Locations: []*pb.Project_Location{{Device: "desk", Path: dir}},
	}))
	must(t, err)
	projectID := project.Msg.GetProject().GetProjectId()
	if script != "" || ledgerAndIssues {
		_, err := projects.UpdateProject(testwait.Ctx(t), connect.NewRequest(&pb.UpdateProjectRequest{
			ProjectId: projectID, SetupScript: &script, LedgerAndIssues: &ledgerAndIssues,
		}))
		must(t, err)
	}

	main := openFakeSession(t, api, projectID)
	w := main.watch(0)
	logOnFailure(t, w)
	main.send("Ready for agents", pb.InputPriority_INPUT_PRIORITY_NORMAL)
	durableUntil(t, w, func(e *pb.SessionEvent) bool { return e.GetKind() == pb.SessionEvent_KIND_RESULT })
	main.state(pb.Session_STATE_IDLE, pb.TurnOutcome_TURN_OUTCOME_COMPLETED)
	request, ok := s.ops.LoadAndDelete(main.id)
	if !ok {
		t.Fatal("fake worker did not expose the main session's agent operations")
	}
	return &daemonAgentTest{t: t, h: s.h, main: main, watch: w, request: request.(fakeworker.AgentRequester)}
}

func (a *daemonAgentTest) call(req *pb.AgentRequest) *pb.AgentReply {
	a.t.Helper()
	ctx, cancel := context.WithTimeout(a.t.Context(), testwait.Timeout)
	defer cancel()
	reply, err := a.request(ctx, req)
	must(a.t, err)
	return reply
}

func (a *daemonAgentTest) createRequest(name, prompt string) *pb.AgentRequest {
	return &pb.AgentRequest{Op: &pb.AgentRequest_Create_{Create: &pb.AgentRequest_Create{
		Name: name, Prompt: prompt, Model: providertest.Model,
	}}}
}

func (a *daemonAgentTest) create(req *pb.AgentRequest) *pb.AgentReply_Created {
	a.t.Helper()
	reply := a.call(req)
	created := reply.GetCreated()
	if created.GetSessionId() == "" || created.GetAgent() == nil {
		a.t.Fatalf("Create %q = %v", req.GetCreate().GetName(), reply)
	}
	return created
}

func (a *daemonAgentTest) send(name, input string, interrupt bool) *pb.AgentReply {
	a.t.Helper()
	return a.call(&pb.AgentRequest{Op: &pb.AgentRequest_Send_{Send: &pb.AgentRequest_Send{
		Name: name, Text: input, Interrupt: interrupt,
	}}})
}

func requireAgentOK(t *testing.T, reply *pb.AgentReply) {
	t.Helper()
	if reply.GetOk() == nil {
		t.Fatalf("expected AgentReply.Ok, got %v", reply)
	}
}

func requireAgentRejection(t *testing.T, reply *pb.AgentReply, code pb.AgentReply_Rejected_Code) string {
	t.Helper()
	if rejected := reply.GetRejected(); rejected.GetCode() != code {
		t.Fatalf("expected agent rejection %s, got %v", code, reply)
	}
	return reply.GetRejected().GetMessage()
}

func (a *daemonAgentTest) session(id string) *sessionBrowser {
	return &sessionBrowser{t: a.t, ctx: a.main.ctx, api: a.main.api, id: id}
}

func agentNotes(t *testing.T, events []*pb.SessionEvent) []string {
	t.Helper()
	var notes []string
	for _, event := range events {
		if event.GetKind() != pb.SessionEvent_KIND_USER {
			continue
		}
		var payload struct {
			Category string          `json:"circus_note"`
			Message  json.RawMessage `json:"message"`
		}
		must(t, json.Unmarshal([]byte(event.GetPayloadJson()), &payload))
		if payload.Category == "agent_stopped" {
			var message struct{ Content string }
			must(t, json.Unmarshal(payload.Message, &message))
			notes = append(notes, message.Content)
		}
	}
	return notes
}

func (a *daemonAgentTest) note(name, status, result string) {
	a.t.Helper()
	events := durableUntil(a.t, a.watch, func(e *pb.SessionEvent) bool { return e.GetKind() == pb.SessionEvent_KIND_RESULT })
	notes := agentNotes(a.t, events)
	if len(notes) != 1 || !strings.Contains(notes[0], "<name>"+name+"</name>") ||
		!strings.Contains(notes[0], "<status>"+status+"</status>") || !strings.Contains(notes[0], result) {
		a.t.Fatalf("main turn notes = %q, want one %s note for %s containing %q", notes, status, name, result)
	}
	a.main.state(pb.Session_STATE_IDLE, pb.TurnOutcome_TURN_OUTCOME_COMPLETED)
}

func TestFakeWorkerAgentFastWithDaemon(t *testing.T) {
	s := newDaemonAgentStack(t)
	dir := t.TempDir()
	initAgentRepo(t, dir)
	a := s.open(t, dir, "")
	const name = "fast-agent"
	req := a.createRequest(name, "Check fast mode [fake fast off]")
	req.GetCreate().Fast = true
	created := a.create(req)
	a.note(name, "completed", "<status>completed</status>\n<fast>off (extra_usage_disabled)</fast>\n<result>")

	want := &pb.FastState{State: pb.FastState_STATE_OFF, Reason: "extra_usage_disabled"}
	child := a.session(created.GetSessionId()).state(pb.Session_STATE_IDLE, pb.TurnOutcome_TURN_OUTCOME_COMPLETED)
	if !child.GetConfig().GetFast() || !proto.Equal(child.GetAgent().GetFast(), want) {
		t.Fatalf("GetSession fast config = %t, state = %v, want true and %v", child.GetConfig().GetFast(), child.GetAgent().GetFast(), want)
	}
	list, err := a.main.api.ListSessions(a.main.ctx, connect.NewRequest(&pb.ListSessionsRequest{ParentSessionId: a.main.id}))
	must(t, err)
	if rows := list.Msg.GetSessions(); len(rows) != 1 || rows[0].GetSessionId() != child.GetSessionId() ||
		!rows[0].GetConfig().GetFast() || !proto.Equal(rows[0].GetAgent().GetFast(), want) {
		t.Fatalf("ListSessions = %v, want the fast agent with state %v", list.Msg, want)
	}
	listed := a.call(&pb.AgentRequest{Op: &pb.AgentRequest_List_{List: &pb.AgentRequest_List{}}})
	if rows := listed.GetAgents().GetAgents(); len(rows) != 1 || rows[0].GetName() != name ||
		!rows[0].GetFast() || !proto.Equal(rows[0].GetAgent().GetFast(), want) {
		t.Fatalf("agent_list = %v, want the fast agent with state %v", listed, want)
	}
}

func TestFakeWorkerAgentsWithDaemon(t *testing.T) {
	s := newDaemonAgentStack(t)
	t.Run("setup-in-worktree", func(t *testing.T) {
		dir := t.TempDir()
		base := initAgentRepo(t, dir)
		const name = "setup-agent"
		const suffix = "setup stdout\nsetup stderr\n"
		a := s.open(t, dir, `
set -eu
printf '%s\n' "$CIRCUS_AGENT_NAME" "$CIRCUS_WORKTREE" "$CIRCUS_PROJECT_DIR" > setup.env
printf 'discarded-start\n%09000d' 0
printf 'setup stdout\n'
printf 'setup stderr\n' >&2
`)
		created := a.create(a.createRequest(name, "first task after setup"))
		path := agentWorktree(dir, name)
		info := created.GetAgent()
		if info.GetPath() != path || info.GetBranch() != "agent/"+name || info.GetBaseCommit() != base ||
			info.GetSharedDirectory() || info.GetPreparing() {
			t.Fatalf("created workspace = %v", info)
		}
		if want := strings.Repeat("0", (8<<10)-len(suffix)) + suffix; created.GetSetupOutput() != want {
			t.Fatalf("setup output (%d bytes) ends in %q, want an 8 KiB tail ending in %q",
				len(created.GetSetupOutput()), recentOutput(created.GetSetupOutput()), suffix)
		}
		checkAgentWorktree(t, dir, name)
		env, err := os.ReadFile(filepath.Join(path, "setup.env"))
		must(t, err)
		if want := name + "\n" + path + "\n" + dir + "\n"; string(env) != want {
			t.Fatalf("setup environment = %q, want %q", env, want)
		}
		a.note(name, "completed", "first task after setup")
	})

	t.Run("shared-directory", func(t *testing.T) {
		// A directory inside the checkout would itself belong to a git worktree.
		dir, err := os.MkdirTemp(outsideDir, "shared-agent-")
		must(t, err)
		a := s.open(t, dir, "touch setup-ran; printf 'unexpected setup output'")
		const name = "shared-agent"
		created := a.create(a.createRequest(name, "first task in the shared directory"))
		info := created.GetAgent()
		if !info.GetSharedDirectory() || info.GetPath() != dir || info.GetBranch() != "" ||
			info.GetBaseCommit() != "" || info.GetPreparing() || created.GetSetupOutput() != "" {
			t.Fatalf("shared-directory Create = %v", created)
		}
		a.note(name, "completed", "first task in the shared directory")
		config := a.session(created.GetSessionId()).state(pb.Session_STATE_IDLE, pb.TurnOutcome_TURN_OUTCOME_COMPLETED).GetConfig()
		if cwd := config.GetCwd(); cwd != dir {
			t.Fatalf("shared-directory cwd = %v, want %s", cwd, dir)
		}
		requireAgentPathMissing(t, filepath.Join(dir, "setup-ran"))
		requireAgentPathMissing(t, agentWorktree(dir, name))
	})

	t.Run("setup-failure-frees-name", func(t *testing.T) {
		dir := t.TempDir()
		initAgentRepo(t, dir)
		a := s.open(t, dir, `
set -eu
if [ ! -f "$CIRCUS_PROJECT_DIR/allow-setup" ]; then
	touch incomplete
	printf 'discarded-start\n%09000d' 0
	printf 'setup failed on purpose\n' >&2
	exit 23
fi
printf 'setup succeeded\n'
`)
		const name = "retry-agent"
		req := a.createRequest(name, "run after successful setup")
		message := requireAgentRejection(t, a.call(req), pb.AgentReply_Rejected_CODE_PREPARATION_FAILED)
		const suffix = "setup failed on purpose\n"
		want := "Workspace preparation failed for agent retry-agent. The setup script failed. The setup output ended with “" + strings.Repeat("0", (8<<10)-len(suffix)) + suffix + "”."
		if message != want {
			t.Fatalf("setup failure message ends in %q (length %d), first line %q", recentOutput(message), len(message), strings.SplitN(message, "\n", 2)[0])
		}
		path := agentWorktree(dir, name)
		requireAgentPathMissing(t, path)
		if branch := agentGit(t, dir, "branch", "--list", "agent/"+name); branch != "" {
			t.Fatalf("failed setup left branch %q", branch)
		}
		if worktrees := agentGit(t, dir, "worktree", "list", "--porcelain"); strings.Contains(worktrees, path) {
			t.Fatalf("failed setup left a registered worktree: %s", worktrees)
		}
		stateFiles, err := filepath.Glob(filepath.Join(dir, ".git", "circus", "worktrees", name+"-*.state*"))
		must(t, err)
		if len(stateFiles) != 0 {
			t.Fatalf("failed setup left preparation records: %v", stateFiles)
		}
		must(t, os.WriteFile(filepath.Join(dir, "allow-setup"), nil, 0600))
		if got := a.create(req).GetSetupOutput(); got != "setup succeeded\n" {
			t.Fatalf("retry setup output = %q", got)
		}
		checkAgentWorktree(t, dir, name)
		a.note(name, "completed", "run after successful setup")
	})

	t.Run("operations", s.testOperations)
	t.Run("busy-limit", s.testBusyLimit)
	t.Run("archive-unarchive-and-delete", s.testArchiveAndDelete)

	shortWait := newDaemonAgentStack(t, "CIRCUS_E2E_AGENT_CREATE_WAIT=1500ms")
	t.Run("preparing-before-first-turn", shortWait.testPreparing)
	t.Run("restart-during-setup", shortWait.testSetupAfterRestart)
}

func recentOutput(s string) string { return s[max(0, len(s)-80):] }

// The FIFO keeps setup inside bash so killing the daemon leaves no helper
// processes behind. Each write admits one setup attempt to completion.
func agentSetupGate(t *testing.T, dir string) func() {
	t.Helper()
	path := filepath.Join(dir, "setup-gate")
	must(t, syscall.Mkfifo(path, 0600))
	f, err := os.OpenFile(path, os.O_RDWR, 0600)
	must(t, err)
	t.Cleanup(func() { _ = f.Close() })
	return func() {
		t.Helper()
		_, err := f.WriteString("continue\n")
		must(t, err)
	}
}

func checkAgentPreparing(t *testing.T, a *daemonAgentTest, created *pb.AgentReply_Created) {
	t.Helper()
	if info := created.GetAgent(); !info.GetPreparing() || info.GetPath() != "" || created.GetSetupOutput() != "" {
		t.Fatalf("Create while setup is blocked = %v", created)
	}
	session, err := a.main.api.GetSession(a.main.ctx, connect.NewRequest(&pb.GetSessionRequest{SessionId: created.GetSessionId()}))
	must(t, err)
	if !session.Msg.GetAgent().GetPreparing() || session.Msg.GetTurnCount() != 0 {
		t.Fatalf("agent started its first turn during setup: %v", session.Msg)
	}
}

func (s *daemonAgentStack) testPreparing(t *testing.T) {
	dir := t.TempDir()
	initAgentRepo(t, dir)
	release := agentSetupGate(t, dir)
	a := s.open(t, dir, `
set -eu
touch setup-started
read -r _ <>"$CIRCUS_PROJECT_DIR/setup-gate"
touch setup-finished
`)
	const name = "slow-setup"
	created := a.create(a.createRequest(name, "held until setup finishes"))
	checkAgentPreparing(t, a, created)
	path := agentWorktree(dir, name)
	testwait.For(t, func() bool {
		_, err := os.Stat(filepath.Join(path, "setup-started"))
		return err == nil
	})
	requireAgentPathMissing(t, filepath.Join(path, "setup-finished"))
	release()
	a.note(name, "completed", "held until setup finishes")
	state := a.session(created.GetSessionId()).state(pb.Session_STATE_IDLE, pb.TurnOutcome_TURN_OUTCOME_COMPLETED)
	if info := state.GetAgent(); info.GetPreparing() || info.GetPath() != path || state.GetTurnCount() != 1 {
		t.Fatalf("agent after slow setup: %v", state)
	}
	_, err := os.Stat(filepath.Join(path, "setup-finished"))
	must(t, err)
}

func (s *daemonAgentStack) testOperations(t *testing.T) {
	dir := t.TempDir()
	initAgentRepo(t, dir)
	a := s.open(t, dir, "")
	const name = "working-agent"
	req := a.createRequest(name, "first agent message")
	id := a.create(req).GetSessionId()
	child := a.session(id)
	a.note(name, "completed", "first agent message")
	requireAgentRejection(t, a.call(req), pb.AgentReply_Rejected_CODE_NAME_TAKEN)

	list := &pb.AgentRequest{Op: &pb.AgentRequest_List_{List: &pb.AgentRequest_List{}}}
	if entries := a.call(list).GetAgents().GetAgents(); len(entries) != 1 || entries[0].GetName() != name ||
		entries[0].GetSessionId() != id || entries[0].GetState() != pb.Session_STATE_IDLE || entries[0].GetTurnCount() != 1 {
		t.Fatalf("List after first turn = %v", entries)
	}
	usage := &pb.AgentRequest{Op: &pb.AgentRequest_Usage_{Usage: &pb.AgentRequest_Usage{}}}
	if entries := a.call(usage).GetUsage().GetEntries(); !slices.ContainsFunc(entries, func(m *pb.AgentReply_Usage_Entry) bool {
		return m.GetModelId() == providertest.Model && m.GetAgent() == pb.AgentKind_AGENT_KIND_CLAUDE_CODE && len(m.GetWindows()) != 0
	}) {
		t.Fatalf("Usage = %v", entries)
	}

	requireAgentOK(t, a.send(name, "normal follow-up", false))
	a.note(name, "completed", "normal follow-up")
	w := child.watch(0)
	startSlow := func(turn uint64) {
		t.Helper()
		requireAgentOK(t, a.send(name, "/fake slow 30", false))
		durableUntil(t, w, func(e *pb.SessionEvent) bool {
			return e.GetKind() == pb.SessionEvent_KIND_TURN_STARTED && eventString(t, e, "turn_no") == strconv.FormatUint(turn, 10)
		})
		w.until(durableContains(pb.SessionEvent_KIND_USER, "/fake slow 30"))
	}
	startSlow(3)
	requireAgentOK(t, a.send(name, "replacement task", true))
	a.note(name, "completed", "replacement task")
	if state := child.state(pb.Session_STATE_IDLE, pb.TurnOutcome_TURN_OUTCOME_COMPLETED); state.GetTurnCount() != 4 {
		t.Fatalf("agent after interrupting Send = %v", state)
	}

	startSlow(5)
	stop := &pb.AgentRequest{Op: &pb.AgentRequest_Stop_{Stop: &pb.AgentRequest_Stop{Name: name}}}
	requireAgentOK(t, a.call(stop))
	a.note(name, "stopped", name)
	child.state(pb.Session_STATE_IDLE, pb.TurnOutcome_TURN_OUTCOME_STOPPED)

	startSlow(6)
	shutdown := &pb.AgentRequest{Op: &pb.AgentRequest_Shutdown_{Shutdown: &pb.AgentRequest_Shutdown{Name: name}}}
	requireAgentOK(t, a.call(shutdown))
	requireAgentOK(t, a.call(shutdown))
	testwait.For(t, func() bool {
		lease, err := a.h.st.GetLease(t.Context(), id)
		must(t, err)
		return lease.WorkerID == ""
	})
	response, err := child.api.GetSession(child.ctx, connect.NewRequest(&pb.GetSessionRequest{SessionId: id}))
	must(t, err)
	state := response.Msg
	if outcome := state.GetLastTurnOutcome(); state.GetState() != pb.Session_STATE_READ_ONLY || state.GetAgent().GetShutdownAtUnixMs() == 0 ||
		(outcome != pb.TurnOutcome_TURN_OUTCOME_INTERRUPTED && outcome != pb.TurnOutcome_TURN_OUTCOME_STOPPED) {
		t.Fatalf("agent shutdown state = %v", state)
	}
	requireAgentRejection(t, a.send(name, "rejected after shutdown", false), pb.AgentReply_Rejected_CODE_SHUT_DOWN)
	if entries := a.call(list).GetAgents().GetAgents(); len(entries) != 1 || entries[0].GetSessionId() != id ||
		entries[0].GetState() != pb.Session_STATE_READ_ONLY {
		t.Fatalf("List after Shutdown = %v", entries)
	}
	read := &pb.AgentRequest{Op: &pb.AgentRequest_Read_{Read: &pb.AgentRequest_Read{Name: name, Turn: 4}}}
	if got := a.call(read).GetTranscript(); got.GetTurn() != 4 || got.GetTurns() != 6 || got.GetNextPageToken() != "" ||
		!strings.Contains(got.GetText(), "replacement task") || !strings.Contains(got.GetText(), "[completed]") {
		t.Fatalf("Read after Shutdown = %v", got)
	}
	// Complete a new main turn after the shutdown lease is gone so a stray
	// note would either have started its own turn or joined this one.
	a.main.send("Check for pending notifications", pb.InputPriority_INPUT_PRIORITY_NORMAL)
	durableUntil(t, a.watch, func(e *pb.SessionEvent) bool {
		return durableContains(pb.SessionEvent_KIND_RESULT, "Check for pending notifications")(e)
	})
	if state := a.main.state(pb.Session_STATE_IDLE, pb.TurnOutcome_TURN_OUTCOME_COMPLETED); state.GetTurnCount() != 6 {
		t.Fatalf("main session ran an extra turn: %v", state)
	}
	if notes := agentNotes(t, a.watch.durable); len(notes) != 4 {
		t.Fatalf("main received %d notes, want four (Create, Send, replacement, Stop): %q", len(notes), notes)
	}

	_, err = child.api.DeleteSession(child.ctx, connect.NewRequest(&pb.DeleteSessionRequest{SessionId: id}))
	must(t, err)
	requireAgentRejection(t, a.call(req), pb.AgentReply_Rejected_CODE_NAME_TAKEN)
	checkAgentWorktree(t, dir, name)
}

func (s *daemonAgentStack) testBusyLimit(t *testing.T) {
	dir := t.TempDir()
	initAgentRepo(t, dir)
	a := s.open(t, dir, "")
	ctx := testwait.Ctx(t)
	user := s.h.user()
	token, _, err := auth.CreateEnrollToken(ctx, s.h.st, user, store.KindWorker, time.Hour, time.Now())
	must(t, err)
	spare, err := auth.Enroll(ctx, s.h.st, auth.EnrollRequest{Token: token, Kind: store.KindWorker, Name: "spare", MachineID: "spare"}, time.Now())
	must(t, err)
	provider := providertest.Use(ctx, t, circusv1connect.NewProviderServiceClient(s.browser, s.h.base),
		circusv1connect.NewMachineServiceClient(s.browser, s.h.base), "Spare worker provider", spare.Identity.ID)
	providertest.Report(ctx, t, s.h.st, user, spare.Identity.ID, provider, providertest.Model)
	parent, err := a.main.api.GetSession(ctx, connect.NewRequest(&pb.GetSessionRequest{SessionId: a.main.id}))
	must(t, err)
	providertest.HoldWorkerSlot(ctx, t, a.main.api, s.h.base, spare, parent.Msg.GetProjectId())
	const spareModel = "spare-model"
	providertest.Report(ctx, t, s.h.st, user, spare.Identity.ID, provider, spareModel)
	// The requested model is offered by the worker whose slot is occupied.
	for i := range store.MaxBusyAgents {
		req := a.createRequest(fmt.Sprintf("queued-agent-%d", i), "waiting for an eligible worker")
		req.GetCreate().Model = spareModel
		created := a.create(req)
		if info := created.GetAgent(); info.GetPreparing() || info.GetBranch() != "agent/"+req.GetCreate().GetName() {
			t.Fatalf("queued agent workspace = %v", info)
		}
		a.session(created.GetSessionId()).state(pb.Session_STATE_QUEUED, pb.TurnOutcome_TURN_OUTCOME_UNSPECIFIED)
	}
	const extra = "over-the-limit"
	requireAgentRejection(t, a.call(a.createRequest(extra, "should not get a worktree")), pb.AgentReply_Rejected_CODE_LIMIT)
	requireAgentPathMissing(t, agentWorktree(dir, extra))
}

func (s *daemonAgentStack) testArchiveAndDelete(t *testing.T) {
	dir := t.TempDir()
	initAgentRepo(t, dir)
	a := s.open(t, dir, "")
	const name = "archive-agent"
	id := a.create(a.createRequest(name, "/fake slow 30")).GetSessionId()
	agent := a.session(id)
	agent.watch(0).until(durableContains(pb.SessionEvent_KIND_USER, "/fake slow 30"))
	archive := func(archived bool) {
		t.Helper()
		_, err := a.main.api.SetSessionsArchived(a.main.ctx, connect.NewRequest(&pb.SetSessionsArchivedRequest{
			SessionIds: []string{a.main.id}, Archived: archived,
		}))
		must(t, err)
	}
	archive(true)
	agent.state(pb.Session_STATE_IDLE, pb.TurnOutcome_TURN_OUTCOME_STOPPED)
	if state := a.main.state(pb.Session_STATE_IDLE, pb.TurnOutcome_TURN_OUTCOME_COMPLETED); state.GetArchivedAtUnixMs() == 0 || state.GetTurnCount() != 1 {
		t.Fatalf("archived main ran the notification turn: %v", state)
	}
	pending, err := a.h.st.PendingSessionInputs(a.main.ctx, a.main.id)
	must(t, err)
	if pending {
		t.Fatal("a held note could start a turn while the main session was archived")
	}

	archive(false)
	a.note(name, "stopped", name)
	if state := a.main.state(pb.Session_STATE_IDLE, pb.TurnOutcome_TURN_OUTCOME_COMPLETED); state.GetArchivedAtUnixMs() != 0 || state.GetTurnCount() != 2 {
		t.Fatalf("unarchived main after receiving the held note: %v", state)
	}

	const other = "running-agent"
	otherID := a.create(a.createRequest(other, "/fake slow 30")).GetSessionId()
	a.session(otherID).watch(0).until(durableContains(pb.SessionEvent_KIND_USER, "/fake slow 30"))
	_, err = a.main.api.DeleteSession(a.main.ctx, connect.NewRequest(&pb.DeleteSessionRequest{SessionId: a.main.id}))
	must(t, err)
	for _, deleted := range []string{a.main.id, id, otherID} {
		_, err := a.main.api.GetSession(a.main.ctx, connect.NewRequest(&pb.GetSessionRequest{SessionId: deleted}))
		if connect.CodeOf(err) != connect.CodeNotFound {
			t.Fatalf("GetSession after deleting main, id %s = %v, want not found", deleted, err)
		}
	}
	checkAgentWorktree(t, dir, name)
	checkAgentWorktree(t, dir, other)
}

func (s *daemonAgentStack) testSetupAfterRestart(t *testing.T) {
	dir := t.TempDir()
	base := initAgentRepo(t, dir)
	release := agentSetupGate(t, dir)
	a := s.open(t, dir, `
set -eu
test ! -e attempt-leftover
: > attempt-leftover
printf '%s\n' "$BASHPID" >> "$CIRCUS_PROJECT_DIR/setup-attempts"
read -r _ <>"$CIRCUS_PROJECT_DIR/setup-gate"
: > setup-finished
`)
	const name = "restarted-agent"
	created := a.create(a.createRequest(name, "run once after the daemon restarts"))
	checkAgentPreparing(t, a, created)
	path := agentWorktree(dir, name)
	waitAttempts := func(count int) []string {
		t.Helper()
		var attempts []string
		testwait.For(t, func() bool {
			data, err := os.ReadFile(filepath.Join(dir, "setup-attempts"))
			if errors.Is(err, os.ErrNotExist) {
				return false
			}
			must(t, err)
			attempts = strings.Fields(string(data))
			return len(attempts) >= count
		})
		return attempts
	}
	pid, err := strconv.Atoi(waitAttempts(1)[0])
	must(t, err)
	fields := processFields(pid)
	if len(fields) <= 19 || !processAlive(pid, fields[19]) {
		t.Fatalf("first setup process %d is not alive", pid)
	}

	// SIGTERM would let the daemon clean up the worktree itself.
	a.h.daemon.signal(t, syscall.SIGKILL)
	if err := a.h.daemon.wait(t, testwait.Timeout); err == nil {
		t.Fatal("daemon exited successfully after SIGKILL")
	}
	a.h.offline()
	reapExited(t, pid, fields[19], testwait.Timeout)
	_, err = os.Stat(filepath.Join(path, "attempt-leftover"))
	must(t, err)
	requireAgentPathMissing(t, filepath.Join(path, "setup-finished"))

	a.h.restartDaemon()
	if attempts := waitAttempts(2); len(attempts) != 2 || attempts[0] == attempts[1] {
		t.Fatalf("setup attempts after restart = %q, want two distinct processes", attempts)
	}
	checkAgentPreparing(t, a, created)
	release()
	a.note(name, "completed", "run once after the daemon restarts")
	state := a.session(created.GetSessionId()).state(pb.Session_STATE_IDLE, pb.TurnOutcome_TURN_OUTCOME_COMPLETED)
	if info := state.GetAgent(); info.GetPreparing() || info.GetPath() != path || info.GetBaseCommit() != base || state.GetTurnCount() != 1 {
		t.Fatalf("agent after retry: %v", state)
	}
	_, err = os.Stat(filepath.Join(path, "setup-finished"))
	must(t, err)
	checkAgentWorktree(t, dir, name)
}
