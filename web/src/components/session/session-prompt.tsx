import {
  PromptInput,
  PromptInputBody,
  PromptInputFooter,
  PromptInputProvider,
  PromptInputSubmit,
  PromptInputTextarea,
  PromptInputTools,
  type PromptInputMessage,
} from "@/components/ai-elements/prompt-input"
import { DisabledReason } from "@/components/disabled-reason"
import { useComposerDraft } from "@/state/composer-drafts"
import type { ReactNode } from "react"

/** Pasting keeps only text: messages are text only for now. */
const textOnlyPaste = () => {}

export function SessionPrompt({
  busy = false,
  pending = false,
  pendingLabel,
  placeholder,
  sendDisabledReason = null,
  disabledReason = null,
  onSend,
  onStop,
  tools,
  context,
  actions,
  draftKey = null,
}: {
  /** A turn is running; the submit button stops it. */
  busy?: boolean
  /** The message is being sent; the input keeps its text until it succeeds. */
  pending?: boolean
  /** The submit button's label while pending; "Sending…" by default. */
  pendingLabel?: string
  placeholder?: string
  /**
   * Why nothing can be sent or stopped right now (e.g. disconnected); typing
   * still works. Null when sending works.
   */
  sendDisabledReason?: string | null
  /** Why the whole composer is disabled, typing included. Null when it isn't. */
  disabledReason?: string | null
  /** A rejected promise keeps the text for another try. */
  onSend: (text: string) => void | Promise<void>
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
}) {
  const status = pending ? "submitted" : busy ? "streaming" : "ready"
  const blocked = disabledReason ?? sendDisabledReason
  const draft = useComposerDraft(draftKey)
  // Dropped files never show (there is no attachment list) and are ignored.
  const handleSubmit = async ({ text }: PromptInputMessage) => {
    const trimmed = text.trim()
    if (pending || blocked || !trimmed) throw new Error("nothing to send")
    await onSend(trimmed)
    // Dropped here, not when the provider empties the input: a send that
    // leaves the page unmounts the composer first.
    draft.clear()
  }

  // The provider keeps the text when sending fails. The tree stays the same
  // whatever is disabled, so a draft survives a reconnect; it starts afresh
  // with another draft.
  return (
    <PromptInputProvider key={draftKey} initialInput={draft.initial}>
      <PromptInput onSubmit={handleSubmit}>
        <PromptInputBody>
          <PromptInputTextarea
            placeholder={disabledReason ?? placeholder}
            title={disabledReason ?? undefined}
            disabled={disabledReason !== null}
            onPaste={textOnlyPaste}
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
    </PromptInputProvider>
  )
}
