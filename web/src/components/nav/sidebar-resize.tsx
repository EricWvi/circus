import type { KeyboardEvent, PointerEvent } from "react"
import { useTranslation } from "react-i18next"

import { SIDEBAR_WIDTH } from "./sidebar-width"

/** How far an arrow key moves the edge. */
const KEY_STEP = 16

/**
 * The sidebar's right edge, dragged to make it narrower or wider (a double
 * click goes back to the default); with focus, the arrow keys move it.
 * `left`: where the sidebar starts, in CSS pixels from the window's left.
 */
export function SidebarResizeHandle({
  width,
  left,
  onChange,
}: {
  width: number
  left: number
  onChange: (width: number, keep: boolean) => void
}) {
  const { t } = useTranslation()
  const root = document.documentElement

  const onPointerDown = (event: PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return
    event.preventDefault()
    const handle = event.currentTarget
    handle.setPointerCapture(event.pointerId)
    // No width transition, no text selection and one cursor while dragging.
    root.dataset.sidebarResizing = ""
    let last = width
    const move = (e: globalThis.PointerEvent) => {
      last = e.clientX - left
      onChange(last, false)
    }
    const end = () => {
      handle.removeEventListener("pointermove", move)
      handle.removeEventListener("pointerup", end)
      handle.removeEventListener("pointercancel", end)
      delete root.dataset.sidebarResizing
      onChange(last, true)
    }
    handle.addEventListener("pointermove", move)
    handle.addEventListener("pointerup", end)
    handle.addEventListener("pointercancel", end)
  }

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const step = event.key === "ArrowLeft" ? -KEY_STEP : event.key === "ArrowRight" ? KEY_STEP : 0
    if (event.key === "Home") onChange(SIDEBAR_WIDTH.min, true)
    else if (event.key === "End") onChange(SIDEBAR_WIDTH.max, true)
    else if (step !== 0) onChange(width + step, true)
    else return
    event.preventDefault()
  }

  return (
    <div
      role="separator"
      aria-orientation="vertical"
      aria-label={t("sidebar.resize")}
      aria-valuenow={width}
      aria-valuemin={SIDEBAR_WIDTH.min}
      aria-valuemax={SIDEBAR_WIDTH.max}
      tabIndex={0}
      data-sidebar-resize
      onPointerDown={onPointerDown}
      onKeyDown={onKeyDown}
      onDoubleClick={() => onChange(SIDEBAR_WIDTH.initial, true)}
      // A few pixels either side of the border; the line darkens while hovered, dragged or focused.
      className="absolute inset-y-0 -right-1 z-20 w-2 cursor-col-resize touch-none outline-none after:absolute after:inset-y-0 after:left-1/2 after:w-0.5 after:-translate-x-1/2 after:transition-colors hover:after:bg-sidebar-ring/60 focus-visible:after:bg-sidebar-ring in-data-[sidebar-resizing]:after:bg-sidebar-ring/60"
    />
  )
}
