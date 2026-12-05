// What a tool result's content shows on its call's card.

import type { ToolImage } from "@/lib/types"

type Json = Record<string, unknown>

const isObject = (v: unknown): v is Json => typeof v === "object" && v !== null && !Array.isArray(v)
const str = (v: unknown): string => (typeof v === "string" ? v : "")

/** Claude Code's note, after a `cd`, that the shell's working directory changed. */
const ENVIRONMENT_UPDATE = "# Environment update\n"

/**
 * The note Claude Code adds after an MCP image: where it saved the original,
 * on the machine running Claude Code (the worker), which means nothing to
 * the user.
 */
const IMAGE_SOURCE = /^\[Image: source: /

/**
 * The worker's block in place of an image too large for a session event:
 * `{"type":"circus_image_omitted","media_type":…,"bytes":…}`.
 */
const IMAGE_OMITTED = "circus_image_omitted"

/** Images a card shows; others (SVG above all) are not drawn. */
const shownImageTypes = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"])

export interface ToolResultContent {
  /** The text blocks, joined: what the tool wrote (a command's output, a file's numbered lines). */
  text: string
  images: ToolImage[]
  /** The body of an `# Environment update` block, without its heading; empty when there is none. */
  environmentUpdate: string
}

/**
 * A tool result's content: a string (native tools, and every error), or
 * content blocks (MCP tools such as the device's, and native Read of an
 * image). A text block that is Claude Code's environment update or an
 * image's source note is not the tool's output. An image the worker left
 * out of the event (too large) is still one of the result's images.
 */
export function toolResultContent(content: unknown): ToolResultContent {
  if (typeof content === "string") return { text: content, images: [], environmentUpdate: "" }
  const texts: string[] = []
  const images: ToolImage[] = []
  const updates: string[] = []
  if (Array.isArray(content)) {
    for (const block of content) {
      if (!isObject(block)) continue
      if (block.type === "text") {
        const text = str(block.text)
        if (text.startsWith(ENVIRONMENT_UPDATE)) updates.push(text.slice(ENVIRONMENT_UPDATE.length).trim())
        else if (!IMAGE_SOURCE.test(text) && text !== "") texts.push(text)
      } else if (block.type === "image" && isObject(block.source) && block.source.type === "base64") {
        const mediaType = str(block.source.media_type)
        const data = str(block.source.data)
        if (shownImageTypes.has(mediaType) && data !== "") images.push({ mediaType, data })
      } else if (block.type === IMAGE_OMITTED) {
        const bytes = typeof block.bytes === "number" && Number.isFinite(block.bytes) && block.bytes >= 0 ? block.bytes : 0
        images.push({ mediaType: str(block.media_type), omittedBytes: bytes })
      }
    }
  }
  return { text: texts.join("\n"), images, environmentUpdate: updates.filter(Boolean).join("\n") }
}

/** The working directory change an environment update names, or null when it names none. */
export function workingDirectoryChange(update: string): { path: string; previous: string } | null {
  const m = /^\s*-?\s*Primary working directory:\s*(.+?)\s+\(was (.+)\)\s*$/m.exec(update)
  return m ? { path: m[1]!, previous: m[2]! } : null
}
