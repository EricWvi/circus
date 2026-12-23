import { ArchiveIcon, ArchiveRestoreIcon, MailCheckIcon, MailIcon, PencilIcon, Trash2Icon } from "lucide-react"
import { useState, type ReactElement } from "react"
import { useTranslation } from "react-i18next"

import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import { useMenuFocus } from "@/hooks/use-menu-focus"
import { useOverlayFocus } from "@/hooks/use-overlay-focus"

import { DeleteSessionDialog, type DeleteSessionTarget } from "./delete-session-dialog"

/**
 * A session's menu, from its title on its page and from its row in the
 * sidebar: renaming the session (in a dialog the caller
 * shows), marking it unread, archiving or unarchiving it, and deleting
 * it, after confirming.
 */
export function SessionMenu({
  trigger,
  target,
  archived,
  onRename,
  onArchive,
  archiveHint,
  onMarkUnread,
  unread = false,
}: {
  /** The button that opens the menu. */
  trigger: ReactElement
  target: DeleteSessionTarget
  archived: boolean
  onRename: () => void
  /** Archives the session (`archive`) or unarchives it; unset for an agent, which can't be archived. */
  onArchive?: (archive: boolean) => void
  /** Under Archive: what archiving also does (a main session's agents' turns stop). */
  archiveHint?: string
  /** Marks it unread, or read when it is `unread`. Unset for an agent, which is never unread. */
  onMarkUnread?: () => void
  /** It is unread, where that can be (a list): the menu then marks it read. */
  unread?: boolean
}) {
  const { t } = useTranslation()
  const menuFocus = useMenuFocus()
  const { triggerRef, onOpenChange, onCloseAutoFocus } = useOverlayFocus<HTMLButtonElement>()
  const [confirming, setConfirming] = useState(false)
  const change = (open: boolean) => {
    onOpenChange(open)
    setConfirming(open)
  }

  return (
    <>
      <DropdownMenu>
        <DropdownMenuTrigger asChild ref={triggerRef} {...menuFocus.trigger}>
          {trigger}
        </DropdownMenuTrigger>
        <DropdownMenuContent
          align="start"
          className="w-auto min-w-44"
          {...menuFocus.content}
        >
          <DropdownMenuItem onSelect={onRename}>
            <PencilIcon />
            {t("session.rename")}
          </DropdownMenuItem>
          {onMarkUnread && (
            <DropdownMenuItem onSelect={onMarkUnread}>
              {unread ? <MailCheckIcon /> : <MailIcon />}
              {t(unread ? "sessionList.markRead" : "session.markUnread")}
            </DropdownMenuItem>
          )}
          {onArchive && (
            <DropdownMenuItem onSelect={() => onArchive(!archived)} className={archiveHint && !archived ? "items-start" : undefined}>
              {archived ? <ArchiveRestoreIcon /> : <ArchiveIcon className={archiveHint ? "mt-0.5" : undefined} />}
              {archiveHint && !archived ? (
                <span className="flex flex-col gap-0.5">
                  {t("session.archive")}
                  <span className="max-w-56 text-xs text-muted-foreground" data-archive-hint>
                    {archiveHint}
                  </span>
                </span>
              ) : (
                t(archived ? "session.unarchive" : "session.archive")
              )}
            </DropdownMenuItem>
          )}
          <DropdownMenuSeparator />
          <DropdownMenuItem variant="destructive" onSelect={() => change(true)}>
            <Trash2Icon />
            {t("session.delete.menu")}
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
      <DeleteSessionDialog
        open={confirming}
        onOpenChange={change}
        target={target}
        onCloseAutoFocus={onCloseAutoFocus}
      />
    </>
  )
}
