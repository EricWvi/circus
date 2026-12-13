/**
 * The shared categories of the control plane's Ledger and memory notes. The worker pushes
 * them as ordinary user messages, not synthetic ones: the CLI would mark a
 * synthetic message as not coming from the user, and the model would take
 * it for an injection. Every other note stays synthetic.
 */
export const snapshotNoteKinds: ReadonlySet<string> = new Set([
  "ledger_problems", "ledger_merged", "ledger_discarded", "ledger_synced", "memory_synced",
]);
