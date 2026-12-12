package controlplane_test

import (
	"context"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"connectrpc.com/connect"
	pb "github.com/EricWvi/circus/gen/go/circus/v1"
	"github.com/EricWvi/circus/gen/go/circus/v1/circusv1connect"
	"github.com/EricWvi/circus/internal/auth"
	"github.com/EricWvi/circus/internal/controlplane"
	"github.com/EricWvi/circus/internal/credfile"
	"github.com/EricWvi/circus/internal/machineid"
	"github.com/EricWvi/circus/internal/machinelistener"
	"github.com/EricWvi/circus/internal/store"
	"github.com/EricWvi/circus/internal/testutil/fakeworker"
	"github.com/EricWvi/circus/internal/testutil/wait"
	"github.com/EricWvi/circus/internal/wire"
	"github.com/google/uuid"
)

type listenerFixture struct {
	path, url string
	accepted  chan daemonConnection
	stop      context.CancelFunc
	done      chan struct{}
	err       error
}

type daemonConnection struct {
	closed chan struct{}
	file   credfile.File
}

func startListener(t *testing.T, file credfile.File) *listenerFixture {
	t.Helper()
	return startListenerOn(t, file, "")
}

// startListenerOn is startListener for a daemon that reports machine id
// machine ("" for this machine's).
func startListenerOn(t *testing.T, file credfile.File, machine string) *listenerFixture {
	t.Helper()
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	requireListen(t, err)
	file.Listen = ln.Addr().String()
	ctx, stop := context.WithCancel(t.Context())
	f := &listenerFixture{
		path: filepath.Join(t.TempDir(), string(file.Role)+".json"), url: "http://" + file.Listen,
		accepted: make(chan daemonConnection, 8), stop: stop, done: make(chan struct{}),
	}
	requireListen(t, credfile.Save(f.path, file))
	t.Cleanup(func() { stop(); wait.Recv(t, f.done); requireListen(t, f.err) })
	if file.Role == credfile.RoleWorker {
		go func() {
			defer close(f.done)
			err := fakeworker.Run(ctx, fakeworker.Options{Credential: file, CredentialPath: f.path, Listener: ln})
			if !errors.Is(err, context.Canceled) {
				f.err = err
			}
		}()
		return f
	}
	if machine == "" {
		machine, err = machineid.Get()
		requireListen(t, err)
	}
	boot, err := uuid.NewV7()
	requireListen(t, err)
	go func() {
		defer close(f.done)
		_, f.err = machinelistener.Run(ctx, machinelistener.Options{Path: f.path, Credential: file,
			ClientVersion: "fixture-daemon", MachineID: machine,
			Link: func(ctx context.Context, raw wire.Conn, file credfile.File) error {
				started := daemonConnection{file: file, closed: make(chan struct{})}
				defer close(started.closed)
				hctx, cancel := context.WithTimeout(ctx, wire.HelloTimeout)
				_, opts, err := wire.DialHello(hctx, raw, wire.DaemonUplink, &pb.Hello{BootId: boot.String(), ProtocolVersion: wire.ProtocolVersion, ClientVersion: "fixture-daemon"}, file.PrincipalID, wire.Options{})
				cancel()
				if err != nil {
					return err
				}
				link, err := wire.New(raw, wire.DaemonSide, opts)
				if err != nil {
					return err
				}
				defer link.Close()
				select {
				case f.accepted <- started:
				case <-ctx.Done():
					return ctx.Err()
				}
				for {
					if _, err := link.Receive(ctx); err != nil {
						return err
					}
				}
			},
		}, ln)
	}()
	return f
}

func requireListen(t *testing.T, err error) {
	t.Helper()
	if err != nil {
		t.Fatal(err)
	}
}

const listenPairingToken = "test-pairing-token"

func pending(role credfile.Role) credfile.File {
	return credfile.File{Role: role, PairingToken: listenPairingToken}
}

func connectMachine(t *testing.T, api circusv1connect.MachineServiceClient, req *pb.ConnectMachineRequest) *pb.ConnectMachineResponse {
	t.Helper()
	res, err := api.ConnectMachine(wait.Ctx(t), connect.NewRequest(req))
	requireListen(t, err)
	return res.Msg
}

func TestConnectListeningMachineBothAndBoot(t *testing.T) {
	cfg := controlplane.Config{ProviderKeyFile: filepath.Join(t.TempDir(), "box.key")}
	h := newServer(t, cfg, nil)
	browser, user := h.machineBrowser(t, true)
	api := circusv1connect.NewMachineServiceClient(browser, h.base)
	daemon := startListener(t, pending(credfile.RoleDaemon))
	worker := startListener(t, pending(credfile.RoleWorker))
	res := connectMachine(t, api, &pb.ConnectMachineRequest{
		Role: bothRoles, DaemonAddress: daemon.url + "/", WorkerAddress: worker.url, PairingToken: listenPairingToken, Name: "listen-box",
	})
	joinedDaemon, joinedWorker := res.GetDaemon(), res.GetWorker()
	for _, outcome := range []*pb.ConnectResult{joinedDaemon, joinedWorker} {
		if outcome.GetId() == "" || outcome.GetName() != "listen-box" || outcome.GetProblem() != 0 {
			t.Fatalf("connect both: %v", res)
		}
	}
	initial := wait.Recv(t, daemon.accepted)
	if initial.file.PrincipalID != joinedDaemon.GetId() {
		t.Fatal("daemon welcomed under the wrong id")
	}
	assertOnline := func(api circusv1connect.MachineServiceClient) {
		t.Helper()
		ds, err := api.ListDevices(wait.Ctx(t), connect.NewRequest(&pb.ListDevicesRequest{}))
		requireListen(t, err)
		ws, err := api.ListWorkers(wait.Ctx(t), connect.NewRequest(&pb.ListWorkersRequest{}))
		requireListen(t, err)
		if len(ds.Msg.GetDevices()) != 1 || len(ws.Msg.GetWorkers()) != 1 {
			t.Fatalf("device/worker lists = %v / %v", ds.Msg, ws.Msg)
		}
		d, w := ds.Msg.GetDevices()[0], ws.Msg.GetWorkers()[0]
		if !d.GetOnline() || !w.GetOnline() || d.GetDialAddress() != daemon.url || w.GetDialAddress() != worker.url ||
			d.GetMachineKey() == "" || d.GetMachineKey() != w.GetMachineKey() || len(w.GetLocalDevices()) != 1 ||
			w.GetLocalDevices()[0] != d.GetName() || d.GetDialProblem() != 0 || w.GetDialProblem() != 0 ||
			d.GetVersion() != "fixture-daemon" || d.GetHostname() == "" || w.GetOs() == "" || w.GetArch() == "" {
			t.Fatalf("device/worker facts, grouping and dial state = %v / %v", d, w)
		}
	}
	assertOnline(api)
	wait.For(t, func() bool {
		agents, err := h.st.ListWorkerAgents(t.Context(), joinedWorker.GetId())
		return err == nil && len(agents.Agents) > 0
	})
	for _, check := range []struct {
		kind   store.PrincipalKind
		result *pb.ConnectResult
		file   *listenerFixture
	}{{store.KindDevice, joinedDaemon, daemon}, {store.KindWorker, joinedWorker, worker}} {
		id, err := h.st.GetIdentity(t.Context(), check.kind, check.result.GetId())
		requireListen(t, err)
		f, err := credfile.Load(check.file.path)
		requireListen(t, err)
		if id.UserID != user || len(id.DialToken) == 0 || string(id.DialToken) == f.Token || f.PairingToken != "" {
			t.Fatal("stored listener token is missing or in cleartext, or pairing token remains")
		}
		path := "/v1/link/" + auth.RoleName(check.kind)
		if status, _ := h.get(t, path, f.Token); status != http.StatusUnauthorized {
			t.Errorf("incoming upgrade with listen credential: HTTP %d", status)
		}
	}

	requireListen(t, h.srv.Shutdown(wait.Ctx(t)))
	wait.Recv(t, initial.closed)
	cfg.Listen, cfg.DevInsecure, cfg.LogOutput = h.srv.Addr().String(), true, h.logs
	restarted, err := controlplane.New(wait.Ctx(t), h.st, cfg)
	requireListen(t, err)
	requireListen(t, restarted.Start())
	t.Cleanup(func() { requireListen(t, restarted.Shutdown(context.Background())) })
	reconnected := wait.Recv(t, daemon.accepted)
	if reconnected.file.PrincipalID != initial.file.PrincipalID {
		t.Fatal("daemon boot used a new identity")
	}
	wait.For(t, func() bool {
		ws, err := api.ListWorkers(t.Context(), connect.NewRequest(&pb.ListWorkersRequest{}))
		return err == nil && len(ws.Msg.GetWorkers()) == 1 && ws.Msg.GetWorkers()[0].GetOnline()
	})
	// The socket handshakes happen before the routes are published.
	wait.For(t, func() bool {
		ds, err := api.ListDevices(t.Context(), connect.NewRequest(&pb.ListDevicesRequest{}))
		return err == nil && len(ds.Msg.GetDevices()) == 1 && ds.Msg.GetDevices()[0].GetOnline()
	})
	assertOnline(api)
}

func TestConnectListeningMachinePartialNameAndRejoin(t *testing.T) {
	h := newServer(t, controlplane.Config{}, nil)
	browser, _ := h.machineBrowser(t, true)
	api := circusv1connect.NewMachineServiceClient(browser, h.base)
	daemon := startListener(t, pending(credfile.RoleDaemon))
	failure := httptest.NewServer(http.NotFoundHandler())
	t.Cleanup(failure.Close)

	res := connectMachine(t, api, &pb.ConnectMachineRequest{
		Role: bothRoles, DaemonAddress: daemon.url, WorkerAddress: failure.URL, PairingToken: listenPairingToken, Name: "desk",
	})
	id := res.GetDaemon().GetId()
	if id == "" || res.GetDaemon().GetProblem() != 0 || res.GetWorker().GetId() != "" ||
		res.GetWorker().GetProblem() != pb.DialProblem_DIAL_PROBLEM_NOT_CIRCUS {
		t.Fatalf("BOTH partial success: %v", res)
	}
	worker := startListener(t, pending(credfile.RoleWorker))
	res = connectMachine(t, api, &pb.ConnectMachineRequest{Role: workerRole, WorkerAddress: worker.url, PairingToken: listenPairingToken})
	if res.GetWorker().GetId() == "" || res.GetWorker().GetProblem() != 0 || res.GetDaemon() != nil {
		t.Fatalf("worker only: %v", res)
	}
	hostname, err := os.Hostname()
	requireListen(t, err)
	if res.GetWorker().GetName() != auth.DefaultName(hostname) {
		t.Fatalf("worker default name: %q", res.GetWorker().GetName())
	}

	replacement := startListener(t, pending(credfile.RoleDaemon))
	rejoin := &pb.ConnectMachineRequest{Role: daemonRole, DaemonAddress: replacement.url, PairingToken: listenPairingToken, ReplaceId: id}
	if _, err := api.ConnectMachine(wait.Ctx(t), connect.NewRequest(rejoin)); connect.CodeOf(err) != connect.CodeFailedPrecondition {
		t.Fatalf("online rejoin: %v", err)
	}
	file, err := credfile.Load(replacement.path)
	requireListen(t, err)
	if file.PrincipalID != "" {
		t.Fatal("online rejoin paired the new listener before rejecting")
	}

	// A daemon on another machine cannot take the name.
	elsewhere := startListenerOn(t, pending(credfile.RoleDaemon), "another-machine")
	res = connectMachine(t, api, &pb.ConnectMachineRequest{Role: daemonRole, DaemonAddress: elsewhere.url, PairingToken: listenPairingToken, Name: "Desk"})
	if res.GetDaemon().GetProblem() != pb.DialProblem_DIAL_PROBLEM_NAME_TAKEN || res.GetDaemon().GetId() != "" || res.GetWorker() != nil {
		t.Fatalf("taken name: %v", res)
	}
	// Pairing another daemon of this machine (the same machine id) would
	// replace the earlier one, which is still connected: refused.
	_, err = api.ConnectMachine(wait.Ctx(t), connect.NewRequest(&pb.ConnectMachineRequest{Role: daemonRole, DaemonAddress: replacement.url, PairingToken: listenPairingToken}))
	if connect.CodeOf(err) != connect.CodeFailedPrecondition || !strings.Contains(err.Error(), "is connected from this machine now") {
		t.Fatalf("pairing while this machine's daemon runs: %v", err)
	}
	daemon.stop()
	wait.Recv(t, daemon.done)
	wait.For(t, func() bool {
		ds, err := api.ListDevices(t.Context(), connect.NewRequest(&pb.ListDevicesRequest{}))
		return err == nil && len(ds.Msg.GetDevices()) == 1 && !ds.Msg.GetDevices()[0].GetOnline()
	})
	res = connectMachine(t, api, rejoin)
	if res.GetDaemon().GetId() == "" || res.GetDaemon().GetId() == id || res.GetDaemon().GetName() != "desk" || res.GetDaemon().GetProblem() != 0 {
		t.Fatalf("offline rejoin: %v", res)
	}
	row, err := h.st.GetIdentity(t.Context(), store.KindDevice, id)
	requireListen(t, err)
	if row.DeletedAt == 0 || len(row.DialToken) != 0 {
		t.Fatalf("replaced identity was kept: %s", row.ID)
	}
}

func TestConnectListeningMachineBothChecksQuotaBeforePair(t *testing.T) {
	for _, tc := range []struct {
		kind  store.PrincipalKind
		limit int
	}{
		{store.KindDevice, auth.MaxLiveDevices},
		{store.KindWorker, auth.MaxLiveWorkers},
	} {
		t.Run(string(tc.kind), func(t *testing.T) {
			h := newServer(t, controlplane.Config{}, nil)
			browser, userID := h.machineBrowser(t, true)
			for i := range tc.limit {
				name := fmt.Sprintf("existing-%d", i)
				requireListen(t, h.st.CreateIdentity(t.Context(), store.Identity{
					Kind: tc.kind, ID: name, UserID: userID, Name: name, MachineID: name, CreatedAt: 1,
				}))
			}
			api := circusv1connect.NewMachineServiceClient(browser, h.base)
			daemon := startListener(t, pending(credfile.RoleDaemon))
			worker := startListener(t, pending(credfile.RoleWorker))
			const name = "new-machine"
			_, err := api.ConnectMachine(wait.Ctx(t), connect.NewRequest(&pb.ConnectMachineRequest{
				Role: bothRoles, DaemonAddress: daemon.url, WorkerAddress: worker.url,
				PairingToken: listenPairingToken, Name: name,
			}))
			if connect.CodeOf(err) != connect.CodeResourceExhausted {
				t.Fatalf("BOTH with full %s quota: %v", tc.kind, err)
			}
			for _, f := range []*listenerFixture{daemon, worker} {
				creds, err := credfile.Load(f.path)
				requireListen(t, err)
				if creds.PrincipalID != "" || creds.Token != "" || creds.PairingToken != listenPairingToken {
					t.Errorf("%s credential changed before quota rejection", creds.Role)
				}
			}
			for _, kind := range []store.PrincipalKind{store.KindDevice, store.KindWorker} {
				if _, err := h.st.GetIdentityByName(t.Context(), kind, userID, name); !errors.Is(err, store.ErrNotFound) {
					t.Errorf("%s identity lookup after quota rejection: %v, want not found", kind, err)
				}
			}
		})
	}
}

func TestListeningMachineSetAddressAndDelete(t *testing.T) {
	t.Setenv("HOME", t.TempDir())
	t.Setenv("XDG_CONFIG_HOME", t.TempDir())
	h := newServer(t, controlplane.Config{}, nil)
	browser, _ := h.machineBrowser(t, true)
	api := circusv1connect.NewMachineServiceClient(browser, h.base)
	old := startListener(t, pending(credfile.RoleWorker))
	joined := connectMachine(t, api, &pb.ConnectMachineRequest{Role: workerRole, WorkerAddress: old.url, PairingToken: listenPairingToken}).GetWorker()
	if joined.GetProblem() != 0 || joined.GetId() == "" {
		t.Fatalf("initial worker: %v", joined)
	}
	file, err := credfile.Load(old.path)
	requireListen(t, err)
	busy := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet || r.URL.Path != "/v1/link/worker" || auth.BearerToken(r) != file.Token {
			t.Error("redial used the wrong worker path or bearer")
		}
		w.Header().Set("Circus-Link", "busy")
		w.WriteHeader(http.StatusConflict)
	}))
	t.Cleanup(busy.Close)
	set := func(address string) {
		t.Helper()
		_, err := api.SetDialAddress(wait.Ctx(t), connect.NewRequest(&pb.SetDialAddressRequest{WorkerId: joined.GetId(), Address: address}))
		requireListen(t, err)
	}
	set(busy.URL)
	current := func() *pb.Worker {
		r, err := api.ListWorkers(t.Context(), connect.NewRequest(&pb.ListWorkersRequest{}))
		requireListen(t, err)
		if len(r.Msg.GetWorkers()) != 1 {
			t.Fatalf("ListWorkers = %v", r.Msg)
		}
		return r.Msg.GetWorkers()[0]
	}
	wait.For(t, func() bool {
		w := current()
		return !w.GetOnline() && w.GetDialAddress() == busy.URL && w.GetDialProblem() == pb.DialProblem_DIAL_PROBLEM_BUSY && w.GetDialDetail() != ""
	})
	next := startListener(t, file)
	set(next.url)
	wait.For(t, func() bool {
		w := current()
		return w.GetOnline() && w.GetDialAddress() == next.url && w.GetDialProblem() == 0 && w.GetDialDetail() == ""
	})
	_, err = api.DeleteWorker(wait.Ctx(t), connect.NewRequest(&pb.DeleteWorkerRequest{WorkerId: joined.GetId()}))
	requireListen(t, err)
	wait.Recv(t, next.done)
	if _, err := os.Stat(next.path); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("worker credential after delete: %v", err)
	}
	if _, err := credfile.Load(old.path); err != nil {
		t.Fatalf("revoke also touched previous address: %v", err)
	}
	row, err := h.st.GetIdentity(t.Context(), store.KindWorker, joined.GetId())
	requireListen(t, err)
	if row.DeletedAt == 0 || len(row.DialToken) != 0 {
		t.Fatal("worker was not deleted")
	}
}

func TestConnectListeningMachineHandshakeFailure(t *testing.T) {
	h := newServer(t, controlplane.Config{}, nil)
	browser, _ := h.machineBrowser(t, true)
	api := circusv1connect.NewMachineServiceClient(browser, h.base)
	bad := startBadHelloListener(t)
	res := connectMachine(t, api, &pb.ConnectMachineRequest{Role: daemonRole, DaemonAddress: bad, PairingToken: listenPairingToken, Name: "broken"}).GetDaemon()
	if res.GetId() == "" || res.GetName() != "broken" || res.GetProblem() != pb.DialProblem_DIAL_PROBLEM_HANDSHAKE || res.GetDetail() == "" {
		t.Fatalf("first handshake failure: %v", res)
	}
	devices, err := api.ListDevices(wait.Ctx(t), connect.NewRequest(&pb.ListDevicesRequest{}))
	requireListen(t, err)
	if len(devices.Msg.GetDevices()) != 1 || devices.Msg.GetDevices()[0].GetOnline() ||
		devices.Msg.GetDevices()[0].GetDialProblem() != res.GetProblem() || devices.Msg.GetDevices()[0].GetDialDetail() != res.GetDetail() {
		t.Fatalf("handshake failure was not listed: %v", devices.Msg)
	}
}

func startBadHelloListener(t *testing.T) string {
	t.Helper()
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	requireListen(t, err)
	credential := pending(credfile.RoleDaemon)
	credential.Listen = ln.Addr().String()
	path := filepath.Join(t.TempDir(), "daemon.json")
	requireListen(t, credfile.Save(path, credential))
	ctx, stop := context.WithCancel(t.Context())
	done := make(chan error, 1)
	go func() {
		_, err := machinelistener.Run(ctx, machinelistener.Options{
			Path: path, Credential: credential, MachineID: "bad-hello",
			Link: func(ctx context.Context, conn wire.Conn, file credfile.File) error {
				_, _, err := wire.DialHello(ctx, conn, wire.DaemonUplink, &pb.Hello{ProtocolVersion: wire.ProtocolVersion + 1, BootId: "bad"}, file.PrincipalID, wire.Options{})
				return err
			},
		}, ln)
		done <- err
	}()
	t.Cleanup(func() { stop(); requireListen(t, wait.Recv(t, done)) })
	return "http://" + credential.Listen
}
