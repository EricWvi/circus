import * as DismissableLayer from "@radix-ui/react-dismissable-layer"
import { useQuery } from "@tanstack/react-query"
import { CircleCheckIcon, TriangleAlertIcon, XIcon } from "lucide-react"
import { useCallback, useEffect, useLayoutEffect, useMemo, useReducer, useRef, useState, useSyncExternalStore, type ReactNode } from "react"
import { useTranslation } from "react-i18next"

import { useClient } from "@/api/context"
import { SESSIONS_LIVE_INTERVAL_MS } from "@/api/hooks"
import { queryKeys } from "@/api/query-client"
import { Button } from "@/components/ui/button"
import { useDeveloperMode } from "@/hooks/use-developer-mode"
import { notificationContent } from "@/lib/notifications"
import { serverNow } from "@/lib/server-clock"
import { cn } from "@/lib/utils"
import {
  initialNotices,
  localKey,
  newestListed,
  noticesReducer,
  seenThrough,
  serverKey,
  shownNotifications,
} from "@/state/notices"

import { NoticeContext, useNotices, type Notice, type NoticeEntry, type Notices } from "./notice-context"

/** How long a floating notice stays, counted from when it appears. */
export const NOTICE_VISIBLE_MS = 5_000
/** How often the server's notifications are listed: as often as the session lists. */
export const NOTIFICATIONS_POLL_MS = SESSIONS_LIVE_INTERVAL_MS

/**
 * Keeps the notification center for a signed-in page: the server's
 * notifications (listed every few seconds, their seen mark and clearing on
 * the server, so every device agrees) and the notices raised in this
 * browser (in this page's memory). A notice floats under the title row
 * (`NoticeStrip`) when it is raised, or when a server notification arrives
 * that is newer than the seen mark; on the page's first list nothing
 * floats, the bell's dot alone tells of what is new.
 */
export function NoticeProvider({ children }: { children: ReactNode }) {
  const client = useClient()
  const [state, dispatch] = useReducer(noticesReducer, initialNotices)
  const list = useQuery({
    queryKey: queryKeys.notifications,
    queryFn: () => client.notifications.listNotifications(),
    refetchInterval: NOTIFICATIONS_POLL_MS,
  })
  const data = list.data

  useEffect(() => {
    if (data) dispatch({ type: "listed", list: data })
  }, [data])

  // While the center is open, what arrives in it is seen: the server's mark follows.
  const newest = newestListed(data)
  const marked = useRef("")
  const open = state.center.open
  useEffect(() => {
    if (!open || newest === "" || newest <= (data?.seenThrough ?? "") || newest <= marked.current) return
    marked.current = newest
    // If it fails, this page still counts it seen; the server's mark moves next time.
    client.notifications.markNotificationsSeen({ through: newest }).catch(() => {
      if (marked.current === newest) marked.current = ""
    })
  }, [open, newest, data?.seenThrough, client])

  const entries = useMemo((): NoticeEntry[] => {
    const seen = seenThrough(state, data)
    const server = shownNotifications(state, data).map(
      (n): NoticeEntry => ({
        key: serverKey(n.notificationId),
        createdAtUnixMs: n.createdAtUnixMs,
        unseen: n.notificationId > seen,
        content: () => notificationContent(n)!,
      }),
    )
    // Newest first, as the server's are, so notices raised at the same moment keep their order.
    const local = [...state.locals].reverse().map(
      (l): NoticeEntry => ({
        key: localKey(l.seq),
        createdAtUnixMs: l.createdAtUnixMs,
        unseen: l.seq > state.localSeen,
        content: l.content,
      }),
    )
    return [...server, ...local].sort((a, b) => b.createdAtUnixMs - a.createdAtUnixMs)
  }, [state, data])

  const latest = useRef({ data, clearedThrough: state.clearedThrough })
  useEffect(() => {
    latest.current = { data, clearedThrough: state.clearedThrough }
  })

  const show = useCallback((notice: Notice) => dispatch({ type: "show", notice, at: serverNow() }), [])
  // How many floating notices went by themselves: the bell shakes for each.
  const [missed, miss] = useReducer((n: number) => n + 1, 0)
  const unfloat = useCallback((key: string) => {
    dispatch({ type: "unfloat", key })
    miss()
  }, [])
  const clear = useCallback(
    (key: string) => {
      dispatch({ type: "clear", key })
      if (!key.startsWith("server:")) return
      const notificationId = key.slice("server:".length)
      // It comes back if the server didn't take it.
      client.notifications
        .dismissNotification({ notificationId })
        .catch(() => dispatch({ type: "unclear", notificationId }))
    },
    [client],
  )
  const clearAll = useCallback(() => {
    // Through the newest listed, so one that arrived since stays.
    const through = newestListed(latest.current.data)
    const previous = latest.current.clearedThrough
    dispatch({ type: "clearAll", through })
    if (through === "") return
    client.notifications
      .dismissAllNotifications({ through })
      .catch(() => dispatch({ type: "unclearAll", through, previous }))
  }, [client])
  const openCenter = useCallback(
    (expand?: string) => dispatch({ type: "open", expanded: expand ?? null, through: newestListed(latest.current.data) }),
    [],
  )
  const closeCenter = useCallback(() => dispatch({ type: "close" }), [])

  const value = useMemo((): Notices => {
    const byKey = new Map(entries.map((e) => [e.key, e]))
    return {
      show,
      entries,
      floating: state.floating.flatMap((k) => byKey.get(k) ?? []),
      unseen: entries.some((e) => e.unseen),
      missed,
      unfloat,
      clear,
      clearAll,
      // Until the first list succeeds; later failures keep the last list.
      loadFailed: data === undefined && list.isError,
      center: state.center,
      openCenter,
      closeCenter,
    }
  }, [entries, state.floating, missed, data, list.isError, state.center, show, unfloat, clear, clearAll, openCenter, closeCenter])
  return <NoticeContext.Provider value={value}>{children}</NoticeContext.Provider>
}

/**
 * The floating notices, each one sentence in a small box centered under
 * the page's title row: they float over the page and take no room, so
 * nothing moves when one comes or goes. While a session's page shows its
 * connection box in the same place, they stand under it.
 *
 * They stand above an open sheet or dialog too (the phone's panel and
 * sidebar sheets, any dialog: `z-50`) and take the pointer there: the
 * rows take it though a modal one turns it off for the rest of the page,
 * and the strip is a branch of the open layers (`DismissableLayer.Branch`),
 * so pressing a notice doesn't count as a press outside, which would close
 * the sheet or the dialog. The open one keeps its focus trap: focus goes
 * back into it, and the notice's button still acts. Screen readers keep
 * the strip, a live region, though a modal one hides the rest of the page.
 * On a narrow screen (under 768px) with a sheet or a dialog open, the strip
 * sits at the bottom of the screen instead, above the safe area, off the
 * sheet's tab row and a file tab's header (`data-place="bottom"`); in the
 * navigation drawer, right of its rail, whose notifications and account
 * stand at its bottom (`data-beside-rail`). Decided by what is open,
 * whatever the notice; at once, not sliding over the page between the two.
 */
export function NoticeStrip() {
  const { floating, unfloat, clear, openCenter } = useNotices()
  const layer = useOpenLayer()
  return (
    // Stays mounted, so screen readers announce what is added to it.
    <DismissableLayer.Branch
      aria-live="polite"
      data-notice-strip
      data-place={layer === null ? undefined : "bottom"}
      data-beside-rail={layer === "drawer" ? "" : undefined}
      className="pointer-events-none absolute inset-x-2 top-12 z-[60] flex flex-col items-center transition-[top] duration-200 ease-out motion-reduce:transition-none max-md:data-[place=bottom]:fixed max-md:data-[place=bottom]:top-auto max-md:data-[place=bottom]:bottom-[calc(env(safe-area-inset-bottom)+0.5rem)] max-md:data-[place=bottom]:transition-none max-md:data-beside-rail:left-[calc(var(--sidebar-left)+0.5rem)] [main:has([data-connection])_&]:top-[5.625rem]"
    >
      {floating.map((entry) => (
        <NoticeRow
          key={entry.key}
          entry={entry}
          onGone={() => unfloat(entry.key)}
          onClose={() => clear(entry.key)}
          onDetails={() => openCenter(entry.key)}
        />
      ))}
    </DismissableLayer.Branch>
  )
}

/** An open sheet's or dialog's content (the app's `Sheet` and `Dialog`, which every sheet and dialog uses). */
const OPEN_LAYER = ':is([data-slot="sheet-content"], [data-slot="dialog-content"])[data-state="open"]'

/** What is open over the page: the navigation drawer, another sheet or a dialog, or nothing. */
function openLayer(): "drawer" | "layer" | null {
  const open = document.querySelectorAll(OPEN_LAYER)
  if (open.length === 0) return null
  return [...open].some((element) => element.hasAttribute("data-nav-drawer")) ? "drawer" : "layer"
}

/** Tells `listener` whenever a sheet or a dialog may have opened or closed. */
function subscribeLayers(listener: () => void) {
  const observer = new MutationObserver(listener)
  observer.observe(document.body, { subtree: true, childList: true, attributes: true, attributeFilter: ["data-state"] })
  return () => observer.disconnect()
}

/** Follows what is open over the page, as sheets and dialogs open and close. */
const useOpenLayer = () => useSyncExternalStore(subscribeLayers, openLayer, () => null)

/** How long a floating notice takes to fold away. */
export const NOTICE_FOLD_MS = 200

/**
 * Focus doesn't drop to the document when the element holding it goes: it
 * goes to the page, which is focusable only until it lets go of focus. One
 * that came from an open sheet or dialog (pressing the notice while it is
 * open: its focus trap lets the notice take focus) goes back where it was
 * in it, so the sheet or dialog keeps it.
 */
function handFocusToPage(leaving: Element, cameFrom: HTMLElement | null) {
  if (!leaving.contains(document.activeElement)) return
  if (cameFrom?.isConnected && cameFrom.closest("[role=dialog], [role=alertdialog]")) {
    cameFrom.focus({ preventScroll: true })
    return
  }
  const main = leaving.closest("main")
  if (!main) return
  main.tabIndex = -1
  main.addEventListener("blur", () => main.removeAttribute("tabindex"), { once: true })
  main.focus({ preventScroll: true })
}

function subscribeVisibility(listener: () => void) {
  document.addEventListener("visibilitychange", listener)
  return () => document.removeEventListener("visibilitychange", listener)
}

/** Whether the page is out of view (another browser tab, a minimized window). */
const usePageHidden = () =>
  useSyncExternalStore(
    subscribeVisibility,
    () => document.visibilityState === "hidden",
    () => false,
  )

const reducedMotion = () =>
  typeof window.matchMedia === "function" && window.matchMedia("(prefers-reduced-motion: reduce)").matches

/**
 * A floating notice. It goes by itself a while after it appeared, staying
 * in the notification center (the bell shakes for it); its close button
 * clears it at once. The while isn't counted with the pointer on it, focus
 * in it, or the page hidden, and starts again after.
 */
function NoticeRow({
  entry,
  onGone,
  onClose,
  onDetails,
}: {
  entry: NoticeEntry
  onGone: () => void
  onClose: () => void
  onDetails: () => void
}) {
  const { t } = useTranslation()
  const developer = useDeveloperMode()
  const { text, details: all, done, action } = entry.content()
  const details = all?.filter((line) => developer || !line.devOnly)
  // While the pointer is on it or focus in it, it doesn't go by itself.
  const [hovered, setHovered] = useState(false)
  const [focused, setFocused] = useState(false)
  const [folding, setFolding] = useState<"gone" | "closed" | null>(null)

  // However it goes (closed, gone by itself, cleared on another device, the
  // center opened), focus in it goes to the page first: this runs before
  // its elements leave the document.
  const box = useRef<HTMLDivElement>(null)
  // What had focus before it came into the notice.
  const cameFrom = useRef<HTMLElement | null>(null)
  useLayoutEffect(() => {
    const element = box.current
    return () => {
      if (element) handFocusToPage(element, cameFrom.current)
    }
  }, [])

  // It folds away rather than vanish, so the notices under it slide up.
  const latest = useRef({ onGone, onClose })
  useEffect(() => {
    latest.current = { onGone, onClose }
  })
  useEffect(() => {
    if (!folding) return
    const timer = window.setTimeout(
      () => (folding === "closed" ? latest.current.onClose() : latest.current.onGone()),
      reducedMotion() ? 0 : NOTICE_FOLD_MS,
    )
    return () => window.clearTimeout(timer)
  }, [folding])

  // It goes by itself after a while (counted again after a pause).
  const hidden = usePageHidden()
  const paused = hovered || focused || hidden
  useEffect(() => {
    if (paused || folding) return
    const timer = window.setTimeout(() => setFolding("gone"), NOTICE_VISIBLE_MS)
    return () => window.clearTimeout(timer)
  }, [paused, folding])

  return (
    <div
      ref={box}
      className={cn(
        "pointer-events-auto grid max-w-full transition-[grid-template-rows,opacity] duration-200 ease-out motion-reduce:transition-none",
        folding ? "grid-rows-[0fr] opacity-0" : "grid-rows-[1fr]",
      )}
      onPointerEnter={() => setHovered(true)}
      onPointerLeave={() => setHovered(false)}
      onFocus={(e) => {
        setFocused(true)
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) cameFrom.current = e.relatedTarget instanceof HTMLElement ? e.relatedTarget : null
      }}
      onBlur={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setFocused(false)
      }}
    >
      {/* The padding is the room between notices, and for the shadow: it folds away with the notice. */}
      <div className="min-h-0 overflow-hidden p-1">
        <section
          aria-label={text}
          data-notice={entry.key}
          className="flex items-start gap-2 rounded-md border bg-background py-1.5 pr-1.5 pl-3 text-sm shadow-sm"
        >
          {done ? (
            <CircleCheckIcon className="mt-0.5 size-4 shrink-0 text-muted-foreground" aria-hidden />
          ) : (
            <TriangleAlertIcon className="mt-0.5 size-4 shrink-0 text-destructive" aria-hidden />
          )}
          <p className="min-w-0 text-pretty [overflow-wrap:anywhere]">{text}</p>
          {action && (
            <Button
              variant="ghost"
              size="xs"
              className="-my-px h-6 shrink-0 px-1.5 text-muted-foreground"
              onClick={() => {
                action.run()
                setFolding("closed")
              }}
              data-notice-action
            >
              {action.label}
            </Button>
          )}
          {details && details.length > 0 && (
            <Button variant="ghost" size="xs" className="-my-px h-6 shrink-0 px-1.5 text-muted-foreground" onClick={onDetails}>
              {t("notifications.details")}
            </Button>
          )}
          <Button
            variant="ghost"
            size="icon-sm"
            className="-my-px size-6 shrink-0"
            aria-label={t("common.close")}
            onClick={() => setFolding("closed")}
          >
            <XIcon />
          </Button>
        </section>
      </div>
    </div>
  )
}
