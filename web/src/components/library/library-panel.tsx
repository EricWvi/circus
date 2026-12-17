// The session page's right panel, beside the conversation: a Library
// reference or an attachment opened from a message or the composer, or the
// session's attachments (from the header). Its left edge drags to resize
// it (about 40 % of the page at first; the width is kept in this browser);
// a button or Escape closes it. On a phone it is a full-screen sheet. One
// thing at a time: opening another replaces it.

import { useCallback, useEffect, useId, useMemo, useRef, useState, type CSSProperties, type ReactNode } from "react"
import { useTranslation } from "react-i18next"

import { Sheet, SheetContent } from "@/components/ui/sheet"
import { useIsMobile } from "@/hooks/use-mobile"
import type { LibraryRef } from "@/lib/library-refs"

import { AttachmentsPane } from "./attachments-pane"
import { LibraryPanelContext, type LibraryPanelControl } from "./library-panel-context"
import { LibraryPreviewPane, type PanelView, type PanelPlace } from "./library-preview"

/** Where the panel's width is kept, as a share of the page. */
export const PANEL_WIDTH_KEY = "circus.libraryPanelWidth"
export const DEFAULT_PANEL_SHARE = 0.4
export const MIN_PANEL_SHARE = 0.2
export const MAX_PANEL_SHARE = 0.75
/** How far an arrow key moves the edge. */
const KEY_STEP = 0.05

const clampShare = (share: number) => Math.min(MAX_PANEL_SHARE, Math.max(MIN_PANEL_SHARE, share))

function loadShare(): number {
  try {
    const value = Number(window.localStorage.getItem(PANEL_WIDTH_KEY))
    return Number.isFinite(value) && value > 0 ? clampShare(value) : DEFAULT_PANEL_SHARE
  } catch {
    return DEFAULT_PANEL_SHARE
  }
}

function saveShare(share: number) {
  try {
    window.localStorage.setItem(PANEL_WIDTH_KEY, String(Math.round(share * 1000) / 1000))
  } catch {
    // Not kept where storage is unavailable.
  }
}

/** Whether a key press belongs to a text field outside the panel (Escape there isn't for the panel). */
function typingElsewhere(target: EventTarget | null, panel: HTMLElement | null) {
  if (!(target instanceof HTMLElement) || panel?.contains(target)) return false
  return target.isContentEditable || target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement
}

/**
 * The page's content with the panel beside it, and the control that opens
 * it for the references inside; `sessionId` names the session whose
 * attachments they are (null for an agent's page, which has none).
 */
export function LibraryPanelLayout({ sessionId = null, children }: { sessionId?: string | null; children: ReactNode }) {
  const { t } = useTranslation()
  const mobile = useIsMobile()
  const [view, setView] = useState<PanelPlace | null>(null)
  const [share, setShare] = useState(loadShare)
  const opener = useRef<HTMLElement | null>(null)
  const container = useRef<HTMLDivElement>(null)
  const panel = useRef<HTMLElement>(null)
  const titleId = useId()

  const open = useCallback((ref: LibraryRef, from?: HTMLElement | null) => {
    opener.current = from ?? null
    setView({ ref })
  }, [])
  const close = useCallback(() => {
    setView(null)
    const back = opener.current
    opener.current = null
    // Focus goes back to the chip that opened it, while it is still there.
    if (back?.isConnected) back.focus({ preventScroll: true })
  }, [])
  const openAttachments = useCallback((from?: HTMLElement | null) => {
    opener.current = from ?? null
    setView("attachments")
  }, [])
  const control = useMemo<LibraryPanelControl>(
    () => ({
      open,
      openAttachments: sessionId === null ? null : openAttachments,
      current: view === null || view === "attachments" ? null : view.ref,
      listing: view === "attachments",
      sessionId,
    }),
    [open, openAttachments, view, sessionId],
  )

  // Escape closes it, unless something on top took the key (a menu, a
  // dialog) or a text field elsewhere has it.
  const isOpen = view !== null
  useEffect(() => {
    if (!isOpen || mobile) return
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented || typingElsewhere(event.target, panel.current)) return
      event.preventDefault()
      close()
    }
    document.addEventListener("keydown", onKey)
    return () => document.removeEventListener("keydown", onKey)
  }, [isOpen, mobile, close])

  // What it shows takes focus: a newly opened item, a file opened from a
  // folder's list, the list again, another directory of it. The control
  // that led there is gone, so focus would fall out of the page.
  const sheetContent = useRef<HTMLDivElement>(null)
  const shownKey = view === null ? null : view === "attachments" ? view : shownKeyOf(view)
  useEffect(() => {
    if (shownKey === null) return
    ;(mobile ? sheetContent.current : panel.current)?.focus({ preventScroll: true })
  }, [shownKey, mobile])

  const startResize = (event: React.PointerEvent) => {
    const box = container.current
    if (!box || event.button !== 0) return
    event.preventDefault()
    const move = (e: PointerEvent) => {
      const rect = box.getBoundingClientRect()
      if (rect.width <= 0) return
      setShare(clampShare((rect.right - e.clientX) / rect.width))
    }
    const end = () => {
      window.removeEventListener("pointermove", move)
      window.removeEventListener("pointerup", end)
      window.removeEventListener("pointercancel", end)
      document.body.style.removeProperty("cursor")
      setShare((s) => {
        saveShare(s)
        return s
      })
    }
    document.body.style.cursor = "col-resize"
    window.addEventListener("pointermove", move)
    window.addEventListener("pointerup", end)
    window.addEventListener("pointercancel", end)
  }

  const resizeBy = (delta: number) =>
    setShare((s) => {
      const next = clampShare(s + delta)
      saveShare(next)
      return next
    })

  const pane = (sheet: boolean) =>
    view === "attachments" && sessionId !== null ? (
      <AttachmentsPane
        sessionId={sessionId}
        onOpen={(ref) => setView({ ref, back: "attachments" })}
        onClose={close}
        titleId={titleId}
        inSheet={sheet}
      />
    ) : (
      view &&
      view !== "attachments" && (
        <LibraryPreviewPane view={view} onNavigate={setView} onClose={close} titleId={titleId} inSheet={sheet} />
      )
    )

  return (
    <LibraryPanelContext.Provider value={control}>
      <div ref={container} className="flex h-full min-h-0">
        <div className="h-full min-h-0 min-w-0 flex-1">{children}</div>
        {view && !mobile && (
          <aside
            ref={panel}
            tabIndex={-1}
            aria-labelledby={titleId}
            data-library-panel
            // At least 18rem, and at most what leaves the conversation 22rem.
            className="relative flex h-full min-h-0 w-[clamp(18rem,var(--panel-share),calc(100%-22rem))] shrink-0 flex-col border-l bg-background outline-none"
            style={{ "--panel-share": `${(share * 100).toFixed(1)}%` } as CSSProperties}
          >
            <div
              role="separator"
              aria-orientation="vertical"
              aria-label={t("library.panel.resize")}
              aria-valuemin={Math.round(MIN_PANEL_SHARE * 100)}
              aria-valuemax={Math.round(MAX_PANEL_SHARE * 100)}
              aria-valuenow={Math.round(share * 100)}
              tabIndex={0}
              data-panel-resize
              className="absolute inset-y-0 -left-1.5 z-10 w-3 cursor-col-resize touch-none outline-none after:absolute after:inset-y-0 after:left-1/2 after:w-px after:-translate-x-1/2 hover:after:w-0.5 hover:after:bg-ring focus-visible:after:w-0.5 focus-visible:after:bg-ring"
              onPointerDown={startResize}
              onKeyDown={(e) => {
                if (e.key === "ArrowLeft") resizeBy(KEY_STEP)
                else if (e.key === "ArrowRight") resizeBy(-KEY_STEP)
                else return
                e.preventDefault()
              }}
            />
            {pane(false)}
          </aside>
        )}
      </div>
      {mobile && (
        <Sheet open={view !== null} onOpenChange={(next) => !next && close()}>
          <SheetContent
            ref={sheetContent}
            tabIndex={-1}
            side="right"
            showCloseButton={false}
            aria-describedby={undefined}
            data-library-panel
            className="gap-0 p-0 data-[side=right]:w-full data-[side=right]:sm:max-w-none"
          >
            {pane(true)}
          </SheetContent>
        </Sheet>
      )}
    </LibraryPanelContext.Provider>
  )
}

/** What a view shows, for moving focus when it changes. */
const shownKeyOf = (view: PanelView) =>
  [view.ref.sessionId ?? "", view.ref.itemId, view.ref.version ?? "", view.ref.path ?? "", view.directory ?? ""].join("/")
