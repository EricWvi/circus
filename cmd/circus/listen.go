package main

import (
	"errors"
	"fmt"
	"io"
	"os"

	"github.com/EricWvi/circus/internal/auth"
	"github.com/EricWvi/circus/internal/credfile"
)

var errListenIdentity = errors.New("this identity is in listen mode; the control plane dials it")

func joinListen(role, daemon, worker string, force bool, out, errOut io.Writer) error {
	var roles []credfile.Role
	switch role {
	case "", "daemon":
		roles = []credfile.Role{credfile.RoleDaemon}
	case "worker":
		roles = []credfile.Role{credfile.RoleWorker}
	case "both":
		roles = []credfile.Role{credfile.RoleDaemon, credfile.RoleWorker}
	default:
		return fmt.Errorf("unknown role %q: use daemon, worker or both", role)
	}
	token, err := auth.NewToken()
	if err != nil {
		return err
	}
	paths := make(map[credfile.Role]string, len(roles))
	files := make(map[credfile.Role]credfile.File, len(roles))
	for _, role := range roles {
		path, err := credfile.Path(role)
		if err != nil {
			return err
		}
		if _, err := os.Stat(path); err == nil && !force {
			return fmt.Errorf("%s already exists: use --force to replace the %s credential", path, role)
		}
		address := daemon
		if role == credfile.RoleWorker {
			address = worker
		}
		address, err = credfile.ListenAddress(address)
		if err != nil {
			return fmt.Errorf("%s: %w", role, err)
		}
		paths[role] = path
		files[role] = credfile.File{Role: role, Listen: address, PairingToken: token}
	}
	for _, role := range roles {
		if err := credfile.Save(paths[role], files[role]); err != nil {
			if len(roles) == 2 && role == credfile.RoleWorker {
				printPairingToken(out, token)
			}
			return err
		}
		fmt.Fprintf(out, "Saved pending %s credential to %s (listen %s).\n", role, paths[role], files[role].Listen)
		if role == credfile.RoleDaemon {
			restartJoinedDaemon(paths[role], out, errOut)
		} else {
			restartJoinedWorker(paths[role], out, errOut)
		}
	}
	printPairingToken(out, token)
	return nil
}

func printPairingToken(out io.Writer, token string) {
	fmt.Fprintf(out, "\nPairing token: %s\nEnter this token and this machine's address in the Web UI.\n", token)
}

func printPendingPairingToken(out io.Writer, path string) {
	if f, err := credfile.Load(path); err == nil && f.PrincipalID == "" && f.PairingToken != "" {
		printPairingToken(out, f.PairingToken)
	}
}

func installListen(path string, role credfile.Role, address string) (string, error) {
	if path == "" {
		var err error
		path, err = credfile.Path(role)
		if err != nil {
			return "", err
		}
	}
	if address == "" {
		return path, nil
	}
	address, err := credfile.ListenAddress(address)
	if err != nil {
		return "", err
	}
	return path, credfile.Update(path, func(f *credfile.File) error {
		if f.Role != role || f.Listen == "" {
			return errors.New("--listen requires a listen-mode credential for this role")
		}
		f.Listen = address
		return nil
	})
}
