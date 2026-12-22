import { MonitorOffIcon } from "lucide-react"
import { Fragment, useEffect, useRef, useState, type ReactNode } from "react"
import { useTranslation } from "react-i18next"
import { Navigate, useNavigate, useParams } from "react-router"

import { isApiError } from "@/api/errors"
import {
  useDeleteProject,
  useDevices,
  useProjects,
  useUpdateProject,
} from "@/api/hooks"
import type { Project, ProjectLocation, WorkspaceRemoval } from "@/api/types"
import { checkSetupScript, defaultPath, MAX_SETUP_SCRIPT_BYTES } from "@/api/validation"
import { CodeEditor } from "@/components/code/code-editor"
import { focusEditorOnOpen } from "@/components/code/editable"
import { CopyButton } from "@/components/copy-button"
import { useShowNotice, type NoticeLine } from "@/components/notice-context"
import { PageTitle } from "@/components/page-title"
import { LocationEditor } from "@/components/projects/location-editor"
import { ProjectSectionDialog } from "@/components/projects/project-section-dialog"
import { RepoUrlDialog } from "@/components/projects/repo-url-dialog"
import { useLocationsForm } from "@/components/projects/use-project-form"
import { useProjectSection, type ProjectSectionPage } from "@/components/projects/use-project-section"
import { RenameDialog } from "@/components/rename-dialog"
import {
  SettingEditButton,
  SettingProblem,
  SettingRow,
  SettingRows,
  SettingSection,
  SettingValue,
} from "@/components/setting-row"
import { Button } from "@/components/ui/button"
import { Checkbox } from "@/components/ui/checkbox"
import {
  Dialog,
  DialogBody,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { Field } from "@/components/ui/field"
import { Spinner } from "@/components/ui/spinner"
import { Switch } from "@/components/ui/switch"
import { useOverlayFocus } from "@/hooks/use-overlay-focus"
import { i18n } from "@/i18n/i18n"
import { lastInputWasKeyboard } from "@/lib/input-modality"
import {
  locationDirectory,
  locationsChanged,
  mapServerError,
  projectErrorMessage,
  rowsOf,
  sameLocations,
  validateName,
} from "@/lib/location-form"
import { showsDetail, workspaceReason } from "@/lib/workspace"

import { BarePage, LoadError } from "./page-states"

/** The default folders the project has on its devices, by device name. */
const workspacesOf = (project: Project) =>
  new Map(project.locations.flatMap((l) => (l.path === "" && l.workspace ? [[l.device, l.workspace] as const] : [])))

/** The directory default locations resolve to, as the server says when it has. */
const defaultDirectory = (project: Project) =>
  project.locations.find((l) => l.path === "")?.effectivePath || defaultPath(project.projectId)

export function ProjectSettingsPage() {
  const { t } = useTranslation()
  const { projectId } = useParams()
  const projects = useProjects()

  if (projects.isError && !projects.data) return <LoadError onRetry={() => void projects.refetch()} />
  if (!projects.data) return <BarePage />
  const project = projects.data.find((p) => p.projectId === projectId)
  if (!project) return <Navigate to="/" replace />

  // The project as the server has it now; undefined once it is gone.
  const reload = async () => {
    const res = await projects.refetch({ throwOnError: true })
    return res.data?.find((p) => p.projectId === project.projectId)
  }

  return (
    <div className="flex h-full min-h-0 flex-col">
      {/* No header bar: the page's title heads its content. */}
      <div className="min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto flex w-full max-w-190 flex-col gap-10 px-4 py-8">
          <PageTitle title={t("projects.projectSettings")} subtitle={project.name} />
          <ProjectSettings
            key={project.projectId}
            project={project}
            otherProjects={projects.data.filter((p) => p.projectId !== project.projectId)}
            reload={reload}
          />
        </div>
      </div>
    </div>
  )
}

/**
 * The project's settings, each part saved on its own: the name, the
 * repository URL, the locations and the setup script in dialogs, the switch
 * at once.
 */
function ProjectSettings({
  project,
  otherProjects,
  reload,
}: {
  project: Project
  otherProjects: Project[]
  reload: () => Promise<Project | undefined>
}) {
  const { t } = useTranslation()
  const page = { project, reload }

  return (
    <>
      <SettingSection id="project-general" title={t("projects.general")}>
        <SettingRows>
          <NameRow project={project} otherProjects={otherProjects} />
          <RepoUrlRow project={project} />
        </SettingRows>
      </SettingSection>
      <SettingSection id="project-sessions" title={t("projects.sessionSettings")}>
        <SettingRows>
          <LocationsRow page={page} otherProjects={otherProjects} />
          <SetupScriptRow page={page} />
          <LedgerRow project={project} />
        </SettingRows>
      </SettingSection>
      <SettingSection id="project-archive-delete" title={t("projects.archiveAndDelete")}>
        <SettingRows>
          <ArchiveRow />
          <DeleteRow project={project} />
        </SettingRows>
      </SettingSection>
    </>
  )
}

/** The project's name, with a pencil that renames it in a dialog. */
function NameRow({ project, otherProjects }: { project: Project; otherProjects: Project[] }) {
  const { t } = useTranslation()
  const update = useUpdateProject()
  const [open, setOpen] = useState(false)
  const { triggerRef, onOpenChange, onCloseAutoFocus } = useOverlayFocus<HTMLButtonElement>()
  const change = (next: boolean) => {
    onOpenChange(next)
    setOpen(next)
  }
  return (
    <SettingRow
      title={t("common.name")}
      description={t("projects.nameDescription")}
      descriptionId="project-name-description"
      control={
        <>
          <SettingValue title={project.name}>{project.name}</SettingValue>
          <SettingEditButton ref={triggerRef} label={t("projects.renameProject")} onClick={() => change(true)} />
          {/* Saved whatever version the project is at: the last name saved stays. */}
          <RenameDialog
            open={open}
            onOpenChange={change}
            current={project.name}
            save={(name) => update.mutateAsync({ projectId: project.projectId, name })}
            onCloseAutoFocus={onCloseAutoFocus}
            check={(raw) => {
              const problem = validateName(raw, otherProjects)
              return problem === undefined ? { ok: true, value: raw.trim() } : { ok: false, problem }
            }}
            failure={(error, name) => {
              const errors = mapServerError(error, { name, repoUrl: "", rows: [] })
              return errors.name ?? errors.form ?? projectErrorMessage(error)
            }}
            title={t("projects.renameProject")}
            description={t("projects.nameDescription")}
            label={t("common.name")}
          />
        </>
      }
    />
  )
}

/** The project's repository URL, with a pencil that changes it in a dialog. */
function RepoUrlRow({ project }: { project: Project }) {
  const { t } = useTranslation()
  const [open, setOpen] = useState(false)
  const { triggerRef, onOpenChange, onCloseAutoFocus } = useOverlayFocus<HTMLButtonElement>()
  const change = (next: boolean) => {
    onOpenChange(next)
    setOpen(next)
  }
  return (
    <SettingRow
      title={t("projects.repoUrl")}
      description={t("projects.repoUrlDescription")}
      descriptionId="project-repo-url-description"
      control={
        <>
          <SettingValue wide title={project.repoUrl || undefined}>
            {project.repoUrl || t("projects.notSet")}
          </SettingValue>
          <SettingEditButton ref={triggerRef} label={t("projects.editRepoUrl")} onClick={() => change(true)} />
          <RepoUrlDialog
            open={open}
            onOpenChange={change}
            project={project}
            onCloseAutoFocus={onCloseAutoFocus}
          />
        </>
      }
    />
  )
}

/** What the page gives each dialog that saves with the project's version. */
type SettingsPage = Omit<ProjectSectionPage, "update">

/**
 * A row whose value is edited in a dialog: the pencil opens it, and each
 * opening mounts the dialog afresh, so it starts from the project as it is then.
 */
function DialogRow({
  title,
  description,
  descriptionId,
  value,
  valueTitle,
  editLabel,
  renderDialog,
}: {
  title: string
  description: string
  descriptionId: string
  value: string
  valueTitle?: string
  editLabel: string
  renderDialog: (props: { onClose: () => void; onCloseAutoFocus: (event: Event) => void }) => ReactNode
}) {
  const [open, setOpen] = useState(false)
  const [openings, setOpenings] = useState(0)
  const { triggerRef, onOpenChange, onCloseAutoFocus } = useOverlayFocus<HTMLButtonElement>()
  const change = (next: boolean) => {
    onOpenChange(next)
    if (next) setOpenings((n) => n + 1)
    setOpen(next)
  }
  return (
    <SettingRow
      title={title}
      description={description}
      descriptionId={descriptionId}
      control={
        <>
          <SettingValue wide title={valueTitle}>
            {value}
          </SettingValue>
          <SettingEditButton ref={triggerRef} label={editLabel} onClick={() => change(true)} />
          <Dialog open={open} onOpenChange={change}>
            <Fragment key={openings}>{renderDialog({ onClose: () => change(false), onCloseAutoFocus })}</Fragment>
          </Dialog>
        </>
      }
    />
  )
}

/** The project's locations: the first one and how many there are, edited in a dialog. */
function LocationsRow({ page, otherProjects }: { page: SettingsPage; otherProjects: Project[] }) {
  const { t } = useTranslation()
  const [first, ...rest] = page.project.locations
  const name = (l: ProjectLocation) => `${l.device}:${locationDirectory(l)}`
  const value =
    first === undefined
      ? t("projects.notSet")
      : rest.length === 0
        ? name(first)
        : t("projects.locationsMore", { first: name(first), more: rest.length, count: rest.length + 1 })
  return (
    <DialogRow
      title={t("projects.locations")}
      description={t("projects.locationsDescription")}
      descriptionId="project-locations-description"
      value={value}
      valueTitle={first === undefined ? undefined : page.project.locations.map(name).join("\n")}
      editLabel={t("projects.editLocations")}
      renderDialog={(props) => <LocationsDialog page={page} otherProjects={otherProjects} {...props} />}
    />
  )
}

/** The locations, edited in a dialog and saved with the project's version. */
function LocationsDialog({
  page,
  otherProjects,
  onClose,
  onCloseAutoFocus,
}: {
  page: SettingsPage
  otherProjects: Project[]
  onClose: () => void
  onCloseAutoFocus: (event: Event) => void
}) {
  const { t } = useTranslation()
  const { project } = page
  const devices = useDevices()
  const update = useUpdateProject()
  const [base, setBase] = useState(project)
  const form = useLocationsForm({
    initial: () => rowsOf(project),
    devices: devices.data,
    saved: base.locations,
  })
  const section = useProjectSection({
    page: { ...page, update },
    base,
    setBase,
    differs: (p) => locationsChanged(p.locations, form.rows, devices.data),
    same: (a, b) => sameLocations(a.locations, b.locations),
    load: (p) => form.reset(rowsOf(p, form.rows)),
    clearErrors: form.clearErrors,
  })
  const directory = defaultDirectory(project)
  return (
    <ProjectSectionDialog
      section={section}
      title={t("projects.editLocations")}
      description={t("projects.locationsDescription")}
      onSubmit={() => {
        const locations = form.submit()
        if (locations) section.save({ locations }, form.serverError, onClose)
      }}
      onClose={onClose}
      onCloseAutoFocus={onCloseAutoFocus}
      problem={form.errors.form}
    >
      <LocationEditor
        rows={form.rows}
        devices={devices.data}
        errors={form.errors.rows}
        busy={section.busy}
        defaultPath={directory}
        defaultPathHint={t("projects.defaultPathHint", { path: directory })}
        onChange={form.setRows}
        onTouch={(key, field) => form.touch(`${key}.${field}`)}
        workspaces={workspacesOf(project)}
        otherProjects={otherProjects}
      />
    </ProjectSectionDialog>
  )
}

/** Lines in a script, not counting the line break that ends the last one. */
const lineCount = (script: string) => script.replace(/\n$/, "").split("\n").length

/** The worktree setup script: how long it is, edited in a dialog. */
function SetupScriptRow({ page }: { page: SettingsPage }) {
  const { t } = useTranslation()
  const script = page.project.setupScript
  return (
    <DialogRow
      title={t("projects.setupScript.title")}
      description={t("projects.setupScript.rowDescription")}
      descriptionId="project-setup-script-row-description"
      value={script === "" ? t("projects.notSet") : t("projects.setupScript.lines", { count: lineCount(script) })}
      editLabel={t("projects.setupScript.edit")}
      renderDialog={(props) => <SetupScriptDialog page={page} {...props} />}
    />
  )
}

/** What the wrapper around the setup script exports (docs/devices.md). */
const SCRIPT_VARIABLES = [
  { name: "CIRCUS_WORKTREE", meaning: "projects.setupScript.worktreeVariable" },
  { name: "CIRCUS_PROJECT_DIR", meaning: "projects.setupScript.projectDirVariable" },
] as const

/** The environment variables a setup script gets, each with a button that copies its name; on a phone, what it is goes under it. */
function ScriptVariables() {
  const { t } = useTranslation()
  return (
    <table className="block w-full sm:table">
      <caption className="block pb-2 text-left sm:table-caption">{t("projects.setupScript.variables")}</caption>
      <tbody className="block border-t sm:table-row-group">
        {SCRIPT_VARIABLES.map(({ name, meaning }) => (
          <tr key={name} className="block border-b py-1.5 sm:table-row">
            <th scope="row" className="block text-left font-normal sm:table-cell sm:w-px sm:py-1.5 sm:pr-6 sm:align-top">
              <span className="flex items-center gap-1">
                <code className="font-mono whitespace-nowrap select-text">{name}</code>
                <CopyButton text={name} label={t("common.copyNamed", { name })} />
              </span>
            </th>
            <td className="block text-muted-foreground sm:table-cell sm:py-2 sm:align-top">{t(meaning)}</td>
          </tr>
        ))}
      </tbody>
    </table>
  )
}

/** The worktree setup script, edited in a dialog and saved with the project's version. */
function SetupScriptDialog({
  page,
  onClose,
  onCloseAutoFocus,
}: {
  page: SettingsPage
  onClose: () => void
  onCloseAutoFocus: (event: Event) => void
}) {
  const { t } = useTranslation()
  const { project } = page
  const update = useUpdateProject()
  const [base, setBase] = useState(project)
  const [script, setScript] = useState(project.setupScript)
  // A refusal of the script, shown until the next edit.
  const [problem, setProblem] = useState<string | null>(null)
  const section = useProjectSection({
    page: { ...page, update },
    base,
    setBase,
    differs: (p) => script !== p.setupScript,
    same: (a, b) => a.setupScript === b.setupScript,
    load: (p) => {
      setScript(p.setupScript)
      setProblem(null)
    },
    clearErrors: () => setProblem(null),
  })
  const submit = () => {
    const checked = checkSetupScript(script)
    setProblem(checked.ok ? null : checked.problem)
    if (!checked.ok) return
    section.save(
      { setupScript: script },
      (error) =>
        setProblem(
          isApiError(error, "invalid_argument") && error.field === "setup_script"
            ? error.message
            : projectErrorMessage(error),
        ),
      onClose,
    )
  }

  const bytes = new TextEncoder().encode(script).length
  const over = bytes > MAX_SETUP_SCRIPT_BYTES
  const kib = (n: number) => (n / 1024).toFixed(n === 0 || n % 1024 === 0 ? 0 : 1)
  return (
    <ProjectSectionDialog
      section={section}
      title={t("projects.setupScript.edit")}
      description={t("projects.setupScript.description")}
      onSubmit={submit}
      onClose={onClose}
      onOpenAutoFocus={focusEditorOnOpen}
      onCloseAutoFocus={onCloseAutoFocus}
      problem={problem}
      keepsSize
    >
      <ScriptVariables />
      <Field className="min-h-0">
        <CodeEditor
          id="project-setup-script"
          language="shell"
          value={script}
          readOnly={section.busy}
          autoFocus
          minLines={8}
          maxHeight="50vh"
          placeholder={t("projects.setupScript.placeholder")}
          aria-label={t("projects.setupScript.title")}
          aria-busy={section.busy}
          aria-invalid={problem !== null || over}
          aria-describedby="project-setup-script-size"
          onChange={(value) => {
            setScript(value)
            setProblem(null)
          }}
        />
        <p
          id="project-setup-script-size"
          className={over ? "text-xs text-destructive tabular-nums" : "text-xs text-muted-foreground tabular-nums"}
        >
          {over
            ? t("projects.setupScript.sizeOver", { used: bytes, max: MAX_SETUP_SCRIPT_BYTES, over: bytes - MAX_SETUP_SCRIPT_BYTES })
            : t("projects.setupScript.size", { used: kib(bytes), max: kib(MAX_SETUP_SCRIPT_BYTES) })}
        </p>
      </Field>
    </ProjectSectionDialog>
  )
}

/** Saved at once, whatever version the project is at. The switch keeps focus while saving. */
function LedgerRow({ project }: { project: Project }) {
  const { t } = useTranslation()
  const change = useUpdateProject()
  const pending = change.isPending
  const checked = pending ? change.variables.ledgerAndIssues === true : project.ledgerAndIssues
  const id = "project-ledger-and-issues"
  return (
    <SettingRow
      title={<label htmlFor={id}>{t("projects.ledgerAndIssues")}</label>}
      description={t("projects.ledgerAndIssuesDescription")}
      descriptionId={`${id}-description`}
      busy={pending}
      control={
        <Switch
          id={id}
          checked={checked}
          aria-busy={pending || undefined}
          aria-describedby={`${id}-description`}
          className="aria-busy:cursor-progress aria-busy:opacity-70"
          onCheckedChange={(on) => {
            if (!pending) change.mutate({ projectId: project.projectId, ledgerAndIssues: on })
          }}
        />
      }
      problem={
        change.isError && (
          <SettingProblem>
            {t(change.variables.ledgerAndIssues ? "projects.ledgerAndIssuesOnFailed" : "projects.ledgerAndIssuesOffFailed", {
              error: projectErrorMessage(change.error),
            })}
          </SettingProblem>
        )
      }
    />
  )
}

/** Archiving a project: not there yet, so its button does nothing. */
function ArchiveRow() {
  const { t } = useTranslation()
  return (
    <SettingRow
      title={t("projects.archiveProject")}
      description={t("projects.archiveDescription")}
      descriptionId="project-archive-description"
      control={
        <Button type="button" variant="outline" aria-describedby="project-archive-description">
          {t("projects.archive")}
        </Button>
      }
    />
  )
}

/** What happened to a folder the deletion was asked to remove, when it wasn't removed. */
function removalLine(projectId: string, r: WorkspaceRemoval): NoticeLine | null {
  const path = r.path || defaultPath(projectId)
  if (r.outcome === "kept") return { text: i18n.t("projects.folderKept", { path, device: r.device }) }
  if (r.outcome !== "failed") return null
  const reason = workspaceReason(r.error, { device: r.device, detail: r.errorDetail })
  return {
    text: i18n.t("projects.folderNotDeleted", { path, device: r.device, reason }),
    ...(showsDetail(r) ? { detail: r.errorDetail } : {}),
  }
}

function DeleteRow({ project }: { project: Project }) {
  const { t } = useTranslation()
  const navigate = useNavigate()
  const remove = useDeleteProject()
  const showNotice = useShowNotice()
  const [open, setOpen] = useState(false)
  // Devices whose folder is to be deleted too; none until ticked.
  const [ticked, setTicked] = useState<ReadonlySet<string>>(new Set())
  const devices = useDevices({ live: open })
  const focus = useOverlayFocus()

  // Ready default folders: deletable with the project while their device
  // is online; otherwise they stay on it, which the dialog says. A folder
  // that isn't ready was perhaps never created, so nothing is said of it.
  const online = (device: string) => devices.data?.find((d) => d.name === device)?.online
  const folders = project.locations.flatMap((l) =>
    l.path === "" && l.workspace?.state === "ready" && !l.deviceRevoked
      ? [{ device: l.device, workspace: l.workspace }]
      : [],
  )
  const removable = folders.filter((f) => online(f.device) === true)
  const staying = folders.filter((f) => online(f.device) === false)

  // A device that goes offline while the dialog is open leaves its tick
  // behind (it isn't sent, and isn't ticked again should it come back);
  // its line says the folder stays instead.
  const removableKey = removable.map((f) => f.device).join("\n")
  const [shownKey, setShownKey] = useState(removableKey)
  if (shownKey !== removableKey) {
    setShownKey(removableKey)
    const still = new Set(removable.map((f) => f.device))
    if ([...ticked].some((d) => !still.has(d))) setTicked(new Set([...ticked].filter((d) => still.has(d))))
  }
  // If its checkbox had focus, focus goes to the next one, or Delete
  // (checked after every render: it is about elements that just went).
  const checkboxes = useRef(new Map<string, HTMLButtonElement>())
  const deleteButton = useRef<HTMLButtonElement>(null)
  const focused = useRef<string | null>(null)
  useEffect(() => {
    const lost = focused.current
    if (lost === null || checkboxes.current.has(lost)) return
    focused.current = null
    const active = document.activeElement
    if (active && active !== document.body && !active.matches('[role="dialog"]')) return
    const next = [...checkboxes.current.values()][0] ?? deleteButton.current
    next?.focus({ focusVisible: lastInputWasKeyboard() } as FocusOptions)
  })

  const change = (next: boolean) => {
    focus.onOpenChange(next)
    if (next) {
      remove.reset()
      setTicked(new Set())
    }
    setOpen(next)
  }

  const tick = (device: string, on: boolean) =>
    setTicked((set) => {
      const next = new Set(set)
      if (on) next.add(device)
      else next.delete(device)
      return next
    })

  const confirm = () =>
    remove.mutate(
      {
        projectId: project.projectId,
        removeWorkspacesOn: removable.map((f) => f.device).filter((d) => ticked.has(d)),
      },
      {
        onSuccess: ({ workspaceRemovals }) => {
          if (workspaceRemovals.some((r) => removalLine(project.projectId, r) !== null)) {
            const name = project.name
            showNotice({
              // Made when shown, in the language of the moment.
              content: () => ({
                title: i18n.t("projects.deleted", { name }),
                lines: workspaceRemovals.flatMap((r) => removalLine(project.projectId, r) ?? []),
              }),
            })
          }
          void navigate("/", { replace: true })
        },
      },
    )

  const error = remove.error && projectErrorMessage(remove.error)

  return (
    <SettingRow
      title={t("projects.deleteProject")}
      description={t("projects.deleteDescription")}
      descriptionId="project-delete-description"
      control={
        <>
          <Button
            type="button"
            variant="outline"
            aria-describedby="project-delete-description"
            className="border-destructive/40 text-destructive hover:bg-destructive/10 hover:text-destructive dark:border-destructive/40 dark:hover:bg-destructive/15"
            onClick={() => change(true)}
          >
            {t("common.delete")}
          </Button>
          <Dialog open={open} onOpenChange={change}>
            <DialogContent showCloseButton={false} onCloseAutoFocus={focus.onCloseAutoFocus}>
              <DialogHeader>
                <DialogTitle>{t("projects.deleteTitle", { name: project.name })}</DialogTitle>
                <DialogDescription>{t("projects.deleteAllData")}</DialogDescription>
              </DialogHeader>
              <DialogBody>
                {folders.length > 0 && devices.data === undefined && (
                  // Which folders can go depends on which devices are online.
                  <p role="status" className="flex items-center gap-2.5 text-muted-foreground">
                    {devices.isError ? (
                      t("projects.devicesUnknown")
                    ) : (
                      <>
                        <Spinner aria-hidden />
                        {t("projects.checkingDevices")}
                      </>
                    )}
                  </p>
                )}
                {(removable.length > 0 || staying.length > 0) && (
                  <div className="flex flex-col gap-2.5">
                    {removable.map((f) => (
                      <label key={f.device} className="flex cursor-default items-start gap-2.5">
                        <Checkbox
                          ref={(el) => {
                            if (el) checkboxes.current.set(f.device, el)
                            else checkboxes.current.delete(f.device)
                          }}
                          onFocus={() => (focused.current = f.device)}
                          className="mt-0.5"
                          checked={ticked.has(f.device)}
                          disabled={remove.isPending}
                          onCheckedChange={(checked) => tick(f.device, checked === true)}
                        />
                        <span className="min-w-0 [overflow-wrap:anywhere]">
                          {t("projects.alsoDeleteFolder", { path: f.workspace.path, device: f.device })}
                        </span>
                      </label>
                    ))}
                    {staying.map((f) => (
                      <p key={f.device} className="flex items-start gap-2.5 text-muted-foreground">
                        <MonitorOffIcon className="mt-0.5 size-4 shrink-0" aria-hidden />
                        <span className="min-w-0 [overflow-wrap:anywhere]">
                          {t("projects.folderStaysOffline", { path: f.workspace.path, device: f.device })}
                        </span>
                      </p>
                    ))}
                  </div>
                )}
                {error && (
                  <p role="alert" className="text-sm text-destructive">
                    {error}
                  </p>
                )}
              </DialogBody>
              <DialogFooter>
                <DialogClose asChild>
                  <Button variant="outline">{t("common.cancel")}</Button>
                </DialogClose>
                <Button ref={deleteButton} variant="destructive" disabled={remove.isPending} onClick={confirm}>
                  {remove.isPending && <Spinner aria-label={t("projects.deleting")} />}
                  {t("common.delete")}
                </Button>
              </DialogFooter>
            </DialogContent>
          </Dialog>
        </>
      }
    />
  )
}
