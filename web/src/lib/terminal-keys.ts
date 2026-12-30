// The keys a terminal keeps from the program it runs, and how pasted text
// goes out. Everything else goes to the program, Escape and Tab included.
//
// - Windows and Linux: Ctrl+C with a selection copies it and clears the
//   selection (the program gets nothing); without one it is sent
//   (interrupt). Ctrl+Shift+C copies. Ctrl+V and Ctrl+Shift+V paste.
// - macOS: ⌘C copies and ⌘V pastes; Ctrl+C is always sent.
// - Ctrl+F (⌘F on macOS) opens the search box.
// - Ctrl+` toggles the panel (the panel's own shortcut, caught before the
//   terminal sees it); Ctrl+Shift+` leaves the terminal for its tab.

import { MAX_INPUT_BYTES } from "@/api/terminals"

/**
 * What a key does in a terminal:
 * - `send`: the program gets it (xterm turns it into input).
 * - `native`: the browser's own action (paste, copy on macOS); xterm
 *   ignores it.
 * - `copy`: copies the selection; `copy-clear` also clears it.
 * - `search`: opens the search box.
 * - `leave`: moves focus to the terminal's tab.
 */
export type TerminalKeyAction = "send" | "native" | "copy" | "copy-clear" | "search" | "leave"

export interface KeyLike {
  key: string
  code: string
  ctrlKey: boolean
  shiftKey: boolean
  altKey: boolean
  metaKey: boolean
}

/** The letter a key stands for: what it types when that is a Latin letter, else its place on a US keyboard. */
export function letterOf(event: Pick<KeyLike, "key" | "code">): string {
  if (/^[a-z]$/i.test(event.key)) return event.key.toLowerCase()
  return /^Key[A-Z]$/.test(event.code) ? event.code.slice(3).toLowerCase() : ""
}

/** What a key pressed in a terminal does (`mac`: the platform's own keys are ⌘). */
export function terminalKeyAction(event: KeyLike, { mac, hasSelection }: { mac: boolean; hasSelection: boolean }): TerminalKeyAction {
  const { ctrlKey: ctrl, shiftKey: shift, altKey: alt, metaKey: meta } = event
  if (event.code === "Backquote" && ctrl && !alt && !meta) return shift ? "leave" : "native"
  const letter = letterOf(event)
  if (mac) {
    if (meta && !ctrl && !alt) {
      if (letter === "c" && !shift) return "native"
      if (letter === "v" && !shift) return "native"
      if (letter === "f" && !shift) return "search"
    }
    return "send"
  }
  if (!ctrl || alt || meta) return "send"
  if (letter === "c") return shift ? "copy" : hasSelection ? "copy-clear" : "send"
  if (letter === "v") return "native"
  if (letter === "f" && !shift) return "search"
  return "send"
}

/** Whether this browser runs on macOS (or iOS, where a hardware keyboard has ⌘). */
export function isMacPlatform(nav: { platform?: string; userAgent?: string; userAgentData?: { platform?: string } } = navigator): boolean {
  const platform = nav.userAgentData?.platform || nav.platform || nav.userAgent || ""
  return /mac|iphone|ipad|ipod|ios/i.test(platform)
}

const encoder = new TextEncoder()

/** Input as messages of at most `max` bytes each, in order (a long paste is several). */
export function splitInput(data: string | Uint8Array, max = MAX_INPUT_BYTES): Uint8Array[] {
  const bytes = typeof data === "string" ? encoder.encode(data) : data
  if (bytes.length <= max) return bytes.length === 0 ? [] : [bytes]
  const out: Uint8Array[] = []
  for (let at = 0; at < bytes.length; at += max) out.push(bytes.subarray(at, at + max))
  return out
}
