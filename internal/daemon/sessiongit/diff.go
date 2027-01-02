package sessiongit

import (
	"bytes"
	"crypto/sha256"
	"errors"
	"fmt"
	"io"
	"os"
	"strconv"
	"strings"
	"unicode/utf8"

	pb "github.com/EricWvi/circus/gen/go/circus/v1"
	"github.com/EricWvi/circus/internal/daemon/gitexec"
	"github.com/EricWvi/circus/internal/daemon/sessionfile"
	"github.com/EricWvi/circus/internal/wire"
	"golang.org/x/sys/unix"
)

type content = pb.SessionGitContent

func (r *repository) diff(head string, c *change) (*pb.GetSessionGitDiffResponse, error) {
	if c.entry.Kind == pb.SessionGitChange_KIND_CONFLICT {
		// Stage two need not be HEAD at this path (e.g. rename conflicts).
		old, err := r.committed(head, c.entry.Path)
		if err != nil {
			return nil, err
		}
		c.old = old
	}
	old, err := r.blob(c.old)
	if err != nil {
		return nil, err
	}
	var current *content
	if c.worktree {
		current, c.new.oid, err = r.working(c, head)
	} else {
		current, err = r.blob(c.new)
	}
	if err != nil {
		return nil, err
	}
	token := sha256.New()
	fmt.Fprintf(token, "%d:%q/%s:%s:%d/%s:%s:%d", c.entry.Kind, c.source, c.old.mode, c.old.oid, old.State, c.new.mode, c.new.oid, current.State)
	d := &pb.GetSessionGitDiffResponse{Change: c.entry, Old: old, New: current}
	text := func(v *content) bool {
		return v.State == pb.SessionGitContent_STATE_TEXT || v.State == pb.SessionGitContent_STATE_ABSENT
	}
	if !c.entry.Submodule && text(old) && text(current) && old.Text != current.Text {
		d.Hunks, err = r.hunks(c, head, old.Text, current.Text)
		if err != nil {
			return nil, err
		}
		for _, h := range d.Hunks {
			fmt.Fprintf(token, "/%d,%d,%d,%d", h.OldStart, h.OldLines, h.NewStart, h.NewLines)
		}
	}
	d.Version = fmt.Sprintf("%x", token.Sum(nil))
	return d, nil
}

func (r *repository) committed(head, path string) (object, error) {
	if head == "" {
		return object{}, nil
	}
	line, err := r.read("ls-tree", "-z", head, "--", path)
	if err != nil || line == "" {
		return object{}, err
	}
	meta, name, ok := strings.Cut(line, "\t")
	f := strings.Split(meta, " ")
	if !ok || name != path+"\x00" || len(f) != 3 || !validOID(f[2]) {
		return object{}, errMalformed
	}
	if f[1] == "tree" {
		return object{}, nil
	}
	return object{f[0], f[2]}, nil
}

func absent() *content { return &content{State: pb.SessionGitContent_STATE_ABSENT} }

func classify(data []byte, ref bool) *content {
	value := &content{SizeBytes: int64(len(data))}
	switch {
	case !utf8.Valid(data) || bytes.IndexByte(data, 0) >= 0:
		value.State = pb.SessionGitContent_STATE_BINARY
	case ref:
		value.State = pb.SessionGitContent_STATE_REFERENCE
		value.Text = string(data)
	default:
		value.State = pb.SessionGitContent_STATE_TEXT
		value.Text = string(data)
	}
	return value
}

func (r *repository) blob(obj object) (*content, error) {
	switch obj.mode {
	case "", "000000":
		return absent(), nil
	case "160000":
		return classify([]byte(obj.oid), true), nil
	}
	raw, err := r.read("cat-file", "-s", obj.oid)
	if err != nil {
		return nil, err
	}
	n, err := strconv.ParseInt(raw, 10, 64)
	if err != nil || n < 0 {
		return nil, errMalformed
	}
	if n > wire.MaxSessionGitContent {
		return &content{State: pb.SessionGitContent_STATE_TOO_LARGE, SizeBytes: n}, nil
	}
	cmd := r.command("cat-file", "blob", obj.oid)
	var out gitexec.Output
	out.Limit = wire.MaxSessionGitContent
	cmd.Stdout = &out
	if err := gitexec.Run(cmd); err != nil {
		return nil, err
	}
	if out.Truncated || int64(out.Buffer.Len()) != n {
		return nil, errMalformed
	}
	return classify(out.Buffer.Bytes(), obj.mode == "120000"), nil
}

func (r *repository) working(c *change, head string) (*content, string, error) {
	if c.new.mode == "000000" || c.entry.Kind == pb.SessionGitChange_KIND_DELETED {
		return absent(), "", nil
	}
	// Pin each directory without following any symlinks, including a path
	// component replaced after status. Inspect the final entry itself.
	dir, err := unix.Open(r.root, sessionfile.DirFlags, 0)
	if err != nil {
		return nil, "", err
	}
	defer func() { unix.Close(dir) }()
	name := c.entry.Path
	for {
		part, rest, more := strings.Cut(name, "/")
		if !more {
			break
		}
		child, err := unix.Openat(dir, part, sessionfile.DirFlags|unix.O_NOFOLLOW, 0)
		if err != nil {
			return nil, "", err
		}
		unix.Close(dir)
		dir, name = child, rest
	}
	var st unix.Stat_t
	if err := unix.Fstatat(dir, name, &st, unix.AT_SYMLINK_NOFOLLOW); err != nil {
		if errors.Is(err, unix.ENOENT) {
			return absent(), "", nil
		}
		return nil, "", err
	}
	c.new.mode = strconv.FormatUint(uint64(st.Mode), 8)
	var data []byte
	switch st.Mode & unix.S_IFMT {
	case unix.S_IFLNK:
		buf := make([]byte, 4097)
		n, err := unix.Readlinkat(dir, name, buf)
		if err != nil {
			return nil, "", err
		}
		data = buf[:n]
	case unix.S_IFDIR:
		if !c.entry.Submodule {
			return nil, "", sessionfile.ErrNotRegular
		}
		if c.entry.Kind == pb.SessionGitChange_KIND_UNTRACKED {
			// There is no gitlink in the parent. Do not run Git in the nested tree.
			return classify(nil, true), "", nil
		}
		oid, err := r.gitlink(c, head)
		if err != nil {
			return nil, "", err
		}
		return classify([]byte(oid), true), oid, nil
	case unix.S_IFREG:
		if st.Size > wire.MaxSessionGitContent {
			return oversized(&st, st.Size, st.Mtim.Nano())
		}
		file, err := sessionfile.OpenAt(dir, name, &st)
		if err != nil {
			return nil, "", err
		}
		defer file.Close()
		return readRegular(file, &st)
	default:
		return nil, "", sessionfile.ErrNotRegular
	}
	return classify(data, true), fmt.Sprintf("%x", sha256.Sum256(data)), nil
}

type regularFile interface {
	io.ReaderAt
	Stat() (os.FileInfo, error)
}

func readRegular(file regularFile, before *unix.Stat_t) (*content, string, error) {
	for attempt := 0; ; attempt++ {
		info, err := file.Stat()
		if err != nil {
			return nil, "", err
		}
		if !sessionfile.Matches(info, before) {
			return nil, "", sessionfile.ErrChanged
		}
		n := info.Size()
		if n > wire.MaxSessionGitContent {
			return oversized(before, n, info.ModTime().UnixNano())
		}
		data := make([]byte, n)
		read, err := file.ReadAt(data, 0)
		if err != nil && !errors.Is(err, io.EOF) && !errors.Is(err, io.ErrUnexpectedEOF) {
			return nil, "", err
		}
		after, statErr := file.Stat()
		if statErr != nil {
			return nil, "", statErr
		}
		if err == nil && int64(read) == n && after.Size() == n && after.ModTime().Equal(info.ModTime()) && after.Mode() == info.Mode() {
			return classify(data, false), fmt.Sprintf("%o:%x", after.Mode(), sha256.Sum256(data)), nil
		}
		if attempt != 0 {
			return nil, "", sessionfile.ErrChanged
		}
	}
}

// Oversized files have no bytes or hunks to hash. Include the inode
// change time as well as mtime in case an editor preserves timestamps.
func oversized(st *unix.Stat_t, size, modified int64) (*content, string, error) {
	identity := fmt.Sprintf("%d:%d:%d:%d:%d", st.Dev, st.Ino, size, modified, st.Ctim.Nano())
	return &content{State: pb.SessionGitContent_STATE_TOO_LARGE, SizeBytes: size}, identity, nil
}
