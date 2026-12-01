//go:build e2e && linux

package e2e

import (
	"errors"
	"net"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"connectrpc.com/connect"
	pb "github.com/EricWvi/circus/gen/go/circus/v1"
	"github.com/EricWvi/circus/internal/auth"
	"github.com/EricWvi/circus/internal/credfile"
	"github.com/EricWvi/circus/internal/store"
	testwait "github.com/EricWvi/circus/internal/testutil/wait"
)

func TestListenDaemonCallAndRevoke(t *testing.T) {
	h := newHarnessWithDaemon(t, false)
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	must(t, err)
	address := ln.Addr().String()
	must(t, ln.Close())
	old, err := h.st.GetIdentityByName(t.Context(), store.KindDevice, h.user(), "desk")
	must(t, err)
	out := h.run("", 0, "join", "--listen", "--daemon-listen", address, "--force")
	var token string
	for line := range strings.Lines(out) {
		if got, ok := strings.CutPrefix(strings.TrimSpace(line), "Pairing token: "); ok {
			token = got
		}
	}
	if !auth.WellFormed(token) {
		t.Fatal("join did not print a pairing token")
	}
	h.startDaemon()
	wait(t, testwait.Timeout, func() bool {
		if h.daemon.exited() {
			t.Fatalf("listener exited: %s", h.daemon.stderr.String())
		}
		conn, err := net.Dial("tcp", address)
		if err != nil {
			return false
		}
		_ = conn.Close()
		return true
	})
	api := browserMachines(t, h)
	joined, err := api.ConnectMachine(testwait.Ctx(t), connect.NewRequest(&pb.ConnectMachineRequest{
		Role: pb.EnrollRole_ENROLL_ROLE_DAEMON, DaemonAddress: "http://" + address, PairingToken: token, ReplaceId: old.ID,
	}))
	must(t, err)
	d := joined.Msg.GetDaemon()
	if d.GetId() == "" || d.GetName() != "desk" || d.GetProblem() != 0 {
		t.Fatalf("ConnectMachine: %v", d)
	}
	path := filepath.Join(h.dir, "config/circus/daemon.json")
	f, err := credfile.Load(path)
	must(t, err)
	if f.Listen != address || f.PrincipalID != d.GetId() || f.PairingToken != "" {
		t.Fatal("listen credential was not finalized")
	}

	c := h.client()
	result := h.result(h.submit(c, h.call("listen-call", "printf listening-daemon")))
	if output(result) != "listening-daemon" {
		t.Fatalf("device call failed: %v", result)
	}

	_, err = api.DeleteDevice(testwait.Ctx(t), connect.NewRequest(&pb.DeleteDeviceRequest{DeviceId: d.GetId()}))
	must(t, err)
	must(t, h.daemon.wait(t, testwait.Timeout))
	if _, err := os.Stat(path); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("Revoke didn't remove the credential: %v\n%s", err, h.daemon.stderr.String())
	}
	ids, err := h.st.ListIdentities(t.Context(), store.KindDevice, h.user())
	must(t, err)
	if len(ids) != 0 {
		t.Fatalf("deleted device still listed: %v", ids)
	}
}
