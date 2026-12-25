// A terminal's colors: the background, foreground, cursor and selection
// from the app's own colors (index.css), and the 16 ANSI colors from VS
// Code's default light and dark terminal palettes.

export interface TerminalColors {
  background: string
  foreground: string
  cursor: string
  cursorAccent: string
  selectionBackground: string
  black: string
  red: string
  green: string
  yellow: string
  blue: string
  magenta: string
  cyan: string
  white: string
  brightBlack: string
  brightRed: string
  brightGreen: string
  brightYellow: string
  brightBlue: string
  brightMagenta: string
  brightCyan: string
  brightWhite: string
}

type Ansi = Omit<TerminalColors, "background" | "foreground" | "cursor" | "cursorAccent" | "selectionBackground">

/** VS Code's default dark terminal palette. */
export const ANSI_DARK: Ansi = {
  black: "#000000",
  red: "#cd3131",
  green: "#0dbc79",
  yellow: "#e5e510",
  blue: "#2472c8",
  magenta: "#bc3fbc",
  cyan: "#11a8cd",
  white: "#e5e5e5",
  brightBlack: "#666666",
  brightRed: "#f14c4c",
  brightGreen: "#23d18b",
  brightYellow: "#f5f543",
  brightBlue: "#3b8eea",
  brightMagenta: "#d670d6",
  brightCyan: "#29b8db",
  brightWhite: "#e5e5e5",
}

/** VS Code's default light terminal palette. */
export const ANSI_LIGHT: Ansi = {
  black: "#000000",
  red: "#cd3131",
  green: "#00bc00",
  yellow: "#949800",
  blue: "#0451a5",
  magenta: "#bc05bc",
  cyan: "#0598bc",
  white: "#555555",
  brightBlack: "#666666",
  brightRed: "#cd3131",
  brightGreen: "#14ce14",
  brightYellow: "#b5ba00",
  brightBlue: "#0451a5",
  brightMagenta: "#bc05bc",
  brightCyan: "#0598bc",
  brightWhite: "#a5a5a5",
}

/** Where the app's colors are read before the stylesheet is known (tests). */
const FALLBACK = {
  light: { background: "#ffffff", foreground: "#0f0f0f", ring: "#a3a3a3" },
  dark: { background: "#0f0f0f", foreground: "#f5f5f5", ring: "#737373" },
}

let canvas: CanvasRenderingContext2D | null | undefined

/**
 * Any CSS color (the app's are oklch) as `rgba()`, which xterm reads, with
 * `alpha` applied; null where it can't be worked out.
 */
function rgba(color: string, alpha = 1): string | null {
  if (canvas === undefined) {
    try {
      const element = document.createElement("canvas")
      element.width = element.height = 1
      canvas = element.getContext("2d", { willReadFrequently: true })
    } catch {
      canvas = null
    }
  }
  if (!canvas || color.trim() === "") return null
  canvas.clearRect(0, 0, 1, 1)
  canvas.fillStyle = "#000"
  canvas.fillStyle = color
  canvas.fillRect(0, 0, 1, 1)
  const [r, g, b, a] = canvas.getImageData(0, 0, 1, 1).data
  return `rgba(${r}, ${g}, ${b}, ${(((a ?? 255) / 255) * alpha).toFixed(3)})`
}

/** The app's color `name` (a CSS variable on the root) as xterm reads it. */
function appColor(name: string, fallback: string, alpha = 1): string {
  const value = typeof document === "undefined" ? "" : getComputedStyle(document.documentElement).getPropertyValue(name)
  return rgba(value, alpha) ?? rgba(fallback, alpha) ?? fallback
}

/** The colors of a terminal in the light or dark theme, as the page shows it now. */
export function terminalTheme(dark: boolean): TerminalColors {
  const fallback = dark ? FALLBACK.dark : FALLBACK.light
  const background = appColor("--background", fallback.background)
  const foreground = appColor("--foreground", fallback.foreground)
  return {
    background,
    foreground,
    cursor: foreground,
    cursorAccent: background,
    selectionBackground: appColor("--ring", fallback.ring, dark ? 0.5 : 0.4),
    ...(dark ? ANSI_DARK : ANSI_LIGHT),
  }
}
