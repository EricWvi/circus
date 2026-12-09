import { RPC_MESSAGE_BYTES } from "./endpoint.js";

type RpcId = string | number | bigint;

export interface RpcFrame {
  bytes: Buffer;
  id?: RpcId | null;
  method?: string;
  error: boolean;
}

const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

function endOfString(bytes: Buffer, start: number): number {
  for (let i = start + 1; i < bytes.length; i++) {
    if (bytes[i] === 0x5c) i++;
    else if (bytes[i] === 0x22) return i + 1;
  }
  return bytes.length;
}

// Locate the top-level ID token in already validated JSON. Rewriting just
// this token preserves unknown fields and large JSON numbers verbatim.
function idSpan(bytes: Buffer): [number, number] {
  let depth = 0;
  let span: [number, number] | undefined;
  for (let i = 0; i < bytes.length; i++) {
    const char = bytes[i];
    if (char === 0x7b || char === 0x5b) depth++;
    else if (char === 0x7d || char === 0x5d) depth--;
    else if (char === 0x22) {
      const end = endOfString(bytes, i);
      if (depth === 1 && end - i <= 14 && /^"(?:i|\\u0069)(?:d|\\u0064)"$/.test(bytes.toString("ascii", i, end))) {
        let begin = end;
        while (bytes[begin] === 0x20 || bytes[begin] === 0x09) begin++;
        if (bytes[begin] === 0x3a) {
          do { begin++; } while (bytes[begin] === 0x20 || bytes[begin] === 0x09);
          let endId = begin;
          if (bytes[begin] === 0x22) endId = endOfString(bytes, begin);
          else while (endId < bytes.length && ![0x20, 0x09, 0x2c, 0x7d].includes(bytes[endId])) endId++;
          span = [begin, endId];
        }
      }
      i = end - 1;
    }
  }
  if (!span) throw new Error("Missing JSON-RPC ID");
  return span;
}

export function parseRpc(bytes: Buffer): RpcFrame | undefined {
  if (bytes.includes(10) || bytes.includes(13)) return;
  try {
    const value: unknown = JSON.parse(utf8.decode(bytes));
    if (!value || typeof value !== "object" || Array.isArray(value)) return;
    const { id, method, jsonrpc } = value as Record<string, unknown>;
    if (jsonrpc !== undefined && jsonrpc !== "2.0") return;
    const error = Object.hasOwn(value, "error");
    const result = Object.hasOwn(value, "result");
    if (method !== undefined && typeof method !== "string") return;
    if (method === undefined ? !Object.hasOwn(value, "id") || error === result : error || result) return;
    if (id == null || typeof id === "string") return { bytes, id, method, error };
    if (typeof id !== "number" || !Number.isInteger(id)) return;
    if (Number.isSafeInteger(id)) return { bytes, id, method, error };
    const raw = bytes.toString("ascii", ...idSpan(bytes));
    if (!/^-?\d{1,19}$/.test(raw)) return;
    const exact = BigInt(raw);
    if (BigInt.asIntN(64, exact) === exact) return { bytes, id: exact, method, error };
  } catch { /* Malformed UTF-8 or JSON. */ }
}

export function encodeId(id: RpcId): string {
  return typeof id === "bigint" ? String(id) : JSON.stringify(id);
}

export function withRpcId(frame: RpcFrame, id: RpcId): Buffer | undefined {
  if (frame.id === id) return frame.bytes;
  const [start, end] = idSpan(frame.bytes);
  const encoded = encodeId(id);
  const length = Buffer.byteLength(encoded);
  const size = frame.bytes.length - (end - start) + length;
  if (size > RPC_MESSAGE_BYTES) return;
  const bytes = Buffer.allocUnsafeSlow(size);
  frame.bytes.copy(bytes, 0, 0, start);
  bytes.write(encoded, start, length);
  frame.bytes.copy(bytes, start + length, end);
  return bytes;
}
