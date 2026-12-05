package projectcontext

import (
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
