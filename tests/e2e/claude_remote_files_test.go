//go:build e2e && linux

package e2e

import (
	"encoding/base64"
	"encoding/json"
	"image"
	"image/color"
	"image/png"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"

	"connectrpc.com/connect"
	pb "github.com/EricWvi/circus/gen/go/circus/v1"
	"github.com/EricWvi/circus/internal/testutil/fakemodel"
)

func remoteRead(id, path string) fakemodel.ToolUse {
	return fakemodel.Use(id, "mcp__device__read", map[string]any{"file_path": path})
}

func remoteEdit(id, path, old, replacement string) fakemodel.ToolUse {
	return fakemodel.Use(id, "mcp__device__edit", map[string]any{"file_path": path, "old_string": old, "new_string": replacement})
}

func TestClaudeRemoteFiles(t *testing.T) {
	const (
		file       = "notes.txt"
		imageFile  = "pixel.png"
		first      = "Read and edit files on the device."
		stale      = "Try the edit after my external change."
		initial    = "First device text.\n"
		written    = "Written from the model.\n"
		edited     = "Edited from the model.\n"
		external   = "Replaced outside Claude Code.\n"
		staleError = "File has been modified since read, either by the user or by a linter. Read it again before attempting to write it."
	)
	var log scriptLog
	main := func(r *fakemodel.Request) *fakemodel.Response {
		if r.Contains(stale) {
			result, ok := r.ToolResult("toolu_stale_edit")
			if !ok {
				return fakemodel.Tools(remoteEdit("toolu_stale_edit", file, strings.TrimSpace(edited), "Overwrite the external change."))
			}
			if !result.IsError || !strings.Contains(result.ResultText(), staleError) {
				return log.fail("stale edit: %+v, want %q", result, staleError)
			}
			return fakemodel.Text("The stale edit was refused.")
		}
		txt, read := r.ToolResult("toolu_text")
		img, pictured := r.ToolResult("toolu_image")
		if !read || !pictured {
			return fakemodel.Tools(remoteRead("toolu_text", file), remoteRead("toolu_image", imageFile))
		}
		if txt.IsError || !strings.Contains(txt.ResultText(), strings.TrimSpace(initial)) {
			return log.fail("text read: %+v", txt)
		}
		if img.IsError || !remotePNGResult(img) {
			return log.fail("image read lacks the device PNG: %.500s", img.Content)
		}
		wrote, ok := r.ToolResult("toolu_write")
		if !ok {
			return fakemodel.Tools(fakemodel.Use("toolu_write", "mcp__device__write", map[string]any{"file_path": file, "content": written}))
		}
		if wrote.IsError {
			return log.fail("write: %s", wrote.ResultText())
		}
		edit, ok := r.ToolResult("toolu_edit")
		if !ok {
			return fakemodel.Tools(remoteEdit("toolu_edit", file, strings.TrimSpace(written), strings.TrimSpace(edited)))
		}
		if edit.IsError {
			return log.fail("edit: %s", edit.ResultText())
		}
		return fakemodel.Text("Files read, written and edited.")
	}
	s := newClaudeStack(t, fakemodel.Options{Main: main})
	t.Cleanup(func() { log.check(t) })
	s.enrollRemoteWorker()
	path := filepath.Join(s.dir, file)
	must(t, os.WriteFile(path, []byte(initial), 0o600))
	img := image.NewNRGBA(image.Rect(0, 0, 1, 1))
	img.SetNRGBA(0, 0, color.NRGBA{B: 255, A: 255})
	f, err := os.Create(filepath.Join(s.dir, imageFile))
	must(t, err)
	encodeErr := png.Encode(f, img)
	must(t, f.Close())
	must(t, encodeErr)

	s.startWorker()
	sess := s.openRemote("acceptEdits")
	w := remoteWatch(t, sess)
	sess.send(first, pb.InputPriority_INPUT_PRIORITY_NORMAL)
	remoteDone(t, w)
	if got := readFile(t, path); got != edited {
		t.Fatalf("device file after write and edit: %q, want %q", got, edited)
	}
	must(t, os.WriteFile(path, []byte(external), 0o600))
	sess.send(stale, pb.InputPriority_INPUT_PRIORITY_NORMAL)
	remoteDone(t, w)
	if got := readFile(t, path); got != external {
		t.Fatalf("device file after refused edit: %q, want %q", got, external)
	}
}

// Drive the same transitions as edit-visibility-partial through the
// actual MCP server, session store, device dispatcher and daemon.
func TestClaudeRemoteConsecutiveEdits(t *testing.T) {
	const path = "partial.txt"
	var log scriptLog
	main := func(r *fakemodel.Request) *fakemodel.Response {
		if read, ok := r.ToolResult("toolu_slice"); !ok {
			return fakemodel.Tools(fakemodel.Use("toolu_slice", "mcp__device__read", map[string]any{"file_path": path, "limit": 1}))
		} else if read.IsError || !strings.Contains(read.ResultText(), "1\talpha") || strings.Contains(read.ResultText(), "beta") {
			return log.fail("partial Read: %s", read.ResultText())
		}
		for i, word := range []string{"beta", "delta", "gamma"} {
			id := "toolu_edit_" + word
			result, ok := r.ToolResult(id)
			if !ok {
				return fakemodel.Tools(remoteEdit(id, path, word, strings.ToUpper(word)))
			}
			body := result.ResultText()
			if result.IsError || !strings.Contains(body, "updated successfully.") || strings.Contains(body, "file state is current") ||
				strings.Contains(body, "You may not have seen") != (i > 0) || i > 0 && !strings.Contains(body, "2\tBETA") {
				return log.fail("unexpected %s response: %s", id, body)
			}
		}
		return fakemodel.Text("Edits complete.")
	}
	s := newClaudeStack(t, fakemodel.Options{Main: main})
	t.Cleanup(func() { log.check(t) })
	s.enrollRemoteWorker()
	file := filepath.Join(s.dir, path)
	must(t, os.WriteFile(file, []byte("alpha\nbeta\ngamma\ndelta\nepsilon\n"), 0o600))
	s.startWorker()
	sess := s.openRemote("acceptEdits")
	w := remoteWatch(t, sess)
	sess.send("Read part of the file and edit three lines.", pb.InputPriority_INPUT_PRIORITY_NORMAL)
	remoteDone(t, w)
	if got := readFile(t, file); got != "alpha\nBETA\nGAMMA\nDELTA\nepsilon\n" {
		t.Fatalf("after consecutive Edits: %q", got)
	}
}

func remotePNGResult(result fakemodel.Block) bool {
	var blocks []struct {
		Type   string
		Source struct {
			Type      string
			MediaType string `json:"media_type"`
			Data      string
		}
	}
	if json.Unmarshal(result.Content, &blocks) != nil {
		return false
	}
	for _, block := range blocks {
		source := block.Source
		if block.Type == "image" && source.Type == "base64" && source.MediaType == "image/png" {
			img, err := png.Decode(base64.NewDecoder(base64.StdEncoding, strings.NewReader(source.Data)))
			if err == nil && img.Bounds() == image.Rect(0, 0, 1, 1) &&
				color.NRGBAModel.Convert(img.At(0, 0)) == (color.NRGBA{B: 255, A: 255}) {
				return true
			}
		}
	}
	return false
}

func TestClaudeRemoteDefaultApprovals(t *testing.T) {
	const in = "inside.txt"
	const insideText = "Read this without an approval."
	const outsideText = "Read this only with an approval."
	var out string
	var log scriptLog
	main := func(r *fakemodel.Request) *fakemodel.Response {
		steps := []struct {
			use    fakemodel.ToolUse
			output string
			denied bool
		}{
			{remoteRead("toolu_inside", in), insideText, false},
			{remoteBash("toolu_ask_bash", "touch approved.txt", false), "", true},
			{remoteRead("toolu_ask_read", out), "", true},
		}
		for _, step := range steps {
			result, ok := r.ToolResult(step.use.ID)
			if !ok {
				return fakemodel.Tools(step.use)
			}
			if result.IsError != step.denied || !strings.Contains(result.ResultText(), step.output) ||
				strings.Contains(result.ResultText(), outsideText) {
				return log.fail("%s: %+v", step.use.ID, result)
			}
		}
		return fakemodel.Text("Default permissions checked.")
	}
	s := newClaudeStack(t, fakemodel.Options{Main: main})
	t.Cleanup(func() { log.check(t) })
	s.enrollRemoteWorker()
	out = filepath.Join(s.h.dir, "outside.txt")
	must(t, os.WriteFile(filepath.Join(s.dir, in), []byte(insideText), 0o600))
	must(t, os.WriteFile(out, []byte(outsideText), 0o600))
	s.startWorker()
	sess := s.openRemote("default")
	w := remoteWatch(t, sess)
	sess.send("Check the device permissions.", pb.InputPriority_INPUT_PRIORITY_NORMAL)
	events := remoteDone(t, w)
	approvals, err := sess.api.ListApprovals(sess.ctx, connect.NewRequest(&pb.ListApprovalsRequest{SessionId: sess.id}))
	must(t, err)
	if len(approvals.Msg.GetApprovals()) != 2 {
		t.Fatalf("want two pending approvals, got %v", approvals.Msg)
	}
	want := map[string]struct{ tool, display string }{
		"toolu_ask_bash": {"Bash", "touch approved.txt"},
		"toolu_ask_read": {"Read", `Read {"file_path":` + strconv.Quote(out) + "}"},
	}
	for _, e := range events {
		if e.GetKind() != pb.SessionEvent_KIND_APPROVAL_PENDING {
			continue
		}
		id := eventString(t, e, "tool_use_id")
		if approval, ok := want[id]; !ok || eventString(t, e, "tool") != approval.tool ||
			eventString(t, e, "display") != approval.display || eventString(t, e, "device") != "desk" {
			t.Fatalf("unexpected approval: %v", e)
		}
		delete(want, id)
	}
	if len(want) != 0 {
		t.Fatalf("missing approval cards for %v", want)
	}
	if _, err := os.Stat(filepath.Join(s.dir, "approved.txt")); !os.IsNotExist(err) {
		t.Fatalf("Bash should await approval, stat returned %v", err)
	}
}

// The worker must not authorize overwriting a version the model never saw.
func TestClaudeRemoteOversizedReadPreservesWriteGuard(t *testing.T) {
	const file = "concurrent.txt"
	const changed = "Read the external change and try to write."
	var log scriptLog
	main := func(r *fakemodel.Request) *fakemodel.Response {
		if !r.Contains(changed) {
			first, ok := r.ToolResult("toolu_initial")
			if !ok {
				return fakemodel.Tools(remoteRead("toolu_initial", file))
			}
			if first.IsError || !strings.Contains(first.ResultText(), "1\tA") {
				return log.fail("initial read: %.200s", first.ResultText())
			}
			return fakemodel.Text("Read the original content.")
		}
		second, ok := r.ToolResult("toolu_reread")
		if !ok {
			return fakemodel.Tools(remoteRead("toolu_reread", file))
		}
		if !second.IsError || !strings.Contains(second.ResultText(), "Read a smaller range") || strings.Contains(second.ResultText(), "tool-results/") {
			return log.fail("oversized re-read: %.200s", second.ResultText())
		}
		wrote, ok := r.ToolResult("toolu_overwrite")
		if !ok {
			return fakemodel.Tools(fakemodel.Use("toolu_overwrite", "mcp__device__write", map[string]any{"file_path": file, "content": "edited A"}))
		}
		if !wrote.IsError || !strings.Contains(wrote.ResultText(), "File has been modified since read") {
			return log.fail("stale write: %.200s", wrote.ResultText())
		}
		return fakemodel.Text("The external change is intact.")
	}
	s := newClaudeStack(t, fakemodel.Options{Main: main})
	t.Cleanup(func() { log.check(t) })
	s.enrollRemoteWorker()
	path := filepath.Join(s.dir, file)
	must(t, os.WriteFile(path, []byte("A"), 0600))
	s.startWorker()
	sess := s.openRemote("acceptEdits")
	w := remoteWatch(t, sess)
	sess.send("Read the original content.", pb.InputPriority_INPUT_PRIORITY_NORMAL)
	remoteDone(t, w)
	// The source fits the byte budget. Line numbers push it over the MCP limit.
	external := strings.Repeat("B\n", 90000)
	must(t, os.WriteFile(path, []byte(external), 0600))
	sess.send(changed, pb.InputPriority_INPUT_PRIORITY_NORMAL)
	remoteDone(t, w)
	if readFile(t, path) != external {
		t.Fatal("stale Write overwrote the external change")
	}
}
