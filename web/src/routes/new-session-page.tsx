import { useQueryClient } from "@tanstack/react-query"
import { FolderIcon, WifiOffIcon } from "lucide-react"
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react"
import { createPortal } from "react-dom"
import { Trans, useTranslation } from "react-i18next"
import { Link, Navigate, useLocation, useNavigate, useParams } from "react-router"

import { isApiError } from "@/api/errors"
import { useClient } from "@/api/context"
import { forgetPromotedDraft, readDraft, useCreateDraftSession, useCreateSession, useDevices, useDraftSession, useMoveDraftSession, useProjects } from "@/api/hooks"
import { queryKeys } from "@/api/query-client"
import type { AgentKind, Device, Location, MessageAttachment, Project, ProjectLocation, SessionDetails } from "@/api/types"
import { TabPanelToggle } from "@/components/library/tab-panel"
import { OpenCards } from "@/components/library/tab-contents"
import { useTabPanel, type PanelTabInfo } from "@/components/library/tab-panel-context"
import { PageSidebarToggle } from "@/components/page-title"
import { ComposerTargetReason } from "@/components/session/composer-target"
import { SharedComposer } from "@/components/session/composer-shared"
import { FloatingComposer } from "@/components/session/floating-composer"
import { ModelPanel, ModelsLoadFailed } from "@/components/session/model-panel"
import type { NewSessionBlocker } from "@/components/session/new-session-gate"
import { PermissionModePicker } from "@/components/session/permission-mode"
import { OrchestratorCheckbox } from "@/components/session/orchestrator-checkbox"
import { WithSessionFrame } from "@/components/session/session-frame"
import { useSessionFrame } from "@/components/session/session-frame-context"
import { SessionPrompt } from "@/components/session/session-prompt"
import { Button } from "@/components/ui/button"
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
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import { useIsMobile } from "@/hooks/use-mobile"
import { useModelSelection, useNewSessionModels } from "@/hooks/use-models"
import { useOverlayFocus } from "@/hooks/use-overlay-focus"
import { i18n } from "@/i18n/i18n"
import { locationDirectory, pickLocation, projectErrorMessage } from "@/lib/location-form"
import { DEFAULT_CODEX_PERMISSION_MODE, DEFAULT_PERMISSION_MODE } from "@/lib/permission-mode"
import { effectiveModel, effortsFor, keptEffort, keptSpeed, speedsFor, type NoModelsReason } from "@/lib/models"
import { newSessionLocation, newSessionPath, projectSettingsPath, sessionPath } from "@/lib/tree"
import { cn } from "@/lib/utils"
import { projectDraftKey } from "@/state/composer-drafts"
import { useOutbox } from "@/state/outbox-context"
import { forgetStartKey, startKey } from "@/state/start-keys"
import { useTerminalManager } from "@/state/use-terminals"

import { BarePage, LoadError } from "./page-states"

/**
 * A project's own address: it opens the new session page, keeping the
 * navigation's state (a location chosen for the new session).
 */
export function ProjectRedirect() {
  const { projectId = "" } = useParams()
  const state: unknown = useLocation().state
  return <Navigate to={newSessionPath(projectId)} state={state} replace />
}

/**
 * A project's new session page: the composer that starts a session in one
 * of its locations, at the bottom, and above it the cards that open tabs.
 * In the panel's shell it shares with a session's page (`SessionFrame`):
 * the page is the pinned tab of the full view's row, which shows once a
 * tab is open (see docs/design/new-session.md).
 */
export function NewSessionPage() {
  const { projectId } = useParams()
  const projects = useProjects()

  const page = (() => {
    if (projects.isError && !projects.data) return <LoadError onRetry={() => void projects.refetch()} />
    if (!projects.data) return <BarePage />
    const project = projects.data.find((p) => p.projectId === projectId)
    if (!project) return <Navigate to="/" replace />
    return <NewSession key={project.projectId} project={project} />
  })()
  return <WithSessionFrame>{page}</WithSessionFrame>
}

/** Where a session (a draft) is, as its project's locations name theirs: a default location's path is empty. */
const locationOf = (session: SessionDetails): Location => ({ device: session.device, path: session.workspace ? "" : session.cwd })

/** Opening the new session page's first tab failed: making its draft. */
class TabOpenError extends Error {
  constructor(readonly cause: unknown) {
    super("the draft couldn't be made")
  }
}

/** Switching the location failed: moving the draft. */
class SwitchError extends Error {
  constructor(readonly cause: unknown) {
    super("the draft couldn't move")
  }
}

/**
 * The confirmation before a switch closes tabs: where to, the tabs with what
 * their terminals run, and whether they are every tab (the draft is deleted
 * then, not moved).
 */
interface SwitchQuestion {
  to: number
  deletes: boolean
  tabs: (PanelTabInfo & { running?: "busy" | "unknown" })[]
}

/** The first message named a draft that is gone: its tabs closed, or its first message sent, elsewhere. */
class DraftGoneError extends Error {
  constructor() {
    super("the draft is gone")
  }
}

/** The first message named a draft that was moved elsewhere meanwhile. */
class DraftMovedError extends Error {
  constructor() {
    super("the draft moved")
  }
}

function NewSession({ project }: { project: Project }) {
  const { t } = useTranslation()
  const navigate = useNavigate()
  const queryClient = useQueryClient()
  const devices = useDevices()
  const createSession = useCreateSession()
  // Its `mutateAsync` keeps its identity: the gate made with it stays put.
  const { mutateAsync: createDraftSession } = useCreateDraftSession()
  const moveDraft = useMoveDraftSession()
  const outbox = useOutbox()
  const mobile = useIsMobile()
  const frame = useSessionFrame()
  const panel = useTabPanel()
  const terminals = useTerminalManager()
  const client = useClient()
  // The project's draft: the session its tabs are of (none before the first tab).
  const draft = useDraftSession(project.projectId).data ?? null
  // Each kind's permission mode, kept apart: the model chosen decides which applies.
  const [claudeMode, setClaudeMode] = useState<string>(DEFAULT_PERMISSION_MODE)
  const [codexMode, setCodexMode] = useState<string>(DEFAULT_CODEX_PERMISSION_MODE)
  // Not remembered: every visit starts an orchestrator unless unchecked.
  const [orchestrator, setOrchestrator] = useState(true)
  // The chosen location, remembered by value: the project can change under
  // us (another tab removes or reorders locations), so the index is derived.
  // -1 when no location can be used. A page opened for a new session in a
  // given location (a read-only session's New session) starts with it. The
  // draft and the composer never disagree: whenever the server says where
  // the draft is (found, made, moved, read again), the choice follows it.
  const navigationState: unknown = useLocation().state
  const [chosen, setChosen] = useState<Location | null>(() => newSessionLocation(navigationState))
  const draftWhere = draft ? JSON.stringify([draft.sessionId, locationOf(draft).device, locationOf(draft).path]) : null
  const [followed, setFollowed] = useState<string | null>(null)
  if (draftWhere !== followed) {
    setFollowed(draftWhere)
    if (draft) setChosen(locationOf(draft))
  }
  const locationIndex = pickLocation(project, chosen)
  const noLocation =
    locationIndex >= 0
      ? null
      : project.locations.length === 0
        ? "projects.noLocationsNotice"
        : "projects.allRevokedNotice"
  // Kept as the error itself; its message is chosen at render time.
  const [error, setError] = useState<unknown>(null)
  // The model, effort and speed: the latest choice, in this browser. A
  // model the location's workers no longer offer gives way to the first one
  // they do. The models are of every agent kind; the chosen one's kind is
  // the session's, and decides the permission modes shown.
  const [selection, setSelection] = useModelSelection()
  const device = project.locations.at(locationIndex)?.device ?? ""
  const available = useNewSessionModels(device)
  const models = available.models
  const model = effectiveModel(selection.model, models ?? [])
  const offeredModel = models?.find((m) => m.modelId === model)
  const agent: AgentKind = offeredModel?.agent ?? selection.agent
  // None chosen, or one the model doesn't take (one of the other kind's): the model's start effort.
  const effort = keptEffort(selection.effort, agent, offeredModel)
  // A model without efforts sends none: the server starts it at its own.
  const sentEffort = effortsFor(agent, offeredModel).length > 0 ? effort : undefined
  // None chosen, or one the model doesn't offer: standard.
  const speed = keptSpeed(selection.speed, agent, offeredModel)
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

  // The draft, made by the first tab opened: at the chosen location, with the model.
  const latest = useRef({ locationIndex, model, projectId: project.projectId })
  useLayoutEffect(() => {
    latest.current = { locationIndex, model, projectId: project.projectId }
  })
  /** The project's draft usable now: cached, and not the one being deleted. */
  const currentDraft = useCallback(() => {
    const cached = queryClient.getQueryData<SessionDetails | null>(queryKeys.draftSession(latest.current.projectId))
    return cached && cached.sessionId !== frame?.deletingDraft() ? cached.sessionId : null
  }, [queryClient, frame])
  // Made once for every card pressed meanwhile; the location can't be chosen meanwhile
  // (the draft is made at the one chosen, and the choice then follows it).
  const making = useRef<Promise<string | null> | null>(null)
  const [creating, setCreating] = useState(false)
  const ensure = useCallback(() => {
    const now = currentDraft()
    if (now) return Promise.resolve(now)
    if (making.current) return making.current
    const made = (async () => {
      // A draft being deleted (its last tab closed) goes first; a read of the
      // project's draft in flight answers first.
      await frame?.deleting()
      const { locationIndex: at, model: with_, projectId } = latest.current
      try {
        const found = await readDraft(client, queryClient, projectId)
        if (found) return found.sessionId
      } catch {
        // Made (or the one there got) below.
      }
      if (at < 0 || with_ === "") return null
      setError(null)
      try {
        const { session } = await createDraftSession({ projectId, locationIndex: at, model: with_ })
        return session.sessionId
      } catch (e) {
        setError(new TabOpenError(e))
        if (locationGone(e)) void queryClient.invalidateQueries({ queryKey: queryKeys.projects })
        return null
      }
    })().finally(() => {
      making.current = null
      setCreating(false)
    })
    making.current = made
    setCreating(true)
    return made
  }, [frame, client, createDraftSession, queryClient, currentDraft, setError])
  const gateBlocker: NewSessionBlocker | null = noLocation
    ? "noLocation"
    : available.failed || (models !== undefined && model === "")
      ? "noModel"
      : models === undefined
        ? "loading"
        : null
  const offline = devices.data?.find((d) => d.name === device)?.online === false
  const setGate = frame?.setGate
  useLayoutEffect(
    () => setGate?.({ blocker: gateBlocker, offline, ensure, current: currentDraft }),
    [setGate, gateBlocker, offline, ensure, currentDraft],
  )
  useLayoutEffect(() => () => setGate?.(null), [setGate])

  // Switching the location: the draft moves (its terminals end), and the tabs of the old
  // one's folder close; when that would be every tab, the draft goes instead.
  const [question, setQuestion] = useState<SwitchQuestion | null>(null)
  const [moving, setMoving] = useState(false)
  const dropMoved = () => panel?.dropTabs((panel.tabs ?? []).filter((tab) => tab.usesLocation).map((tab) => tab.id))
  const moveTo = async (to: number) => {
    const sessionId = currentDraft()
    const target = project.locations[to]
    if (!sessionId || !target) return
    setMoving(true)
    setError(null)
    try {
      // The choice follows the draft the server returns.
      await moveDraft.mutateAsync({ projectId: project.projectId, sessionId, locationIndex: to })
      if (mounted.current) dropMoved()
    } catch (e) {
      // The move may have been made before its answer failed: the draft as the server has it decides.
      let fresh: SessionDetails | null = null
      try {
        fresh = await readDraft(client, queryClient, project.projectId, { fresh: true })
      } catch {
        // Not known: as it was.
      }
      if (!mounted.current) return
      const moved = fresh !== null && fresh.device === target.device && locationOf(fresh).path === target.path
      if (moved) dropMoved()
      else setError(new SwitchError(e))
    } finally {
      if (mounted.current) setMoving(false)
    }
  }
  /**
   * The draft goes with every tab that needs it (none would be left at the new
   * location), and the location changes; the project's pages' tabs stay.
   */
  const dropDraft = (to: number) => {
    panel?.dropTabs((panel.tabs ?? []).filter((tab) => tab.needsDraft).map((tab) => tab.id))
    // Failed, the draft is read again where it was, the location follows it back, and the page says so, as for a failed move.
    void frame?.deleteDraft().then((done) => {
      if (!done && mounted.current) setError(new SwitchError(null))
    })
    setChosen(project.locations[to] ?? null)
  }
  const switchLocation = async (to: number) => {
    if (to === locationIndex) return
    const sessionId = currentDraft()
    // No draft: nothing to move.
    if (!sessionId) return setChosen(project.locations[to] ?? null)
    // The project's pages' tabs need no draft and no location: they stay, unnamed.
    const all = (panel?.tabs ?? []).filter((tab) => tab.needsDraft)
    const using = all.filter((tab) => tab.usesLocation)
    // Nothing would be left: nothing to ask about when nothing closes, else asked as a move is.
    if (all.length === 0) return dropDraft(to)
    if (using.length === 0) return void moveTo(to)
    // Which of its terminals run a program, as closing them would ask.
    const ids = using.flatMap((tab) => (tab.terminalId ? [tab.terminalId] : []))
    let busy: string[] = []
    let unknown: string[] = []
    if (ids.length > 0) {
      try {
        ;({ busy, unknown } = await terminals.checkBusy(sessionId, ids))
      } catch {
        // Asked without the marks.
      }
    }
    if (!mounted.current) return
    setQuestion({
      to,
      deletes: using.length === all.length,
      tabs: using.map((tab) => {
        const running = tab.terminalId && busy.includes(tab.terminalId) ? "busy" : tab.terminalId && unknown.includes(tab.terminalId) ? "unknown" : undefined
        return running ? { ...tab, running } : tab
      }),
    })
  }

  const start = async (text: string, attachments: MessageAttachment[], from: "page" | "floating" = "page") => {
    if (inFlight.current) throw new Error("already starting a session")
    if (locationIndex < 0) throw new Error("no location to start a session in")
    if (model === "") throw new Error("no model to start a session with")
    inFlight.current = true
    setStarting(true)
    setError(null)
    let draftSessionId: string | undefined
    try {
      // The draft's tabs become the session's: it is made of the draft, in place. A draft
      // being made for a tab, or deleted, or the project's draft still being read: the send
      // waits for it (starting meanwhile, so a second Enter does nothing).
      if (making.current) await making.current
      await frame?.deleting()
      // A read that fails doesn't mean there is none: the draft the page shows (cached, or as
      // this browser last knew it) is named, so its tabs go with the session.
      const shown = panel?.sessionId || null
      const found = await readDraft(client, queryClient, project.projectId).catch(() =>
        shown === null ? null : (queryClient.getQueryData<SessionDetails>(queryKeys.session(shown)) ?? { sessionId: shown }),
      )
      draftSessionId = found?.sessionId
      // With a draft, at its location (the composer follows it) when known.
      const at = found && "device" in found ? pickLocation(project, locationOf(found)) : locationIndex
      const location = project.locations.at(at)
      if (at < 0 || !location) throw new Error("no location to start a session in")
      const config = { model, effort: sentEffort, permissionMode, speed, orchestrator, ...(draftSessionId ? { draftSessionId } : {}) }
      const session = await createSession.mutateAsync({
        projectId: project.projectId,
        locationIndex: at,
        clientRequestId: startKey(project.projectId, at, location, config),
        // The server derives the session's kind from the model.
        model,
        ...(sentEffort ? { effort: sentEffort } : {}),
        permissionMode,
        ...(speed !== "standard" ? { speed } : {}),
        orchestrator,
        ...(draftSessionId ? { draftSessionId } : {}),
      })
      forgetStartKey(project.projectId)
      // Once the session exists, the message belongs to it: its page shows
      // it sending and, if sending fails, failed with a retry; no other
      // session is created for it.
      // Its first message takes the pending attachments.
      outbox.send(session.sessionId, text, { attachments }).catch(() => {})
      // Don't pull the user back if they moved on while this was running.
      if (mounted.current) {
        // Sent from the floating composer: the session's opens as the card, with the message.
        if (from === "floating") panel?.requestCard()
        void navigate(sessionPath(session))
      } else {
        inFlight.current = false
        // No page shows the draft's tabs becoming the session's: the project has no draft now.
        if (draftSessionId) forgetPromotedDraft(queryClient, project.projectId)
      }
    } catch (e) {
      inFlight.current = false
      setStarting(false)
      // The key was taken by another request (which this page never sends):
      // the next try starts afresh.
      if (isApiError(e, "already_exists")) forgetStartKey(project.projectId)
      if (draftSessionId && isApiError(e, "not_found")) {
        // The draft is gone (its tabs closed, or its first message sent, elsewhere): the
        // next send starts a session without it.
        forgetStartKey(project.projectId)
        forgetPromotedDraft(queryClient, project.projectId)
        setError(new DraftGoneError())
        throw e
      }
      if (draftSessionId && locationGone(e)) {
        // The draft is elsewhere now (moved from another window): the composer follows it.
        forgetStartKey(project.projectId)
        void readDraft(client, queryClient, project.projectId, { fresh: true }).catch(() => {})
        setError(new DraftMovedError())
        throw e
      }
      setError(e)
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

  const errorLine = error !== null && (
    <p role="alert" className="text-sm text-destructive">
      {startErrorMessage(error)}
    </p>
  )
  // Why the floating composer can't send: as the page's composer can't.
  const sendBlocked = noLocation ? t("projects.locationMeaning") : (modelBlocked ?? (starting ? t("projects.creatingSession") : null))
  // Over the row's other tabs: the same composer state, one line (no conversation to open into yet).
  const floating =
    panel?.floatingSlot && panel.fullView && !panel.pageShown
      ? createPortal(
          <FloatingComposer
            agent={agent}
            title={t("projects.newSession")}
            placeholder={t("projects.startPlaceholder")}
            attention={null}
            busy={false}
            sendDisabledReason={sendBlocked}
            attachDisabledReason={null}
            onSend={(text, attachments) => start(text, attachments, "floating")}
            onStop={() => {}}
            error={errorLine}
            expands={false}
          />,
          panel.floatingSlot,
        )
      : null

  return (
    // One composer state for the page's composer and the floating one: one text, one draft, kept per project.
    <SharedComposer draftKey={projectDraftKey(project.projectId)} attachTo="" insertable={noLocation === null}>
      <ComposerTargetReason reason={noLocation && t("projects.locationMeaning")} />
      <div className="flex h-full min-h-0 flex-col">
        {/* No header bar; the cards that open tabs (not on a phone, where the tabs are a sheet). */}
        <div className="flex min-h-0 flex-1 flex-col">
          <div className="mx-auto flex w-full max-w-3xl shrink-0 items-center px-4 pt-8">
            <PageSidebarToggle />
            {/* A phone's way to the tabs, as on a session's page. */}
            <div className="ml-auto flex shrink-0">
              <TabPanelToggle />
            </div>
          </div>
          {!mobile && (
            // In the middle sideways, a little above the middle of what is left, as a new tab's.
            <div className="grid min-h-0 flex-1 grid-rows-[2fr_auto_3fr] justify-items-center px-4" data-new-session-cards>
              <OpenCards
                className="row-start-2"
                projectId={project.projectId}
                // Under another tab the page stays mounted, out of sight.
                visible={panel?.pageShown ?? true}
                chooseTerminal={(request) => panel?.openTerminal(request, "")}
                chooseFiles={() => panel?.openFiles()}
                chooseChanges={() => panel?.openChanges()}
                chooseAttachments={() => panel?.openAttachments()}
                chooseProject={(kind) => panel?.openProject(kind)}
              />
            </div>
          )}
        </div>

        {/* Where a session's composer sits, with the new session's options above it. */}
        <section
          className="mx-auto flex w-full max-w-3xl shrink-0 flex-col gap-2 px-4 pb-4"
          aria-label={t("projects.newSession")}
        >
          {/* Notes stand above the location row, so the row stays put as they come and go. */}
          {errorLine}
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
              <OfflineLocationNotice device={project.locations[locationIndex]!.device} devices={devices.data} />
              <div className="flex min-w-0 items-center gap-2">
                {/* A single location has nothing to choose: it is only named. */}
                {project.locations.length > 1 ? (
                  // Lets a long location truncate, so the checkbox stays in view.
                  <div className="flex min-w-0">
                    <LocationPicker
                      project={project}
                      devices={devices.data}
                      value={locationIndex}
                      disabled={starting || moving || creating}
                      onChange={(i) => void switchLocation(i)}
                    />
                  </div>
                ) : (
                  <p className="flex h-8 min-w-0 items-center px-2 text-xs text-muted-foreground select-text">
                    <LocationName location={project.locations[0]!} />
                  </p>
                )}
                <OrchestratorCheckbox checked={orchestrator} disabled={starting} onCheckedChange={setOrchestrator} />
              </div>
            </>
          )}
          <SessionPrompt
            placeholder={t("projects.startPlaceholder")}
            pending={starting}
            pendingLabel={t("projects.creatingSession")}
            disabledReason={noLocation && t("projects.locationMeaning")}
            sendDisabledReason={modelBlocked}
            onSend={(text, attachments) => start(text, attachments)}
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
                    speed={speed}
                    models={models}
                    disabledReason={starting ? t("projects.creatingSession") : null}
                    reason={available.reason}
                    agentReasons={available.agentReasons}
                    // As on a session's page: what the workers offer may have changed since.
                    onOpenChange={(open) => open && available.refresh()}
                    onModelChange={(next) => {
                      const offered = models.find((m) => m.modelId === next)
                      const kind = offered?.agent ?? agent
                      // The chosen effort and speed stay while the new model takes them; else none is chosen: its start effort, standard.
                      const effortTaken = selection.effort !== undefined && effortsFor(kind, offered).includes(selection.effort)
                      const speedTaken = selection.speed !== undefined && speedsFor(kind, offered).includes(selection.speed)
                      setSelection({
                        agent: kind,
                        model: next,
                        ...(effortTaken ? { effort: selection.effort } : {}),
                        ...(speedTaken ? { speed: selection.speed } : {}),
                      })
                    }}
                    // A model the list fell back to is the one stored with the effort or speed; the other stays a choice while it is one.
                    onEffortChange={(next) =>
                      setSelection({ agent, model, effort: next, ...(selection.speed === speed ? { speed } : {}) })
                    }
                    onSpeedChange={(next) =>
                      setSelection({ agent, model, ...(selection.effort === effort ? { effort } : {}), speed: next })
                    }
                  />
                )
              ))
            }
            actions={
              !noLocation && (
                <PermissionModePicker
                  agent={agent}
                  value={permissionMode}
                  disabled={starting}
                  onChange={agent === "codex" ? setCodexMode : setClaudeMode}
                />
              )
            }
          />
        </section>
      </div>
      {floating}
      <SwitchLocationDialog
        question={question}
        location={question ? project.locations[question.to] : undefined}
        onAnswer={(go) => {
          const asked = question
          setQuestion(null)
          if (!go || !asked) return
          if (asked.deletes) dropDraft(asked.to)
          else void moveTo(asked.to)
        }}
      />
    </SharedComposer>
  )
}

/**
 * Asks before a switch of the location closes the tabs of the current
 * one's folder: names them, and which terminals run a program (or
 * couldn't be checked). Cancel changes nothing.
 */
function SwitchLocationDialog({
  question,
  location,
  onAnswer,
}: {
  question: SwitchQuestion | null
  location: ProjectLocation | undefined
  onAnswer: (go: boolean) => void
}) {
  const { t } = useTranslation()
  // What it asks stays while it fades out.
  const [shown, setShown] = useState(question)
  const [shownLocation, setShownLocation] = useState(location)
  if (question !== null && question !== shown) {
    setShown(question)
    setShownLocation(location)
  }
  return (
    <Dialog open={question !== null} onOpenChange={(open) => !open && onAnswer(false)}>
      <DialogContent showCloseButton={false} data-switch-location-dialog>
        <DialogHeader>
          <DialogTitle>{t("projects.switchLocation.title")}</DialogTitle>
          <DialogDescription className="break-words">
            {t("projects.switchLocation.description", { location: shownLocation ? `${shownLocation.device}:${locationDirectory(shownLocation)}` : "" })}
          </DialogDescription>
        </DialogHeader>
        <DialogBody>
          <ul className="flex flex-col gap-1 text-sm" data-switch-location-tabs>
            {shown?.tabs.map((tab) => (
              <li key={tab.id} className="flex min-w-0 items-baseline gap-2" data-switch-tab={tab.kind}>
                <span className="min-w-0 truncate">{tab.title}</span>
                {tab.running && (
                  <span className={cn("shrink-0 text-xs", tab.running === "busy" ? "text-destructive" : "text-muted-foreground")} data-running={tab.running}>
                    {t(tab.running === "busy" ? "projects.switchLocation.busy" : "projects.switchLocation.unknown")}
                  </span>
                )}
              </li>
            ))}
          </ul>
        </DialogBody>
        <DialogFooter>
          <DialogClose asChild>
            <Button variant="outline">{t("common.cancel")}</Button>
          </DialogClose>
          <Button onClick={() => onAnswer(true)}>{t("projects.switchLocation.confirm")}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

/**
 * Says that the device of the chosen location is offline: a new session
 * there waits for it, and no other device takes it.
 */
function OfflineLocationNotice({ device, devices }: { device: string; devices: Device[] | undefined }) {
  const { t } = useTranslation()
  if (devices?.find((d) => d.name === device)?.online !== false) return null
  return (
    <p role="status" className="flex items-start gap-2 px-2 text-xs text-muted-foreground">
      <WifiOffIcon className="line-icon-3.5" aria-hidden />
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

/** The server no longer has the chosen location (or the project changed under it). */
const locationGone = (error: unknown) =>
  isApiError(error) && (error.field === "location_index" || error.field === "last_used_location")

/** The model asked for is no longer one a provider offers (as a session's, or a draft's). */
const modelGone = (error: unknown) => isApiError(error) && (error.field === "config.model" || error.field === "model")

/** Why starting a session failed (opening the first tab, switching the location), as one line. */
function startErrorMessage(error: unknown): string {
  if (error instanceof TabOpenError) return i18n.t("projects.tabFailed", { reason: startErrorMessage(error.cause) })
  if (error instanceof SwitchError) return i18n.t("projects.switchLocation.failed")
  if (error instanceof DraftGoneError) return i18n.t("projects.draftGone")
  if (error instanceof DraftMovedError) return i18n.t("projects.draftMoved")
  if (locationGone(error)) return i18n.t("projects.locationGone")
  if (modelGone(error)) return i18n.t("models.modelGone")
  // The key was used for another request; the page never does that.
  if (isApiError(error, "already_exists")) return i18n.t("projects.startConflict")
  return projectErrorMessage(error)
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

  // The list marks the offline ones; the chosen one, when offline, has the
  // notice above the picker instead.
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
        <SelectValue>{current && <LocationName location={current} />}</SelectValue>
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
