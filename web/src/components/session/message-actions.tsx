import { CheckIcon, CopyIcon } from "lucide-react"
import { createContext, useContext, useState, type ReactNode } from "react"
import { useTranslation } from "react-i18next"

import { InfoTip } from "@/components/info-tip"
import { Button } from "@/components/ui/button"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import { useCopy } from "@/hooks/use-copy"
import { formatMessageTime, formatMessageTimeFull } from "@/lib/time"
import { cn } from "@/lib/utils"

// The small row of a message's actions and its time, for the user's
// messages and the assistant's text alike.

/** How long a copy button shows its check. */
export const COPY_DONE_MS = 1500
/** How long a copy button says a copy failed: long enough to read. */
export const COPY_FAILED_MS = 3000

/**
 * Goes on the conversation's column: a size container, whose width (not
 * the viewport's) decides whether a message's actions sit beside it or
 * under it (`wide-hover`, see index.css).
 */
export const CONVERSATION_COLUMN = "@container/conversation"

/** Goes on the element whose hover shows its message's actions: the message's whole row. */
export const MESSAGE_ROW = "group/message-row"

/**
 * When a message's actions show. Only in a wide conversation column on a
 * device whose pointer hovers (`wide-hover`, see index.css) do they hide: there they show while
 * the pointer is on the message's row, while keyboard focus is among them
 * (not after a click: `:focus-visible`), while a copy's check or error is
 * up, and always where the switch says so. Hidden, they keep their place.
 */
export const MESSAGE_ACTIONS_VISIBILITY =
  "transition-opacity wide-hover:opacity-0 wide-hover:group-hover/message-row:opacity-100 wide-hover:has-[:focus-visible]:opacity-100 wide-hover:has-[[data-copy-busy]]:opacity-100 wide-hover:data-always:opacity-100"

const AlwaysShowContext = createContext(false)

/**
 * The one switch that shows every message's actions and time always, the
 * user's and the assistant's (for developer mode).
 */
export function AlwaysShowMessageActions({ value, children }: { value: boolean; children: ReactNode }) {
  return <AlwaysShowContext.Provider value={value}>{children}</AlwaysShowContext.Provider>
}

/** A message's actions and time, named for screen readers, shown by `MESSAGE_ACTIONS_VISIBILITY`. */
export function MessageActionsBar({ className, children }: { className?: string; children: ReactNode }) {
  const { t } = useTranslation()
  const always = useContext(AlwaysShowContext)
  return (
    <div
      role="group"
      aria-label={t("session.messageActions.label")}
      data-message-actions
      data-always={always || undefined}
      className={cn(
        "flex items-center gap-0.5 text-xs text-muted-foreground select-none",
        MESSAGE_ACTIONS_VISIBILITY,
        className,
      )}
    >
      {children}
    </div>
  )
}

/**
 * Copies `text` as it is. Shows a check for a moment once copied; when the
 * clipboard refuses, its tooltip opens to say so. Either is also announced.
 */
export function CopyTextButton({ text }: { text: string }) {
  const { t } = useTranslation()
  const { state, copy } = useCopy(COPY_DONE_MS, COPY_FAILED_MS)
  // Radix closes a tooltip on press; a failed copy opens it again to say so.
  const [tipOpen, setTipOpen] = useState(false)
  const tip =
    state === "copied"
      ? t("session.messageActions.copied")
      : state === "failed"
        ? t("session.messageActions.copyFailed")
        : t("session.messageActions.copy")
  return (
    <>
      <Tooltip open={tipOpen || state === "failed"} onOpenChange={setTipOpen}>
        <TooltipTrigger asChild>
          <Button
            type="button"
            variant="ghost"
            size="icon-xs"
            aria-label={t("session.messageActions.copy")}
            data-copy={state}
            // Keeps the actions shown while the check or the error is up.
            data-copy-busy={state !== "idle" || undefined}
            onClick={() => void copy(text)}
          >
            {state === "copied" ? <CheckIcon /> : <CopyIcon />}
          </Button>
        </TooltipTrigger>
        <TooltipContent>{tip}</TooltipContent>
      </Tooltip>
      <span className="sr-only" aria-live="polite">
        {state === "idle" ? "" : tip}
      </span>
    </>
  )
}

/**
 * When a message was sent, short; to the second on hover, focus or tap
 * (focusable so that touch screens and keyboards get the full time too).
 * Nothing for a time that doesn't parse.
 */
export function MessageTime({ at }: { at: string }) {
  const ms = Date.parse(at)
  if (Number.isNaN(ms)) return null
  return (
    <InfoTip content={formatMessageTimeFull(ms)}>
      <time
        dateTime={at}
        tabIndex={0}
        className="cursor-default rounded-sm px-1 whitespace-nowrap tabular-nums outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
      >
        {/* Today is read on every render, so a page left open past midnight catches up on its next update. */}
        {formatMessageTime(ms)}
      </time>
    </InfoTip>
  )
}
