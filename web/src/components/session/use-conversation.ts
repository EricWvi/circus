import { useMemo } from "react"

import type { SessionDetails } from "@/api/types"
import { useDeveloperMode } from "@/hooks/use-developer-mode"
import { conversationRows, type ConversationRow } from "@/lib/session-events/tool-groups"
import type { Transcript } from "@/lib/session-events/transcript"
import { turnRunning } from "@/lib/session-state"
import { developerOnlyRow } from "@/lib/turn-errors"
import type { SessionEvent } from "@/lib/types"

/** What a session's conversation shows, as `SessionConversation` lays it out. */
export interface ConversationModel {
  /** The events shown, in order. */
  events: readonly SessionEvent[]
  /** A turn runs, as the view shows it. */
  busy: boolean
  /** The running turn's events, while one runs. */
  openTurn: ReadonlySet<string> | null
  rows: ConversationRow[]
}

/**
 * The rows of a session's conversation from its events (`all`: the
 * transcript's, with the messages on their way for a session the user
 * sends to): the running turn's tool calls one by one, open; those of
 * turns that ended in groups, closed (see tool-groups.ts and
 * tool-cards.ts). A turn whose end never reached the stream ends when the
 * server says so.
 */
export function useConversation(
  session: SessionDetails,
  transcript: Transcript,
  all: readonly SessionEvent[],
): ConversationModel {
  const developerMode = useDeveloperMode()
  const events = useMemo(() => {
    // How the folder was made ready, and a turn's further failure lines, are details for developer mode.
    // Where a session became read-only shows no row: the notice in the composer's place says it.
    const rows = all.filter((e) => e.kind !== "session_read_only")
    return developerMode ? rows : rows.filter((e) => !developerOnlyRow(e))
  }, [all, developerMode])
  const busy = turnRunning(transcript, session)
  const openTurn = busy ? transcript.openTurnEvents : null
  const rows = useMemo(() => conversationRows(events, openTurn), [events, openTurn])
  return { events, busy, openTurn, rows }
}
