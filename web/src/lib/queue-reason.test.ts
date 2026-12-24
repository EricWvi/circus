import { describe, expect, it } from "vitest"

import type { RawSessionEvent } from "@/api/types"
import { i18n } from "@/i18n/i18n"

import { formatDateTime } from "@/lib/time"

import { currentQueueReason, queueReasonFix, queueReasonText, queueResetsTitle, queueStateFromPayload, type QueueState } from "./queue-reason"
import { applyEvents, emptyTranscript } from "./session-events/transcript"

const queueEvent = (receivedAtMs: number, reason: string, extra: Record<string, string> = {}): RawSessionEvent => ({
  seq: 0,
  tsUnixMs: 1,
  receivedAtMs,
  kind: "queue",
  payloadJson: JSON.stringify({ queue_reason: reason, ...extra }),
  ephemeral: true,
  truncated: false,
})

describe("queue reasons", () => {
  it("are read from KIND_QUEUE payloads; an unknown one reads as none", () => {
    expect(queueStateFromPayload({ queue_reason: "provider_full" }).reason).toBe("provider_full")
    expect(queueStateFromPayload({ queue_reason: "agent_not_installed" }).reason).toBe("agent_not_installed")
    expect(queueStateFromPayload({ queue_reason: "no_provider" }).reason).toBe("no_provider")
    expect(queueStateFromPayload({ queue_reason: "model_unavailable" }).reason).toBe("model_unavailable")
    expect(queueStateFromPayload({ queue_reason: "provider_deleted" }).reason).toBe("unspecified")
    expect(queueStateFromPayload({ queue_reason: "unspecified" }).reason).toBe("unspecified")
    expect(queueStateFromPayload({ queue_reason: "brand_new" }).reason).toBe("unspecified")
    expect(queueStateFromPayload({}).reason).toBe("unspecified")
  })

  it("are kept by the transcript, the latest received, without touching the conversation", () => {
    let t = applyEvents(emptyTranscript, [queueEvent(2_000, "provider_full")])
    expect(t.queue).toEqual({ reason: "provider_full", resetsAtUnixMs: 0, receivedAtMs: 2_000 })
    t = applyEvents(t, [queueEvent(3_000, "unspecified")])
    expect(t.queue).toEqual({ reason: "unspecified", resetsAtUnixMs: 0, receivedAtMs: 3_000 })
    expect(t.events).toEqual([])
    expect(t.lastSeq).toBe(0)
  })

  it("come from the stream when it spoke after the read was sent, else from the read", () => {
    const offline: QueueState = { reason: "worker_offline", resetsAtUnixMs: 0 }
    const full = { reason: "provider_full", resetsAtUnixMs: 0, receivedAtMs: 5 } as const
    expect(currentQueueReason(offline, 5, null)).toEqual(offline)
    expect(currentQueueReason(offline, 5, full).reason).toBe("provider_full")
    expect(currentQueueReason(offline, 6, full).reason).toBe("worker_offline")
    expect(currentQueueReason(offline, undefined, full).reason).toBe("provider_full")
  })

  it("read as one sentence each, naming the model it can't find", () => {
    expect(queueReasonText("provider_full", "claude_code", "opus")).toBe(
      "The providers of the workers that can run this session run as many sessions as they allow. This one starts when one of them ends.",
    )
    expect(queueReasonText("agent_not_installed", "claude_code", "opus")).toBe(
      "No online worker that can run this session has Claude Code installed.",
    )
    expect(queueReasonText("no_provider", "claude_code", "opus")).toBe(
      "No online worker that can run this session has a provider chosen for Claude Code.",
    )
    expect(queueReasonText("model_unavailable", "claude_code", "glm-5")).toBe(
      "No worker's provider offers glm-5.",
    )
    expect(queueReasonText("model_unavailable", "claude_code")).toBe(
      "No provider of the workers that can run this session offers its model.",
    )
    expect(queueReasonText("provider_secrets_unreadable", "claude_code", "opus")).toBe(
      "The key or token and the variable values of the provider that would run this session can't be read. Enter them again.",
    )
    expect(queueReasonText("worker_offline", "claude_code", "opus")).toBe("The worker that runs this session is offline.")
    expect(queueReasonText("unspecified", "claude_code", "opus")).toBe("Waiting for a worker to pick this up")
  })

  it("name the product of the session's agent that is missing, or none where the agent isn't known", async () => {
    expect(queueReasonText("agent_not_installed", "codex")).toBe("No online worker that can run this session has Codex installed.")
    expect(queueReasonText("no_provider", "codex")).toBe("No online worker that can run this session has a provider chosen for Codex.")
    expect(queueReasonText("agent_not_installed", null)).toBe("No online worker that can run this session has its agent installed.")
    expect(queueReasonText("no_provider", null)).toBe("No online worker that can run this session has a provider chosen for its agent.")
    await i18n.changeLanguage("zh-CN")
    try {
      expect(queueReasonText("agent_not_installed", "codex")).toBe("能运行此会话的在线工作节点都没有安装 Codex。")
      expect(queueReasonText("no_provider", "claude_code")).toBe("能运行此会话的在线工作节点都没有为 Claude Code 选提供方。")
      expect(queueReasonText("no_provider", null)).toBe("能运行此会话的在线工作节点都没有为它的 agent 选提供方。")
    } finally {
      await i18n.changeLanguage("en")
    }
  })

  it("say when storage or the workers are full, in either language; storage opens the Library", async () => {
    expect(queueStateFromPayload({ queue_reason: "storage_full" }).reason).toBe("storage_full")
    expect(queueStateFromPayload({ queue_reason: "workers_full" }).reason).toBe("workers_full")
    expect(queueReasonText("storage_full", "claude_code")).toBe("Storage is full. Delete files or sessions you no longer need to continue.")
    expect(queueReasonText("workers_full", "claude_code", "opus")).toBe("All workers are busy. It starts when a session finishes.")
    expect(queueReasonFix("storage_full")).toBe("library")
    expect(queueReasonFix("workers_full")).toBeNull()
    await i18n.changeLanguage("zh-CN")
    try {
      expect(queueReasonText("storage_full", "claude_code")).toBe("存储空间已满，删除不需要的文件或会话后才能继续。")
      expect(queueReasonText("workers_full", "claude_code")).toBe("工作节点已满，有会话结束后开始。")
    } finally {
      await i18n.changeLanguage("en")
    }
  })

  it("say when a session's history is being restored, in either language", async () => {
    expect(queueStateFromPayload({ queue_reason: "restoring" }).reason).toBe("restoring")
    expect(queueReasonText("restoring", "claude_code")).toBe("Restoring this session's history. It starts shortly.")
    expect(queueReasonFix("restoring")).toBeNull()
    await i18n.changeLanguage("zh-CN")
    try {
      expect(queueReasonText("restoring", "claude_code")).toBe("正在取回历史记录，稍后开始。")
    } finally {
      await i18n.changeLanguage("en")
    }
  })

  it("shows the offline device reason from the live stream in both languages", async () => {
    const t = applyEvents(emptyTranscript, [queueEvent(1, "device_offline")])
    const { reason } = currentQueueReason({ reason: "unspecified", resetsAtUnixMs: 0 }, 0, t.queue)
    expect(reason).toBe("device_offline")
    expect(queueReasonText(reason, "claude_code")).toBe("Device offline")
    await i18n.changeLanguage("zh-CN")
    try {
      expect(queueReasonText(reason, "claude_code")).toBe("设备离线")
    } finally {
      await i18n.changeLanguage("en")
    }
  })

  it("say every provider of the model used up its quota, with the earliest reset, live from the stream", async () => {
    const now = Date.UTC(2026, 11, 10, 12, 0)
    const resets = now + 2 * 3_600_000 + 13 * 60_000
    const t = applyEvents(emptyTranscript, [queueEvent(1, "quota_exhausted", { resets_at_unix_ms: String(resets) })])
    expect(t.queue).toEqual({ reason: "quota_exhausted", resetsAtUnixMs: resets, receivedAtMs: 1 })
    const live = currentQueueReason({ reason: "worker_offline", resetsAtUnixMs: 0 }, 0, t.queue)
    expect(live).toEqual({ reason: "quota_exhausted", resetsAtUnixMs: resets })
    expect(queueReasonText(live.reason, "claude_code", "Fable 5.2", live.resetsAtUnixMs, now)).toBe(
      "Every provider that can run Fable 5.2 has used up its quota. The earliest resets in 2 hours.",
    )
    expect(queueReasonText(live.reason, "claude_code", undefined, live.resetsAtUnixMs, now)).toBe(
      "Every provider that can run this session's model has used up its quota. The earliest resets in 2 hours.",
    )
    // Within the hour, in minutes; without a reset time, only the first sentence.
    expect(queueReasonText("quota_exhausted", "claude_code", "Fable 5.2", now + 25 * 60_000, now)).toContain("resets in 25 minutes.")
    expect(queueReasonText("quota_exhausted", "claude_code", "Fable 5.2", 0, now)).toBe("Every provider that can run Fable 5.2 has used up its quota.")
    // The absolute time on hover; none for another reason or without a time.
    expect(queueResetsTitle(live)).toBe(`Earliest reset: ${formatDateTime(resets)}`)
    expect(queueResetsTitle({ reason: "quota_exhausted", resetsAtUnixMs: 0 })).toBeUndefined()
    expect(queueResetsTitle({ reason: "provider_full", resetsAtUnixMs: resets })).toBeUndefined()
    expect(queueReasonFix("quota_exhausted")).toBe("providers")
    // A reset time with another reason, or one that isn't a number, is none.
    expect(queueStateFromPayload({ queue_reason: "provider_full", resets_at_unix_ms: "5" })).toEqual({ reason: "provider_full", resetsAtUnixMs: 0 })
    expect(queueStateFromPayload({ queue_reason: "quota_exhausted", resets_at_unix_ms: "soon" })).toEqual({
      reason: "quota_exhausted",
      resetsAtUnixMs: 0,
    })
    await i18n.changeLanguage("zh-CN")
    try {
      expect(queueReasonText(live.reason, "claude_code", "Fable 5.2", live.resetsAtUnixMs, now)).toBe("能运行 Fable 5.2 的提供方都已用完额度。最早 2 小时后重置。")
      expect(queueResetsTitle(live)).toBe(`最早重置时间：${formatDateTime(resets)}`)
    } finally {
      await i18n.changeLanguage("en")
    }
  })

  it("no longer know the agents' own provider reason", () => {
    expect(queueStateFromPayload({ queue_reason: "provider_unavailable" }).reason).toBe("unspecified")
  })

  it("send the user where the reason can be fixed", () => {
    expect(queueReasonFix("no_provider")).toBe("devices")
    expect(queueReasonFix("agent_not_installed")).toBe("devices")
    expect(queueReasonFix("provider_full")).toBe("providers")
    expect(queueReasonFix("model_unavailable")).toBeNull()
  })
})
