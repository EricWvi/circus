import type { ReactNode } from "react"

import { MARK_DEV_ONLY, useDeveloperMode } from "@/hooks/use-developer-mode"
import { cn } from "@/lib/utils"

/**
 * What only developer mode shows: internal detail, such as the worker's
 * and the CLIs' own messages, addresses and paths, timings and cache use
 * (see web/docs/design/developer-mode.md). Nothing outside developer mode.
 *
 * Inline (the default), it is a piece of a sentence, a span; `block`, a
 * whole row or card, a div, which takes the row's `className`. In the mock
 * build it is marked with a quiet tint (`--dev-only`) that takes no room,
 * so nothing moves or changes size with the marking on or off: inline, a
 * background behind the text alone (anything reaching past it would cover
 * the text before it, which is painted first); a block's tint reaches 3px
 * around it with a shadow, which the conversation's text is painted over.
 */
export function DevOnly({ block = false, className, children }: { block?: boolean; className?: string; children: ReactNode }) {
  const on = useDeveloperMode()
  if (!on) return null
  const Tag = block ? "div" : "span"
  return (
    <Tag
      data-dev-only={block ? "block" : "inline"}
      className={cn(
        MARK_DEV_ONLY &&
          (block
            ? "rounded-[2px] bg-dev-only shadow-[0_0_0_3px_var(--color-dev-only)]"
            : "rounded-[2px] bg-dev-only"),
        className,
      )}
    >
      {children}
    </Tag>
  )
}
