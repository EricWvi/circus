// How many character cells fit in an area, before xterm is loaded: the
// size a new terminal asks for. The terminal fits itself once it shows and
// sends its size if this was off.

import { TERMINAL_COLS, TERMINAL_ROWS } from "@/api/terminals"

/** The room around a terminal's cells inside its tab, in pixels. */
export const TERMINAL_PADDING = { top: 6, right: 4, bottom: 2, left: 12 } as const

/** Room xterm keeps for its scroll bar. */
const SCROLLBAR = 14

/** The size of one cell of `font` at `fontSize` pixels, measured in the page. */
function cellSize(fontFamily: string, fontSize: number): { width: number; height: number } {
  const probe = document.createElement("span")
  probe.textContent = "W".repeat(32)
  probe.style.cssText = `position:absolute;visibility:hidden;white-space:pre;font-family:${fontFamily};font-size:${fontSize}px;line-height:normal`
  document.body.appendChild(probe)
  const box = probe.getBoundingClientRect()
  probe.remove()
  return { width: box.width / 32 || fontSize * 0.6, height: box.height || fontSize * 1.2 }
}

/** The cells that fit in an area of `width` by `height` pixels (a tab's content). */
export function cellsFor(width: number, height: number, font: { fontFamily: string; fontSize: number }): { cols: number; rows: number } {
  const cell = cellSize(font.fontFamily, font.fontSize)
  const cols = Math.floor((width - TERMINAL_PADDING.left - TERMINAL_PADDING.right - SCROLLBAR) / cell.width)
  const rows = Math.floor((height - TERMINAL_PADDING.top - TERMINAL_PADDING.bottom) / cell.height)
  return {
    cols: Math.min(TERMINAL_COLS.max, Math.max(TERMINAL_COLS.min, Number.isFinite(cols) ? cols : 80)),
    rows: Math.min(TERMINAL_ROWS.max, Math.max(TERMINAL_ROWS.min, Number.isFinite(rows) ? rows : 24)),
  }
}
