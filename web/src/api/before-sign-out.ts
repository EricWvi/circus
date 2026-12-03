// Work that must reach the server while the user is still signed in, run
// by the sign-out before it asks the server to forget the session (the
// Library aborting its open folder uploads, which needs the cookie).

const tasks = new Set<() => Promise<unknown>>()

/** Runs `task` (awaited) before each sign-out of this tab. Returns the unregister. */
export function beforeSignOut(task: () => Promise<unknown>): () => void {
  tasks.add(task)
  return () => void tasks.delete(task)
}

/** Runs every registered task; a failing one doesn't stop the sign-out. */
export async function runBeforeSignOut(): Promise<void> {
  await Promise.allSettled([...tasks].map((task) => task()))
}
