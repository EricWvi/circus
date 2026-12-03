import { ArchiveIcon, ArchiveRestoreIcon, EllipsisIcon, MailIcon, PencilIcon, Trash2Icon } from "lucide-react"
import { useRef, useState } from "react"
import { useTranslation } from "react-i18next"

import { Button } from "@/components/ui/button"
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
 * The session header's actions: renaming the session (its title turns into
 * an input), marking it unread, archiving or unarchiving it, and deleting
 * it, after confirming.
 */
export function SessionMenu({
  target,
  archived,
  onRename,
  onArchive,
  onMarkUnread,
}: {
  target: DeleteSessionTarget
  archived: boolean
  onRename: () => void
  /** Archives the session (`archive`) or unarchives it. */
  onArchive: (archive: boolean) => void
  onMarkUnread: () => void
}) {
  const { t } = useTranslation()
  const menuFocus = useMenuFocus()
  const { triggerRef, onOpenChange, onCloseAutoFocus } = useOverlayFocus<HTMLButtonElement>()
  const [confirming, setConfirming] = useState(false)
  // Rename starts as the menu closes, and puts focus in the title's input.
  const renaming = useRef(false)
  const change = (open: boolean) => {
    onOpenChange(open)
    setConfirming(open)
  }

  return (
    <>
      <DropdownMenu>
        <DropdownMenuTrigger asChild {...menuFocus.trigger}>
          <Button ref={triggerRef} variant="ghost" size="icon-sm" aria-label={t("session.actions")}>
            <EllipsisIcon />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent
          align="end"
          className="w-auto min-w-44"
          {...menuFocus.content}
          onCloseAutoFocus={(event) => {
            // The title's input takes focus once the menu has let go of it.
            if (renaming.current) {
              renaming.current = false
              event.preventDefault()
              onRename()
              return
            }
            menuFocus.content.onCloseAutoFocus(event)
          }}
        >
          <DropdownMenuItem
            onSelect={() => {
              renaming.current = true
            }}
          >
            <PencilIcon />
            {t("session.rename")}
          </DropdownMenuItem>
          <DropdownMenuItem onSelect={onMarkUnread}>
            <MailIcon />
            {t("session.markUnread")}
          </DropdownMenuItem>
          <DropdownMenuItem onSelect={() => onArchive(!archived)}>
            {archived ? <ArchiveRestoreIcon /> : <ArchiveIcon />}
            {t(archived ? "session.unarchive" : "session.archive")}
          </DropdownMenuItem>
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
