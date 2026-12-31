import type { ComponentProps } from "react"
import { defaultComponents, type ExtraProps } from "streamdown"

import { NoCodePaths } from "@/components/files/code-paths"
import { parseAttachmentRef } from "@/lib/attachment-refs"
import { baseName, isCircusUrl, parseLibraryRef } from "@/lib/library-refs"

import { AttachmentRefChip } from "./attachment-chip"
import { LibraryRefChip } from "./library-chip"

interface HastLike {
  type: string
  value?: string
  children?: HastLike[]
}

/** The plain text of a rendered element. */
const textOf = (node: HastLike | undefined): string =>
  !node ? "" : node.type === "text" ? (node.value ?? "") : (node.children ?? []).map(textOf).join("")

const DefaultLink = defaultComponents.a as (props: ComponentProps<"a"> & ExtraProps) => React.ReactNode

/**
 * A link in a message: an attachment's or a Library reference shows as its
 * chip (named by the link's text), another circus link as its text, any
 * other link as Streamdown shows it. A path written as code in a link's
 * text is the link's, not a link to the file (`NoCodePaths`).
 */
export function MessageLink(props: ComponentProps<"a"> & ExtraProps) {
  const { href, children, node } = props
  const attachment = parseAttachmentRef(href)
  if (attachment) {
    const name = textOf(node as HastLike | undefined).trim() || baseName(attachment.path ?? attachment.attachmentId)
    return <AttachmentRefChip target={attachment} name={name} />
  }
  const target = parseLibraryRef(href)
  if (target) {
    const name = textOf(node as HastLike | undefined).trim() || baseName(target.path ?? target.itemId)
    return <LibraryRefChip libraryRef={{ ...target, name }} />
  }
  if (isCircusUrl(href))
    return (
      <span data-circus-link>
        <NoCodePaths>{children}</NoCodePaths>
      </span>
    )
  return (
    <NoCodePaths>
      <DefaultLink {...props} />
    </NoCodePaths>
  )
}
