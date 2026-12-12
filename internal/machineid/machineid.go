// Package machineid derives the facts a machine reports about itself when
// it enrolls (EnrollRequest) and in each link's Hello: the machine id that
// links a machine's device and worker identities, the host boot id that
// tells two machines sharing a machine id apart, and the OS user. Both
// roles on one machine must report the same values, so worker/src/machine.ts
// derives them the same way; testdata/vectors.json holds the shared test
// vectors.
//
// A "machine" is one OS user on one OS installation, inside one container,
// for one CIRCUS_INSTANCE: the id is the hex SHA-256 of "circus-machine-id:"
// followed by these parts, joined by NUL bytes (which none of them holds):
//
//   - the OS machine id: CIRCUS_MACHINE_ID when set, else /etc/machine-id,
//     then /var/lib/dbus/machine-id on Linux and other Unix systems
//     (skipping an empty file or systemd's "uninitialized" placeholder),
//     IOPlatformUUID from ioreg on macOS, else "hostname:" + the hostname;
//   - "uid=" + the numeric user id;
//   - inside a container (/.dockerenv or /run/.containerenv exists),
//     "container=" + the container's hostname;
//   - when CIRCUS_INSTANCE is set, "instance=" + its value.
//
// The raw OS id never leaves the machine.
package machineid

import (
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"regexp"
	"runtime"
	"strconv"
	"strings"
)

// Environment variables that shape a machine's identity.
const (
	// InstanceEnv separates development instances on one machine and OS
	// user: each value is its own machine with its own single-instance
	// locks. Empty by default.
	InstanceEnv = "CIRCUS_INSTANCE"
	// OverrideEnv replaces the OS machine id, for cloned machines whose
	// machine id cannot be regenerated.
	OverrideEnv = "CIRCUS_MACHINE_ID"
)

// MaxInstanceBytes bounds CIRCUS_INSTANCE.
const MaxInstanceBytes = 32

// MaxOverrideBytes bounds CIRCUS_MACHINE_ID.
const MaxOverrideBytes = 256

// MaxOSUserBytes bounds the reported OS user name.
const MaxOSUserBytes = 256

var instancePattern = regexp.MustCompile(`^[A-Za-z0-9_-]*$`)

// Instance returns CIRCUS_INSTANCE, empty when unset. It fails unless the
// value is at most MaxInstanceBytes letters, digits, '-' or '_'.
func Instance() (string, error) { return CheckInstance(os.Getenv(InstanceEnv)) }

// CheckInstance validates a CIRCUS_INSTANCE value; see Instance.
func CheckInstance(v string) (string, error) {
	if len(v) > MaxInstanceBytes || !instancePattern.MatchString(v) {
		return "", fmt.Errorf("%s must be at most %d letters, digits, '-' or '_'", InstanceEnv, MaxInstanceBytes)
	}
	return v, nil
}

// Get returns this machine's id. It fails when CIRCUS_INSTANCE or
// CIRCUS_MACHINE_ID is invalid, or when the machine has neither an OS
// machine id nor a hostname.
func Get() (string, error) { return osSource().get() }

// source holds the OS accessors Get uses; tests replace them.
type source struct {
	goos     string
	readFile func(string) ([]byte, error)
	ioreg    func() ([]byte, error)
	hostname func() (string, error)
	getenv   func(string) string
	exists   func(string) bool
	uid      int
}

func osSource() source {
	return source{
		goos:     runtime.GOOS,
		readFile: os.ReadFile,
		ioreg: func() ([]byte, error) {
			return exec.Command("ioreg", "-rd1", "-c", "IOPlatformExpertDevice").Output()
		},
		hostname: os.Hostname,
		getenv:   os.Getenv,
		exists:   func(p string) bool { _, err := os.Lstat(p); return err == nil },
		uid:      os.Getuid(),
	}
}

var ioregUUID = regexp.MustCompile(`"IOPlatformUUID" = "([^"]+)"`)

// containerMarkers are the files Docker and Podman create in a container.
var containerMarkers = []string{"/.dockerenv", "/run/.containerenv"}

func (s source) get() (string, error) {
	instance, err := CheckInstance(s.getenv(InstanceEnv))
	if err != nil {
		return "", err
	}
	raw, err := s.osID()
	if err != nil {
		return "", err
	}
	parts := []string{raw, "uid=" + strconv.Itoa(s.uid)}
	for _, marker := range containerMarkers {
		if s.exists(marker) {
			host, _ := s.hostname()
			parts = append(parts, "container="+host)
			break
		}
	}
	if instance != "" {
		parts = append(parts, "instance="+instance)
	}
	return hash("circus-machine-id:", strings.Join(parts, "\x00")), nil
}

// osID is the machine's OS id part: CIRCUS_MACHINE_ID, the OS machine id,
// or the hostname.
func (s source) osID() (string, error) {
	if v := s.getenv(OverrideEnv); v != "" {
		if len(v) > MaxOverrideBytes || hasControl(v) {
			return "", fmt.Errorf("%s must be at most %d bytes without control characters", OverrideEnv, MaxOverrideBytes)
		}
		return v, nil
	}
	switch s.goos {
	case "darwin":
		b, err := s.ioreg()
		if m := ioregUUID.FindSubmatch(b); err == nil && m != nil && !hasControl(string(m[1])) {
			return string(m[1]), nil
		}
	default:
		for _, p := range []string{"/etc/machine-id", "/var/lib/dbus/machine-id"} {
			b, err := s.readFile(p)
			if err != nil {
				continue
			}
			// An empty file (some images) or systemd's first-boot
			// placeholder is not an id: try the next source.
			if v := strings.TrimSpace(string(b)); v != "" && v != "uninitialized" && !hasControl(v) {
				return v, nil
			}
		}
	}
	host, err := s.hostname()
	if err != nil || host == "" || hasControl(host) {
		return "", errors.New("machineid: no OS machine id and no hostname")
	}
	return "hostname:" + host, nil
}

// hasControl reports an ASCII control character, which includes the NUL
// that separates the parts.
func hasControl(v string) bool {
	return strings.ContainsFunc(v, func(r rune) bool { return r < 0x20 || r == 0x7f })
}

func hash(prefix, raw string) string {
	h := sha256.Sum256([]byte(prefix + raw))
	return hex.EncodeToString(h[:])
}
