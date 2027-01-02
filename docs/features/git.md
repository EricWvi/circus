# Session Git changes

English | [中文](git.zh.md)

The Changes tab shows what changed in the Git repository containing a
session's working directory: the branch, the files in conflict, staged
and unstaged, and each file's diff in a tab of its own (see
[the Changes tab's design](../../web/docs/design/changes.md)). It reads
only. Staging, unstaging, discarding, committing, creating a branch,
fetching, pulling and pushing are not built yet.

## Which repository

As with [Files](files.md), you can read your own main session or draft
when its directory is ready, the session is unarchived and its device is
online. The device needs Git and a daemon that supports these reads.

The daemon starts in the session's working directory. If that directory
is partway down a checkout, the list still covers the whole checkout.
Paths start at its root. A linked worktree has its own list. The daemon
treats a checkout whose `core.worktree` redirects it away from the nearest
`.git` directory or file as outside a working tree. Outside a
working tree, including in a bare repository or inside the Git directory,
the status says there is no repository.

If Git refuses the repository because it belongs to a different user,
both reads return `GIT_UNSAFE_REPOSITORY`. Check who owns the checkout.
If you trust it, run `git config --global --add safe.directory <path>`
on the device as the user running the daemon. Replace `<path>` with the
absolute path of that checkout.

## What changed

The status gives the branch and commit. A detached head has no branch
name. A new repository can have a branch without a commit. When there is
an upstream, the status gives its name and how many commits each branch
has that the other lacks. The counts use local information from the last
fetch and are absent if the upstream is gone.

The status also shows a merge, rebase, mailbox application, cherry-pick,
revert or bisect in progress. It counts changes in three groups.

- **Conflicts** are files Git still marks as unmerged.
- **Staged** compares the index with the head commit.
- **Unstaged** compares the working tree with the index. It includes each
  untracked file, even in a new directory. Ignored files stay out.

A file can have both staged and unstaged changes. Each group is sorted by
the bytes of the path. The list holds up to 5,000 entries across the
groups in the order above. The counts include all entries. A path that
isn't valid UTF-8 counts but cannot be shown. A summary gives the counts
without any file names.

## One file

A diff gives the old and new contents for one group. Renames and copies
use the source file for the old side. If only the source path is invalid
UTF-8, the change still appears at its new path with an empty source
name. For a conflict, the unstaged diff compares the head commit with
the working file, conflict markers included.

Each side has a size in bytes. A missing file has size zero. Text up to
and including 1 MiB comes back in full. Larger files and binary files
have no preview. A NUL byte or invalid UTF-8 makes a file binary. A
symbolic link gives its target without following it.

The two sides show the bytes stored in Git and on disk. An untracked
nonempty text file has one hunk adding every line. For tracked files,
Git cuts the hunks in the checkout with three lines of context. Line endings can
differ. If conversion or a filter gives Git different text, or attributes
tell Git to treat a file as binary, there are no hunks to act on. For
example, one side may be a Git LFS pointer and the other the file itself.

## What a read runs

The daemon runs Git as the device's user with that user's and the
repository's configuration. Git applies the content filters named by
attributes just as it does in a terminal. A filter can write files.
For example, the Git LFS clean filter can store objects in
`.git/lfs/objects`.

The daemon does not enter submodules or inspect their working files.
The parent reports changes to the recorded commit, including additions,
deletions and conflicts. Git can read submodule metadata, including its
configuration and refs, to resolve the commit. Edits inside the submodule
alone do not appear. An untracked nested repository has no recorded
commit in the parent and appears as an empty reference.

The Git reads disable filesystem monitors, external diff drivers, text
conversion drivers, pagers, hooks, prompts, credential helpers and lazy
fetches of missing objects. They take no optional locks and do not write
back the index. Reads work while another process holds the index lock.
With a split index, Git can still update the modification time of
`sharedindex.*` when reading it. Its contents stay unchanged.

Nothing watches the repository. The daemon reads it again for each
request, so a change may be gone by the time you open it.
