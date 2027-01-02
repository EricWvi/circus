// A tab of the panel that shows one of the project's pages (its Ledger, its
// issues, its memory): the page's own content, under no header, where the
// tab's place says. Its links move inside the tab for its own kind, to the
// kind's tab for the project's other pages, and navigate the page for
// anything else (a session, the project's settings).

import { useEffect, useLayoutEffect, useMemo, useRef, type RefObject } from "react"
import { useNavigate } from "react-router"

import { useProjects } from "@/api/hooks"
import type { ProjectPlace, ProjectScroller, ProjectView } from "@/lib/tab-panel"
import { projectPageOf, projectPageRoot } from "@/lib/tree"
import { IssuesPlace } from "@/routes/issues-page"
import { LedgerPlace } from "@/routes/ledger-page"
import { MemoryPlace } from "@/routes/memory-page"

import type { TabContentProps } from "@/components/library/tab-contents"

import { PlaceContext, type GoOptions, type PlaceNavigator } from "./place"
import { PROJECT_TAB_ICONS, type ProjectTab } from "./project-tab-kinds"

export function ProjectTabIcon({ tab }: { tab: ProjectTab }) {
  const Icon = PROJECT_TAB_ICONS[tab.kind]
  return <Icon className="size-4 shrink-0" aria-hidden />
}

/** The state a place keeps, as the page keeps it in its history entry. */
function placeState(state: unknown): ProjectPlace["state"] {
  if (typeof state !== "object" || state === null) return undefined
  return state as ProjectPlace["state"]
}

/** How long after the last scroll the tab keeps it (as a Files tab keeps its tree). */
const KEEP_AFTER_MS = 300
/** How long what the tab kept waits for the content to be tall enough to take it. */
const RESTORE_FOR_MS = 3000

/**
 * Keeps with the tab how far each part of the page that scrolls
 * (`data-place-scroll`) is scrolled, and scrolls it back there when the
 * tab shows again, once the content is tall enough (the user scrolling or
 * pressing a key first gives up on it). Kept a moment after the last
 * scroll, and as it was when the tab goes.
 */
function useKeptScroll(root: RefObject<HTMLDivElement | null>, kept: ProjectView["scroll"], setView: (view: ProjectView) => void) {
  const keep = useRef(setView)
  useEffect(() => {
    keep.current = setView
  })
  // What was kept when the tab showed: later changes are its own.
  const initial = useRef(kept)
  // Layout effects: the content is still in the document as it goes, and back before it is painted.
  useLayoutEffect(() => {
    const box = root.current
    if (!box) return
    const scrollers = () => [...box.querySelectorAll<HTMLElement>("[data-place-scroll]")]
    const keyOf = (element: Element) => element.getAttribute("data-place-scroll") as ProjectScroller
    const latest: Partial<Record<ProjectScroller, number>> = { ...initial.current }
    // Still to be scrolled back to.
    const pending = new Map(Object.entries(initial.current ?? {}) as [ProjectScroller, number][])
    let timer: ReturnType<typeof setTimeout> | null = null
    let dirty = false
    const save = () => {
      if (timer) clearTimeout(timer)
      timer = null
      if (!dirty) return
      dirty = false
      keep.current({ scroll: { ...latest } })
    }
    const observer = new MutationObserver(() => restore())
    const stop = () => {
      observer.disconnect()
      pending.clear()
      clearTimeout(deadline)
    }
    const deadline = setTimeout(stop, RESTORE_FOR_MS)
    const restore = () => {
      for (const element of scrollers()) {
        const top = pending.get(keyOf(element))
        if (top === undefined || element.scrollHeight - element.clientHeight < top) continue
        element.scrollTop = top
        pending.delete(keyOf(element))
      }
      if (pending.size === 0) stop()
    }
    const onScroll = (event: Event) => {
      const element = event.target
      if (!(element instanceof HTMLElement) || !element.hasAttribute("data-place-scroll") || pending.has(keyOf(element))) return
      latest[keyOf(element)] = element.scrollTop
      dirty = true
      if (timer) clearTimeout(timer)
      timer = setTimeout(save, KEEP_AFTER_MS)
    }
    const gestures = ["wheel", "touchstart", "pointerdown", "keydown"] as const
    box.addEventListener("scroll", onScroll, true)
    for (const gesture of gestures) box.addEventListener(gesture, stop, { capture: true, passive: true })
    observer.observe(box, { childList: true, subtree: true })
    restore()
    return () => {
      // As it was left; a part not scrolled back yet keeps what was kept.
      for (const element of scrollers()) {
        if (pending.has(keyOf(element))) continue
        latest[keyOf(element)] = element.scrollTop
        dirty = true
      }
      stop()
      box.removeEventListener("scroll", onScroll, true)
      for (const gesture of gestures) box.removeEventListener(gesture, stop, { capture: true })
      save()
    }
  }, [root])
}

export function ProjectTabContent({ tab, projectId, goPlace, openProject, setView }: TabContentProps<ProjectTab>) {
  const project = useProjects().data?.find((p) => p.projectId === projectId)
  const navigate = useNavigate()
  const root = useRef<HTMLDivElement>(null)
  useKeptScroll(root, tab.view?.scroll, setView)
  const filter = tab.view?.filter ?? ""
  const navigator = useMemo<PlaceNavigator>(() => {
    const query = tab.place.path.indexOf("?")
    const path = query < 0 ? tab.place.path : tab.place.path.slice(0, query)
    const search = query < 0 ? "" : tab.place.path.slice(query)
    return {
      place: { pathname: `${projectPageRoot(projectId, tab.kind)}${path}`, search: search === "?" ? "" : search, state: tab.place.state ?? null },
      handles: (to) => projectPageOf(projectId, to) !== null,
      go: (to: string, options?: GoOptions) => {
        const page = projectPageOf(projectId, to)
        if (!page) return void navigate(to, options)
        const place = { path: page.rest, state: placeState(options?.state) }
        if (page.kind === tab.kind) goPlace(place)
        else openProject(page.kind, place)
      },
      filter: [filter, (next: string) => setView({ filter: next })],
    }
  }, [tab.kind, tab.place, projectId, goPlace, openProject, navigate, filter, setView])

  // Moved inside the tab: where the control that led there is gone (the
  // page's focus went nowhere), what the tab shows takes focus, as after
  // any change of tab. What the page focuses itself (an issue's title) keeps it.
  const shownPlace = useRef(tab.place)
  useEffect(() => {
    if (shownPlace.current === tab.place) return
    shownPlace.current = tab.place
    const active = document.activeElement
    if (active && active !== document.body) return
    root.current?.closest<HTMLElement>("[role=tabpanel]")?.focus({ preventScroll: true })
  }, [tab.place])

  const Place = tab.kind === "ledger" ? LedgerPlace : tab.kind === "issues" ? IssuesPlace : MemoryPlace
  return (
    <div ref={root} className="flex h-full min-h-0 flex-col" data-project-tab={tab.kind}>
      {project && (
        <PlaceContext.Provider value={navigator}>
          <Place project={project} />
        </PlaceContext.Provider>
      )}
    </div>
  )
}
