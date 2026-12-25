import type { Notification, WorkspaceRemoval } from "@/api/types"
import { defaultPath } from "@/api/validation"
import type { NoticeContent, NoticeLine } from "@/components/notice-context"
import { i18n } from "@/i18n/i18n"

import { showsDetail, workspaceReason } from "./workspace"

/** What happened to a folder the deletion of its project left behind: the path, the reason and the device's words. */
function removalLine(projectId: string, r: WorkspaceRemoval): NoticeLine {
  const path = r.path || defaultPath(projectId)
  if (r.outcome !== "failed") return { text: i18n.t("projects.folderKept", { path, device: r.device }) }
  const reason = workspaceReason(r.error, { device: r.device, detail: r.errorDetail })
  return {
    text: i18n.t("projects.folderNotDeleted", { path, device: r.device, reason }),
    ...(showsDetail(r) ? { code: r.errorDetail } : {}),
  }
}

/**
 * A server notification in the current language: one sentence and its
 * details, from its kind and parameters. Null for a kind this client
 * doesn't know (from a newer server), which it doesn't show.
 */
export function notificationContent(n: Notification): NoticeContent | null {
  const { content } = n
  switch (content.kind) {
    case "project_folders_left": {
      const name = content.projectName
      const [only] = content.removals
      const text =
        content.removals.length === 1 && only
          ? i18n.t("notifications.projectFolderLeft", { name, device: only.device })
          : i18n.t("notifications.projectFoldersLeft", { name, count: content.removals.length })
      return { text, details: content.removals.map((r) => removalLine(n.projectId, r)) }
    }
    case "terminals_ended":
      return { text: i18n.t("notifications.terminalsEnded", { device: content.deviceName, count: content.count }) }
    default:
      return null
  }
}
