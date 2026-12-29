import { describe, expect, it } from "vitest"

import { developerOnlyRow } from "./turn-errors"
import type { SessionEvent } from "./types"

const line = (fields: Partial<Extract<SessionEvent, { kind: "turn_error" }>>): SessionEvent => ({
  kind: "turn_error",
  id: "e",
  at: "2026-12-01T10:00:00Z",
  scope: "turn",
  message: "",
  code: "",
  ...fields,
})

describe("a row only developer mode shows", () => {
  it("is a turn's further failure line without a cause the UI words", () => {
    expect(developerOnlyRow(line({}))).toBe(false)
    expect(developerOnlyRow(line({ again: true }))).toBe(true)
    expect(developerOnlyRow(line({ again: true, code: "some_new_code" }))).toBe(true)
    expect(developerOnlyRow(line({ again: true, code: "usage_limit" }))).toBe(false)
  })
})
