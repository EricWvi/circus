import { createContext, useContext } from "react"

/** One line of a notice's details: what happened, the device's own words (in the code font), or both. */
export interface NoticeLine {
  text?: string
  /** Shown apart, in the code font. */
  code?: string
  /** Internal detail (the server's own words): shown only in developer mode. */
  devOnly?: boolean
}

/**
 * What a notice says: one sentence, and the details the notification
 * center shows under it (the reason, the device's own words, one line per
 * device when there are several).
 */
export interface NoticeContent {
  text: string
  details?: NoticeLine[]
  /**
   * A result rather than a problem (a file saved while the user was
   * elsewhere): no warning sign.
   */
  done?: boolean
  /** One thing to do about it ("Show attachments"): a text button after the sentence; it clears the notice. */
  action?: { label: string; run: () => void }
}

/**
 * Something that happened where the page the user is on now didn't show it,
 * raised in this browser (a request that failed): a problem or a result
 * the user needs to know. A success only for what the user started and
 * goes on out of sight, with a way to it (a file saved as an attachment:
 * `done`, `action`). Its text is made when it renders, so it follows the
 * language.
 */
export interface Notice {
  content: () => NoticeContent
}

/**
 * A notice as the notification center keeps it: a server notification or
 * one raised in this browser, worded when it renders.
 */
export interface NoticeEntry {
  /** Unique across both kinds. */
  key: string
  /** By the server's clock. */
  createdAtUnixMs: number
  /** Newer than what the user has seen. */
  unseen: boolean
  content: () => NoticeContent
}

export interface Notices {
  /** Raises a notice: it floats, and stays in the notification center until cleared. */
  show(notice: Notice): void
  /** Everything in the notification center, newest first. */
  entries: readonly NoticeEntry[]
  /** The floating notices, top to bottom (the newest last). */
  floating: readonly NoticeEntry[]
  /** Some entry is newer than what the user has seen. */
  unseen: boolean
  /** How many floating notices have gone by themselves, not closed or acted on: the bell shakes for each. */
  missed: number
  /** A floating notice went by itself: it stays in the center, unseen. */
  unfloat(key: string): void
  /** Clears an entry, wherever it shows. */
  clear(key: string): void
  /** Clears every entry listed (a server notification that arrives meanwhile stays). */
  clearAll(): void
  /** The server's notifications have never been listed: the last try failed. */
  loadFailed: boolean
  /** Whether the notification center is open, and the entry it opened with expanded. */
  center: { open: boolean; expanded: string | null }
  /** Opens the center (everything in it is then seen), with `expand` expanded. */
  openCenter(expand?: string): void
  closeCenter(): void
}

export const NoticeContext = createContext<Notices | null>(null)

/** The notices and the notification center. */
export function useNotices(): Notices {
  const notices = useContext(NoticeContext)
  if (!notices) throw new Error("notices must be used within NoticeProvider")
  return notices
}

/** Raises a notice under the page's title row; it then stays in the notification center. */
export const useShowNotice = (): Notices["show"] => useNotices().show
