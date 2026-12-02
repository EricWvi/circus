package sessions

import (
	"bytes"
	"context"
	"log/slog"
	"strings"
	"testing"
)

func TestReadOnlyJobStopDropWarns(t *testing.T) {
	var logs bytes.Buffer
	s := &Service{
		cfg: Config{StopJobs: func(context.Context, string, string) error {
			t.Error("the saturated stop queue let another call through")
			return nil
		}},
		log:      slog.New(slog.NewTextHandler(&logs, nil)),
		jobStops: make(chan struct{}, 1),
	}
	s.jobStops <- struct{}{}
	s.stopReadOnlyJobs("owner", "session")
	if !strings.Contains(logs.String(), "level=WARN") || !strings.Contains(logs.String(), "session_id=session") {
		t.Fatalf("dropped stop warning = %s", logs.String())
	}
}
