//go:build e2e && linux

package e2e

import (
	"os"
	"path/filepath"
	"strings"
	"syscall"
	"testing"

	pb "github.com/EricWvi/circus/gen/go/circus/v1"
	"github.com/EricWvi/circus/internal/testutil/fakemodel"
)

func remoteDone(t *testing.T, w *sessionWatch) []*pb.SessionEvent {
	t.Helper()
	events := durableUntil(t, w, func(e *pb.SessionEvent) bool { return e.GetKind() == pb.SessionEvent_KIND_RESULT })
	w.session.state(pb.Session_STATE_IDLE, pb.TurnOutcome_TURN_OUTCOME_COMPLETED)
	return events
}

func remoteWatch(t *testing.T, sess *sessionBrowser) *sessionWatch {
	t.Helper()
	w := sess.watch(0)
	logOnFailure(t, w)
	w.expect(pb.SessionEvent_KIND_UNSPECIFIED)
	return w
}

func restartRemoteWorker(t *testing.T, s *claudeStack, first *child, sess *sessionBrowser) {
	t.Helper()
	before, err := s.h.st.GetLease(s.ctx, sess.id)
	must(t, err)
	first.signal(t, syscall.SIGTERM)
	must(t, first.wait(t, eventWait))
	s.startWorker()
	sess.send("Check the new remote lease.", pb.InputPriority_INPUT_PRIORITY_NORMAL)
	wait(t, eventWait, func() bool {
		after, err := s.h.st.GetLease(s.ctx, sess.id)
		must(t, err)
		return after.Epoch > before.Epoch && after.WorkerID == s.h.worker.PrincipalID && after.BootID != before.BootID
	})
}

func TestClaudeRemotePromptContext(t *testing.T) {
	const start = "Check the original remote prompt."
	const subagent = "Check context from the device in this subagent."
	isSubagent := func(r *fakemodel.Request) bool {
		return r.Path == "/v1/messages" && strings.Contains(r.System, "cc_is_subagent=true;") && r.Contains(subagent)
	}
	options := fakemodel.Options{
		IsMain: func(r *fakemodel.Request) bool {
			return fakemodel.IsMainConversation(r) || isSubagent(r)
		},
		Main: func(r *fakemodel.Request) *fakemodel.Response {
			switch {
			case isSubagent(r):
				return fakemodel.Text("Subagent checked its context.")
			case r.Assistants() == 0 && r.Contains(start):
				return fakemodel.Tools(fakemodel.Use("toolu_context_agent", "Agent", map[string]any{
					"description": "Check device context", "prompt": subagent, "subagent_type": "general-purpose", "run_in_background": false,
				}))
			default:
				return fakemodel.Text("Context checked.")
			}
		},
	}
	s := newClaudeStack(t, options)
	s.enrollRemoteWorker()
	initAgentRepo(t, s.dir)
	agentGit(t, s.dir, "config", "user.name", "Device User")
	path := filepath.Join(s.dir, "CLAUDE.md")
	const instruction = "Use the device project context marker.\n"
	must(t, os.WriteFile(path, []byte(instruction), 0o600))

	firstWorker := s.startWorker()
	sess := s.openRemote("bypassPermissions")
	w := remoteWatch(t, sess)
	sess.send(start, pb.InputPriority_INPUT_PRIORITY_NORMAL)
	events := remoteDone(t, w)
	resultFor(t, events, "toolu_context_agent")

	first := s.waitFake(func(r *fakemodel.Request) bool { return r.Main && r.Assistants() == 0 && r.Contains(start) })
	sub := s.waitFake(func(r *fakemodel.Request) bool { return isSubagent(r) })
	device := "# Device\nFile and shell tools normally run on the user's device"
	cwd := " - Primary working directory: " + s.dir
	project := "Contents of " + path + " (project instructions, checked into the codebase):\n\n" + instruction
	startNote := strings.Index(first.System, device)
	if startNote < 0 || strings.Contains(first.System, project) || strings.Contains(first.System, cwd) {
		t.Fatalf("expected only the fixed device rule in the system prompt, without %q", project)
	}
	blocks := first.Messages[0].Content
	if len(blocks) < 3 || !strings.Contains(blocks[len(blocks)-3].Text, project) || blocks[len(blocks)-1].Text != start {
		t.Fatal("expected the device snapshot and user input in the same message")
	}
	snapshot := blocks[len(blocks)-2].Text
	for _, want := range []string{"# Device environment", cwd, "Is a git repository: true", "# gitStatus", "Current branch: main", "Git user: Device User", "Initial commit"} {
		if !strings.Contains(snapshot, want) {
			t.Fatalf("missing %q in %q", want, snapshot)
		}
	}
	for _, event := range events {
		if event.GetKind() == pb.SessionEvent_KIND_USER && strings.Contains(event.GetPayloadJson(), "# Device environment") {
			t.Fatal("device snapshot leaked into a user view event")
		}
	}
	rule, _, _ := strings.Cut(first.System[startNote:], "\n\n")
	const imageRule = `To see an image again, use Read on the path in "[Image: source: …]". Commands cannot reach that path. To process the image, use the original file on the device.`
	if !strings.Contains(rule, imageRule) || strings.Contains(rule, "Full output saved to:") {
		t.Fatalf("expected the worker path restriction to apply only to saved images, got %q", rule)
	}
	instructions := blocks[len(blocks)-3].Text
	// The CLI escapes reminder tags in hook output before sending it to the model.
	hookSnapshot := strings.ReplaceAll(snapshot, "<", "&lt;")
	if !strings.Contains(sub.Last().Text(), "SubagentStart hook additional context: "+rule+"\n\n"+hookSnapshot+"\n\n"+strings.TrimSuffix(strings.TrimPrefix(instructions, "<system-reminder>\n"), "</system-reminder>")) {
		t.Fatal("first subagent request lacks the device rule, snapshot and project context from SubagentStart")
	}

	must(t, os.WriteFile(path, []byte("Changed instructions"), 0o600))
	agentGit(t, s.dir, "config", "user.name", "Changed User")
	restartRemoteWorker(t, s, firstWorker, sess)
	remoteDone(t, w)
	second := s.waitFake(func(r *fakemodel.Request) bool { return r.Main && r.Contains("Check the new remote lease.") })
	if strings.Count(second.Text(), instructions) != 1 || strings.Contains(second.Text(), "Changed instructions") || strings.Count(second.Text(), snapshot) != 1 || strings.Contains(second.Text(), "Changed User") ||
		strings.Contains(second.Text(), "# Environment update") {
		t.Fatal("expected the original device snapshot and stable worker directory after restart")
	}
	if first.System != second.System {
		b := strings.Split(second.System, "\n")
		for i, a := range strings.Split(first.System, "\n") {
			if i == len(b) || a != b[i] {
				t.Fatalf("system prompt changed across leases at line %d (lengths %d and %d): first %q; second %q", i+1, len(first.System), len(second.System), a, b[min(i, len(b)-1)])
			}
		}
		t.Fatalf("system prompt changed across leases (lengths %d and %d)", len(first.System), len(second.System))
	}
}

func remoteBash(id, command string, background bool) fakemodel.ToolUse {
	input := map[string]any{"command": command, "description": "Run remote " + id}
	if background {
		input["run_in_background"] = true
	}
	return fakemodel.Use(id, "mcp__device__bash", input)
}

func TestClaudeRemoteBashCwd(t *testing.T) {
	const start = "Change the device working directory."
	var log scriptLog
	var project string
	main := func(r *fakemodel.Request) *fakemodel.Response {
		sub := filepath.Join(project, "sub")
		if r.Contains("Check the new remote lease.") {
			if result, ok := r.ToolResult("toolu_resumed_pwd"); !ok {
				return fakemodel.Tools(remoteBash("toolu_resumed_pwd", "pwd", false))
			} else if result.IsError || result.ResultText() != sub {
				return log.fail("pwd after restart: %+v, want %s", result, sub)
			}
			// Leaving the working dirs resets cwd to working_dirs[0].
			if result, ok := r.ToolResult("toolu_root_again"); !ok {
				return fakemodel.Tools(remoteBash("toolu_root_again", "cd ../..", false))
			} else if result.IsError || !strings.Contains(result.ResultText(), "Shell cwd was reset to "+project) ||
				!strings.Contains(result.ResultText(), "# Environment update\n - Primary working directory: "+project+" (was "+sub+")") {
				return log.fail("return to the start folder: %+v", result)
			}
			return fakemodel.Text("Device cwd survived the restart.")
		}
		steps := []struct {
			id, command, output string
			failed              bool
		}{
			{"toolu_cd", "cd sub", "# Environment update\n - Primary working directory: " + sub + " (was " + project + ")", false},
			{"toolu_pwd", "pwd", sub, false},
			{"toolu_fail", "cd .. && false", "Exit code 1", true},
			{"toolu_pwd_after_failure", "pwd", sub, false},
		}
		for _, step := range steps {
			result, ok := r.ToolResult(step.id)
			if !ok {
				return fakemodel.Tools(remoteBash(step.id, step.command, false))
			}
			if result.IsError != step.failed || !strings.Contains(result.ResultText(), step.output) ||
				(step.id != "toolu_cd" && strings.Contains(result.ResultText(), "# Environment update")) {
				return log.fail("%s: %+v, want %q", step.id, result, step.output)
			}
		}
		return fakemodel.Text("Changed the device cwd.")
	}
	s := newClaudeStack(t, fakemodel.Options{Main: main})
	t.Cleanup(func() { log.check(t) })
	project = s.dir
	s.enrollRemoteWorker()
	must(t, os.Mkdir(filepath.Join(project, "sub"), 0o700))
	first := s.startWorker()
	sess := s.openRemote("bypassPermissions")
	w := remoteWatch(t, sess)
	sess.send(start, pb.InputPriority_INPUT_PRIORITY_NORMAL)
	remoteDone(t, w)
	restartRemoteWorker(t, s, first, sess)
	remoteDone(t, w)
}
