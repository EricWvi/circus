// Taking a file off a session's device: Download (the browser fetches the
// files' download route) and Save as attachment
// (SaveSessionFileAsAttachment), from a file tab's header and a file's
// menu in the Files tab. A device sends one file at a time, so one save
// per device runs; while it does, Save and Download of that device's files
// are disabled, their tooltips say why. What runs is kept here, outside
// the components: a save goes on, and is told of by a notice, after its
// tab was switched away from or closed. A reload forgets it.

import { useQueryClient } from "@tanstack/react-query"
import { useSyncExternalStore } from "react"
import { useLocation, useNavigate } from "react-router"

import { useClient } from "@/api/context"
import { isApiError, serverMessage } from "@/api/errors"
import { invalidateSessionAttachments } from "@/api/library-hooks"
import { fileName, SESSION_FILE_REASONS as R } from "@/api/session-files"
import { attachmentsOpenerOf } from "@/components/library/tab-panel-context"
import { useShowNotice } from "@/components/notice-context"
import { i18n } from "@/i18n/i18n"
import { attachmentLimitText } from "@/lib/library-text"
import { loadPanel, openAttachments, savePanel } from "@/lib/tab-panel"
import { sessionTitle } from "@/lib/title"

import { useSessionFilesInfo, type FilesBlocker } from "./files-info"
import { filesErrorText, unavailableBy } from "./files-text"

/** A save that runs: the file, by its path as a file's tab keeps it. */
export interface FileSave {
  sessionId: string
  path: string
}

/** The saves that run, by device. */
const saves = new Map<string, FileSave>()
const listeners = new Set<() => void>()

function subscribe(listener: () => void) {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

function setSave(device: string, save: FileSave | null) {
  if (save) saves.set(device, save)
  else saves.delete(device)
  for (const listener of listeners) listener()
}

/** The save running on `device`, if one does. */
export const saveOn = (device: string): FileSave | null => saves.get(device) ?? null

/** Forgets every save, for tests (what they started still settles, telling no one). */
export function resetFileSaves() {
  saves.clear()
  for (const listener of listeners) listener()
}

/** The most characters of a session's title a notice names it by. */
export const NOTICE_TITLE_MAX = 40

/** A session's title as a notice names it: cut with an ellipsis past `NOTICE_TITLE_MAX` characters. */
export function noticeTitle(title: string): string {
  const chars = [...sessionTitle(title)]
  return chars.length <= NOTICE_TITLE_MAX ? chars.join("") : `${chars.slice(0, NOTICE_TITLE_MAX - 1).join("").trimEnd()}…`
}

/** Why the files can't be reached now: one sentence per reason, about the files alone. */
const blockedText = (blocker: FilesBlocker) => i18n.t(`files.take.blocked.${blocker}`)

/**
 * Why a save failed, in the UI's words: the save's own reasons, the files
 * out of reach, an attachment's limits (as an upload says them), else as a
 * read of the file says it.
 */
export function saveFailureText(error: unknown): string {
  if (isApiError(error)) {
    switch (error.reason) {
      case R.tooLarge:
        return i18n.t("files.take.reasons.tooLarge")
      case R.changed:
        return i18n.t("files.take.reasons.changed")
      case R.busy:
        return i18n.t("files.take.reasons.busy")
      case R.notRegular:
        return i18n.t("files.take.reasons.notRegular")
    }
    const out = unavailableBy(error)
    if (out === "unreachable") return i18n.t("errors.unreachable")
    if (out) return blockedText(out)
    const limit = attachmentLimitText(error)
    if (limit) return limit
  }
  return filesErrorText(error)
}

/** What a file's Download and Save are, for its tab's header and its menu. */
export interface FileTake {
  /** The download route's URL (an `<a download>`'s). */
  downloadUrl: string
  /** Why Download is disabled now; null when it isn't. */
  downloadBlocked: string | null
  /** Why Save is disabled now (its own save running, too); null when it isn't. */
  saveBlocked: string | null
  /** This file's save runs. */
  saving: boolean
  /** Saves the file as a new attachment of the session (nothing while `saveBlocked`). */
  save: () => void
}

/**
 * Download and Save for the file at `path` of the page's session; null
 * where the page has no session files. `gone`: the file isn't there (its
 * tab read that).
 */
export function useFileTake(path: string, gone = false): FileTake | null {
  const info = useSessionFilesInfo()
  const client = useClient()
  const queryClient = useQueryClient()
  const showNotice = useShowNotice()
  const navigate = useNavigate()
  const page = useLocation().pathname
  const device = info?.device ?? null
  const running = useSyncExternalStore(subscribe, () => (device === null ? null : saveOn(device)))
  if (!info || device === null) return null
  const { sessionId, title } = info
  const saving = running !== null && running.sessionId === sessionId && running.path === path
  const reach = info.blocker ? blockedText(info.blocker) : gone ? i18n.t("files.take.gone") : null
  const downloadBlocked = reach ?? (running ? i18n.t("files.take.busy") : null)
  const saveBlocked = reach ?? (saving ? i18n.t("files.take.saving") : running ? i18n.t("files.take.busy") : null)
  const name = fileName(path)

  const save = () => {
    if (saveBlocked !== null || saveOn(device)) return
    const mine: FileSave = { sessionId, path }
    setSave(device, mine)
    const settle = () => {
      if (saves.get(device) === mine) setSave(device, null)
    }
    client.sessionFiles.saveAsAttachment({ sessionId, path }).then(
      (saved) => {
        settle()
        invalidateSessionAttachments(queryClient, sessionId)
        showNotice({
          content: () => ({
            // The session named: the notice may be read on another session's page.
            text: i18n.t("files.take.saved", { name: saved.name || name, session: noticeTitle(title) }),
            done: true,
            action: {
              label: i18n.t("files.take.showAttachments"),
              run: () => {
                const open = attachmentsOpenerOf(sessionId)
                if (open) return open()
                // The page shows another session now: its panel opens there with the attachments.
                savePanel(sessionId, openAttachments(loadPanel(sessionId)))
                void navigate(page)
              },
            },
          }),
        })
      },
      (error: unknown) => {
        settle()
        const message = serverMessage(error)
        showNotice({
          content: () => ({
            text: i18n.t("files.take.saveFailed", { name }),
            details: [{ text: saveFailureText(error) }, ...(message ? [{ code: message, devOnly: true }] : [])],
          }),
        })
      },
    )
  }

  return { downloadUrl: client.sessionFiles.downloadUrl(sessionId, path), downloadBlocked, saveBlocked, saving, save }
}
