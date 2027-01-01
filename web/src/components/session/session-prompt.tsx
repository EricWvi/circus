import {
  PromptInput,
  PromptInputBody,
  PromptInputFooter,
  PromptInputHeader,
  PromptInputSubmit,
  PromptInputTools,
} from "@/components/ai-elements/prompt-input"
import { DisabledReason } from "@/components/disabled-reason"
import { useTabPanel } from "@/components/library/tab-panel-context"
import type { MessageAttachment } from "@/api/types"
import { useRef, type ReactNode } from "react"

import { AttachMenu, AttachmentList, DropHint } from "./composer-attachments"
import { composerSubmit, useComposerField, useSharedComposer, type SharedComposerState } from "./composer-context"
import { ComposerTextarea, SharedComposer } from "./composer-shared"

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
  const shared = useSharedComposer()
  const props = { busy, pending, pendingLabel, placeholder, sendDisabledReason, attachDisabledReason, disabledReason, onSend, onStop, tools, context, actions }
  // Around a session's page the state is the page's, shared with the full
  // view's floating composer; elsewhere the composer keeps its own.
  if (shared) return <PromptBody {...props} shared={shared} />
  return (
    <SharedComposer draftKey={draftKey} attachTo={attachTo} insertable={disabledReason === null}>
      <OwnPrompt {...props} />
    </SharedComposer>
  )
}

type BodyProps = Omit<Parameters<typeof SessionPrompt>[0], "draftKey" | "attachTo">

/** A composer inside the state it made itself. */
function OwnPrompt(props: BodyProps) {
  return <PromptBody {...props} shared={useSharedComposer()!} />
}

function PromptBody({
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
  shared,
}: BodyProps & { shared: SharedComposerState }) {
  const status = pending ? "submitted" : busy ? "streaming" : "ready"
  const composer = useRef<HTMLDivElement>(null)
  // Where text put in the message goes while it is on screen (not under the full view's other tabs).
  const panel = useTabPanel()
  useComposerField(shared, composer, undefined, panel?.pageShown ?? true)
  // Files dropped or pasted become attachments of the session, which the
  // message carries once they are all uploaded.
  const { files } = shared
  const attachBlocked = files?.sendBlocked ?? null
  // While a turn runs, the button stops it: attachments that aren't ready
  // only keep Enter from sending.
  const blocked = disabledReason ?? sendDisabledReason ?? (busy ? null : attachBlocked)
  const noFilesReason = disabledReason ?? attachDisabledReason
  const handleSubmit = composerSubmit(shared, { pending, blocked, onSend })

  // The tree stays the same whatever is disabled, so a draft survives a
  // reconnect.
  return (
    <div ref={composer} className="relative" {...(files && noFilesReason === null ? files.dropTarget : {})} data-composer>
      <PromptInput onSubmit={handleSubmit}>
        {files && (files.views.length > 0 || files.note !== null) && (
          <PromptInputHeader className="p-0">
            <AttachmentList files={files} />
          </PromptInputHeader>
        )}
        <PromptInputBody>
          <ComposerTextarea
            shared={shared}
            placeholder={placeholder}
            disabledReason={disabledReason}
            noFilesReason={noFilesReason}
            // One line when empty, growing with the text. The footer's row
            // already spaces the last line from the button; the sides line
            // the text up with the footer controls' icons.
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
    </div>
  )
}
