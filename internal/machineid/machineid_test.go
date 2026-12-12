package machineid

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io/fs"
	"os"
	"strconv"
	"strings"
	"testing"
)

func want(raw string) string {
	h := sha256.Sum256([]byte("circus-machine-id:" + raw))
	return hex.EncodeToString(h[:])
}

func files(m map[string]string) func(string) ([]byte, error) {
	return func(p string) ([]byte, error) {
		if v, ok := m[p]; ok {
			return []byte(v), nil
		}
		return nil, fs.ErrNotExist
	}
}

func env(m map[string]string) func(string) string { return func(k string) string { return m[k] } }

var noIoreg = func() ([]byte, error) { return nil, errors.New("no ioreg") }

func linux(f map[string]string) source {
	return source{goos: "linux", readFile: files(f), ioreg: noIoreg, hostname: func() (string, error) { return "box", nil },
		getenv: env(nil), exists: func(string) bool { return false }, uid: 1000}
}

func TestSources(t *testing.T) {
	darwin := linux(map[string]string{"/etc/machine-id": "ignored"})
	darwin.goos = "darwin"
	darwin.ioreg = func() ([]byte, error) {
		return []byte(`  "IOPlatformSerialNumber" = "X"` + "\n" + `  "IOPlatformUUID" = "1234-ABCD"` + "\n"), nil
	}
	noIoregDarwin := linux(nil)
	noIoregDarwin.goos = "darwin"
	freebsd := linux(map[string]string{"/etc/machine-id": "\n"})
	freebsd.goos = "freebsd"
	cases := []struct {
		name string
		src  source
		want string
	}{
		{"linux machine-id, trimmed", linux(map[string]string{"/etc/machine-id": "abc\n", "/var/lib/dbus/machine-id": "dbus"}), want("abc\x00uid=1000")},
		{"dbus fallback", linux(map[string]string{"/var/lib/dbus/machine-id": " dbus \n"}), want("dbus\x00uid=1000")},
		{"hostname fallback", linux(nil), want("hostname:box\x00uid=1000")},
		{"empty machine-id falls back", freebsd, want("hostname:box\x00uid=1000")},
		{"empty machine-id, dbus has one", linux(map[string]string{"/etc/machine-id": "", "/var/lib/dbus/machine-id": "dbus\n"}), want("dbus\x00uid=1000")},
		{"uninitialized, dbus has one", linux(map[string]string{"/etc/machine-id": "uninitialized\n", "/var/lib/dbus/machine-id": "dbus"}), want("dbus\x00uid=1000")},
		{"uninitialized everywhere", linux(map[string]string{"/etc/machine-id": "uninitialized", "/var/lib/dbus/machine-id": " "}), want("hostname:box\x00uid=1000")},
		{"a NUL in the file is no id", linux(map[string]string{"/etc/machine-id": "a\x00b", "/var/lib/dbus/machine-id": "dbus"}), want("dbus\x00uid=1000")},
		{"macOS ioreg", darwin, want("1234-ABCD\x00uid=1000")},
		{"macOS without ioreg", noIoregDarwin, want("hostname:box\x00uid=1000")},
	}
	for _, c := range cases {
		got, err := c.src.get()
		if err != nil || got != c.want {
			t.Errorf("%s: %q, %v; want %q", c.name, got, err, c.want)
		}
	}
	none := linux(nil)
	none.hostname = func() (string, error) { return "", errors.New("no host") }
	if got, err := none.get(); err == nil {
		t.Fatalf("no id and no hostname: %q", got)
	}
}

func TestInvalidSettings(t *testing.T) {
	for _, e := range []map[string]string{
		{InstanceEnv: "a b"}, {InstanceEnv: "dev.2"}, {InstanceEnv: strings.Repeat("a", 33)},
		{OverrideEnv: "a\nb"}, {OverrideEnv: strings.Repeat("m", 257)},
	} {
		s := linux(map[string]string{"/etc/machine-id": "abc"})
		s.getenv = env(e)
		if got, err := s.get(); err == nil {
			t.Errorf("%q: %q", e, got)
		}
	}
	for _, v := range []string{"", "dev", "Dev_2-x", strings.Repeat("a", 32)} {
		if got, err := CheckInstance(v); err != nil || got != v {
			t.Errorf("CheckInstance(%q) = %q, %v", v, got, err)
		}
	}
}

// vectors is testdata/vectors.json, which worker/src/machine.test.ts
// checks too.
type vectors struct {
	MachineIDs []struct {
		Name      string            `json:"name"`
		Files     map[string]string `json:"files"`
		Override  string            `json:"override"`
		UID       int               `json:"uid"`
		Container bool              `json:"container"`
		Hostname  string            `json:"hostname"`
		Instance  string            `json:"instance"`
		Raw       string            `json:"raw"`
		Want      string            `json:"want"`
	} `json:"machine_ids"`
	HostBootIDs []struct {
		Raw  string `json:"raw"`
		Want string `json:"want"`
	} `json:"host_boot_ids"`
}

func TestSharedVectors(t *testing.T) {
	data, err := os.ReadFile("testdata/vectors.json")
	if err != nil {
		t.Fatal(err)
	}
	var v vectors
	if err := json.Unmarshal(data, &v); err != nil {
		t.Fatal(err)
	}
	if len(v.MachineIDs) == 0 || len(v.HostBootIDs) == 0 {
		t.Fatal("no vectors")
	}
	for _, c := range v.MachineIDs {
		s := source{goos: "linux", readFile: files(c.Files), ioreg: noIoreg, uid: c.UID,
			hostname: func() (string, error) { return c.Hostname, nil },
			getenv:   env(map[string]string{OverrideEnv: c.Override, InstanceEnv: c.Instance}),
			exists:   func(p string) bool { return c.Container && p == "/.dockerenv" }}
		got, err := s.get()
		if err != nil || got != c.Want || want(c.Raw) != c.Want {
			t.Errorf("%s: %q, %v; want %q (raw %q)", c.Name, got, err, c.Want, c.Raw)
		}
	}
	for _, c := range v.HostBootIDs {
		if got := bootHash(c.Raw); got != c.Want {
			t.Errorf("boot id %q: %q, want %q", c.Raw, got, c.Want)
		}
	}
}

func TestContainerMarkers(t *testing.T) {
	for _, marker := range []string{"/.dockerenv", "/run/.containerenv"} {
		s := linux(map[string]string{"/etc/machine-id": "abc"})
		s.exists = func(p string) bool { return p == marker }
		s.hostname = func() (string, error) { return "ctr", nil }
		if got, err := s.get(); err != nil || got != want("abc\x00uid=1000\x00container=ctr") {
			t.Errorf("%s: %q, %v", marker, got, err)
		}
	}
}

func TestGetOnThisMachine(t *testing.T) {
	t.Setenv(InstanceEnv, "")
	t.Setenv(OverrideEnv, "")
	a, err := Get()
	if err != nil {
		t.Fatal(err)
	}
	b, _ := Get()
	if a != b || len(a) != 64 {
		t.Fatalf("Get = %q then %q", a, b)
	}
	inContainer := false
	for _, m := range containerMarkers {
		if _, err := os.Lstat(m); err == nil {
			inContainer = true
		}
	}
	if raw, err := os.ReadFile("/etc/machine-id"); err == nil && !inContainer {
		if id := strings.TrimSpace(string(raw)); id != "" && id != "uninitialized" && a != want(id+"\x00uid="+strconv.Itoa(os.Getuid())) {
			t.Fatal("Get does not derive from /etc/machine-id and the uid")
		}
	}
	t.Setenv(InstanceEnv, "second")
	if c, err := Get(); err != nil || c == a {
		t.Fatalf("an instance is its own machine: %q, %v", c, err)
	}
	t.Setenv(InstanceEnv, "")
	t.Setenv(OverrideEnv, "pinned")
	if d, err := Get(); err != nil || d == a {
		t.Fatalf("CIRCUS_MACHINE_ID replaces the OS id: %q, %v", d, err)
	}
}

func TestHostFacts(t *testing.T) {
	if id := HostBootID(); id != "" && len(id) != 64 {
		t.Fatalf("HostBootID = %q", id)
	}
	if _, err := os.Stat("/proc/sys/kernel/random/boot_id"); err == nil && HostBootID() == "" {
		t.Fatal("no host boot id on Linux")
	}
	home, err := PasswdHome()
	if err != nil || home == "" {
		t.Fatalf("PasswdHome = %q, %v", home, err)
	}
	t.Setenv("HOME", t.TempDir())
	if again, err := PasswdHome(); err != nil || again != home {
		t.Fatalf("PasswdHome follows $HOME: %q, %v", again, err)
	}
	if OSUser() == "" {
		t.Fatal("no OS user")
	}
}
