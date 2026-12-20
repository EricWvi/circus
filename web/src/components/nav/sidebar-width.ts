import { useCallback, useState } from "react"

/** The sidebar's width beside the rail, in CSS pixels: the default, and how narrow or wide a drag may take it. */
export const SIDEBAR_WIDTH = { initial: 288, min: 224, max: 448 } as const

/** Where this browser keeps the width the user dragged the sidebar to. */
const STORAGE_KEY = "circus.sidebarWidth"

const clamp = (width: number) => Math.round(Math.min(SIDEBAR_WIDTH.max, Math.max(SIDEBAR_WIDTH.min, width)))

function storedWidth(): number {
  try {
    const raw = Number(window.localStorage.getItem(STORAGE_KEY))
    return Number.isFinite(raw) && raw > 0 ? clamp(raw) : SIDEBAR_WIDTH.initial
  } catch {
    return SIDEBAR_WIDTH.initial
  }
}

function store(width: number) {
  try {
    window.localStorage.setItem(STORAGE_KEY, String(width))
  } catch {
    // Not kept: the next page load starts from the default.
  }
}

/** The sidebar's width, kept in this browser, and a way to change it. */
export function useSidebarWidth() {
  const [width, setWidth] = useState(storedWidth)
  const change = useCallback((next: number, keep: boolean) => {
    const w = clamp(next)
    setWidth(w)
    if (keep) store(w)
  }, [])
  return { width, change }
}
