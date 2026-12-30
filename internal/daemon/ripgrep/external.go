//go:build !embed_rg

package ripgrep

import (
	"os"
	"os/exec"
	"path/filepath"
)

func executable(_ string) (string, error) {
	if self, err := os.Executable(); err == nil {
		if path, err := exec.LookPath(filepath.Join(filepath.Dir(self), "circus-rg")); err == nil {
			return path, nil
		}
	}
	path, err := exec.LookPath("rg")
	if err != nil {
		return "", ErrUnavailable
	}
	return filepath.Abs(path)
}
