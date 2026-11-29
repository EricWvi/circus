// An in-memory lock manager with what `state/stream-slots` uses of the Web
// Locks API (exclusive locks, `ifAvailable`). Tests share one between
// cache instances to play several tabs; `setup.ts` installs one as the
// browser's, so test files don't share the runtime's own (process-wide)
// locks.

import type { SlotLocks } from "@/state/stream-slots"

export function createFakeLocks(): SlotLocks & { held: ReadonlySet<string> } {
  const held = new Set<string>()
  return {
    held,
    request(name, _options, callback) {
      // As the browser does, the callback runs later.
      return Promise.resolve().then(async () => {
        if (held.has(name)) return callback(null)
        held.add(name)
        try {
          return await callback({ name, mode: "exclusive" })
        } finally {
          held.delete(name)
        }
      })
    },
  }
}

/** Makes `createFakeLocks()` the browser's lock manager. */
export function installFakeLocks() {
  if (typeof navigator === "undefined") return
  Object.defineProperty(navigator, "locks", { value: createFakeLocks(), configurable: true })
}
