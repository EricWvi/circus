import {
  ChevronDownIcon,
  CircleArrowUpIcon,
  FolderClockIcon,
  MonitorOffIcon,
  TriangleAlertIcon,
} from "lucide-react"
import { useTranslation } from "react-i18next"

import type { WorkspaceStatus } from "@/api/types"
import { DevOnly } from "@/components/dev-only"
import { DisabledReason } from "@/components/disabled-reason"
import { Button } from "@/components/ui/button"
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible"
import { Spinner } from "@/components/ui/spinner"
import { useDeveloperMode } from "@/hooks/use-developer-mode"
import { useSeconds } from "@/hooks/use-seconds"
import { serverNow as estimatedServerNow } from "@/lib/server-clock"
import { cn } from "@/lib/utils"
import {
  formatElapsed,
  showsDetail,
  waitingText,
  workspaceReason,
} from "@/lib/workspace"

import { NoteText } from "./note-disclosure"

/**
 * Says why the session hasn't started working while its folder isn't
 * ready: what it waits for, the preparation under way (in developer mode
 * with the repository, the path and the time it has taken so far), or why
 * it failed, with the device's own words and a way to try again. It
 * stands at the end of the conversation, where the line recording the
 * outcome takes its place: nothing above it moves.
 */
export function WorkspaceNotice({
  workspace,
  retryDisabledReason,
  retrying,
  onRetry,
  serverNow = estimatedServerNow,
}: {
  workspace: WorkspaceStatus
  /**
   * The server's clock, which the attempt's start is on; read when the
   * time it took is shown (tests set it). The session page announces the
   * states itself.
   */
  serverNow?: () => number
  /** Why Retry can't be used right now; null when it can. */
  retryDisabledReason: string | null
  /** A retry is under way. */
  retrying: boolean
  onRetry: () => void
}) {
  const { t } = useTranslation()
  const preparing = workspace.state === "preparing"
  // The time taken shows in developer mode only: only then does it tick.
  const developerMode = useDeveloperMode()
  const now = useSeconds(preparing && developerMode, serverNow)
  const { path, repoUrl: repo, device } = workspace

  let icon = <FolderClockIcon className="mt-[3px] size-3.5 shrink-0" aria-hidden />
  let text: string
  let detail: string | null = null
  switch (workspace.state) {
    case "preparing": {
      const elapsed = formatElapsed(workspace.attemptStartedAtUnixMs || workspace.updatedAtUnixMs, now)
      text = t(repo === "" ? "workspace.location.creating" : "workspace.location.cloning")
      detail = repo === "" ? t("workspace.creating", { path, elapsed }) : t("workspace.cloning", { repo, path, elapsed })
      icon = <Spinner className="mt-[3px] size-3.5 shrink-0" aria-hidden />
      break
    }
    case "failed":
      text = t("workspace.failed", {
        path,
        reason: workspaceReason(workspace.error, { device, detail: workspace.errorDetail }),
      })
      icon = <TriangleAlertIcon className="mt-[3px] size-3.5 shrink-0 text-destructive" aria-hidden />
      break
    default:
      text = waitingText(workspace)
      if (workspace.waiting === "device_offline") {
        icon = <MonitorOffIcon className="mt-[3px] size-3.5 shrink-0" aria-hidden />
      } else if (workspace.waiting === "daemon_outdated") {
        icon = <CircleArrowUpIcon className="mt-[3px] size-3.5 shrink-0" aria-hidden />
      }
  }

  const failed = workspace.state === "failed"
  const errorDetail = failed && showsDetail(workspace) ? workspace.errorDetail : null

  return (
    <Collapsible asChild>
      <div
        // Waiting or preparing: a quiet line, as the other waits at the conversation's end. Failed: a card, with what to do.
        className={cn(
          "group/ws flex flex-col text-sm",
          failed ? "gap-2 rounded-md border px-3 py-2.5" : "text-muted-foreground",
        )}
        data-workspace-state={workspace.state}
      >
        <div className="flex flex-wrap items-start gap-x-3 gap-y-1.5">
          <div className="flex min-w-0 flex-1 basis-64 items-start gap-2">
            {icon}
            <p className={cn("min-w-0 text-pretty [overflow-wrap:anywhere] select-text", preparing && "tabular-nums")}>
              {text}
              {detail !== null && <DevOnly>{t("common.detailAfterClause", { detail })}</DevOnly>}
            </p>
          </div>
          {failed && (
            <div className="ml-auto flex shrink-0 items-center gap-2">
              {errorDetail !== null && (
                <CollapsibleTrigger className="flex h-7 items-center gap-1 rounded-md px-2 text-xs text-muted-foreground outline-none transition-colors hover:bg-foreground/5 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50">
                  {t("workspace.details")}
                  <ChevronDownIcon
                    className="size-3 transition-transform group-data-[state=open]/ws:rotate-180"
                    aria-hidden
                  />
                </CollapsibleTrigger>
              )}
              <DisabledReason reason={retryDisabledReason}>
                {/* aria-disabled while a retry runs, so focus stays on the button. */}
                <Button
                  variant="outline"
                  size="sm"
                  className="h-7 shrink-0 aria-disabled:opacity-50"
                  disabled={retryDisabledReason !== null}
                  aria-disabled={retrying || undefined}
                  onClick={() => {
                    if (!retrying) onRetry()
                  }}
                >
                  {retrying && <Spinner aria-hidden />}
                  {t("workspace.retry")}
                </Button>
              </DisabledReason>
            </div>
          )}
        </div>
        {errorDetail !== null && (
          <CollapsibleContent className="data-[state=closed]:fade-out-0 data-[state=closed]:slide-out-to-top-2 data-[state=open]:slide-in-from-top-2 outline-none data-[state=closed]:animate-out data-[state=open]:animate-in">
            <NoteText text={errorDetail} label={t("workspace.details")} />
          </CollapsibleContent>
        )}
      </div>
    </Collapsible>
  )
}
