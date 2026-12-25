package daemon_test

import (
	"os"
	"path/filepath"
	"strings"
	"syscall"
	"testing"
	"time"

	pb "github.com/EricWvi/circus/gen/go/circus/v1"
	"github.com/EricWvi/circus/internal/clock"
	"github.com/EricWvi/circus/internal/daemon"
	"github.com/EricWvi/circus/internal/daemon/bashtool"
)

func TestForegroundOutput(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "gate")
	if err := syscall.Mkfifo(path, 0600); err != nil {
		t.Fatal(err)
	}
	gate, err := os.OpenFile(path, os.O_RDWR, 0)
	if err != nil {
		t.Fatal(err)
	}
	defer gate.Close()
	clk := clock.New()
	bash := bashtool.NewBash(nil, bashtool.Options{Home: dir, StateDir: dir, TempDir: dir, Shell: "/bin/bash"})
	d := newDispatcher(t, daemon.Options{Clock: clk, Tools: []daemon.Tool{bash}})
	const command = `
		printf one; echo 1 > step
		read -r line < gate; printf two >&2; echo 2 > step
		read -r line < gate; printf '€%08190d' 0; echo 3 > step
		read -r line < gate; printf done
	`
	status, err := d.Submit(&pb.DeviceCall{CallId: "fg", SessionId: "s", Tool: &pb.DeviceCall_Bash{
		Bash: &pb.BashRequest{Cwd: dir, Command: command},
	}})
	if err != nil || !status.GetForegroundBash() {
		t.Fatalf("submit: %v, %v", status, err)
	}
	step := func(want string) {
		t.Helper()
		if want != "1" {
			if _, err := gate.WriteString("next\n"); err != nil {
				t.Fatal(err)
			}
		}
		eventually(t, func() bool {
			data, _ := os.ReadFile(filepath.Join(dir, "step"))
			return strings.TrimSpace(string(data)) == want
		})
	}
	reports := make(chan *pb.CallOutput, 16)
	send := func(out *pb.CallOutput) bool { reports <- out; return true }
	check := func(want string, total uint64) {
		t.Helper()
		out := receive(t, reports)
		if out.CallId != "fg" || out.Output != want || out.TotalBytes != total || out.Truncated != (total > uint64(len(want))) {
			t.Fatalf("got %d bytes of %d, truncated %t", len(out.Output), out.TotalBytes, out.Truncated)
		}
	}
	quiet := func() {
		t.Helper()
		select {
		case out := <-reports:
			t.Fatalf("unexpected snapshot of %d bytes", out.TotalBytes)
		default:
		}
	}
	step("1")
	clk.Advance(time.Second)
	quiet()
	d.WatchOutput(t.Context(), "fg", send)
	check("one", 3)
	step("2")
	clk.Advance(499 * time.Millisecond)
	quiet()
	clk.Advance(time.Millisecond)
	check("onetwo", 6)
	d.WatchOutput(t.Context(), "fg", nil)
	step("3")
	clk.Advance(time.Second)
	quiet()
	d.WatchOutput(t.Context(), "fg", send)
	check(strings.Repeat("0", 8190), 8199)
	if _, err := gate.WriteString("finish\n"); err != nil {
		t.Fatal(err)
	}
	got := completed(t, d, "fg")
	if resultText(got) != "onetwo€"+strings.Repeat("0", 8190)+"done" {
		t.Fatal("live reads changed the tool result")
	}
	d.WatchOutput(t.Context(), "fg", send)
	clk.Advance(time.Second)
	quiet()
}
