import { CheckIcon, CircleSlashIcon, ReplaceIcon, ShieldAlertIcon, UploadIcon, type LucideIcon } from "lucide-react"
import { useId, type ReactNode } from "react"
import { Trans, useTranslation } from "react-i18next"

import { CodeBlock } from "@/components/ai-elements/code-block"
import { ConfirmationAction } from "@/components/ai-elements/confirmation"
import { DisabledReason } from "@/components/disabled-reason"
import { formatSize } from "@/lib/library"
import { LIBRARY_UPLOAD_TOOL, parseUploadDisplay, type UploadDisplay } from "@/lib/library-upload"
import type { ApprovalDecision, ToolCallEvent } from "@/lib/types"
import { cn } from "@/lib/utils"

import { TOOL_CALL_ATTRIBUTE } from "./tool-anchors"

type Decide = (decision: "approved" | "denied") => void

/** How a decided approval ended, as its card says it. */
const outcomes = {
  approved: { key: "session.approval.outcome.approved", Icon: CheckIcon },
  denied: { key: "session.approval.outcome.denied", Icon: CircleSlashIcon },
  expired: { key: "session.approval.outcome.expired", Icon: CircleSlashIcon },
  superseded: { key: "session.approval.outcome.superseded", Icon: ReplaceIcon },
} as const satisfies Record<ApprovalDecision, { key: string; Icon: LucideIcon }>

/**
 * An approval's card where the call it asks about would be: what the
 * request covers, then Approve and Deny while it waits for the user. Once
 * decided, the same card, quieter, says how it ended (approved for one
 * retry, which runs as a call of its own; denied; or pushed out by newer
 * requests) in place of the buttons. The call never ran: the card shows
 * no result of it, and nothing the agent was told about it.
 */
export function ApprovalFrame({
  event,
  icon: Icon,
  heading,
  children,
  pendingNote,
  disabledReason,
  onDecide,
  ...data
}: {
  event: ToolCallEvent
  icon: LucideIcon
  /** What the card asks; it names the card. */
  heading: ReactNode
  /** What the request covers. */
  children: ReactNode
  /** A note that helps decide, shown only while the request waits. */
  pendingNote?: ReactNode
  disabledReason: string | null
  onDecide: Decide
} & Record<`data-${string}`, string | boolean | undefined>) {
  const { t } = useTranslation()
  const decision = event.approval?.decision
  const outcome = decision ? outcomes[decision] : undefined
  const headingId = useId()
  return (
    <section
      aria-labelledby={headingId}
      role={outcome ? undefined : "alert"}
      data-approval={decision ?? "pending"}
      className={cn(
        "flex flex-col gap-3 rounded-lg border px-3 py-3 text-sm text-card-foreground",
        outcome ? "py-2.5" : "border-foreground bg-card",
      )}
      {...data}
      {...{ [TOOL_CALL_ATTRIBUTE]: event.id }}
    >
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
        <span className="flex min-w-0 items-center gap-2 font-medium">
          <Icon className="size-4 shrink-0" aria-hidden />
          <span id={headingId} className="min-w-0 [overflow-wrap:anywhere]">
            {heading}
          </span>
        </span>
        {outcome && (
          <span className="ml-auto flex items-center gap-1 text-xs text-muted-foreground" data-approval-outcome={decision}>
            <outcome.Icon className="size-3 shrink-0" aria-hidden />
            {t(outcome.key)}
          </span>
        )}
      </div>
      {children}
      {event.approval?.merged && <p className="text-xs text-muted-foreground">{t("session.approval.merged")}</p>}
      {!outcome && pendingNote}
      {!outcome && (
        <div className="flex items-center justify-end gap-2 self-end">
          <DisabledReason reason={disabledReason}>
            <ConfirmationAction variant="outline" disabled={disabledReason !== null} onClick={() => onDecide("denied")}>
              {t("session.approval.deny")}
            </ConfirmationAction>
          </DisabledReason>
          <DisabledReason reason={disabledReason}>
            <ConfirmationAction disabled={disabledReason !== null} onClick={() => onDecide("approved")}>
              {t("session.approval.approve")}
            </ConfirmationAction>
          </DisabledReason>
        </div>
      )}
    </section>
  )
}

/** A Claude Code session's approval (and any session's Library upload), waiting or decided. */
export function ApprovalCard({
  event,
  deviceName,
  disabledReason = null,
  onDecide,
}: {
  event: ToolCallEvent
  deviceName: string
  /** Why the decision can't be made right now (e.g. disconnected); null when it can. */
  disabledReason?: string | null
  onDecide: Decide
}) {
  const { t } = useTranslation()
  const upload = event.tool === LIBRARY_UPLOAD_TOOL ? parseUploadDisplay(event.approval?.display ?? "") : null
  if (upload) return <UploadApprovalCard event={event} upload={upload} disabledReason={disabledReason} onDecide={onDecide} />
  const command =
    event.approval?.display ||
    (typeof event.input.command === "string" ? event.input.command : JSON.stringify(event.input, null, 2))
  const values = { tool: event.tool, device: deviceName }

  return (
    <ApprovalFrame
      event={event}
      icon={ShieldAlertIcon}
      heading={
        <Trans i18nKey="session.approval.title" values={values} components={{ tool: <span className="font-semibold" /> }} />
      }
      disabledReason={disabledReason}
      onDecide={onDecide}
    >
      <CodeBlock code={command} language="bash" />
      <span className="text-pretty text-muted-foreground">
        {event.approval?.reason || t("session.approval.modeDenied", { tool: event.tool })}
      </span>
    </ApprovalFrame>
  )
}

/**
 * The device path, whole: the one thing the user must see exactly before
 * approving. Wrapped anywhere, so a long one fits a phone too.
 */
function DevicePath({ path }: { path: string }) {
  return (
    <span className="font-mono text-xs break-all" data-upload-path>
      {path}
    </span>
  )
}

/**
 * The agent asks to upload a file or folder of the device to the Library:
 * where it is on the device, what it is, its file count and size, and the
 * name it gets as a new item.
 */
function UploadApprovalCard({
  event,
  upload,
  disabledReason,
  onDecide,
}: {
  event: ToolCallEvent
  upload: UploadDisplay
  disabledReason: string | null
  onDecide: Decide
}) {
  const { t, i18n } = useTranslation()
  const rows: [string, ReactNode][] = [
    [t("session.approval.upload.path"), <DevicePath key="path" path={upload.path} />],
    [t("session.approval.upload.kind"), t(upload.kind === "folder" ? "library.items.folder" : "library.items.file")],
    [t("session.approval.upload.files"), upload.files.toLocaleString(i18n.language)],
    [t("session.approval.upload.size"), formatSize(upload.bytes)],
    [t("session.approval.upload.name"), <span key="name" className="break-all">{upload.name}</span>],
  ]
  const title = t("session.approval.upload.title")
  return (
    <ApprovalFrame
      event={event}
      icon={UploadIcon}
      heading={title}
      pendingNote={<span className="text-pretty text-muted-foreground">{t("session.approval.upload.note")}</span>}
      disabledReason={disabledReason}
      onDecide={onDecide}
      data-upload-approval
    >
      <dl className="grid grid-cols-[auto_minmax(0,1fr)] items-baseline gap-x-4 gap-y-1.5 text-sm">
        {rows.map(([label, value]) => (
          <div key={label} className="contents">
            <dt className="text-muted-foreground">{label}</dt>
            <dd className="min-w-0">{value}</dd>
          </div>
        ))}
      </dl>
    </ApprovalFrame>
  )
}
