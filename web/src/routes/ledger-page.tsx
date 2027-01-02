import { ScrollTextIcon } from "lucide-react"
import { useEffect, useState } from "react"
import { useTranslation } from "react-i18next"
import { Link, Navigate, useParams } from "react-router"

import { useLedger, useProjects } from "@/api/hooks"
import type { Ledger, Project } from "@/api/types"
import { DecisionMessage, DecisionView, type BackState } from "@/components/ledger/decision-view"
import { LedgerProjectContext } from "@/components/ledger/ledger-context"
import { useLedgerSteps } from "@/components/ledger/ledger-steps"
import { LedgerTree } from "@/components/ledger/ledger-tree"
import { PageHeader } from "@/components/page-header"
import { useInTab, usePlace, usePlaceNavigate, usePlaceParams, usePlaceSearch } from "@/components/project-pages/place"
import { PlaceLink, PlaceRedirect } from "@/components/project-pages/place-link"
import { Button } from "@/components/ui/button"
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "@/components/ui/empty"
import { Skeleton } from "@/components/ui/skeleton"
import { decisionPath, newSessionPath, parseDecisionSegment, projectSettingsPath } from "@/lib/tree"
import { cn } from "@/lib/utils"

import { BarePage, LoadError } from "./page-states"

/**
 * A project's ledger: its directory tree on the left, the chosen decision
 * on the right (`/p/:projectId/ledger/D12`, `?at=<commit>` for an old
 * version, `?view=history` for its versions). On narrow screens they are
 * two steps: the tree, then the decision. A project with the Ledger off
 * reads nothing and says where to turn it on.
 */
export function LedgerPage() {
  const { projectId } = useParams()
  const projects = useProjects()

  if (projects.isError && !projects.data) return <LoadError onRetry={() => void projects.refetch()} />
  if (!projects.data) return <BarePage />
  const project = projects.data.find((p) => p.projectId === projectId)
  if (!project) return <Navigate to="/" replace />
  return (
    <div className="flex h-full min-h-0 flex-col">
      <LedgerHeader project={project} />
      <LedgerPlace project={project} />
    </div>
  )
}

/**
 * What the Ledger's page shows under its header, where its place says (the
 * page's address, or a tab's place): the tree and a decision, or where to
 * turn the Ledger on. In a tab, its two steps follow the tab's width.
 */
export function LedgerPlace({ project }: { project: Project }) {
  const inTab = useInTab()
  return (
    <div className={cn("flex min-h-0 flex-1 flex-col", inTab && "@container")}>
      {project.ledgerAndIssues ? (
        <LedgerProjectContext.Provider value={project.projectId}>
          <LedgerHome key={project.projectId} project={project} />
        </LedgerProjectContext.Provider>
      ) : (
        <LedgerOff project={project} />
      )}
    </div>
  )
}

/** The page's header: the project, then "Ledger". */
function LedgerHeader({ project }: { project: Project }) {
  const { t } = useTranslation()
  return (
    <PageHeader>
      <Link
        to={newSessionPath(project.projectId)}
        className="min-w-0 truncate rounded-sm text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50"
      >
        {project.name}
      </Link>
      <span className="text-muted-foreground" aria-hidden>
        /
      </span>
      <h1 className="shrink-0 font-medium">{t("ledger.title")}</h1>
    </PageHeader>
  )
}

/** In place of the Ledger while it is off: where to turn it on. */
function LedgerOff({ project }: { project: Project }) {
  const { t } = useTranslation()
  return (
    <Empty>
      <EmptyHeader>
        <EmptyMedia variant="icon">
          <ScrollTextIcon />
        </EmptyMedia>
        <EmptyTitle>{t("ledger.offTitle")}</EmptyTitle>
        <EmptyDescription>{t("ledger.offDescription")}</EmptyDescription>
      </EmptyHeader>
      <EmptyContent>
        <Button variant="outline" asChild>
          <PlaceLink to={projectSettingsPath(project.projectId)}>{t("projects.projectSettings")}</PlaceLink>
        </Button>
      </EmptyContent>
    </Empty>
  )
}

function LedgerHome({ project }: { project: Project }) {
  const { t } = useTranslation()
  const segment = usePlaceParams("/p/:projectId/ledger/:decision")?.decision
  const search = usePlaceSearch()
  const place = usePlace()
  const steps = useLedgerSteps()
  const ledger = useLedger(project.projectId)
  const inTab = useInTab()
  const navigate = usePlaceNavigate()
  // Back from a decision on a narrow screen: it stays selected and focused.
  const back = (place.state as BackState | null)?.focusDecision
  // In a tab that place is kept: the decision acts once. Once the tree has it (and
  // focused it), it leaves the tab's place, and stays selected while the list shows.
  const [shownBack, setShownBack] = useState<number | null>(null)
  const keptBack = inTab && segment === undefined ? (typeof back === "number" ? back : shownBack) : null
  if (keptBack !== shownBack) setShownBack(keptBack)
  const used = inTab && typeof back === "number" && ledger.data !== undefined
  const here = `${place.pathname}${place.search}`
  useEffect(() => {
    if (used) navigate(here, { replace: true })
  }, [used, here, navigate])

  const number = segment === undefined ? null : parseDecisionSegment(segment)
  // "D012", "d12" and "D12 " are D12: move to the canonical path.
  if (number !== null && segment !== `D${number}`) {
    return <PlaceRedirect to={`${decisionPath(project.projectId, number)}${place.search}`} />
  }
  const selecting = segment !== undefined
  const highlighted = number ?? (typeof back === "number" ? back : shownBack)

  let content
  if (ledger.isError && !ledger.data) {
    content = (
      <div role="alert" className="flex flex-1 flex-col items-center justify-center gap-4 p-6">
        <p className="text-sm text-muted-foreground">{t("ledger.loadFailed")}</p>
        <Button variant="outline" onClick={() => void ledger.refetch()}>
          {t("common.tryAgain")}
        </Button>
      </div>
    )
  } else if (!ledger.data) {
    content = <LedgerSkeleton />
  } else if (ledger.data.entries.length === 0) {
    content = (
      <Empty>
        <EmptyHeader>
          <EmptyMedia variant="icon">
            <ScrollTextIcon />
          </EmptyMedia>
          <EmptyTitle>{t("ledger.emptyTitle")}</EmptyTitle>
          <EmptyDescription>{t("ledger.emptyDescription")}</EmptyDescription>
        </EmptyHeader>
      </Empty>
    )
  } else {
    content = (
      <div className="flex min-h-0 flex-1">
        <LedgerTree
          projectId={project.projectId}
          ledger={ledger.data}
          selected={highlighted}
          focusSelected={!selecting && highlighted !== null}
          className={cn(steps.tree, selecting && steps.narrowHidden)}
        />
        {/* Only the body's own boxes (tables, code, deep lists) scroll sideways, never the pane. */}
        <div className={cn("min-h-0 min-w-0 flex-1 overflow-x-hidden overflow-y-auto", !selecting && steps.narrowHidden)} data-place-scroll="detail">
          <Detail
            projectId={project.projectId}
            ledger={ledger.data}
            segment={segment}
            number={number}
            at={search.get("at") || null}
            history={search.get("view") === "history"}
          />
        </div>
      </div>
    )
  }

  return content
}

function Detail({
  projectId,
  ledger,
  segment,
  number,
  at,
  history,
}: {
  projectId: string
  ledger: Ledger
  segment: string | undefined
  number: number | null
  at: string | null
  history: boolean
}) {
  const { t } = useTranslation()
  if (segment === undefined) {
    return (
      <div className="flex h-full items-center justify-center p-6" data-fills-scroll>
        <p className="text-sm text-muted-foreground">{t("ledger.selectPrompt")}</p>
      </div>
    )
  }
  const entry = number === null ? undefined : ledger.entries.find((e) => e.number === number)
  if (number === null || !entry) {
    // Only a number is shown back; anything else in the address is not echoed.
    const title = number === null ? t("ledger.noSuchDecision") : t("ledger.notFoundTitle", { ref: `D${number}` })
    return (
      <DecisionMessage projectId={projectId} title={title}>
        <p className="max-w-sm text-sm text-muted-foreground">{t("ledger.notFoundDescription")}</p>
      </DecisionMessage>
    )
  }
  return <DecisionView key={`${number}:${at ?? ""}`} projectId={projectId} number={number} entry={entry} at={at} history={history} />
}

function LedgerSkeleton() {
  const { t } = useTranslation()
  const steps = useLedgerSteps()
  return (
    <div className="flex min-h-0 flex-1" role="status" aria-label={t("common.loading")}>
      <div className={cn("flex flex-col gap-2 p-3", steps.tree)}>
        <Skeleton className="h-8 w-full" />
        {Array.from({ length: 6 }, (_, i) => (
          <Skeleton key={i} className="h-6" style={{ width: `${85 - (i % 3) * 15}%` }} />
        ))}
      </div>
      <div className={steps.wideShown} />
    </div>
  )
}
