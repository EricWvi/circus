import { describe, expect, it } from "vitest"

import type { Notification } from "@/api/types"
import { i18n } from "@/i18n/i18n"

import { notificationContent } from "./notifications"

const ended = (count: number): Notification => ({
  notificationId: "n1",
  createdAtUnixMs: 0,
  projectId: "",
  content: { kind: "terminals_ended", deviceName: "devbox", count },
})

describe("notificationContent", () => {
  it("words the terminals a restarted daemon ended in one sentence, without details", () => {
    expect(notificationContent(ended(1))).toEqual({ text: "The daemon on devbox restarted, so 1 terminal ended" })
    expect(notificationContent(ended(3))).toEqual({ text: "The daemon on devbox restarted, so 3 terminals ended" })
  })

  it("words it in Chinese", async () => {
    await i18n.changeLanguage("zh-CN")
    try {
      expect(notificationContent(ended(3))?.text).toBe("devbox 上的 daemon 已重启，3 个终端随之结束")
    } finally {
      await i18n.changeLanguage("en")
    }
  })
})
