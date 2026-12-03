// A Library file's Markdown, rendered with the messages' renderer
// (Streamdown, its code, math and CJK plugins) but as untrusted content:
// raw HTML shows as text, images aren't loaded (their alt text and URL
// show), links open in a new tab without access to this page. Diagrams
// stay code: their SVG would go into the page.

import { cjk } from "@streamdown/cjk"
import { code } from "@streamdown/code"
import { math } from "@streamdown/math"
import { ImageIcon } from "lucide-react"
import { memo, type ComponentProps } from "react"
import { useTranslation } from "react-i18next"
import { Streamdown, type Components } from "streamdown"

import { SafeLink } from "@/components/ledger/ledger-markdown"
import { useStreamdownTranslations } from "@/i18n/streamdown"
import { PREVIEW_IMAGE_TAG, previewRehypePlugins } from "@/lib/preview-markdown"

const attr = (props: Record<string, unknown>, name: string) => {
  const value = props[name]
  return typeof value === "string" ? value : ""
}

/** An image as text: its alt text and its URL, never loaded. */
function ImageAsText(props: Record<string, unknown>) {
  const { t } = useTranslation()
  const src = attr(props, "data-src")
  const alt = attr(props, "data-alt") || t("ledger.image")
  return (
    <span className="inline-flex max-w-full items-baseline gap-1 text-muted-foreground" data-preview-image>
      <ImageIcon className="size-3.5 shrink-0 self-center" aria-hidden />
      <span>{alt}</span>
      {src && <span className="min-w-0 font-mono text-xs break-all">({src})</span>}
    </span>
  )
}

// The custom tag gets whatever properties the plugin set, hence the cast.
const components = { a: SafeLink, [PREVIEW_IMAGE_TAG]: ImageAsText } as unknown as Components
const plugins = { cjk, code, math }
type PluggableList = NonNullable<ComponentProps<typeof Streamdown>["rehypePlugins"]>

export const PreviewMarkdown = memo(function PreviewMarkdown({ children }: { children: string }) {
  const translations = useStreamdownTranslations()
  return (
    <Streamdown
      mode="static"
      parseIncompleteMarkdown={false}
      className="size-full text-sm [overflow-wrap:anywhere] [&>*:first-child]:mt-0 [&>*:last-child]:mb-0"
      plugins={plugins}
      rehypePlugins={previewRehypePlugins as PluggableList}
      components={components}
      translations={translations}
    >
      {children}
    </Streamdown>
  )
})
