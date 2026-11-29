// Slots for background session streams, shared by every tab of the origin
// through the Web Locks API: slot `i` is the exclusive lock
// `circus-background-stream-<i>`, held for as long as a stream stays in the
// background. The browser frees a tab's locks when the tab goes away.

/** The part of `LockManager` the slots use. */
export interface SlotLocks {
  request(
    name: string,
    options: { ifAvailable: true },
    callback: (lock: unknown) => Promise<void> | undefined,
  ): Promise<unknown>
}

export interface StreamSlots {
  /**
   * Takes one of the first `count` slots that is free in every tab.
   * Resolves its release, or null when all are held.
   */
  take(count: number): Promise<(() => void) | null>
}

const SLOT_PREFIX = "circus-background-stream-"

/** Slots over `locks`; null without them (an old browser, a page that isn't a secure context). */
export function createStreamSlots(locks: SlotLocks | undefined | null): StreamSlots | null {
  if (!locks) return null
  /** Holds lock `name` if it is free: resolves the release, or null. */
  const hold = (name: string) =>
    new Promise<(() => void) | null>((resolve) => {
      locks
        .request(name, { ifAvailable: true }, (lock) => {
          if (!lock) return void resolve(null)
          return new Promise<void>((release) => resolve(() => release()))
        })
        .catch(() => resolve(null))
    })
  return {
    async take(count) {
      for (let i = 0; i < count; i++) {
        const release = await hold(`${SLOT_PREFIX}${i}`)
        if (release) return release
      }
      return null
    },
  }
}

/** The browser's lock manager, if it has one. */
export const browserLocks = (): SlotLocks | null =>
  typeof navigator !== "undefined" && navigator.locks ? (navigator.locks as unknown as SlotLocks) : null
