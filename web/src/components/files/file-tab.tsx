// A file on the session's device, opened from the Files tab or a tool card
// in a tab of its own: the preview's one-row header (its name, size and
// directory: relative to the working directory for a file inside it, the
// absolute one for any other; the Markdown switch, Find and Wrap lines,
// Save as attachment and Download, see `file-take.ts`; no Library), and
// its content read only: text colored
// through the code view (cut at the preview's limit, which the tip after
// the name says), Markdown rendered, an image, or its size and that it
// can't be previewed. Its text can be searched (the find box), and Show in
// Files, at the header's end, shows its row in the Files tab (disabled for
// a file outside the working directory, which has none). Asked for a line
// (`goTo`, from a search's result), it shows that line about a third from
// the top and marks it (Markdown shows its source for it); a line past
// what is shown is said in the tip after the name. It is read again, silently, when the tab is selected
// again, when a turn of the session ends and on Refresh in the tab's menu
// (`refreshes`), keeping what it shows until the new read is there; once
// its last read timed out, only on Refresh, "Try again" or the file
// pressed again.

import { DownloadIcon, FolderTreeIcon, PaperclipIcon, TriangleAlertIcon } from "lucide-react"
import { useEffect, useRef, useState } from "react"
import { useTranslation } from "react-i18next"

import { serverMessage } from "@/api/errors"
import { fileDirectory, fileName } from "@/api/session-files"
import { DevOnly } from "@/components/dev-only"
import { LibraryIcon } from "@/components/library/library-chip"
import { PreviewBody, PreviewFind } from "@/components/library/preview-find"
import {
  HeaderTip,
  ImagePreview,
  LoadFailed,
  Loading,
  Message,
  NoPreview,
  PreviewHeader,
  PreviewNotes,
  previewActionClass,
  TextPreview,
} from "@/components/library/preview-parts"
import { wrapControl } from "@/components/library/preview-wrap"
import { textView } from "@/components/library/preview-read"
import { Button } from "@/components/ui/button"
import { Spinner } from "@/components/ui/spinner"
import { formatSize } from "@/lib/library"
import type { FileLineRequest } from "@/lib/tab-panel"
import { isMarkdownName } from "@/lib/library-refs"

import { useFileTake, type FileTake } from "./file-take"
import { useSessionFilesInfo } from "./files-info"
import { filesErrorText, isPathGone, lineBy, unavailableBy, type FilesLine } from "./files-text"
import { UnavailableLine } from "./unavailable-line"
import { isTimedOut, useMenuRefresh, useRereads, useSessionFile } from "./use-session-files"

type FileTab = { id: string; kind: "file"; path: string; sizeBytes?: number; timedOut?: boolean; goTo?: FileLineRequest }

interface FileTabProps {
  tab: FileTab
  setTimedOut: (timedOut: boolean) => void
  /** Its tab's menu's Refresh, counted: each one reads the file again, though its last read timed out. */
  refreshes: number
  /** Shows a file of the working directory (its relative path) in the session's Files tab. */
  showInFiles: (path: string) => void
  /** Notes that the line request `seq` is done (shown, or said to be past what is shown): kept with the tab. */
  setLineHandled: (seq: number) => void
}

export function FileTabContent({ tab, setTimedOut, refreshes, showInFiles, setLineHandled }: FileTabProps) {
  const info = useSessionFilesInfo()
  if (!info) return null
  return (
    <SessionFile
      key={`${info.sessionId}/${tab.path}`}
      sessionId={info.sessionId}
      tab={tab}
      setTimedOut={setTimedOut}
      refreshes={refreshes}
      showInFiles={showInFiles}
      setLineHandled={setLineHandled}
    />
  )
}

function SessionFile({ sessionId, tab, setTimedOut, refreshes, showInFiles, setLineHandled }: FileTabProps & { sessionId: string }) {
  const { t } = useTranslation()
  const info = useSessionFilesInfo()
  const { path } = tab
  const name = fileName(path)
  // `""` at the working directory's top; `/` at the device's.
  const folder = fileDirectory(path)
  // A file whose last read timed out isn't read again by itself (`heldBack`).
  const timedOut = tab.timedOut === true
  const read = useSessionFile(sessionId, path, timedOut)
  const { value, error } = read
  // The top row's line: the page knows why, or the last read said so (the
  // files out of reach, or a passing failure while what was read stays).
  const failedBy = lineBy(read)
  const line: FilesLine | null = info?.blocker ?? failedBy
  const refresh = read.refetch
  useRereads(() => {
    if (!timedOut) refresh()
  }, failedBy)
  useMenuRefresh(refreshes, refresh)
  // Whether its last read timed out, kept with the tab as its reads settle.
  const settled = !read.fetching && (value !== undefined || error !== undefined)
  const nowTimedOut = settled ? isTimedOut(error) : timedOut
  const keepTimedOut = useRef(setTimedOut)
  useEffect(() => {
    keepTimedOut.current = setTimedOut
  })
  useEffect(() => {
    if (nowTimedOut !== timedOut) keepTimedOut.current(nowTimedOut)
  }, [nowTimedOut, timedOut])
  // Pressed again (its name in the tree or a card) while it shows: read again.
  const wasTimedOut = useRef(timedOut)
  useEffect(() => {
    const was = wasTimedOut.current
    wasTimedOut.current = timedOut
    if (was && !timedOut && isTimedOut(error) && !read.fetching) refresh()
  }, [timedOut, error, read.fetching, refresh])
  const [source, setSource] = useState(false)

  const gone = isPathGone(error)
  const take = useFileTake(path, gone)
  // What was read stays while it is read again, and when that fails with the
  // files out of reach or for a passing reason; another failure takes its place.
  const shown = value && (error === undefined || failedBy !== null) && !gone ? value : undefined
  const size = shown && shown.sizeBytes >= 0 ? shown.sizeBytes : tab.sizeBytes
  const text = shown?.kind === "text" ? shown : null
  const view = text ? textView(name, text.text) : null
  // A line asked for and not handled yet (the tab keeps that): Markdown shows its source for it, once.
  const { goTo } = tab
  const pending = goTo && !goTo.handled ? goTo : undefined
  const [seenGoTo, setSeenGoTo] = useState<number | null>(null)
  if (pending && view && pending.seq !== seenGoTo) {
    setSeenGoTo(pending.seq)
    if (view.markdown) setSource(true)
  }
  const pastLine = goTo && text && goTo.line > lineCount(text.text) ? goTo.line : undefined
  // Done once the file is there: the code view says so as it shows the line; a line
  // past what is shown, or a file that isn't text, is done as it comes.
  const handled = useRef(setLineHandled)
  useEffect(() => {
    handled.current = setLineHandled
  })
  const doneWithout = pending !== undefined && shown !== undefined && (text === null || pastLine !== undefined)
  useEffect(() => {
    if (doneWithout && pending) handled.current(pending.seq)
  }, [doneWithout, pending])

  let body
  if (gone) {
    body = <Message icon={<TriangleAlertIcon className="size-4" />} text={t("files.file.notFound")} />
  } else if (shown) {
    body =
      shown.kind === "text" ? (
        <TextPreview name={name} text={shown.text} view={view!} source={source} goTo={goTo} onLineShown={setLineHandled} />
      ) : shown.kind === "image" ? (
        <ImagePreview name={name} blob={shown.blob} />
      ) : (
        <NoPreview
          text={t(shown.kind === "too_large" ? "library.panel.tooLarge" : "library.panel.noPreview")}
          rows={[
            [t("library.panel.kind"), t("library.items.file")],
            ...(size === undefined ? [] : [[t("library.panel.size"), formatSize(size)] as [string, string]]),
          ]}
        />
      )
  } else if (error !== undefined && unavailableBy(error) !== null) {
    body = <Message text={t("files.file.unreadable")} />
  } else if (error !== undefined) {
    body = (
      <LoadFailed onRetry={refresh} text={t("files.file.loadFailed")}>
        <p>
          {filesErrorText(error)}
          <DevOnly> ({serverMessage(error)})</DevOnly>
        </p>
      </LoadFailed>
    )
  } else {
    body = <Loading />
  }

  const wrap = wrapControl(name, {
    text: text !== null,
    loading: !gone && value === undefined && error === undefined,
    markdownRendered: !!view?.markdown && !source,
  })
  return (
    <PreviewFind owner={path} control={wrap}>
      <div className="flex h-full min-h-0 flex-col" data-file-tab>
        <PreviewHeader
          icon={<LibraryIcon name={name} kind="file" className="size-4 shrink-0" />}
          name={name}
          size={size !== undefined && !gone ? formatSize(size) : undefined}
          folder={folder === "" ? undefined : folder}
          tip={text && view ? <PreviewNotes truncated={text.truncated} tooLong={view.tooLong} pastLine={pastLine} /> : undefined}
          state={line ? <UnavailableLine cause={line} /> : undefined}
          view={view?.markdown ? { source, onChange: setSource } : isMarkdownName(name) && !gone && value === undefined && error === undefined ? "reserved" : null}
          wrap={wrap}
          actions={
            <>
              {take && <SaveButton take={take} />}
              {take && <DownloadButton take={take} name={name} />}
              <ShowInFiles path={path} onShow={showInFiles} />
            </>
          }
        />
        <PreviewBody>{body}</PreviewBody>
      </div>
    </PreviewFind>
  )
}

/** How many lines a text has (a last line break ends the last line; it doesn't start another). */
const lineCount = (text: string) => {
  let count = 1
  for (let at = text.indexOf("\n"); at >= 0 && at < text.length - 1; at = text.indexOf("\n", at + 1)) count++
  return text === "" ? 0 : count
}

/**
 * Save as attachment: there from the start, for every kind of file. While
 * the save runs, a spinner in the icon's place and disabled; disabled too
 * while the files are out of reach, the file isn't there, or another file
 * of the device is being saved (the tooltip says which).
 */
function SaveButton({ take }: { take: FileTake }) {
  const { t } = useTranslation()
  const blocked = take.saveBlocked
  const label = t("files.take.save")
  return (
    <HeaderTip label={blocked ?? label} disabled={blocked !== null}>
      <Button
        variant="ghost"
        size="icon-sm"
        className={previewActionClass}
        aria-label={label}
        aria-description={blocked ?? undefined}
        aria-busy={take.saving || undefined}
        disabled={blocked !== null}
        onClick={take.save}
        data-file-save={take.saving ? "saving" : ""}
      >
        {take.saving ? <Spinner aria-hidden role={undefined} aria-label={undefined} /> : <PaperclipIcon />}
      </Button>
    </HeaderTip>
  )
}

/**
 * Download: the browser fetches the file from the download route. Disabled
 * (a button, not the link) while the files are out of reach, the file
 * isn't there, or a save from the device runs.
 */
function DownloadButton({ take, name }: { take: FileTake; name: string }) {
  const { t } = useTranslation()
  const blocked = take.downloadBlocked
  const label = t("files.take.download")
  return (
    <HeaderTip label={blocked ?? label} disabled={blocked !== null}>
      {blocked === null ? (
        <Button variant="ghost" size="icon-sm" className={previewActionClass} asChild>
          <a href={take.downloadUrl} download={name} aria-label={label} data-file-download>
            <DownloadIcon />
          </a>
        </Button>
      ) : (
        <Button variant="ghost" size="icon-sm" className={previewActionClass} aria-label={label} aria-description={blocked} disabled data-file-download>
          <DownloadIcon />
        </Button>
      )}
    </HeaderTip>
  )
}

/**
 * Show in Files: there from the start, at the header's end. A file opened
 * by an absolute path is outside the working directory and has no row in
 * the tree: the button is disabled, and its tooltip says why.
 */
function ShowInFiles({ path, onShow }: { path: string; onShow: (path: string) => void }) {
  const { t } = useTranslation()
  const outside = path.startsWith("/")
  return (
    <HeaderTip label={t(outside ? "files.file.outsideFiles" : "files.file.showInFiles")} disabled={outside}>
      <Button
        variant="ghost"
        size="icon-sm"
        className={previewActionClass}
        aria-label={t("files.file.showInFiles")}
        aria-description={outside ? t("files.file.outsideFiles") : undefined}
        disabled={outside}
        onClick={() => onShow(path)}
        data-show-in-files
      >
        <FolderTreeIcon />
      </Button>
    </HeaderTip>
  )
}
