// What the session page's right panel shows of a Library reference or a
// session's attachment: a header (name, folder path, size; Download, Show
// in Library or, for an attachment, its version and Save to Library;
// Close) and the content. Text is rendered here (highlighted by extension,
// Markdown rendered as untrusted); images, SVG included, show only through
// <img> from a blob: URL, never as markup in this page; a folder lists its
// files, each opening here; anything else shows what is known about it. An
// attachment whose content was cleared says so and offers nothing.

import {
  ArchiveXIcon,
  ArrowLeftIcon,
  ChevronRightIcon,
  DownloadIcon,
  FolderOpenIcon,
  LibraryBigIcon,
  TriangleAlertIcon,
  XIcon,
} from "lucide-react"
import { useCallback, useEffect, useMemo, useState, type ReactNode } from "react"
import { Trans, useTranslation } from "react-i18next"
import { Link } from "react-router"
import type { BundledLanguage } from "shiki"

import { useClient } from "@/api/context"
import { isApiError } from "@/api/errors"
import { loadedEntries, useAttachment, useFolderEntries, useLibraryItem } from "@/api/library-hooks"
import type { ContentSource, LibraryDownload, LibraryPreview } from "@/api/types"
import { CodeBlockBody, CodeBlockContainer, createRawTokens, highlightUncached } from "@/components/ai-elements/code-block"
import { Button } from "@/components/ui/button"
import { SheetTitle } from "@/components/ui/sheet"
import { Skeleton } from "@/components/ui/skeleton"
import { Spinner } from "@/components/ui/spinner"
import { formatSize } from "@/lib/library"
import {
  baseName,
  isAttachment,
  isMarkdownName,
  libraryPagePath,
  parentDirectory,
  type LibraryRef,
} from "@/lib/library-refs"
import { isAttachmentCleared } from "@/lib/library-text"
import { HIGHLIGHT_MAX_CHARS, previewLanguage } from "@/lib/preview-language"
import { formatDateTime } from "@/lib/time"
import { cn } from "@/lib/utils"

import { SaveAttachmentDialog, VersionMenu } from "./attachment-actions"
import { LibraryIcon } from "./library-chip"
import { PreviewMarkdown } from "./preview-markdown"

/**
 * What the panel shows of a reference (an attachment's names its session
 * and maybe a version), and where it came from.
 */
export interface PanelView {
  ref: LibraryRef
  /** A folder's directory shown (its top when empty or missing). */
  directory?: string
  /** The folder listing a file was opened from, or the attachment list, to go back to. */
  back?: PanelPlace
}

/** What the panel shows: a reference, or the session's attachments. */
export type PanelPlace = PanelView | "attachments"

const FILE = "file"
const FOLDER = "folder"
const actionClass = "text-muted-foreground hover:text-foreground"

export function LibraryPreviewPane({
  view,
  onNavigate,
  onClose,
  titleId,
  inSheet = false,
}: {
  view: PanelView
  onNavigate: (place: PanelPlace) => void
  onClose: () => void
  /** The heading's id, which names the panel. */
  titleId: string
  /** Shown in a sheet (on a phone), whose title is the heading. */
  inSheet?: boolean
}) {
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
  const heading = (
    <h2 id={titleId} className="truncate text-sm leading-tight font-medium" title={name}>
      {name}
    </h2>
  )
  const downloadUrl = client.library.downloadUrl(download)

  return (
    <div className="flex h-full min-h-0 flex-col" data-library-panel-content>
      <header className="flex shrink-0 items-start gap-2 border-b px-3 py-2.5">
        {view.back && (
          <Button
            variant="ghost"
            size="icon-sm"
            className={cn("-ml-1", actionClass)}
            aria-label={t("library.panel.back")}
            title={t("library.panel.back")}
            onClick={() => onNavigate(view.back!)}
          >
            <ArrowLeftIcon />
          </Button>
        )}
        <LibraryIcon name={name} kind={kind} className="mt-1.5 size-4 shrink-0 text-muted-foreground" />
        <div className="flex min-w-0 flex-1 flex-col gap-0.5 py-1">
          {inSheet ? <SheetTitle asChild>{heading}</SheetTitle> : heading}
          <p className="flex min-w-0 items-center gap-2 text-xs text-muted-foreground" data-panel-meta>
            {inFolder && (
              <span className="min-w-0 truncate" title={folderLabel(item.data?.name ?? ref.itemId, directory)} data-panel-folder>
                {folderLabel(item.data?.name ?? ref.itemId, directory)}
              </span>
            )}
            {size !== undefined && !cleared && (
              <span className="shrink-0 tabular-nums" data-panel-size>
                {formatSize(size)}
              </span>
            )}
            {attachment && item.data && (item.data.versions?.length ?? 0) > 1 && (
              <VersionMenu
                item={item.data}
                onChoose={(next) => onNavigate({ ref: { ...ref, version: next }, ...(view.back ? { back: view.back } : {}) })}
              />
            )}
          </p>
        </div>
        <div className="flex shrink-0 items-center gap-0.5">
          {!gone && !cleared && (
            <Button variant="ghost" size="icon-sm" className={actionClass} asChild>
              <a
                href={downloadUrl}
                download={downloadName}
                aria-label={t("library.items.downloadNamed", { name: downloadName })}
                title={t("library.items.download")}
              >
                <DownloadIcon />
              </a>
            </Button>
          )}
          {attachment && !gone && !cleared && item.data && (
            <Button
              variant="ghost"
              size="icon-sm"
              className={actionClass}
              aria-label={t("attachments.save.action")}
              title={t("attachments.save.action")}
              onClick={() => setSaving(true)}
            >
              <LibraryBigIcon />
            </Button>
          )}
          {!attachment && !gone && (
            <Button variant="ghost" size="icon-sm" className={actionClass} asChild>
              <Link
                to={libraryPagePath(ref, folder, view.directory)}
                aria-label={t("library.panel.showInLibrary")}
                title={t("library.panel.showInLibrary")}
              >
                <FolderOpenIcon />
              </Link>
            </Button>
          )}
          <Button
            variant="ghost"
            size="icon-sm"
            className={actionClass}
            aria-label={t("library.panel.close")}
            title={t("library.panel.close")}
            onClick={onClose}
          >
            <XIcon />
          </Button>
        </div>
      </header>
      <div className="min-h-0 flex-1 overflow-auto" data-panel-body>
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
          <FilePreview
            // A new file starts afresh (its blob URL goes with the old one).
            key={`${sessionId}/${ref.itemId}/${version ?? ""}/${ref.path ?? ""}`}
            itemId={ref.itemId}
            source={source}
            path={ref.path}
            name={name}
            sizeBytes={size ?? 0}
            createdAtUnixMs={inFolder ? undefined : item.data.createdAtUnixMs}
            downloadUrl={downloadUrl}
            downloadName={downloadName}
          />
        )}
      </div>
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
  )
}

/** Where a file of a folder is: the folder's name and the file's directory. */
const folderLabel = (folder: string, directory: string) => (directory === "" ? folder : `${folder}/${directory}`)

function Message({ icon, text, children }: { icon?: ReactNode; text: string; children?: ReactNode }) {
  return (
    <div className="flex flex-col items-center gap-3 px-6 py-12 text-center text-sm text-muted-foreground" data-panel-message>
      {icon}
      <p className="text-pretty">{text}</p>
      {children}
    </div>
  )
}

function Loading() {
  const { t } = useTranslation()
  return (
    <div aria-busy="true" aria-label={t("common.loading")} className="flex flex-col gap-2 p-4">
      <Skeleton className="h-3.5 w-2/3" />
      <Skeleton className="h-3.5 w-1/2" />
      <Skeleton className="h-3.5 w-3/5" />
    </div>
  )
}

function LoadFailed({ onRetry }: { onRetry: () => void }) {
  const { t } = useTranslation()
  return (
    <Message icon={<TriangleAlertIcon className="size-4 text-destructive" />} text={t("library.panel.loadFailed")}>
      <Button variant="outline" size="sm" onClick={onRetry}>
        {t("common.tryAgain")}
      </Button>
    </Message>
  )
}

type PreviewState = { status: "loading" } | { status: "done"; preview: LibraryPreview } | { status: "failed"; error: unknown }

/** Reads a file's preview; aborted when the file changes, a retry starts or the panel closes. */
function usePreview(itemId: string, path: string | undefined, { sessionId, version }: ContentSource) {
  const client = useClient()
  const [attempt, setAttempt] = useState(0)
  // Each read is named by what it reads; a result of another read shows as loading.
  const request = useMemo(() => ({ itemId, path, sessionId, version, attempt }), [itemId, path, sessionId, version, attempt])
  const [result, setResult] = useState<{ request: typeof request; state: PreviewState } | null>(null)
  useEffect(() => {
    const abort = new AbortController()
    const { itemId: id, path: file } = request
    client.library
      .preview({
        itemId: id,
        ...(file === undefined ? {} : { path: file }),
        ...(request.sessionId ? { sessionId: request.sessionId, version: request.version } : {}),
        signal: abort.signal,
      })
      .then(
        (preview) => !abort.signal.aborted && setResult({ request, state: { status: "done", preview } }),
        (error: unknown) => !abort.signal.aborted && setResult({ request, state: { status: "failed", error } }),
      )
    return () => abort.abort()
  }, [client, request])
  const state: PreviewState = result?.request === request ? result.state : { status: "loading" }
  return { state, retry: () => setAttempt((n) => n + 1) }
}

function FilePreview({
  itemId,
  source,
  path,
  name,
  sizeBytes,
  createdAtUnixMs,
  downloadUrl,
  downloadName,
}: {
  itemId: string
  source: ContentSource
  path?: string
  name: string
  sizeBytes: number
  createdAtUnixMs?: number
  downloadUrl: string
  downloadName: string
}) {
  const { t } = useTranslation()
  const { state, retry } = usePreview(itemId, path, source)
  if (state.status === "loading") return <Loading />
  if (state.status === "failed") {
    if (isApiError(state.error, "not_found")) {
      return <Message icon={<TriangleAlertIcon className="size-4" />} text={t("library.folder.notFound")} />
    }
    // Cleared since the panel read the attachment.
    if (isAttachmentCleared(state.error)) {
      return <Message icon={<ArchiveXIcon className="size-4" />} text={t("attachments.clearedLong")} />
    }
    return <LoadFailed onRetry={retry} />
  }
  const { preview } = state
  switch (preview.kind) {
    case "text":
      return (
        <TextPreview name={name} text={preview.text} truncated={preview.truncated} downloadUrl={downloadUrl} downloadName={downloadName} />
      )
    case "image":
      return <ImagePreview name={name} blob={preview.blob} />
    default:
      return (
        <NoPreview
          text={t(preview.kind === "too_large" ? "library.panel.tooLarge" : "library.panel.noPreview")}
          rows={[
            [t("library.panel.kind"), t("library.items.file")],
            [t("library.panel.size"), formatSize(sizeBytes)],
            ...(createdAtUnixMs === undefined
              ? []
              : [[t("library.panel.uploaded"), formatDateTime(createdAtUnixMs)] as [string, string]]),
          ]}
          downloadUrl={downloadUrl}
          downloadName={downloadName}
        />
      )
  }
}

/** A file without a preview: what is known of it, and Download. */
function NoPreview({
  text,
  rows,
  downloadUrl,
  downloadName,
}: {
  text: string
  rows: [string, string][]
  downloadUrl: string
  downloadName: string
}) {
  const { t } = useTranslation()
  return (
    <div className="flex flex-col gap-4 p-4" data-no-preview>
      <p className="text-sm text-muted-foreground">{text}</p>
      <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1.5 text-sm">
        {rows.map(([label, value]) => (
          <div key={label} className="contents">
            <dt className="text-muted-foreground">{label}</dt>
            <dd className="min-w-0 break-words select-text">{value}</dd>
          </div>
        ))}
      </dl>
      <Button variant="outline" size="sm" className="w-fit" asChild>
        <a href={downloadUrl} download={downloadName}>
          <DownloadIcon />
          {t("library.items.download")}
        </a>
      </Button>
    </div>
  )
}

/** Text, highlighted by the file's extension; Markdown rendered, with its source a toggle away. */
function TextPreview({
  name,
  text,
  truncated,
  downloadUrl,
  downloadName,
}: {
  name: string
  text: string
  truncated: boolean
  downloadUrl: string
  downloadName: string
}) {
  const { t } = useTranslation()
  // Past the highlighting limit Markdown isn't rendered (it would hold up
  // the page): its source shows, saying why.
  const markdownName = isMarkdownName(name)
  const tooLong = markdownName && text.length > HIGHLIGHT_MAX_CHARS
  const markdown = markdownName && !tooLong
  const [source, setSource] = useState(false)
  return (
    <div className="flex flex-col" data-text-preview>
      {tooLong && (
        <p className="border-b px-4 py-2 text-xs text-muted-foreground" data-markdown-too-long>
          {t("library.panel.markdownTooLong")}
        </p>
      )}
      {(truncated || markdown) && (
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5 border-b px-4 py-2 text-xs text-muted-foreground">
          {truncated && (
            <p className="min-w-0 flex-1" data-truncated>
              <Trans
                i18nKey="library.panel.truncated"
                components={{
                  download: (
                    // oxlint-disable-next-line jsx-a11y/anchor-has-content -- Trans fills it
                    <a
                      href={downloadUrl}
                      download={downloadName}
                      className="text-foreground underline underline-offset-4 hover:text-primary"
                    />
                  ),
                }}
              />
            </p>
          )}
          {markdown && (
            <div className="ml-auto flex shrink-0 rounded-md border p-0.5" role="group" aria-label={t("library.panel.view")}>
              {[false, true].map((showSource) => (
                <button
                  key={String(showSource)}
                  type="button"
                  aria-pressed={source === showSource}
                  className={cn(
                    "rounded-sm px-2 py-0.5 outline-none focus-visible:ring-2 focus-visible:ring-ring/50",
                    source === showSource ? "bg-muted text-foreground" : "hover:text-foreground",
                  )}
                  onClick={() => setSource(showSource)}
                >
                  {t(showSource ? "library.panel.source" : "library.panel.rendered")}
                </button>
              ))}
            </div>
          )}
        </div>
      )}
      {markdown && !source ? (
        <div className="px-5 py-4 select-text" data-markdown-preview>
          <PreviewMarkdown>{text}</PreviewMarkdown>
        </div>
      ) : (
        <CodePreview text={text} name={name} />
      )}
    </div>
  )
}

const PLAIN_TEXT = "text" as BundledLanguage

/**
 * A file's text as tokens: plain at once, highlighted once Shiki has them.
 * Never through the shared token cache, which keys by length and both
 * ends: two files alike there would show each other's text, and every
 * preview would stay in memory. Past `HIGHLIGHT_MAX_CHARS`, plain only.
 */
function usePreviewTokens(text: string, language: BundledLanguage) {
  const plain = useMemo(() => createRawTokens(text), [text])
  const highlight = text.length <= HIGHLIGHT_MAX_CHARS && language !== PLAIN_TEXT
  const [highlighted, setHighlighted] = useState<{ text: string; language: string; tokens: ReturnType<typeof createRawTokens> } | null>(null)
  useEffect(() => {
    if (!highlight) return
    let current = true
    highlightUncached(text, language).then(
      (tokens) => current && setHighlighted({ text, language, tokens }),
      () => {
        // Plain text stays.
      },
    )
    return () => {
      current = false
    }
  }, [text, language, highlight])
  // Tokens of other text never show.
  return highlighted && highlighted.text === text && highlighted.language === language ? highlighted.tokens : plain
}

function CodePreview({ text, name }: { text: string; name: string }) {
  const language = text.length > HIGHLIGHT_MAX_CHARS ? PLAIN_TEXT : previewLanguage(name)
  const tokenized = usePreviewTokens(text, language)
  return (
    <CodeBlockContainer language={language} className="rounded-none border-0 select-text" data-code-preview>
      <CodeBlockBody tokenized={tokenized} showLineNumbers wrap className="min-h-full bg-transparent" />
    </CodeBlockContainer>
  )
}

/**
 * An image from its Blob, only ever through <img> and a blob: URL (an SVG
 * in <img> is a picture: no scripts, no events, no loads); the URL is
 * revoked when the image goes. Fits the panel, or shows at its own size.
 */
function ImagePreview({ name, blob }: { name: string; blob: Blob }) {
  const { t } = useTranslation()
  const [actual, setActual] = useState(false)
  // The blob: URL lives as long as the <img> that shows it.
  const showBlob = useCallback(
    (img: HTMLImageElement | null) => {
      if (!img) return
      const url = URL.createObjectURL(blob)
      img.src = url
      return () => URL.revokeObjectURL(url)
    },
    [blob],
  )
  return (
    <div className="flex h-full min-h-0 flex-col" data-image-preview>
      <div className="flex shrink-0 items-center justify-end gap-2 border-b px-4 py-2 text-xs text-muted-foreground">
        <button
          type="button"
          aria-pressed={actual}
          className="rounded-sm px-2 py-0.5 outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50 aria-pressed:bg-muted aria-pressed:text-foreground"
          onClick={() => setActual((a) => !a)}
        >
          {t(actual ? "library.panel.fit" : "library.panel.actualSize")}
        </button>
      </div>
      <div
        className={cn(
          "min-h-0 flex-1 overflow-auto bg-[repeating-conic-gradient(var(--color-muted)_0_25%,transparent_0_50%)] bg-[length:16px_16px] p-4",
          !actual && "flex items-center justify-center",
        )}
      >
        <img
            ref={showBlob}
            alt={name}
            draggable={false}
            className={cn(actual ? "max-w-none" : "max-h-full max-w-full object-contain")}
          />
      </div>
    </div>
  )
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
