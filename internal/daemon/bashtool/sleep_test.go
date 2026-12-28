package bashtool_test

import (
	"fmt"
	"strings"
	"testing"
)

// Every shape in the native sleep probes now runs and promotes on timeout.
func TestSleepProbeMatrix(t *testing.T) {
	for _, tc := range []struct {
		command    string
		background bool
	}{
		{"sleep 1", false},
		{"sleep 30", false},
		{"sleep 15", false},
		{"sleep 22", false},
		{"sleep 26", false},
		{"sleep 24", false},
		{"sleep 25", false},
		{"sleep 2.5", false},
		{"sleep 1m", false},
		{"sleep 0", false},
		{"sleep 24 ; echo x", false},
		{"sleep 25 ; echo x", false},
		{"sleep 24 && echo x", false},
		{"sleep 25 && echo x", false},
		{"sleep 24 & echo x", false},
		{"sleep 25 & echo x", false},
		{"echo x; sleep 30", false},
		{"cd . && sleep 30", false},
		{"(sleep 30)", false},
		{"sleep 30 | cat", false},
		// Keep timeout in the test's process group so shutdown reaps it.
		{"timeout --foreground 30 sleep 30", false},
		{"bash -c 'sleep 30'", false},
		{"sleep 30", true},
		{"sleep 30; echo x", true},
		{"sleep 30", false}, // timeout 60000
		{"sleep 5", false},
		{"echo before; sleep 5", false},
		{"printf x; sleep 5", false},
		{"echo x >/dev/null; sleep 5", false},
		{"true; sleep 5", false},
		{"sleep 0.5; sleep 5", false},
		{"echo before >&2; sleep 5", false},
		{"for i in 1 2 3 4 5; do echo $i; sleep 1; done", false},
		{"echo before; sleep 5", false}, // timeout 2000
		{"sleep 0.1; echo x; sleep 5", false},
		{"sleep 5; echo x", false},
		{"sleep 0.1 && true && sleep 5", false},
		{"(sleep 5)", false},
		{"sleep 25s", false},
		{"sleep 25m", false},
		{"sleep 24.999", false},
		{"sleep 25.0", false},
		{"sleep 70", false},
		{"sleep 30 & echo started", false},
	} {
		t.Run(fmt.Sprintf("%s/background=%t", tc.command, tc.background), func(t *testing.T) {
			t.Parallel()
			w := newWorker(t)
			r := w.bashCall(t, tc.command, tc.background, 50)
			if r.Output.IsError || r.GetBash().TimedOut || (r.GetBash().JobId == "" && tc.command != "sleep 0" && !strings.Contains(tc.command, " & ")) {
				t.Fatal(r)
			}
		})
	}
}
