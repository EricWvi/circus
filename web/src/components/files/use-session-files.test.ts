import { describe, expect, it } from "vitest"

import { limited, MAX_FILE_READS } from "./use-session-files"

/** A read that runs until it is let go. */
function holdRead(started: string[], name: string) {
  let release!: () => void
  const done = new Promise<string>((resolve) => (release = () => resolve(name)))
  return {
    read: () => {
      started.push(name)
      return done
    },
    release: () => release(),
  }
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0))

describe("the page's reads of session files", () => {
  it(`run ${MAX_FILE_READS} at once; a read canceled while it waits gives its place back`, async () => {
    const started: string[] = []
    const running = Array.from({ length: MAX_FILE_READS }, (_, i) => holdRead(started, `r${i}`))
    const results = running.map((r) => limited(new AbortController().signal, r.read))
    const queuedAbort = new AbortController()
    const canceled = holdRead(started, "canceled")
    const canceledResult = limited(queuedAbort.signal, canceled.read).catch((e: unknown) => e)
    const next = holdRead(started, "next")
    const nextResult = limited(new AbortController().signal, next.read)
    await flush()
    expect(started).toEqual(["r0", "r1", "r2", "r3"].slice(0, MAX_FILE_READS))

    queuedAbort.abort()
    expect(await canceledResult).toMatchObject({ code: "canceled" })
    // A slot frees: the read after the canceled one takes it, and the canceled one never runs.
    running[0]!.release()
    await flush()
    expect(started).toContain("next")
    expect(started).not.toContain("canceled")

    next.release()
    for (const r of running.slice(1)) r.release()
    await Promise.all([...results, nextResult])
    // Every slot is free again.
    const again = Array.from({ length: MAX_FILE_READS }, (_, i) => holdRead(started, `again${i}`))
    const pending = again.map((r) => limited(new AbortController().signal, r.read))
    await flush()
    expect(started.filter((name) => name.startsWith("again"))).toHaveLength(MAX_FILE_READS)
    for (const r of again) r.release()
    await Promise.all(pending)
  })
})
