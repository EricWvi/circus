//go:build embed_rg

package ripgrep

import (
	"bytes"
	"crypto/sha256"
	_ "embed"
	"errors"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
)

//go:embed VERSION
var version string

var digest = sync.OnceValue(func() [sha256.Size]byte { return sha256.Sum256(binary) })

// A daemon runs from one state directory. Serialize first use and repairs,
// and remember the identity of the file we verified or installed.
var installation struct {
	sync.Mutex
	verified os.FileInfo
}

func sameBinary(a, b os.FileInfo) bool {
	return a != nil && b != nil && os.SameFile(a, b) && a.Size() == b.Size() && a.ModTime().Equal(b.ModTime())
}

func installed(path string) bool {
	st, err := os.Lstat(path)
	if err != nil || st.Mode() != 0755 || st.Size() != int64(len(binary)) {
		return false
	}
	if sameBinary(st, installation.verified) {
		return true
	}
	f, err := os.Open(path)
	if err != nil {
		return false
	}
	defer f.Close()
	h := sha256.New()
	n, err := io.Copy(h, io.LimitReader(f, st.Size()+1))
	want := digest()
	if err != nil || n != st.Size() || !bytes.Equal(h.Sum(nil), want[:]) {
		return false
	}
	after, err := f.Stat()
	if err != nil || !sameBinary(st, after) {
		return false
	}
	installation.verified = after
	return true
}

func executable(state string) (string, error) {
	if state == "" {
		return "", ErrUnavailable
	}
	installation.Lock()
	defer installation.Unlock()
	root := filepath.Join(state, "ripgrep")
	current := strings.TrimSpace(version)
	dir := filepath.Join(root, current)
	path := filepath.Join(dir, "rg")
	if installed(path) {
		return path, nil
	}
	if err := os.MkdirAll(dir, 0700); err != nil {
		return "", err
	}
	f, err := os.CreateTemp(dir, ".rg-")
	if err != nil {
		return "", err
	}
	defer os.Remove(f.Name())
	if _, err = f.Write(binary); err == nil {
		err = f.Chmod(0755)
	}
	st, statErr := f.Stat()
	if err = errors.Join(err, statErr, f.Close()); err != nil {
		return "", err
	}
	if err = os.Rename(f.Name(), path); err != nil {
		return "", err
	}
	installation.verified = st
	removeOldVersions(root, current)
	return path, nil
}

var releaseVersion = regexp.MustCompile(`^[0-9]+\.[0-9]+\.[0-9]+$`)

// Cleanup is best effort. Leave unrelated directories and symlinks alone.
func removeOldVersions(root, current string) {
	entries, _ := os.ReadDir(root)
	for _, entry := range entries {
		if entry.IsDir() && entry.Name() != current && releaseVersion.MatchString(entry.Name()) {
			_ = os.RemoveAll(filepath.Join(root, entry.Name()))
		}
	}
}
