package main

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/EricWvi/circus/internal/auth"
	"github.com/EricWvi/circus/internal/controlplane"
	"github.com/EricWvi/circus/internal/credfile"
	"github.com/EricWvi/circus/internal/loopback"
	"github.com/EricWvi/circus/internal/machineid"
	"github.com/EricWvi/circus/internal/store"
	"github.com/EricWvi/circus/internal/store/sqlite"
	"github.com/EricWvi/circus/internal/store/sqlite/sqlitetest"
)

const enrollmentEmail = "owner@example.com"

// joinHarness runs a real control plane in process (plaintext on loopback)
// and points the credential directory at a test directory. Tests using it
// set the environment, so they do not run in parallel.
type joinHarness struct {
	t      *testing.T
	db     string
	st     *sqlite.DB
	base   string
	cfgDir string
	config string
}

func newJoinHarness(t *testing.T, options ...func(*joinHarness, *controlplane.Config)) *joinHarness {
	t.Helper()
	dir := t.TempDir()
	h := &joinHarness{t: t, db: filepath.Join(dir, "circus.db"), cfgDir: filepath.Join(dir, "config")}
	t.Setenv("CIRCUS_HOME", "")
	t.Setenv("XDG_CONFIG_HOME", h.cfgDir)
	sqlitetest.Seed(t, h.db)
	st, err := sqlite.Open(context.Background(), h.db, sqlite.Options{})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { st.Close() })
	h.st = st
	if err := st.CreateUser(t.Context(), store.User{ID: "owner", Email: enrollmentEmail, Role: store.RoleUser, CreatedAt: time.Now().UnixMilli()}); err != nil {
		t.Fatal(err)
	}
	h.config = writeServerTestConfig(t, fmt.Sprintf("db: %q\n", h.db))
	cfg := controlplane.Config{Listen: "127.0.0.1:0", DevInsecure: true, LogOutput: io.Discard}
	for _, option := range options {
		option(h, &cfg)
	}
	srv, err := controlplane.New(context.Background(), st, cfg)
	if err != nil {
		t.Fatal(err)
	}
	if err := srv.Start(); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		_ = srv.Shutdown(ctx)
	})
	h.base = "http://" + srv.Addr().String()
	return h
}

// link runs `circus server enroll-token create` against the harness's
// database and returns the printed link.
func (h *joinHarness) link(role string) string {
	h.t.Helper()
	link, _, err := h.linkWith(role)
	if err != nil {
		h.t.Fatalf("enroll-token create --role %s: %v", role, err)
	}
	return link
}

// linkWith runs `circus server enroll-token create` with more arguments
// and returns the link and what it printed on stderr.
func (h *joinHarness) linkWith(role string, args ...string) (string, string, error) {
	var out, errOut bytes.Buffer
	err := enrollTokenCreate(append([]string{"--user", enrollmentEmail, "--role", role, "--url", h.base, "--config", h.config}, args...), &out, &errOut)
	return strings.TrimSpace(out.String()), errOut.String(), err
}

func (h *joinHarness) join(args ...string) (string, error) {
	return h.joinStdin("", args...)
}

// joinStdin runs join with stdin holding the given text.
func (h *joinHarness) joinStdin(stdin string, args ...string) (string, error) {
	var out bytes.Buffer
	err := joinCommand(args, strings.NewReader(stdin), &out, io.Discard)
	return out.String(), err
}

// admin runs `circus server <args> --config <harness config>`.
func (h *joinHarness) admin(args ...string) (string, string, error) {
	var out, errOut bytes.Buffer
	err := serverCommand(append(args, "--config", h.config), &out, &errOut)
	return out.String(), errOut.String(), err
}

// cred loads the role's credential file, or reports it absent.
func (h *joinHarness) cred(role credfile.Role) (credfile.File, bool) {
	h.t.Helper()
	path := filepath.Join(h.cfgDir, "circus", string(role)+".json")
	f, err := credfile.Load(path)
	if err == credfile.ErrNotFound { //nolint:errorlint // sentinel returned as is
		return f, false
	}
	if err != nil {
		h.t.Fatal(err)
	}
	if info, err := os.Stat(path); err != nil || info.Mode().Perm() != 0o600 {
		h.t.Fatalf("%s: mode %v, %v", path, info.Mode(), err)
	}
	return f, true
}

// authenticates checks that the file's token authenticates as its role.
func (h *joinHarness) authenticates(f credfile.File) {
	h.t.Helper()
	r := httptest.NewRequest("GET", "/v1/whoami", nil)
	r.Header.Set("Authorization", "Bearer "+f.Token)
	p, err := auth.NewAuthenticator(h.st, auth.Options{}).Authenticate(context.Background(), r)
	if err != nil || p.ID != f.PrincipalID || auth.RoleName(p.Kind) != string(f.Role) {
		h.t.Fatalf("%s credential: principal %+v, %v", f.Role, p, err)
	}
	if want, _ := machineid.Get(); p.MachineID != want {
		h.t.Fatalf("%s machine id %q, want %q", f.Role, p.MachineID, want)
	}
}

func TestJoinBothRolesFromOneLink(t *testing.T) {
	h := newJoinHarness(t)
	link := h.link("both")
	if frag := link[strings.Index(link, "#")+1:]; strings.Count(frag, ".") != 1 {
		t.Fatalf("both-role link %q", link)
	}
	out, err := h.join(link, "--name", "box")
	if err != nil {
		t.Fatalf("join: %v\n%s", err, out)
	}
	d, okD := h.cred(credfile.RoleDaemon)
	w, okW := h.cred(credfile.RoleWorker)
	if !okD || !okW || d.PrincipalID == w.PrincipalID || d.Token == w.Token {
		t.Fatalf("credentials: daemon %v, worker %v", okD, okW)
	}
	h.authenticates(d)
	h.authenticates(w)
	// Both identities share the machine id and the name, in their own tables.
	for _, kind := range []store.PrincipalKind{store.KindDevice, store.KindWorker} {
		ids, _ := h.st.ListIdentities(context.Background(), kind, mustUser(t, h.st).ID)
		if len(ids) != 1 || ids[0].Name != "box" {
			t.Fatalf("%s identities: %+v", kind, ids)
		}
	}
	// Each token was single-use.
	if _, err := h.join(link, "--name", "box2", "--force"); err == nil || !strings.Contains(err.Error(), "refused the link") {
		t.Fatalf("reused link: %v", err)
	}
}

// The daemon enrolls, the worker fails: the daemon file stays, the error
// names the worker role and join fails.
func TestJoinBothPartialFailure(t *testing.T) {
	h := newJoinHarness(t)
	// A worker named "BOX" already exists for this user.
	tok, _, err := auth.CreateEnrollToken(context.Background(), h.st, mustUser(t, h.st).ID, store.KindWorker, time.Hour, time.Now())
	if err != nil {
		t.Fatal(err)
	}
	if _, err := auth.Enroll(context.Background(), h.st, auth.EnrollRequest{Token: tok, Kind: store.KindWorker, Name: "BOX", MachineID: "other"}, time.Now()); err != nil {
		t.Fatal(err)
	}
	out, err := h.join(h.link("both"), "--name", "box")
	if err == nil {
		t.Fatalf("join succeeded:\n%s", out)
	}
	msg := err.Error()
	if !strings.Contains(msg, "enrolling the worker role failed") || !strings.Contains(msg, "[daemon]") || !strings.Contains(msg, "--name") ||
		!strings.Contains(msg, `a worker named "BOX" already exists`) {
		t.Fatalf("error does not say which role failed: %v", err)
	}
	// It says how to enroll the worker on its own: the same link still
	// holds an unused worker token.
	if !strings.Contains(msg, "To enroll the worker: fix that, then run `circus join --role worker` with this same link (its worker token is still unused)") ||
		!strings.Contains(msg, "get a new worker link") {
		t.Fatalf("error does not say what to do next: %v", err)
	}
	d, ok := h.cred(credfile.RoleDaemon)
	if !ok {
		t.Fatal("daemon credential not kept")
	}
	h.authenticates(d)
	if _, ok := h.cred(credfile.RoleWorker); ok {
		t.Fatal("worker credential written")
	}
	if !strings.Contains(out, `Joined as daemon "box"`) {
		t.Fatalf("output: %q", out)
	}
}

func TestJoinSingleTokenLink(t *testing.T) {
	h := newJoinHarness(t)
	worker := h.link("worker")
	if _, err := h.join(worker, "--role", "both"); err == nil || !strings.Contains(err.Error(), "one token") {
		t.Fatalf("--role both on a one-token link: %v", err)
	}
	if _, err := h.join(worker, "--role", "worker", "--name", "w"); err != nil {
		t.Fatal(err)
	}
	w, ok := h.cred(credfile.RoleWorker)
	if !ok {
		t.Fatal("no worker credential")
	}
	h.authenticates(w)
	if _, ok := h.cred(credfile.RoleDaemon); ok {
		t.Fatal("daemon credential written for a worker link")
	}
	// Without --role a one-token link enrolls the daemon.
	if _, err := h.join(h.link("daemon"), "--name", "d"); err != nil {
		t.Fatal(err)
	}
	if d, ok := h.cred(credfile.RoleDaemon); !ok {
		t.Fatal("no daemon credential")
	} else {
		h.authenticates(d)
	}
}

// --role selects one role of a two-token link; the other token stays usable.
func TestJoinRoleFilterOnBothLink(t *testing.T) {
	h := newJoinHarness(t)
	link := h.link("both")
	if _, err := h.join(link, "--role", "worker", "--name", "box"); err != nil {
		t.Fatal(err)
	}
	if _, ok := h.cred(credfile.RoleDaemon); ok {
		t.Fatal("daemon enrolled with --role worker")
	}
	if _, err := h.join(link, "--role", "daemon", "--name", "box"); err != nil {
		t.Fatalf("daemon token of the same link: %v", err)
	}
	for _, role := range []credfile.Role{credfile.RoleDaemon, credfile.RoleWorker} {
		f, ok := h.cred(role)
		if !ok {
			t.Fatalf("no %s credential", role)
		}
		h.authenticates(f)
	}
}

func TestParseJoinLink(t *testing.T) {
	a, b := strings.Repeat("A", auth.TokenLen), strings.Repeat("B", auth.TokenLen-1)+"A"
	for _, c := range []struct {
		link string
		ok   bool
	}{
		{"https://h:1/join#" + a, true},
		{"https://h:1/join#" + a + "." + b, true},
		{"http://127.0.0.1:1/join#" + a, true},
		{"http://h:1/join#" + a, false},
		{"https://h:1/join#" + a + ".", false},
		{"https://h:1/join#" + a + "." + b + "." + a, false},
		{"https://h:1/join#" + a[:40], false},
		{"https://h:1/other#" + a, false},
		{"https://h:1/join", false},
	} {
		if _, err := parseJoinLink(c.link); (err == nil) != c.ok {
			t.Errorf("%s: %v", c.link, err)
		}
	}
}

func mustUser(t *testing.T, st store.Store) store.User {
	t.Helper()
	u, err := st.GetUserByEmail(t.Context(), enrollmentEmail)
	if err != nil {
		t.Fatal(err)
	}
	return u
}

// M-2: the link can come from stdin, with "-" or without an argument, so the
// token never reaches argv.
func TestJoinReadsLinkFromStdin(t *testing.T) {
	h := newJoinHarness(t)
	if _, err := h.joinStdin(h.link("daemon")+"\n", "-", "--name", "a"); err != nil {
		t.Fatalf("join -: %v", err)
	}
	if d, ok := h.cred(credfile.RoleDaemon); !ok {
		t.Fatal("no daemon credential")
	} else {
		h.authenticates(d)
	}
	// No argument, no trailing newline, flags only.
	if _, err := h.joinStdin("  "+h.link("worker"), "--role", "worker", "--name", "b"); err != nil {
		t.Fatalf("join without a link argument: %v", err)
	}
	if _, ok := h.cred(credfile.RoleWorker); !ok {
		t.Fatal("no worker credential")
	}
	if _, err := h.joinStdin("", "--force"); err == nil || !strings.Contains(err.Error(), "no join link on stdin") {
		t.Fatalf("empty stdin: %v", err)
	}
	if _, err := h.joinStdin("x", "a", "b"); err == nil {
		t.Fatal("two positional links accepted")
	}
}

// End to end through the CLI: revoke frees the name (found ignoring case),
// list shows it gone, and the machine joins again under the same name.
func TestRejoinSameNameAfterRevoke(t *testing.T) {
	h := newJoinHarness(t)
	if _, err := h.join(h.link("daemon"), "--name", "laptop"); err != nil {
		t.Fatal(err)
	}
	old, _ := h.cred(credfile.RoleDaemon)
	out, errOut, err := h.admin("device", "list")
	if err != nil || !strings.Contains(out, "laptop") || !strings.Contains(out, old.PrincipalID) ||
		!strings.Contains(out, enrollmentEmail) || !strings.Contains(out, "LAST CONNECTED") || !strings.Contains(errOut, "database: "+h.db) {
		t.Fatalf("device list: %v\n%s%s", err, out, errOut)
	}
	if out, _, _ := h.admin("worker", "list"); strings.Contains(out, "laptop") {
		t.Fatalf("worker list shows the device:\n%s", out)
	}
	if out, _, err := h.admin("device", "revoke", "--user", enrollmentEmail, "LAPTOP"); err != nil ||
		!strings.Contains(out, `device "laptop" (`+old.PrincipalID+")") || !strings.Contains(out, "can join again") {
		t.Fatalf("revoke: %v %q", err, out)
	}
	if out, _, _ := h.admin("device", "list"); strings.Contains(out, "laptop") {
		t.Fatalf("revoked device still listed:\n%s", out)
	}
	if _, _, err := h.admin("device", "revoke", "--user", enrollmentEmail, "laptop"); err == nil || !strings.Contains(err.Error(), `no device named "laptop"`) {
		t.Fatalf("second revoke: %v", err)
	}
	out, err = h.joinStdin(h.link("daemon"), "--name", "laptop", "--force")
	if err != nil {
		t.Fatalf("rejoin after revoke: %v", err)
	}
	if strings.Contains(out, "Replaced") {
		t.Fatalf("rejoin after revoke reports a replacement:\n%s", out)
	}
	fresh, _ := h.cred(credfile.RoleDaemon)
	if fresh.PrincipalID == old.PrincipalID {
		t.Fatal("rejoin kept the old identity")
	}
	h.authenticates(fresh)
}

// A plain join from another machine never replaces anything: a taken name
// is refused with a pointer to a rejoin link. A rejoin link (enroll-token
// create --replace) replaces the named identity under its name and says
// so; it refuses another --name. The replaced credential no longer
// authenticates.
func TestJoinRejoinLink(t *testing.T) {
	h := newJoinHarness(t)
	if _, err := h.join(h.link("daemon"), "--name", "box"); err != nil {
		t.Fatal(err)
	}
	old, _ := h.cred(credfile.RoleDaemon)
	t.Setenv(machineid.OverrideEnv, "another-machine")
	if _, err := h.join(h.link("both"), "--name", "Box"); err == nil ||
		!strings.Contains(err.Error(), `a daemon named "box" already exists`) || !strings.Contains(err.Error(), "--replace <name>") {
		t.Fatalf("plain join under a taken name: %v", err)
	}
	t.Setenv(machineid.OverrideEnv, "")

	// --replace: one role, and an identity of the user of that kind.
	for args, want := range map[string]string{
		"both":   "--replace needs --role daemon or --role worker",
		"worker": `has no worker named "box"`,
		"daemon": `has no device named "nope"`,
	} {
		name := "box"
		if args == "daemon" {
			name = "nope"
		}
		if _, _, err := h.linkWith(args, "--replace", name); err == nil || !strings.Contains(err.Error(), want) {
			t.Errorf("--role %s --replace %s: %v", args, name, err)
		}
	}
	link, notice, err := h.linkWith("daemon", "--replace", "BOX")
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(notice, fmt.Sprintf(`replaces device "box" (%s)`, old.PrincipalID)) || !strings.Contains(notice, "\n  circus join\n") {
		t.Fatalf("enroll-token create --replace said:\n%s", notice)
	}
	// Another name is refused; the credential file of this control plane
	// needs no --force.
	if _, err := h.join(link, "--name", "other"); err == nil || !strings.Contains(err.Error(), `this link rejoins as daemon "box"`) {
		t.Fatalf("rejoin under another name: %v", err)
	}
	out, err := h.join(link)
	if err != nil {
		t.Fatalf("rejoin: %v\n%s", err, out)
	}
	d, _ := h.cred(credfile.RoleDaemon)
	want := fmt.Sprintf("Replaced this machine's earlier daemon %q (%s).\nJoined as daemon %q (%s).", "box", old.PrincipalID, "box", d.PrincipalID)
	if !strings.Contains(out, want) {
		t.Fatalf("output:\n%s\nwant it to contain:\n%s", out, want)
	}
	h.authenticates(d)
	r := httptest.NewRequest("GET", "/v1/whoami", nil)
	r.Header.Set("Authorization", "Bearer "+old.Token)
	if _, err := auth.NewAuthenticator(h.st, auth.Options{}).Authenticate(context.Background(), r); !errors.Is(err, auth.ErrRevoked) {
		t.Fatalf("replaced credential: %v", err)
	}
	if ids, _ := h.st.ListIdentities(context.Background(), store.KindDevice, mustUser(t, h.st).ID); len(ids) != 1 || ids[0].ID != d.PrincipalID {
		t.Fatalf("devices: %+v", ids)
	}
}

// Joining this machine again with any link replaces its earlier identity
// of the role (offline here, as no daemon runs) under its name and says so;
// the credential file of this control plane needs no --force, one of
// another control plane does.
func TestJoinReplacesThisMachinesIdentity(t *testing.T) {
	h := newJoinHarness(t)
	if _, err := h.join(h.link("daemon"), "--name", "box"); err != nil {
		t.Fatal(err)
	}
	old, _ := h.cred(credfile.RoleDaemon)
	out, err := h.join(h.link("daemon"))
	if err != nil {
		t.Fatal(err)
	}
	d, _ := h.cred(credfile.RoleDaemon)
	want := fmt.Sprintf("Replaced this machine's earlier daemon %q (%s).\nJoined as daemon %q (%s).", "box", old.PrincipalID, "box", d.PrincipalID)
	if !strings.Contains(out, want) {
		t.Fatalf("output:\n%s\nwant it to contain:\n%s", out, want)
	}
	h.authenticates(d)
	r := httptest.NewRequest("GET", "/v1/whoami", nil)
	r.Header.Set("Authorization", "Bearer "+old.Token)
	if _, err := auth.NewAuthenticator(h.st, auth.Options{}).Authenticate(context.Background(), r); !errors.Is(err, auth.ErrRevoked) {
		t.Fatalf("replaced credential: %v", err)
	}
	id, err := h.st.GetIdentity(context.Background(), store.KindDevice, d.PrincipalID)
	if err != nil || id.OSUser == "" || id.OSUser != machineid.OSUser() {
		t.Fatalf("OS user %q, %v", id.OSUser, err)
	}

	// A credential of another control plane, or one that cannot be read,
	// is kept unless --force replaces it.
	path := filepath.Join(h.cfgDir, "circus", "daemon.json")
	elsewhere := d
	elsewhere.ControlPlaneURL = "https://elsewhere.example.com"
	if err := credfile.Save(path, elsewhere); err != nil {
		t.Fatal(err)
	}
	link := h.link("daemon")
	if _, err := h.join(link); err == nil || !strings.Contains(err.Error(), "for another control plane (https://elsewhere.example.com); pass --force") {
		t.Fatalf("over another control plane's credential: %v", err)
	}
	if err := os.WriteFile(path, []byte("{"), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := h.join(link); err == nil || !strings.Contains(err.Error(), "cannot be read") {
		t.Fatalf("over an unreadable credential: %v", err)
	}
	if out, err := h.join(link, "--force"); err != nil || !strings.Contains(out, `Replaced this machine's earlier daemon "box"`) {
		t.Fatalf("--force: %v\n%s", err, out)
	}
}

// A credential directory the join cannot write to is found before the
// enrollment: the link stays unused and this machine's earlier identity
// stays enrolled.
func TestJoinChecksTheCredentialDirectoryFirst(t *testing.T) {
	if os.Geteuid() == 0 {
		t.Skip("root writes to read-only directories")
	}
	h := newJoinHarness(t)
	if _, err := h.join(h.link("daemon"), "--name", "box"); err != nil {
		t.Fatal(err)
	}
	old, _ := h.cred(credfile.RoleDaemon)
	dir := filepath.Join(h.cfgDir, "circus")
	if err := os.Chmod(dir, 0o500); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.Chmod(dir, 0o700) })
	link := h.link("daemon")
	if _, err := h.join(link); err == nil || !strings.Contains(err.Error(), "cannot save a credential in "+dir) ||
		!strings.Contains(err.Error(), "the link is still unused") {
		t.Fatalf("join into a read-only directory: %v", err)
	}
	h.authenticates(old)
	if entries, _ := os.ReadDir(dir); len(entries) != 1 {
		t.Fatalf("the check left %v", entries)
	}
	if err := os.Chmod(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	if out, err := h.join(link); err != nil || !strings.Contains(out, `Replaced this machine's earlier daemon "box"`) {
		t.Fatalf("join with the same link: %v\n%s", err, out)
	}
}

// Admin commands never create a database.
func TestAdminCommandsNeedExistingDatabase(t *testing.T) {
	missing := filepath.Join(t.TempDir(), "nope", "circus.db")
	for _, args := range [][]string{
		{"enroll-token", "create", "--user", enrollmentEmail, "--role", "daemon", "--url", "https://h:1"},
		{"device", "revoke", "--user", enrollmentEmail, "x"},
		{"worker", "list"},
	} {
		var out, errOut bytes.Buffer
		err := serverCommand(append(args, "--config", writeServerTestConfig(t, fmt.Sprintf("db: %q\n", missing))), &out, &errOut)
		if err == nil || !strings.Contains(err.Error(), missing) {
			t.Errorf("%v: %v", args, err)
		}
	}
	if _, err := os.Stat(filepath.Dir(missing)); !os.IsNotExist(err) {
		t.Fatalf("an admin command created %s", filepath.Dir(missing))
	}
}

// Doctor fails when the server's principal or role differs from the
// credential file.
func TestDoctorPrincipalMismatch(t *testing.T) {
	h := newJoinHarness(t)
	if _, err := h.join(h.link("both"), "--name", "box"); err != nil {
		t.Fatal(err)
	}
	var out bytes.Buffer
	if err := doctorCommand(nil, &out, io.Discard); err != nil || strings.Count(out.String(), "credential accepted") != 2 {
		t.Fatalf("doctor: %v\n%s", err, &out)
	}
	path := filepath.Join(h.cfgDir, "circus", "daemon.json")
	d, _ := h.cred(credfile.RoleDaemon)
	w, _ := h.cred(credfile.RoleWorker)
	for name, edit := range map[string]func(*credfile.File){
		"principal": func(f *credfile.File) { f.PrincipalID = "someone-else" },
		"role":      func(f *credfile.File) { f.Token = w.Token },
	} {
		f := d
		edit(&f)
		if err := credfile.Save(path, f); err != nil {
			t.Fatal(err)
		}
		out.Reset()
		err := doctorCommand([]string{"--role", "daemon"}, &out, io.Discard)
		if err == nil || !strings.Contains(out.String(), "not this file's principal") {
			t.Errorf("%s mismatch: %v\n%s", name, err, &out)
		}
	}
}

// The CLI client follows no redirect, so a token is never resent to
// another URL.
func TestClientRefusesRedirects(t *testing.T) {
	var hit atomic.Bool
	target := httptest.NewServer(http.HandlerFunc(func(http.ResponseWriter, *http.Request) { hit.Store(true) }))
	defer target.Close()
	redirect := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, target.URL+"/v1/whoami", http.StatusTemporaryRedirect)
	}))
	defer redirect.Close()
	client, err := httpClient(redirect.URL, "")
	if err != nil {
		t.Fatal(err)
	}
	defer client.CloseIdleConnections()
	req, _ := http.NewRequest(http.MethodGet, redirect.URL+"/v1/whoami", nil)
	req.Header.Set("Authorization", "Bearer secret")
	if _, err := client.Do(req); !errors.Is(err, loopback.ErrRedirect) {
		t.Fatalf("redirect followed or wrong error: %v", err)
	}
	if hit.Load() {
		t.Fatal("redirect target was contacted")
	}
}

// An http:// control plane URL gets the loopback dial check: a host
// that resolves to a non-loopback address is refused after the dial, before
// any request is written.
func TestClientLoopbackDialCheck(t *testing.T) {
	var hit atomic.Bool
	handler := http.HandlerFunc(func(http.ResponseWriter, *http.Request) { hit.Store(true) })
	local := httptest.NewServer(handler)
	defer local.Close()
	// Upper-case scheme is still recognised as plaintext.
	client, err := httpClient(strings.Replace(local.URL, "http://", "HTTP://", 1), "")
	if err != nil {
		t.Fatal(err)
	}
	resp, err := client.Get(local.URL + "/x")
	if err != nil {
		t.Fatalf("loopback: %v", err)
	}
	resp.Body.Close()
	client.CloseIdleConnections()

	// A listener on this machine's own non-loopback address stands in for a
	// "localhost" that resolves elsewhere: the client built for an http://
	// base URL must refuse it at dial time, whatever the request URL says.
	far := nonLoopbackListener(t)
	if far == nil {
		t.Skip("no non-loopback IPv4 address on this machine")
	}
	srv := &http.Server{Handler: handler}
	go srv.Serve(far)
	defer srv.Close()
	hit.Store(false)
	_, port, _ := net.SplitHostPort(far.Addr().String())
	client, err = httpClient("http://localhost:"+port, "")
	if err != nil {
		t.Fatal(err)
	}
	defer client.CloseIdleConnections()
	if _, err := client.Get("http://" + far.Addr().String() + "/x"); err == nil || !strings.Contains(err.Error(), "non-loopback") {
		t.Fatalf("non-loopback remote over http: %v", err)
	}
	if hit.Load() {
		t.Fatal("request reached the non-loopback server")
	}
	// The same URL as a base is refused before any dial.
	if _, err := httpClient("HTTP://"+far.Addr().String(), ""); err == nil || !strings.Contains(err.Error(), "loopback") {
		t.Fatalf("non-loopback http base URL accepted: %v", err)
	}
}

func nonLoopbackListener(t *testing.T) net.Listener {
	addrs, _ := net.InterfaceAddrs()
	for _, a := range addrs {
		ipn, ok := a.(*net.IPNet)
		if !ok || ipn.IP.IsLoopback() || ipn.IP.To4() == nil || ipn.IP.IsLinkLocalUnicast() {
			continue
		}
		if ln, err := net.Listen("tcp", net.JoinHostPort(ipn.IP.String(), "0")); err == nil {
			return ln
		}
	}
	return nil
}

// Doctor validates the URL in the credential file before sending the
// token, and accepts an upper-case scheme on loopback.
func TestDoctorValidatesFileURL(t *testing.T) {
	h := newJoinHarness(t)
	if _, err := h.join(h.link("daemon"), "--name", "box"); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(h.cfgDir, "circus", "daemon.json")
	d, _ := h.cred(credfile.RoleDaemon)
	for raw, ok := range map[string]bool{
		strings.Replace(h.base, "http://", "HTTP://", 1): true,
		"HTTP://example.com:8443":                        false,
		"ftp://example.com":                              false,
	} {
		f := d
		f.ControlPlaneURL = raw
		if err := credfile.Save(path, f); err != nil {
			t.Fatal(err)
		}
		var out bytes.Buffer
		err := doctorCommand(nil, &out, io.Discard)
		if (err == nil) != ok {
			t.Errorf("%s: %v\n%s", raw, err, &out)
		}
		if !ok && !strings.Contains(out.String(), "control_plane_url") {
			t.Errorf("%s: no URL diagnosis\n%s", raw, &out)
		}
	}
}

// A CA file problem names the flag the operator has to fix.
func TestClientCAFileErrorNamesFlag(t *testing.T) {
	empty := filepath.Join(t.TempDir(), "empty.pem")
	if err := os.WriteFile(empty, []byte("no certificate"), 0600); err != nil {
		t.Fatal(err)
	}
	for _, ca := range []string{filepath.Join(t.TempDir(), "missing.pem"), empty} {
		if _, err := httpClient("https://example.com", ca); err == nil || !strings.Contains(err.Error(), "--ca-file") {
			t.Fatalf("%s: %v", ca, err)
		}
	}
}

func TestAdminMachinesByUser(t *testing.T) {
	h := newJoinHarness(t)
	const otherEmail = "another@example.com"
	if _, _, err := h.admin("enroll-token", "create", "--user", otherEmail, "--role", "both", "--url", h.base); err == nil || !strings.Contains(err.Error(), otherEmail) {
		t.Fatalf("enrollment for unknown email: %v", err)
	}
	if err := h.st.CreateUser(t.Context(), store.User{ID: "another", Email: otherEmail, Role: store.RoleUser, CreatedAt: time.Now().UnixMilli()}); err != nil {
		t.Fatal(err)
	}
	if _, err := h.joinStdin(h.link("both"), "--name", "shared"); err != nil {
		t.Fatal(err)
	}
	link, _, err := h.admin("enroll-token", "create", "--user", otherEmail, "--role", "both", "--url", h.base)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := h.joinStdin(link, "--name", "shared", "--force"); err != nil {
		t.Fatal(err)
	}
	for _, kind := range []string{"device", "worker"} {
		out, _, err := h.admin(kind, "list")
		if err != nil || !strings.Contains(out, enrollmentEmail) || !strings.Contains(out, otherEmail) || strings.Count(out, "shared") != 2 {
			t.Fatalf("%s list: %q, %v", kind, out, err)
		}
		if _, _, err := h.admin(kind, "revoke", "shared"); err == nil || !strings.Contains(err.Error(), "--user") {
			t.Fatalf("%s revoke without user: %v", kind, err)
		}
		if _, _, err := h.admin(kind, "revoke", "--user", otherEmail, "shared"); err != nil {
			t.Fatal(err)
		}
		out, _, err = h.admin(kind, "list")
		if err != nil || !strings.Contains(out, enrollmentEmail) || strings.Contains(out, otherEmail) || strings.Count(out, "shared") != 1 {
			t.Fatalf("%s list after revoking: %q, %v", kind, out, err)
		}
	}
}

func TestJoinShowsLiveIdentityLimitMessage(t *testing.T) {
	h := newJoinHarness(t)
	ctx := t.Context()
	owner, err := h.st.GetUserByEmail(ctx, enrollmentEmail)
	if err != nil {
		t.Fatal(err)
	}
	for i := range auth.MaxLiveWorkers {
		id := fmt.Sprintf("worker-%d", i)
		if err := h.st.CreateIdentity(ctx, store.Identity{Kind: store.KindWorker, ID: id, Name: id, UserID: owner.ID,
			MachineID: "test-machine", CreatedAt: time.Now().UnixMilli()}); err != nil {
			t.Fatal(err)
		}
	}
	_, err = h.joinStdin(h.link("worker"), "--role", "worker", "--name", "extra")
	if err == nil || err.Error() != "live worker limit reached; revoke one first" {
		t.Fatalf("join error = %v", err)
	}
}

func TestRejoinRestartsInstalledDaemon(t *testing.T) {
	if runtime.GOOS != "linux" {
		t.Skip("uses a systemctl fake")
	}
	for _, tc := range []struct {
		name                       string
		fail, otherPath, otherHome bool
		// serviceEnv is recorded in the service and shellEnv set in the
		// join's environment; staleVars are the identity variables that
		// then differ, so the join asks for a reinstall.
		serviceEnv, shellEnv []string
		staleVars            string
	}{
		{name: "matching service"},
		{name: "restart failure", fail: true},
		{name: "different credentials", otherPath: true},
		{name: "different circus home with the same credentials", otherHome: true},
		{name: "matching identity variables", serviceEnv: []string{"CIRCUS_MACHINE_ID=clone-2"}, shellEnv: []string{"CIRCUS_MACHINE_ID=clone-2"}},
		{name: "service with an old machine id override", serviceEnv: []string{"CIRCUS_MACHINE_ID=clone-1"}, shellEnv: []string{"CIRCUS_MACHINE_ID=clone-2"}, staleVars: "CIRCUS_MACHINE_ID"},
		{name: "shell with an instance the service lacks", shellEnv: []string{"CIRCUS_INSTANCE=dev2"}, staleVars: "CIRCUS_INSTANCE"},
		{name: "both differ", serviceEnv: []string{"CIRCUS_MACHINE_ID=clone-1"}, shellEnv: []string{"CIRCUS_INSTANCE=dev2"}, staleVars: "CIRCUS_MACHINE_ID and CIRCUS_INSTANCE"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			h := newJoinHarness(t)
			if _, err := h.join(h.link("daemon"), "--name", "laptop"); err != nil {
				t.Fatal(err)
			}
			old, ok := h.cred(credfile.RoleDaemon)
			if !ok {
				t.Fatal("missing original credential")
			}
			if _, _, err := h.admin("device", "revoke", "--user", enrollmentEmail, "laptop"); err != nil {
				t.Fatal(err)
			}
			link := h.link("daemon")
			unit := filepath.Join(h.cfgDir, "systemd", "user", "circus-daemon.service")
			if err := os.MkdirAll(filepath.Dir(unit), 0700); err != nil {
				t.Fatal(err)
			}
			bin := t.TempDir()
			seen := filepath.Join(bin, "credentials-at-restart")
			credentials, err := credfile.Path(credfile.RoleDaemon)
			if err != nil {
				t.Fatal(err)
			}
			servicePath, serviceHome := credentials, ""
			if tc.otherPath {
				servicePath = filepath.Join(h.cfgDir, "other-credentials.json")
			}
			if tc.otherHome {
				serviceHome = filepath.Join(h.cfgDir, "another-home")
			}
			definition := fmt.Sprintf("[Service]\nExecStart=/opt/circus daemon --service --credentials %q\nEnvironment=%q\n", servicePath, "CIRCUS_HOME="+serviceHome)
			for _, entry := range tc.serviceEnv {
				definition += fmt.Sprintf("Environment=%q\n", entry)
			}
			t.Setenv(machineid.OverrideEnv, "")
			t.Setenv(machineid.InstanceEnv, "")
			for _, entry := range tc.shellEnv {
				name, value, _ := strings.Cut(entry, "=")
				t.Setenv(name, value)
			}
			if err := os.WriteFile(unit, []byte(definition), 0600); err != nil {
				t.Fatal(err)
			}
			t.Setenv("JOIN_TEST_CREDENTIALS", credentials)
			t.Setenv("JOIN_TEST_SEEN", seen)
			t.Setenv("PATH", bin)
			script := `#!/bin/sh
if [ "$*" != "--user restart circus-daemon.service" ]; then exit 2; fi
/bin/cp "$JOIN_TEST_CREDENTIALS" "$JOIN_TEST_SEEN" || exit 2
`
			if tc.fail {
				script += "printf 'restart failed in test\\n' >&2\nexit 1\n"
			}
			if err := os.WriteFile(filepath.Join(bin, "systemctl"), []byte(script), 0700); err != nil {
				t.Fatal(err)
			}
			var out, errOut bytes.Buffer
			if err := joinCommand([]string{link, "--name", "laptop", "--force"}, strings.NewReader(""), &out, &errOut); err != nil {
				t.Fatal(err)
			}
			fresh, ok := h.cred(credfile.RoleDaemon)
			if !ok || fresh.PrincipalID == old.PrincipalID {
				t.Fatal("credential was not replaced")
			}
			if tc.otherPath || tc.otherHome {
				_, seenErr := os.Stat(seen)
				if !errors.Is(seenErr, os.ErrNotExist) || !strings.Contains(out.String(), "Start the daemon with `circus daemon install`") ||
					strings.Contains(out.String(), "Restarted") || errOut.Len() != 0 {
					t.Fatalf("join with separate service: %q %q, restart marker: %v", out.String(), errOut.String(), seenErr)
				}
				return
			}
			if tc.staleVars != "" {
				_, seenErr := os.Stat(seen)
				want := "The installed circus daemon service runs with another " + tc.staleVars +
					" than this shell, so it was not restarted: reinstall it with `circus daemon install` to use this one."
				if !errors.Is(seenErr, os.ErrNotExist) || !strings.Contains(out.String(), want) || errOut.Len() != 0 {
					t.Fatalf("join with a service of another identity: %q %q, restart marker: %v", out.String(), errOut.String(), seenErr)
				}
				return
			}
			atRestart, err := credfile.Load(seen)
			if err != nil || atRestart != fresh {
				t.Fatalf("restart did not see the new credentials: %v", err)
			}
			if tc.fail {
				if !strings.Contains(errOut.String(), "warning: could not restart") || !strings.Contains(errOut.String(), "restart failed in test") {
					t.Fatalf("warning = %q", errOut.String())
				}
			} else if !strings.Contains(out.String(), "Restarted the circus device daemon service.") {
				t.Fatalf("join output = %q", out.String())
			}
		})
	}
}

// Joining as a worker restarts a worker service that reads the replaced
// credential, and otherwise says how to start the worker.
func TestJoinWorkerRestartsOrAdvises(t *testing.T) {
	if runtime.GOOS != "linux" {
		t.Skip("uses a systemctl fake")
	}
	for _, tc := range []struct {
		name, version, serviceHome, want string
		installed, restarted             bool
	}{
		{name: "matching service", version: "v1.2.3", installed: true, restarted: true, want: "Restarted the circus worker service."},
		{name: "service of another home", version: "v1.2.3", installed: true, serviceHome: "another-home",
			want: "The installed circus worker service reads another credential"},
		{name: "release without a service", version: "v1.2.3", want: "Install and start the worker service with `circus worker install`."},
		{name: "development build", version: "dev", want: "This circus is a development build: start the worker from the checkout (see worker/README.md)."},
	} {
		t.Run(tc.name, func(t *testing.T) {
			h := newJoinHarness(t)
			oldVersion := version
			t.Cleanup(func() { version = oldVersion })
			version = tc.version
			bin := t.TempDir()
			t.Setenv("JOIN_TEST_DIR", bin)
			t.Setenv("PATH", bin)
			if err := os.WriteFile(filepath.Join(bin, "systemctl"), []byte("#!/bin/sh\nprintf '%s\\n' \"$*\" >> \"$JOIN_TEST_DIR/calls\"\n"), 0o700); err != nil {
				t.Fatal(err)
			}
			if tc.installed {
				unit := filepath.Join(h.cfgDir, "systemd", "user", "circus-worker.service")
				if err := os.MkdirAll(filepath.Dir(unit), 0o700); err != nil {
					t.Fatal(err)
				}
				home := os.Getenv("CIRCUS_HOME")
				if tc.serviceHome != "" {
					home = filepath.Join(h.cfgDir, tc.serviceHome)
				}
				definition := fmt.Sprintf("[Service]\nExecStart=/data/worker/v1.2.3/circus-worker\nEnvironment=%q\nEnvironment=%q\n",
					"CIRCUS_HOME="+home, "XDG_CONFIG_HOME="+os.Getenv("XDG_CONFIG_HOME"))
				if err := os.WriteFile(unit, []byte(definition), 0o600); err != nil {
					t.Fatal(err)
				}
			}
			out, err := h.join(h.link("worker"), "--role", "worker", "--name", "box")
			if err != nil {
				t.Fatal(err)
			}
			if !strings.Contains(out, tc.want) {
				t.Errorf("join output:\n%s\nwant %q", out, tc.want)
			}
			calls, _ := os.ReadFile(filepath.Join(bin, "calls"))
			if restarted := strings.Contains(string(calls), "--user restart circus-worker.service"); restarted != tc.restarted {
				t.Errorf("systemctl calls: %q", calls)
			}
		})
	}
}
