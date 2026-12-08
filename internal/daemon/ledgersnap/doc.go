// Package ledgersnap implements prepare_ledger, collect_ledger,
// rebase_ledger and remove_ledger for main-session Ledger and memory
// snapshots. A SnapshotLocator binds a session and kind to an absolute
// work root and immutable session name. Only the control plane sends
// these calls.
//
// Snapshot files live at <work_root>/.circus/<session_name>/<kind>.
// A per-snapshot directory inside .circus/.snapshot-staging holds
// preparation, rebase recovery and clock files on the same mount. Locks,
// ownership and manifests stay in daemon state, keyed by session ID and
// kind. The first prepare binds the locator to the resolved work root.
// Layout directories are opened without following symlinks, and their
// names and identities are checked before publishing or removing a snapshot.
// Remove clears the state records if the work root is missing. Only directories with matching
// durable ownership can be replaced or removed.
//
// Preparation validates the chunks and staged tree, records the staged
// identity and candidate manifest, installs without replacing a
// destination, and publishes the manifest. A retry after interruption
// identifies the installed tree and publishes the recorded base. A
// separate candidate preserves any edits made after installation as
// changes against that base.
//
// Collection compares the tree to the manifest using filesystem stats
// and hashes. Rebase checks collected and expected content before any
// edit, then checks the result against the merged view before publishing
// the new manifest. Files left aside by interrupted edits are recovered
// first, as described by snapshot.Applier. Memory uses the flat Markdown
// tree limits from memoryfmt. Ledger retains its existing path and size
// rules.
//
// Only two calls may run at a time across both kinds. The per-key lock
// serializes calls on one snapshot across processes. Bounded maintenance
// runs hourly in the background and expires owned staging while preserving
// journals needed to finish an interrupted operation.
package ledgersnap
