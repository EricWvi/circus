// The find key outside a terminal (a terminal reads it in `terminal-keys.ts`,
// the same way): Ctrl+F, ⌘F on macOS, with no other modifier.

import { letterOf, type KeyLike } from "./terminal-keys"

export function isFindKey(event: KeyLike, mac: boolean): boolean {
  if (event.shiftKey || event.altKey || letterOf(event) !== "f") return false
  return mac ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey
}
