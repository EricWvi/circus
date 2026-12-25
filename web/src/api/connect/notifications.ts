import { createClient, type Transport } from "@connectrpc/connect"
import {
  NotificationService as NotificationServiceDesc,
  type Notification as ProtoNotification,
} from "@circus/proto/circus/v1/notification_pb"

import type { Notification, NotificationContent, NotificationService } from "@/api/types"

import { call } from "./call"
import { toWorkspaceRemoval } from "./workspaces"

function toContent(content: ProtoNotification["content"]): NotificationContent {
  switch (content.case) {
    case "projectFoldersLeft":
      return {
        kind: "project_folders_left",
        projectName: content.value.projectName,
        removals: content.value.removals.map(toWorkspaceRemoval),
      }
    case "terminalsEnded":
      return { kind: "terminals_ended", deviceName: content.value.deviceName, count: content.value.count }
    default:
      return { kind: "unknown" }
  }
}

export const toNotification = (n: ProtoNotification): Notification => ({
  notificationId: n.notificationId,
  createdAtUnixMs: Number(n.createdAtUnixMs),
  projectId: n.projectId,
  content: toContent(n.content),
})

/** The notification service of a real control plane, over Connect. */
export function createConnectNotifications(transport: Transport): NotificationService {
  const client = createClient(NotificationServiceDesc, transport)
  return {
    listNotifications: () =>
      call(async () => {
        const res = await client.listNotifications({})
        return { notifications: res.notifications.map(toNotification), seenThrough: res.seenThrough }
      }),
    markNotificationsSeen: (req) =>
      call(async () => {
        await client.markNotificationsSeen(req)
      }),
    dismissNotification: (req) =>
      call(async () => {
        await client.dismissNotification(req)
      }),
    dismissAllNotifications: (req) =>
      call(async () => {
        await client.dismissAllNotifications(req)
      }),
  }
}
