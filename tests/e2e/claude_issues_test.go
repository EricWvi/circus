//go:build e2e && linux

package e2e

import (
	"fmt"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"

	"connectrpc.com/connect"
	pb "github.com/EricWvi/circus/gen/go/circus/v1"
	"github.com/EricWvi/circus/gen/go/circus/v1/circusv1connect"
	"github.com/EricWvi/circus/internal/testutil/fakemodel"
)

func TestClaudeLocalIssueFiles(t *testing.T) {
	testClaudeIssueFiles(t, false)
}

func TestClaudeRemoteIssueFiles(t *testing.T) {
	testClaudeIssueFiles(t, true)
}

func testClaudeIssueFiles(t *testing.T, remote bool) {
	t.Helper()
	const (
		input        = "Create, export and revise an issue."
		title        = "Installer retry"
		body         = "Original issue body · 初稿\r\n\r\nKeep the trailing space. "
		edited       = "## Summary\n\nInstaller retry has been verified.\n"
		export       = ".circus/tmp/exported-issue.md"
		revision     = "revision.md"
		done         = "The issue was created, exported and updated."
		explore      = "Try to comment on issue #1 as Explore."
		explorerDone = "The issue comment was denied."
	)
	var log scriptLog
	var exportPath string
	ready := make(chan struct{})

	// Claude Code can defer MCP tool definitions until the model selects them.
	call := func(r *fakemodel.Request, use fakemodel.ToolUse) *fakemodel.Response {
		if r.HasTool(use.Name) {
			return fakemodel.Tools(use)
		}
		search := "find_" + use.ID
		if _, searched := r.ToolUse(search); !searched && r.HasTool("ToolSearch") {
			return fakemodel.Tools(fakemodel.Use(search, "ToolSearch", map[string]any{"query": "select:" + use.Name}))
		}
		return log.fail("tool %s is unavailable: %v", use.Name, r.Tools)
	}
	isExplore := func(r *fakemodel.Request) bool {
		return r.Path == "/v1/messages" && strings.Contains(r.System, "cc_is_subagent=true;") && r.Contains(explore)
	}
	main := func(r *fakemodel.Request) *fakemodel.Response {
		<-ready
		if isExplore(r) {
			const id = "toolu_explore_comment"
			result, ok := r.ToolResult(id)
			if !ok {
				return call(r, fakemodel.Use(id, "mcp__circus__issue_comment", map[string]any{"issue": 1, "body": "This comment must be denied."}))
			}
			if !result.IsError || !strings.Contains(result.ResultText(), "Subagents cannot change issues or manage agents. Report back to your parent, which can do it.") {
				return log.fail("Explore issue_comment result: %q (error: %t)", result.ResultText(), result.IsError)
			}
			return fakemodel.Text(explorerDone)
		}
		if result, ok := r.ToolResult("toolu_issue_create"); !ok {
			return call(r, fakemodel.Use("toolu_issue_create", "mcp__circus__issue_create", map[string]any{
				"title": title, "body": body, "type": "bug", "priority": "p1",
			}))
		} else if result.IsError || result.ResultText() != "Created #1." {
			return log.fail("issue_create result: %q (error: %t)", result.ResultText(), result.IsError)
		}
		if result, ok := r.ToolResult("toolu_issue_read"); !ok {
			return call(r, fakemodel.Use("toolu_issue_read", "mcp__circus__issue_read", map[string]any{"issue": "#1", "to_file": export}))
		} else {
			text := result.ResultText()
			written := fmt.Sprintf("Body written to %s (%d bytes).", strconv.Quote(exportPath), len(body))
			if result.IsError || !strings.Contains(text, "# #1 "+title+"\n") ||
				!strings.Contains(text, written) || strings.Contains(text, "Original issue body") {
				return log.fail("issue_read result: %q (error: %t), want issue metadata and %q", text, result.IsError, written)
			}
		}
		if result, ok := r.ToolResult("toolu_issue_update"); !ok {
			return call(r, fakemodel.Use("toolu_issue_update", "mcp__circus__issue_update", map[string]any{"issue": 1, "body_file": revision}))
		} else if result.IsError || result.ResultText() != "Updated #1." {
			return log.fail("issue_update result: %q (error: %t)", result.ResultText(), result.IsError)
		}
		if remote {
			if result, ok := r.ToolResult("toolu_issue_explore"); !ok {
				return call(r, fakemodel.Use("toolu_issue_explore", "Agent", map[string]any{
					"description": "Check issue comment permissions", "prompt": explore, "subagent_type": "Explore", "run_in_background": false,
				}))
			} else if result.IsError || !strings.Contains(result.ResultText(), explorerDone) {
				return log.fail("Explore result: %q (error: %t)", result.ResultText(), result.IsError)
			}
		}
		return fakemodel.Text(done)
	}
	s := newClaudeStack(t, fakemodel.Options{
		IsMain: func(r *fakemodel.Request) bool { return fakemodel.IsMainConversation(r) || isExplore(r) },
		Main:   main,
	})
	t.Cleanup(func() { log.check(t) })
	projects := circusv1connect.NewProjectServiceClient(s.h.browser(), s.h.base)
	setLedgerAndIssues(t, s.ctx, projects, s.project, true)
	exportPath = filepath.Join(s.dir, export)
	must(t, os.WriteFile(filepath.Join(s.dir, revision), []byte(edited), 0600))
	close(ready)
	if remote {
		s.enrollRemoteWorker()
	}
	s.startWorker()
	var sess *sessionBrowser
	if remote {
		sess = s.openRemote("acceptEdits")
	} else {
		sess = s.open("acceptEdits")
	}
	w := remoteWatch(t, sess)
	sess.send(input, pb.InputPriority_INPUT_PRIORITY_NORMAL)
	events := remoteDone(t, w)
	if result := eventString(t, events[len(events)-1], "result"); result != done {
		t.Fatalf("issue tool turn result: %q, want %q", result, done)
	}

	if got := readFile(t, exportPath); got != body {
		t.Fatalf("exported body = %q, want %q", got, body)
	}
	api := circusv1connect.NewIssueServiceClient(s.h.browser(), s.h.base)
	res, err := api.GetIssue(s.ctx, connect.NewRequest(&pb.GetIssueRequest{ProjectId: s.project, Number: 1}))
	must(t, err)
	i := res.Msg.GetIssue()
	if i.GetNumber() != 1 || i.GetTitle() != title || i.GetBody() != edited || i.GetType() != pb.Issue_TYPE_BUG ||
		i.GetPriority() != pb.Issue_PRIORITY_P1 || i.GetAuthorSessionId() != sess.id {
		t.Fatalf("stored issue after Claude Code's file update: %v", i)
	}
	if remote {
		res, err := api.ListIssueComments(s.ctx, connect.NewRequest(&pb.ListIssueCommentsRequest{ProjectId: s.project, Number: 1}))
		must(t, err)
		if len(res.Msg.GetComments()) != 0 {
			t.Fatalf("Explore persisted a forbidden comment: %v", res.Msg)
		}
	}
}
