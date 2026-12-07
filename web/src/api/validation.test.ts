import { describe, expect, it } from "vitest"

import { checkDisplayName, checkSessionTitle, checkSetupScript, normalizeEmail, validateEmail, validatePassword } from "./validation"

describe("normalizeEmail", () => {
  it("trims and lower-cases", () => {
    expect(normalizeEmail("  Eric@Example.COM\n")).toBe("eric@example.com")
  })
})

describe("validateEmail", () => {
  it("accepts one @ between non-empty parts", () => {
    for (const email of ["a@b", "eric@example.com", " Eric@Example.com ", "a.b+c@d-e.f"]) {
      expect(validateEmail(email)).toBeNull()
    }
  })

  it("asks for an email when empty", () => {
    expect(validateEmail("   ")).toMatch(/Enter an email/)
  })

  it("rejects anything else", () => {
    for (const email of ["ab", "@b", "a@", "a@b@c", "a b@c", "a@b\tc", "a\u0000@b", "a@b\u007f", "a\u0085b@c", "a\u009f@b"]) {
      expect(validateEmail(email)).toMatch(/valid email/)
    }
  })

  it("allows at most 254 characters", () => {
    const at = (length: number) => `${"a".repeat(length - 4)}@b.c`
    expect(validateEmail(at(254))).toBeNull()
    expect(validateEmail(at(255))).not.toBeNull()
    // Counted in UTF-8 bytes: 130 characters, but 256 bytes.
    expect(validateEmail(`${"é".repeat(126)}@b.c`)).not.toBeNull()
    expect(validateEmail(`${"é".repeat(125)}@b`)).toBeNull()
  })
})

describe("validatePassword", () => {
  it("counts UTF-8 bytes, from 8 to 72", () => {
    expect(validatePassword("1234567")).toMatch(/at least 8/)
    expect(validatePassword("12345678")).toBeNull()
    expect(validatePassword("x".repeat(72))).toBeNull()
    expect(validatePassword("x".repeat(73))).toMatch(/too long/)
    // Four characters, but ten bytes.
    expect(validatePassword("日本語!")).toBeNull()
    // 24 three-byte characters are 72 bytes; one more is too many.
    expect(validatePassword("語".repeat(24))).toBeNull()
    expect(validatePassword("語".repeat(25))).toMatch(/too long/)
  })
})

describe("checkSessionTitle", () => {
  it("trims, and takes 1 to 200 characters counted as code points", () => {
    expect(checkSessionTitle("  Fix the build \n")).toEqual({ ok: true, value: "Fix the build" })
    expect(checkSessionTitle("x".repeat(200))).toEqual({ ok: true, value: "x".repeat(200) })
    expect(checkSessionTitle("😀".repeat(200))).toMatchObject({ ok: true })
  })

  it("refuses an empty title and one over 200 characters, saying why", () => {
    expect(checkSessionTitle(" \t ")).toEqual({ ok: false, problem: "Enter a title." })
    expect(checkSessionTitle("x".repeat(201))).toEqual({ ok: false, problem: "Titles are at most 200 characters." })
    expect(checkSessionTitle("😀".repeat(201))).toMatchObject({ ok: false })
  })
})

describe("checkDisplayName", () => {
  it("counts code points, not UTF-16 units", () => {
    expect(checkDisplayName("😀".repeat(64))).toEqual({ ok: true, value: "😀".repeat(64) })
    expect(checkDisplayName("😀".repeat(65)).ok).toBe(false)
    expect(checkDisplayName("名".repeat(64)).ok).toBe(true)
  })

  it("trims as Go's strings.TrimSpace does: NEL is space, U+FEFF isn't", () => {
    expect(checkDisplayName("\u0085 Ada \u3000")).toEqual({ ok: true, value: "Ada" })
    expect(checkDisplayName("Ada\ufeff")).toEqual({ ok: true, value: "Ada\ufeff" })
  })

  it("refuses an empty name and control characters", () => {
    expect(checkDisplayName("  ").ok).toBe(false)
    expect(checkDisplayName("A\u0007da").ok).toBe(false)
    expect(checkDisplayName("A\u009fda").ok).toBe(false)
  })
})

describe("checkSetupScript", () => {
  it("counts bytes of UTF-8, not characters", () => {
    // 9,000 characters, 18,000 bytes.
    expect(checkSetupScript("é".repeat(9_000)).ok).toBe(false)
    expect(checkSetupScript("é".repeat(8_192))).toEqual({ ok: true, value: "é".repeat(8_192) })
    expect(checkSetupScript("x".repeat(16 * 1024)).ok).toBe(true)
  })

  it("keeps the script as typed and refuses NUL", () => {
    expect(checkSetupScript("  make deps\n")).toEqual({ ok: true, value: "  make deps\n" })
    expect(checkSetupScript("a\u0000b").ok).toBe(false)
  })
})
