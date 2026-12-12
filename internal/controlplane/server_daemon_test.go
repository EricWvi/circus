package controlplane_test

import (
	"context"
	"net/http"
	"strings"
	"testing"
	"time"

	circusv1 "github.com/EricWvi/circus/gen/go/circus/v1"
	"github.com/EricWvi/circus/internal/auth"
	"github.com/EricWvi/circus/internal/store"
	"github.com/EricWvi/circus/internal/wire"
	"github.com/coder/websocket"
)

func (h *harness) enrollBox(t *testing.T, ctx context.Context, user string, now time.Time) auth.Enrollment {
	t.Helper()
	token, _, err := auth.CreateEnrollToken(ctx, h.st, user, store.KindDevice, time.Hour, now)
	if err != nil {
		t.Fatal(err)
	}
	daemon, err := auth.Enroll(ctx, h.st, auth.EnrollRequest{Token: token, Kind: store.KindDevice, Name: "box", MachineID: "m1", OS: "linux"}, now)
	if err != nil {
		t.Fatal(err)
	}
	return daemon
}

// attachTestDaemon completes the real daemon connection and its empty job sync.
func (h *harness) attachTestDaemon(t *testing.T, ctx context.Context, id, token string) *wire.Link {
	t.Helper()
	return h.attachDaemonHello(t, ctx, id, token, &circusv1.Hello{ProtocolVersion: wire.ProtocolVersion, BootId: "boot"})
}

// attachDaemonHello is attachTestDaemon with the daemon's Hello.
func (h *harness) attachDaemonHello(t *testing.T, ctx context.Context, id, token string, hello *circusv1.Hello) *wire.Link {
	t.Helper()
	url := "ws://" + strings.TrimPrefix(h.base, "http://") + "/v1/link/daemon"
	conn, _, err := wire.DialWebSocket(ctx, url, &websocket.DialOptions{HTTPHeader: http.Header{"Authorization": []string{"Bearer " + token}}})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = conn.Close() })
	_, opts, err := wire.DialHello(ctx, conn, wire.DaemonUplink, hello, id, wire.Options{})
	if err != nil {
		t.Fatal(err)
	}
	link, err := wire.New(conn, wire.DaemonSide, opts)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = link.Close() })
	msg, err := link.Receive(ctx)
	if err != nil || msg.(*circusv1.DaemonDownlink).GetListJobs() == nil {
		t.Fatalf("daemon sync: got %v, error %v", msg, err)
	}
	if err := link.Send(ctx, &circusv1.DaemonUplink{Payload: &circusv1.DaemonUplink_JobSnapshot{JobSnapshot: &circusv1.JobSnapshot{}}}); err != nil {
		t.Fatal(err)
	}
	return link
}
