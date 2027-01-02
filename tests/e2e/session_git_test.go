//go:build e2e && linux

package e2e

import (
	"fmt"
	"os"
	"strings"
	"testing"

	"connectrpc.com/connect"
	pb "github.com/EricWvi/circus/gen/go/circus/v1"
	api "github.com/EricWvi/circus/gen/go/circus/v1/circusv1connect"
	"github.com/EricWvi/circus/internal/clock"
	"github.com/EricWvi/circus/internal/testutil/fakeworker"
)

func TestSessionGitOnDaemon(t *testing.T) {
	h := newHarness(t)
	sessions, project := browserSessionAPI(t, h)
	startScriptedWorker(t, h, fakeworker.RecordingClock{Fake: clock.New()})
	session := openFakeSession(t, sessions, project)
	client := api.NewSessionGitServiceClient(h.browser(), h.base)
	head := initAgentRepo(t, h.dir)
	// Keep the harness's own data and logs out of the result.
	must(t, os.MkdirAll(h.dir+"/.git/info", 0700))
	must(t, os.WriteFile(h.dir+"/.git/info/exclude", []byte("*\n!--help\n"), 0600))
	const path = "--help"
	old := strings.Repeat("index\n", 60000)
	must(t, os.WriteFile(h.dir+"/"+path, []byte(old), 0600))
	agentGit(t, h.dir, "add", "--", path)
	current := "new\n" + old
	must(t, os.WriteFile(h.dir+"/"+path, []byte(current), 0600))
	res, err := client.GetSessionGitStatus(session.ctx, connect.NewRequest(&pb.GetSessionGitStatusRequest{SessionId: session.id}))
	must(t, err)
	s := res.Msg.Status
	if s.Root != h.dir || s.Head.Commit != head || len(s.Staged) != 1 || s.Staged[0].Kind != pb.SessionGitChange_KIND_ADDED || len(s.Unstaged) != 1 || s.Unstaged[0].Path != path {
		t.Fatal(s)
	}
	diff, err := client.GetSessionGitDiff(session.ctx, connect.NewRequest(&pb.GetSessionGitDiffRequest{SessionId: session.id, Path: path, Side: pb.SessionGitSide_SESSION_GIT_SIDE_UNSTAGED}))
	must(t, err)
	d := diff.Msg
	if d.Change.Kind != pb.SessionGitChange_KIND_MODIFIED || d.Old.Text != old || d.New.Text != current || len(d.Hunks) != 1 || d.Hunks[0].NewLines != 4 || d.Version == "" {
		t.Fatal("incomplete diff")
	}
	// More hunks than a single DeviceQueryResult can hold. Unique context
	// keeps adjacent edits separate and makes ordering observable.
	const changes = 8200
	var before, after strings.Builder
	for i := range changes {
		fmt.Fprintf(&before, "old %d\n", i)
		fmt.Fprintf(&after, "new %d\n", i)
		for j := range 7 {
			line := fmt.Sprintf("%d-%d\n", i, j)
			before.WriteString(line)
			after.WriteString(line)
		}
	}
	must(t, os.WriteFile(h.dir+"/"+path, []byte(before.String()), 0600))
	agentGit(t, h.dir, "add", "--", path)
	must(t, os.WriteFile(h.dir+"/"+path, []byte(after.String()), 0600))
	parts, err := client.GetSessionGitDiff(session.ctx, connect.NewRequest(&pb.GetSessionGitDiffRequest{SessionId: session.id, Path: path, Side: pb.SessionGitSide_SESSION_GIT_SIDE_UNSTAGED}))
	must(t, err)
	if parts.Msg.Old.Text != before.String() || parts.Msg.New.Text != after.String() || len(parts.Msg.Hunks) != changes {
		t.Fatalf("incomplete multipart diff, got %d hunks", len(parts.Msg.Hunks))
	}
	for i, hunk := range parts.Msg.Hunks {
		start := uint32(max(1, i*8-2))
		if hunk.OldStart != start || hunk.NewStart != start {
			t.Fatalf("hunk %d out of order: %v", i, hunk)
		}
	}
	_, err = client.StageSessionGitChanges(session.ctx, connect.NewRequest(&pb.StageSessionGitChangesRequest{SessionId: session.id, All: true}))
	if connect.CodeOf(err) != connect.CodeUnimplemented {
		t.Fatal(err)
	}
	agentGit(t, h.dir, "restore", "--worktree", "--", path)
	_, err = client.GetSessionGitDiff(session.ctx, connect.NewRequest(&pb.GetSessionGitDiffRequest{SessionId: session.id, Path: path, Side: pb.SessionGitSide_SESSION_GIT_SIDE_UNSTAGED}))
	if connect.CodeOf(err) != connect.CodeNotFound {
		t.Fatal(err)
	}
}
