import { createRouterTransport, type ServiceImpl } from "@connectrpc/connect"
import { WorkspaceError } from "@circus/proto/circus/v1/device_pb"
import { NotificationService } from "@circus/proto/circus/v1/notification_pb"
import { WorkspaceRemoval_Outcome } from "@circus/proto/circus/v1/project_pb"
import { describe, expect, it } from "vitest"

import { createConnectNotifications } from "./notifications"

/** A client against a fake NotificationService, over JSON like the browser's. */
function notifications(impl: Partial<ServiceImpl<typeof NotificationService>>) {
  return createConnectNotifications(
    createRouterTransport(({ service }) => service(NotificationService, impl), {
      transport: { useBinaryFormat: false },
    }),
  )
}

describe("createConnectNotifications", () => {
  it("reads a project's folders left behind, and a kind it doesn't know", async () => {
    const client = notifications({
      listNotifications: () => ({
        seenThrough: "0001",
        notifications: [
          { notificationId: "0003", createdAtUnixMs: 1_700_000_000_000n, projectId: "p1", content: { case: undefined } },
          {
            notificationId: "0002",
            createdAtUnixMs: 1_699_000_000_000n,
            projectId: "p1",
            content: {
              case: "projectFoldersLeft",
              value: {
                projectName: "web",
                removals: [
                  {
                    device: "box",
                    outcome: WorkspaceRemoval_Outcome.FAILED,
                    path: "/home/u/circus/projects/p1",
                    error: WorkspaceError.PERMISSION_DENIED,
                    errorDetail: "EACCES",
                  },
                ],
              },
            },
          },
        ],
      }),
    })
    expect(await client.listNotifications()).toEqual({
      seenThrough: "0001",
      notifications: [
        { notificationId: "0003", createdAtUnixMs: 1_700_000_000_000, projectId: "p1", content: { kind: "unknown" } },
        {
          notificationId: "0002",
          createdAtUnixMs: 1_699_000_000_000,
          projectId: "p1",
          content: {
            kind: "project_folders_left",
            projectName: "web",
            removals: [
              {
                device: "box",
                outcome: "failed",
                path: "/home/u/circus/projects/p1",
                error: "permission_denied",
                errorDetail: "EACCES",
              },
            ],
          },
        },
      ],
    })
  })

  it("sends the seen mark and what to dismiss", async () => {
    const calls: string[] = []
    const client = notifications({
      markNotificationsSeen: (req) => (calls.push(`seen ${req.through}`), {}),
      dismissNotification: (req) => (calls.push(`dismiss ${req.notificationId}`), {}),
      dismissAllNotifications: (req) => (calls.push(`dismissAll ${req.through}`), {}),
    })
    await client.markNotificationsSeen({ through: "0002" })
    await client.dismissNotification({ notificationId: "0001" })
    await client.dismissAllNotifications({ through: "0003" })
    expect(calls).toEqual(["seen 0002", "dismiss 0001", "dismissAll 0003"])
  })
})
