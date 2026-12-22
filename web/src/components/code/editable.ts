import type { CodeLanguage } from "./languages"

export interface CodeEditorProps {
  value: string
  /** Called with the whole text after each edit. */
  onChange?: (value: string) => void
  /** A language's name or alias (languages.ts); plain text for one it doesn't have. */
  language?: string
  /** Can't be edited, but still takes focus. */
  readOnly?: boolean
  /** Shown while there is no text. */
  placeholder?: string
  /** Takes focus once it is there, unless the user has put it somewhere else meanwhile. */
  autoFocus?: boolean
  /** The height it has at least, in lines of code. */
  minLines?: number
  /** The height it has at most, a CSS length; the code scrolls inside. */
  maxHeight?: string
  className?: string
  id?: string
  "aria-label"?: string
  "aria-labelledby"?: string
  "aria-describedby"?: string
  "aria-invalid"?: boolean
  "aria-busy"?: boolean
}

/** What the frame hands to the part that is edited: `attributes` go on the element that has focus. */
export interface EditableProps extends Pick<CodeEditorProps, "value" | "onChange" | "placeholder"> {
  language: CodeLanguage
  readOnly: boolean
  autoFocus: boolean
  attributes: Record<string, string>
}

/**
 * Whether an `autoFocus` editor that has just loaded may take focus: it is on
 * nothing, or on something the editor is inside of (its dialog).
 */
export function focusIsFree(editor: HTMLElement) {
  const active = document.activeElement
  return active === null || active.contains(editor)
}

/**
 * For the `onOpenAutoFocus` of a dialog with an `autoFocus` editor in it:
 * focuses the editor, or the dialog while the editor loads, which then takes
 * the focus over.
 */
export function focusEditorOnOpen(event: Event) {
  event.preventDefault()
  const dialog = event.currentTarget as HTMLElement
  const editor = dialog.querySelector<HTMLElement>('[data-slot="code-editor"] :is([role="textbox"], textarea)')
  ;(editor ?? dialog).focus()
}
