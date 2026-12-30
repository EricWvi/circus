import { describe, expect, it } from "vitest"

import { countRoom, FIELD } from "./find-count"

describe("the find box's count in a narrow box", () => {
  const full = 140
  const compact = 90

  it("is whole while the field keeps its natural width", () => {
    expect(countRoom(FIELD.natural + full + 50, full, compact)).toEqual({ width: full, form: "full" })
    expect(countRoom(FIELD.natural + full, full, compact)).toEqual({ width: full, form: "full" })
  })

  it("gives way first, down to the compact form, the field keeping its width", () => {
    expect(countRoom(FIELD.natural + 120, full, compact)).toEqual({ width: 120, form: "compact" })
    expect(countRoom(FIELD.natural + compact, full, compact)).toEqual({ width: compact, form: "compact" })
  })

  it("then lets the field give way, down to 7rem, keeping the compact form whole", () => {
    expect(countRoom(FIELD.least + compact + 20, full, compact)).toEqual({ width: compact, form: "compact" })
    expect(countRoom(FIELD.least + compact, full, compact)).toEqual({ width: compact, form: "compact" })
  })

  it("then cuts the count off, down to nothing, the field at 7rem", () => {
    expect(countRoom(FIELD.least + 30, full, compact)).toEqual({ width: 30, form: "compact" })
    expect(countRoom(FIELD.least - 10, full, compact)).toEqual({ width: 0, form: "compact" })
  })
})
