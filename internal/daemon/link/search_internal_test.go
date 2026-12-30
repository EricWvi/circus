//go:build !embed_rg

package link

import (
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"testing"
	"testing/synctest"

	pb "github.com/EricWvi/circus/gen/go/circus/v1"
	"github.com/EricWvi/circus/internal/clock"
	"github.com/EricWvi/circus/internal/wire"
	"github.com/EricWvi/circus/internal/wire/wiretest"
)

// Hold the previous job between cancellation and reaping. An ordinary
// SIGKILL may finish so quickly that a missing wait goes unnoticed.
func TestSearchWaitsForReaping(t *testing.T) {
	root, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	prev := exec.Command("/bin/sleep", "60")
	if err := prev.Start(); err != nil {
		t.Fatal(err)
	}
	defer func() {
		if prev.ProcessState == nil {
			_ = prev.Process.Kill()
			_ = prev.Wait()
		}
	}()
	script := fmt.Sprintf(`#!/bin/sh
if kill -0 %d 2>/dev/null; then echo overlap > started; else echo ready > started; fi
exit 1
`, prev.Process.Pid)
	if err := os.WriteFile(root+"/rg", []byte(script), 0700); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", root)
	synctest.Test(t, func(t *testing.T) {
		a, _ := wiretest.Pipe(wiretest.Options{BufferMessages: 1})
		l, err := wire.New(a, wire.DaemonSide, wire.Options{DisableHeartbeat: true})
		if err != nil {
			t.Fatal(err)
		}
		defer l.Close()
		conn := &connection{link: l, ctx: t.Context()}
		var cause error
		old := &activeSearch{link: conn, id: "old", done: make(chan struct{}), cancel: func(err error) { cause = err }}
		c := Client{opts: Options{Clock: clock.Real{}}, searches: map[string]*activeSearch{"s": old}}
		c.startSearch(conn, &pb.DeviceQuery{RequestId: "new", Query: &pb.DeviceQuery_SearchSessionFiles{
			SearchSessionFiles: &pb.SearchSessionFilesQuery{Root: root, Request: &pb.SearchSessionFilesRequest{SessionId: "s", Query: "x"}},
		}})
		synctest.Wait()
		if !errors.Is(cause, errSuperseded) {
			t.Errorf("cancel cause %v", cause)
		}
		if _, err := os.Stat(root + "/started"); !os.IsNotExist(err) {
			t.Error("replacement started before previous job completed")
		}
		if err := prev.Process.Kill(); err != nil {
			t.Error(err)
		}
		_ = prev.Wait()
		close(old.done)
		synctest.Wait()
		if got, err := os.ReadFile(root + "/started"); err != nil || string(got) != "ready\n" {
			t.Fatalf("replacement: %q, %v", got, err)
		}
	})
}
