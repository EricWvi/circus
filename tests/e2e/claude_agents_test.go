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
	"github.com/EricWvi/circus/internal/testutil/fakemodel"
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
	var providerID, worktree string
	main := func(r *fakemodel.Request) *fakemodel.Response {
		<-stackReady
		result, created := r.ToolResult("toolu_create_agent")
		switch {
		case strings.Contains(r.System, "# Circus agent"):
			if r.HasTool(createTool) || r.Contains(createTool) || r.HasTool("mcp__circus__usage") || r.HasTool("AskUserQuestion") {
				return log.fail("an agent was offered delegation or question tools")
			}
			if !r.Contains(prompt) || !strings.Contains(r.System, strconv.Quote(worktree)+" on branch "+strconv.Quote(branch)) {
				return log.fail("agent task or workspace missing: %.500s", r.Last().Text())
			}
			select {
			case <-releaseAgent:
				return fakemodel.Text(reply)
			case <-r.Context().Done():
				return nil
			}
		case strings.Contains(r.Last().Text(), "<agent-notification>"):
			if !strings.Contains(r.Last().Text(), "<name>"+name+"</name>") ||
				!strings.Contains(r.Last().Text(), "<result>"+reply+"</result>") {
				return log.fail("unexpected agent notification: %.500s", r.Last().Text())
			}
			return fakemodel.Text(acknowledged)
		case created:
			if result.IsError || !strings.Contains(result.ResultText(), "worktree "+worktree+" on branch "+branch) {
				return log.fail("agent_create result: %+v", result)
			}
			return fakemodel.Text("I delegated the task.")
		case r.Assistants() == 0 && r.HasTool("ToolSearch") && !r.HasTool(createTool):
			return fakemodel.Tools(fakemodel.Use("toolu_find_create", "ToolSearch", map[string]any{"query": "select:" + createTool}))
		case r.HasTool(createTool) && r.Contains("Delegate a task"):
			return fakemodel.Tools(fakemodel.Use("toolu_create_agent", createTool, map[string]any{
				"name": name, "prompt": prompt, "provider": providerID, "model": claudeModel,
			}))
		default:
			return log.fail("the main session has no task or create tool: %v", r.Tools)
		}
	}
	s := newClaudeStack(t, fakemodel.Options{Main: main})
	initAgentRepo(t, s.dir)
	providerID, worktree = s.providerID, agentWorktree(s.dir, name)
	close(stackReady)
	s.startWorker()
	sess := s.open("default")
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
	if cwds := agent.Msg.GetConfig().GetCwds(); agent.Msg.GetTurnCount() != 1 || agent.Msg.GetConfig().GetPermissionMode() != "bypassPermissions" ||
		len(cwds) != 1 || cwds[0].GetCwd() != worktree {
		t.Fatalf("agent after its turn: %v", agent.Msg)
	}
	log.check(t)
}
