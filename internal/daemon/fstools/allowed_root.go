package fstools

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
)

type fileOps struct {
	stat, lstat func(string) (os.FileInfo, error)
	readlink    func(string) (string, error)
	openFile    func(string, int, os.FileMode) (*os.File, error)
	mkdir       func(string, os.FileMode) error
	chmodDir    func(string, os.FileMode) error
	remove      func(string) error
	rename      func(string, string) error
}

var localFiles = fileOps{
	stat: os.Stat, lstat: os.Lstat, readlink: os.Readlink, openFile: os.OpenFile,
	mkdir: os.Mkdir, chmodDir: os.Chmod, remove: os.Remove, rename: os.Rename,
}

type fileTarget struct {
	files fileOps
	name  string
	root  *os.Root
}

func (p fileTarget) close() {
	if p.root != nil {
		_ = p.root.Close()
	}
}

func outsideRoot(path, target, root string) error {
	return fmt.Errorf("%s resolves to %s, which is outside the working directory %s. Use the real path; access outside the working directory needs the user's approval.", path, target, root)
}

// realPath resolves an existing path or its nearest existing parent. A
// dangling link can be part of the missing suffix, so resolve its target too.
func realPath(path string) (string, error) {
	var suffix string
	for links := 0; ; {
		resolved, err := filepath.EvalSymlinks(path)
		if err == nil {
			return filepath.Join(resolved, suffix), nil
		}
		if !os.IsNotExist(err) {
			return "", err
		}
		end := len(path)
		for end > 0 && os.IsPathSeparator(path[end-1]) {
			end--
		}
		parent, base := filepath.Split(path[:end])
		if base == "" || base == ".." {
			return "", err
		}
		if target, err := os.Readlink(path[:end]); err == nil {
			links++
			if links > 255 {
				return "", fmt.Errorf("too many symbolic links resolving %s", path)
			}
			if !filepath.IsAbs(target) {
				// Keep dot segments until EvalSymlinks has followed the links
				// that precede them.
				target = parent + target
			}
			path = target
			continue
		}
		suffix = filepath.Join(base, suffix)
		path = parent
	}
}

func insideRoot(root, path string) (string, bool) {
	relative, err := filepath.Rel(root, path)
	return relative, err == nil && filepath.IsLocal(relative)
}

// targetFile opens a root handle and uses real paths for the containment
// check and diagnostics. All subsequent I/O uses that handle with relative
// paths, so a symlink installed after the check cannot redirect any operation
// outside the root. Writes keep the final component for the existing Lstat
// check that refuses writing to a symlink.
func targetFile(path, argument, allowedRoot string, writing bool) (fileTarget, error) {
	if allowedRoot == "" {
		return fileTarget{files: localFiles, name: path}, nil
	}
	if !filepath.IsAbs(allowedRoot) {
		return fileTarget{}, fmt.Errorf("Working directory must be an absolute path: %s", allowedRoot)
	}
	root, err := os.OpenRoot(allowedRoot)
	if err != nil {
		return fileTarget{}, err
	}
	target, err := rootedTarget(root, path, argument, allowedRoot, writing)
	if err != nil {
		_ = root.Close()
	}
	return target, err
}

func rootedTarget(root *os.Root, path, argument, allowedRoot string, writing bool) (fileTarget, error) {
	realRoot, err := filepath.EvalSymlinks(allowedRoot)
	if err != nil {
		return fileTarget{}, err
	}
	pinned, err := root.Stat(".")
	if err != nil {
		return fileTarget{}, err
	}
	named, err := os.Lstat(realRoot)
	if err != nil {
		return fileTarget{}, err
	}
	if !os.SameFile(pinned, named) {
		return fileTarget{}, fmt.Errorf("Working directory changed while resolving %s.", allowedRoot)
	}
	real, err := realPath(path)
	if err != nil {
		return fileTarget{}, err
	}
	name, inside := insideRoot(realRoot, real)
	if !inside {
		return fileTarget{}, outsideRoot(argument, real, allowedRoot)
	}
	if writing {
		parent, err := realPath(filepath.Dir(path))
		if err != nil {
			return fileTarget{}, err
		}
		rel, inside := insideRoot(realRoot, filepath.Join(parent, filepath.Base(path)))
		if !inside {
			return fileTarget{}, outsideRoot(argument, filepath.Join(parent, filepath.Base(path)), allowedRoot)
		}
		name = rel
	}
	return fileTarget{root: root, name: name, files: fileOps{
		stat: root.Stat, lstat: root.Lstat, readlink: root.Readlink, openFile: root.OpenFile,
		mkdir: root.Mkdir, remove: root.Remove, rename: root.Rename,
		// Apply the mode through the opened directory. On Unix Root.Chmod
		// itself has a race if the directory entry becomes a symlink.
		chmodDir: func(name string, mode os.FileMode) error {
			f, err := root.Open(name)
			if err != nil {
				return err
			}
			return errors.Join(f.Chmod(mode), f.Close())
		},
	}}, nil
}
