// A file's name (or path) in a tool card's title row, a tool group's row
// or a file change's list, as what opens the file in the tab panel. It
// stands beside the row's toggle, never inside it (see `ToolHeader`'s
// `richTitle`), and looks like the rest of the title until it is pointed
// at or focused. `useFileTitle` (`tool-file-title.tsx`) puts it in a label.

import type { KeyboardEvent } from "react"
import { useTranslation } from "react-i18next"

/**
 * A file's name that opens its tab: inline in the text it stands in (so a
 * truncated title still ends in an ellipsis), a button for the keyboard
 * and screen readers (Enter, Space), above the toggle it lies over.
 */
export function FileName({ text, open }: { text: string; open: () => void }) {
  const { t } = useTranslation()
  const onKeyDown = (event: KeyboardEvent) => {
    if (event.key === "Enter") {
      event.preventDefault()
      open()
    } else if (event.key === " ") {
      // Pressed on release, as a button is; the page doesn't scroll.
      event.preventDefault()
    }
  }
  return (
    <span
      role="button"
      tabIndex={0}
      aria-label={t("session.tool.openFile", { name: text })}
      className="pointer-events-auto relative z-10 cursor-pointer rounded-sm outline-none underline-offset-4 hover:underline focus-visible:underline focus-visible:ring-2 focus-visible:ring-ring/50"
      onClick={open}
      onKeyDown={onKeyDown}
      onKeyUp={(event) => {
        if (event.key === " ") open()
      }}
      data-tool-file={text}
    >
      {text}
    </span>
  )
}
