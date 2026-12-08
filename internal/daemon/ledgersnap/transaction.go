package ledgersnap

import (
	"context"
	"errors"
	"os"

	"github.com/EricWvi/circus/internal/daemon/workspace"
	"github.com/EricWvi/circus/internal/ledger/snapshot"
	"golang.org/x/sys/unix"
)

// Install records the candidate manifest and directory identity before
// moving the tree. This lets a retry write the manifest after the rename
// without accepting any files edited since the original staging scan.
func (c *call) install(ctx context.Context, tree *directory, m *snapshot.Manifest) *failure {
	if c.s.beforeInstall != nil {
		c.s.beforeInstall()
	}
	if f := c.verifyWorkRoot(); f != nil {
		return f
	}
	if err := errors.Join(tree.revalidate(), c.session.revalidate(), c.state.revalidate()); err != nil {
		return fsFailure("revalidate the snapshot layout", err)
	}
	if c.target == nil {
		if f := unexpectedEntry(c.session, c.Kind); f != nil {
			return f
		}
	} else {
		if f := c.verifyTarget(); f != nil {
			return f
		}
		if err := workspace.CheckTreeMounts(c.path); err != nil {
			return fsFailure("check the snapshot for mounts", err)
		}
	}
	if err := workspace.CheckTreeMounts(c.stage.Name()); err != nil {
		return fsFailure("check staging for mounts", err)
	}
	if err := snapshot.WriteManifest(c.state.File, c.candidateName(), m); err != nil {
		return fsFailure("record the pending manifest", err)
	}
	o := c.owner
	o.Pending = true
	if err := c.saveOwner(o); err != nil {
		return fsFailure("record pending installation", err)
	}
	if f := c.moveOld(ctx); f != nil {
		return f
	}
	if err := errors.Join(c.session.revalidate(), tree.revalidate()); err != nil {
		return fsFailure("revalidate before installing the snapshot", err)
	}
	// A journal belongs to the previous snapshot. It must never be
	// replayed into the new tree after a reset or replacement.
	for _, name := range []string{tmpName, asideName, asideName + ".path"} {
		if err := snapshot.CheckMount(c.stage.fd(), c.stage.fd(), name); err != nil {
			if errors.Is(err, unix.ENOENT) {
				continue
			}
			return fsFailure("check the mount of earlier rebase staging", err)
		}
		if err := unix.Unlinkat(c.stage.fd(), name, 0); err != nil && !errors.Is(err, unix.ENOENT) {
			return fsFailure("clear earlier rebase staging", err)
		}
	}
	if err := snapshot.SyncDir(c.stage.fd()); err != nil {
		return fsFailure("sync the staging directory", err)
	}
	if c.s.beforeRename != nil {
		c.s.beforeRename()
	}
	if err := snapshot.RenameDirNoReplace(c.stage.fd(), c.owner.TreeName, c.session.fd(), c.Kind); err != nil {
		if errors.Is(err, unix.EEXIST) {
			if f := unexpectedEntry(c.session, c.Kind); f != nil {
				return f
			}
		}
		return fsFailure("install the snapshot", err)
	}
	// Keep the original tree descriptor pinned after the rename.
	tree.parent, tree.name = c.session, c.Kind
	c.target, c.targetID = tree, c.owner.Tree
	if f := c.verifyTarget(); f != nil {
		// A renamed source may have raced with the install. Restore
		// what was moved if its staging name is still free.
		if err := c.target.checkName(); err != nil && errors.Is(err, errIdentityChanged) {
			_ = snapshot.RenameDirNoReplace(c.session.fd(), c.Kind, c.stage.fd(), c.owner.TreeName)
		}
		return f
	}
	if err := errors.Join(snapshot.SyncDir(c.session.fd()), snapshot.SyncDir(c.stage.fd())); err != nil {
		return fsFailure("sync the installation", err)
	}
	return c.publish(m)
}

// moveOld moves only the recorded old target out of the way for a reset.
func (c *call) moveOld(ctx context.Context) *failure {
	if c.owner.Target == (persistentIdentity{}) {
		if f := unexpectedEntry(c.stage, oldName); f != nil {
			return f
		}
		return nil
	}
	old, f := openOwnedDirectory(c.stage, oldName, c.owner.Target)
	if f != nil {
		return f
	}
	if old != nil {
		err := removeDirectory(ctx, old)
		old.close()
		if err != nil {
			return fsFailure("remove the replaced snapshot", err)
		}
	}
	if c.target == nil {
		return nil
	}
	if f := c.verifyTarget(); f != nil {
		return f
	}
	if err := c.stage.revalidate(); err != nil {
		return fsFailure("revalidate staging", err)
	}
	if err := snapshot.RenameDirNoReplace(c.session.fd(), c.Kind, c.stage.fd(), oldName); err != nil {
		if errors.Is(err, unix.EEXIST) {
			if f := unexpectedEntry(c.stage, oldName); f != nil {
				return f
			}
		}
		return fsFailure("move the old snapshot aside", err)
	}
	old = &directory{File: c.target.File, parent: c.stage, name: oldName, id: c.target.id, sameMount: true}
	c.target = nil
	defer old.close()
	if err := old.revalidate(); err != nil {
		// Return a raced-in replacement if its original name is still free.
		if c.session.revalidate() == nil && c.stage.revalidate() == nil {
			_ = snapshot.RenameDirNoReplace(c.stage.fd(), oldName, c.session.fd(), c.Kind)
		}
		return fsFailure("revalidate the moved snapshot", err)
	}
	if err := errors.Join(snapshot.SyncDir(c.session.fd()), snapshot.SyncDir(c.stage.fd())); err != nil {
		return fsFailure("sync the moved snapshot", err)
	}
	if err := removeDirectory(ctx, old); err != nil {
		return fsFailure("remove the replaced snapshot", err)
	}
	return nil
}

func (c *call) pendingInstalled() bool {
	return c.owner.Pending && c.target != nil && c.targetID == c.owner.Tree
}

func (c *call) publish(m *snapshot.Manifest) *failure {
	if f := c.verifyTarget(); f != nil {
		return f
	}
	dir, err := c.manifests(true)
	if err != nil {
		return fsFailure("open the manifests directory", err)
	}
	defer dir.close()
	if err := dir.revalidate(); err != nil {
		return fsFailure("revalidate the manifests directory", err)
	}
	if err := snapshot.WriteManifest(dir.File, c.manifestName(), m); err != nil {
		return fsFailure("write the manifest", err)
	}
	if f := c.finishInstall(); f != nil {
		return f
	}
	return c.verifyTarget()
}

func (c *call) finishInstall() *failure {
	// The chunk state must be gone before the transaction is finalized.
	// Keep the owned staging directory available for rebase journals.
	if c.stage != nil {
		if err := c.stage.revalidate(); err != nil {
			return fsFailure("revalidate staging", err)
		}
		if err := clearChunkFiles(c.stage); err != nil {
			return fsFailure("clear the installed chunks", err)
		}
	}
	o := c.owner
	o.Target, o.Tree, o.TreeName, o.Pending, o.Recovery = c.targetID, persistentIdentity{}, "", false, false
	if err := c.saveOwner(o); err != nil {
		return fsFailure("finalize snapshot ownership", err)
	}
	if _, err := snapshot.RemoveManifest(c.state.File, c.candidateName()); err != nil {
		c.s.opts.Logger.Warn("remove the pending manifest", "snapshot_id", c.SessionID, "error", err)
	}
	return nil
}

func clearChunkFiles(stage *directory) error {
	for n := uint32(0); ; n++ {
		err := unix.Unlinkat(stage.fd(), pathsName(n), 0)
		if errors.Is(err, unix.ENOENT) {
			break
		}
		if err != nil {
			return err
		}
	}
	if err := unix.Unlinkat(stage.fd(), chunkStateName, 0); err != nil && !errors.Is(err, unix.ENOENT) {
		return err
	}
	return snapshot.SyncDir(stage.fd())
}

func (c *call) remove(ctx context.Context) (bool, string, *failure) {
	if c.s.beforeRemove != nil {
		c.s.beforeRemove()
	}
	if f := c.verifyWorkRoot(); f != nil {
		if f.code == errWorkRootMissing {
			_, cleanup := c.removeState()
			return false, c.path, cleanup
		}
		return false, c.path, f
	}
	if f := c.openStage(); f != nil {
		return false, c.path, f
	}
	if f := c.checkStageChildren(); f != nil {
		return false, c.path, f
	}
	removed := c.target != nil || c.stage != nil
	if c.target != nil {
		if f := c.verifyTarget(); f != nil {
			if f.code == errWorkRootMissing {
				_, cleanup := c.removeState()
				return false, c.path, cleanup
			}
			return false, c.path, f
		}
		if err := removeDirectory(ctx, c.target); err != nil {
			if errors.Is(err, workspace.ErrDirectoryChanged) {
				return false, c.path, fail(errNotOwned, "%s changed during removal", c.path)
			}
			return false, c.path, fsFailure("remove the snapshot", err)
		}
	}
	if err := c.removeStage(ctx); err != nil {
		return false, c.path, fsFailure("remove snapshot staging", err)
	}
	metadata, f := c.removeState()
	return removed || metadata, c.path, f
}

func (c *call) removeState() (bool, *failure) {
	if c.state == nil {
		return false, nil
	}
	if err := c.state.revalidate(); err != nil {
		return false, fsFailure("revalidate snapshot state", err)
	}
	removed, err := c.removeManifest()
	if err != nil {
		return false, fsFailure("remove the manifest", err)
	}
	deleted, err := snapshot.RemoveManifest(c.state.File, c.candidateName())
	if err != nil {
		return false, fsFailure("remove the pending manifest", err)
	}
	if err := c.removeOwnership(); err != nil {
		return false, fsFailure("remove snapshot ownership", err)
	}
	return removed || deleted, nil
}

func (c *call) checkStageChildren() *failure {
	if c.stage == nil {
		return nil
	}
	tree, f := openOwnedDirectory(c.stage, c.owner.TreeName, c.owner.Tree)
	tree.close()
	if f != nil {
		return f
	}
	if c.owner.Target == (persistentIdentity{}) {
		return unexpectedEntry(c.stage, oldName)
	}
	old, f := openOwnedDirectory(c.stage, oldName, c.owner.Target)
	old.close()
	return f
}

func (c *call) rebuild(ctx context.Context, dir *os.File, base string) (*snapshot.Manifest, []snapshot.Problem, error) {
	clock := snapshot.Clock{Dir: c.stage.File, Name: clockName}
	if c.memory() {
		return snapshot.RebuildMemory(ctx, dir, clock, base)
	}
	return snapshot.Rebuild(ctx, dir, clock, base)
}
