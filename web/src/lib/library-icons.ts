import { extensionOf } from "./library-refs"

/** What an item's icon shows: a folder, or a file by its extension's kind. */
export type LibraryIconKind = "folder" | "image" | "archive" | "code" | "text" | "file"

const IMAGE = new Set(["png", "jpg", "jpeg", "gif", "webp", "svg", "avif", "bmp", "ico"])
const ARCHIVE = new Set(["zip", "gz", "tgz", "tar", "bz2", "xz", "7z", "rar", "zst"])
const TEXT = new Set(["md", "markdown", "txt", "log", "csv", "tsv", "rst", "pdf"])
const CODE = new Set([
  "ts", "tsx", "js", "jsx", "mjs", "cjs", "py", "go", "rs", "java", "kt", "swift", "c", "h", "cc", "cpp", "hpp",
  "cs", "rb", "php", "sh", "bash", "zsh", "ps1", "json", "yaml", "yml", "toml", "xml", "html", "css", "scss",
  "sql", "proto", "lua", "dart", "vue", "svelte",
])

/** The icon of a Library item or file of a folder. */
export function libraryIconKind(name: string, kind: "file" | "folder"): LibraryIconKind {
  if (kind === "folder") return "folder"
  const ext = extensionOf(name)
  if (IMAGE.has(ext)) return "image"
  if (ARCHIVE.has(ext)) return "archive"
  if (CODE.has(ext)) return "code"
  if (TEXT.has(ext)) return "text"
  return "file"
}
