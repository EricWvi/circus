package link_test

import (
	"crypto/sha512"
	"encoding/base64"
	"net/http"
	"net/http/httptest"
	"os"
	"runtime"
	"testing"

	circusv1 "github.com/EricWvi/circus/gen/go/circus/v1"
	daemonlink "github.com/EricWvi/circus/internal/daemon/link"
	"github.com/EricWvi/circus/internal/wire"
	"github.com/google/uuid"
)

func TestCodexOpenRejectsFailedDownloadOnPhysicalLink(t *testing.T) {
	arch := runtime.GOARCH
	if arch == "amd64" {
		arch = "x64"
	}
	platform := runtime.GOOS + "-" + arch
	switch platform {
	case "linux-x64", "linux-arm64", "darwin-x64", "darwin-arm64":
	default:
		t.Skip("no platform artifact for this daemon")
	}
	root := "../../../.tmp"
	if err := os.MkdirAll(root, 0o700); err != nil {
		t.Fatal(err)
	}
	state, err := os.MkdirTemp(root, "codex-daemon-link-")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(state) })
	registry := httptest.NewServer(http.NotFoundHandler())
	t.Cleanup(registry.Close)
	gate := &writeGate{
		predicate: func(msg *circusv1.DaemonUplink) bool { return msg.GetCallAck() != nil },
		entered:   make(chan struct{}), permit: make(chan struct{}),
	}
	defer gate.open()
	h := start(t, func(o *daemonlink.Options) {
		o.CodexState, o.CodexRegistry = state, registry.URL
		o.Wire.MaxFragmentBytes = wire.DefaultMaxFragmentBytes
	}, func(conn wire.Conn) wire.Conn {
		gate.Conn = conn
		return gate
	})
	h.opts.MaxFragmentBytes = wire.DefaultMaxFragmentBytes
	l, _, hello := h.handshake(t)
	dispatch(t, l, hello.BootId, call("block_writer"))
	recv(t, gate.entered)
	digest := sha512.Sum512([]byte("fake tarball"))
	id := uuid.NewString()
	send(t, l, &circusv1.DaemonDownlink{Payload: &circusv1.DaemonDownlink_OpenCodexTunnel{
		OpenCodexTunnel: &circusv1.OpenCodexTunnel{
			WorkerId: "worker", WorkerBootId: uuid.Must(uuid.NewV7()).String(),
			Open: &circusv1.CodexTunnelOpen{
				TunnelId: id, DeviceId: "device", Version: "1.0.0",
				Artifacts: []*circusv1.CodexTunnelOpen_Artifact{{
					Platform: platform, NpmPackage: "@openai/codex-" + platform, TarballPath: "/codex.tgz",
					Integrity: "sha512-" + base64.StdEncoding.EncodeToString(digest[:]), BinaryPath: "bin/codex",
				}},
			},
		},
	}})
	eventually(t, func() bool { return h.client.Stats().Wire.QueuedMessages >= 2 })
	gate.open()
	for {
		msg := receive(t, l)
		if result := msg.GetCodexTunnelOpenResult(); result != nil {
			if result.GetTunnelId() != id || result.GetRejected().GetCode() != circusv1.CodexTunnelOpenResult_Rejected_CODE_DOWNLOAD_FAILED {
				t.Fatalf("wrong open result: %v", result)
			}
			break
		}
	}
}
