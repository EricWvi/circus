import { MessageSquareShareIcon, PencilIcon } from "lucide-react"
import type { ReactNode } from "react"
import { useTranslation } from "react-i18next"

import type { MessageAttachment } from "@/api/types"
import { Message, MessageContent, MessageResponse } from "@/components/ai-elements/message"
import { CopyButton } from "@/components/copy-button"
import { MessageAttachmentChip } from "@/components/library/attachment-chip"
import { Button } from "@/components/ui/button"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import { cn } from "@/lib/utils"

import { MESSAGE_ROW, MessageActionsBar, MessageTime } from "./message-actions"

/**
 * A message the user sent: the bubble on the right (its text, then the
 * chips of its attachments), with when it was sent, Edit and Copy. In a wide conversation column on a device whose pointer
 * hovers (`wide-hover`) they sit left of the bubble, level with its last line, shown as
 * `MessageActionsBar` says. Elsewhere they go under the bubble, at the
 * right, always shown, on the line of `footer` (how far its delivery has
 * come), which ends the line; the bubble then has its full width.
 *
 * One grid either way, so the actions are one element that only moves.
 */
export function UserMessage({
  text,
  attachments = [],
  unsent = false,
  at,
  footer,
  sender,
}: {
  text: string
  attachments?: readonly MessageAttachment[]
  /** Not accepted yet (sending, or failed): its attachments show only as it names them. */
  unsent?: boolean
  at: string
  footer?: ReactNode
  /** An agent's input from its main session: that session's name. */
  sender?: string
}) {
  const { t } = useTranslation()
  if (sender) return <SenderMessage text={text} at={at} footer={footer} sender={sender} />
  return (
    <div
      data-user-message
      className={cn(
        MESSAGE_ROW,
        "grid grid-cols-[minmax(0,1fr)_auto_minmax(0,max-content)] items-center gap-y-1.5",
        // The actions' column keeps their width; the bubble's goes up to 85%
        // of the row if what is left still holds them.
        "wide-hover:grid-cols-[minmax(min-content,1fr)_fit-content(85%)]",
      )}
    >
      <Message
        from="user"
        className="col-span-3 row-start-1 w-auto min-w-0 wide-hover:col-span-1 wide-hover:col-start-2 wide-hover:max-w-none"
      >
        <MessageContent className="whitespace-pre-wrap break-words">
          {text}
          {attachments.length > 0 && (
            <ul
              className={cn("flex min-w-0 flex-wrap gap-1.5 whitespace-normal", text !== "" && "mt-1")}
              aria-label={t("session.attachments.label")}
              data-message-attachments
            >
              {attachments.map((a) => (
                <li key={a.attachmentId} className="flex min-w-0 max-w-full">
                  <MessageAttachmentChip attachment={a} unsent={unsent} />
                </li>
              ))}
            </ul>
          )}
        </MessageContent>
      </Message>
      <MessageActionsBar
        className={cn(
          "col-start-2 row-start-2",
          // Centered on the bubble's last line: its bottom padding (12px)
          // and half a line (10px), less half a button (12px).
          "wide-hover:col-start-1 wide-hover:row-start-1 wide-hover:mr-1 wide-hover:mb-2.5 wide-hover:self-end wide-hover:justify-self-end",
        )}
      >
        <MessageTime at={at} />
        <Tooltip>
          <TooltipTrigger asChild>
            {/* Not built yet: it does nothing, but already takes its place and focus. */}
            <Button type="button" variant="ghost" size="icon-xs" aria-label={t("session.messageActions.edit")}>
              <PencilIcon />
            </Button>
          </TooltipTrigger>
          <TooltipContent>{t("session.messageActions.edit")}</TooltipContent>
        </Tooltip>
        <CopyButton text={text} />
      </MessageActionsBar>
      <div
        data-user-message-footer
        className="col-start-3 row-start-2 pl-2 empty:hidden wide-hover:col-span-2 wide-hover:col-start-1 wide-hover:pl-0"
      >
        {footer}
      </div>
    </div>
  )
}

/**
 * A message an agent's main session sent it: not the user's, so no bubble
 * and no Edit. It names the main session and shows its text as the
 * Markdown the model wrote, with Copy and its time under it.
 */
function SenderMessage({ text, at, footer, sender }: { text: string; at: string; footer?: ReactNode; sender: string }) {
  const { t } = useTranslation()
  return (
    <div data-user-message data-sender={sender} className={cn(MESSAGE_ROW, "flex flex-col gap-1.5")}>
      <p className="flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground">
        <MessageSquareShareIcon className="size-3 shrink-0" aria-hidden />
        <span className="min-w-0 truncate">{t("session.fromMainSession", { name: sender })}</span>
      </p>
      <div className="border-l-2 border-foreground/30 pl-3 text-sm break-words">
        <MessageResponse>{text}</MessageResponse>
      </div>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <MessageActionsBar className="-ml-1.5 gap-1.5">
          <CopyButton text={text} />
          <MessageTime at={at} />
        </MessageActionsBar>
        <div data-user-message-footer className="empty:hidden">
          {footer}
        </div>
      </div>
    </div>
  )
}
