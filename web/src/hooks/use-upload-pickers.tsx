import { useRef } from "react"

import { useShowNotice } from "@/components/notice-context"
import { i18n } from "@/i18n/i18n"
import {
  foldersFromInput,
  readDroppedFile,
  readFolder,
  type DroppedEntry,
  type PickedUpload,
} from "@/lib/dropped-files"
import { MAX_FOLDER_FILES } from "@/lib/library"
import { useLibraryUploads } from "@/state/library-uploads-context"

/** How many skipped paths a notice lists. */
const SHOWN_SKIPPED = 5

/** Starts the uploads of what was picked or dropped: each file an item, each folder one item. */
export function useStartUploads() {
  const uploads = useLibraryUploads()
  return (picked: readonly PickedUpload[]) => {
    const files = picked.flatMap((p) => (p.kind === "file" ? [p.file] : []))
    if (files.length > 0) uploads.addFiles(files)
    for (const p of picked) if (p.kind === "folder") uploads.addFolder(p.name, p.files)
  }
}

/**
 * Uploads what was dropped: each dropped folder's row shows at once and
 * counts its files while they are read (one folder after another); files
 * and folders that can't be read are skipped and named in a notice.
 */
export function useUploadDropped() {
  const uploads = useLibraryUploads()
  const showNotice = useShowNotice()
  return async (dropped: readonly DroppedEntry[]) => {
    const readings = dropped.flatMap((d) =>
      d.kind === "folder" ? [{ entry: d.entry, reading: uploads.startReading(d.entry.name) }] : [],
    )
    const skipped: string[] = []
    const files: File[] = []
    for (const d of dropped) {
      if (d.kind !== "file") continue
      const file = await readDroppedFile(d.source)
      if (file) files.push(file)
      else skipped.push(d.source.name)
    }
    if (files.length > 0) uploads.addFiles(files)
    for (const { entry, reading } of readings) {
      if (!reading) continue
      const read = await readFolder(entry, { limit: MAX_FOLDER_FILES, signal: reading.signal, onCount: reading.count })
      skipped.push(...read.skipped.map((path) => `${entry.name}/${path}`))
      if (read.over) reading.overLimit()
      else reading.finish(read.files)
    }
    if (skipped.length === 0) return
    showNotice({
      content: () => ({
        title: i18n.t("library.upload.skipped", { count: skipped.length }),
        lines: [
          ...skipped.slice(0, SHOWN_SKIPPED).map((text) => ({ text })),
          ...(skipped.length > SHOWN_SKIPPED
            ? [{ text: i18n.t("library.upload.skippedMore", { count: skipped.length - SHOWN_SKIPPED }) }]
            : []),
        ],
      }),
      failure: true,
    })
  }
}

/** What the Upload actions open: the picker for several files, or the one for a folder. */
export interface UploadPickers {
  pickFiles: () => void
  pickFolder: () => void
}

/**
 * The hidden file inputs behind the Upload actions (render `inputs` once),
 * and the actions that open them. What is picked starts uploading.
 */
export function useUploadPickers(): UploadPickers & { inputs: React.ReactNode } {
  const files = useRef<HTMLInputElement>(null)
  const folder = useRef<HTMLInputElement>(null)
  const start = useStartUploads()
  const showNotice = useShowNotice()
  const take = (input: HTMLInputElement, asFolder: boolean) => {
    const picked = Array.from(input.files ?? [])
    // Picking the same files again fires a change too.
    input.value = ""
    if (picked.length === 0) {
      // A folder without files: the picker hands over nothing at all.
      if (asFolder) {
        showNotice({ content: () => ({ title: i18n.t("library.upload.emptyFolder"), lines: [] }), failure: true })
      }
      return
    }
    start(asFolder ? foldersFromInput(picked) : picked.map((file) => ({ kind: "file", file })))
  }
  const inputs = (
    <>
      <input ref={files} type="file" multiple hidden data-upload-input="files" onChange={(e) => take(e.currentTarget, false)} />
      <input
        ref={folder}
        type="file"
        hidden
        data-upload-input="folder"
        // A folder picker; React passes the attribute on as written.
        {...{ webkitdirectory: "" }}
        onChange={(e) => take(e.currentTarget, true)}
      />
    </>
  )
  return {
    inputs,
    pickFiles: () => files.current?.click(),
    pickFolder: () => folder.current?.click(),
  }
}
