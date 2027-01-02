// One panel shell for a project's new session page and a session's page:
// the tab panel (its row and its tabs' contents) and what its tabs need of
// the session (its terminals, its files, where a path put in the message
// goes). It is the element of a layout route over both pages, so going from
// one to the other keeps it: sending the new session page's first message
// turns its draft into that session in place (the same id), and the tabs,
// terminals above all, stay mounted as they are while the page under the
// pinned tab becomes the session's (see docs/design/new-session.md).
//
// The shell reads what it shows itself: the new session page's draft
// (`GetDraftSession`, and its stream for its folder), a session's details,
// the devices. A page tells it the rest through `useSessionFrame`: what
// only a session's stream knows (its folder as the stream says, whether a
// turn runs), and on the new session page how its cards make the draft.

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react"
import { useTranslation } from "react-i18next"
import { Outlet, useMatch } from "react-router"

import { useQueryClient } from "@tanstack/react-query"

import { useClient } from "@/api/context"
import { forgetPromotedDraft, readDraft, useDeleteDraftSession, useDevices, useDraftSession, useSession } from "@/api/hooks"
import type { SessionDetails } from "@/api/types"
import { SessionFiles } from "@/components/files/files-context"
import { SessionFilesContext } from "@/components/files/files-info"
import { TabPanelLayout } from "@/components/library/tab-panel"
import { TabPanelContext } from "@/components/library/tab-panel-context"
import { draftlessPanelKey, publishNewSessionPanel } from "@/components/library/panel-sidebar"
import { TerminalSessionContext } from "@/components/terminal/terminal-context"
import { TerminalSession } from "@/components/terminal/terminal-session"
import { draftHint } from "@/lib/draft-hint"
import { forgetPanel } from "@/lib/tab-panel"
import { sessionTitle } from "@/lib/title"
import { currentWorkspace, workspaceBlocks } from "@/lib/workspace"
import { useSessionWatch } from "@/state/use-session-watch"

import { ComposerTargetProvider } from "./composer-target"
import { ComposerTargetContext } from "./composer-target-context"
import { NewSessionGateContext, type NewSessionGate } from "./new-session-gate"
import { SessionFrameContext, useSessionFrame, type SessionFrameControl, type SessionRefinement } from "./session-frame-context"

/**
 * What is inside lies outside the shell, as far as what it reads of it goes:
 * no tab panel, terminals, files or composer target (an agent's dialog,
 * over its main session's page, has none of them).
 */
export function OutsideSessionFrame({ children }: { children: ReactNode }) {
  return (
    <SessionFrameContext.Provider value={null}>
      <TabPanelContext.Provider value={null}>
        <TerminalSessionContext.Provider value={null}>
          <SessionFilesContext.Provider value={null}>
            <ComposerTargetContext.Provider value={null}>
              <NewSessionGateContext.Provider value={null}>{children}</NewSessionGateContext.Provider>
            </ComposerTargetContext.Provider>
          </SessionFilesContext.Provider>
        </TerminalSessionContext.Provider>
      </TabPanelContext.Provider>
    </SessionFrameContext.Provider>
  )
}

/** The layout route's element over the new session page and a session's page. */
export function SessionFrameRoute() {
  return (
    <SessionFrame>
      <Outlet />
    </SessionFrame>
  )
}

/** A page's content in the shell: the route's, or one of its own where the page is rendered alone (tests). */
export function WithSessionFrame({ children }: { children: ReactNode }) {
  return useSessionFrame() ? children : <SessionFrame>{children}</SessionFrame>
}

const NO_REFINEMENT: SessionRefinement | null = null

export function SessionFrame({ children }: { children: ReactNode }) {
  const { t } = useTranslation()
  const sessionMatch = useMatch("/p/:projectId/s/:sessionId")
  const newMatch = useMatch("/p/:projectId/new")
  const form = newMatch ? "new" : "session"
  const projectId = (newMatch ?? sessionMatch)?.params.projectId ?? ""
  const routeSession = sessionMatch?.params.sessionId ?? ""

  // The new session page's draft; until GetDraftSession answers, the one this browser last knew.
  const draftQuery = useDraftSession(projectId, { enabled: form === "new" && projectId !== "" })
  const draft = form === "new" ? draftQuery.data : undefined
  const hinted = useMemo(() => (form === "new" && projectId !== "" ? draftHint(projectId) : null), [form, projectId])
  // A session's page: its panel once the session is read (none while loading, gone or failed).
  const session = useSession(routeSession, { enabled: form === "session" && routeSession !== "" })
  const sessionShown = form === "session" && session.data?.sessionId === routeSession ? session.data : undefined
  const panelId =
    form === "new" ? (draft !== undefined ? (draft?.sessionId ?? null) : hinted) : sessionShown ? routeSession : null
  const details = form === "new" ? (draft ?? undefined) : sessionShown

  // The draft the new session page showed last: once a session's page shows it as a session
  // (its first message made it one, in place), the project has no draft any more.
  const queryClient = useQueryClient()
  const shownDraft = useRef<{ projectId: string; sessionId: string } | null>(null)
  useLayoutEffect(() => {
    if (form === "new") {
      shownDraft.current = draft ? { projectId, sessionId: draft.sessionId } : null
      return
    }
    const last = shownDraft.current
    if (last && sessionShown && sessionShown.sessionId === last.sessionId && !sessionShown.draft) {
      shownDraft.current = null
      forgetPromotedDraft(queryClient, last.projectId)
    }
  }, [form, draft, projectId, sessionShown, queryClient])

  const [refinement, setRefinement] = useState<{ sessionId: string; value: SessionRefinement } | null>(null)
  const refined = refinement !== null && refinement.sessionId === panelId ? refinement.value : NO_REFINEMENT
  const [gate, setGate] = useState<NewSessionGate | null>(null)

  const devices = useDevices()
  const deviceOffline = details ? devices.data?.find((d) => d.name === details.device)?.online === false : false
  const workspace = refined ? refined.workspace : details?.workspace
  // What keeps the session's device from opening a terminal or reading its files now.
  const blocker = !details
    ? null
    : details.archivedAtUnixMs > 0
      ? "archived"
      : workspaceBlocks(workspace)
        ? "folder"
        : deviceOffline
          ? "offline"
          : null

  // The new session page's panel, for the sidebar beside it (without a draft, the page's own).
  useLayoutEffect(() => {
    if (form !== "new" || projectId === "") return
    publishNewSessionPanel(projectId, panelId ?? draftlessPanelKey(projectId))
    return () => publishNewSessionPanel(projectId, null)
  }, [form, projectId, panelId])

  // Closing the new session page's last tab deletes its draft: no tabs, no draft. Only
  // while it is a draft: another page may have sent its first message meanwhile, and
  // then nothing is deleted and this page is at its default, the project having no draft.
  // Its `mutateAsync` keeps its identity (the mutation's result doesn't): what depends on it stays put.
  const { mutateAsync: deleteDraftSession } = useDeleteDraftSession()
  const deletion = useRef<{ sessionId: string; done: Promise<boolean> } | null>(null)
  const deleteDraft = useCallback(() => {
    if (panelId === null || projectId === "") return Promise.resolve(true)
    const under = deletion.current
    if (under?.sessionId === panelId) return under.done
    const sessionId = panelId
    const done = deleteDraftSession({ projectId, sessionId })
      // What this browser kept of its tabs goes with it (a session now, its page opens as a session's).
      .then(() => {
        forgetPanel(sessionId)
        return true
      })
      // It stays: the project's draft is read again, and the next tab opened uses it.
      .catch(() => false)
      .finally(() => {
        if (deletion.current?.done === done) deletion.current = null
      })
    deletion.current = { sessionId, done }
    return done
  }, [deleteDraftSession, panelId, projectId])

  const control = useMemo<Omit<SessionFrameControl, "deleteDraft">>(
    () => ({
      refine: (sessionId, value) =>
        setRefinement((current) => {
          if (value === null) return current?.sessionId === sessionId ? null : current
          if (current?.sessionId === sessionId && current.value.busy === value.busy && current.value.workspace === value.workspace) return current
          return { sessionId, value }
        }),
      setGate,
      deleting: () => deletion.current?.done.then(() => {}) ?? Promise.resolve(),
      deletingDraft: () => deletion.current?.sessionId ?? null,
    }),
    [],
  )
  // Deleting the draft is the page's too (a switch of location that would close every tab).
  const frameControl = useMemo<SessionFrameControl>(() => ({ ...control, deleteDraft }), [control, deleteDraft])

  return (
    <SessionFrameContext.Provider value={frameControl}>
      {/* The new session page's draft's folder, as its stream tells it. */}
      {form === "new" && draft && <DraftWatch key={draft.sessionId} draft={draft} refine={control.refine} />}
      {/* A main session's terminals are tabs of the panel; the new session page's draft's too. */}
      <TerminalSession sessionId={panelId} blocker={blocker}>
        {/* And its working directory on the device, as the Files tab. */}
        <SessionFiles
          sessionId={panelId}
          title={details?.title ?? ""}
          device={details?.device ?? ""}
          cwd={details?.cwd ?? ""}
          blocker={blocker}
          busy={refined?.busy ?? false}
        >
          {/* Where the Files tab puts a path: the page's composer says why it can't be typed in. */}
          <ComposerTargetProvider>
            <NewSessionGateContext.Provider value={form === "new" ? gate : null}>
              <TabPanelLayout
                sessionId={panelId}
                projectId={projectId}
                form={form}
                // The full view's pinned tab: the session's title, or the new session page.
                conversation={{ title: form === "new" ? t("projects.newSession") : sessionTitle(details?.title ?? "") }}
                onLastClosed={form === "new" ? deleteDraft : undefined}
              >
                {children}
              </TabPanelLayout>
            </NewSessionGateContext.Provider>
          </ComposerTargetProvider>
        </SessionFiles>
      </TerminalSession>
    </SessionFrameContext.Provider>
  )
}

/**
 * Watches the new session page's draft (`WatchSession` serves one) with the
 * session page's own machinery, for its folder: a move records the new
 * location's workspace, or none at a path, and preparing it tells each step.
 * The shell goes by it as by a session page's word.
 */
function DraftWatch({ draft, refine }: { draft: SessionDetails; refine: SessionFrameControl["refine"] }) {
  const { transcript, gone } = useSessionWatch(draft.sessionId)
  // Gone (deleted from another window): the project's draft is read again, so a page without
  // one is at its default, as when its own last tab closes, and what was kept of its tabs goes.
  const client = useClient()
  const queryClient = useQueryClient()
  useEffect(() => {
    if (!gone) return
    readDraft(client, queryClient, draft.projectId, { fresh: true }).then(
      (now) => {
        if (now?.sessionId !== draft.sessionId) forgetPanel(draft.sessionId)
      },
      () => {},
    )
  }, [gone, client, queryClient, draft.projectId, draft.sessionId])
  // One object while neither changes: the shell re-renders this with each of its renders.
  const workspace = useMemo(() => currentWorkspace(draft.workspace, transcript.workspace), [draft.workspace, transcript.workspace])
  useLayoutEffect(() => refine(draft.sessionId, { workspace, busy: false }), [refine, draft.sessionId, workspace])
  useLayoutEffect(() => () => refine(draft.sessionId, null), [refine, draft.sessionId])
  return null
}
