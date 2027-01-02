// A memory file's content. Agents write it, so it is untrusted: its
// Markdown renders as the Library's previews do (raw HTML as text, images
// not loaded, only http, https and mailto links), except that a relative
// link naming another memory file opens that file here; its front matter
// shows as plain text, and the index (MEMORY.md) marks where sessions stop
// loading it.

import { EyeOffIcon } from "lucide-react"
import { createContext, useContext, useMemo } from "react"
import { useTranslation } from "react-i18next"

import { linkClass, SafeLink } from "@/components/ledger/ledger-markdown"
import { PreviewMarkdown, type PreviewLinkProps } from "@/components/library/preview-markdown"
import { PlaceLink } from "@/components/project-pages/place-link"
import { MEMORY_INDEX, splitFrontMatter, splitIndex, validMemoryName } from "@/lib/memory"
import { memoryFilePath } from "@/lib/tree"

/** Where links to other memory files go: the project, and the commit being viewed (null for the head). */
const MemoryLinkContext = createContext<{ projectId: string; at: string | null } | null>(null)

/**
 * A link in a memory file: one whose target is a memory file's name (as
 * the index writes `[Title](feedback_x.md)`) opens that file in the page,
 * as of the same commit; any other is a `SafeLink`.
 */
function MemoryLink({ href, children, ...props }: PreviewLinkProps) {
  const target = useContext(MemoryLinkContext)
  if (target && typeof href === "string" && validMemoryName(href)) {
    return (
      <PlaceLink to={memoryFilePath(target.projectId, href, { at: target.at ?? undefined })} className={linkClass} data-memory-link={href}>
        {children}
      </PlaceLink>
    )
  }
  return (
    <SafeLink href={href} {...props}>
      {children}
    </SafeLink>
  )
}

/** A file's front matter as text (none when it is empty), then its body as Markdown. */
function MemoryMarkdown({ content }: { content: string }) {
  const { t } = useTranslation()
  const { frontMatter, body } = splitFrontMatter(content)
  return (
    <>
      {frontMatter !== null && frontMatter.trim() !== "" && (
        <figure className="flex min-w-0 flex-col gap-1" data-front-matter>
          <figcaption className="text-xs text-muted-foreground">{t("memory.frontMatter")}</figcaption>
          <pre className="overflow-x-auto rounded-md border bg-muted/50 px-3 py-2 font-mono text-xs whitespace-pre">{frontMatter}</pre>
        </figure>
      )}
      {body.trim() !== "" && <PreviewMarkdown link={MemoryLink}>{body}</PreviewMarkdown>}
    </>
  )
}

/**
 * A memory file's content, as of the commit `at` (null for the head); for
 * the index, the part sessions don't load is marked, after whichever of its
 * limits comes first.
 */
export function MemoryContent({
  projectId,
  path,
  at,
  content,
}: {
  projectId: string
  path: string
  at: string | null
  content: string
}) {
  const { t } = useTranslation()
  const target = useMemo(() => ({ projectId, at }), [projectId, at])
  if (path !== MEMORY_INDEX) {
    return (
      <MemoryLinkContext.Provider value={target}>
        <div className="flex min-w-0 flex-col gap-4 select-text" data-memory-content>
          <MemoryMarkdown content={content} />
        </div>
      </MemoryLinkContext.Provider>
    )
  }
  const { loaded, rest, limit, partialLine } = splitIndex(content)
  const limitKey = partialLine ? "memory.indexPartialLine" : limit === "lines" ? "memory.indexLineLimit" : "memory.indexCharLimit"
  return (
    <MemoryLinkContext.Provider value={target}>
      <div className="flex min-w-0 flex-col gap-4 select-text" data-memory-content>
        <MemoryMarkdown content={loaded} />
        {rest !== null && limit !== null && (
          <>
            <div
              role="note"
              data-memory-limit={limit}
              data-memory-partial-line={partialLine || undefined}
              className="flex items-start gap-2 rounded-lg border border-amber-500/40 bg-amber-500/10 px-3 py-2.5 text-sm"
            >
              <EyeOffIcon className="line-icon-4 text-amber-600 dark:text-amber-400" aria-hidden />
              <span className="min-w-0">{t(limitKey)}</span>
            </div>
            <section
              aria-label={t("memory.notLoaded")}
              data-memory-unloaded
              className="min-w-0 border-l-2 border-dashed border-muted-foreground/30 pl-4 opacity-70"
            >
              <PreviewMarkdown link={MemoryLink}>{rest}</PreviewMarkdown>
            </section>
          </>
        )}
      </div>
    </MemoryLinkContext.Provider>
  )
}
