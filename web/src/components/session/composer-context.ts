// A session's one composer state, shared by the composers that show it: the
// page's (`SessionPrompt`) and the full view's floating one. The text
// (`PromptInputProvider`), the draft kept in this browser, the attachments
// and where "insert into the message" goes live once, in
// `SharedComposer` (`composer-shared.tsx`); each composer only lays out its
// own controls around the same editor.

import { createContext, useContext, useLayoutEffect, useRef, type RefObject } from "react"

import type { MessageAttachment } from "@/api/types"
import type { PromptInputMessage } from "@/components/ai-elements/prompt-input"
import type { ComposerFiles } from "@/hooks/use-composer-files"

/** A composer's text field, as the shared state finds it to insert text. */
export interface ComposerField {
  textarea: () => HTMLTextAreaElement | null
  /** Shows the field first when it isn't there (a composer put away). */
  reveal?: () => void
}

export interface SharedComposerState {
  /** Takes each edit of the text (the draft writes it once typing pauses). */
  changed: (text: string) => void
  /** Drops the draft, after a send. */
  clear: () => void
  /** The attachments; null where the composer takes none. */
  files: ComposerFiles | null
  /**
   * Registers a composer's field while it is on screen; returns the undo.
   * Text put in the message goes to the last one registered that is still
   * there: the floating composer while it is shown, else the page's. With
   * none on screen, nothing can be put in the message.
   */
  addField: (field: ComposerField) => () => void
}

export const SharedComposerContext = createContext<SharedComposerState | null>(null)

/** The session's shared composer state; null outside one (a composer then keeps its own). */
export const useSharedComposer = () => useContext(SharedComposerContext)

/** What the page holding a shared composer state reaches of it. */
export interface SharedComposerHandle {
  /** The field of the composer on screen (the last registered), if any. */
  field: () => HTMLTextAreaElement | null
}

/**
 * A composer's submit: sends the trimmed text with the attachments once
 * nothing blocks it, then drops the draft and the attachments sent. A
 * rejected promise keeps both (the input keeps the text). `blocked`: why
 * nothing can be sent now; `attachBlocked`: attachments not ready.
 */
export function composerSubmit(
  shared: SharedComposerState,
  {
    pending,
    blocked,
    onSend,
  }: {
    pending: boolean
    blocked: string | null
    onSend: (text: string, attachments: MessageAttachment[]) => void | Promise<void>
  },
) {
  return async ({ text }: PromptInputMessage) => {
    const { files } = shared
    const attachments = files?.views ?? []
    const trimmed = text.trim()
    if (pending || blocked || files?.sendBlocked || (!trimmed && attachments.length === 0)) throw new Error("nothing to send")
    await onSend(
      trimmed,
      attachments.map((a) => a.attachment!),
    )
    // Dropped here, not when the provider empties the input: a send that
    // leaves the page unmounts the composer first. Attachments added
    // meanwhile stay.
    shared.clear()
    files?.store.sent(
      files.key,
      attachments.map((a) => a.id),
    )
  }
}

/**
 * Registers the composer in `box` as where text put in the message goes,
 * while it is mounted and `onScreen` (see `addField`); `reveal` shows its
 * field first when it isn't there.
 */
export function useComposerField(
  shared: SharedComposerState | null,
  box: RefObject<HTMLElement | null>,
  reveal?: () => void,
  onScreen = true,
) {
  const latestReveal = useRef(reveal)
  useLayoutEffect(() => {
    latestReveal.current = reveal
  })
  const addField = shared?.addField
  useLayoutEffect(
    () =>
      onScreen
        ? addField?.({
            textarea: () => box.current?.querySelector("textarea") ?? null,
            reveal: () => latestReveal.current?.(),
          })
        : undefined,
    [addField, box, onScreen],
  )
}
