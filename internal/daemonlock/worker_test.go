package daemonlock

import (
	"bufio"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

// holdWorkerLock locks the worker's lock file as the worker does
// (worker/src/instance-lock.ts: an exclusive SQLite transaction in a Node
// process) and publishes owner, with "%PID%" replaced by that process's
// pid ("" publishes none). It returns the process's pid.
func holdWorkerLock(t *testing.T, path, owner string) int {
	t.Helper()
	node, err := exec.LookPath("node")
	if err != nil {
		t.Fatal("node is required: the worker runs on it")
	}
	script := `
		import { writeFileSync } from "node:fs";
		import { DatabaseSync } from "node:sqlite";
		const [path, owner] = process.argv.slice(1);
		writeFileSync(path, "", { mode: 0o600, flag: "a" });
		const db = new DatabaseSync(path, { timeout: 0 });
		db.exec("PRAGMA locking_mode = EXCLUSIVE; BEGIN EXCLUSIVE");
		if (owner) writeFileSync(path.replace(/\.lock$/, ".owner"), owner.replace("%PID%", String(process.pid)) + "\n");
		console.log("held");
		process.stdin.resume();
		process.stdin.on("end", () => process.exit(0));
	`
	cmd := exec.Command(node, "--input-type=module", "-e", script, path, owner)
	stdin, err := cmd.StdinPipe()
	if err != nil {
		t.Fatal(err)
	}
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		t.Fatal(err)
	}
	cmd.Stderr = os.Stderr
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = stdin.Close(); _ = cmd.Wait() })
	if line, err := bufio.NewReader(stdout).ReadString('\n'); err != nil || line != "held\n" {
		t.Fatalf("lock holder: %q, %v", line, err)
	}
	return cmd.Process.Pid
}

func TestWorkerHolder(t *testing.T) {
	home := fakeHome(t)
	dir := filepath.Join(home, ".local", "state", "circus", "locks")
	if err := os.MkdirAll(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	if held, err := WorkerHolder(cp); err != nil || held != nil {
		t.Fatalf("no lock file: %v, %v", held, err)
	}
	path := filepath.Join(dir, FileName("worker", cp, ""))
	if err := os.WriteFile(path, nil, 0o600); err != nil {
		t.Fatal(err)
	}
	if held, err := WorkerHolder(cp); err != nil || held != nil {
		t.Fatalf("lock file nobody holds: %v, %v", held, err)
	}
	pid := holdWorkerLock(t, path, "%PID% foreground")
	held, err := WorkerHolder(cp)
	if err != nil || held == nil || held.PID != pid || held.Mode != Foreground || held.Role != "worker" {
		t.Fatalf("holder = %+v, %v; want pid %d", held, err, pid)
	}
	if want := "another circus worker of this OS user is running for " + cp; !strings.HasPrefix(held.Error(), want) {
		t.Fatalf("message %q", held.Error())
	}
	// Another control plane's worker is not this one.
	if other, err := WorkerHolder("https://other.example.com"); err != nil || other != nil {
		t.Fatalf("another control plane: %v, %v", other, err)
	}
}

// An owner record of another pid (a crashed worker's) names no mode: the
// kernel's pid is the holder.
func TestWorkerHolderStaleOwnerRecord(t *testing.T) {
	home := fakeHome(t)
	dir := filepath.Join(home, ".local", "state", "circus", "locks")
	if err := os.MkdirAll(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(dir, FileName("worker", cp, ""))
	pid := holdWorkerLock(t, path, "1 service")
	if held, err := WorkerHolder(cp); err != nil || held == nil || held.PID != pid || held.Mode != "" {
		t.Fatalf("holder = %+v, %v", held, err)
	}
}
