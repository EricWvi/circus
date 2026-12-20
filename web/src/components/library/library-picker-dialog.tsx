// "Choose from Library": the Library's items, newest first; a folder opens
// to pick one of its files, or is picked whole. What is picked becomes an
// attachment at once; the dialog stays open for more.

import { ArrowLeftIcon, CheckIcon, ChevronRightIcon, FolderIcon, PlusIcon, TriangleAlertIcon } from "lucide-react"
import { useState } from "react"
import { useTranslation } from "react-i18next"

import { loadedEntries, loadedItems, useFolderEntries, useLibraryItems } from "@/api/library-hooks"
import type { LibraryItem } from "@/api/types"
import { Button } from "@/components/ui/button"
import {
  Dialog,
  DialogBody,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { Skeleton } from "@/components/ui/skeleton"
import { Spinner } from "@/components/ui/spinner"
import { formatSize } from "@/lib/library"
import type { LibraryRef, LibraryTarget } from "@/lib/library-refs"
import { cn } from "@/lib/utils"
import { MAX_ATTACHMENTS } from "@/state/composer-attachments"

import { LibraryIcon } from "./library-chip"

const rowClass =
  "flex w-full min-w-0 items-center gap-3 rounded-md px-2 py-2 text-left text-sm outline-none hover:bg-foreground/5 focus-visible:ring-2 focus-visible:ring-ring/50 aria-disabled:cursor-default aria-disabled:opacity-60 aria-disabled:hover:bg-transparent"

const FILE = "file"

/** Where the dialog is: the item list, or a directory of a folder. */
type Place = { folder: LibraryItem; directory: string } | null

export function LibraryPickerDialog({
  open,
  onOpenChange,
  attached,
  room,
  onPick,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  /** Whether the message already references this. */
  attached: (target: LibraryTarget) => boolean
  /** How many more the message takes. */
  room: number
  onPick: (ref: LibraryRef, kind: "file" | "folder") => void
}) {
  const { t } = useTranslation()
  const [place, setPlace] = useState<Place>(null)
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        onOpenChange(next)
        if (!next) setPlace(null)
      }}
    >
      <DialogContent className="max-h-[min(36rem,calc(100svh-2rem))] sm:max-w-lg" data-library-picker>
        <DialogHeader>
          <DialogTitle>{t("library.picker.title")}</DialogTitle>
          <DialogDescription>{t("library.picker.description")}</DialogDescription>
        </DialogHeader>
        <DialogBody className="min-h-0 flex-1">
          <div className="-mx-2 min-h-40 flex-1 overflow-y-auto px-2">
            {open &&
              (place === null ? (
                <Items attached={attached} room={room} onPick={onPick} onOpenFolder={(folder) => setPlace({ folder, directory: "" })} />
              ) : (
                <Directory
                  place={place}
                  attached={attached}
                  room={room}
                  onPick={onPick}
                  onMove={setPlace}
                />
              ))}
          </div>
          {room === 0 && (
            <p role="status" className="text-xs text-muted-foreground">
              {t("session.attachments.limit", { max: MAX_ATTACHMENTS })}
            </p>
          )}
        </DialogBody>
        <DialogFooter>
          <DialogClose asChild>
            <Button>{t("library.picker.done")}</Button>
          </DialogClose>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

/** A row's trailing mark: attached, or nothing. */
function Attached() {
  const { t } = useTranslation()
  return (
    <span className="flex shrink-0 items-center gap-1 text-xs text-muted-foreground">
      <CheckIcon className="size-3.5" aria-hidden />
      {t("library.picker.attached")}
    </span>
  )
}

/**
 * Attaches a whole folder; once attached it says so and stays focusable,
 * so the keyboard doesn't lose its place.
 */
function AttachFolder({
  name,
  attached,
  full,
  onPick,
}: {
  name: string
  attached: boolean
  full: boolean
  onPick: () => void
}) {
  const { t } = useTranslation()
  return (
    <Button
      variant={attached ? "ghost" : "outline"}
      size="sm"
      className="shrink-0 aria-disabled:cursor-default aria-disabled:opacity-60"
      aria-disabled={attached || full}
      aria-label={t("library.picker.attachFolderNamed", { name })}
      onClick={() => !attached && !full && onPick()}
    >
      {attached ? <CheckIcon /> : <PlusIcon />}
      {t(attached ? "library.picker.attached" : "library.picker.attachFolder")}
    </Button>
  )
}

function Items({
  attached,
  room,
  onPick,
  onOpenFolder,
}: {
  attached: (target: LibraryTarget) => boolean
  room: number
  onPick: (ref: LibraryRef, kind: "file" | "folder") => void
  onOpenFolder: (folder: LibraryItem) => void
}) {
  const { t } = useTranslation()
  const items = useLibraryItems()
  const rows = loadedItems(items.data)
  if (items.isError && !rows) return <LoadFailed onRetry={() => void items.refetch()} />
  if (!rows) return <Loading />
  if (rows.length === 0) return <p className="py-8 text-center text-sm text-muted-foreground">{t("library.items.empty")}</p>
  return (
    <>
      <ul className="flex flex-col" aria-label={t("library.picker.items")}>
        {rows.map((item) => {
          const target = { itemId: item.itemId }
          const isAttached = attached(target)
          const size = (
            <span className="shrink-0 text-xs text-muted-foreground tabular-nums">
              {item.kind === "folder" ? t("library.items.fileCount", { count: item.fileCount }) : formatSize(item.sizeBytes)}
            </span>
          )
          if (item.kind === "folder") {
            return (
              <li key={item.itemId} className="flex items-center gap-1" data-picker-item={item.itemId}>
                <button
                  type="button"
                  className={rowClass}
                  aria-label={t("library.picker.openFolder", { name: item.name })}
                  onClick={() => onOpenFolder(item)}
                >
                  <LibraryIcon name={item.name} kind={item.kind} className="size-4 shrink-0 text-muted-foreground" />
                  <span className="min-w-0 flex-1 truncate">{item.name}</span>
                  {size}
                  <ChevronRightIcon className="size-4 shrink-0 text-muted-foreground" aria-hidden />
                </button>
                <AttachFolder
                  name={item.name}
                  attached={isAttached}
                  full={room === 0}
                  onPick={() => onPick({ itemId: item.itemId, name: item.name }, "folder")}
                />
              </li>
            )
          }
          return (
            <li key={item.itemId} data-picker-item={item.itemId}>
              <button
                type="button"
                className={rowClass}
                // Still focusable once picked: focus stays on the row.
                aria-disabled={isAttached || room === 0}
                aria-label={t("library.picker.attachNamed", { name: item.name })}
                onClick={() => !isAttached && room > 0 && onPick({ itemId: item.itemId, name: item.name }, "file")}
              >
                <LibraryIcon name={item.name} kind={item.kind} className="size-4 shrink-0 text-muted-foreground" />
                <span className="min-w-0 flex-1 truncate">{item.name}</span>
                {isAttached ? <Attached /> : size}
              </button>
            </li>
          )
        })}
      </ul>
      {items.hasNextPage && (
        <Button
          variant="ghost"
          size="sm"
          className="mt-1 w-fit text-muted-foreground"
          disabled={items.isFetching}
          onClick={() => void items.fetchNextPage()}
        >
          {items.isFetchingNextPage && <Spinner aria-hidden />}
          {t("library.items.loadMore")}
        </Button>
      )}
    </>
  )
}

function Directory({
  place,
  attached,
  room,
  onPick,
  onMove,
}: {
  place: NonNullable<Place>
  attached: (target: LibraryTarget) => boolean
  room: number
  onPick: (ref: LibraryRef, kind: "file" | "folder") => void
  onMove: (place: Place) => void
}) {
  const { t } = useTranslation()
  const { folder, directory } = place
  const entries = useFolderEntries(folder.itemId, directory)
  const rows = loadedEntries(entries.data)
  const up = () => {
    if (directory === "") return onMove(null)
    const slash = directory.lastIndexOf("/")
    onMove({ folder, directory: slash < 0 ? "" : directory.slice(0, slash) })
  }
  const folderAttached = attached({ itemId: folder.itemId })
  return (
    <div className="flex flex-col gap-2">
      <div className="flex min-w-0 items-center gap-2">
        <Button variant="ghost" size="icon-sm" aria-label={t("library.picker.back")} onClick={up}>
          <ArrowLeftIcon />
        </Button>
        <FolderIcon className="size-4 shrink-0 text-muted-foreground" aria-hidden />
        <span className="min-w-0 flex-1 truncate text-sm font-medium" title={directory === "" ? folder.name : `${folder.name}/${directory}`}>
          {directory === "" ? folder.name : `${folder.name}/${directory}`}
        </span>
        <AttachFolder
          name={folder.name}
          attached={folderAttached}
          full={room === 0}
          onPick={() => onPick({ itemId: folder.itemId, name: folder.name }, "folder")}
        />
      </div>
      {entries.isError && !rows ? (
        <LoadFailed onRetry={() => void entries.refetch()} />
      ) : !rows ? (
        <Loading />
      ) : (
        <ul className="flex flex-col" aria-label={directory === "" ? folder.name : `${folder.name}/${directory}`}>
          {rows.map((entry) => {
            if (entry.directory) {
              return (
                <li key={entry.path}>
                  <button type="button" className={rowClass} onClick={() => onMove({ folder, directory: entry.path })}>
                    <FolderIcon className="size-4 shrink-0 text-muted-foreground" aria-hidden />
                    <span className="min-w-0 flex-1 truncate">{entry.name}</span>
                    <span className="shrink-0 text-xs text-muted-foreground tabular-nums">
                      {t("library.items.fileCount", { count: entry.fileCount })}
                    </span>
                    <ChevronRightIcon className="size-4 shrink-0 text-muted-foreground" aria-hidden />
                  </button>
                </li>
              )
            }
            const target = { itemId: folder.itemId, path: entry.path }
            const isAttached = attached(target)
            return (
              <li key={entry.path} data-picker-file={entry.path}>
                <button
                  type="button"
                  className={rowClass}
                  aria-disabled={isAttached || room === 0}
                  aria-label={t("library.picker.attachNamed", { name: entry.name })}
                  onClick={() => !isAttached && room > 0 && onPick({ ...target, name: entry.name }, "file")}
                >
                  <LibraryIcon name={entry.name} kind={FILE} className="size-4 shrink-0 text-muted-foreground" />
                  <span className="min-w-0 flex-1 truncate">{entry.name}</span>
                  {isAttached ? (
                    <Attached />
                  ) : (
                    <span className="shrink-0 text-xs text-muted-foreground tabular-nums">{formatSize(entry.sizeBytes)}</span>
                  )}
                </button>
              </li>
            )
          })}
        </ul>
      )}
      {entries.hasNextPage && (
        <Button
          variant="ghost"
          size="sm"
          className="w-fit text-muted-foreground"
          disabled={entries.isFetching}
          onClick={() => void entries.fetchNextPage()}
        >
          {t("library.items.loadMore")}
        </Button>
      )}
    </div>
  )
}

function Loading() {
  const { t } = useTranslation()
  return (
    <ul aria-busy="true" aria-label={t("common.loading")} className="flex flex-col">
      {[0, 1, 2].map((i) => (
        <li key={i} className="flex items-center gap-3 px-2 py-2.5">
          <Skeleton className="size-4" />
          <Skeleton className="h-3.5 w-48" />
        </li>
      ))}
    </ul>
  )
}

function LoadFailed({ onRetry }: { onRetry: () => void }) {
  const { t } = useTranslation()
  return (
    <p role="alert" className={cn("flex items-center gap-2 px-2 py-4 text-sm text-muted-foreground")}>
      <TriangleAlertIcon className="size-3.5 shrink-0 text-destructive" aria-hidden />
      <span className="min-w-0">{t("library.items.loadFailed")}</span>
      <Button variant="link" size="sm" className="h-auto p-0" onClick={onRetry}>
        {t("common.tryAgain")}
      </Button>
    </p>
  )
}
