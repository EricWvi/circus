import { describe, expect, it } from "vitest"

import { isNarration, protobufField, signatureKind } from "./narration"
import { NARRATION_SIGNATURES, THINKING_SIGNATURES } from "./signature-fixtures"

const bytes = (...b: number[]) => new Uint8Array(b)
const base64 = (b: Uint8Array) => btoa(String.fromCharCode(...b))
/** A length-delimited field: key (field << 3 | 2), length, bytes. */
const ld = (field: number, value: Uint8Array) => bytes((field << 3) | 2, value.length, ...value)
const utf8 = (s: string) => new TextEncoder().encode(s)
/** A signature shaped like the API's: field 2 > field 1 > field 8 is the kind. */
const signature = (kind: Uint8Array) => base64(ld(2, ld(1, ld(8, kind))))

describe("signatureKind", () => {
  it("reads the kind of real signatures", () => {
    for (const s of NARRATION_SIGNATURES) expect(signatureKind(s)).toBe("narration")
    for (const s of THINKING_SIGNATURES) expect(signatureKind(s)).toBe("thinking")
  })

  it("is undefined for what doesn't decode", () => {
    expect(signatureKind("")).toBeUndefined()
    expect(signatureKind("not base64!")).toBeUndefined()
    expect(signatureKind("ZmFrZS10aGlua2luZy1zaWduYXR1cmU=")).toBeUndefined() // "fake-thinking-signature"
    // A real signature cut short: its fields run past the end.
    expect(signatureKind(NARRATION_SIGNATURES[0].slice(0, 200))).toBeUndefined()
    // Field 8 isn't UTF-8.
    expect(signatureKind(signature(bytes(0xff, 0xfe)))).toBeUndefined()
  })
})

describe("protobufField", () => {
  it("skips other fields of every wire type", () => {
    const message = bytes(
      0x08, 0x96, 0x01, // field 1, varint 150 (two bytes)
      0x11, 1, 2, 3, 4, 5, 6, 7, 8, // field 2, fixed64
      0x1d, 1, 2, 3, 4, // field 3, fixed32
      ...ld(4, utf8("no")),
      ...ld(5, utf8("yes")),
    )
    expect(new TextDecoder().decode(protobufField(message, 5))).toBe("yes")
    expect(new TextDecoder().decode(protobufField(message, 4))).toBe("no")
    expect(protobufField(message, 6)).toBeUndefined()
  })

  it("takes the last of a repeated field", () => {
    expect(new TextDecoder().decode(protobufField(bytes(...ld(1, utf8("a")), ...ld(1, utf8("b"))), 1))).toBe("b")
  })

  it("reads lengths of more than one byte", () => {
    const long = new Uint8Array(300).fill(0x61)
    const message = bytes(0x0a, 0xac, 0x02, ...long) // field 1, length 300
    expect(protobufField(message, 1)?.length).toBe(300)
  })

  it("throws for what isn't a message", () => {
    expect(() => protobufField(bytes(0x0a, 5, 1, 2), 1)).toThrow() // length past the end
    expect(() => protobufField(bytes(0x08, 0x80), 1)).toThrow() // varint cut short
    expect(() => protobufField(bytes(0x11, 1, 2), 1)).toThrow() // fixed64 cut short
    expect(() => protobufField(bytes(0x1d, 1, 2), 1)).toThrow() // fixed32 cut short
    expect(() => protobufField(bytes(0x0a), 1)).toThrow() // no length
    expect(() => protobufField(bytes(0x0b), 1)).toThrow() // a group
    expect(() => protobufField(bytes(0x08, ...new Array(10).fill(0x80), 1), 1)).toThrow() // varint too long
  })
})

describe("isNarration", () => {
  it("holds for a narration signature on a block with text", () => {
    for (const s of NARRATION_SIGNATURES) expect(isNarration(s, "Placeholder summary of the prose.")).toBe(true)
    expect(isNarration(signature(utf8("narration")), "text")).toBe(true)
  })

  it("fails closed: ordinary thinking, no text, no signature or a broken one", () => {
    for (const s of THINKING_SIGNATURES) expect(isNarration(s, "Placeholder thinking.")).toBe(false)
    expect(isNarration(NARRATION_SIGNATURES[0], "")).toBe(false)
    expect(isNarration(NARRATION_SIGNATURES[0], " \n ")).toBe(false)
    for (const s of [undefined, null, 42, "", "s", "!!!", NARRATION_SIGNATURES[0].slice(0, 200)]) {
      expect(isNarration(s, "text")).toBe(false)
    }
    expect(isNarration(signature(utf8("narrations")), "text")).toBe(false)
    // The kind elsewhere than field 2 > 1 > 8.
    expect(isNarration(base64(ld(2, ld(1, ld(7, utf8("narration"))))), "text")).toBe(false)
    expect(isNarration(base64(ld(1, ld(1, ld(8, utf8("narration"))))), "text")).toBe(false)
  })
})
