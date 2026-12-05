//go:build !unix

package fstools

import "os"

func (fs fileOps) openImage(path string) (*os.File, error) {
	return fs.openFile(path, os.O_RDONLY, 0)
}
