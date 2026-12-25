// Demo notifications for the states panel (`?mock=notifications`,
// `?mock=notifylater`).

import { SEED_OWNER_ID, type MockState } from "./state"
import type { MockBackendOptions } from "./backend"
import { notificationIdOf } from "./notifications"

const MINUTE = 60_000
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR

/**
 * Three deleted projects whose folders stayed, for the demo owner: the
 * newest on three devices (one kept, two failed with the device's words)
 * and not seen yet, two older ones on one device each, seen; and the
 * terminals a daemon took with it when it restarted, seen.
 */
export function addNotificationsDemo(state: MockState, now: number) {
  const add = (agoMs: number, projectId: string, content: MockState["notifications"][number]["content"]) => {
    const at = now - agoMs
    state.notifications.push({ owner: SEED_OWNER_ID, notificationId: notificationIdOf(at), createdAtUnixMs: at, projectId, content })
    return notificationIdOf(at)
  }
  add(3 * DAY, "prototype", {
    kind: "project_folders_left",
    projectName: "prototype",
    removals: [
      {
        device: "devbox",
        outcome: "failed",
        path: "/home/eric/circus/projects/prototype",
        error: "io",
        errorDetail: "rm: cannot remove '/home/eric/circus/projects/prototype/node_modules': Device or resource busy",
      },
    ],
  })
  add(26 * HOUR, "", { kind: "terminals_ended", deviceName: "devbox", count: 2 })
  const seen = add(5 * HOUR, "sandbox", {
    kind: "project_folders_left",
    projectName: "sandbox",
    removals: [{ device: "eric-win", outcome: "kept", path: "C:\\Users\\eric\\circus\\projects\\sandbox", error: "unspecified", errorDetail: "" }],
  })
  add(3 * MINUTE, "old-site", {
    kind: "project_folders_left",
    projectName: "old-site",
    removals: [
      {
        device: "devbox",
        outcome: "failed",
        path: "/home/eric/circus/projects/old-site",
        error: "permission_denied",
        errorDetail: "rm: cannot remove '/home/eric/circus/projects/old-site/.git/objects/pack': Permission denied",
      },
      { device: "eric-win", outcome: "kept", path: "C:\\Users\\eric\\circus\\projects\\old-site", error: "unspecified", errorDetail: "" },
      { device: "palace-builder", outcome: "failed", path: "/home/eric/circus/projects/old-site", error: "refused", errorDetail: "" },
    ],
  })
  const owner = state.users.find((u) => u.userId === SEED_OWNER_ID)
  if (owner) owner.notificationsSeenThrough = seen
}

/**
 * A notification that arrives a moment after the page loaded, for whoever
 * is signed in then: what deleting a project elsewhere (another tab or
 * device) leaves behind. The page floats it once it lists it.
 */
export const laterNotification = (): Partial<MockBackendOptions> => ({
  laterNotification: {
    afterMs: 1_500,
    projectId: "scratch",
    content: {
      kind: "project_folders_left",
      projectName: "scratch",
      removals: [
        {
          device: "devbox",
          outcome: "failed",
          path: "/home/eric/circus/projects/scratch",
          error: "permission_denied",
          errorDetail: "rm: cannot remove '/home/eric/circus/projects/scratch/.git/objects/pack': Permission denied",
        },
        { device: "eric-win", outcome: "kept", path: "C:\\Users\\eric\\circus\\projects\\scratch", error: "unspecified", errorDetail: "" },
      ],
    },
  },
})
