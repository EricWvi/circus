import { createContext, useContext, type ReactNode } from "react"
import { useTranslation } from "react-i18next"

import { InfoTip } from "@/components/info-tip"
import { formatMessageTime, formatMessageTimeFull } from "@/lib/time"
import { cn } from "@/lib/utils"

// The small row of a message's actions and its time, for the user's
// messages and the assistant's text alike.

/**
 * Goes on the conversation's column: a size container, whose width (not
 * the viewport's) decides whether a message's actions sit beside it or
 * under it (`wide-hover`, see index.css).
 */
export const CONVERSATION_COLUMN = "@container/conversation"

/** Goes on the element whose hover shows its message's actions: the message's whole row. */
export const MESSAGE_ROW = "group/message-row"

/**
 * When a message's actions show. On a device whose pointer hovers
 * (`can-hover`, see index.css), at any width, they hide: there they show
 * while the pointer is on the message's row, while keyboard focus is among
 * them (not after a click: `:focus-visible`), while a copy's check or error
 * is up, and always where the switch says so. Hidden, they keep their
 * place. On a touch screen they always show. (Where they sit, beside the
 * message or under it, is the column's width: `wide-hover`.)
 */
export const MESSAGE_ACTIONS_VISIBILITY =
  "transition-opacity can-hover:opacity-0 can-hover:group-hover/message-row:opacity-100 can-hover:has-focus-visible:opacity-100 can-hover:has-[[data-copy-busy]]:opacity-100 can-hover:data-always:opacity-100"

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
