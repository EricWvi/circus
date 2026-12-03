import { DownloadIcon, EllipsisIcon, FileArchiveIcon, PencilIcon, Trash2Icon } from "lucide-react"
import { useRef, useState } from "react"
import { useTranslation } from "react-i18next"

import { useClient } from "@/api/context"
import { useDeleteLibraryItem } from "@/api/library-hooks"
import type { LibraryItem } from "@/api/types"
import { DeleteConfirmDialog } from "@/components/session/delete-session-dialog"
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
import { failureText } from "@/lib/library-text"
import { cn } from "@/lib/utils"

/**
 * Confirms deleting an item, naming it (and, for a folder, how many files
 * go with it), then deletes it. While the delete is under way the dialog
 * stays; a failure shows in it.
 */
export function DeleteItemDialog({
  item,
  open,
  onOpenChange,
  onDeleted,
  onCloseAutoFocus,
}: {
  item: LibraryItem
  open: boolean
  onOpenChange: (open: boolean) => void
  onDeleted?: () => void
  onCloseAutoFocus?: (event: Event) => void
}) {
  const { t } = useTranslation()
  const remove = useDeleteLibraryItem()
  const change = (next: boolean) => {
    if (!next && remove.isPending) return
    if (!next) remove.reset()
    onOpenChange(next)
  }
  return (
    <DeleteConfirmDialog
      open={open}
      onOpenChange={change}
      onCloseAutoFocus={onCloseAutoFocus}
      pending={remove.isPending}
      title={t("library.items.deleteTitle", { name: item.name })}
      body={
        item.kind === "folder"
          ? t("library.items.deleteFolderBody", { count: item.fileCount })
          : t("library.items.deleteFileBody")
      }
      error={remove.error}
      confirmLabel={t("library.items.delete")}
      describeError={failureText}
      onConfirm={() =>
        remove.mutate(
          { itemId: item.itemId },
          {
            onSuccess: () => {
              change(false)
              onDeleted?.()
            },
          },
        )
      }
    />
  )
}

/**
 * An item's actions: rename (in place, by `onRename`), download (a folder
 * as a zip) and delete, after confirming. `onDeleted` runs once it is gone.
 */
export function ItemMenu({
  item,
  onRename,
  onDeleted,
  className,
  label,
}: {
  item: LibraryItem
  onRename: () => void
  onDeleted?: () => void
  className?: string
  /** The trigger's name; the item's actions by default. */
  label?: string
}) {
  const { t } = useTranslation()
  const client = useClient()
  const menuFocus = useMenuFocus()
  const { triggerRef, onOpenChange, onCloseAutoFocus } = useOverlayFocus<HTMLButtonElement>()
  const [confirming, setConfirming] = useState(false)
  // Rename starts as the menu closes, and puts focus in the name's input.
  const renaming = useRef(false)
  const folder = item.kind === "folder"
  const change = (open: boolean) => {
    onOpenChange(open)
    setConfirming(open)
  }
  return (
    <>
      <DropdownMenu>
        <DropdownMenuTrigger asChild {...menuFocus.trigger}>
          <Button
            ref={triggerRef}
            variant="ghost"
            size="icon-sm"
            aria-label={label ?? t("library.items.rowActions", { name: item.name })}
            className={cn("shrink-0 text-muted-foreground", className)}
          >
            <EllipsisIcon />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent
          align="end"
          className="w-auto min-w-40"
          {...menuFocus.content}
          onCloseAutoFocus={(event) => {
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
            {t("library.items.rename")}
          </DropdownMenuItem>
          <DropdownMenuItem asChild>
            <a
              href={client.library.downloadUrl(folder ? { itemId: item.itemId, zip: true } : { itemId: item.itemId })}
              download={folder ? `${item.name}.zip` : item.name}
            >
              {folder ? <FileArchiveIcon /> : <DownloadIcon />}
              {t(folder ? "library.items.downloadZip" : "library.items.download")}
            </a>
          </DropdownMenuItem>
          <DropdownMenuSeparator />
          <DropdownMenuItem variant="destructive" onSelect={() => change(true)}>
            <Trash2Icon />
            {t("library.items.delete")}
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
      <DeleteItemDialog
        item={item}
        open={confirming}
        onOpenChange={change}
        onDeleted={onDeleted}
        onCloseAutoFocus={onCloseAutoFocus}
      />
    </>
  )
}
