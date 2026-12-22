import { useState, type FormEvent } from "react"
import { useTranslation } from "react-i18next"

import { useUpdateProject } from "@/api/hooks"
import type { Project } from "@/api/types"
import { checkRepoUrl } from "@/api/validation"
import { Button } from "@/components/ui/button"
import {
  Dialog,
  DialogBody,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogForm,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { Spinner } from "@/components/ui/spinner"
import { mapServerError, projectErrorMessage } from "@/lib/location-form"

import { RepoUrlField } from "./repo-url-field"
import { hasOwnFolder, useSavedRemote } from "./use-saved-remote"

const FIELD_ID = "project-repo-url"

type RepoUrlDialogProps = {
  open: boolean
  onOpenChange: (open: boolean) => void
  project: Project
  /** The project as saved here. */
  onCloseAutoFocus?: (event: Event) => void
}

/**
 * Changes a project's repository URL, as `RenameDialog` changes a name:
 * each opening starts from the saved URL, one left as it was then sends
 * nothing and closes, a refusal shows under the field with the dialog left open,
 * and it can't be closed while saving. The URL is saved whatever version
 * the project is at: the last one saved stays.
 *
 * It offers the git origin URL of the project's saved locations; it never
 * fills the field in by itself.
 */
export function RepoUrlDialog({ open, onOpenChange, project, onCloseAutoFocus }: RepoUrlDialogProps) {
  const update = useUpdateProject()
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (next || !update.isPending) onOpenChange(next)
      }}
    >
      <DialogContent
        showCloseButton={false}
        className="sm:max-w-xl"
        onOpenAutoFocus={(event) => {
          // The field, not the button beside its label.
          const input = document.getElementById(FIELD_ID)
          if (!(input instanceof HTMLInputElement)) return
          event.preventDefault()
          input.focus()
          input.select()
        }}
        onCloseAutoFocus={onCloseAutoFocus}
      >
        <RepoUrlForm project={project} update={update} onDone={() => onOpenChange(false)} />
      </DialogContent>
    </Dialog>
  )
}

// Mounted by each opening, so it starts from the saved URL.
function RepoUrlForm({
  project,
  update,
  onDone,
}: {
  project: Project
  update: ReturnType<typeof useUpdateProject>
  onDone: () => void
}) {
  const { t } = useTranslation()
  const [draft, setDraft] = useState(project.repoUrl)
  // As in `RenameDialog`: the URL this opening started with; null once a
  // save failed, which may have reached the server all the same.
  const [opened, setOpened] = useState<string | null>(project.repoUrl)
  const [problem, setProblem] = useState<string | null>(null)
  // The suggested URL was put in the field: the note says where it is from.
  const [used, setUsed] = useState(false)
  const remote = useSavedRemote(project.locations)
  const saving = update.isPending

  const edit = (value: string, fromFolder = false) => {
    setDraft(value)
    setProblem(null)
    setUsed(fromFolder)
  }
  const submit = (event: FormEvent) => {
    event.preventDefault()
    if (saving) return
    if (draft.trim() === (opened ?? project.repoUrl)) return onDone()
    const checked = checkRepoUrl(draft)
    if (!checked.ok) return setProblem(checked.problem)
    setProblem(null)
    update.mutate(
      { projectId: project.projectId, repoUrl: checked.value },
      {
        onSuccess: () => onDone(),
        onError: (error) => {
          setOpened(null)
          const { repoUrl, form } = mapServerError(error, { name: "", repoUrl: checked.value, rows: [] })
          setProblem(repoUrl ?? form ?? projectErrorMessage(error))
        },
      },
    )
  }

  const suggestion =
    remote === null
      ? null
      : draft.trim() !== remote.url
        ? { ...remote, kind: "differs" as const }
        : used
          ? { ...remote, kind: "filled" as const }
          : null

  return (
    <DialogForm onSubmit={submit} noValidate>
      <DialogHeader>
        <DialogTitle>{t("projects.editRepoUrl")}</DialogTitle>
        <DialogDescription>{t("projects.repoUrlDescription")}</DialogDescription>
      </DialogHeader>
      <DialogBody>
        <RepoUrlField
          id={FIELD_ID}
          value={draft}
          error={problem ?? undefined}
          busy={saving}
          suggestion={suggestion}
          reserveNote={project.locations.some(hasOwnFolder)}
          onChange={edit}
          onUseSuggestion={() => {
            if (remote) edit(remote.url, true)
          }}
        />
      </DialogBody>
      <DialogFooter>
        <DialogClose asChild>
          <Button type="button" variant="outline" disabled={saving}>
            {t("common.cancel")}
          </Button>
        </DialogClose>
        <Button type="submit" disabled={saving}>
          {saving && <Spinner aria-label={t("common.saving")} />}
          {t("common.save")}
        </Button>
      </DialogFooter>
    </DialogForm>
  )
}
