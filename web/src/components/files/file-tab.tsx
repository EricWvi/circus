// A file on the session's device, opened from the Files tab or a tool card
// in a tab of its own: the preview's one-row header (its name, size and
// directory: relative to the working directory for a file inside it, the
// absolute one for any other; the Markdown switch;
// Refresh, no Download and no Library), and its content read only: text
// colored through the code view (cut at the preview's limit, which the tip
// after the name says), Markdown rendered, an image, or its size and that
// it can't be previewed. It is read again when the tab is selected again,
// when a turn of the session ends and on Refresh, keeping what it shows
// until the new read is there; once its last read timed out, only on
// Refresh, "Try again" or the file pressed again.

import { RefreshCwIcon, TriangleAlertIcon } from "lucide-react"
import { useEffect, useRef, useState } from "react"
import { useTranslation } from "react-i18next"

import { serverMessage } from "@/api/errors"
import { fileDirectory, fileName } from "@/api/session-files"
import { DevOnly } from "@/components/dev-only"
import { LibraryIcon } from "@/components/library/library-chip"
import {
  ImagePreview,
  LoadFailed,
  Loading,
  Message,
  NoPreview,
  PreviewHeader,
  PreviewNotes,
  previewActionClass,
  TextPreview,
  HeaderTip,
} from "@/components/library/preview-parts"
import { wrapControl } from "@/components/library/preview-wrap"
import { textView } from "@/components/library/preview-read"
import { Button } from "@/components/ui/button"
import { formatSize } from "@/lib/library"
import { isMarkdownName } from "@/lib/library-refs"
import { cn } from "@/lib/utils"

import { useSessionFilesInfo } from "./files-info"
import { filesErrorText, isPathGone, lineBy, unavailableBy, type FilesLine } from "./files-text"
import { UnavailableLine } from "./unavailable-line"
import { isTimedOut, useRereads, useSessionFile } from "./use-session-files"

type FileTab = { id: string; kind: "file"; path: string; sizeBytes?: number; timedOut?: boolean }

export function FileTabContent({ tab, setTimedOut }: { tab: FileTab; setTimedOut: (timedOut: boolean) => void }) {
  const info = useSessionFilesInfo()
  if (!info) return null
  return <SessionFile key={`${info.sessionId}/${tab.path}`} sessionId={info.sessionId} tab={tab} setTimedOut={setTimedOut} />
}

function SessionFile({ sessionId, tab, setTimedOut }: { sessionId: string; tab: FileTab; setTimedOut: (timedOut: boolean) => void }) {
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
  // What was read stays while it is read again, and when that fails with the
  // files out of reach or for a passing reason; another failure takes its place.
  const shown = value && (error === undefined || failedBy !== null) && !gone ? value : undefined
  const size = shown && shown.sizeBytes >= 0 ? shown.sizeBytes : tab.sizeBytes
  const text = shown?.kind === "text" ? shown : null
  const view = text ? textView(name, text.text) : null

  let body
  if (gone) {
    body = <Message icon={<TriangleAlertIcon className="size-4" />} text={t("files.file.notFound")} />
  } else if (shown) {
    body =
      shown.kind === "text" ? (
        <TextPreview name={name} text={shown.text} view={view!} source={source} />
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
        <p className="text-pretty">
          {filesErrorText(error)}
          <DevOnly> ({serverMessage(error)})</DevOnly>
        </p>
      </LoadFailed>
    )
  } else {
    body = <Loading />
  }

  return (
    <div className="flex h-full min-h-0 flex-col" data-file-tab>
      <PreviewHeader
        icon={<LibraryIcon name={name} kind="file" className="size-4 shrink-0" />}
        name={name}
        size={size !== undefined && !gone ? formatSize(size) : undefined}
        folder={folder === "" ? undefined : folder}
        tip={text && view ? <PreviewNotes truncated={text.truncated} tooLong={view.tooLong} /> : undefined}
        state={line ? <UnavailableLine cause={line} /> : undefined}
        view={view?.markdown ? { source, onChange: setSource } : isMarkdownName(name) && !gone && value === undefined && error === undefined ? "reserved" : null}
        wrap={wrapControl(name, {
          text: text !== null,
          loading: !gone && value === undefined && error === undefined,
          markdownRendered: !!view?.markdown && !source,
        })}
        actions={
          <HeaderTip label={t("files.refresh")}>
            <Button
              variant="ghost"
              size="icon-sm"
              className={previewActionClass}
              aria-label={t("files.refresh")}
              onClick={refresh}
              data-files-refresh
            >
              <RefreshCwIcon className={cn(read.fetching && "animate-spin")} />
            </Button>
          </HeaderTip>
        }
      />
      <div className="min-h-0 flex-1 overflow-auto" data-panel-body>
        {body}
      </div>
    </div>
  )
}
