// The chip a session's attachment shows as in messages: one the user's
// message carries (from its metadata), or one the model's reply links
// (`circus://attachment/...`). It opens the attachment in the session
// page's right panel; one whose content was cleared, or that isn't there,
// says so and opens nothing. What it knows of the attachment comes from
// the session's list (`useListedAttachment`). A message still being sent
// (or that failed) shows its chips as it names them and looks nothing up:
// a new session's pending attachments become its own only once the
// message is accepted.

import { useTranslation } from "react-i18next"

import { isApiError } from "@/api/errors"
import { useListedAttachment } from "@/api/library-hooks"
import type { MessageAttachment } from "@/api/types"
import { attachmentPanelRef, type AttachmentTarget } from "@/lib/attachment-refs"
import { sameTarget } from "@/lib/library-refs"
import { cn } from "@/lib/utils"

import { ChipLabel, chipClass } from "./library-chip"
import { useLibraryPanel } from "./library-panel-context"

/**
 * An attachment a user message carries, as it was when sent; `unsent`
 * while the message isn't accepted yet (sending, or failed): then it only
 * shows what the message names.
 */
export function MessageAttachmentChip({ attachment: a, unsent = false }: { attachment: MessageAttachment; unsent?: boolean }) {
  if (unsent) {
    return (
      <span className={chipClass} data-attachment-ref data-unsent title={a.name}>
        <ChipLabel kind={a.kind} name={a.name} />
      </span>
    )
  }
  return <AttachmentChip target={{ attachmentId: a.attachmentId }} name={a.name} kind={a.kind} />
}

/** A model's link to an attachment, named by the link's text; a version it names shows on the chip. */
export function AttachmentRefChip({ target, name }: { target: AttachmentTarget; name: string }) {
  return <AttachmentChip target={target} name={name} versionLabel />
}

function AttachmentChip({
  target,
  name,
  kind: knownKind,
  versionLabel = false,
}: {
  target: AttachmentTarget
  name: string
  /** Its kind when the message says; else what the attachment is, once read. */
  kind?: "file" | "folder"
  /** Show the version the link names. */
  versionLabel?: boolean
}) {
  const { t } = useTranslation()
  const panel = useLibraryPanel()
  const sessionId = panel?.sessionId ?? ""
  // Its kind and whether its content is still there.
  const item = useListedAttachment(sessionId, target.attachmentId)
  const missing = isApiError(item.error, "not_found")
  const cleared = (item.data?.clearedAtUnixMs ?? 0) > 0
  // A file of a folder is a file.
  const kind = target.path !== undefined ? "file" : (knownKind ?? item.data?.kind ?? "file")
  const version =
    versionLabel && target.version !== undefined ? (
      <span className="shrink-0 border-l pl-1 text-muted-foreground tabular-nums" data-chip-version>
        {t("attachments.versions.short", { version: target.version })}
      </span>
    ) : null
  if (missing || cleared) {
    return (
      <span
        className={cn(chipClass, "text-muted-foreground")}
        data-attachment-ref
        data-cleared={cleared || undefined}
        data-missing={missing || undefined}
        title={cleared ? t("attachments.clearedNamed", { name }) : t("attachments.missingNamed", { name })}
      >
        <ChipLabel kind={kind} name={name}>
          {version}
          <span className="shrink-0 border-l pl-1">{t(cleared ? "attachments.cleared" : "attachments.missing")}</span>
        </ChipLabel>
      </span>
    )
  }
  if (!panel || sessionId === "") {
    return (
      <span className={chipClass} data-attachment-ref title={name}>
        <ChipLabel kind={kind} name={name}>
          {version}
        </ChipLabel>
      </span>
    )
  }
  const ref = attachmentPanelRef(sessionId, target, name)
  const showing = panel.current !== null && sameTarget(panel.current, ref)
  return (
    <button
      type="button"
      className={cn(
        chipClass,
        "cursor-pointer outline-none hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring/50",
        showing && "border-foreground/40 bg-muted",
      )}
      data-attachment-ref
      aria-label={t("library.ref.open", { name })}
      aria-current={showing || undefined}
      title={name}
      onClick={(e) => panel.open(ref, e.currentTarget)}
    >
      <ChipLabel kind={kind} name={name}>
        {version}
      </ChipLabel>
    </button>
  )
}
