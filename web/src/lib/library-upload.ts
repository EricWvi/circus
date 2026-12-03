// The agent's upload to the Library, as its approval names it.

/** The agent's tool that uploads a file or folder of the device to the Library. */
export const LIBRARY_UPLOAD_TOOL = "mcp__circus__library_upload"

/** What an upload approval names, from its `display` (compact JSON). */
export interface UploadDisplay {
  /** Absolute, on the device; cut in the middle with "…" when it was too long. */
  path: string
  kind: "file" | "folder"
  files: number
  bytes: number
  /** The new item's name. */
  name: string
}

/** An upload approval's display, checked; null when it isn't the JSON the worker writes. */
export function parseUploadDisplay(display: string): UploadDisplay | null {
  let value: unknown
  try {
    value = JSON.parse(display)
  } catch {
    return null
  }
  if (typeof value !== "object" || value === null) return null
  const v = value as Record<string, unknown>
  const count = (n: unknown) => typeof n === "number" && Number.isSafeInteger(n) && n >= 0
  if (
    typeof v.path !== "string" ||
    v.path === "" ||
    (v.kind !== "file" && v.kind !== "folder") ||
    !count(v.files) ||
    !count(v.bytes) ||
    typeof v.name !== "string" ||
    v.name === ""
  ) {
    return null
  }
  return { path: v.path, kind: v.kind, files: v.files as number, bytes: v.bytes as number, name: v.name }
}
