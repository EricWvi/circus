// What a tab of the session page's panel shows of a Library reference or a
// session's attachment: the one-row header of `preview-parts.tsx` (name,
// size, folder path, an attachment's version; Download, Show in Library or
// Save to Library) and the content. Text is rendered there (highlighted by
// extension, Markdown rendered as untrusted); images, SVG included, show
// only through <img> from a blob: URL, never as markup in this page; a
// folder lists its files, each opening here; anything else shows what is
// known about it. An attachment whose content was cleared says so and
// offers nothing.

import { ArchiveXIcon, ArrowLeftIcon, ChevronRightIcon, DownloadIcon, FolderOpenIcon, LibraryBigIcon, TriangleAlertIcon } from "lucide-react"
import { useEffect, useState } from "react"
import { useTranslation } from "react-i18next"
import { Link } from "react-router"

import { useClient } from "@/api/context"
import { isApiError } from "@/api/errors"
import { loadedEntries, useAttachment, useFolderEntries, useLibraryItem } from "@/api/library-hooks"
import type { ContentSource, LibraryDownload, LibraryPreview } from "@/api/types"
import { Button } from "@/components/ui/button"
import { Spinner } from "@/components/ui/spinner"
import { formatSize } from "@/lib/library"
import { baseName, isAttachment, isMarkdownName, libraryPagePath, parentDirectory } from "@/lib/library-refs"
import { isAttachmentCleared } from "@/lib/library-text"
import type { PanelPlace, PanelView } from "@/lib/tab-panel"
import { formatDateTime } from "@/lib/time"
import { cn } from "@/lib/utils"

import { SaveAttachmentDialog, VersionMenu } from "./attachment-actions"
import { LibraryIcon } from "./library-chip"
import { PreviewBody, PreviewFind } from "./preview-find"
import {
  ImagePreview,
  LoadFailed,
  Loading,
  Message,
  NoPreview,
  PreviewHeader,
  PreviewNotes,
  previewActionClass as actionClass,
  TextPreview,
  HeaderTip,
} from "./preview-parts"
import { wrapControl } from "./preview-wrap"
import { textView, usePreviewRead } from "./preview-read"

const FILE = "file"
const FOLDER = "folder"

export function LibraryPreviewPane({ view, onNavigate }: { view: PanelView; onNavigate: (place: PanelPlace) => void }) {
  const { t } = useTranslation()
  const client = useClient()
  const { ref } = view
  const attachment = isAttachment(ref)
  const sessionId = ref.sessionId ?? ""
  const libraryItem = useLibraryItem(ref.itemId, { staleTime: 60_000, enabled: !attachment })
  const attachmentItem = useAttachment(sessionId, ref.itemId, { version: ref.version, enabled: attachment })
  const item = attachment ? attachmentItem : libraryItem
  const cleared = attachment && (item.data?.clearedAtUnixMs ?? 0) > 0
  // An attachment's version shown: the one asked for, or the latest once read.
  const version = attachment ? item.data?.version : undefined
  const source: ContentSource = attachment ? { sessionId, version } : {}
  const [saving, setSaving] = useState(false)
  const inFolder = ref.path !== undefined
  const directory = parentDirectory(ref.path ?? "")
  // A file of a folder: its size from its directory's listing.
  const siblings = useFolderEntries(ref.itemId, directory, {
    enabled: inFolder && (!attachment || (version !== undefined && !cleared)),
    source,
  })
  const entries = loadedEntries(siblings.data)
  const entry = inFolder ? entries?.find((e) => e.path === ref.path && !e.directory) : undefined
  useEffect(() => {
    if (inFolder && entries && !entry && siblings.hasNextPage && !siblings.isFetching) void siblings.fetchNextPage()
  }, [inFolder, entries, entry, siblings])

  const gone =
    isApiError(item.error, "not_found") ||
    isApiError(siblings.error, "not_found") ||
    (inFolder && entries !== undefined && !entry && !siblings.hasNextPage) ||
    (inFolder && item.data?.kind === "file")
  const folder = !inFolder && item.data?.kind === "folder"
  const name = ref.path !== undefined ? baseName(ref.path) : (item.data?.name ?? ref.name)
  const size = inFolder ? entry?.sizeBytes : item.data?.sizeBytes
  const kind = folder ? "folder" : "file"
  const download: LibraryDownload = inFolder
    ? { ...source, itemId: ref.itemId, path: ref.path! }
    : folder
      ? { ...source, itemId: ref.itemId, zip: true }
      : { ...source, itemId: ref.itemId }
  const downloadName = folder ? `${name}.zip` : name
  const downloadUrl = client.library.downloadUrl(download)

  // The file's preview, read once what it is is known: named by the file,
  // so a new one starts afresh (its blob URL goes with the old one).
  const readable = !gone && !cleared && !item.isError && !!item.data && !folder && (!inFolder || !!entry)
  const fileKey = `${sessionId}/${ref.itemId}/${version ?? ""}/${ref.path ?? ""}`
  const preview = usePreviewRead<LibraryPreview>(readable ? fileKey : null, (signal) =>
    client.library.preview({
      itemId: ref.itemId,
      ...(ref.path === undefined ? {} : { path: ref.path }),
      ...(attachment ? { sessionId, version } : {}),
      signal,
    }),
  )
  // A Markdown file's source is shown for the file it was asked for.
  const [sourceOf, setSourceOf] = useState<string | null>(null)
  const text = preview.data?.kind === "text" ? preview.data : null
  const textShown = text ? textView(name, text.text) : null
  const wrap = wrapControl(name, {
    text: textShown !== null,
    // Its room while the item and its file load, as the Markdown switch's.
    loading: !gone && !cleared && !folder && !item.isError && preview.data === undefined && preview.error === undefined,
    markdownRendered: !!textShown?.markdown && sourceOf !== fileKey,
  })

  return (
    <PreviewFind owner={fileKey} control={wrap}>
      <div className="flex h-full min-h-0 flex-col" data-library-panel-content>
        <PreviewHeader
          onBack={view.back ? () => onNavigate(view.back!) : undefined}
          icon={<LibraryIcon name={name} kind={kind} className="size-4 shrink-0" />}
          name={name}
          // The folder once its item is read (never the item's id), and the size after it.
          size={size !== undefined && !cleared && (!inFolder || item.data) ? formatSize(size) : undefined}
          folder={inFolder && item.data ? folderLabel(item.data.name, directory) : undefined}
          extra={
            attachment && item.data && (item.data.versions?.length ?? 0) > 1 ? (
              <VersionMenu
                item={item.data}
                onChoose={(next) => onNavigate({ ref: { ...ref, version: next }, ...(view.back ? { back: view.back } : {}) })}
              />
            ) : undefined
          }
          tip={
            text && textShown ? (
              <PreviewNotes truncated={text.truncated} tooLong={textShown.tooLong} />
            ) : undefined
          }
          view={
            textShown?.markdown
              ? { source: sourceOf === fileKey, onChange: (show) => setSourceOf(show ? fileKey : null) }
              : isMarkdownName(name) && !gone && !cleared && !folder && preview.data === undefined && preview.error === undefined
                ? "reserved"
                : null
          }
          wrap={wrap}
          actions={
            <>
              {/* Save to Library comes with the attachment, so it stands left of Download, which is there from the start. */}
              {attachment && !gone && !cleared && item.data && (
                <HeaderTip label={t("attachments.save.action")}>
                  <Button
                    variant="ghost"
                    size="icon-sm"
                    className={actionClass}
                    aria-label={t("attachments.save.action")}
                    onClick={() => setSaving(true)}
                  >
                    <LibraryBigIcon />
                  </Button>
                </HeaderTip>
              )}
              {!gone && !cleared && (
                <HeaderTip label={t("library.items.download")}>
                  <Button variant="ghost" size="icon-sm" className={actionClass} asChild>
                    <a
                      href={downloadUrl}
                      download={downloadName}
                      aria-label={t("library.items.downloadNamed", { name: downloadName })}
                    >
                      <DownloadIcon />
                    </a>
                  </Button>
                </HeaderTip>
              )}
              {!attachment && !gone && (
                <HeaderTip label={t("library.panel.showInLibrary")}>
                  <Button variant="ghost" size="icon-sm" className={actionClass} asChild>
                    <Link
                      to={libraryPagePath(ref, folder, view.directory)}
                      aria-label={t("library.panel.showInLibrary")}
                    >
                      <FolderOpenIcon />
                    </Link>
                  </Button>
                </HeaderTip>
              )}
            </>
          }
        />
        <PreviewBody>
          {gone ? (
            <Message
              icon={<TriangleAlertIcon className="size-4" />}
              text={t(attachment ? "attachments.notFound" : "library.folder.notFound")}
            />
          ) : cleared ? (
            <Message icon={<ArchiveXIcon className="size-4" />} text={t("attachments.clearedLong")} />
          ) : item.isError ? (
            <LoadFailed onRetry={() => void item.refetch()} />
          ) : inFolder && siblings.isError && !entry ? (
            // Its directory couldn't be listed (gone is said above): try again.
            <LoadFailed
              onRetry={() => void (siblings.isFetchNextPageError ? siblings.fetchNextPage() : siblings.refetch())}
            />
          ) : !item.data || (inFolder && !entry) ? (
            <Loading />
          ) : folder ? (
            <>
              <p className="px-4 pt-3 text-xs text-muted-foreground" data-folder-meta>
                {[
                  t("library.items.fileCount", { count: item.data.fileCount }),
                  formatSize(item.data.sizeBytes),
                  t("library.items.uploadedAt", { time: formatDateTime(item.data.createdAtUnixMs) }),
                ].join(t("library.panel.separator"))}
              </p>
              <FolderListing
                itemId={ref.itemId}
                source={source}
                folderName={item.data.name}
                directory={view.directory ?? ""}
                onDirectory={(next) => onNavigate({ ...view, directory: next })}
                onOpenFile={(path) =>
                  onNavigate({ ref: { ...ref, ...(version === undefined ? {} : { version }), path, name: baseName(path) }, back: view })
                }
              />
            </>
          ) : (
            <FileBody
              name={name}
              preview={preview}
              source={sourceOf === fileKey}
              sizeBytes={size ?? 0}
              createdAtUnixMs={inFolder ? undefined : item.data.createdAtUnixMs}
              download={{ url: downloadUrl, name: downloadName }}
            />
          )}
        </PreviewBody>
        {attachment && item.data && (
          <SaveAttachmentDialog
            open={saving}
            onOpenChange={setSaving}
            sessionId={sessionId}
            attachment={item.data}
            version={version}
          />
        )}
      </div>
    </PreviewFind>
  )
}

/** Where a file of a folder is: the folder's name and the file's directory. */
const folderLabel = (folder: string, directory: string) => (directory === "" ? folder : `${folder}/${directory}`)

/** A Library file's or an attachment's content, as its preview was read. */
function FileBody({
  name,
  preview,
  source,
  sizeBytes,
  createdAtUnixMs,
  download,
}: {
  name: string
  preview: ReturnType<typeof usePreviewRead<LibraryPreview>>
  source: boolean
  sizeBytes: number
  createdAtUnixMs?: number
  download: { url: string; name: string }
}) {
  const { t } = useTranslation()
  const { data, error } = preview
  if (error !== undefined) {
    if (isApiError(error, "not_found")) {
      return <Message icon={<TriangleAlertIcon className="size-4" />} text={t("library.folder.notFound")} />
    }
    // Cleared since the panel read the attachment.
    if (isAttachmentCleared(error)) {
      return <Message icon={<ArchiveXIcon className="size-4" />} text={t("attachments.clearedLong")} />
    }
    return <LoadFailed onRetry={preview.refresh} />
  }
  if (!data) return <Loading />
  switch (data.kind) {
    case "text":
      return <TextPreview name={name} text={data.text} view={textView(name, data.text)} source={source} />
    case "image":
      return <ImagePreview name={name} blob={data.blob} />
    default:
      return (
        <NoPreview
          text={t(data.kind === "too_large" ? "library.panel.tooLarge" : "library.panel.noPreview")}
          rows={[
            [t("library.panel.kind"), t("library.items.file")],
            [t("library.panel.size"), formatSize(sizeBytes)],
            ...(createdAtUnixMs === undefined
              ? []
              : [[t("library.panel.uploaded"), formatDateTime(createdAtUnixMs)] as [string, string]]),
          ]}
          download={download}
        />
      )
  }
}

/** A folder's directory: its subdirectories and files, each file opening in the panel. */
function FolderListing({
  itemId,
  source,
  folderName,
  directory,
  onDirectory,
  onOpenFile,
}: {
  itemId: string
  source: ContentSource
  folderName: string
  directory: string
  onDirectory: (directory: string) => void
  onOpenFile: (path: string) => void
}) {
  const { t } = useTranslation()
  const entries = useFolderEntries(itemId, directory, { source })
  const rows = loadedEntries(entries.data)
  const rowClass =
    "flex w-full min-w-0 items-center gap-3 rounded-md px-2 py-1.5 text-left text-sm outline-none hover:bg-foreground/5 focus-visible:ring-2 focus-visible:ring-ring/50"
  return (
    <div className="flex flex-col gap-1 p-2" data-folder-listing>
      {directory !== "" && (
        <button type="button" className={cn(rowClass, "text-muted-foreground")} onClick={() => onDirectory(parentDirectory(directory))}>
          <ArrowLeftIcon className="size-4 shrink-0" aria-hidden />
          <span className="min-w-0 truncate">{folderLabel(folderName, directory)}</span>
        </button>
      )}
      {entries.isError && !rows ? (
        <LoadFailed onRetry={() => void entries.refetch()} />
      ) : !rows ? (
        <Loading />
      ) : (
        <ul className="flex flex-col" aria-label={folderLabel(folderName, directory)}>
          {rows.map((entry) => {
            return (
              <li key={entry.path} data-panel-entry={entry.path}>
                <button
                  type="button"
                  className={rowClass}
                  onClick={() => (entry.directory ? onDirectory(entry.path) : onOpenFile(entry.path))}
                >
                  <LibraryIcon
                    name={entry.name}
                    kind={entry.directory ? FOLDER : FILE}
                    className="size-4 shrink-0 text-muted-foreground"
                  />
                  <span className="min-w-0 flex-1 truncate">{entry.name}</span>
                  <span className="shrink-0 text-xs text-muted-foreground tabular-nums">
                    {entry.directory ? t("library.items.fileCount", { count: entry.fileCount }) : formatSize(entry.sizeBytes)}
                  </span>
                  {entry.directory && <ChevronRightIcon className="size-4 shrink-0 text-muted-foreground" aria-hidden />}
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
          {entries.isFetchingNextPage && <Spinner aria-hidden />}
          {t("library.items.loadMore")}
        </Button>
      )}
    </div>
  )
}
