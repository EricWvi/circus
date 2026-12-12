package machineid

import (
	"bytes"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"os/user"
	"path/filepath"
	"strconv"
	"strings"
)

// HostBootID returns the hex SHA-256 of "circus-boot-id:" + the OS boot
// id (Linux /proc/sys/kernel/random/boot_id, macOS kern.bootsessionuuid),
// or "" when it cannot be read. It changes on every OS boot, so two
// machines that share a machine id (a cloned image) report different ones.
func HostBootID() string { return bootHash(rawBootID()) }

func bootHash(raw string) string {
	raw = strings.TrimSpace(raw)
	if raw == "" || hasControl(raw) {
		return ""
	}
	return hash("circus-boot-id:", raw)
}

// passwdEntry is this process's user in the passwd database.
type passwdEntry struct{ name, home string }

// lookupPasswd reads the passwd entry of the process's uid: os/user first,
// then getent, which also sees directory-service users that a build of
// os/user without cgo cannot. Never $HOME or $USER.
func lookupPasswd() (passwdEntry, error) {
	uid := strconv.Itoa(os.Getuid())
	if u, err := user.LookupId(uid); err == nil && u.HomeDir != "" {
		return passwdEntry{name: u.Username, home: u.HomeDir}, nil
	}
	out, err := exec.Command("getent", "passwd", uid).Output()
	if err != nil {
		return passwdEntry{}, fmt.Errorf("uid %s is not in the passwd database: %w", uid, err)
	}
	line, _, _ := bytes.Cut(out, []byte("\n"))
	fields := strings.Split(string(line), ":")
	if len(fields) < 7 || fields[2] != uid || fields[5] == "" {
		return passwdEntry{}, fmt.Errorf("uid %s: unexpected getent passwd output", uid)
	}
	return passwdEntry{name: fields[0], home: fields[5]}, nil
}

// PasswdHome returns the home directory of the process's OS user as the
// passwd database records it. Unlike $HOME, CIRCUS_HOME or XDG_*, the
// environment cannot change it, so per-user state such as the
// single-instance locks stays in one place.
func PasswdHome() (string, error) {
	e, err := lookupPasswd()
	if err != nil {
		return "", fmt.Errorf("find this OS user's home directory: %w", err)
	}
	if !filepath.IsAbs(e.home) {
		return "", errors.New("find this OS user's home directory: the passwd database records a relative path")
	}
	return e.home, nil
}

// OSUser returns the name of the process's OS user for display: the
// passwd name, else $USER or $LOGNAME; "" when none is known or it is
// longer than MaxOSUserBytes or holds control characters.
func OSUser() string {
	name := ""
	if e, err := lookupPasswd(); err == nil {
		name = e.name
	}
	for _, v := range []string{"USER", "LOGNAME"} {
		if name == "" {
			name = os.Getenv(v)
		}
	}
	if len(name) > MaxOSUserBytes || hasControl(name) {
		return ""
	}
	return name
}
