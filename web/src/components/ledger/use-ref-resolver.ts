import { useContext, useMemo } from "react"
import { useTranslation } from "react-i18next"

import { useLedgerNumbers, useProjects } from "@/api/hooks"
import { decisionPath } from "@/lib/tree"

import { LedgerProjectContext, type RefResolver } from "./ledger-context"

const PENDING = { kind: "pending" } as const

/**
 * Resolves the references of one body in O(1) each: the projects by exact
 * name, and the decision numbers of this project's ledger and of the other
 * projects the body names (each ledger read once, as a set). A reference
 * into a project whose Ledger is off stays plain text, and its ledger is
 * never read.
 */
export function useRefResolver(body: string): RefResolver {
  const { t, i18n } = useTranslation()
  const current = useContext(LedgerProjectContext)
  const projects = useProjects()

  const byName = useMemo(() => new Map(projects.data?.map((p) => [p.name, p.projectId]) ?? []), [projects.data])
  // The ledgers to read: this project's, and those of projects the body
  // names as "<name>#D" (a cheap scan; a name only seen in code costs a
  // read), as long as they keep one.
  const ids = useMemo(() => {
    const on = (projects.data ?? []).filter((p) => p.ledgerAndIssues)
    const others = on.filter((p) => p.projectId !== current && body.includes(`${p.name}#D`))
    const own = current !== null && on.some((p) => p.projectId === current) ? [current] : []
    return [...own, ...others.map((p) => p.projectId)]
  }, [projects.data, current, body])
  const numbers = useLedgerNumbers(ids)

  return useMemo((): RefResolver => {
    const index = new Map(ids.map((id, i) => [id, i]))
    return {
      resolve(project, number) {
        if (current === null || !projects.data) return PENDING
        const projectId = project === null ? current : byName.get(project)
        if (projectId === undefined) {
          return { kind: "missing", title: t("ledger.unknownProject", { name: project ?? "" }) }
        }
        // Not read: the project's Ledger is off.
        const i = index.get(projectId)
        if (i === undefined) return PENDING
        const known = numbers[i]
        if (known === undefined) return PENDING
        if (known !== "failed" && !known.has(number)) {
          return { kind: "missing", title: t("ledger.unknownDecision", { ref: `D${number}` }) }
        }
        const label = projectId === current ? `D${number}` : `${project}#D${number}`
        return { kind: "link", href: decisionPath(projectId, number), projectId, label }
      },
    }
    // The language is a dependency: the titles are made here.
    // oxlint-disable-next-line react/exhaustive-deps
  }, [ids, numbers, current, projects.data, byName, t, i18n.language])
}
