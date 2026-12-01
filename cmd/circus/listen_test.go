package main

import (
	"bytes"
	"errors"
	"io"
	"net"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/EricWvi/circus/internal/auth"
	"github.com/EricWvi/circus/internal/credfile"
)

type unreadInput struct{ *testing.T }

func (r unreadInput) Read([]byte) (int, error) {
	r.Fatal("listen join read from stdin")
	return 0, io.EOF
}

func TestListenJoinAndCLI(t *testing.T) {
	t.Setenv("CIRCUS_HOME", t.TempDir())
	var out bytes.Buffer
	run := func(args ...string) error { return joinCommand(args, unreadInput{t}, &out, io.Discard) }
	if err := run("--listen", "--name="); err == nil {
		t.Fatal("join accepted --name in listen mode")
	}
	if err := run("--listen", "--role", "both", "--daemon-listen", "30286"); err != nil {
		t.Fatal(err)
	}
	daemonPath, _ := credfile.Path(credfile.RoleDaemon)
	workerPath, _ := credfile.Path(credfile.RoleWorker)
	daemon, err := credfile.Load(daemonPath)
	if err != nil {
		t.Fatal(err)
	}
	worker, err := credfile.Load(workerPath)
	if err != nil {
		t.Fatal(err)
	}
	if daemon.Listen != ":30286" || worker.Listen != ":28287" || daemon.PrincipalID != "" || worker.Token != "" ||
		daemon.ControlPlaneURL != "" || !auth.WellFormed(daemon.PairingToken) || worker.PairingToken != daemon.PairingToken ||
		!strings.Contains(out.String(), "\nPairing token: "+daemon.PairingToken+"\n") {
		t.Fatal("join did not write pending credentials and print their shared token")
	}
	if err := run("--listen"); err == nil {
		t.Fatal("join overwrote an existing file without --force")
	}
	if err := run("--listen", "--force"); err != nil {
		t.Fatal(err)
	}
	replacement, err := credfile.Load(daemonPath)
	if err != nil || replacement.Listen != ":28286" || replacement.PairingToken == daemon.PairingToken {
		t.Fatal("force join did not replace the credential and token")
	}
	if err := callCommand([]string{"query", "example"}, unreadInput{t}, io.Discard, io.Discard); !errors.Is(err, errListenIdentity) {
		t.Fatalf("call: %v", err)
	}
	if _, err := newLedgerCLI("", "", io.Discard, io.Discard); !errors.Is(err, errListenIdentity) {
		t.Fatalf("ledger: %v", err)
	}
}

func TestListenInstallAndDoctor(t *testing.T) {
	t.Setenv("CIRCUS_HOME", t.TempDir())
	if err := joinCommand([]string{"--listen", "--role", "worker"}, unreadInput{t}, io.Discard, io.Discard); err != nil {
		t.Fatal(err)
	}
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()
	path, err := installListen("", credfile.RoleWorker, ln.Addr().String())
	if err != nil {
		t.Fatal(err)
	}
	f, err := credfile.Load(path)
	if err != nil {
		t.Fatal(err)
	}
	var out bytes.Buffer
	printPendingPairingToken(&out, path)
	if f.Listen != ln.Addr().String() || !strings.Contains(out.String(), "\nPairing token: "+f.PairingToken+"\n") {
		t.Fatal("install did not persist the address and reprint the pending token")
	}
	out.Reset()
	doctor := func() error { return doctorCommand([]string{"--role", "worker"}, &out, io.Discard) }
	if err := doctor(); err != nil || !strings.Contains(out.String(), f.Listen+", pending") || !strings.Contains(out.String(), "port is bound") {
		t.Fatalf("doctor pending: %v, %s", err, &out)
	}
	if err := ln.Close(); err != nil {
		t.Fatal(err)
	}
	f.PrincipalID, f.Token = "paired", "token"
	if err := credfile.Save(path, f); err != nil {
		t.Fatal(err)
	}
	out.Reset()
	printPendingPairingToken(&out, path)
	if out.Len() != 0 {
		t.Fatal("install printed the token of a paired credential")
	}
	if err := doctor(); err == nil || !strings.Contains(out.String(), f.Listen+", paired") || !strings.Contains(out.String(), "port is not bound") {
		t.Fatalf("doctor paired: %v, %s", err, &out)
	}
}

func TestListenServiceInstall(t *testing.T) {
	for _, role := range []credfile.Role{credfile.RoleDaemon, credfile.RoleWorker} {
		t.Run(string(role), func(t *testing.T) {
			fixture := newWorkerFixture(t, "v1.2.3")
			const token = "pending-pairing-token"
			path, err := credfile.Path(role)
			if err != nil {
				t.Fatal(err)
			}
			if err := credfile.Save(path, credfile.File{Role: role, Listen: ":30286", PairingToken: token}); err != nil {
				t.Fatal(err)
			}
			var out string
			if role == credfile.RoleWorker {
				fixture.useNode(t)
				var diagnostics string
				out, diagnostics, err = runWorker(t, "install", "--listen", "31286")
				if err != nil {
					t.Fatalf("worker install: %v\n%s", err, diagnostics)
				}
			} else {
				exe, err := os.Executable()
				if err != nil {
					t.Fatal(err)
				}
				binary := filepath.Join(fixture.dir, "circus")
				if err := os.Link(exe, binary); err != nil {
					data, err := os.ReadFile(exe)
					if err != nil {
						t.Fatal(err)
					}
					if err := os.WriteFile(binary, data, 0700); err != nil {
						t.Fatal(err)
					}
				}
				var code int
				out, code = runDaemonCLI(t, binary, "install", "--listen", "31286")
				if code != 0 {
					t.Fatalf("daemon install exit %d\n%s", code, out)
				}
			}
			file, err := credfile.Load(path)
			if err != nil {
				t.Fatal(err)
			}
			if file.Listen != ":31286" || file.PairingToken != token || !strings.Contains(out, "\nPairing token: "+token+"\n") {
				t.Fatalf("%s install did not update the bind address and print the pending token", role)
			}
		})
	}
}
