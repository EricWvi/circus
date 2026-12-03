// The rules a Library file's Markdown preview renders with: raw HTML shows
// as text (no rehype-raw), only http, https and mailto links are links,
// and images are never loaded: each shows as its alt text and URL.

import { sanitize, sanitizeSchema } from "./ledger-markdown"

/** The tag images become: text naming the image, never the image itself. */
export const PREVIEW_IMAGE_TAG = "preview-image"

interface HastElement {
  type: "element"
  tagName: string
  properties: Record<string, unknown>
  children: HastNode[]
}
type HastNode = { type: "text"; value: string } | HastElement | { type: "root" | "comment" | "doctype" | "raw"; children?: HastNode[] }

/** A rehype plugin, run after sanitizing: turns every image into a `preview-image` element. */
export function rehypeImagesAsText() {
  const walk = (node: HastNode) => {
    if (!("children" in node) || !node.children) return
    node.children = node.children.map((child) => {
      if (child.type === "element" && child.tagName === "img") {
        const alt = typeof child.properties.alt === "string" ? child.properties.alt : ""
        const src = typeof child.properties.src === "string" ? child.properties.src : ""
        return { type: "element", tagName: PREVIEW_IMAGE_TAG, properties: { dataSrc: src, dataAlt: alt }, children: [] }
      }
      walk(child)
      return child
    })
  }
  return (tree: HastNode) => walk(tree)
}

/** The rehype plugins of a preview, in order: the sanitizer (no raw HTML before it), then images as text. */
export const previewRehypePlugins: Array<[unknown, unknown] | [unknown]> = [[sanitize, sanitizeSchema], [rehypeImagesAsText]]
