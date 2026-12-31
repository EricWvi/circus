// A Library file's Markdown, rendered with the messages' renderer
// (Streamdown, its math and CJK plugins, our code blocks) but as untrusted content:
// raw HTML shows as text, images aren't loaded (their alt text and URL
// show), links open in a new tab without access to this page. Diagrams
// stay code: their SVG would go into the page.

import { cjk } from "@streamdown/cjk"
import { math } from "@/lib/markdown-math"
import { ImageIcon } from "lucide-react"
import { memo, useMemo, type ComponentProps, type ComponentType, type ReactNode } from "react"
import { useTranslation } from "react-i18next"
import { Streamdown, type Components } from "streamdown"

import { codeComponents } from "@/components/ai-elements/markdown-code"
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
const components = { ...codeComponents, a: SafeLink, [PREVIEW_IMAGE_TAG]: ImageAsText } as unknown as Components
const plugins = { cjk, math }
type PluggableList = NonNullable<ComponentProps<typeof Streamdown>["rehypePlugins"]>

/** What a link component gets: the sanitized href and the link's content. */
export type PreviewLinkProps = { href?: string; children?: ReactNode } & Record<string, unknown>

export const PreviewMarkdown = memo(function PreviewMarkdown({
  children,
  link,
}: {
  children: string
  /** Renders links in place of `SafeLink`; it must keep `SafeLink`'s rules for what it doesn't handle itself. */
  link?: ComponentType<PreviewLinkProps>
}) {
  const translations = useStreamdownTranslations()
  const shown = useMemo(() => (link ? ({ ...components, a: link } as unknown as Components) : components), [link])
  return (
    <Streamdown
      mode="static"
      parseIncompleteMarkdown={false}
      className="size-full text-sm [overflow-wrap:anywhere] [&>*:first-child]:mt-0 [&>*:last-child]:mb-0"
      plugins={plugins}
      rehypePlugins={previewRehypePlugins as PluggableList}
      components={shown}
      translations={translations}
    >
      {children}
    </Streamdown>
  )
})
