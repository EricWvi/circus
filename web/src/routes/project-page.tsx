import { useQueryClient } from "@tanstack/react-query"
import { BookOpenIcon, BotOffIcon, BrainIcon, CircleDotIcon, FolderIcon, SettingsIcon, WifiOffIcon } from "lucide-react"
import { useEffect, useRef, useState, type ReactNode } from "react"
import { Trans, useTranslation } from "react-i18next"
import { Link, Navigate, useLocation, useNavigate, useParams } from "react-router"

import { isApiError } from "@/api/errors"
import { useCreateSession, useDevices, useProjects, useSessionList, useWorkers } from "@/api/hooks"
import { queryKeys } from "@/api/query-client"
import type { AgentKind, Device, Location, MessageAttachment, Project, ProjectLocation } from "@/api/types"
import { InfoTip } from "@/components/info-tip"
import { PageHeader } from "@/components/page-header"
import { ProjectSessions } from "@/components/projects/project-sessions"
import { ModelPanel, ModelsLoadFailed } from "@/components/session/model-panel"
import { FastToggle, PermissionModePicker } from "@/components/session/permission-mode"
import { OrchestratorCheckbox } from "@/components/session/orchestrator-checkbox"
import { SessionPrompt } from "@/components/session/session-prompt"
import { Button } from "@/components/ui/button"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import { useModelSelection, useNewSessionModels } from "@/hooks/use-models"
import { useOverlayFocus } from "@/hooks/use-overlay-focus"
import { i18n } from "@/i18n/i18n"
import { locationDirectory, pickLocation, projectErrorMessage } from "@/lib/location-form"
import { DEFAULT_CODEX_PERMISSION_MODE, DEFAULT_PERMISSION_MODE } from "@/lib/permission-mode"
import { localWorker, runsAgent } from "@/lib/agents"
import { effectiveModel, effortsFor, keptEffort, type NoModelsReason } from "@/lib/models"
import { issuesPath, ledgerPath, memoryPath, newSessionLocation, projectSettingsPath, sessionPath } from "@/lib/tree"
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
  // Each kind's permission mode, kept apart: the model chosen decides which applies.
  const [claudeMode, setClaudeMode] = useState<string>(DEFAULT_PERMISSION_MODE)
  const [codexMode, setCodexMode] = useState<string>(DEFAULT_CODEX_PERMISSION_MODE)
  // Fast mode, for either kind.
  const [fast, setFast] = useState(false)
  // Not remembered: every visit starts an orchestrator unless unchecked.
  const [orchestrator, setOrchestrator] = useState(true)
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
  // The model and effort: the latest choice, in this browser. A model the
  // location's workers no longer offer gives way to the first one they do.
  // The models are of every agent kind; the chosen one's kind is the
  // session's, and decides the permission modes shown and what fast mode means.
  const [selection, setSelection] = useModelSelection()
  const available = useNewSessionModels(project.locations.at(locationIndex)?.device ?? "")
  const models = available.models
  const model = effectiveModel(selection.model, models ?? [])
  const offeredModel = models?.find((m) => m.modelId === model)
  const agent: AgentKind = offeredModel?.agent ?? selection.agent
  // An effort the model doesn't take (one of the other kind's) is the default.
  const effort = keptEffort(selection.effort, effortsFor(agent, offeredModel))
  const permissionMode = agent === "codex" ? codexMode : claudeMode
  // Without a model nothing starts, whatever the reason (the server would
  // take one and queue the session, but there is none to send).
  const modelBlocked = available.failed
    ? t("models.loadFailed")
    : models === undefined
      ? t("common.loading")
      : model === ""
        ? t(noModelsReasonKeys[available.reason ?? "setup"])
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

  const start = async (text: string, attachments: MessageAttachment[]) => {
    if (inFlight.current) throw new Error("already starting a session")
    const location = project.locations.at(locationIndex)
    if (locationIndex < 0 || !location) throw new Error("no location to start a session in")
    if (model === "") throw new Error("no model to start a session with")
    inFlight.current = true
    setStarting(true)
    setError(null)
    const config = { model, effort, permissionMode, fast, orchestrator }
    try {
      const session = await createSession.mutateAsync({
        projectId: project.projectId,
        locationIndex,
        clientRequestId: startKey(project.projectId, locationIndex, location, config),
        // The server derives the session's kind from the model.
        model,
        effort,
        permissionMode,
        ...(config.fast ? { fast: true } : {}),
        orchestrator,
      })
      forgetStartKey(project.projectId)
      // Once the session exists, the message belongs to it: its page shows
      // it sending and, if sending fails, failed with a retry; no other
      // session is created for it.
      // Its first message takes the pending attachments.
      outbox.send(session.sessionId, text, { attachments }).catch(() => {})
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
            {project.ledgerAndIssues && (
              <>
                <Button variant="ghost" size="icon-sm" asChild>
                  <Link to={ledgerPath(project.projectId)} aria-label={t("ledger.title")} title={t("ledger.title")}>
                    <BookOpenIcon />
                  </Link>
                </Button>
                <Button variant="ghost" size="icon-sm" asChild>
                  <Link to={issuesPath(project.projectId)} aria-label={t("issues.title")} title={t("issues.title")}>
                    <CircleDotIcon />
                  </Link>
                </Button>
              </>
            )}
            <Button variant="ghost" size="icon-sm" asChild>
              <Link to={memoryPath(project.projectId)} aria-label={t("memory.title")} title={t("memory.title")}>
                <BrainIcon />
              </Link>
            </Button>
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
          <ProjectSessions project={project} sessions={sessions.data} failed={sessions.isError && !sessions.data} />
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
            <div className="flex min-w-0 items-center gap-2">
              {/* A single location has nothing to choose: it is only named. */}
              {project.locations.length > 1 ? (
                // Lets a long location truncate, so the checkbox stays in view.
                <div className="flex min-w-0">
                  <LocationPicker
                    project={project}
                    devices={devices.data}
                    value={locationIndex}
                    disabled={starting}
                    onChange={(i) => setChosen(project.locations[i])}
                  />
                </div>
              ) : (
                <p className="flex h-8 min-w-0 items-center px-2 text-xs text-muted-foreground">
                  <LocationName location={project.locations[0]!} />
                </p>
              )}
              <OrchestratorCheckbox checked={orchestrator} disabled={starting} onCheckedChange={setOrchestrator} />
            </div>
            {project.locations.length === 1 && (
              <OfflineLocationNotice device={project.locations[0]!.device} devices={devices.data} />
            )}
            {/* The notice names Claude Code: shown while a Claude model is chosen (or none is offered). */}
            {agent === "claude_code" && <NoAgentNotice device={project.locations[locationIndex]!.device} />}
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
          // Pending attachments: the new session's first message takes them.
          attachTo=""
          tools={
            !noLocation &&
            (available.failed ? (
              <ModelsLoadFailed onRetry={available.retry} />
            ) : (
              models !== undefined && (
                <ModelPanel
                  agent={agent}
                  model={model}
                  effort={effort}
                  models={models}
                  disabledReason={starting ? t("projects.creatingSession") : null}
                  reason={available.reason}
                  // As on a session's page: what the workers offer may have changed since.
                  onOpenChange={(open) => open && available.refresh()}
                  onModelChange={(next) => {
                    const offered = models.find((m) => m.modelId === next)
                    const kind = offered?.agent ?? agent
                    setSelection({ agent: kind, model: next, effort: keptEffort(effort, effortsFor(kind, offered)) })
                  }}
                  // A model the list fell back to is the one stored with the effort.
                  onEffortChange={(next) => setSelection({ agent, model, effort: next })}
                />
              )
            ))
          }
          actions={
            !noLocation && (
              <>
                <PermissionModePicker
                  agent={agent}
                  value={permissionMode}
                  disabled={starting}
                  onChange={agent === "codex" ? setCodexMode : setClaudeMode}
                />
                <FastToggle
                  agent={agent}
                  value={fast}
                  disabledReason={starting ? t("projects.creatingSession") : null}
                  onChange={setFast}
                />
              </>
            )
          }
        />
      </section>
    </div>
  )
}

/**
 * Says that the device of a project's only location is offline: the
 * location is only named above the composer then, without the picker's
 * marks, so nothing else would. A new session there waits for it.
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

/** Why the send button is disabled while no model is offered, by `NoModelsReason`. */
const noModelsReasonKeys = {
  setup: "models.noModelsReason",
  offline: "models.offlineReason",
  reporting: "models.reportingReason",
  none: "models.noneOfferedReason",
} as const satisfies Record<NoModelsReason, string>

/**
 * Says, before a session is created in a location on `device`, where
 * Claude Code is missing: the worker on the device's machine lacks it, so
 * new sessions here run on another worker that has it (the machine's
 * worker offers no model, so they aren't in local mode); or none of the
 * user's workers has it (or there is no worker), so sessions can't start
 * yet.
 */
function NoAgentNotice({ device }: { device: string }) {
  const workers = useWorkers()
  if (!workers.data) return null
  const pinned = localWorker(workers.data, device)
  const anyHasIt = workers.data.some((w) => runsAgent(w))
  if (pinned ? runsAgent(pinned) : anyHasIt) return null
  // Worker and device are usually both named after the host: name the worker only when it differs.
  const message =
    pinned && anyHasIt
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
          values={pinned && anyHasIt ? { worker: pinned.name, device } : undefined}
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

/** A location as `device:directory`, with its marks (default folder, removed device) and any `children` after them. */
function LocationName({ location: l, children }: { location: ProjectLocation; children?: ReactNode }) {
  const { t } = useTranslation()
  return (
    <span className="flex min-w-0 items-center gap-2">
      <FolderIcon className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
      <span className={cn("truncate font-mono", l.deviceRevoked && "line-through decoration-muted-foreground/60")}>
        {`${l.device}:${locationDirectory(l)}`}
      </span>
      {l.path === "" && <LocationMark text={t("projects.defaultPathMark")} />}
      {l.deviceRevoked && <LocationMark text={t("projects.deviceRemoved")} alarming />}
      {children}
    </span>
  )
}

function LocationMark({ text, alarming = false }: { text: string; alarming?: boolean }) {
  return <span className={cn("shrink-0", alarming ? "text-destructive" : "text-muted-foreground")}>{text}</span>
}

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

  const content = (l: ProjectLocation) => (
    <LocationName location={l}>
      {!l.deviceRevoked && offline(l.device) && <LocationMark text={t("common.offline")} />}
    </LocationName>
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
