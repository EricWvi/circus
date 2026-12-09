import { describe, expect, it } from "vitest"

import { formatBinarySize } from "./memory-import"

describe("formatBinarySize", () => {
  it("speaks binary units, as memory's limits do", () => {
    expect(formatBinarySize(0, "en")).toBe("0 B")
    expect(formatBinarySize(812, "en")).toBe("812 B")
    expect(formatBinarySize(1023, "en")).toBe("1023 B")
    expect(formatBinarySize(1024, "en")).toBe("1.0 KiB")
    expect(formatBinarySize(3482, "en")).toBe("3.4 KiB")
    expect(formatBinarySize(64 * 1024, "en")).toBe("64 KiB")
    expect(formatBinarySize(96_000, "en")).toBe("94 KiB")
    expect(formatBinarySize(2 * 1024 * 1024, "en")).toBe("2.0 MiB")
    expect(formatBinarySize(2_400_000, "en")).toBe("2.3 MiB")
    // Just under a unit rounds up into it.
    expect(formatBinarySize(1024 * 1024 - 1, "en")).toBe("1.0 MiB")
  })
})
