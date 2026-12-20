// Records every i18n key the app resolves, for the coverage scan
// (`task web:states`, see docs/mock/states-panel.md): an i18next post-processor added
// from the mock's entry, so a server build has none of it. The key recorded
// is the one i18next resolved, with its plural and context suffixes
// (`sessionList.count_one`). The panel's own namespace and the keys plays
// look up to find things are not recorded.

import { i18n } from "@/i18n/i18n"

const NAME = "circusRendered"
const APP_NS = "translation"

const rendered = new Set<string>()
let paused = 0

interface Resolved {
  res?: unknown
  exactUsedKey?: string
  usedNS?: string
}

/** Adds the recorder to the app's i18n instance; once per page load. */
export function installRecorder() {
  if (i18n.options.postProcess && [i18n.options.postProcess].flat().includes(NAME)) return
  i18n.use({
    type: "postProcessor",
    name: NAME,
    process(value: unknown, _key: unknown, options: { i18nResolved?: Resolved }) {
      const resolved = options.i18nResolved
      if (paused === 0 && resolved?.exactUsedKey && resolved.usedNS === APP_NS && typeof resolved.res === "string") {
        rendered.add(resolved.exactUsedKey)
      }
      return value
    },
  })
  const current = i18n.options.postProcess
  i18n.options.postProcess = [...(current ? [current].flat() : []), NAME]
  i18n.options.postProcessPassResolved = true
}

/** Runs `fn` without recording the keys it looks up. */
export function unrecorded<T>(fn: () => T): T {
  paused++
  try {
    return fn()
  } finally {
    paused--
  }
}

/** The keys resolved since the last reset, sorted. */
export const renderedKeys = (): string[] => [...rendered].sort()

/** Forgets the recorded keys: each scenario starts with none. */
export function resetRendered() {
  rendered.clear()
}
