import { useQueryClient } from "@tanstack/react-query"
import { BookOpenIcon, BotOffIcon, FolderIcon, SettingsIcon, WifiOffIcon } from "lucide-react"
import { useEffect, useRef, useState } from "react"
import { Trans, useTranslation } from "react-i18next"
import { Link, Navigate, useLocation, useNavigate, useParams } from "react-router"

import { isApiError } from "@/api/errors"
import { useCreateSession, useDevices, useProjects, useSessionList, useWorkers } from "@/api/hooks"
import { queryKeys } from "@/api/query-client"
import type { Device, Location, Project, ProjectLocation, SessionSummary } from "@/api/types"
import { InfoTip } from "@/components/info-tip"
import { PageHeader } from "@/components/page-header"
import { ModelPanel, ModelsLoadFailed } from "@/components/session/model-panel"
import { NewSessionPermissionPicker } from "@/components/session/permission-mode"
import { SessionPrompt } from "@/components/session/session-prompt"
import { StatusDot, WorkspaceMark } from "@/components/status-dot"
import { Button } from "@/components/ui/button"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import { useAvailableModels, useModelSelection } from "@/hooks/use-models"
import { useOverlayFocus } from "@/hooks/use-overlay-focus"
import { i18n } from "@/i18n/i18n"
import { locationDirectory, pickLocation, projectErrorMessage } from "@/lib/location-form"
import { DEFAULT_PERMISSION_MODE, type PermissionMode } from "@/lib/permission-mode"
import { localWorker, runsAgent } from "@/lib/agents"
import { effectiveModel } from "@/lib/models"
import { queueReasonText } from "@/lib/queue-reason"
import { formatRelative } from "@/lib/time"
import { sessionTitle } from "@/lib/title"
import { ledgerPath, newSessionLocation, projectSettingsPath, sessionPath } from "@/lib/tree"
import { cn } from "@/lib/utils"
import { projectDraftKey } from "@/state/composer-drafts"
import { useOutbox } from "@/state/outbox-context"
import { forgetStartKey, startKey } from "@/state/start-keys"

import { BarePage, LoadError } from "./page-states"

/** A project's page: start a session in one of its locations, or open one. */
export function ProjectPage() {
  const { projectId } = useParams()
  const projects = useProjects()

  if (projects.isError && !projects.data) return <LoadError onRetry={() => void projects.refetch()} />
  if (!projects.data) return <BarePage />
  const project = projects.data.find((p) => p.projectId === projectId)
  if (!project) return <Navigate to="/" replace />
  return <ProjectHome key={project.projectId} project={project} />
}

function ProjectHome({ project }: { project: Project }) {
  const { t } = useTranslation()
  const navigate = useNavigate()
  const queryClient = useQueryClient()
  const devices = useDevices()
  const sessions = useSessionList(project.projectId)
  const createSession = useCreateSession()
  const outbox = useOutbox()
  const [permissionMode, setPermissionMode] = useState<PermissionMode>(DEFAULT_PERMISSION_MODE)
  // The chosen location, remembered by value: the project can change under
  // us (another tab removes or reorders locations), so the index is derived.
  // -1 when no location can be used. A page opened for a new session in a
  // given location (a read-only session's New session) starts with it.
  const navigationState: unknown = useLocation().state
  const [chosen, setChosen] = useState<Location | null>(() => newSessionLocation(navigationState))
  const locationIndex = pickLocation(project, chosen)
  const noLocation =
    locationIndex >= 0
      ? null
      : project.locations.length === 0
        ? "projects.noLocationsNotice"
        : "projects.allRevokedNotice"
  // Kept as the error itself; its message is chosen at render time.
  const [error, setError] = useState<unknown>(null)
  // The agent, model and effort: the latest choice, in this browser. A
  // model the location's workers no longer offer gives way to the first
  // one they do.
  const [selection, setSelection] = useModelSelection()
  const available = useAvailableModels(project.locations.at(locationIndex)?.device ?? "", selection.agent)
  const models = available.models
  const model = effectiveModel(selection.model, models ?? [])
  const modelBlocked = available.failed
    ? t("models.loadFailed")
    : models === undefined
      ? t("common.loading")
      : model === ""
        ? t("models.noModelsReason")
        : null

  // Set synchronously when a submit starts, so a second Enter can't start
  // another session. Released on failure.
  const inFlight = useRef(false)
  const [starting, setStarting] = useState(false)
  const mounted = useRef(true)
  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])

  const start = async (text: string) => {
    if (inFlight.current) throw new Error("already starting a session")
    const location = project.locations.at(locationIndex)
    if (locationIndex < 0 || !location) throw new Error("no location to start a session in")
    if (model === "") throw new Error("no model to start a session with")
    inFlight.current = true
    setStarting(true)
    setError(null)
    const config = { model, effort: selection.effort, permissionMode }
    try {
      const session = await createSession.mutateAsync({
        projectId: project.projectId,
        locationIndex,
        clientRequestId: startKey(project.projectId, locationIndex, location, config),
        ...config,
      })
      forgetStartKey(project.projectId)
      // Once the session exists, the message belongs to it: its page shows
      // it sending and, if sending fails, failed with a retry; no other
      // session is created for it.
      outbox.send(session.sessionId, text).catch(() => {})
      // Don't pull the user back if they moved on while this was running.
      if (mounted.current) void navigate(sessionPath(session))
      else inFlight.current = false
    } catch (e) {
      inFlight.current = false
      setStarting(false)
      setError(e)
      // The key was taken by another request (which this page never sends):
      // the next try starts afresh.
      if (isApiError(e, "already_exists")) forgetStartKey(project.projectId)
      // The location is gone on the server: refresh the project's locations.
      if (locationGone(e)) {
        void queryClient.invalidateQueries({ queryKey: queryKeys.projects })
      }
      // The model is no longer offered: refresh what the list is made of.
      if (modelGone(e)) {
        void queryClient.invalidateQueries({ queryKey: queryKeys.modelProviders })
        void queryClient.invalidateQueries({ queryKey: queryKeys.workers })
      }
      throw e
    }
  }

  return (
    <div className="flex h-full min-h-0 flex-col">
      <PageHeader
        actions={
          <div className="flex items-center gap-1">
            {project.ledgerEnabled && (
              <Button variant="ghost" size="icon-sm" asChild>
                <Link to={ledgerPath(project.projectId)} aria-label={t("ledger.title")} title={t("ledger.title")}>
                  <BookOpenIcon />
                </Link>
              </Button>
            )}
            <Button variant="ghost" size="icon-sm" asChild>
              <Link to={projectSettingsPath(project.projectId)} aria-label={t("projects.projectSettings")}>
                <SettingsIcon />
              </Link>
            </Button>
          </div>
        }
      >
        <h1 className="max-w-[65%] min-w-0 shrink-0 truncate font-medium">{project.name}</h1>
        {project.repoUrl && <RepoUrl url={project.repoUrl} />}
      </PageHeader>

      <div className="min-h-0 flex-1 overflow-y-auto">
        <section className="mx-auto flex w-full max-w-3xl flex-col gap-2 px-4 pt-6 pb-8">
          <h2 className="px-2 text-xs font-medium text-muted-foreground">{t("projects.sessions")}</h2>
          <SessionList sessions={sessions.data} failed={sessions.isError && !sessions.data} />
        </section>
      </div>

      {/* Where a session's composer sits, with the new session's options above it. */}
      <section
        className="mx-auto flex w-full max-w-3xl shrink-0 flex-col gap-2 px-4 pb-4"
        aria-label={t("projects.newSession")}
      >
        {noLocation ? (
          <p className="px-2 text-sm text-muted-foreground">
            <Trans
              i18nKey={noLocation}
              components={{
                settings: (
                  <Link
                    to={projectSettingsPath(project.projectId)}
                    className="rounded-sm text-foreground underline underline-offset-4 outline-none hover:text-primary focus-visible:ring-2 focus-visible:ring-ring/50"
                  />
                ),
              }}
            />
          </p>
        ) : (
          <>
            {/* A single location has nothing to choose: sessions just run there. */}
            {project.locations.length > 1 && (
              <div className="flex min-w-0">
                <LocationPicker
                  project={project}
                  devices={devices.data}
                  value={locationIndex}
                  disabled={starting}
                  onChange={(i) => setChosen(project.locations[i])}
                />
              </div>
            )}
            {project.locations.length === 1 && (
              <OfflineLocationNotice device={project.locations[0]!.device} devices={devices.data} />
            )}
            <NoAgentNotice device={project.locations[locationIndex]!.device} />
          </>
        )}
        {error !== null && (
          <p role="alert" className="text-sm text-destructive">
            {startErrorMessage(error)}
          </p>
        )}
        <SessionPrompt
          placeholder={t("projects.startPlaceholder")}
          pending={starting}
          pendingLabel={t("projects.creatingSession")}
          disabledReason={noLocation && t("projects.noUsableLocation")}
          sendDisabledReason={modelBlocked}
          onSend={start}
          draftKey={projectDraftKey(project.projectId)}
          tools={
            !noLocation &&
            (available.failed ? (
              <ModelsLoadFailed onRetry={available.retry} />
            ) : (
              models !== undefined && (
                <ModelPanel
                  agent={selection.agent}
                  model={model}
                  effort={selection.effort}
                  models={models}
                  disabledReason={starting ? t("projects.creatingSession") : null}
                  onModelChange={(next) => setSelection({ ...selection, model: next })}
                  // A model the list fell back to is the one stored with the effort.
                  onEffortChange={(next) => setSelection({ ...selection, model, effort: next })}
                  onAgentChange={(next) => setSelection({ ...selection, agent: next })}
                />
              )
            ))
          }
          actions={
            !noLocation && (
              <NewSessionPermissionPicker value={permissionMode} disabled={starting} onChange={setPermissionMode} />
            )
          }
        />
      </section>
    </div>
  )
}

/**
 * Says that the device of a project's only location is offline: no
 * location shows above the composer then, so nothing else would. A new
 * session there waits for it.
 */
function OfflineLocationNotice({ device, devices }: { device: string; devices: Device[] | undefined }) {
  const { t } = useTranslation()
  if (devices?.find((d) => d.name === device)?.online !== false) return null
  return (
    <p role="status" className="flex items-start gap-2 px-2 text-xs text-muted-foreground">
      <WifiOffIcon className="mt-px size-3.5 shrink-0" aria-hidden />
      <span className="min-w-0">{t("projects.locationOfflineNotice", { device })}</span>
    </p>
  )
}

/**
 * Says, before a session is created in a location on `device`, that no
 * worker can run it: the worker on the device's machine, to which the
 * session is pinned, lacks Claude Code; or, with no such worker, none of
 * the user's workers has it (or there is no worker). Creating the session
 * is still allowed; it waits until a worker can take it.
 */
function NoAgentNotice({ device }: { device: string }) {
  const workers = useWorkers()
  if (!workers.data) return null
  const pinned = localWorker(workers.data, device)
  if (pinned ? runsAgent(pinned) : workers.data.some((w) => runsAgent(w))) return null
  // Worker and device are usually both named after the host: name the worker only when it differs.
  const message = pinned
    ? pinned.name === device
      ? "projects.noAgentLocalNotice"
      : "projects.noAgentLocalNamedNotice"
    : workers.data.length === 0
      ? "projects.noWorkersNotice"
      : "projects.noAgentNotice"
  return (
    <p role="status" className="flex items-start gap-2 px-2 text-xs text-muted-foreground">
      <BotOffIcon className="mt-px size-3.5 shrink-0" aria-hidden />
      <span className="min-w-0">
        <Trans
          i18nKey={message}
          values={pinned ? { worker: pinned.name, device } : undefined}
          components={{
            devices: (
              <Link
                to="/devices"
                className="rounded-sm text-foreground underline underline-offset-4 outline-none hover:text-primary focus-visible:ring-2 focus-visible:ring-ring/50"
              />
            ),
          }}
        />
      </span>
    </p>
  )
}

/** The server no longer has the chosen location (or the project changed under it). */
const locationGone = (error: unknown) =>
  isApiError(error) && (error.field === "location_index" || error.field === "last_used_location")

/** The model asked for is no longer one a provider offers. */
const modelGone = (error: unknown) => isApiError(error) && error.field === "config.model"

/** Why starting a session failed, as one line. */
function startErrorMessage(error: unknown): string {
  if (locationGone(error)) return i18n.t("projects.locationGone")
  if (modelGone(error)) return i18n.t("models.modelGone")
  // The key was used for another request; the page never does that.
  if (isApiError(error, "already_exists")) return i18n.t("projects.startConflict")
  return projectErrorMessage(error)
}

/** The repository URL, subtle and truncated; the full value on hover or focus. */
function RepoUrl({ url }: { url: string }) {
  const className =
    "min-w-0 truncate rounded-sm font-mono text-xs text-muted-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
  const full = <span className="break-all font-mono">{url}</span>
  if (/^https?:\/\//.test(url)) {
    return (
      <Tooltip>
        <TooltipTrigger asChild>
          <a href={url} target="_blank" rel="noreferrer noopener" className={cn(className, "hover:text-foreground hover:underline")}>
            {url}
          </a>
        </TooltipTrigger>
        <TooltipContent className="max-w-md">{full}</TooltipContent>
      </Tooltip>
    )
  }
  return (
    <InfoTip content={full} contentClassName="max-w-md">
      <span tabIndex={0} className={cn(className, "cursor-default")}>
        {url}
      </span>
    </InfoTip>
  )
}

const locationKey = (l: Location) => `${l.device}\n${l.path}`

function LocationPicker({
  project,
  devices,
  value,
  disabled,
  onChange,
}: {
  project: Project
  devices: Device[] | undefined
  value: number
  disabled: boolean
  onChange: (index: number) => void
}) {
  const { t } = useTranslation()
  const { triggerRef, onOpenChange, onCloseAutoFocus } = useOverlayFocus<HTMLButtonElement>()
  const offline = (device: string) => devices?.find((d) => d.name === device)?.online === false
  const current = project.locations[value]

  const mark = (text: string, alarming = false) => (
    <span className={cn("shrink-0", alarming ? "text-destructive" : "text-muted-foreground")}>{text}</span>
  )
  const content = (l: ProjectLocation) => (
    <span className="flex min-w-0 items-center gap-2">
      <FolderIcon className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
      <span className={cn("truncate font-mono", l.deviceRevoked && "line-through decoration-muted-foreground/60")}>
        {`${l.device}:${locationDirectory(l)}`}
      </span>
      {l.path === "" && mark(t("projects.defaultPathMark"))}
      {l.deviceRevoked && mark(t("projects.deviceRemoved"), true)}
      {!l.deviceRevoked && offline(l.device) && mark(t("common.offline"))}
    </span>
  )

  return (
    <Select
      value={String(value)}
      onValueChange={(v) => onChange(Number(v))}
      onOpenChange={onOpenChange}
      disabled={disabled}
    >
      <SelectTrigger
        ref={triggerRef}
        size="sm"
        aria-label={t("projects.location")}
        className="max-w-full border-transparent bg-transparent px-2 text-xs text-muted-foreground shadow-none hover:bg-muted hover:text-foreground dark:bg-transparent dark:hover:bg-muted/50"
      >
        <SelectValue>{current && content(current)}</SelectValue>
      </SelectTrigger>
      <SelectContent position="popper" align="start" onCloseAutoFocus={onCloseAutoFocus}>
        {project.locations.map((l, i) => (
          <SelectItem key={locationKey(l)} value={String(i)} disabled={l.deviceRevoked} className="text-xs">
            {content(l)}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  )
}

function SessionList({ sessions, failed }: { sessions: SessionSummary[] | undefined; failed: boolean }) {
  const { t } = useTranslation()
  /** The state, and why a queued session waits. */
  const stateTitle = (s: SessionSummary) => {
    const state = t(`status.${s.state}`)
    if (s.state !== "queued" || s.queueReason === "unspecified") return state
    return t("session.queue.stateWithReason", { state, reason: queueReasonText(s.queueReason) })
  }
  const note = (text: string) => <p className="px-2 text-sm text-muted-foreground">{text}</p>
  if (failed) return note(t("projects.sessionsLoadFailed"))
  if (!sessions) return null
  if (sessions.length === 0) return note(t("projects.noSessions"))
  const sorted = [...sessions].sort((a, b) => b.lastActivityAtUnixMs - a.lastActivityAtUnixMs)
  return (
    <ul className="flex flex-col">
      {sorted.map((s) => (
        <li key={s.sessionId}>
          <Link
            to={sessionPath(s)}
            className="flex min-w-0 items-center gap-3 rounded-md px-2 py-2 text-sm outline-none hover:bg-foreground/5 focus-visible:ring-2 focus-visible:ring-ring/50"
          >
            <span className="flex w-3 justify-center" title={stateTitle(s)}>
              <StatusDot state={s.state} />
            </span>
            <span className="min-w-0 flex-1 truncate">{sessionTitle(s.title)}</span>
            <WorkspaceMark workspace={s.workspace} state={s.state} />
            <time
              dateTime={new Date(s.lastActivityAtUnixMs).toISOString()}
              className="w-14 shrink-0 text-right text-xs whitespace-nowrap text-muted-foreground tabular-nums"
            >
              {formatRelative(s.lastActivityAtUnixMs)}
            </time>
          </Link>
        </li>
      ))}
    </ul>
  )
}
