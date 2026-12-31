import { BellIcon, ChevronDownIcon, XIcon } from "lucide-react"
import { useEffect, useRef, useState, type ReactNode } from "react"
import { useTranslation } from "react-i18next"

import { DevOnly } from "@/components/dev-only"
import { railItem } from "@/components/nav/styles"
import { Button } from "@/components/ui/button"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import { Sheet, SheetContent, SheetDescription, SheetTitle } from "@/components/ui/sheet"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import { useDeveloperMode } from "@/hooks/use-developer-mode"
import { formatDateTime, formatTimeAgo } from "@/lib/time"
import { cn } from "@/lib/utils"

import { useNotices, type NoticeEntry, type NoticeLine } from "./notice-context"

/** A detail's sentence and its code-font words. */
function DetailLine({ line }: { line: NoticeLine }) {
  return (
    <>
      {line.text && <p className="text-pretty">{line.text}</p>}
      {line.code && <p className="font-mono whitespace-pre-wrap">{line.code}</p>}
    </>
  )
}

/**
 * Where focus goes as the center opens: on the expand button of the row it
 * opened with (from a floating notice's Details), otherwise on the panel
 * itself, never on "Clear all", which a second Enter would press.
 */
function focusOnOpen(event: Event, expanded: string | null) {
  event.preventDefault()
  const content = event.currentTarget as HTMLElement
  const row = expanded === null ? null : content.querySelector(`[data-notification-row="${expanded}"]`)
  const target =
    row?.querySelector<HTMLElement>("[data-notification-expand]") ??
    content.querySelector<HTMLElement>("[data-notification-panel]")
  target?.focus()
}

/**
 * The bell's icon, with a dot while something in the center is new to the
 * user. It shakes once each time a floating notice goes by itself (`missed`
 * counts them), telling where the notice went: not for those that went
 * before this bell was there, and not under reduced motion.
 */
function BellMark({ unseen, missed }: { unseen: boolean; missed: number }) {
  const [before] = useState(missed)
  return (
    <>
      {/* A new key each time, so the animation plays again. */}
      <BellIcon
        key={missed}
        aria-hidden
        data-bell-shake={missed === before ? undefined : missed}
        className={missed === before ? undefined : "origin-top animate-bell-shake motion-reduce:animate-none"}
      />
      {unseen && (
        <span
          aria-hidden
          data-notifications-dot
          className="absolute top-2.5 left-1/2 ml-1 size-2 rounded-full bg-foreground ring-2 ring-rail"
        />
      )}
    </>
  )
}

/**
 * The bell at the bottom of the rail, above the user's avatar. On a wide
 * screen it opens the notification center as a popover beside it; in the
 * phone's drawer it closes the drawer and opens the center from the bottom
 * of the screen (`NotificationSheet`). It carries a dot while there are
 * notifications the user hasn't seen, never a number.
 */
export function NotificationBell({ drawer }: { drawer?: { close: () => void } }) {
  const { t } = useTranslation()
  const { unseen, missed, center, openCenter, closeCenter } = useNotices()
  const label = t(unseen ? "notifications.bellUnseen" : "notifications.bell")
  const tip = t("notifications.title")
  if (drawer) {
    return (
      <button
        type="button"
        aria-label={label}
        data-notifications-bell
        className={railItem}
        onClick={() => {
          drawer.close()
          openCenter()
        }}
      >
        <BellMark unseen={unseen} missed={missed} />
      </button>
    )
  }
  return (
    <Popover open={center.open} onOpenChange={(open) => (open ? openCenter() : closeCenter())}>
      <Tooltip>
        <TooltipTrigger asChild>
          <PopoverTrigger asChild>
            <button type="button" aria-label={label} data-notifications-bell className={railItem}>
              <BellMark unseen={unseen} missed={missed} />
            </button>
          </PopoverTrigger>
        </TooltipTrigger>
        <TooltipContent side="right">{tip}</TooltipContent>
      </Tooltip>
      <PopoverContent
        side="right"
        align="end"
        sideOffset={8}
        aria-label={tip}
        onOpenAutoFocus={(event) => focusOnOpen(event, center.expanded)}
        data-notification-center
        // One size whatever it lists: rows that expand, go or arrive scroll inside.
        className="h-[min(28rem,var(--radix-popover-content-available-height))] w-[min(24rem,calc(100vw-2rem))] gap-1 p-1.5"
      >
        <NotificationPanel title={<h2 className={TITLE}>{tip}</h2>} />
      </PopoverContent>
    </Popover>
  )
}

/**
 * The notification center on a phone: a sheet from the bottom of the
 * screen, of one height whatever it lists, opened from the bell in the
 * drawer or a floating notice's Details.
 */
export function NotificationSheet() {
  const { t } = useTranslation()
  const { center, openCenter, closeCenter } = useNotices()
  return (
    <Sheet open={center.open} onOpenChange={(open) => (open ? openCenter() : closeCenter())}>
      <SheetContent
        side="bottom"
        showCloseButton={false}
        onOpenAutoFocus={(event) => focusOnOpen(event, center.expanded)}
        // What opened it (the drawer's bell, a notice's Details) is gone: focus
        // goes to the sidebar's toggle, where the drawer opens again.
        onCloseAutoFocus={(event) => {
          event.preventDefault()
          document.querySelector<HTMLElement>('[data-sidebar="trigger"]')?.focus()
        }}
        data-notification-center
        // The sheet sizes itself to its content by default; this one keeps one height.
        className="gap-1 rounded-t-lg p-2 pb-[max(0.5rem,env(safe-area-inset-bottom))] data-[side=bottom]:h-[min(32rem,85dvh)]"
      >
        <SheetDescription className="sr-only">{t("notifications.description")}</SheetDescription>
        <NotificationPanel title={<SheetTitle className={TITLE}>{t("notifications.title")}</SheetTitle>} onClose={closeCenter} />
      </SheetContent>
    </Sheet>
  )
}

const TITLE = "px-2 text-xs font-medium text-muted-foreground"

/**
 * What the center shows: its title and "Clear all" over the notices,
 * newest first, each one sentence with its time; one with details expands
 * to show them, and each can be cleared. It fills the popover or sheet,
 * whose size is fixed: the list scrolls.
 */
function NotificationPanel({ title, onClose }: { title: ReactNode; onClose?: () => void }) {
  const { t } = useTranslation()
  const { entries, clear, clearAll, center, loadFailed } = useNotices()
  const panel = useRef<HTMLDivElement>(null)
  const remove = (key: string, at: number) => {
    // Focus stays in the center: on the row that takes its place, or the panel.
    const rows = panel.current?.querySelectorAll<HTMLElement>("[data-notification-row]")
    const next = rows?.[at + 1] ?? rows?.[at - 1]
    const target = next?.querySelector<HTMLElement>("[data-notification-clear]") ?? panel.current
    target?.focus()
    clear(key)
  }
  return (
    <div ref={panel} tabIndex={-1} data-notification-panel className="flex min-h-0 flex-1 flex-col gap-1 outline-none">
      <div className="flex h-7 shrink-0 items-center justify-between gap-2">
        {title}
        <div className="flex items-center gap-1">
          <Button
            variant="ghost"
            size="xs"
            disabled={entries.length === 0}
            onClick={() => {
              panel.current?.focus()
              clearAll()
            }}
          >
            {t("notifications.clearAll")}
          </Button>
          {onClose && (
            <Button variant="ghost" size="icon-xs" aria-label={t("common.close")} onClick={onClose}>
              <XIcon />
            </Button>
          )}
        </div>
      </div>
      {entries.length === 0 ? (
        <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-2 text-muted-foreground" data-notifications-empty>
          {loadFailed ? (
            // Nothing is known of the server's notifications: "No notifications" would say otherwise.
            <p className="text-sm" data-notifications-load-failed>
              {t("notifications.loadFailed")}
            </p>
          ) : (
            <>
              <BellIcon className="size-5" aria-hidden />
              <p className="text-sm">{t("notifications.empty")}</p>
            </>
          )}
        </div>
      ) : (
        <ul className="flex min-h-0 flex-1 flex-col overflow-y-auto" data-notification-list>
          {entries.map((entry, i) => (
            <NotificationRow
              key={entry.key}
              entry={entry}
              expandedAtFirst={entry.key === center.expanded}
              onClear={() => remove(entry.key, i)}
            />
          ))}
        </ul>
      )}
    </div>
  )
}

function NotificationRow({
  entry,
  expandedAtFirst,
  onClear,
}: {
  entry: NoticeEntry
  /** Opened from its floating notice's Details. */
  expandedAtFirst: boolean
  onClear: () => void
}) {
  const { t } = useTranslation()
  const developer = useDeveloperMode()
  const { closeCenter } = useNotices()
  const { text, details: all = [], action } = entry.content()
  // The server's own words only in developer mode.
  const details = all.filter((line) => developer || !line.devOnly)
  const [expanded, setExpanded] = useState(expandedAtFirst)
  const row = useRef<HTMLLIElement>(null)
  useEffect(() => {
    if (expandedAtFirst) row.current?.scrollIntoView({ block: "nearest" })
  }, [expandedAtFirst])
  const detailsId = `${entry.key}-details`
  return (
    <li
      ref={row}
      data-notification-row={entry.key}
      className="flex shrink-0 flex-col gap-1.5 rounded-md px-2 py-1.5 hover:bg-muted/60"
    >
      <div className="flex items-start gap-1">
        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
          <p className="text-sm text-pretty [overflow-wrap:anywhere]">{text}</p>
          <time
            className="text-xs text-muted-foreground"
            dateTime={new Date(entry.createdAtUnixMs).toISOString()}
            title={formatDateTime(entry.createdAtUnixMs)}
          >
            {formatTimeAgo(entry.createdAtUnixMs)}
          </time>
        </div>
        {details.length > 0 && (
          <Button
            variant="ghost"
            size="icon-xs"
            aria-label={t(expanded ? "notifications.hideDetails" : "notifications.showDetails")}
            aria-expanded={expanded}
            aria-controls={expanded ? detailsId : undefined}
            data-notification-expand
            onClick={() => setExpanded(!expanded)}
          >
            <ChevronDownIcon className={cn("transition-transform motion-reduce:transition-none", expanded && "rotate-180")} />
          </Button>
        )}
        {action && (
          <Button
            variant="ghost"
            size="xs"
            className="h-6 shrink-0 px-1.5 text-muted-foreground"
            onClick={() => {
              // As a floating notice's: done, it goes; the center gives way to what it opened.
              action.run()
              onClear()
              closeCenter()
            }}
            data-notification-action
          >
            {action.label}
          </Button>
        )}
        <Button variant="ghost" size="icon-xs" aria-label={t("notifications.clear")} data-notification-clear onClick={onClear}>
          <XIcon />
        </Button>
      </div>
      {expanded && (
        <ul id={detailsId} className="flex flex-col gap-1.5 text-xs text-muted-foreground select-text" data-notification-details>
          {details.map((line, i) => (
            <li key={i} className="flex flex-col gap-1 [overflow-wrap:anywhere]">
              {line.devOnly ? (
                <DevOnly block className="flex flex-col gap-1">
                  <DetailLine line={line} />
                </DevOnly>
              ) : (
                <DetailLine line={line} />
              )}
            </li>
          ))}
        </ul>
      )}
    </li>
  )
}
