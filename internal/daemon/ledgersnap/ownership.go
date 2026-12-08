package ledgersnap

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"slices"
	"strings"
	"time"
	"unicode/utf8"

	pb "github.com/EricWvi/circus/gen/go/circus/v1"
	"github.com/EricWvi/circus/internal/circushome"
	"github.com/EricWvi/circus/internal/daemon/workspace"
	"github.com/EricWvi/circus/internal/daemon/workspace/library"
	"github.com/EricWvi/circus/internal/identifier"
	"github.com/EricWvi/circus/internal/ledger/snapshot"
	"golang.org/x/sys/unix"
)

var sessionNamePattern = regexp.MustCompile(`^[a-z0-9]+(-[a-z0-9]+)*$`)

type locator struct {
	SessionID   string
	WorkRoot    string
	SessionName string
	Kind        string
}

func parseLocator(input *pb.SnapshotLocator) (locator, *failure) {
	l := locator{SessionID: input.GetSessionId(), WorkRoot: input.GetWorkRoot(), SessionName: input.GetSessionName()}
	switch input.GetKind() {
	case pb.RepositoryKind_REPOSITORY_KIND_LEDGER:
		l.Kind = "ledger"
	case pb.RepositoryKind_REPOSITORY_KIND_MEMORY:
		l.Kind = "memory"
	}
	if !l.valid() {
		return locator{}, fail(errInvalidRequest, "invalid snapshot locator")
	}
	return l, nil
}

func (l locator) valid() bool {
	return (l.Kind == "ledger" || l.Kind == "memory") && identifier.Valid(l.SessionID, false) &&
		len(l.SessionName) <= 48 && sessionNamePattern.MatchString(l.SessionName) &&
		len(l.WorkRoot) <= snapshot.MaxPathBytes && utf8.ValidString(l.WorkRoot) && !strings.ContainsRune(l.WorkRoot, 0) &&
		filepath.IsAbs(l.WorkRoot) && filepath.Clean(l.WorkRoot) == l.WorkRoot
}

func (l locator) key() string        { return snapshot.Hash(l.SessionID + "/" + l.Kind) }
func (l locator) path() string       { return filepath.Join(l.WorkRoot, ".circus", l.SessionName, l.Kind) }
func (l locator) memory() bool       { return l.Kind == "memory" }
func (l locator) recordName() string { return l.key() + ".owner" }

// Ownership covers the live target and the two halves of an interrupted
// install. Tree is the identity of the staged new snapshot, which can also
// be at the target when Pending is set. Target can be in the old slot.
type ownership struct {
	Locator    locator
	RealRoot   string
	StageName  string
	StageSince time.Time
	Stage      persistentIdentity
	TreeName   string
	Tree       persistentIdentity
	Target     persistentIdentity
	Pending    bool
	Recovery   bool
}

type call struct {
	s *Service
	locator
	id, path                                      string
	state                                         *directory
	work, circus, session, staging, stage, target *directory
	owner                                         ownership
	targetID                                      persistentIdentity
}

func (c *call) closeLayout() {
	for _, d := range []*directory{c.target, c.stage, c.staging, c.session, c.circus} {
		d.close()
	}
	closeChain(c.work)
}

func (s *Service) statePath() (string, *failure) {
	root := s.opts.Root
	if root == "" {
		var err error
		root, err = circushome.State(s.opts.Home, "snapshots")
		if err != nil {
			return "", fail(errStateDirUnknown, "%v", err)
		}
	}
	if !filepath.IsAbs(root) || !utf8.ValidString(root) || strings.ContainsRune(root, 0) {
		return "", fail(errStateDirUnknown, "the state directory is not an absolute path of valid UTF-8")
	}
	path, err := resolveStateAncestors(filepath.Clean(root))
	if err != nil {
		return "", fsFailure("resolve snapshot state", err)
	}
	return path, nil
}

// Resolve the existing ancestors of the state directory, leaving any
// missing suffix and the state directory itself for the no-follow walk.
func resolveStateAncestors(path string) (string, error) {
	parent := filepath.Dir(path)
	if parent == path {
		return path, nil
	}
	real, err := filepath.EvalSymlinks(parent)
	if errors.Is(err, os.ErrNotExist) {
		real, err = resolveStateAncestors(parent)
	}
	if err != nil {
		return "", err
	}
	return filepath.Join(real, filepath.Base(path)), nil
}

func (s *Service) begin(l locator, createState bool) (*call, func(), *failure) {
	if runtime.GOOS == "windows" {
		return nil, nil, fail(errUnsupportedOS, "")
	}
	select {
	case s.slots <- struct{}{}:
	default:
		return nil, nil, fail(errBusy, "%d snapshot calls are already running on this device", MaxCalls)
	}
	var lock *workspace.DirLock
	c := &call{s: s, locator: l, id: l.key(), path: l.path(), owner: ownership{Locator: l}}
	done := func() {
		c.closeLayout()
		if lock != nil {
			lock.Release()
		}
		closeChain(c.state)
		<-s.slots
	}
	path, f := s.statePath()
	if f != nil {
		done()
		return nil, nil, f
	}
	state, err := openAbsolute(path, nil)
	if errors.Is(err, unix.ENOENT) && createState {
		if f := c.openWorkRoot(); f != nil {
			done()
			return nil, nil, f
		}
		state, err = openAbsolute(path, func(dir string) bool {
			// State may itself be configured inside the work root.
			// Never recreate the work root or its missing ancestors.
			real := c.owner.RealRoot
			return dir != real && !strings.HasPrefix(real, dir+"/")
		})
	}
	if err != nil && !errors.Is(err, unix.ENOENT) {
		done()
		return nil, nil, fsFailure("open snapshot state", err)
	}
	c.state = state
	if state != nil {
		lock, err = workspace.LockBeside(state.File, c.id)
		if err != nil {
			done()
			if errors.Is(err, workspace.ErrLockBusy) {
				return nil, nil, fail(errBusy, "another call on this snapshot is running")
			}
			return nil, nil, fsFailure("lock the snapshot", err)
		}
		if f := c.loadOwner(); f != nil {
			done()
			return nil, nil, f
		}
	}
	return c, done, nil
}

func readOwner(state *directory, name string) (ownership, error) {
	var o ownership
	data, err := readSmall(state.File, name, 16<<10)
	if err == nil {
		err = json.Unmarshal(data, &o)
	}
	if err == nil && (!o.Locator.valid() || o.Locator.recordName() != name ||
		!filepath.IsAbs(o.RealRoot) || filepath.Clean(o.RealRoot) != o.RealRoot ||
		!validStageName(o.StageName) || !validStageName(o.TreeName)) {
		err = errors.New("invalid snapshot ownership record")
	}
	return o, err
}

func (c *call) loadOwner() *failure {
	o, err := readOwner(c.state, c.recordName())
	switch {
	case errors.Is(err, unix.ENOENT):
	case err != nil:
		return fsFailure("read snapshot ownership", err)
	case o.Locator != c.locator:
		return fail(errInvalidRequest, "the locator does not match the stored snapshot locator")
	default:
		c.owner = o
	}
	return nil
}

func (c *call) saveOwner(o ownership) error {
	if err := c.state.revalidate(); err != nil {
		return err
	}
	if c.memory() {
		if err := c.ensureMemoryBinding(); err != nil {
			return err
		}
	}
	data, err := json.Marshal(o)
	if err != nil {
		return err
	}
	if err := writeRecord(c.state.File, c.recordName(), data); err != nil {
		return err
	}
	c.owner = o
	return nil
}

func (c *call) resolveRoot() *failure {
	resolved, err := filepath.EvalSymlinks(c.WorkRoot)
	if errors.Is(err, unix.ENOENT) {
		return fail(errWorkRootMissing, "the work root %q does not exist", c.WorkRoot)
	}
	if err != nil {
		return fsFailure("resolve the work root", err)
	}
	if c.owner.RealRoot != "" && c.owner.RealRoot != resolved {
		return fail(errNotOwned, "the work root %q no longer resolves to %q", c.WorkRoot, c.owner.RealRoot)
	}
	c.owner.RealRoot = resolved
	return nil
}

func (c *call) openWorkRoot() *failure {
	if c.work != nil {
		return c.verifyWorkRoot()
	}
	if f := c.resolveRoot(); f != nil {
		return f
	}
	var err error
	c.work, err = openAbsolute(c.owner.RealRoot, nil)
	if errors.Is(err, unix.ENOENT) {
		return fail(errWorkRootMissing, "the work root %q does not exist", c.WorkRoot)
	}
	if err != nil {
		return fsFailure("open the work root", err)
	}
	return nil
}

func (c *call) openLayout() *failure {
	if f := c.openWorkRoot(); f != nil {
		return f
	}
	var err error
	if c.circus, err = optionalDirectory(c.work, ".circus", false); err != nil {
		return fsFailure("open .circus", err)
	}
	if c.session, err = optionalDirectory(c.circus, c.SessionName, false); err != nil {
		return fsFailure("open the session directory", err)
	}
	if c.target, err = optionalDirectory(c.session, c.Kind, false); err != nil {
		return fsFailure("open the snapshot", err)
	}
	if c.target != nil {
		c.targetID, err = c.target.persistentID()
		if err != nil {
			return fsFailure("identify the snapshot filesystem", err)
		}
		if !c.ownsTarget(c.targetID) {
			return fail(errNotOwned, "the snapshot at %q has no matching ownership record", c.path)
		}
	}
	return nil
}

func (c *call) ownsTarget(id persistentIdentity) bool {
	return c.owner.Target != (persistentIdentity{}) && id == c.owner.Target ||
		c.owner.Pending && id == c.owner.Tree
}

func (c *call) verifyWorkRoot() *failure {
	if f := c.resolveRoot(); f != nil {
		return f
	}
	if c.work.Name() != c.owner.RealRoot {
		return fail(errNotOwned, "the work root %q changed during the call", c.WorkRoot)
	}
	err := c.work.revalidate()
	if errors.Is(err, unix.ENOENT) {
		return fail(errWorkRootMissing, "the work root %q disappeared", c.WorkRoot)
	}
	if err != nil {
		return fsFailure("revalidate the work root", err)
	}
	return nil
}

func (c *call) ensureIgnore() *failure {
	if err := c.circus.revalidate(); err != nil {
		return fsFailure("revalidate .circus", err)
	}
	if err := library.EnsureWorkspaceIgnoreAt(c.circus.File); err != nil {
		if errors.Is(err, unix.EINVAL) {
			return fail(errPathConflict, "the workspace .gitignore is not a regular file or changed")
		}
		return fsFailure("ensure .circus/.gitignore", err)
	}
	return nil
}

func randomStageName() string {
	var b [16]byte
	_, _ = rand.Read(b[:])
	return hex.EncodeToString(b[:])
}

func validStageName(name string) bool {
	if name == "" {
		return true
	}
	if len(name) != 32 {
		return false
	}
	_, err := hex.DecodeString(name)
	return err == nil
}

// openStage checks only the named stage recorded for this key. Incomplete
// intents authorize an empty directory, since no files are staged before
// its identity is committed.
func (c *call) openStage() *failure {
	if c.stage != nil || c.owner.StageName == "" || c.circus == nil {
		return nil
	}
	var err error
	if c.staging == nil {
		c.staging, err = optionalDirectory(c.circus, stagingDir, false)
		if err != nil {
			return fsFailure("open the staging area", err)
		}
	}
	stage, f := openOwnedDirectory(c.staging, c.owner.StageName, c.owner.Stage)
	if f != nil {
		return f
	}
	c.stage = stage
	return nil
}

func openOwnedDirectory(parent *directory, name string, id persistentIdentity) (*directory, *failure) {
	if name == "" {
		return nil, nil
	}
	dir, err := optionalDirectory(parent, name, false)
	if err != nil {
		return nil, fsFailure("open snapshot staging", err)
	}
	if dir == nil {
		return nil, nil
	}
	var owned bool
	if id == (persistentIdentity{}) {
		// Use a separate descriptor so reading the directory does not
		// alter the position of the pinned handle.
		fd, openErr := unix.Openat(dir.fd(), ".", dirFlags, 0)
		if openErr == nil {
			list := os.NewFile(uintptr(fd), dir.Name())
			names, readErr := list.Readdirnames(1)
			_ = list.Close()
			owned = len(names) == 0 && errors.Is(readErr, io.EOF)
			if !owned && !errors.Is(readErr, io.EOF) {
				err = readErr
			}
		} else {
			err = openErr
		}
	} else {
		var have persistentIdentity
		have, err = dir.persistentID()
		owned = have == id
	}
	if err != nil {
		dir.close()
		return nil, fsFailure("check snapshot staging ownership", err)
	}
	if !owned {
		dir.close()
		return nil, fail(errNotOwned, "the staging directory at %q has no matching ownership record", dir.Name())
	}
	return dir, nil
}

func (c *call) createStage() *failure {
	var err error
	if f := c.verifyWorkRoot(); f != nil {
		return f
	}
	if c.circus == nil {
		c.circus, err = optionalDirectory(c.work, ".circus", true)
		if err != nil {
			return fsFailure("create .circus", err)
		}
	}
	if f := c.ensureIgnore(); f != nil {
		return f
	}
	if c.session == nil {
		c.session, err = optionalDirectory(c.circus, c.SessionName, true)
		if err != nil {
			return fsFailure("create the session directory", err)
		}
	}
	if f := c.openStage(); f != nil {
		return f
	}
	if c.staging == nil {
		c.staging, err = optionalDirectory(c.circus, stagingDir, true)
		if err != nil {
			return fsFailure("create the staging area", err)
		}
	}
	if c.stage == nil {
		o := c.owner
		if o.StageName == "" || o.Stage != (persistentIdentity{}) {
			o.StageName, o.StageSince = randomStageName(), time.Now()
			o.Stage, o.Tree, o.TreeName = persistentIdentity{}, persistentIdentity{}, ""
			if err := c.saveOwner(o); err != nil {
				return fsFailure("record staging intent", err)
			}
		}
		stage, f := exclusiveDir(c.staging, o.StageName)
		if f != nil {
			return f
		}
		c.stage = stage
	}
	if err := c.stage.revalidate(); err != nil {
		return fsFailure("revalidate snapshot staging", err)
	}
	if c.owner.Stage == (persistentIdentity{}) {
		o := c.owner
		o.Stage, err = c.stage.persistentID()
		if err == nil {
			err = c.saveOwner(o)
		}
		if err != nil {
			return fsFailure("record staging ownership", err)
		}
	}
	return nil
}

func exclusiveDir(parent *directory, name string) (*directory, *failure) {
	if err := parent.revalidate(); err != nil {
		return nil, fsFailure("revalidate the parent directory", err)
	}
	if err := unix.Mkdirat(parent.fd(), name, 0700); err != nil {
		if errors.Is(err, unix.EEXIST) {
			return nil, fail(errNotOwned, "an unexpected staging entry exists at %q", filepath.Join(parent.Name(), name))
		}
		return nil, fsFailure("create snapshot staging", err)
	}
	d, err := openDirectory(parent, name, false, true)
	if err != nil {
		return nil, fsFailure("open new snapshot staging", err)
	}
	if err := snapshot.SyncDir(parent.fd()); err != nil {
		d.close()
		return nil, fsFailure("sync the staging directory", err)
	}
	return d, nil
}

func (c *call) manifestName() string  { return c.id + ".json" }
func (c *call) candidateName() string { return c.id + ".pending" }

func (c *call) manifests(create bool) (*directory, error) {
	return optionalDirectory(c.state, manifestsDir, create)
}

func (c *call) readManifest() (*snapshot.Manifest, error) {
	dir, err := c.manifests(false)
	if err != nil {
		return nil, err
	}
	if dir == nil {
		return nil, snapshot.ErrNoManifest
	}
	defer dir.close()
	return snapshot.ReadManifest(dir.File, c.manifestName())
}

func (c *call) openSnapshot() (*snapshot.Manifest, *failure) {
	m, err := c.readManifest()
	if c.target == nil {
		return m, fail(errAbsent, "no snapshot at %q", c.path)
	}
	if c.pendingInstalled() && m != nil {
		candidate, err := snapshot.ReadManifest(c.state.File, c.candidateName())
		if err != nil {
			return m, fsFailure("read the pending manifest", err)
		}
		if m.BaseCommit != candidate.BaseCommit || m.WrittenAtNs != candidate.WrittenAtNs || !slices.Equal(m.Files, candidate.Files) {
			return m, fail(errAbsent, "the snapshot at %q is awaiting manifest publication", c.path)
		}
	}
	if errors.Is(err, snapshot.ErrNoManifest) {
		return nil, fail(errAbsent, "the snapshot at %q has no manifest", c.path)
	}
	if err != nil {
		return nil, fsFailure("read the manifest", err)
	}
	return m, nil
}

func (c *call) applier() *snapshot.Applier {
	ap := snapshot.NewApplier(c.target.File, c.stage.File, tmpName, asideName)
	ap.Memory = c.memory()
	return ap
}

func (c *call) recoverAside() *failure {
	if !c.owner.Recovery {
		return nil
	}
	if f := c.openStage(); f != nil {
		return f
	}
	if c.stage == nil {
		return fail(errNotOwned, "the staging directory for rebase recovery is missing")
	}
	if err := errors.Join(c.target.revalidate(), c.stage.revalidate()); err != nil {
		return fsFailure("revalidate the snapshot and staging", err)
	}
	recovered, err := c.applier().Recover()
	if err != nil {
		return fsFailure("recover a file an interrupted rebase moved aside", err)
	}
	if recovered {
		c.s.opts.Logger.Info("recovered a file an interrupted rebase moved aside", "session_id", c.SessionID)
	}
	return c.clearRecovery()
}

func (c *call) clearRecovery() *failure {
	if !c.owner.Recovery {
		return nil
	}
	if err := snapshot.SyncDir(c.stage.fd()); err != nil {
		return fsFailure("sync rebase recovery", err)
	}
	o := c.owner
	o.Recovery = false
	if err := c.saveOwner(o); err != nil {
		return fsFailure("clear rebase recovery", err)
	}
	return nil
}

func removeDirectory(ctx context.Context, d *directory) error {
	if err := d.revalidate(); err != nil {
		return err
	}
	if err := workspace.CheckTreeMounts(filepath.Join(d.parent.Name(), d.name)); err != nil {
		return err
	}
	if err := workspace.RemovePinnedTree(ctx, d.parent.fd(), d.File, d.name); err != nil {
		return err
	}
	return snapshot.SyncDir(d.parent.fd())
}

func (c *call) removeStage(ctx context.Context) error {
	if c.stage == nil {
		return nil
	}
	if err := removeDirectory(ctx, c.stage); err != nil {
		return err
	}
	c.stage.close()
	c.stage = nil
	return nil
}

func (c *call) removeManifest() (bool, error) {
	dir, err := c.manifests(false)
	if err != nil || dir == nil {
		return false, err
	}
	defer dir.close()
	return snapshot.RemoveManifest(dir.File, c.manifestName())
}

func (c *call) verifyTarget() *failure {
	if f := c.verifyWorkRoot(); f != nil {
		return f
	}
	if err := c.session.revalidate(); err != nil {
		return fsFailure("revalidate the session directory", err)
	}
	if err := c.target.checkName(); err != nil {
		if errors.Is(err, errIdentityChanged) {
			return fail(errNotOwned, "%s changed during the call", c.path)
		}
		return fsFailure("revalidate the snapshot", err)
	}
	if !c.ownsTarget(c.targetID) {
		return fail(errNotOwned, "the snapshot at %q has no matching ownership record", c.path)
	}
	return nil
}

func unexpectedEntry(d *directory, name string) *failure {
	var st unix.Stat_t
	err := unix.Fstatat(d.fd(), name, &st, unix.AT_SYMLINK_NOFOLLOW)
	switch {
	case errors.Is(err, unix.ENOENT):
		return nil
	case err != nil:
		return fsFailure("examine the destination", err)
	}
	if err := snapshot.CheckMount(d.fd(), d.fd(), name); err != nil {
		return fsFailure("check the destination mount", err)
	}
	path := filepath.Join(d.Name(), name)
	if st.Mode&unix.S_IFMT == unix.S_IFDIR {
		return fail(errNotOwned, "%q is an unexpected directory", path)
	}
	return fail(errPathConflict, "%q is a symlink or not a directory", path)
}
