import {
  PromptInput,
  PromptInputBody,
  PromptInputFooter,
  PromptInputHeader,
  PromptInputProvider,
  PromptInputSubmit,
  PromptInputTextarea,
  PromptInputTools,
  type PromptInputMessage,
} from "@/components/ai-elements/prompt-input"
import { DisabledReason } from "@/components/disabled-reason"
import type { MessageAttachment } from "@/api/types"
import { useComposerFiles } from "@/hooks/use-composer-files"
import { useComposerDraft } from "@/state/composer-drafts"
import { useCallback, useRef, type ReactNode } from "react"

import { AttachMenu, AttachmentList, DropHint } from "./composer-attachments"
import { ComposerTargetBridge } from "./composer-target"

/** Pasting keeps only text where there are no attachments: messages carry no inline files. */
const textOnlyPaste = () => {}

export function SessionPrompt({
  busy = false,
  pending = false,
  pendingLabel,
  placeholder,
  sendDisabledReason = null,
  attachDisabledReason = null,
  disabledReason = null,
  onSend,
  onStop,
  tools,
  context,
  actions,
  draftKey = null,
  attachTo = null,
}: {
  /** A turn is running; the submit button stops it. */
  busy?: boolean
  /** The message is being sent; the input keeps its text until it succeeds. */
  pending?: boolean
  /** The submit button's label while pending; "Sending…" by default. */
  pendingLabel?: string
  /** What the empty input says: whom the message goes to. */
  placeholder: string
  /**
   * Why nothing can be sent or stopped right now (e.g. disconnected); typing
   * still works. Null when sending works.
   */
  sendDisabledReason?: string | null
  /**
   * Why no file can be added right now (e.g. disconnected: an upload needs
   * the server): the attach button, dropping and pasting files. What is
   * attached already stays, and typing still works. Null when files can be
   * added.
   */
  attachDisabledReason?: string | null
  /** Why the whole composer is disabled, typing included. Null when it isn't. */
  disabledReason?: string | null
  /**
   * A rejected promise keeps the text (and the attachments) for another
   * try. The attachments are ready (uploaded or copied); the text may be
   * empty when there are some.
   */
  onSend: (text: string, attachments: MessageAttachment[]) => void | Promise<void>
  onStop?: () => void
  /** Controls in the composer's bottom left corner. */
  tools?: ReactNode
  /** Right of `tools`, kept with the last of them when they wrap (the context ring). */
  context?: ReactNode
  /** Controls right of `tools`, just left of the submit button. */
  actions?: ReactNode
  /**
   * Where the unsent text is kept in this browser (see `composer-drafts`),
   * so it comes back after a reload; null keeps nothing.
   */
  draftKey?: string | null
  /**
   * The session files are attached to; empty for a new session's composer
   * (pending attachments its first message takes); null takes none.
   */
  attachTo?: string | null
}) {
  const status = pending ? "submitted" : busy ? "streaming" : "ready"
  const composer = useRef<HTMLDivElement>(null)
  const composerField = useCallback(() => composer.current?.querySelector("textarea") ?? null, [])
  const draft = useComposerDraft(draftKey)
  // Files dropped or pasted become attachments of the session, which the
  // message carries once they are all uploaded.
  const files = useComposerFiles(draftKey, attachTo)
  const attachments = files?.views ?? []
  const attachBlocked = files?.sendBlocked ?? null
  // While a turn runs, the button stops it: attachments that aren't ready
  // only keep Enter from sending.
  const blocked = disabledReason ?? sendDisabledReason ?? (busy ? null : attachBlocked)
  const noFilesReason = disabledReason ?? attachDisabledReason
  const handleSubmit = async ({ text }: PromptInputMessage) => {
    const trimmed = text.trim()
    if (pending || blocked || attachBlocked || (!trimmed && attachments.length === 0)) throw new Error("nothing to send")
    const sending = attachments
    await onSend(trimmed, sending.map((a) => a.attachment!))
    // Dropped here, not when the provider empties the input: a send that
    // leaves the page unmounts the composer first. Attachments added
    // meanwhile stay.
    draft.clear()
    files?.store.sent(
      files.key,
      sending.map((a) => a.id),
    )
  }

  // The provider keeps the text when sending fails. The tree stays the same
  // whatever is disabled, so a draft survives a reconnect; it starts afresh
  // with another draft.
  return (
    <PromptInputProvider key={draftKey} initialInput={draft.initial}>
      {/* The page's Files tab puts paths in it (a main session's page). */}
      <ComposerTargetBridge textarea={composerField} changed={draft.change} enabled={disabledReason === null} />
      <div ref={composer} className="relative" {...(files && noFilesReason === null ? files.dropTarget : {})} data-composer>
      <PromptInput onSubmit={handleSubmit}>
        {files && (files.views.length > 0 || files.note !== null) && (
          <PromptInputHeader className="p-0">
            <AttachmentList files={files} />
          </PromptInputHeader>
        )}
        <PromptInputBody>
          <PromptInputTextarea
            placeholder={disabledReason ?? placeholder}
            title={disabledReason ?? undefined}
            disabled={disabledReason !== null}
            onPaste={(noFilesReason === null && files?.onPaste) || textOnlyPaste}
            onChange={(e) => draft.change(e.currentTarget.value)}
            // One line when empty, growing with the text. The footer's row
            // already spaces the last line from the button; the sides line
            // the text up with the footer controls' icons.
            rows={1}
            className="min-h-0 px-4.5 pt-3.5 pb-1"
          />
        </PromptInputBody>
        <PromptInputFooter>
          <PromptInputTools className="min-w-0 flex-wrap">
            {files && <AttachMenu files={files} disabledReason={noFilesReason} />}
            {tools}
            {context}
          </PromptInputTools>
          <div className="flex shrink-0 items-center gap-1">
            {actions}
            <DisabledReason reason={blocked}>
              <PromptInputSubmit
                status={status}
                onStop={onStop}
                submittedLabel={pendingLabel}
                disabled={pending || blocked !== null}
              />
            </DisabledReason>
          </div>
        </PromptInputFooter>
      </PromptInput>
      {files?.dragging && <DropHint />}
      {files?.hidden}
      </div>
    </PromptInputProvider>
  )
}
