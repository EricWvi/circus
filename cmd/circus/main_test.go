package main

import (
	"os"
	"testing"

	"github.com/EricWvi/circus/internal/daemonlock"
	"github.com/EricWvi/circus/internal/testutil/leakcheck"
	"github.com/EricWvi/circus/internal/userservice"
)

func TestMain(m *testing.M) {
	// On macOS, restarting services from `circus update` (updateCommand)
	// starts a detached launchd helper from this process's own executable,
	// as main does for the circus binary: here, the test binary.
	if len(os.Args) > 1 && os.Args[1] == userservice.LaunchReloadFlag {
		os.Exit(userservice.RunLaunchReload(os.Args[2:], os.Stderr))
	}
	if os.Getenv("CIRCUS_TEST_RUN_DAEMON_CLI") == "1" {
		// The subprocess runs the CLI with the parent's isolated environment.
		os.Exit(m.Run())
	}
	// Daemons the tests start, here and in subprocesses, lock under a
	// temporary home, never under the developer's.
	locks, err := os.MkdirTemp("", "circus-test-locks-")
	if err != nil {
		panic(err)
	}
	if err := os.Setenv(daemonlock.TestHomeEnv, locks); err != nil {
		panic(err)
	}
	code := leakcheck.Run(m, leakcheck.Config{})
	_ = os.RemoveAll(locks)
	os.Exit(code)
}
