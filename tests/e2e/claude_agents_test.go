//go:build e2e && linux

package e2e

import (
	"encoding/json"
	"fmt"
	"os"
	"strconv"
	"strings"
	"testing"

	"connectrpc.com/connect"
	pb "github.com/EricWvi/circus/gen/go/circus/v1"
	"github.com/EricWvi/circus/gen/go/circus/v1/circusv1connect"
	"github.com/EricWvi/circus/internal/testutil/fakemodel"
	"path/filepath"
)

func TestClaudeAgentTurnNotifiesIdleMain(t *testing.T) {
	const name = "test-agent"
	const prompt = "Report the agent's result."
	const reply = "Agent finished its turn."
	const acknowledged = "I received the agent's result."
	const createTool = "mcp__circus__agent_create"
	const branch = "agent/" + name

	var log scriptLog
	releaseAgent := make(chan struct{})
	stackReady := make(chan struct{})
	var worktree, setup string
	main := func(r *fakemodel.Request) *fakemodel.Response {
		<-stackReady
		result, created := r.ToolResult("toolu_create_agent")
		switch {
		case strings.Contains(r.System, "# Circus agent"):
			if r.HasTool(createTool) || r.Contains(createTool) || r.HasTool("mcp__circus__usage") || r.HasTool("AskUserQuestion") {
				return log.fail("an agent was offered delegation or question tools")
			}
			if !r.Contains(prompt) || !strings.Contains(r.System, "Your working directory is "+strconv.Quote(worktree)+".") {
				return log.fail("agent task or workspace missing: %.500s", r.Last().Text())
			}
			select {
			case <-releaseAgent:
				return fakemodel.Text(reply)
			case <-r.Context().Done():
				return nil
			}
		case strings.Contains(r.Last().Text(), "<agent-notification>"):
			if !strings.Contains(r.Last().Text(), "<system-reminder>\n[SYSTEM NOTIFICATION - NOT USER INPUT]\n") ||
				!strings.Contains(r.Last().Text(), "</agent-notification>\n</system-reminder>") {
				return log.fail("unexpected notification wrapper: %.900q", r.Last().Text())
			}
			if !strings.Contains(r.Last().Text(), "<name>"+name+"</name>") ||
				!strings.Contains(r.Last().Text(), "<result>"+reply+"</result>") {
				return log.fail("unexpected agent notification: %.500s", r.Last().Text())
			}
			return fakemodel.Text(acknowledged)
		case created:
			if result.IsError || !strings.Contains(result.ResultText(), "created in "+worktree) {
				return log.fail("agent_create result: %+v", result)
			}
			return fakemodel.Text("I delegated the task.")
		case r.Assistants() == 0 && r.HasTool("ToolSearch") && !r.HasTool(createTool):
			return fakemodel.Tools(fakemodel.Use("toolu_find_create", "ToolSearch", map[string]any{"query": "select:" + createTool}))
		case r.HasTool(createTool) && r.Contains("Delegate a task"):
			if result, ok := r.ToolResult("toolu_worktree"); !ok {
				if !strings.Contains(r.System, "git worktree add -b <branch>") || !strings.Contains(r.System, setup) {
					return log.fail("missing worktree setup instructions")
				}
				relative := ".circus/worktrees/" + name
				return fakemodel.Tools(fakemodel.Use("toolu_worktree", "Bash", map[string]any{"command": "git worktree add -b " + branch + " " + relative + " HEAD && cd " + relative + " && bash " + shellQuote(setup)}))
			} else if result.IsError {
				return log.fail("worktree setup failed: %s", result.ResultText())
			}
			return fakemodel.Tools(fakemodel.Use("toolu_create_agent", createTool, map[string]any{
				"name": name, "cwd": worktree, "prompt": prompt, "model": claudeModel,
			}))
		default:
			return log.fail("the main session has no task or create tool: %v", r.Tools)
		}
	}
	s := newClaudeStack(t, fakemodel.Options{Main: main})
	initAgentRepo(t, s.dir)
	worktree = agentWorktree(s.dir, name)
	setup = filepath.Join(s.dir, ".circus", "worktree-setup.sh")
	script := `printf '%s' "$CIRCUS_WORKTREE" > setup.env`
	projects := circusv1connect.NewProjectServiceClient(s.h.browser(), s.h.base)
	_, err := projects.UpdateProject(s.ctx, connect.NewRequest(&pb.UpdateProjectRequest{ProjectId: s.project, SetupScript: &script}))
	must(t, err)
	close(stackReady)
	s.startWorker()
	sess := s.open("bypassPermissions")
	w := sess.watch(0)
	logOnFailure(t, w)
	w.expect(pb.SessionEvent_KIND_UNSPECIFIED)
	sess.send("Delegate a task", pb.InputPriority_INPUT_PRIORITY_NORMAL)
	first := durableUntil(t, w, func(e *pb.SessionEvent) bool { return e.GetKind() == pb.SessionEvent_KIND_RESULT })
	if eventString(t, first[len(first)-1], "result") != "I delegated the task." {
		log.check(t)
		t.Fatalf("first turn: %v", first[len(first)-1])
	}
	if state := sess.state(pb.Session_STATE_IDLE, pb.TurnOutcome_TURN_OUTCOME_COMPLETED); state.GetTurnCount() != 1 {
		t.Fatalf("main session after delegation: %v", state)
	}
	checkAgentWorktree(t, s.dir, name)
	if got := readFile(t, filepath.Join(worktree, "setup.env")); got != worktree {
		t.Fatalf("setup ran in %q", got)
	}
	s.waitFake(func(r *fakemodel.Request) bool {
		return strings.Contains(r.System, "# Circus agent") && r.Contains(prompt)
	})
	list, err := s.api.ListSessions(s.ctx, connect.NewRequest(&pb.ListSessionsRequest{ParentSessionId: sess.id}))
	must(t, err)
	agents := list.Msg.GetSessions()
	if len(agents) != 1 || agents[0].GetName() != name {
		t.Fatalf("created agent: %v", agents)
	}
	id := agents[0].GetSessionId()
	pid, _ := s.guardCommand(s.liveCLI(id))
	cwd, err := os.Readlink(fmt.Sprintf("/proc/%d/cwd", pid))
	must(t, err)
	if cwd != worktree {
		t.Fatalf("agent CLI cwd = %q, want %q", cwd, worktree)
	}
	log.check(t)
	close(releaseAgent)

	events := durableUntil(t, w, func(e *pb.SessionEvent) bool { return e.GetKind() == pb.SessionEvent_KIND_RESULT })
	if got := strings.Join(kinds(events), " "); got != "TURN_STARTED USER ASSISTANT RESULT" {
		t.Fatalf("agent notification turn: %s", got)
	}
	var note struct {
		Category  string `json:"circus_note"`
		Synthetic bool   `json:"isSynthetic"`
		Message   struct{ Content string }
	}
	must(t, json.Unmarshal([]byte(events[1].GetPayloadJson()), &note))
	if note.Category != "agent_stopped" || !note.Synthetic ||
		!strings.Contains(note.Message.Content, "<status>completed</status>\n<result>"+reply+"</result>") {
		t.Fatalf("agent note: %v", events[1])
	}
	if eventString(t, events[3], "result") != acknowledged {
		t.Fatalf("result of the notification turn: %v", events[3])
	}
	if state := sess.state(pb.Session_STATE_IDLE, pb.TurnOutcome_TURN_OUTCOME_COMPLETED); state.GetTurnCount() != 2 {
		t.Fatalf("main session after notification: %v", state)
	}
	agent, err := s.api.GetSession(s.ctx, connect.NewRequest(&pb.GetSessionRequest{SessionId: id}))
	must(t, err)
	if cwd := agent.Msg.GetConfig().GetCwd(); agent.Msg.GetTurnCount() != 1 || agent.Msg.GetConfig().GetPermissionMode() != "bypassPermissions" ||
		cwd != worktree {
		t.Fatalf("agent after its turn: %v", agent.Msg)
	}
	log.check(t)
}

func TestClaudeMainSessionSendsPeerMessage(t *testing.T) {
	const (
		teamTool = "mcp__circus__team"
		sendTool = "mcp__circus__session_send"
		teamID   = "toolu_peer_team"
		sendID   = "toolu_peer_send"
		ready    = "Ready for a peer message."
		task     = "Find the other main session and ask for its status."
		message  = "Please share your status."
		sent     = "I sent the status request."
		received = "I received the status request."
	)
	var log scriptLog
	defer log.check(t)
	namesReady := make(chan struct{})
	var aName, bName string
	call := func(r *fakemodel.Request, use fakemodel.ToolUse) *fakemodel.Response {
		if r.HasTool(use.Name) {
			return fakemodel.Tools(use)
		}
		if r.HasTool("ToolSearch") {
			return fakemodel.Tools(fakemodel.Use("find_"+use.ID, "ToolSearch", map[string]any{"query": "select:" + use.Name}))
		}
		return log.fail("tool %s is unavailable", use.Name)
	}
	model := func(r *fakemodel.Request) *fakemodel.Response {
		select {
		case <-namesReady:
		case <-r.Context().Done():
			return nil
		}
		last := r.Last()
		switch {
		case strings.Contains(last.Text(), "<peer-notification>"):
			if want := "<system-reminder>\n" + peerNotification(aName, "Admin", message) + "\n</system-reminder>"; last.Role != "user" || !strings.Contains(last.Text(), want) {
				return log.fail("peer notification role %q, content %q, want user message containing %q", last.Role, last.Text(), want)
			}
			return fakemodel.Text(received)
		case r.Contains(ready):
			return fakemodel.Text("Ready.")
		}
		if !r.Contains(task) {
			return log.fail("unexpected main session request: %.500s", last.Text())
		}
		if result, ok := r.ToolResult(sendID); ok {
			if result.IsError || result.ResultText() != "The message starts a new turn for "+bName+"." {
				return log.fail("session_send result: %+v", result)
			}
			return fakemodel.Text(sent)
		}
		if result, ok := r.ToolResult(teamID); ok {
			first, second, found := strings.Cut(result.ResultText(), "\n\n### "+bName+"\n")
			if result.IsError || !found || !strings.HasPrefix(first, "### "+aName+" (you)\n") ||
				!strings.Contains(first, "User: \"Admin\" · State: running · Archived: no · CLI alive: yes") ||
				!strings.Contains(second, "User: \"Admin\" · State: idle · Archived: no · CLI alive: yes") {
				return log.fail("team result: %+v (%s)", result, result.ResultText())
			}
			return call(r, fakemodel.Use(sendID, sendTool, map[string]any{"name": bName, "message": message}))
		}
		return call(r, fakemodel.Use(teamID, teamTool, map[string]any{}))
	}

	s := newClaudeStack(t, fakemodel.Options{Main: model})
	s.startWorker()
	a, b := s.open("default"), s.open("default")
	name := func(sess *sessionBrowser) string {
		t.Helper()
		reply, err := s.api.GetSession(s.ctx, connect.NewRequest(&pb.GetSessionRequest{SessionId: sess.id}))
		must(t, err)
		return reply.Msg.GetName()
	}
	aName, bName = name(a), name(b)
	close(namesReady)
	aWatch, bWatch := a.watch(0), b.watch(0)
	logOnFailure(t, aWatch)
	logOnFailure(t, bWatch)
	b.send(ready, pb.InputPriority_INPUT_PRIORITY_NORMAL)
	initial := durableUntil(t, bWatch, turnResult)
	if result := eventString(t, initial[len(initial)-1], "result"); result != "Ready." {
		t.Fatalf("B's initial result = %q, want %q", result, "Ready.")
	}
	b.state(pb.Session_STATE_IDLE, pb.TurnOutcome_TURN_OUTCOME_COMPLETED)

	a.send(task, pb.InputPriority_INPUT_PRIORITY_NORMAL)
	aEvents := durableUntil(t, aWatch, turnResult)
	if result := eventString(t, aEvents[len(aEvents)-1], "result"); result != sent {
		t.Fatalf("A's result = %q, want %q", result, sent)
	}
	bEvents := durableUntil(t, bWatch, turnResult)
	checkTurnInputs(t, bEvents, 2, peerTurnInput(aName, message))
	if result := eventString(t, bEvents[len(bEvents)-1], "result"); result != received {
		t.Fatalf("B's result = %q, want %q", result, received)
	}
	if state := b.state(pb.Session_STATE_IDLE, pb.TurnOutcome_TURN_OUTCOME_COMPLETED); state.GetTurnCount() != 2 {
		t.Fatalf("B after its peer notification turn: %v", state)
	}
}
