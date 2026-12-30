// A terminal's xterm instance, as thin as can be: xterm.js with the fit,
// WebGL (the DOM renderer when no WebGL context can be had, or after one is
// lost), web-links, search and Unicode 11 add-ons, and a link provider for
// files' paths in the output (`text-paths.ts`), opened by the page. Loaded with `import()`
// the first time a terminal is shown, so none of it is in the main bundle.
// The manager (`state/terminals.ts`) owns what this makes.

import { FitAddon } from "@xterm/addon-fit"
import { SearchAddon } from "@xterm/addon-search"
import { Unicode11Addon } from "@xterm/addon-unicode11"
import { WebLinksAddon } from "@xterm/addon-web-links"
import { WebglAddon } from "@xterm/addon-webgl"
import { Terminal, type ILink, type ILinkDecorations, type ITheme } from "@xterm/xterm"
import "@xterm/xterm/css/xterm.css"

import type { TerminalInfo } from "@/api/terminals"
import type { TerminalSize, TerminalStyle, TerminalView, TerminalViewHooks } from "@/state/terminals"

import { isMacPlatform, terminalKeyAction } from "./terminal-keys"
import { rowPaths } from "./terminal-paths"
import { terminalTheme } from "./terminal-theme"

/** Lines kept above the screen. */
export const TERMINAL_SCROLLBACK = 5000

/** What the page gives an instance besides the manager's hooks. */
export interface XtermOptions {
  /** The hint shown while a link is pointed at ("Ctrl+click to open"). */
  linkHint: (mac: boolean) => string
  /** The hint shown while a file's path is pointed at with Ctrl (⌘) held ("Ctrl+click to open the file"). */
  pathHint: (mac: boolean) => string
}

/**
 * Copies the selection: the browser's copy command first (works without a
 * secure context; xterm puts its selection in the copy), else the
 * Clipboard API. The same order as `copyText` (`clipboard.ts`), which does
 * it on a hidden field for text that isn't selected.
 */
function copySelection(terminal: Terminal) {
  const text = terminal.getSelection()
  if (text === "") return
  let copied = false
  try {
    copied = document.execCommand("copy")
  } catch {
    copied = false
  }
  if (!copied) void navigator.clipboard?.writeText(text).catch(() => {})
}

export function createXtermView(info: TerminalInfo, hooks: TerminalViewHooks, style: TerminalStyle, options: XtermOptions): TerminalView {
  const mac = isMacPlatform()
  const terminal = new Terminal({
    cols: Math.max(2, info.cols),
    rows: Math.max(1, info.rows),
    scrollback: TERMINAL_SCROLLBACK,
    fontFamily: style.fontFamily,
    fontSize: style.fontSize,
    theme: terminalTheme(style.dark),
    allowProposedApi: true,
    screenReaderMode: false,
    macOptionIsMeta: false,
    cursorInactiveStyle: "outline",
    // OSC 8 links open as the plain ones do.
    linkHandler: {
      activate: (event, uri) => openLink(event, uri),
      allowNonHttpProtocols: false,
    },
  })
  const fit = new FitAddon()
  const search = new SearchAddon()
  terminal.loadAddon(fit)
  terminal.loadAddon(search)
  terminal.loadAddon(new Unicode11Addon())
  terminal.unicode.activeVersion = "11"

  // The element xterm opens in; it moves between the tabs' elements.
  const root = document.createElement("div")
  root.className = "relative h-full w-full"
  const hint = document.createElement("div")
  hint.className =
    "pointer-events-none absolute z-10 hidden rounded-md border bg-popover px-2 py-1 font-sans text-xs text-popover-foreground shadow-md"
  hint.setAttribute("aria-hidden", "true")
  hint.setAttribute("data-terminal-hint", "")

  function openLink(event: MouseEvent, uri: string) {
    // Ctrl+click (⌘+click on macOS) opens it; a plain click selects text as usual.
    if (!(mac ? event.metaKey : event.ctrlKey)) return
    window.open(uri, "_blank", "noopener,noreferrer")
  }

  const showHint = (event: MouseEvent, text: string) => {
    hint.textContent = text
    const box = root.getBoundingClientRect()
    hint.style.left = `${Math.max(0, event.clientX - box.left + 12)}px`
    hint.style.top = `${Math.max(0, event.clientY - box.top + 16)}px`
    hint.classList.remove("hidden")
  }
  const held = (event: MouseEvent) => (mac ? event.metaKey : event.ctrlKey)

  terminal.loadAddon(
    new WebLinksAddon(openLink, {
      hover: (event) => showHint(event, options.linkHint(mac)),
      leave: () => hint.classList.add("hidden"),
    }),
  )
  // Files' paths: underlined, a hand and the hint only while Ctrl (⌘) is
  // held over one; a Ctrl+click (⌘+click) opens it in the session's tab
  // panel, relative to the session's working directory (the shell's own
  // directory isn't known). URLs stay the web links' own. A path the
  // terminal wrapped over rows is one link over them (`terminal-paths.ts`).
  // The key's state is followed as it goes down and up (and lost with the
  // window's focus), so the path the pointer rests on is underlined, the
  // hand and the hint shown, or all three taken off at once, without the
  // pointer moving. xterm takes a link's first decorations as it is
  // hovered, then puts its own object with setters in `link.decorations`
  // (after calling `hover`): later changes go through that object.
  let modifier = false
  type PathLink = ILink & { decorations: ILinkDecorations }
  let resting: { link: PathLink; event: MouseEvent } | null = null
  const decorate = () => {
    if (!resting) return
    resting.link.decorations.pointerCursor = modifier
    resting.link.decorations.underline = modifier
    if (modifier) showHint(resting.event, options.pathHint(mac))
    else hint.classList.add("hidden")
  }
  const onKey = (event: KeyboardEvent) => {
    const now = mac ? event.metaKey : event.ctrlKey
    if (now === modifier) return
    modifier = now
    decorate()
  }
  const onWindowBlur = () => {
    if (!modifier) return
    modifier = false
    decorate()
  }
  window.addEventListener("keydown", onKey, true)
  window.addEventListener("keyup", onKey, true)
  window.addEventListener("blur", onWindowBlur)
  terminal.registerLinkProvider({
    provideLinks: (y, callback) => {
      const buffer = terminal.buffer.active
      const links = rowPaths((index) => buffer.getLine(index), y).map((found) => {
        const link: PathLink = {
          range: found.range,
          text: found.text,
          decorations: { pointerCursor: modifier, underline: modifier },
          activate: (event: MouseEvent) => {
            if (held(event)) hooks.onOpenPath(found.path.path, found.path.line)
          },
          hover: (event: MouseEvent) => {
            modifier = held(event)
            resting = { link, event }
            // The hint at once; the decorations once xterm has put its own object in place.
            if (modifier) showHint(event, options.pathHint(mac))
            else hint.classList.add("hidden")
            queueMicrotask(decorate)
          },
          leave: () => {
            if (resting?.link === link) resting = null
            hint.classList.add("hidden")
          },
        }
        return link
      })
      callback(links.length > 0 ? links : undefined)
    },
  })

  terminal.attachCustomKeyEventHandler((event) => {
    const action = terminalKeyAction(event, { mac, hasSelection: terminal.hasSelection() })
    if (action === "send") return true
    // keyup and keypress of a kept key do nothing either.
    if (event.type !== "keydown") return false
    switch (action) {
      case "native":
        // The browser's own paste or copy: xterm's paste and copy handlers take it from there.
        return false
      case "copy":
        event.preventDefault()
        copySelection(terminal)
        return false
      case "copy-clear":
        event.preventDefault()
        copySelection(terminal)
        terminal.clearSelection()
        return false
      case "search":
        event.preventDefault()
        hooks.onKey("search")
        return false
      case "leave":
        event.preventDefault()
        hooks.onKey("leave")
        return false
    }
  })
  terminal.onData((data) => hooks.onData(data))

  let opened = false
  let webgl: WebglAddon | null = null
  let focused = false
  const onFocus = () => {
    focused = true
    hooks.onFocusChange(true)
  }
  const onBlur = () => {
    focused = false
    hooks.onFocusChange(false)
  }

  /**
   * Whether the terminal's element is laid out: not in the panel's hidden
   * holder (`display: none`) or a hidden tab, where xterm would measure its
   * cells, and fit, as zero.
   */
  const laidOut = () => root.isConnected && root.clientWidth > 0 && root.clientHeight > 0

  function open() {
    if (opened || !laidOut()) return
    opened = true
    terminal.open(root)
    root.appendChild(hint)
    terminal.textarea?.addEventListener("focus", onFocus)
    terminal.textarea?.addEventListener("blur", onBlur)
    try {
      const addon = new WebglAddon()
      addon.onContextLoss(() => {
        // Back to the DOM renderer.
        addon.dispose()
        webgl = null
      })
      terminal.loadAddon(addon)
      webgl = addon
    } catch {
      // No WebGL here: xterm's DOM renderer draws it.
      webgl = null
    }
  }

  // A text preview's find marks its matches in the same colors (`--find-match`, `--find-current` in index.css).
  const searchDecorations = (dark: boolean) => ({
    matchBackground: dark ? "#515c6a" : "#e8d87a",
    matchOverviewRuler: dark ? "#d18616" : "#a8860a",
    activeMatchBackground: dark ? "#9e6a03" : "#f6b94a",
    activeMatchColorOverviewRuler: dark ? "#d18616" : "#a8860a",
  })
  let dark = style.dark

  return {
    write: (data, done) => terminal.write(data, done),
    reset: () => terminal.reset(),
    attach(element) {
      if (root.parentElement !== element) element.appendChild(root)
      open()
    },
    detach(element) {
      if (root.parentElement === element) element.removeChild(root)
    },
    fit(): TerminalSize | null {
      // Neither fitted nor measured while it isn't laid out: no size, so no resize goes out.
      if (!laidOut()) return null
      open()
      const size = fit.proposeDimensions()
      if (!size || !Number.isFinite(size.cols) || !Number.isFinite(size.rows)) return null
      if (size.cols !== terminal.cols || size.rows !== terminal.rows) terminal.resize(size.cols, size.rows)
      return { cols: size.cols, rows: size.rows }
    },
    focus() {
      // Shown a moment ago, it may not have been opened yet.
      open()
      terminal.focus()
    },
    hasFocus: () => focused,
    setStyle(next) {
      dark = next.dark
      terminal.options.fontFamily = next.fontFamily
      terminal.options.fontSize = next.fontSize
      terminal.options.theme = terminalTheme(next.dark) as ITheme
      webgl?.clearTextureAtlas()
    },
    setInputEnabled(enabled) {
      terminal.options.disableStdin = !enabled
    },
    find: (term, direction) =>
      direction === "next"
        ? search.findNext(term, { decorations: searchDecorations(dark) })
        : search.findPrevious(term, { decorations: searchDecorations(dark) }),
    clearSearch() {
      search.clearDecorations()
      terminal.clearSelection()
    },
    dispose() {
      window.removeEventListener("keydown", onKey, true)
      window.removeEventListener("keyup", onKey, true)
      window.removeEventListener("blur", onWindowBlur)
      terminal.textarea?.removeEventListener("focus", onFocus)
      terminal.textarea?.removeEventListener("blur", onBlur)
      if (focused) hooks.onFocusChange(false)
      terminal.dispose()
      root.remove()
    },
  }
}
