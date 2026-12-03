// A composer's attachments: files picked, dropped on the composer or
// pasted into it (images) upload as new Library items; Library items are
// chosen in a dialog. The parts that show them are in
// `components/session/composer-attachments.tsx`.

import { useId, useRef, useState, type ClipboardEvent, type DragEvent, type ReactNode } from "react"
import { useTranslation } from "react-i18next"

import { LibraryPickerDialog } from "@/components/library/library-picker-dialog"
import { i18n } from "@/i18n/i18n"
import { carriesFiles, readDroppedFile, takeDropped } from "@/lib/dropped-files"
import {
  pastedImageExtension,
  pastedImageTime,
  type AttachedFile,
  type AttachmentView,
  type ComposerAttachments,
} from "@/state/composer-attachments"
import { useComposerAttachments } from "@/state/library-uploads-context"

/** A short note under the chips: why something wasn't attached. */
export type Note = "limit" | "folder" | "unreadable"

/** Everything a composer needs for its attachments; null where the tab keeps no uploads. */
export interface ComposerFiles {
  views: AttachmentView[]
  store: ComposerAttachments
  key: string
  note: Note | null
  dismissNote: () => void
  /** Why the message can't be sent yet because of its attachments; null when it can. */
  sendBlocked: string | null
  /** Over the composer: dropping attaches. */
  dragging: boolean
  addFiles: (files: AttachedFile[]) => void
  /** Props for the area files are dropped on. */
  dropTarget: {
    onDragEnterCapture: (e: DragEvent) => void
    onDragOverCapture: (e: DragEvent) => void
    onDragLeaveCapture: (e: DragEvent) => void
    onDropCapture: (e: DragEvent) => void
  }
  /** The text field's paste handler: images become attachments, text pastes as usual. */
  onPaste: (e: ClipboardEvent<HTMLTextAreaElement>) => void
  /** The hidden file input and the Library dialog; render once. */
  hidden: ReactNode
  pickFiles: () => void
  chooseFromLibrary: () => void
}

/**
 * The attachments of the composer with draft key `draftKey` (one of its
 * own when null).
 */
export function useComposerFiles(draftKey: string | null): ComposerFiles | null {
  const { t } = useTranslation()
  const ownKey = useId()
  const key = draftKey ?? `composer:${ownKey}`
  const attachments = useComposerAttachments(key)
  const [note, setNote] = useState<Note | null>(null)
  const [choosing, setChoosing] = useState(false)
  const input = useRef<HTMLInputElement>(null)
  // Drag events fire for each child entered and left: count them.
  const depth = useRef(0)
  const [dragging, setDragging] = useState(false)
  if (!attachments) return null
  const { views, store } = attachments

  const addFiles = (files: AttachedFile[], folders = 0, unreadable = 0) => {
    const added = files.length === 0 ? 0 : store.addFiles(key, files)
    if (added < files.length) setNote("limit")
    else if (folders > 0) setNote("folder")
    else if (unreadable > 0) setNote("unreadable")
    else setNote(null)
  }

  const uploading = views.some((v) => v.state === "uploading")
  const failed = views.some((v) => v.state === "failed" || v.state === "rejected")
  const sendBlocked = uploading
    ? t("session.attachments.sendWaiting")
    : failed
      ? t("session.attachments.sendFailed")
      : null

  const endDrag = () => {
    depth.current = 0
    setDragging(false)
  }

  return {
    views,
    store,
    key,
    note,
    dismissNote: () => setNote(null),
    sendBlocked,
    dragging,
    addFiles: (files) => addFiles(files),
    dropTarget: {
      onDragEnterCapture: (e) => {
        if (!carriesFiles(e.dataTransfer)) return
        e.preventDefault()
        depth.current++
        setDragging(true)
      },
      onDragOverCapture: (e) => {
        if (!carriesFiles(e.dataTransfer)) return
        // The prompt input's own drop handling keeps out: these are attachments.
        e.preventDefault()
        e.stopPropagation()
        e.dataTransfer.dropEffect = "copy"
      },
      onDragLeaveCapture: () => {
        depth.current = Math.max(0, depth.current - 1)
        if (depth.current === 0) setDragging(false)
      },
      onDropCapture: (e) => {
        if (!carriesFiles(e.dataTransfer)) return
        e.preventDefault()
        e.stopPropagation()
        endDrag()
        const dropped = takeDropped(e.dataTransfer)
        const folders = dropped.filter((d) => d.kind === "folder").length
        void (async () => {
          const files: File[] = []
          let unreadable = 0
          for (const d of dropped) {
            if (d.kind !== "file") continue
            const file = await readDroppedFile(d.source)
            if (file) files.push(file)
            else unreadable++
          }
          addFiles(files, folders, unreadable)
        })()
      },
    },
    onPaste: (e) => {
      const images: AttachedFile[] = []
      for (const item of Array.from(e.clipboardData?.items ?? [])) {
        if (item.kind !== "file" || !item.type.startsWith("image/")) continue
        const file = item.getAsFile()
        if (!file) continue
        const name = `${i18n.t("session.attachments.pastedImage", { time: pastedImageTime(new Date()) })}${pastedImageExtension(file.type)}`
        images.push({ file, name })
      }
      // Without images it pastes as usual (text only: messages carry no inline files).
      if (images.length === 0) return
      e.preventDefault()
      addFiles(images)
    },
    hidden: (
      <>
        <input
          ref={input}
          type="file"
          multiple
          hidden
          data-attach-input
          onChange={(e) => {
            const picked = Array.from(e.currentTarget.files ?? [])
            // Picking the same files again fires a change too.
            e.currentTarget.value = ""
            if (picked.length > 0) addFiles(picked)
          }}
        />
        <LibraryPickerDialog
          open={choosing}
          onOpenChange={setChoosing}
          attached={(target) => store.has(key, target)}
          room={store.room(key)}
          onPick={(ref, kind) => {
            const added = store.addRefs(key, [{ ref, kind }])
            setNote(added === 0 && store.room(key) === 0 ? "limit" : null)
          }}
        />
      </>
    ),
    pickFiles: () => input.current?.click(),
    chooseFromLibrary: () => setChoosing(true),
  }
}

