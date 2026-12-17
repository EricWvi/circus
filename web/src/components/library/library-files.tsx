import { ChevronDownIcon, FileIcon, FolderIcon, FolderUpIcon, TriangleAlertIcon, UploadIcon } from "lucide-react"
import { useEffect, useRef } from "react"
import { Trans, useTranslation } from "react-i18next"
import { Link, useSearchParams } from "react-router"

import { loadedItems, useLibraryItems, useSourceSession } from "@/api/library-hooks"
import type { LibraryItem } from "@/api/types"
import { TitleInput } from "@/components/session/title-editor"
import { Button } from "@/components/ui/button"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "@/components/ui/empty"
import { Skeleton } from "@/components/ui/skeleton"
import { Spinner } from "@/components/ui/spinner"
import { useMenuFocus } from "@/hooks/use-menu-focus"
import { useRenameItem } from "@/hooks/use-rename-item"
import type { UploadPickers } from "@/hooks/use-upload-pickers"
import { useTitleEditor } from "@/hooks/use-title-editor"
import { folderPath, formatSize } from "@/lib/library"
import { checkItemName } from "@/lib/library-text"
import { formatDateTime, formatRelative } from "@/lib/time"
import { sessionTitle } from "@/lib/title"
import { sessionPath } from "@/lib/tree"
import { cn } from "@/lib/utils"

import { ItemMenu } from "./item-actions"
import { UploadsPanel } from "./uploads-panel"

/** The header's Upload button: a menu with Upload files and Upload folder. */
export function UploadMenu({ pickers }: { pickers: UploadPickers }) {
  const { t } = useTranslation()
  const menuFocus = useMenuFocus()
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild {...menuFocus.trigger}>
        <Button variant="outline" size="sm">
          <UploadIcon />
          {t("library.upload.button")}
          <ChevronDownIcon />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-auto min-w-40" {...menuFocus.content}>
        <DropdownMenuItem onSelect={() => pickers.pickFiles()}>
          <FileIcon />
          {t("library.upload.files")}
        </DropdownMenuItem>
        <DropdownMenuItem onSelect={() => pickers.pickFolder()}>
          <FolderUpIcon />
          {t("library.upload.folder")}
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

/**
 * The Files tab: the uploads under way or failed, then the items, newest
 * first, a page at a time.
 */
export function LibraryFiles({ pickers }: { pickers: UploadPickers }) {
  const { t } = useTranslation()
  const items = useLibraryItems()
  const rows = loadedItems(items.data)
  // "Show in Library" from a session's panel picks out a file: pages are
  // read until it is among them, or there are no more.
  const [params] = useSearchParams()
  const picked = params.get("item")
  const found = picked === null || rows?.some((i) => i.itemId === picked) === true
  const { hasNextPage, isFetching, isFetchNextPageError, fetchNextPage } = items
  const seeking = !found && rows !== undefined && hasNextPage && !isFetchNextPageError
  useEffect(() => {
    if (seeking && !isFetching) void fetchNextPage()
  }, [seeking, isFetching, fetchNextPage])
  const missing = !found && rows !== undefined && !hasNextPage && !isFetching

  let body
  if (items.isError && !rows) {
    body = (
      <div className="flex flex-col items-center gap-4 py-12">
        <p className="text-sm text-muted-foreground">{t("library.items.loadFailed")}</p>
        <Button variant="outline" onClick={() => void items.refetch()}>
          {t("common.tryAgain")}
        </Button>
      </div>
    )
  } else if (!rows) {
    body = <LoadingRows />
  } else if (rows.length === 0) {
    body = <NoItems pickers={pickers} />
  } else {
    body = (
      <>
        {missing && (
          <p role="status" className="flex items-center gap-2 px-2 text-sm text-muted-foreground" data-picked-missing>
            <TriangleAlertIcon className="size-3.5 shrink-0" aria-hidden />
            {t("library.folder.notFound")}
          </p>
        )}
        <ul className="flex flex-col" aria-label={t("library.tabs.files")}>
          {rows.map((item) => (
            <ItemRow key={item.itemId} item={item} picked={item.itemId === picked} />
          ))}
        </ul>
        {items.isFetchNextPageError ? (
          <p role="alert" className="flex items-center gap-2 px-2 py-1 text-sm text-muted-foreground">
            <TriangleAlertIcon className="size-3.5 shrink-0 text-destructive" aria-hidden />
            <span className="min-w-0">{t("library.items.loadFailed")}</span>
            <Button variant="link" size="sm" className="h-auto p-0" onClick={() => void items.fetchNextPage()}>
              {t("common.tryAgain")}
            </Button>
          </p>
        ) : (
          items.hasNextPage && (
            <Button
              variant="ghost"
              size="sm"
              className="w-fit text-muted-foreground"
              disabled={items.isFetching}
              onClick={() => void items.fetchNextPage()}
            >
              {items.isFetchingNextPage && <Spinner aria-hidden />}
              {t("library.items.loadMore")}
            </Button>
          )
        )}
      </>
    )
  }

  return (
    <div className="flex flex-col gap-6">
      <UploadsPanel />
      <div className="flex flex-col gap-2">{body}</div>
    </div>
  )
}

/** Shown while the row is hovered or has focus, and always on touch screens. */
const reveal =
  "opacity-0 group-hover/row:opacity-100 group-focus-within/row:opacity-100 focus-visible:opacity-100 data-[state=open]:opacity-100 [@media(hover:none)]:opacity-100"

/**
 * An item: its kind, name, size (and file count for a folder) and upload
 * time, with its menu. A folder's row opens the folder; a file has no view
 * of its own (its menu downloads it).
 */
function ItemRow({ item, picked = false }: { item: LibraryItem; picked?: boolean }) {
  const { t } = useTranslation()
  const rename = useRenameItem()
  const link = useRef<HTMLAnchorElement>(null)
  const editor = useTitleEditor({
    title: item.name,
    save: (name) => rename(item, name),
    onDone: () => link.current?.focus({ preventScroll: true }),
    check: checkItemName,
  })
  const folder = item.kind === "folder"
  const Icon = folder ? FolderIcon : FileIcon
  const row = useRef<HTMLLIElement>(null)
  useEffect(() => {
    if (picked) row.current?.scrollIntoView?.({ block: "center" })
  }, [picked])
  const content = (
    <>
      <Icon
        className="size-4 shrink-0 text-muted-foreground max-sm:mt-0.5 max-sm:self-start"
        aria-label={t(folder ? "library.items.folder" : "library.items.file")}
      />
      {/* On a narrow screen the size and time go under the name. */}
      <span className="flex min-w-0 flex-1 flex-col gap-0.5 sm:flex-row sm:items-center sm:gap-3">
        {editor.editing ? (
          <TitleInput {...editor.inputProps} label={t("library.items.nameLabel")} placeholder={item.name} />
        ) : (
          <span className="flex min-w-0 flex-col gap-0.5 sm:flex-1">
            <span className="min-w-0 truncate" title={item.name}>
              {item.name}
            </span>
            {/* A folder's row is a link already: its folder page links the session. */}
            {item.sourceSessionId !== "" && <SourceSession sessionId={item.sourceSessionId} linked={!folder} />}
          </span>
        )}
        <span className="flex items-center gap-3 text-xs whitespace-nowrap text-muted-foreground tabular-nums">
          {folder && <span data-file-count>{t("library.items.fileCount", { count: item.fileCount })}</span>}
          <span className="sm:w-16 sm:text-right" data-size>
            {formatSize(item.sizeBytes)}
          </span>
          <time
            dateTime={new Date(item.createdAtUnixMs).toISOString()}
            title={t("library.items.uploadedAt", { time: formatDateTime(item.createdAtUnixMs) })}
            className="sm:w-16 sm:text-right"
          >
            {formatRelative(item.createdAtUnixMs)}
          </time>
        </span>
      </span>
    </>
  )
  const rowClass = "flex min-w-0 flex-1 items-center gap-3 rounded-md py-2 pr-1 pl-2 text-sm"
  return (
    <li
      ref={row}
      data-item-row={item.itemId}
      data-picked={picked || undefined}
      className={cn("group/row flex items-center gap-1 rounded-md hover:bg-foreground/5", picked && "bg-foreground/5 ring-1 ring-foreground/20")}
    >
      {folder && !editor.editing ? (
        <Link
          ref={link}
          to={folderPath(item.itemId)}
          className={cn(rowClass, "outline-none focus-visible:ring-2 focus-visible:ring-ring/50")}
        >
          {content}
        </Link>
      ) : (
        <div className={rowClass}>{content}</div>
      )}
      <ItemMenu item={item} onRename={editor.start} className={reveal} />
    </li>
  )
}

function LoadingRows() {
  const { t } = useTranslation()
  return (
    <ul aria-busy="true" aria-label={t("common.loading")} className="flex flex-col">
      {[0, 1, 2].map((i) => (
        <li key={i} className="flex items-center gap-3 px-2 py-2.5">
          <Skeleton className="size-4" />
          <Skeleton className="h-3.5 w-48" />
          <span className="flex-1" />
          <Skeleton className="h-3 w-12" />
        </li>
      ))}
    </ul>
  )
}

/** No items yet: what uploading does, with the upload actions. */
function NoItems({ pickers }: { pickers: UploadPickers }) {
  const { t } = useTranslation()
  return (
    <Empty className="border border-dashed px-4 py-8 sm:px-6 sm:py-10">
      <EmptyHeader>
        <EmptyMedia variant="icon">
          <UploadIcon />
        </EmptyMedia>
        <EmptyTitle>{t("library.items.empty")}</EmptyTitle>
        <EmptyDescription>{t("library.items.emptyHint")}</EmptyDescription>
      </EmptyHeader>
      <EmptyContent className="flex-row flex-wrap justify-center">
        <Button onClick={() => pickers.pickFiles()}>
          <FileIcon />
          {t("library.upload.files")}
        </Button>
        <Button variant="outline" onClick={() => pickers.pickFolder()}>
          <FolderUpIcon />
          {t("library.upload.folder")}
        </Button>
      </EmptyContent>
    </Empty>
  )
}

/**
 * The session an item was saved from (one of its attachments): "Saved
 * from" the session, with a link to it, or that the session was deleted
 * since.
 */
export function SourceSession({ sessionId, linked = true }: { sessionId: string; linked?: boolean }) {
  const { t } = useTranslation()
  const session = useSourceSession(sessionId)
  const lineClass = "min-w-0 truncate text-xs text-muted-foreground"
  if (session.data === null) {
    return (
      <span className={lineClass} data-source-session="deleted">
        {t("library.items.source.deleted")}
      </span>
    )
  }
  if (!session.data) {
    return (
      <span className={lineClass} data-source-session="">
        {t("library.items.source.label")}
      </span>
    )
  }
  const title = sessionTitle(session.data.title)
  return (
    <span className={lineClass} data-source-session={sessionId}>
      <Trans
        i18nKey="library.items.source.session"
        values={{ title }}
        components={{
          session: !linked ? (
            <span className="text-foreground" />
          ) : (
            // oxlint-disable-next-line jsx-a11y/anchor-has-content -- Trans fills it
            <Link
              to={sessionPath(session.data)}
              title={title}
              className="relative z-10 rounded-sm text-foreground underline-offset-4 outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring/50"
            />
          ),
        }}
      />
    </span>
  )
}
