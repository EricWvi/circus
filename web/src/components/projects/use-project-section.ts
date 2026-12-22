import { useState } from "react"

import { isApiError } from "@/api/errors"
import type { useUpdateProject } from "@/api/hooks"
import type { Project } from "@/api/types"

/** What a section of a project's settings needs from the page it is on. */
export interface ProjectSectionPage {
  project: Project
  /** Fetches the project again; resolves to undefined if it is gone. */
  reload: () => Promise<Project | undefined>
  update: ReturnType<typeof useUpdateProject>
}

/**
 * A part of a project's settings edited at length in a dialog (see
 * ProjectSectionDialog). A save sends only the section's fields, and
 * expects the project to be at the version the edits began on (`base`), so
 * they never overwrite a change made elsewhere: a refused save turns the
 * section `stale` until it is reloaded.
 *
 * While the section has no edits it follows the project, and one that
 * already holds the new values takes the new version. One with edits stays
 * on its version, except when the new version was saved on this page and
 * left the section's fields alone: that isn't a change elsewhere.
 */
export function useProjectSection({
  page: { project, reload, update },
  base,
  setBase,
  differs,
  same,
  load,
  clearErrors,
}: {
  page: ProjectSectionPage
  /** The project the section's form was loaded from. */
  base: Project
  setBase: (project: Project) => void
  /** Whether the form holds something else than `project` has. */
  differs: (project: Project) => boolean
  /** Whether two versions of the project have the same in this section. */
  same: (a: Project, b: Project) => boolean
  /** Starts the form over from `project`. */
  load: (project: Project) => void
  /** Drops what the form says of its last save, leaving what it holds. */
  clearErrors: () => void
}) {
  const [stale, setStale] = useState(false)
  const [reloading, setReloading] = useState(false)
  const [reloads, setReloads] = useState(0)
  const [reloadError, setReloadError] = useState<unknown>(null)

  const dirty = differs(base)
  if (project.updatedAtUnixMs !== base.updatedAtUnixMs) {
    const unchanged = same(base, project)
    const current = !differs(project)
    if (!dirty || current) {
      if (!dirty && !unchanged) load(project)
      // Saved after all, when only the answer was lost: no error is left to show.
      else if (current) clearErrors()
      setBase(project)
      setStale(false)
    }
  }

  const saving = update.isPending
  return {
    dirty,
    stale,
    saving,
    /** The section can't be edited now. */
    busy: saving || reloading,
    /** Save does something now. */
    canSave: dirty && !stale && !saving && !reloading,
    reloading,
    reloadError,
    /** Counts the reloads that ended. */
    reloads,
    /** Saves `fields`; `done` once they are saved, `refused` with why not (unless stale). */
    save(
      fields: Pick<Parameters<typeof update.mutate>[0], "locations" | "setupScript">,
      refused: (error: unknown) => void,
      done: () => void,
    ) {
      update.mutate(
        { projectId: project.projectId, ...fields, expectedUpdatedAt: base.updatedAtUnixMs },
        {
          onSuccess: (next) => {
            setBase(next)
            load(next)
            done()
          },
          onError: (error) => {
            if (!isApiError(error, "aborted")) return refused(error)
            setStale(true)
            // The page learns the newer version too, so the row shows it and
            // the next opening starts from it, even if this one is cancelled.
            void reload().catch(() => {})
            setReloadError(null)
          },
        },
      )
    },
    /** Fetches the project again and starts the section over from it. */
    async reload() {
      if (reloading) return
      setReloading(true)
      setReloadError(null)
      try {
        const fresh = await reload()
        // A project that is gone takes the page away.
        if (fresh) {
          setBase(fresh)
          load(fresh)
        }
        setStale(false)
      } catch (error) {
        setReloadError(error)
      } finally {
        setReloading(false)
        setReloads((n) => n + 1)
      }
    },
  }
}

export type ProjectSection = ReturnType<typeof useProjectSection>
