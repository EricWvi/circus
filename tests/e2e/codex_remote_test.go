//go:build e2e && linux

package e2e

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/http/httptest"
	"net/http/httputil"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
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
	"github.com/EricWvi/circus/internal/credfile"
	"github.com/EricWvi/circus/internal/store"
	"github.com/EricWvi/circus/internal/testutil/fakemodel"
	"github.com/EricWvi/circus/internal/testutil/npmstub"
	testwait "github.com/EricWvi/circus/internal/testutil/wait"
)

const (
	nativeCodexName  = "native-codex"
	nativeCodexModel = "gpt-6.2-sol"
	nativeInitial    = "initial turn"
	nativeDeviceMark = "DEVICE_CHECKOUT_INSTRUCTIONS"
	publishMemory    = "Publish the project memory"
)

type nativeCodexTest struct {
	*claudeStack
	worker                   *child
	responses                *child
	proxy                    *daemonLinkProxy
	daemonNPM                *npmstub.Server
	workerNPM                string
	main                     *sessionBrowser
	agent                    *sessionBrowser
	workerConfig, workerData string
	checkout                 string
}

func newNativeCodexTest(t *testing.T, local bool, beforeAgent func(*nativeCodexTest)) *nativeCodexTest {
	t.Helper()
	const tool, callID = "mcp__circus__agent_create", "toolu_create_native_codex"
	const sendTool = "mcp__circus__agent_send"
	var log scriptLog
	t.Cleanup(func() { log.check(t) })
	ready := make(chan struct{})
	s := newClaudeStack(t, fakemodel.Options{Main: func(r *fakemodel.Request) *fakemodel.Response {
		select {
		case <-ready:
		case <-r.Context().Done():
			return nil
		}
		if strings.Contains(r.Last().Text(), publishMemory) {
			return fakemodel.Text("The project memory is ready to collect.")
		}
		for i := len(r.Messages) - 1; i >= 0; i-- {
			msg := r.Messages[i]
			if msg.Role != "user" {
				continue
			}
			for _, block := range msg.Content {
				if block.Type != "text" {
					continue
				}
				for _, line := range strings.Split(block.Text, "\n") {
					if prompt, ok := strings.CutPrefix(line, "Send this to Codex: "); ok {
						id := "toolu_send_" + strings.ReplaceAll(prompt, " ", "_")
						if sent, ok := r.ToolResult(id); ok {
							if sent.IsError {
								return log.fail("agent_send failed: %s", sent.ResultText())
							}
							return fakemodel.Text("I sent the input.")
						}
						if r.HasTool(sendTool) {
							return fakemodel.Tools(fakemodel.Use(id, sendTool, map[string]any{"name": nativeCodexName, "message": prompt}))
						}
						return fakemodel.Tools(fakemodel.Use(id+"_find", "ToolSearch", map[string]any{"query": "select:" + sendTool}))
					}
				}
			}
		}
		result, called := r.ToolResult(callID)
		switch {
		case strings.Contains(r.Last().Text(), "<agent-notification>"):
			if !strings.Contains(r.Last().Text(), "<system-reminder>\n[SYSTEM NOTIFICATION - NOT USER INPUT]\n") ||
				!strings.Contains(r.Last().Text(), "</agent-notification>\n</system-reminder>") {
				return log.fail("unexpected notification wrapper: %.900q", r.Last().Text())
			}
			return fakemodel.Text("I received the result.")
		case called && result.IsError:
			return log.fail("agent_create failed: %s", result.ResultText())
		case called:
			return fakemodel.Text("I delegated to Codex.")
		case r.HasTool(tool):
			return fakemodel.Tools(fakemodel.Use(callID, tool, map[string]any{
				"name": nativeCodexName, "cwd": filepath.Join(".circus", "worktrees", nativeCodexName), "prompt": nativeInitial, "model": nativeCodexModel, "effort": "low",
			}))
		case r.HasTool("ToolSearch"):
			return fakemodel.Tools(fakemodel.Use("toolu_find_agent_create", "ToolSearch", map[string]any{"query": "select:" + tool}))
		default:
			return log.fail("agent_create is unavailable")
		}
	}})
	localWorker := s.h.worker
	dataDir, workerConfig := filepath.Join(s.h.dir, "data"), filepath.Join(s.h.dir, "config")
	if !local {
		// This case observes the production tunnel retention period.
		ctx, cancel := context.WithTimeout(t.Context(), 4*time.Minute)
		t.Cleanup(cancel)
		s.ctx = ctx
		s.startWorker()
		s.enrollRemoteWorker()
		workerConfig = filepath.Join(s.h.dir, "remote-config")
		dataDir = filepath.Join(s.h.dir, "remote-data")
		must(t, credfile.Save(filepath.Join(workerConfig, "circus", "worker.json"), s.h.worker))
		must(t, credfile.Save(filepath.Join(s.h.dir, "config", "circus", "worker.json"), localWorker))
	}
	initAgentRepo(t, s.dir)
	must(t, os.MkdirAll(agentWorktree(s.dir, nativeCodexName), 0700))
	must(t, os.WriteFile(filepath.Join(s.dir, "AGENTS.md"), []byte("# Agent instructions\n"+nativeDeviceMark+"\n"), 0o600))
	agentGit(t, s.dir, "add", "AGENTS.md")
	agentGit(t, s.dir, "-c", "user.name=E2E", "-c", "user.email=e2e@example.test", "commit", "--quiet", "-m", "Add agent instructions")

	arch := map[string]string{"amd64": "x64", "arm64": "arm64"}[runtime.GOARCH]
	pkg, err := npmstub.Lookup(filepath.Join(root, "package-lock.json"), "@openai/codex-linux-"+arch)
	must(t, err)
	tarball, err := npmstub.Tarball(pkg, filepath.Join(root, ".tmp", "npm-tarballs"))
	must(t, err)
	daemonNPM := npmstub.Start(pkg, tarball)
	t.Cleanup(daemonNPM.Close)
	workerNPM := codexTestRegistry(t, s.registry)

	s.h.stopDaemon()
	credPath := filepath.Join(s.h.dir, "config/circus/daemon.json")
	device, err := credfile.Load(credPath)
	must(t, err)
	proxy := newDaemonLinkProxy(t, s.h.base)
	device.ControlPlaneURL = proxy.server.URL
	must(t, credfile.Save(credPath, device))
	s.h.env = append(s.h.env, "CIRCUS_NPM_REGISTRY="+daemonNPM.URL, "CIRCUS_E2E_EXECUTION_SITE=daemon")
	s.h.restartDaemon()

	cmd := exec.Command("node", filepath.Join(root, "tests/e2e/codex-responses.mjs"))
	responses := s.h.startCommandEnv(cmd, claudeEnv(s.h.env))
	var modelURL string
	testwait.For(t, func() bool {
		modelURL, _, _ = strings.Cut(responses.stdout.String(), "\n")
		return strings.HasPrefix(modelURL, "http://127.0.0.1:") && strings.HasSuffix(modelURL, "/v1")
	})

	provider := createCodexAPIProvider(t, s.provs, "fixture-key")
	home := filepath.Join(dataDir, "circus", "codex", fmt.Sprintf("%x", sha256.Sum256([]byte(provider))))
	config := fmt.Sprintf(`model_provider = "fixture"
web_search = "disabled"
[model_providers.fixture]
name = "Fixture"
base_url = %q
requires_openai_auth = false
wire_api = "responses"
[features]
apps = false
code_mode = true
[analytics]
enabled = false
`, modelURL)
	configHome := home
	if !local {
		configHome = filepath.Join(home, "remote", device.PrincipalID)
	}
	// Catalog reporting uses the provider's local app-server in both modes.
	for _, path := range []string{home, configHome} {
		must(t, os.MkdirAll(path, 0o700))
		must(t, os.WriteFile(filepath.Join(path, "config.toml"), []byte(config), 0o600))
	}

	h := &nativeCodexTest{
		claudeStack: s, responses: responses, proxy: proxy, daemonNPM: daemonNPM, workerNPM: workerNPM,
		checkout: agentWorktree(s.dir, nativeCodexName), workerConfig: workerConfig, workerData: dataDir,
	}
	if local {
		h.worker = h.startWorker("CIRCUS_NPM_REGISTRY="+workerNPM, "CIRCUS_E2E_EXECUTION_SITE=worker")
	} else {
		h.worker = h.startCodexWorker()
	}
	workerID := s.h.worker.PrincipalID
	testwait.For(t, func() bool { return codexWorkerAgent(t, s.ctx, s.machines, workerID) != nil })
	_, err = s.machines.SetWorkerAgent(s.ctx, connect.NewRequest(&pb.SetWorkerAgentRequest{
		WorkerId: workerID, Agent: pb.AgentKind_AGENT_KIND_CODEX, Install: true,
	}))
	must(t, err)
	wait(t, agentWait, func() bool { return agentRuns(codexWorkerAgent(t, s.ctx, s.machines, workerID)) })
	selectCodexProvider(t, s.machines, workerID, provider)
	testwait.For(t, func() bool {
		res, err := s.provs.GetProvider(s.ctx, connect.NewRequest(&pb.GetProviderRequest{ProviderId: provider}))
		must(t, err)
		return slices.ContainsFunc(workerModelList(res.Msg.GetProvider(), workerID), func(m *pb.OfferedModel) bool {
			return m.GetModelId() == nativeCodexModel && slices.Contains(m.GetSupportedEfforts(), "low")
		})
	})
	close(ready)
	h.main = s.openPlaced(&pb.SessionConfig{Model: claudeModel, PermissionMode: "default"}, true)
	if beforeAgent != nil {
		beforeAgent(h)
	}
	h.main.send("Create a native Codex agent", pb.InputPriority_INPUT_PRIORITY_NORMAL)
	testwait.For(t, func() bool {
		list, err := s.api.ListSessions(s.ctx, connect.NewRequest(&pb.ListSessionsRequest{ParentSessionId: h.main.id}))
		must(t, err)
		for _, agent := range list.Msg.GetSessions() {
			if agent.GetName() == nativeCodexName {
				h.agent = &sessionBrowser{t: t, ctx: s.ctx, api: s.api, id: agent.GetSessionId()}
				return true
			}
		}
		return false
	})
	// The first remote Open downloads and extracts the same native package the
	// worker just installed. Wait for setup before timing the turn itself.
	wait(t, agentWait, func() bool { return len(h.turns()) != 0 })
	h.completed(1)
	state := h.agent.state(pb.Session_STATE_IDLE, pb.TurnOutcome_TURN_OUTCOME_COMPLETED)
	if state.GetConfig().GetLocal() != local || state.GetPinnedWorkerId() != "" || state.GetLeaseWorkerId() != workerID ||
		state.GetConfig().GetAgent() != pb.AgentKind_AGENT_KIND_CODEX {
		t.Fatalf("Codex agent placement: %v", state)
	}
	first := h.modelRequests(nativeInitial)
	if len(first) == 0 || !first[0].Instructions || !first[0].CodeMode {
		t.Fatalf("initial model request did not receive device AGENTS.md and Code Mode: %+v", first)
	}
	h.file("patched.txt", "patched by Codex\n")
	return h
}

func (h *nativeCodexTest) startCodexWorker() *child {
	h.t.Helper()
	return h.startWorkerOnly("CIRCUS_NPM_REGISTRY="+h.workerNPM, "CIRCUS_E2E_EXECUTION_SITE=worker",
		"XDG_CONFIG_HOME="+h.workerConfig, "XDG_DATA_HOME="+h.workerData)
}

type codexModelRequest struct {
	Prompt, Text           string
	Instructions, CodeMode bool
	Developer              []string
	ToolOutput             []struct {
		CallID string `json:"call_id"`
		Output json.RawMessage
	}
}

func (h *nativeCodexTest) modelRequests(prompt string) []codexModelRequest {
	h.t.Helper()
	_, trace, _ := strings.Cut(h.responses.stdout.String(), "\n")
	var requests []codexModelRequest
	for line := range strings.SplitSeq(trace, "\n") {
		if line == "" {
			continue
		}
		var request codexModelRequest
		must(h.t, json.Unmarshal([]byte(line), &request))
		if request.Prompt == prompt {
			requests = append(requests, request)
		}
	}
	return requests
}

func (h *nativeCodexTest) send(prompt string) {
	h.t.Helper()
	h.main.send("Send this to Codex: "+prompt, pb.InputPriority_INPUT_PRIORITY_NORMAL)
}

func (h *nativeCodexTest) file(name, want string) {
	h.t.Helper()
	if got := readFile(h.t, filepath.Join(h.checkout, name)); got != want {
		h.t.Fatalf("%s = %q, want %q", name, got, want)
	}
}

func (h *nativeCodexTest) turns() []store.Turn {
	h.t.Helper()
	turns, err := h.h.st.ListTurns(h.ctx, store.TurnFilter{SessionID: h.agent.id, Limit: 10})
	must(h.t, err)
	return turns
}

func (h *nativeCodexTest) completed(count int) {
	h.t.Helper()
	wait(h.t, eventWait, func() bool {
		turns := h.turns()
		return len(turns) == count && slices.ContainsFunc(turns, func(turn store.Turn) bool {
			return turn.TurnNo == int64(count) && turn.Outcome == store.TurnCompleted
		})
	})
}

func (h *nativeCodexTest) startCommand(label string) (gate string, pid int, started string) {
	h.t.Helper()
	gate = filepath.Join(h.checkout, label+"-gate")
	must(h.t, syscall.Mkfifo(gate, 0o600))
	h.send(label + " disconnect")
	testwait.For(h.t, func() bool {
		data, err := os.ReadFile(filepath.Join(h.checkout, label+"-started"))
		if err != nil {
			return false
		}
		var parseErr error
		pid, parseErr = strconv.Atoi(strings.TrimSpace(string(data)))
		if parseErr != nil || pid <= 1 {
			return false
		}
		fields := processFields(pid)
		if len(fields) <= 19 {
			return false
		}
		started = fields[19]
		return true
	})
	return gate, pid, started
}

func releaseCodexCommand(t *testing.T, gate string) {
	t.Helper()
	var fd int
	testwait.For(t, func() bool {
		var err error
		fd, err = syscall.Open(gate, syscall.O_WRONLY|syscall.O_NONBLOCK|syscall.O_CLOEXEC, 0)
		if errors.Is(err, syscall.ENXIO) {
			return false
		}
		must(t, err)
		return true
	})
	defer syscall.Close(fd)
	_, err := syscall.Write(fd, []byte("continue\n"))
	must(t, err)
}

func TestNativeCodexRemoteAgent(t *testing.T) {
	h := newNativeCodexTest(t, false, nil)
	h.file("execution-site", "daemon\n")
	if got := h.daemonNPM.Gets(); got != 1 {
		t.Fatalf("daemon fetched the pinned Codex tarball %d times, want 1", got)
	}

	// Let the running command finish while the physical link is down.
	{
		gate, _, _ := h.startCommand("short")
		h.proxy.setOnline(false)
		h.h.offline()
		releaseCodexCommand(t, gate)
		testwait.For(t, func() bool {
			data, err := os.ReadFile(filepath.Join(h.checkout, "short-finished"))
			return err == nil && string(data) == "survived disconnect"
		})
		h.proxy.setOnline(true)
		h.h.readyDaemon()
		h.completed(2)
		if !slices.ContainsFunc(h.modelRequests("short disconnect"), func(r codexModelRequest) bool {
			for _, output := range r.ToolOutput {
				if output.CallID == "short disconnect" && strings.Contains(string(output.Output), "survived disconnect") {
					return true
				}
			}
			return false
		}) {
			t.Fatal("model did not receive the completed command's output")
		}
	}

	// Keep the daemon offline until retention expires, then enqueue a new input.
	{
		_, pid, started := h.startCommand("long")
		h.proxy.setOnline(false)
		h.h.offline()
		wait(t, 137*time.Second, func() bool {
			return slices.ContainsFunc(h.turns(), func(turn store.Turn) bool {
				return turn.TurnNo == 3 && turn.Outcome == store.TurnInterrupted
			})
		})
		testwait.For(t, func() bool { return !processAlive(pid, started) })
		if _, err := os.Stat(filepath.Join(h.checkout, "long-finished")); !errors.Is(err, os.ErrNotExist) {
			t.Fatalf("the interrupted command finished: %v", err)
		}
		db, err := sql.Open("sqlite", "file:"+h.h.db+"?mode=ro&_pragma=busy_timeout(5000)")
		must(t, err)
		defer db.Close()
		var all, held int
		must(t, db.QueryRowContext(h.ctx, `SELECT count(*), coalesce(sum(state = 'pending' AND deferred = 1), 0)
			FROM session_inputs WHERE session_id = ? AND note = 'codex_environment_disconnected'`, h.agent.id).Scan(&all, &held))
		if all != 1 || held != 1 || len(h.turns()) != 3 {
			t.Fatalf("disconnect note count = %d, held = %d, turns = %v", all, held, h.turns())
		}

		h.send("after expiry")
		testwait.For(t, func() bool {
			res, err := h.api.GetSession(h.ctx, connect.NewRequest(&pb.GetSessionRequest{SessionId: h.agent.id}))
			must(t, err)
			return res.Msg.GetQueueReason() == pb.QueueReason_QUEUE_REASON_DEVICE_OFFLINE
		})
		if len(h.turns()) != 3 || len(h.modelRequests("after expiry")) != 0 {
			t.Fatal("the pending input started a turn while the device was offline")
		}
		// The disconnected daemon may be in its maximum reconnect backoff.
		// After verifying the old command is gone, return the device with
		// a fresh connection and the same installed binary cache.
		h.h.stopDaemon()
		h.proxy.setOnline(true)
		h.h.restartDaemon()
		h.completed(4)
		h.file("recovered", "daemon\n")
		const note = "The execution device disconnected."
		resumed := h.modelRequests("after expiry")
		if len(resumed) == 0 || !strings.Contains(resumed[0].Text, note) {
			t.Fatal("the next input did not deliver the disconnect note")
		}
		must(t, db.QueryRowContext(h.ctx, `SELECT count(*) FROM session_inputs
			WHERE session_id = ? AND note = 'codex_environment_disconnected' AND state = 'persisted'`, h.agent.id).Scan(&all))
		if all != 1 {
			t.Fatalf("persisted disconnect notes = %d, want 1", all)
		}
	}

	// Restart the worker process with the same identity and data directory.
	{
		before, err := h.h.st.GetSession(h.ctx, h.agent.id, time.Now().UnixMilli())
		must(t, err)
		h.worker.signal(t, syscall.SIGTERM)
		must(t, h.worker.wait(t, testwait.Timeout))
		h.worker = h.startCodexWorker()
		h.send("after restart")
		h.completed(5)
		h.file("resumed", "daemon\n")
		after, err := h.h.st.GetSession(h.ctx, h.agent.id, time.Now().UnixMilli())
		must(t, err)
		if before.CodexThreadID == "" || before.CodexThreadID != after.CodexThreadID ||
			after.PinnedWorkerID != "" || before.LastLeaseWorkerID != h.h.worker.PrincipalID ||
			before.LastLeaseWorkerID != after.LastLeaseWorkerID || before.LastLeaseProviderID != after.LastLeaseProviderID {
			t.Fatalf("worker restart changed thread or placement: before %v, after %v", before, after)
		}
		if got := h.daemonNPM.Gets(); got != 1 {
			t.Fatalf("daemon downloaded the cached Codex tarball again, total %d", got)
		}
	}
}

func TestNativeCodexLocalAgent(t *testing.T) {
	h := newNativeCodexTest(t, true, nil)
	h.file("execution-site", "worker\n")
	if got := h.daemonNPM.Gets(); got != 0 {
		t.Fatalf("local mode fetched a daemon Codex binary %d times", got)
	}
}

func TestNativeCodexLocalProjectMemory(t *testing.T) {
	testNativeCodexProjectMemory(t, true)
}

func TestNativeCodexRemoteProjectMemory(t *testing.T) {
	testNativeCodexProjectMemory(t, false)
}

func testNativeCodexProjectMemory(t *testing.T, local bool) {
	t.Helper()
	const index = "# Project memory\n\n- [Fixture topic](fixture.md) — instructions for the project.\n"
	const topic = "---\nname: Fixture topic\ndescription: Instructions for the project\ntype: project\n---\n\nThe fixture's topic body.\n"
	var memoryPath string
	h := newNativeCodexTest(t, local, func(h *nativeCodexTest) {
		snapshot := &sessionLedgerHarness{t: t, h: h.h, ctx: h.ctx, id: h.main.id}
		row := snapshot.waitMemory("main session memory snapshot", func(row store.SessionLedger) bool {
			return row.State == store.SessionLedgerReady
		})
		memoryPath = row.Path
		must(t, os.WriteFile(filepath.Join(memoryPath, "MEMORY.md"), []byte(index), 0o600))
		must(t, os.WriteFile(filepath.Join(memoryPath, "fixture.md"), []byte(topic), 0o600))
		h.main.send(publishMemory, pb.InputPriority_INPUT_PRIORITY_NORMAL)
		h.main.state(pb.Session_STATE_IDLE, pb.TurnOutcome_TURN_OUTCOME_COMPLETED)
		snapshot.waitMemory("merged memory installed in the main session", func(row store.SessionLedger) bool {
			return row.BaseCommit != "" && !row.CollectionDue() && row.ChangesetID == "" && row.Pending == ""
		})
		memory := circusv1connect.NewMemoryServiceClient(h.h.browser(), h.h.base)
		for name, want := range map[string]string{"MEMORY.md": index, "fixture.md": topic} {
			got, err := memory.GetMemoryFile(h.ctx, connect.NewRequest(&pb.GetMemoryFileRequest{ProjectId: h.project, Path: name}))
			must(t, err)
			if got.Msg.GetContent() != want {
				t.Fatalf("merged %s = %q, want %q", name, got.Msg.GetContent(), want)
			}
		}
	})
	requests := h.modelRequests(nativeInitial)
	wantLocation := "The memory directory is " + memoryPath
	if !local {
		wantLocation += " on the device"
	}
	if !slices.ContainsFunc(requests[0].Developer, func(message string) bool {
		return strings.Contains(message, "This is the project's shared memory, written by the main sessions.") &&
			strings.Contains(message, wantLocation+". Below is its index, MEMORY.md.") &&
			strings.Contains(message, "front matter (`name`, `description`, `metadata.type`)") &&
			strings.Contains(message, "Memories can be stale.") &&
			strings.Contains(message, "The memory directory is read-only for you.") &&
			strings.Contains(message, strings.TrimSpace(index)) &&
			!strings.Contains(message, strings.TrimSpace(topic))
	}) {
		t.Fatalf("first Codex request is missing the read-only memory index from %q: %+v", memoryPath, requests[0])
	}
}

type daemonLinkProxy struct {
	server *httptest.Server
	mu     sync.Mutex
	online bool
	conns  map[net.Conn]struct{}
}

func newDaemonLinkProxy(t *testing.T, target string) *daemonLinkProxy {
	t.Helper()
	upstream, err := url.Parse(target)
	must(t, err)
	proxy := &daemonLinkProxy{online: true, conns: make(map[net.Conn]struct{})}
	backend := httputil.NewSingleHostReverseProxy(upstream)
	proxy.server = httptest.NewUnstartedServer(backend)
	proxy.server.Config.ConnState = func(conn net.Conn, state http.ConnState) {
		proxy.mu.Lock()
		defer proxy.mu.Unlock()
		switch state {
		case http.StateNew:
			if !proxy.online {
				_ = conn.Close()
			} else {
				proxy.conns[conn] = struct{}{}
			}
		case http.StateClosed:
			delete(proxy.conns, conn)
		}
	}
	proxy.server.Start()
	t.Cleanup(func() {
		proxy.setOnline(false)
		proxy.server.Close()
	})
	return proxy
}

func (p *daemonLinkProxy) setOnline(online bool) {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.online = online
	if !online {
		for conn := range p.conns {
			_ = conn.Close()
		}
		clear(p.conns)
	}
}
