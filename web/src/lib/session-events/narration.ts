// Tells a narration summary from ordinary thinking. Between tool calls the
// API may replace Claude's prose with a summary of it, sent as a thinking
// block; the block's signature says which it is. The signature is base64
// of a protobuf message: its field 2, inside that field 1, inside that
// field 8 is the kind as a UTF-8 string, "narration" for a summary (as the
// VS Code extension reads it). Anything that doesn't decode is thinking.

/** The kind a narration summary's signature names. */
const NARRATION = "narration"

const WIRE_VARINT = 0
const WIRE_FIXED64 = 1
const WIRE_LENGTH_DELIMITED = 2
const WIRE_FIXED32 = 5

class Malformed extends Error {}

/** A varint at `pos`: its value and where the next thing starts. */
function readVarint(bytes: Uint8Array, pos: number): [value: number, next: number] {
  let value = 0
  let scale = 1
  for (let i = 0; i < 10; i++) {
    if (pos >= bytes.length) throw new Malformed()
    const byte = bytes[pos++]
    value += (byte & 0x7f) * scale
    if ((byte & 0x80) === 0) return [value, pos]
    scale *= 128
  }
  throw new Malformed()
}

/** Where `length` bytes from `pos` end; they must be there. */
function skip(bytes: Uint8Array, pos: number, length: number): number {
  if (pos + length > bytes.length) throw new Malformed()
  return pos + length
}

/**
 * The bytes of the length-delimited field `field` of the protobuf message
 * in `bytes` (the last one, when it repeats), or undefined when there is
 * none. Throws Malformed for bytes that aren't a message.
 */
export function protobufField(bytes: Uint8Array, field: number): Uint8Array | undefined {
  let found: Uint8Array | undefined
  let pos = 0
  while (pos < bytes.length) {
    let key: number
    ;[key, pos] = readVarint(bytes, pos)
    const number = Math.floor(key / 8)
    switch (key % 8) {
      case WIRE_VARINT:
        pos = readVarint(bytes, pos)[1]
        break
      case WIRE_FIXED64:
        pos = skip(bytes, pos, 8)
        break
      case WIRE_FIXED32:
        pos = skip(bytes, pos, 4)
        break
      case WIRE_LENGTH_DELIMITED: {
        let length: number
        ;[length, pos] = readVarint(bytes, pos)
        const end = skip(bytes, pos, length)
        if (number === field) found = bytes.subarray(pos, end)
        pos = end
        break
      }
      default:
        // Groups (3, 4) are long deprecated; nothing else is valid.
        throw new Malformed()
    }
  }
  return found
}

function base64Bytes(text: string): Uint8Array {
  const binary = atob(text)
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
  return bytes
}

/** The kind of block a thinking signature names ("narration", "thinking"), or undefined when it names none. */
export function signatureKind(signature: string): string | undefined {
  try {
    const outer = protobufField(base64Bytes(signature), 2)
    const inner = outer && protobufField(outer, 1)
    const kind = inner && protobufField(inner, 8)
    return kind && new TextDecoder("utf-8", { fatal: true }).decode(kind)
  } catch {
    return undefined
  }
}

/**
 * Whether a thinking block is a narration summary, shown as Claude's prose:
 * its signature says so and it has text. Fails closed: anything else
 * (no signature, one that doesn't decode, no text) is ordinary thinking.
 */
export function isNarration(signature: unknown, text: string): boolean {
  return typeof signature === "string" && signature !== "" && text.trim() !== "" && signatureKind(signature) === NARRATION
}
