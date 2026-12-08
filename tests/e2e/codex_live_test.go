//go:build e2e && linux

package e2e

import (
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"testing"
	"time"

	"connectrpc.com/connect"
	pb "github.com/EricWvi/circus/gen/go/circus/v1"
	"github.com/EricWvi/circus/internal/testutil/fakemodel"
	"github.com/EricWvi/circus/internal/testutil/npmstub"
	testwait "github.com/EricWvi/circus/internal/testutil/wait"
)

func TestCodexLiveAgent(t *testing.T) {
	key := os.Getenv("CIRCUS_E2E_CODEX_API_KEY")
	if key == "" {
		t.Skip("set CIRCUS_E2E_CODEX_API_KEY to run the live Codex turn")
	}
	const (
		name   = "live-codex"
		model  = "gpt-5.4-mini"
		prompt = "Reply with OK."
		tool   = "mcp__circus__agent_create"
		callID = "toolu_create_codex"
	)
	var log scriptLog
	defer log.check(t)
	var providerID string
	ready := make(chan struct{})
	main := func(r *fakemodel.Request) *fakemodel.Response {
		select {
		case <-ready:
		case <-r.Context().Done():
			return nil
		}
		result, called := r.ToolResult(callID)
		if called && result.IsError {
			return log.fail("agent_create returned an error: %s", result.ResultText())
		}
		switch {
		case strings.Contains(r.Last().Text(), "<agent-notification>"):
			return fakemodel.Text("I received the Codex reply.")
		case called:
			return fakemodel.Text("I delegated to Codex.")
		case r.HasTool(tool):
			return fakemodel.Tools(fakemodel.Use(callID, tool, map[string]any{
				"name": name, "prompt": prompt, "provider": providerID, "model": model, "effort": "low",
			}))
		case r.HasTool("ToolSearch"):
			return fakemodel.Tools(fakemodel.Use("toolu_find_codex_create", "ToolSearch", map[string]any{"query": "select:" + tool}))
		default:
			return log.fail("agent_create and ToolSearch are unavailable")
		}
	}

	s := newClaudeStack(t, fakemodel.Options{Main: main})
	initAgentRepo(t, s.dir)
	registry := codexTestRegistry(t, s.registry)
	s.startWorker("CIRCUS_NPM_REGISTRY=" + registry)
	workerID := s.h.worker.PrincipalID
	testwait.For(t, func() bool { return codexWorkerAgent(t, s.ctx, s.machines, workerID) != nil })
	_, err := s.machines.SetWorkerAgent(s.ctx, connect.NewRequest(&pb.SetWorkerAgentRequest{
		WorkerId: workerID, Agent: pb.AgentKind_AGENT_KIND_CODEX, Install: true,
	}))
	must(t, err)
	deadline := time.Now().Add(agentWait)
	var installed *pb.WorkerAgent
	for time.Now().Before(deadline) {
		installed = codexWorkerAgent(t, s.ctx, s.machines, workerID)
		if agentRuns(installed) {
			break
		}
		time.Sleep(50 * time.Millisecond)
	}
	if !agentRuns(installed) {
		t.Fatalf("Codex did not install from the test registry: %v", installed)
	}
	providerID = createCodexAPIProvider(t, s.provs, key)
	selectCodexProvider(t, s.machines, workerID, providerID)
	testwait.For(t, func() bool {
		res, err := s.provs.GetProvider(s.ctx, connect.NewRequest(&pb.GetProviderRequest{ProviderId: providerID}))
		must(t, err)
		return slices.ContainsFunc(res.Msg.GetProvider().GetCodexCatalog().GetModels(), func(m *pb.CodexModelCatalog_Model) bool {
			return m.GetModelId() == model && slices.Contains(m.GetSupportedEfforts(), "low")
		})
	})
	close(ready)

	session := s.open("default")
	watch := session.watch(0)
	logOnFailure(t, watch)
	watch.expect(pb.SessionEvent_KIND_UNSPECIFIED)
	session.send("Delegate a short turn to Codex", pb.InputPriority_INPUT_PRIORITY_NORMAL)
	events := durableUntil(t, watch, turnResult)
	var notes []string
	for _, note := range agentNotes(t, events) {
		if strings.Contains(note, "<name>"+name+"</name>") {
			notes = append(notes, note)
		}
	}
	if len(notes) == 0 {
		events = durableUntil(t, watch, turnResult)
		notes = agentNotes(t, events)
	}
	if len(notes) != 1 || !strings.Contains(notes[0], "<name>"+name+"</name>") ||
		!strings.Contains(notes[0], "<status>completed</status>") {
		t.Fatalf("main session's Codex completion notes = %q", notes)
	}

	list, err := s.api.ListSessions(s.ctx, connect.NewRequest(&pb.ListSessionsRequest{ParentSessionId: session.id}))
	must(t, err)
	agents := list.Msg.GetSessions()
	if len(agents) != 1 || agents[0].GetConfig().GetAgent() != pb.AgentKind_AGENT_KIND_CODEX ||
		agents[0].GetLastTurnOutcome() != pb.TurnOutcome_TURN_OUTCOME_COMPLETED {
		t.Fatalf("Codex agent after its turn: %v", agents)
	}
	child := &sessionBrowser{t: t, ctx: s.ctx, api: s.api, id: agents[0].GetSessionId()}
	results := durableUntil(t, child.watch(0), turnResult)
	reply, failure, usage := codexResult(t, results[len(results)-1])
	if strings.TrimSpace(reply) == "" || failure != "" || usage.InputTokens <= 0 || usage.OutputTokens <= 0 {
		t.Fatalf("live Codex result = %q, error = %q, usage = %+v", reply, failure, usage)
	}
	if !strings.Contains(notes[0], "<result>"+reply+"</result>") {
		t.Fatalf("agent_stopped note = %q, want reply %q", notes[0], reply)
	}
}

// Serve both native packages via the same local registry the worker uses.
func codexTestRegistry(t *testing.T, claude *npmstub.Server) string {
	t.Helper()
	arch := map[string]string{"amd64": "x64", "arm64": "arm64"}[runtime.GOARCH]
	if arch == "" {
		t.Fatalf("no Codex npm package for %s", runtime.GOARCH)
	}
	pkg, err := npmstub.Lookup(filepath.Join(root, "package-lock.json"), "@openai/codex-linux-"+arch)
	must(t, err)
	tarball, err := npmstub.Tarball(pkg, filepath.Join(root, ".tmp", "npm-tarballs"))
	must(t, err)
	codex := npmstub.Start(pkg, tarball)
	t.Cleanup(codex.Close)
	registry := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.EscapedPath() == pkg.Path {
			codex.Config.Handler.ServeHTTP(w, r)
		} else {
			claude.Config.Handler.ServeHTTP(w, r)
		}
	}))
	t.Cleanup(registry.Close)
	return registry.URL
}
