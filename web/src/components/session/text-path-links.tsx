// A main session's page: paths written in its conversation (messages, and
// the commands, output and results of Bash, Grep and Glob cards) open in
// a file's tab on ⌘/Ctrl+click (`lib/text-path-links.ts`). Inside the tab
// panel's layout, where the panel opens files; not in an agent's dialog,
// which has no panel.

import { useEffect, useRef, type RefObject } from "react"

import { useFileOpener } from "@/components/files/open-file"
import { i18n } from "@/i18n/i18n"
import { isMacPlatform } from "@/lib/terminal-keys"
import { attachTextPathLinks } from "@/lib/text-path-links"

export function TextPathLinks({ target }: { target: RefObject<HTMLElement | null> }) {
  const opener = useFileOpener()
  // The latest opener, read at a click: the listeners stay put while the page renders.
  const latest = useRef(opener)
  useEffect(() => {
    latest.current = opener
  })
  const enabled = opener !== null
  useEffect(() => {
    const element = target.current
    if (!element || !enabled) return
    const mac = isMacPlatform()
    return attachTextPathLinks(element, {
      mac,
      canOpen: (path) => latest.current?.tabPath(path) != null,
      open: (path, line) => {
        const tabPath = latest.current?.tabPath(path)
        if (tabPath) latest.current?.open(tabPath, line)
      },
      hint: () => i18n.t(mac ? "files.pathHintMac" : "files.pathHint"),
    })
  }, [target, enabled])
  return null
}
