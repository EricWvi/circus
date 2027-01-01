// The session's one composer state (see `composer-context.ts`): one text,
// one draft, one set of attachments and one way in for "insert into the
// message", whichever composer shows them. Around a session's page it holds
// the page's composer and the full view's floating one, which are never
// shown together; a composer outside one (the new session page's) makes its
// own.

import { useCallback, useImperativeHandle, useMemo, useRef, useState, type ComponentProps, type ReactNode, type Ref } from "react"

import { PromptInputProvider, PromptInputTextarea } from "@/components/ai-elements/prompt-input"
import { useComposerFiles } from "@/hooks/use-composer-files"
import { useComposerDraft } from "@/state/composer-drafts"

import { SharedComposerContext, type ComposerField, type SharedComposerHandle, type SharedComposerState } from "./composer-context"
import { ComposerTargetBridge } from "./composer-target"

/**
 * The composer state for `draftKey` (none kept in this browser when null),
 * its files attached to `attachTo` (see `useComposerFiles`). `insertable`:
 * text may be put in it from elsewhere (the Files tab's "Insert path"),
 * false where it can't be typed in. `ref` finds the field on screen (an
 * action that hands the turn back focuses it).
 */
export function SharedComposer({
  draftKey,
  attachTo,
  insertable,
  ref,
  children,
}: {
  draftKey: string | null
  attachTo: string | null
  insertable: boolean
  ref?: Ref<SharedComposerHandle>
  children: ReactNode
}) {
  const draft = useComposerDraft(draftKey)
  const files = useComposerFiles(draftKey, attachTo)
  // The composers' fields, in the order they came: the last is shown.
  const fields = useRef<ComposerField[]>([])
  const [fieldCount, setFieldCount] = useState(0)
  const addField = useCallback((field: ComposerField) => {
    fields.current = [...fields.current, field]
    setFieldCount(fields.current.length)
    return () => {
      fields.current = fields.current.filter((other) => other !== field)
      setFieldCount(fields.current.length)
    }
  }, [])
  const textarea = useCallback(() => fields.current.at(-1)?.textarea() ?? null, [])
  const reveal = useCallback(() => fields.current.at(-1)?.reveal?.(), [])
  useImperativeHandle(ref, () => ({ field: textarea }), [textarea])
  const { change, clear } = draft
  const state = useMemo<SharedComposerState>(() => ({ changed: change, clear, files, addField }), [change, clear, files, addField])
  // The text starts afresh with another draft.
  return (
    <PromptInputProvider key={draftKey} initialInput={draft.initial}>
      {/* The page's Files tab puts paths in it while a composer shows it. */}
      <ComposerTargetBridge textarea={textarea} reveal={reveal} changed={change} enabled={insertable && fieldCount > 0} />
      <SharedComposerContext.Provider value={state}>{children}</SharedComposerContext.Provider>
      {files?.hidden}
    </PromptInputProvider>
  )
}

/** Pasting keeps only text where there are no attachments: messages carry no inline files. */
const textOnlyPaste = () => {}

/**
 * The composer's editor, the same in every composer of the state: its
 * text, pasted images becoming attachments (unless `noFilesReason` says
 * why files can't be added), the keys that send. `disabledReason`
 * disables typing and says why in its place.
 */
export function ComposerTextarea({
  shared,
  placeholder,
  disabledReason,
  noFilesReason,
  ...props
}: {
  shared: SharedComposerState
  placeholder: string
  disabledReason: string | null
  noFilesReason: string | null
} & Omit<ComponentProps<typeof PromptInputTextarea>, "placeholder" | "disabled" | "onPaste" | "onChange" | "title">) {
  const { files, changed } = shared
  return (
    <PromptInputTextarea
      placeholder={disabledReason ?? placeholder}
      title={disabledReason ?? undefined}
      disabled={disabledReason !== null}
      onPaste={(noFilesReason === null && files?.onPaste) || textOnlyPaste}
      onChange={(e) => changed(e.currentTarget.value)}
      rows={1}
      {...props}
    />
  )
}
