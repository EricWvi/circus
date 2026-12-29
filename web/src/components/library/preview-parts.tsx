// What every preview of the tab panel shares: Library files and folders,
// attachments and files of a session's working directory. Its header is
// one row of one height in every state (loading, failed, gone, cleared, a
// folder, a file):
//
//   [Back] icon  name · size · folder (· version) (i)   [state] [Rendered|Source] [actions]
//
// The folder gives way first when the row is short, then the name; the
// notes about what is shown ("only the first part", "too long to render")
// are an info tip at the end of the name's line. What comes after the
// file has loaded (the tip, the switch) appears where it moves nothing that
// was there: the tip at the end of the line, the switch left of the
// actions, which stand at the row's end. Then the bodies: text (Markdown
// rendered or as its source, code colored by the name's language), images
// (only ever through <img> from a blob: URL), a file without a preview,
// loading, failures.

import { ArrowLeftIcon, DownloadIcon, InfoIcon, TriangleAlertIcon } from "lucide-react"
import { useCallback, useState, type ReactNode } from "react"
import { Trans, useTranslation } from "react-i18next"

import { CodeBlockBody, CodeBlockContainer } from "@/components/ai-elements/code-block"
import { fileLanguage } from "@/components/code/languages"
import { useCodeLines } from "@/components/code/use-code-lines"
import { InfoTip } from "@/components/info-tip"
import { Button } from "@/components/ui/button"
import { Skeleton } from "@/components/ui/skeleton"
import { cn } from "@/lib/utils"

import { PreviewMarkdown } from "./preview-markdown"
import type { TextView } from "./preview-read"

export const previewActionClass = "text-muted-foreground hover:text-foreground"

/** The header's height, in every state: the content under it never moves. */
export const PREVIEW_HEADER_HEIGHT = "h-11"

/**
 * The one row at a preview's top. `size`, `folder` and `extra` (an
 * attachment's version menu) follow the name, muted; `tip` ends that line;
 * `state` (why the file can't be read again now), `view` (the Markdown
 * switch) and `actions` stand at the row's end.
 */
export function PreviewHeader({
  onBack,
  icon,
  name,
  size,
  folder,
  extra,
  tip,
  state,
  view,
  actions,
}: {
  onBack?: () => void
  icon: ReactNode
  name: string
  size?: string
  folder?: string
  extra?: ReactNode
  tip?: ReactNode
  state?: ReactNode
  /** The Markdown switch; `reserved`: its room is kept, unseen, while the file loads (a Markdown name). */
  view?: { source: boolean; onChange: (source: boolean) => void } | "reserved" | null
  actions?: ReactNode
}) {
  const { t } = useTranslation()
  const muted = "text-xs text-muted-foreground"
  return (
    <header className={cn("flex shrink-0 items-center gap-2 border-b px-3", PREVIEW_HEADER_HEIGHT)} data-preview-header>
      {onBack && (
        <Button
          variant="ghost"
          size="icon-sm"
          className={cn("-ml-1", previewActionClass)}
          aria-label={t("library.panel.back")}
          title={t("library.panel.back")}
          onClick={onBack}
        >
          <ArrowLeftIcon />
        </Button>
      )}
      <span className="flex shrink-0 text-muted-foreground [&_svg]:size-4">{icon}</span>
      {/*
        The name's line, in the order its parts come: the name and folder
        are known first, a version with its item, the size last (it comes
        with the folder's listing, or the file), then the tip with the
        file. What comes later stands after what is there, so it pushes
        nothing. Short of room, the folder gives way first, then the
        version's text (its chevron stays), the size, and last the name,
        which keeps 4rem when it is longer. Each part's dot goes with it.
        Clipped: nothing is ever drawn under the switch or the buttons.
      */}
      <div className="flex min-w-0 flex-1 items-center gap-1.5 overflow-hidden" data-preview-title data-panel-meta>
        <h2 className={cn("truncate text-sm font-medium", longName(name) ? "min-w-16" : "shrink-0")} title={name}>
          {name}
        </h2>
        {folder !== undefined && (
          <span className={cn("min-w-0 shrink-[1000] truncate", muted)} title={folder}>
            <span aria-hidden>· </span>
            <span data-panel-folder>{folder}</span>
          </span>
        )}
        {extra && (
          <span className={cn("flex min-w-6 shrink-[100] items-center", muted)} data-panel-extra>
            <span aria-hidden className="shrink-0">
              ·
            </span>
            {extra}
          </span>
        )}
        {size !== undefined && (
          <span className={cn("min-w-0 shrink-[10] truncate tabular-nums", muted)}>
            <span aria-hidden>· </span>
            <span data-panel-size>{size}</span>
          </span>
        )}
        {tip}
      </div>
      {state}
      {view === "reserved" ? (
        // Its room from the start, so the name's line doesn't give way when it comes.
        <ViewSwitch source={false} onChange={() => {}} reserved />
      ) : (
        view && <ViewSwitch source={view.source} onChange={view.onChange} />
      )}
      {actions && <div className="flex shrink-0 items-center gap-0.5">{actions}</div>}
    </header>
  )
}

/** Whether a name is long enough to be cut: a shorter one never shrinks, a longer one keeps 4rem. */
const longName = (name: string) => [...name].length > 8

/** "Rendered | Source" for Markdown that renders. */
function ViewSwitch({ source, onChange, reserved = false }: { source: boolean; onChange: (source: boolean) => void; reserved?: boolean }) {
  const { t } = useTranslation()
  return (
    // Reserved: its room only, unseen and out of reach.
    <div
      className={cn("flex shrink-0 rounded-md border p-0.5 text-xs text-muted-foreground", reserved && "invisible")}
      role={reserved ? undefined : "group"}
      aria-label={reserved ? undefined : t("library.panel.view")}
      aria-hidden={reserved || undefined}
      inert={reserved}
      data-preview-view={reserved ? undefined : true}
      data-preview-view-reserved={reserved || undefined}
    >
      {[false, true].map((showSource) => (
        <button
          key={String(showSource)}
          type="button"
          aria-pressed={source === showSource}
          className={cn(
            "rounded-sm px-2 py-0.5 outline-none focus-visible:ring-2 focus-visible:ring-ring/50",
            source === showSource ? "bg-muted text-foreground" : "hover:text-foreground",
          )}
          onClick={() => onChange(showSource)}
        >
          {t(showSource ? "library.panel.source" : "library.panel.rendered")}
        </button>
      ))}
    </div>
  )
}

/**
 * The tip after the name about what is shown: only the first part of the
 * file (with a link to download the whole when there is one), and Markdown
 * too long to render. Null when there is nothing to say.
 */
export function PreviewNotes({
  truncated,
  tooLong,
  download,
}: {
  truncated: boolean
  tooLong: boolean
  download?: { url: string; name: string }
}) {
  const { t } = useTranslation()
  if (!truncated && !tooLong) return null
  const label = [
    truncated && t(download ? "library.panel.truncated" : "library.panel.truncatedPlain").replace(/<\/?\w+>/g, ""),
    tooLong && t("library.panel.markdownTooLong"),
  ]
    .filter(Boolean)
    .join(" ")
  return (
    <InfoTip
      side="bottom"
      align="start"
      contentClassName="flex max-w-xs flex-col gap-1.5"
      content={
        <>
          {truncated && (
            <p data-truncated>
              {download ? (
                <Trans
                  i18nKey="library.panel.truncated"
                  components={{
                    download: (
                      // oxlint-disable-next-line jsx-a11y/anchor-has-content -- Trans fills it
                      <a href={download.url} download={download.name} className="underline underline-offset-4" />
                    ),
                  }}
                />
              ) : (
                t("library.panel.truncatedPlain")
              )}
            </p>
          )}
          {tooLong && <p data-markdown-too-long>{t("library.panel.markdownTooLong")}</p>}
        </>
      }
    >
      <button
        type="button"
        aria-label={label}
        className="flex shrink-0 rounded-sm text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50 focus-visible:ring-inset"
        data-preview-tip
      >
        <InfoIcon className="size-3.5" aria-hidden />
      </button>
    </InfoTip>
  )
}

export function Message({ icon, text, children }: { icon?: ReactNode; text: string; children?: ReactNode }) {
  return (
    <div className="flex flex-col items-center gap-3 px-6 py-12 text-center text-sm text-muted-foreground" data-panel-message>
      {icon}
      <p className="text-pretty">{text}</p>
      {children}
    </div>
  )
}

export function Loading() {
  const { t } = useTranslation()
  return (
    <div aria-busy="true" aria-label={t("common.loading")} className="flex flex-col gap-2 p-4">
      <Skeleton className="h-3.5 w-2/3" />
      <Skeleton className="h-3.5 w-1/2" />
      <Skeleton className="h-3.5 w-3/5" />
    </div>
  )
}

/** A preview that couldn't be read: why (the generic words unless given), and "Try again". */
export function LoadFailed({ onRetry, text, children }: { onRetry: () => void; text?: string; children?: ReactNode }) {
  const { t } = useTranslation()
  return (
    <Message icon={<TriangleAlertIcon className="size-4 text-destructive" />} text={text ?? t("library.panel.loadFailed")}>
      {children}
      <Button variant="outline" size="sm" onClick={onRetry}>
        {t("common.tryAgain")}
      </Button>
    </Message>
  )
}

/** A file without a preview: what is known of it, and Download when it has one. */
export function NoPreview({
  text,
  rows,
  download,
}: {
  text: string
  rows: [string, string][]
  download?: { url: string; name: string }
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
      {download && (
        <Button variant="outline" size="sm" className="w-fit" asChild>
          <a href={download.url} download={download.name}>
            <DownloadIcon />
            {t("library.items.download")}
          </a>
        </Button>
      )}
    </div>
  )
}

/** Text: Markdown rendered (or its source, as the header's switch says), anything else colored by its name's language. */
export function TextPreview({ name, text, view, source }: { name: string; text: string; view: TextView; source: boolean }) {
  return (
    <div className="flex flex-col" data-text-preview>
      {view.markdown && !source ? (
        <div className="px-5 py-4 select-text" data-markdown-preview>
          <PreviewMarkdown>{text}</PreviewMarkdown>
        </div>
      ) : (
        <CodePreview text={text} name={name} />
      )}
    </div>
  )
}

/**
 * A file's text, colored by its name's language once that has loaded. Not
 * through the shared cache: a preview is seldom shown again as it is, and
 * would stay in memory. Past `HIGHLIGHT_MAX_CHARS`, plain only.
 */
function CodePreview({ text, name }: { text: string; name: string }) {
  const language = fileLanguage(name)
  const lines = useCodeLines(text, language, { cache: false })
  return (
    <CodeBlockContainer language={language} className="rounded-none border-0 select-text" data-code-preview>
      <CodeBlockBody lines={lines} showLineNumbers wrap className="min-h-full bg-transparent" />
    </CodeBlockContainer>
  )
}

/**
 * An image from its Blob, only ever through <img> and a blob: URL (an SVG
 * in <img> is a picture: no scripts, no events, no loads); the URL is
 * revoked when the image goes. Fits the panel, or shows at its own size.
 */
export function ImagePreview({ name, blob }: { name: string; blob: Blob }) {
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
        <img ref={showBlob} alt={name} draggable={false} className={cn(actual ? "max-w-none" : "max-h-full max-w-full object-contain")} />
      </div>
    </div>
  )
}
