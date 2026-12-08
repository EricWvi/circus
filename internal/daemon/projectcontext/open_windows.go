package projectcontext

import (
	"errors"
	"os"
	"path/filepath"
)

func openContextFile(path, dir string) (*os.File, error) {
	if dir == "" {
		dir = filepath.VolumeName(path) + string(os.PathSeparator)
	}
	rel, err := filepath.Rel(dir, path)
	if err != nil {
		return nil, err
	}
	root, err := os.OpenRoot(dir)
	if err != nil {
		return nil, err
	}
	defer root.Close()
	return root.Open(rel)
}

// Snapshot paths are unavailable on Windows.
func openMemoryDirectory(path string) (*os.File, error) {
	return nil, &os.PathError{Op: "open memory directory", Path: path, Err: errors.ErrUnsupported}
}
func openMemoryFile(*os.File) (*os.File, error) { return nil, errors.ErrUnsupported }
