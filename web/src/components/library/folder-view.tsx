import { ChevronRightIcon, DownloadIcon, FileArchiveIcon, FileIcon, FolderIcon, TriangleAlertIcon } from "lucide-react"
import { Fragment } from "react"
import { useTranslation } from "react-i18next"
import { Link, useNavigate } from "react-router"

import { useClient } from "@/api/context"
import { isApiError } from "@/api/errors"
import { loadedEntries, useFolderEntries, useLibraryItem } from "@/api/library-hooks"
import type { FolderEntry, LibraryItem } from "@/api/types"
import { PageHeader } from "@/components/page-header"
import { TitleInput } from "@/components/session/title-editor"
import { Button } from "@/components/ui/button"
import { Skeleton } from "@/components/ui/skeleton"
import { Spinner } from "@/components/ui/spinner"
import { useRenameItem } from "@/hooks/use-rename-item"
import { useTitleEditor } from "@/hooks/use-title-editor"
import { folderPath, formatSize, LIBRARY_PATH } from "@/lib/library"
import { checkItemName } from "@/lib/library-text"
import { cn } from "@/lib/utils"

import { ItemMenu } from "./item-actions"
import { SourceSession } from "./library-files"

const crumbLink =
  "min-w-0 truncate rounded-sm text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50"

/**
 * A folder of the Library, one directory level at a time (`directory`,
 * empty for its top): a breadcrumb from the Library through the folder to
 * the directory, then the directory's subdirectories and files with their
 * sizes. A directory opens on a click; a file downloads. The header
 * downloads the whole folder as a zip, renames it and deletes it.
 */
export function FolderView({ itemId, directory }: { itemId: string; directory: string }) {
  const { t } = useTranslation()
  const item = useLibraryItem(itemId)
  const folder = item.data?.kind === "folder" ? item.data : undefined
  const gone = isApiError(item.error, "not_found") || item.data?.kind === "file"
  const rename = useRenameItem()
  // The header menu's Rename puts the folder's name in the breadcrumb into an input.
  const editor = useTitleEditor({
    title: folder?.name ?? "",
    save: (name) => (folder ? rename(folder, name) : Promise.resolve()),
    check: checkItemName,
  })
  return (
    <div className="flex h-full min-h-0 flex-col">
      <PageHeader actions={folder && <FolderActions folder={folder} onRename={editor.start} />}>
        <Breadcrumb item={folder} directory={directory} editor={editor} />
      </PageHeader>
      <div className="min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto flex w-full max-w-[760px] flex-col gap-4 px-4 py-8">
          {gone ? (
            <Missing text={t("library.folder.notFound")} to={LIBRARY_PATH} action={t("library.folder.backToLibrary")} />
          ) : item.isError ? (
            <LoadFailed onRetry={() => void item.refetch()} />
          ) : (
            <>
              {folder && folder.sourceSessionId !== "" && directory === "" && (
                <SourceSession sessionId={folder.sourceSessionId} />
              )}
              <Entries itemId={itemId} directory={directory} enabled={folder !== undefined} />
            </>
          )}
        </div>
      </div>
    </div>
  )
}

/** Library › folder › each directory down to the open one; the last is where the user is. */
function Breadcrumb({
  item,
  directory,
  editor,
}: {
  item: LibraryItem | undefined
  directory: string
  editor: ReturnType<typeof useTitleEditor>
}) {
  const { t } = useTranslation()
  const segments = directory === "" ? [] : directory.split("/")
  const atTop = segments.length === 0
  const separator = <ChevronRightIcon className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
  return (
    <nav aria-label={t("library.folder.breadcrumb")} className="min-w-0 flex-1">
      <ol className="flex min-w-0 items-center gap-1.5">
        <li className="flex shrink-0 items-center gap-1.5">
          <Link to={LIBRARY_PATH} className={crumbLink}>
            {t("library.title")}
          </Link>
        </li>
        <li className={cn("flex min-w-0 items-center gap-1.5", atTop && "shrink-0 max-w-[60%]")} data-crumb="folder">
          {separator}
          {!item ? (
            <Skeleton className="h-3.5 w-24" />
          ) : editor.editing ? (
            <TitleInput {...editor.inputProps} label={t("library.items.nameLabel")} placeholder={item.name} className="max-w-72" />
          ) : atTop ? (
            <h1 className="min-w-0 truncate font-medium" aria-current="page" title={item.name}>
              {item.name}
            </h1>
          ) : (
            <Link to={folderPath(item.itemId)} className={crumbLink} title={item.name}>
              {item.name}
            </Link>
          )}
        </li>
        {item &&
          segments.map((name, i) => {
            const last = i === segments.length - 1
            const path = segments.slice(0, i + 1).join("/")
            // On a narrow screen the directories between the folder and the open one don't show.
            const hiddenNarrow = !last
            return (
              <Fragment key={path}>
                <li
                  className={cn("flex min-w-0 items-center gap-1.5", last && "shrink-0 max-w-[45%]", hiddenNarrow && "max-sm:hidden")}
                  data-crumb={path}
                >
                  {separator}
                  {last ? (
                    <span className="min-w-0 truncate font-medium" aria-current="page" title={name}>
                      {name}
                    </span>
                  ) : (
                    <Link to={folderPath(item.itemId, path)} className={crumbLink} title={name}>
                      {name}
                    </Link>
                  )}
                </li>
              </Fragment>
            )
          })}
      </ol>
    </nav>
  )
}

/** The folder's header actions: Download as zip, and a menu with Rename and Delete. */
function FolderActions({ folder, onRename }: { folder: LibraryItem; onRename: () => void }) {
  const { t } = useTranslation()
  const client = useClient()
  const navigate = useNavigate()
  return (
    <div className="flex items-center gap-1">
      <Button variant="outline" size="sm" asChild>
        <a href={client.library.downloadUrl({ itemId: folder.itemId, zip: true })} download={`${folder.name}.zip`}>
          <FileArchiveIcon />
          <span className="max-sm:sr-only">{t("library.items.downloadZip")}</span>
        </a>
      </Button>
      <ItemMenu
        item={folder}
        label={t("library.folder.actions")}
        onRename={onRename}
        onDeleted={() => void navigate(LIBRARY_PATH, { replace: true })}
      />
    </div>
  )
}

/** The directory's entries: subdirectories first, then files, a page at a time. */
function Entries({ itemId, directory, enabled }: { itemId: string; directory: string; enabled: boolean }) {
  const { t } = useTranslation()
  const entries = useFolderEntries(itemId, directory, { enabled })
  const rows = loadedEntries(entries.data)
  if (entries.isError && !rows) {
    if (isApiError(entries.error, "not_found")) {
      return (
        <Missing
          text={t("library.folder.directoryNotFound", { path: directory })}
          to={folderPath(itemId)}
          action={t("library.folder.openTop")}
        />
      )
    }
    return <LoadFailed onRetry={() => void entries.refetch()} />
  }
  if (!rows) {
    return (
      <ul aria-busy="true" aria-label={t("common.loading")} className="flex flex-col">
        {[0, 1, 2, 3].map((i) => (
          <li key={i} className="flex items-center gap-3 px-2 py-2.5">
            <Skeleton className="size-4" />
            <Skeleton className="h-3.5 w-40" />
            <span className="flex-1" />
            <Skeleton className="h-3 w-12" />
          </li>
        ))}
      </ul>
    )
  }
  if (rows.length === 0) return <p className="px-2 text-sm text-muted-foreground">{t("library.folder.empty")}</p>
  return (
    <>
      <ul className="flex flex-col" data-folder-entries={directory}>
        {rows.map((e) => (
          <EntryRow key={e.path} itemId={itemId} entry={e} />
        ))}
      </ul>
      {entries.isFetchNextPageError ? (
        <LoadFailed onRetry={() => void entries.fetchNextPage()} />
      ) : (
        entries.hasNextPage && (
          <Button
            variant="ghost"
            size="sm"
            className="w-fit text-muted-foreground"
            disabled={entries.isFetching}
            onClick={() => void entries.fetchNextPage()}
          >
            {entries.isFetchingNextPage && <Spinner aria-hidden />}
            {t("library.items.loadMore")}
          </Button>
        )
      )}
    </>
  )
}

function EntryRow({ itemId, entry: e }: { itemId: string; entry: FolderEntry }) {
  const { t } = useTranslation()
  const client = useClient()
  const content = (
    <>
      {e.directory ? (
        <FolderIcon className="size-4 shrink-0 text-muted-foreground" aria-hidden />
      ) : (
        <FileIcon className="size-4 shrink-0 text-muted-foreground" aria-hidden />
      )}
      <span className="min-w-0 flex-1 truncate" title={e.name}>
        {e.name}
      </span>
      {e.directory && (
        <span className="shrink-0 text-xs whitespace-nowrap text-muted-foreground tabular-nums">
          {t("library.items.fileCount", { count: e.fileCount })}
        </span>
      )}
      <span className="w-16 shrink-0 text-right text-xs whitespace-nowrap text-muted-foreground tabular-nums">
        {formatSize(e.sizeBytes)}
      </span>
    </>
  )
  const rowClass = "flex min-w-0 flex-1 items-center gap-3 rounded-md py-2 pr-1 pl-2 text-sm"
  return (
    <li data-entry={e.path} data-directory={e.directory || undefined} className="group/row flex items-center gap-1 rounded-md hover:bg-foreground/5">
      {e.directory ? (
        <>
          <Link
            to={folderPath(itemId, e.path)}
            className={`${rowClass} outline-none focus-visible:ring-2 focus-visible:ring-ring/50`}
          >
            {content}
          </Link>
          {/* Where a file's download button is, so the sizes line up. */}
          <span className="size-7 shrink-0" aria-hidden />
        </>
      ) : (
        <>
          <div className={rowClass}>{content}</div>
          <Button variant="ghost" size="icon-sm" className="shrink-0 text-muted-foreground" asChild>
            <a
              href={client.library.downloadUrl({ itemId, path: e.path })}
              download={e.name}
              aria-label={t("library.items.downloadNamed", { name: e.name })}
              title={t("library.items.download")}
            >
              <DownloadIcon />
            </a>
          </Button>
        </>
      )}
    </li>
  )
}

function Missing({ text, to, action }: { text: string; to: string; action: string }) {
  return (
    <div className="flex flex-col items-center gap-4 py-12 text-center">
      <p className="text-sm text-muted-foreground">{text}</p>
      <Button variant="outline" asChild>
        <Link to={to}>{action}</Link>
      </Button>
    </div>
  )
}

function LoadFailed({ onRetry }: { onRetry: () => void }) {
  const { t } = useTranslation()
  return (
    <p role="alert" className="flex items-center gap-2 px-2 py-1 text-sm text-muted-foreground">
      <TriangleAlertIcon className="size-3.5 shrink-0 text-destructive" aria-hidden />
      <span className="min-w-0">{t("library.folder.loadFailed")}</span>
      <Button variant="link" size="sm" className="h-auto p-0" onClick={onRetry}>
        {t("common.tryAgain")}
      </Button>
    </p>
  )
}
