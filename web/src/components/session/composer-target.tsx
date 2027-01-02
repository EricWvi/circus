// The session page's composer as a place other parts of the page put text
// in: the Files tab's "Insert path in message". The page provides a target
// (`ComposerTargetProvider`) and says why the composer can't be typed in
// (a read-only session, a broken one, one that is gone: the composer's own
// words); the composer, while it is there, gives the target its way of
// inserting text at the caret (`ComposerTargetBridge`). Outside a session's
// page (an agent's dialog) there is no target.

import { useContext, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react"

import { usePromptInputController } from "@/components/ai-elements/prompt-input"

import { ComposerTarget, ComposerTargetContext, insertAt, type ComposerInsert } from "./composer-target-context"

/**
 * Around a main session's page: `reason` says why its composer can't be
 * typed in, null when it can. Where the page inside gives its reason itself
 * (`ComposerTargetReason`: the shell around the new session page and a
 * session's page), leave it out.
 */
export function ComposerTargetProvider({ reason, children }: { reason?: string | null; children: ReactNode }) {
  const [target] = useState(() => new ComposerTarget())
  useEffect(() => {
    if (reason !== undefined) target.set({ reason })
  }, [target, reason])
  return <ComposerTargetContext.Provider value={target}>{children}</ComposerTargetContext.Provider>
}

/**
 * The page's word on why its composer can't be typed in (null: it can), to
 * the target around it; taken back as it unmounts or says another, so the
 * next page (the next session's, which may be loading) isn't told this one's.
 */
export function ComposerTargetReason({ reason }: { reason: string | null }) {
  const target = useContext(ComposerTargetContext)
  useEffect(() => {
    target?.set({ reason })
    return () => target?.set({ reason: null })
  }, [target, reason])
  return null
}

/**
 * Inside the composer's input provider: gives the page's target the way to
 * insert text, as long as a composer is there and can be typed in.
 * `textarea` finds the field shown; `reveal` shows it first where it is put
 * away (the full view's floating composer); `changed` is told the new text
 * (the draft keeps it, as typing does).
 */
export function ComposerTargetBridge({
  textarea,
  reveal,
  changed,
  enabled,
}: {
  textarea: () => HTMLTextAreaElement | null
  reveal?: () => void
  changed: (value: string) => void
  enabled: boolean
}) {
  const target = useContext(ComposerTargetContext)
  const controller = usePromptInputController()
  // The latest of each, read when a path goes in: the target's insert stays the same while the text changes.
  const latest = useRef({ input: controller.textInput, textarea, reveal, changed })
  useLayoutEffect(() => {
    latest.current = { input: controller.textInput, textarea, reveal, changed }
  })
  useEffect(() => {
    if (!target || !enabled) return
    const insert: ComposerInsert = (text) => {
      const now = latest.current
      now.reveal?.()
      const field = now.textarea()
      const value = now.input.value
      const start = field?.selectionStart ?? value.length
      const end = field?.selectionEnd ?? start
      const next = insertAt(value, start, end, text)
      now.input.setInput(next.value)
      now.changed(next.value)
      // Once the field shows the new text: focus and the caret after what
      // went in. A field being revealed may come a frame or two later.
      const focusField = (tries: number) =>
        requestAnimationFrame(() => {
          const at = latest.current.textarea()
          if (!at) {
            if (tries > 0) focusField(tries - 1)
            return
          }
          at.focus({ preventScroll: true })
          at.setSelectionRange(next.caret, next.caret)
        })
      focusField(3)
    }
    target.set({ insert })
    return () => target.set({ insert: null })
  }, [target, enabled])
  return null
}
