//go:build unix

package fstools

import (
	"os"

	"golang.org/x/sys/unix"
)

func (fs fileOps) openImage(path string) (*os.File, error) {
	return fs.openFile(path, os.O_RDONLY|unix.O_NONBLOCK, 0)
}
