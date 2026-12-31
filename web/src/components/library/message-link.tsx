import type { ComponentProps } from "react"
import { defaultComponents, type ExtraProps } from "streamdown"

import { NoCodePaths } from "@/components/files/code-paths"
import { parseAttachmentRef } from "@/lib/attachment-refs"
import { baseName, isCircusUrl, parseLibraryRef } from "@/lib/library-refs"
import { inPageTarget, scrollToInPage } from "@/lib/in-page-link"
import { cn } from "@/lib/utils"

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

/**
 * A link to a place in the same text: pressing it brings that place into
 * view. It is not another site's, so nothing asks before it is followed,
 * and the page's address stays as it is.
 */
function InPageLink({ href, children, node: _node, className, ...rest }: ComponentProps<"a"> & ExtraProps) {
  return (
    <a
      {...rest}
      href={href}
      className={cn("wrap-anywhere font-medium text-primary underline", className)}
      data-in-page-link
      onClick={(event) => {
        event.preventDefault()
        const target = inPageTarget(event.currentTarget, href ?? "")
        if (target) scrollToInPage(target)
      }}
    >
      {children}
    </a>
  )
}

const DefaultLink = defaultComponents.a as (props: ComponentProps<"a"> & ExtraProps) => React.ReactNode

/**
 * A link in a message: an attachment's or a Library reference shows as its
 * chip (named by the link's text), another circus link as its text, any
 * other link as Streamdown shows it. A path written as code in a link's
 * text is the link's, not a link to the file (`NoCodePaths`).
 */
export function MessageLink(props: ComponentProps<"a"> & ExtraProps) {
  const { href, children, node } = props
  if (href?.startsWith("#")) return <InPageLink {...props} />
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
