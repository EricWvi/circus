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

type outsideRootError struct {
	path, target, root string
}

func (e *outsideRootError) Error() string {
	return fmt.Sprintf("%s resolves to %s, which is outside the working directory %s. Use the real path; access outside the working directory needs the user's approval.", e.path, e.target, e.root)
}

// realPath resolves an existing path or its nearest existing parent. A
// dangling link can be part of the missing suffix. Report it separately
// while still resolving its referent for the confinement check.
func realPath(path string) (resolved string, dangling bool, err error) {
	var suffix string
	for links := 0; ; {
		resolved, err := filepath.EvalSymlinks(path)
		if err == nil {
			return filepath.Join(resolved, suffix), links != 0, nil
		}
		if !os.IsNotExist(err) {
			return "", false, err
		}
		end := len(path)
		for end > 0 && os.IsPathSeparator(path[end-1]) {
			end--
		}
		parent, base := filepath.Split(path[:end])
		if base == "" || base == ".." {
			return "", false, err
		}
		if target, err := os.Readlink(path[:end]); err == nil {
			links++
			if links > 255 {
				return "", false, fmt.Errorf("too many symbolic links resolving %s", path)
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
	realRoot, err := resolvedRoot(root, allowedRoot)
	if err != nil {
		return fileTarget{}, err
	}
	name, _, err := confinedName(realRoot, path, argument, allowedRoot)
	if err != nil {
		return fileTarget{}, err
	}
	if writing {
		parent, _, err := realPath(filepath.Dir(path))
		if err != nil {
			return fileTarget{}, err
		}
		target := filepath.Join(parent, filepath.Base(path))
		var inside bool
		name, inside = insideRoot(realRoot, target)
		if !inside {
			return fileTarget{}, &outsideRootError{argument, target, allowedRoot}
		}
	}
	return fileTarget{root: root, name: name, files: rootedFiles(root)}, nil
}

func resolvedRoot(root *os.Root, allowedRoot string) (string, error) {
	realRoot, err := filepath.EvalSymlinks(allowedRoot)
	if err != nil {
		return "", err
	}
	pinned, err := root.Stat(".")
	if err != nil {
		return "", err
	}
	named, err := os.Lstat(realRoot)
	if err != nil {
		return "", err
	}
	if !os.SameFile(pinned, named) {
		return "", fmt.Errorf("Working directory changed while resolving %s.", allowedRoot)
	}
	return realRoot, nil
}

func confinedName(realRoot, path, argument, allowedRoot string) (string, bool, error) {
	real, dangling, err := realPath(path)
	if err != nil {
		return "", false, err
	}
	name, inside := insideRoot(realRoot, real)
	if !inside {
		return "", false, &outsideRootError{argument, real, allowedRoot}
	}
	return name, dangling, nil
}

func rootedFiles(root *os.Root) fileOps {
	return fileOps{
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
	}
}
