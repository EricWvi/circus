import { PencilIcon } from "lucide-react"
import { Fragment, type ReactNode } from "react"
import { useTranslation } from "react-i18next"

import { Message, MessageContent } from "@/components/ai-elements/message"
import { LibraryRefChip } from "@/components/library/library-chip"
import { Button } from "@/components/ui/button"
import { splitUserText } from "@/lib/library-refs"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import { cn } from "@/lib/utils"

import { CopyTextButton, MESSAGE_ROW, MessageActionsBar, MessageTime } from "./message-actions"

/**
 * A message the user sent: the bubble on the right, with when it was sent,
 * Edit and Copy. In a wide conversation column on a device whose pointer
 * hovers (`wide-hover`) they sit left of the bubble, level with its last line, shown as
 * `MessageActionsBar` says. Elsewhere they go under the bubble, at the
 * right, always shown, on the line of `footer` (how far its delivery has
 * come), which ends the line; the bubble then has its full width.
 *
 * One grid either way, so the actions are one element that only moves.
 */
export function UserMessage({ text, at, footer }: { text: string; at: string; footer?: ReactNode }) {
  const { t } = useTranslation()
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
          <UserText text={text} />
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
        <CopyTextButton text={text} />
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
 * A message's text as typed, but for its Library references
 * (`[name](circus://library/...)`), which show as chips.
 */
function UserText({ text }: { text: string }) {
  const parts = splitUserText(text)
  if (parts.length === 1 && parts[0]!.kind === "text") return text
  return (
    // One block, so the chips flow with the text.
    <div>
      {parts.map((part, i) =>
        part.kind === "text" ? (
          <Fragment key={i}>{part.text}</Fragment>
        ) : (
          <LibraryRefChip key={i} libraryRef={part.ref} />
        ),
      )}
    </div>
  )
}
