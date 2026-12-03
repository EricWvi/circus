import { ShieldAlertIcon, UploadIcon } from "lucide-react"
import type { ReactNode } from "react"
import { Trans, useTranslation } from "react-i18next"

import { CodeBlock } from "@/components/ai-elements/code-block"
import {
  Confirmation,
  ConfirmationAction,
  ConfirmationActions,
  ConfirmationRequest,
  ConfirmationTitle,
} from "@/components/ai-elements/confirmation"
import { DisabledReason } from "@/components/disabled-reason"
import { formatSize } from "@/lib/library"
import { LIBRARY_UPLOAD_TOOL, parseUploadDisplay, type UploadDisplay } from "@/lib/library-upload"
import type { ToolCallEvent } from "@/lib/types"

import { toToolPartState } from "./tool-state"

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
  onDecide: (decision: "approved" | "denied") => void
}) {
  const { t } = useTranslation()
  const upload = event.tool === LIBRARY_UPLOAD_TOOL ? parseUploadDisplay(event.approval?.display ?? "") : null
  if (upload) return <UploadApprovalCard event={event} upload={upload} disabledReason={disabledReason} onDecide={onDecide} />
  const command =
    event.approval?.display ||
    (typeof event.input.command === "string" ? event.input.command : JSON.stringify(event.input, null, 2))

  return (
    <Confirmation
      approval={{ id: event.id }}
      state={toToolPartState(event.status)}
      className="gap-3 border-foreground"
    >
      <ConfirmationRequest>
        <ConfirmationTitle className="flex flex-col gap-3 text-foreground">
          <span className="flex items-center gap-2 font-medium">
            <ShieldAlertIcon className="size-4 shrink-0" />
            <span>
              <Trans
                i18nKey="session.approval.title"
                values={{ tool: event.tool, device: deviceName }}
                components={{ tool: <span className="font-semibold" /> }}
              />
            </span>
          </span>
          <CodeBlock code={command} language="bash" />
          <span className="text-pretty text-muted-foreground">
            {event.approval?.reason || t("session.approval.modeDenied", { tool: event.tool })}
          </span>
        </ConfirmationTitle>
      </ConfirmationRequest>
      <ConfirmationActions>
        <DisabledReason reason={disabledReason}>
          <ConfirmationAction
            variant="outline"
            disabled={disabledReason !== null}
            onClick={() => onDecide("denied")}
          >
            {t("session.approval.deny")}
          </ConfirmationAction>
        </DisabledReason>
        <DisabledReason reason={disabledReason}>
          <ConfirmationAction disabled={disabledReason !== null} onClick={() => onDecide("approved")}>
            {t("session.approval.approve")}
          </ConfirmationAction>
        </DisabledReason>
      </ConfirmationActions>
    </Confirmation>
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
  onDecide: (decision: "approved" | "denied") => void
}) {
  const { t, i18n } = useTranslation()
  const rows: [string, ReactNode][] = [
    [t("session.approval.upload.path"), <DevicePath key="path" path={upload.path} />],
    [t("session.approval.upload.kind"), t(upload.kind === "folder" ? "library.items.folder" : "library.items.file")],
    [t("session.approval.upload.files"), upload.files.toLocaleString(i18n.language)],
    [t("session.approval.upload.size"), formatSize(upload.bytes)],
    [t("session.approval.upload.name"), <span key="name" className="break-all">{upload.name}</span>],
  ]
  return (
    <Confirmation
      approval={{ id: event.id }}
      state={toToolPartState(event.status)}
      className="gap-3 border-foreground"
      data-upload-approval
    >
      <ConfirmationRequest>
        <ConfirmationTitle className="flex flex-col gap-3 text-foreground">
          <span className="flex items-center gap-2 font-medium">
            <UploadIcon className="size-4 shrink-0" />
            <span>{t("session.approval.upload.title")}</span>
          </span>
          <dl className="grid grid-cols-[auto_minmax(0,1fr)] items-baseline gap-x-4 gap-y-1.5 text-sm">
            {rows.map(([label, value]) => (
              <div key={label} className="contents">
                <dt className="text-muted-foreground">{label}</dt>
                <dd className="min-w-0">{value}</dd>
              </div>
            ))}
          </dl>
          <span className="text-pretty text-muted-foreground">{t("session.approval.upload.note")}</span>
        </ConfirmationTitle>
      </ConfirmationRequest>
      <ConfirmationActions>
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
      </ConfirmationActions>
    </Confirmation>
  )
}
