import { describe, expect, it } from "vitest"

import { formatMessageTime, formatMessageTimeFull, formatRelative, formatTimeAgo, formatTimeUntil } from "./time"

describe("formatRelative", () => {
  const now = Date.parse("2026-11-15T12:00:00Z")
  const ago = (ms: number) => now - ms

  it("formats compact units", () => {
    expect(formatRelative(ago(10_000), now)).toBe("now")
    expect(formatRelative(ago(5 * 60_000), now)).toBe("5m")
    expect(formatRelative(ago(3 * 3_600_000), now)).toBe("3h")
    expect(formatRelative(ago(2 * 86_400_000), now)).toBe("2d")
  })

  it("formats in the given language", () => {
    expect(formatRelative(ago(10_000), now, "zh-CN")).toBe("刚刚")
    expect(formatRelative(ago(5 * 60_000), now, "zh-CN")).toBe("5 分钟前")
    expect(formatRelative(ago(3 * 3_600_000), now, "zh-CN")).toBe("3 小时前")
    expect(formatRelative(ago(86_400_000), now, "zh-CN")).toBe("1 天前")
    expect(formatRelative(Date.parse("2026-11-01T12:00:00Z"), now, "zh-CN")).toBe("11月1日")
    expect(formatRelative(Date.parse("2026-11-01T12:00:00Z"), now, "en")).toBe("Nov 1")
  })

  it("clamps future timestamps to now", () => {
    expect(formatRelative(ago(-60_000), now)).toBe("now")
  })
})

describe("formatTimeAgo", () => {
  const now = Date.parse("2026-11-15T12:00:00Z")
  const ago = (ms: number) => now - ms

  it("reads as a phrase in both languages", () => {
    expect(formatTimeAgo(ago(10_000), now, "en")).toBe("just now")
    expect(formatTimeAgo(ago(2 * 3_600_000), now, "en")).toBe("2h ago")
    expect(formatTimeAgo(ago(10_000), now, "zh-CN")).toBe("刚刚")
    expect(formatTimeAgo(ago(5 * 60_000), now, "zh-CN")).toBe("5 分钟前")
    expect(formatTimeAgo(ago(2 * 3_600_000), now, "zh-CN")).toBe("2 小时前")
    expect(formatTimeAgo(ago(3 * 86_400_000), now, "zh-CN")).toBe("3 天前")
  })
})

describe("formatTimeUntil", () => {
  const now = Date.parse("2026-11-17T12:00:00Z")
  const MINUTE = 60_000

  it.each([
    [60 * MINUTE, "in 1 hour", "1 小时后"],
    [60 * MINUTE - 1, "in 1 hour", "1 小时后"],
    [59 * MINUTE + 1, "in 1 hour", "1 小时后"],
    [59 * MINUTE, "in 59 minutes", "59 分钟后"],
    [MINUTE + 1, "in 2 minutes", "2 分钟后"],
    [1, "in 1 minute", "1 分钟后"],
    [0, "in 1 minute", "1 分钟后"],
    [3 * 60 * MINUTE, "in 3 hours", "3 小时后"],
    [2 * 24 * 60 * MINUTE, "in 2 days", "2 天后"],
  ])("%d ms ahead", (ahead, en, zh) => {
    expect(formatTimeUntil(now + ahead, now, "en")).toBe(en)
    expect(formatTimeUntil(now + ahead, now, "zh-CN")).toBe(zh)
  })
})

describe("formatMessageTime", () => {
  // Local times, so the expectations hold in every time zone.
  const now = new Date(2026, 11, 2, 18, 0).getTime()
  const at = (...parts: [number, number, number, number, number]) => new Date(...parts).getTime()

  it.each([
    ["today", at(2026, 11, 2, 14, 32), "14:32", "14:32"],
    ["today, just after midnight", at(2026, 11, 2, 0, 5), "00:05", "00:05"],
    ["yesterday", at(2026, 11, 1, 14, 32), "Dec 1, 14:32", "12月1日 14:32"],
    ["earlier this year", at(2026, 0, 9, 9, 3), "Jan 9, 09:03", "1月9日 09:03"],
    ["the same day of an earlier month", at(2026, 10, 2, 14, 32), "Nov 2, 14:32", "11月2日 14:32"],
    ["the same day of another year", at(2025, 11, 2, 14, 32), "Dec 2, 2025, 14:32", "2025年12月2日 14:32"],
    ["last year", at(2025, 11, 1, 14, 32), "Dec 1, 2025, 14:32", "2025年12月1日 14:32"],
  ])("%s", (_, ms, en, zh) => {
    expect(formatMessageTime(ms, now, "en")).toBe(en)
    expect(formatMessageTime(ms, now, "zh-CN")).toBe(zh)
  })

  it("counts days from the given now, not the moment it was sent", () => {
    const lateLastNight = at(2026, 11, 1, 23, 59)
    expect(formatMessageTime(lateLastNight, at(2026, 11, 1, 23, 59), "en")).toBe("23:59")
    expect(formatMessageTime(lateLastNight, at(2026, 11, 2, 0, 1), "en")).toBe("Dec 1, 23:59")
    expect(formatMessageTime(lateLastNight, at(2027, 0, 1, 0, 1), "en")).toBe("Dec 1, 2026, 23:59")
  })
})

describe("formatMessageTimeFull", () => {
  it("has the date, the year and the seconds on a 24-hour clock", () => {
    const ms = new Date(2026, 11, 2, 14, 32, 5).getTime()
    expect(formatMessageTimeFull(ms, "en")).toBe("Dec 2, 2026, 14:32:05")
    expect(formatMessageTimeFull(ms, "zh-CN")).toBe("2026年12月2日 14:32:05")
  })
})
