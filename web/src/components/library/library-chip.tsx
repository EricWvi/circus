// The chip a Library reference shows as: in a composer (an attachment,
// with its upload's progress and actions) and in messages (a link that
// opens the session page's right panel).

import {
  FileArchiveIcon,
  FileCodeIcon,
  FileIcon,
  FileImageIcon,
  FileTextIcon,
  FolderIcon,
} from "lucide-react"
import type { ReactNode } from "react"
import { useTranslation } from "react-i18next"

import { isApiError } from "@/api/errors"
import { useLibraryItem } from "@/api/library-hooks"
import { libraryIconKind } from "@/lib/library-icons"
import { sameTarget, type LibraryRef } from "@/lib/library-refs"
import { cn } from "@/lib/utils"

import { useLibraryPanel } from "./library-panel-context"

/** A Library item's icon: a folder, or a file by its extension's kind. */
export function LibraryIcon({ name, kind, className }: { name: string; kind: "file" | "folder"; className?: string }) {
  const props = { className, "aria-hidden": true }
  switch (libraryIconKind(name, kind)) {
    case "folder":
      return <FolderIcon {...props} />
    case "image":
      return <FileImageIcon {...props} />
    case "archive":
      return <FileArchiveIcon {...props} />
    case "code":
      return <FileCodeIcon {...props} />
    case "text":
      return <FileTextIcon {...props} />
    default:
      return <FileIcon {...props} />
  }
}

/** The chip's frame, in a line of text or a row of attachments. */
export const chipClass =
  "inline-flex h-6 max-w-64 min-w-0 items-center gap-1 rounded-md border bg-muted/60 px-1.5 align-middle text-xs leading-none font-normal text-foreground"

/** The icon and the name, truncated, with a trailing part (a state or actions). */
export function ChipLabel({ kind, name, children }: { kind: "file" | "folder"; name: string; children?: ReactNode }) {
  return (
    <>
      <LibraryIcon name={name} kind={kind} className="size-3.5 shrink-0 text-muted-foreground" />
      <span className="min-w-0 truncate" data-chip-name>
        {name}
      </span>
      {children}
    </>
  )
}

/**
 * A reference in a message, `[name](circus://library/...)`: a chip with the
 * link's text and the kind's icon (once the item is known), which opens
 * the right panel. An item that no longer exists reads "Deleted" and opens
 * nothing.
 */
export function LibraryRefChip({ libraryRef }: { libraryRef: LibraryRef }) {
  const { t } = useTranslation()
  const panel = useLibraryPanel()
  const item = useLibraryItem(libraryRef.itemId, { staleTime: 60_000 })
  const deleted = isApiError(item.error, "not_found")
  // A file of a folder is a file; the item itself is what the Library says.
  const kind = libraryRef.path === undefined && item.data?.kind === "folder" ? "folder" : "file"
  if (deleted) {
    return (
      <span
        className={cn(chipClass, "text-muted-foreground")}
        data-library-ref
        data-deleted
        title={t("library.ref.deletedNamed", { name: libraryRef.name })}
      >
        <ChipLabel kind={kind} name={libraryRef.name}>
          <span className="shrink-0 border-l pl-1">{t("library.ref.deleted")}</span>
        </ChipLabel>
      </span>
    )
  }
  if (!panel) {
    return (
      <span className={chipClass} data-library-ref title={libraryRef.name}>
        <ChipLabel kind={kind} name={libraryRef.name} />
      </span>
    )
  }
  const showing = panel.current !== null && sameTarget(panel.current, libraryRef)
  return (
    <button
      type="button"
      className={cn(
        chipClass,
        "cursor-pointer outline-none hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring/50",
        showing && "border-foreground/40 bg-muted",
      )}
      data-library-ref
      aria-label={t("library.ref.open", { name: libraryRef.name })}
      aria-current={showing || undefined}
      title={libraryRef.name}
      onClick={(e) => panel.open(libraryRef, e.currentTarget)}
    >
      <ChipLabel kind={kind} name={libraryRef.name} />
    </button>
  )
}
