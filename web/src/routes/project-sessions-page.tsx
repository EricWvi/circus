import { useTranslation } from "react-i18next"
import { Navigate, useParams } from "react-router"

import { useProjects, useSessionList } from "@/api/hooks"
import type { Project } from "@/api/types"
import { PageTitle } from "@/components/page-title"
import { ProjectSessions } from "@/components/projects/project-sessions"

import { BarePage, LoadError } from "./page-states"

/**
 * A project's sessions page: all of its sessions, the archived ones under
 * them, to open, select, rename, archive or delete. Sessions start on the
 * new session page.
 */
export function ProjectSessionsPage() {
  const { projectId } = useParams()
  const projects = useProjects()

  if (projects.isError && !projects.data) return <LoadError onRetry={() => void projects.refetch()} />
  if (!projects.data) return <BarePage />
  const project = projects.data.find((p) => p.projectId === projectId)
  if (!project) return <Navigate to="/" replace />
  return <AllSessions key={project.projectId} project={project} />
}

function AllSessions({ project }: { project: Project }) {
  const { t } = useTranslation()
  const sessions = useSessionList(project.projectId)
  return (
    <div className="flex h-full min-h-0 flex-col">
      {/* No header bar: the page's title heads its content. */}
      <div className="min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto flex w-full max-w-3xl flex-col gap-10 px-4 py-8">
          <PageTitle title={t("projects.allSessions")} subtitle={project.name} />
          <section className="flex flex-col gap-2">
            <ProjectSessions project={project} sessions={sessions.data} failed={sessions.isError && !sessions.data} />
          </section>
        </div>
      </div>
    </div>
  )
}
