// Values of LibraryItem.Kind in the worker link protocol.
export const LIBRARY_FILE = 1;
export const LIBRARY_FOLDER = 2;

export const MAX_PATH_BYTES = 1024;
export const UPLOAD_TOOL = "mcp__circus__library_upload";
export const READ_TOOLS = ["mcp__circus__library_list", "mcp__circus__library_read"];

export function libraryId(value: string): string {
  const prefix = "lib_";
  const suffix = value.slice(prefix.length);
  if (value.length > 128 || !value.startsWith(prefix) || !suffix || /[^A-Za-z0-9_-]/.test(suffix)) {
    throw new Error(`Invalid Library ID: ${JSON.stringify(value.slice(0, 128))}.`);
  }
  return value;
}

export function libraryName(name: string): string {
  if (!name || !name.isWellFormed() || Buffer.byteLength(name) > 255 || /[\/\p{Cc}]/u.test(name)) {
    throw new Error(`Invalid Library name: ${JSON.stringify(name.slice(0, 255))}. Use 1–255 UTF-8 bytes without slashes or control characters.`);
  }
  return name;
}

export function libraryPath(path: string): string {
  if (Buffer.byteLength(path) > MAX_PATH_BYTES) throw new Error("A Library path exceeds 1024 UTF-8 bytes.");
  for (const segment of path.split("/")) {
    libraryName(segment);
    if (segment === "." || segment === "..") throw new Error("Use a relative Library path without '.' or '..' segments.");
  }
  return path;
}

export function libraryLink(id: string, name: string, path?: string): string {
  const segments = path?.split("/").map((segment) => encodeURIComponent(segment).replace(/[!'()*]/g,
    (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`));
  const label = name.replace(/[\\[\]]/g, "\\$&");
  return `[${label}](circus://library/${id}${segments ? "/" + segments.join("/") : ""})`;
}

export function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
