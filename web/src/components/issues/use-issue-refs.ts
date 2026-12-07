import { useCallback, useMemo, useRef, useState } from "react"
import { useTranslation } from "react-i18next"

import { useIssueLookups } from "@/api/issue-hooks"
import { issuePath } from "@/lib/tree"

import type { IssueRefResolver } from "./issue-context"

/** The most issues one body looks up; references past them are links without a check. */
const MAX_LOOKUPS = 50

const PENDING = { kind: "pending" } as const

interface Collected {
  /** The first `MAX_LOOKUPS` numbers linked, in order of first rendering. */
  numbers: readonly number[]
  /** More were linked than are looked up. */
  capped: boolean
}

const NONE: Collected = { numbers: [], capped: false }

/**
 * The issue references of one body, in `projectId`. Each reference the
 * rehype plugin made (from the text as rendered, never from code) tells
 * `collect` its number as it renders, so exactly the issues the body links
 * are looked up, each read once and shared with the issue's page and
 * preview. `resolve` answers in O(1); a reference stays text until its
 * issue is known.
 *
 * Collecting goes through the references rather than the plugin's options:
 * Streamdown shares one processor among bodies whose plugin options look
 * alike, so a callback there would reach whichever body came first.
 */
export function useIssueRefs(projectId: string | null): IssueRefResolver {
  const { t, i18n } = useTranslation()
  // Filled while the references render, then taken in outside rendering.
  const seen = useRef(new Set<number>())
  const scheduled = useRef(false)
  const [collected, setCollected] = useState<Collected>(NONE)
  const collect = useCallback((number: number) => {
    if (seen.current.has(number)) return
    seen.current.add(number)
    if (scheduled.current) return
    scheduled.current = true
    queueMicrotask(() => {
      scheduled.current = false
      const all = [...seen.current]
      setCollected({ numbers: all.slice(0, MAX_LOOKUPS), capped: all.length > MAX_LOOKUPS })
    })
  }, [])
  const lookups = useIssueLookups(projectId, collected.numbers)

  return useMemo((): IssueRefResolver => {
    const index = new Map(collected.numbers.map((n, i) => [n, i]))
    return {
      collect,
      resolve(number) {
        if (projectId === null) return PENDING
        const link = { kind: "link", href: issuePath(projectId, number), projectId, label: `#${number}` } as const
        const i = index.get(number)
        // Past the lookups: a link without a check. Not taken in yet: wait.
        if (i === undefined) return collected.capped ? link : PENDING
        const known = lookups[i]
        if (known === undefined) return PENDING
        if (known === "missing") return { kind: "missing", title: t("issues.unknownIssue", { ref: `#${number}` }) }
        return link
      },
    }
    // The language is a dependency: the titles are made here.
    // oxlint-disable-next-line react/exhaustive-deps
  }, [collect, collected, lookups, projectId, t, i18n.language])
}
