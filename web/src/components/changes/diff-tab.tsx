// A changed file's diff on one side, in a tab of its own: the staged
// change (the head against the index) or the working tree's (the index
// against the working tree; a file in conflict: the head against the
// working tree, markers and all). A preview's header (the file's name and
// directory, where a renamed or copied file came from, the side by side /
// inline switch, previous and next change, Open file) over the two sides
// compared (`diff-view.tsx`, loaded on demand), side by side when the tab
// is at least 720px wide and inline when narrower, following the tab's
// width until the user chooses with the switch (kept with the tab), and
// always inline on a phone. A file with nothing to compare says why in one
// sentence: binary, too large, a submodule or a link (the two references
// as text), no differences left, the change gone (with Close tab), the
// read failing. It is read again as the Changes tab is, the editors kept
// when what they compare is the same, and so is its scroll.

import { ChevronDownIcon, ChevronUpIcon, FileIcon, XIcon } from "lucide-react"
import { lazy, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react"
import type { TFunction } from "i18next"
import { useTranslation } from "react-i18next"

import { serverMessage } from "@/api/errors"
import { fileDirectory, fileName } from "@/api/session-files"
import type { SessionGitContent, SessionGitDiff } from "@/api/types"
import { DevOnly } from "@/components/dev-only"
import { useSessionFilesInfo } from "@/components/files/files-info"
import { UnavailableLine } from "@/components/files/unavailable-line"
import { useMenuRefresh, useRereads } from "@/components/files/use-session-files"
import { LibraryIcon } from "@/components/library/library-chip"
import { PreviewBody, PreviewFind } from "@/components/library/preview-find"
import { usePreviewWrap } from "@/components/library/preview-wrap"
import { HeaderTip, LoadFailed, Loading, Message, PreviewHeader, previewActionClass } from "@/components/library/preview-parts"
import { SegmentedSwitch } from "@/components/segmented-switch"
import { Button } from "@/components/ui/button"
import { useIsMobile } from "@/hooks/use-mobile"
import { formatSize } from "@/lib/library"
import type { DiffLayout, DiffSide } from "@/lib/tab-panel"
import { cn } from "@/lib/utils"

import { tabPathOf } from "./changes-paths"
import { UnsafeRepositoryMessage } from "./unsafe-repository"
import { gitErrorText, gitLineBy, gitLineText, isChangeGone, joinSentences, type GitLine } from "./changes-text"
import type { DiffHandle, DiffSteps } from "./diff-view"
import { lineEndingChange } from "./line-endings"
import { useGitDiff, useGitSummary } from "./use-session-git"

const DiffView = lazy(() => import("./diff-view"))

/** The narrowest a tab shows the two sides side by side, in CSS pixels; narrower, inline. */
export const SPLIT_MIN_WIDTH = 720

type DiffTab = { id: string; kind: "diff"; path: string; side: DiffSide; layout?: DiffLayout }

export interface DiffTabProps {
  tab: DiffTab
  setDiffLayout: (layout: DiffLayout) => void
  openFile: (path: string) => void
  close: () => void
  refreshes: number
}

export function DiffTabContent(props: DiffTabProps) {
  const info = useSessionFilesInfo()
  if (!info) return null
  return <SessionDiff key={`${info.sessionId}/${props.tab.side}/${props.tab.path}`} sessionId={info.sessionId} {...props} />
}

/** How far each diff's tab was scrolled, by tab, with what it compared: shown again with the same, it is there again. */
const keptScrolls = new Map<string, { content: string; top: number }>()
/** How many tabs' scrolls are kept (the page's memory only). */
const MAX_KEPT_SCROLLS = 50

/** What a diff shows: the two sides compared, or why not. */
type Shown =
  | { kind: "diff"; old: string; new: string }
  | { kind: "same" }
  | { kind: "binary" }
  | { kind: "tooLarge" }
  | { kind: "references" }
  | { kind: "other" }

function shownOf(diff: SessionGitDiff): Shown {
  const { old, new: next } = diff
  if (old.state === "reference" || next.state === "reference") return { kind: "references" }
  if (old.state === "binary" || next.state === "binary") return { kind: "binary" }
  if (old.state === "tooLarge" || next.state === "tooLarge") return { kind: "tooLarge" }
  const textual = (side: SessionGitContent) => side.state === "text" || side.state === "absent"
  if (!textual(old) || !textual(next)) return { kind: "other" }
  if (old.state === next.state && old.text === next.text) return { kind: "same" }
  return { kind: "diff", old: old.text, new: next.text }
}

/** The note over a diff that says what kind of change it is, where the two sides don't say it alone. */
function kindNoteOf(diff: SessionGitDiff, t: TFunction): string | null {
  const { change } = diff
  if (change.kind === "conflict") return t("changes.diff.note.conflict")
  if (change.kind === "untracked") return t("changes.diff.note.untracked")
  if (change.kind === "renamed" && change.originalPath) return t("changes.diff.note.renamed", { path: change.originalPath })
  if (change.kind === "copied" && change.originalPath) return t("changes.diff.note.copied", { path: change.originalPath })
  if (diff.old.state === "absent") return t("changes.diff.note.added")
  if (diff.new.state === "absent") return t("changes.diff.note.deleted")
  return null
}

/** The line endings' change, in words (CodeMirror reads every line ending alike, so the editors can't show it). */
function lineEndingNoteOf(change: ReturnType<typeof lineEndingChange>, t: TFunction): string | null {
  if (!change) return null
  const word = (style: "CRLF" | "LF" | "mixed") => (style === "mixed" ? t("changes.diff.eol.mixed") : style)
  // Both mixed, some lines moving from one style to the other: no styles to name.
  if (change.only && change.from === change.to) return t("changes.diff.eol.onlyUnnamed")
  return t(change.only ? "changes.diff.eol.only" : "changes.diff.eol.also", { from: word(change.from), to: word(change.to) })
}

function SessionDiff({ sessionId, tab, setDiffLayout, openFile, close, refreshes }: DiffTabProps & { sessionId: string }) {
  const { t } = useTranslation()
  const info = useSessionFilesInfo()
  const { path, side } = tab
  const name = fileName(path)
  const folder = fileDirectory(path)
  const read = useGitDiff(sessionId, path, side)
  // Where the repository is, for the path a file's tab takes.
  const summary = useGitSummary(sessionId, true).value
  const failedBy = gitLineBy(read)
  const line: GitLine | null = info?.blocker ?? failedBy
  useRereads(read.refetch, failedBy)
  useMenuRefresh(refreshes, read.refetch)

  const gone = isChangeGone(read.error)
  // What was read stays while it is read again, and when that fails with the
  // repository out of reach or for a passing reason; another failure takes its place.
  const diff = read.value && (read.error === undefined || failedBy !== null) && !gone ? read.value : undefined
  const shown = diff ? shownOf(diff) : null
  const drawn = shown?.kind === "diff" ? shown : null

  // Side by side from 720px on, inline narrower, following the tab's width, until the user
  // chooses; always inline on a phone. Measured before the first paint, so it never flips.
  const mobile = useIsMobile()
  const box = useRef<HTMLDivElement>(null)
  const [width, setWidth] = useState<number | null>(null)
  useLayoutEffect(() => {
    const element = box.current
    if (!element) return
    setWidth(element.getBoundingClientRect().width)
    if (typeof ResizeObserver === "undefined") return
    const observer = new ResizeObserver(([entry]) => {
      if (entry) setWidth(entry.contentRect.width)
    })
    observer.observe(element)
    return () => observer.disconnect()
  }, [])
  const layout: DiffLayout = mobile ? "inline" : (tab.layout ?? ((width ?? 0) >= SPLIT_MIN_WIDTH ? "split" : "inline"))

  // The view's way between the hunks, and its scroll, kept while the tab is away.
  const handle = useRef<DiffHandle | null>(null)
  const oldText = drawn?.old
  const newText = drawn?.new
  const content = useMemo(
    () => (oldText === undefined || newText === undefined ? null : `${layout}\n${oldText.length}:${newText.length}\n${hashOf(oldText)}:${hashOf(newText)}`),
    [layout, oldText, newText],
  )
  const contentRef = useRef(content)
  useEffect(() => {
    contentRef.current = content
  })
  const onReady = useCallback(
    (next: DiffHandle | null) => {
      handle.current = next
      if (!next) return
      const kept = keptScrolls.get(tab.id)
      const body = box.current?.querySelector<HTMLElement>("[data-panel-body]")
      if (kept && body && kept.content === contentRef.current) requestAnimationFrame(() => (body.scrollTop = kept.top))
    },
    [tab.id],
  )
  useEffect(() => {
    const body = box.current?.querySelector<HTMLElement>("[data-panel-body]")
    if (!body) return
    const keepScroll = () => {
      if (contentRef.current === null) return
      keptScrolls.delete(tab.id)
      keptScrolls.set(tab.id, { content: contentRef.current, top: body.scrollTop })
      if (keptScrolls.size > MAX_KEPT_SCROLLS) keptScrolls.delete(keptScrolls.keys().next().value!)
    }
    body.addEventListener("scroll", keepScroll, { passive: true })
    return () => body.removeEventListener("scroll", keepScroll)
  }, [tab.id])

  // Line endings that changed: said in the note; with nothing else changed, nothing to step through;
  // with more changed, the server's hunks hold every line, so the steps are the editors' own changes.
  const endings = oldText !== undefined && newText !== undefined && diff?.old.state === "text" && diff.new.state === "text" ? lineEndingChange(oldText, newText) : null
  const steps: DiffSteps = endings?.only ? "none" : endings ? "chunks" : "hunks"
  const { wrap } = usePreviewWrap()
  const labels = { old: t("changes.diff.oldSide", { name }), new: t("changes.diff.newSide", { name }) }
  const phrases = { unchangedLines: t("changes.diff.unchangedLines"), moreLines: t("changes.diff.moreLines") }
  const note = diff && shown?.kind === "diff" ? joinSentences([kindNoteOf(diff, t), lineEndingNoteOf(endings, t)]) || null : null
  let body: ReactNode
  if (gone) {
    body = (
      <Message text={t("changes.diff.gone")}>
        <Button variant="outline" size="sm" onClick={close} data-diff-close>
          <XIcon />
          {t("changes.diff.close")}
        </Button>
      </Message>
    )
  } else if (line === "unsafe") {
    // Git refuses the repository: why, and the command that trusts it, in place of what was read before.
    body = <UnsafeRepositoryMessage path={info?.cwd ?? ""} />
  } else if (diff && shown) {
    body =
      shown.kind === "diff" ? (
        <Suspense fallback={<Loading />}>
          <DiffView
            oldText={shown.old}
            newText={shown.new}
            hunks={diff.hunks}
            steps={steps}
            layout={layout}
            wrap={wrap}
            name={name}
            labels={labels}
            phrases={phrases}
            onReady={onReady}
          />
        </Suspense>
      ) : shown.kind === "references" ? (
        <References diff={diff} />
      ) : (
        <Message
          text={t(
            shown.kind === "same"
              ? "changes.diff.same"
              : shown.kind === "binary"
                ? "changes.diff.binary"
                : shown.kind === "tooLarge"
                  ? "changes.diff.tooLarge"
                  : "changes.diff.noPreview",
          )}
        />
      )
  } else if (read.error !== undefined && line !== null) {
    body = <Message text={t("changes.diff.unreadable")} />
  } else if (read.error !== undefined) {
    body = (
      <LoadFailed onRetry={read.refetch} text={t("changes.diff.loadFailed")}>
        <p>
          {gitErrorText(read.error)}
          <DevOnly> ({serverMessage(read.error)})</DevOnly>
        </p>
      </LoadFailed>
    )
  } else {
    body = <Loading />
  }

  const from = diff?.change.originalPath
  const fileTabPath = summary?.repository ? tabPathOf(summary, path) : null
  const canOpen = fileTabPath !== null && !gone && diff?.new.state !== "absent" && !diff?.change.submodule
  // How many changes previous and next step through (the editors' own, when the line endings changed too: at least one).
  const hunks = !drawn || steps === "none" ? 0 : steps === "chunks" ? 1 : (diff?.hunks.length ?? 0)
  // Find's room is kept, unseen, while the diff is first read, so the header doesn't give way when it comes.
  const findControl = drawn ? "shown" : read.value === undefined && read.error === undefined ? "reserved" : null
  return (
    <PreviewFind owner={`${side}/${path}`} control={findControl}>
      <div ref={box} className="flex h-full min-h-0 flex-col" data-diff-tab data-diff-layout={layout}>
        <PreviewHeader
          icon={<LibraryIcon name={name} kind="file" className="size-4 shrink-0" />}
          name={name}
          folder={folder === "" ? undefined : folder}
          extra={from ? <span className="min-w-0 truncate">{t("changes.diff.from", { path: from })}</span> : undefined}
          state={line ? <UnavailableLine cause={line} text={gitLineText(line)} /> : undefined}
          wrap={findControl}
          // Wrap lines inline only (side by side, matching lines stay on one row); first, so nothing moves as it goes.
          wrapAt={layout === "inline" ? "beforeFind" : "none"}
          actions={
            <>
              {/* There from the start, so nothing in the header moves as the diff comes; not on a phone, always inline. */}
              {!mobile && (
                <SegmentedSwitch
                  className="mr-1"
                  label={t("changes.diff.layout")}
                  value={layout}
                  options={[
                    { value: "split", label: t("changes.diff.split") },
                    { value: "inline", label: t("changes.diff.inline") },
                  ]}
                  onChange={setDiffLayout}
                  data-diff-layout-switch
                />
              )}
              <HeaderTip label={t("changes.diff.previous")} disabled={hunks === 0}>
                <Button
                  variant="ghost"
                  size="icon-sm"
                  className={previewActionClass}
                  aria-label={t("changes.diff.previous")}
                  disabled={hunks === 0}
                  onClick={() => handle.current?.goTo("previous")}
                  data-diff-previous
                >
                  <ChevronUpIcon />
                </Button>
              </HeaderTip>
              <HeaderTip label={t("changes.diff.next")} disabled={hunks === 0}>
                <Button
                  variant="ghost"
                  size="icon-sm"
                  className={previewActionClass}
                  aria-label={t("changes.diff.next")}
                  disabled={hunks === 0}
                  onClick={() => handle.current?.goTo("next")}
                  data-diff-next
                >
                  <ChevronDownIcon />
                </Button>
              </HeaderTip>
              <HeaderTip label={t("changes.diff.openFile")} disabled={!canOpen}>
                <Button
                  variant="ghost"
                  size="icon-sm"
                  className={previewActionClass}
                  aria-label={t("changes.diff.openFile")}
                  disabled={!canOpen}
                  onClick={() => fileTabPath !== null && openFile(fileTabPath)}
                  data-diff-open-file
                >
                  <FileIcon />
                </Button>
              </HeaderTip>
            </>
          }
        />
        {note && (
          <p className="shrink-0 border-b px-3 py-1.5 text-xs text-muted-foreground" data-diff-note>
            {note}
          </p>
        )}
        <PreviewBody>{body}</PreviewBody>
      </div>
    </PreviewFind>
  )
}

/** A submodule's or a link's two references (or what the other side is), as text. */
function References({ diff }: { diff: SessionGitDiff }) {
  const { t } = useTranslation()
  const { change } = diff
  const text = change.submodule ? t("changes.diff.submodule") : diff.old.state === diff.new.state ? t("changes.diff.link") : t("changes.diff.typeChanged")
  const value = (side: SessionGitContent) =>
    side.state === "reference"
      ? side.text
      : side.state === "absent"
        ? t("changes.diff.absent")
        : t("changes.diff.aFile", { size: formatSize(side.sizeBytes) })
  const rows: [string, string, boolean][] = [
    [t("changes.diff.before"), value(diff.old), diff.old.state === "reference"],
    [t("changes.diff.after"), value(diff.new), diff.new.state === "reference"],
  ]
  return (
    <div className="flex flex-col gap-4 p-4" data-diff-references>
      <p className="text-sm text-muted-foreground">{text}</p>
      <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1.5 text-sm">
        {rows.map(([label, shownValue, code]) => (
          <div key={label} className="contents">
            <dt className="text-muted-foreground">{label}</dt>
            <dd className={cn("min-w-0 break-all select-text", code && "font-mono text-(length:--code-font-size)")}>{shownValue}</dd>
          </div>
        ))}
      </dl>
    </div>
  )
}

/** A quick fingerprint of a text (not for security): the same text, the same number. */
function hashOf(text: string): number {
  let hash = 0
  for (let i = 0; i < text.length; i++) hash = (Math.imul(hash, 31) + text.charCodeAt(i)) | 0
  return hash
}
