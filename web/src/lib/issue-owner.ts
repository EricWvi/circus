// Owner changes in an issue's timeline: what each one was.

import type { IssueOwnerChange } from "@/api/types"

/** What an owner change was: a handover, a takeover (of an owned or unowned issue), or a release. */
export type OwnerChangeKind = "handover" | "takeover" | "takeoverUnowned" | "release"

/**
 * Reads an owner change: no new owner is a release; the acting session
 * becoming the owner a takeover (of an unowned issue when it had none); any
 * other new owner a handover.
 */
export function ownerChangeKind(actingSessionId: string, change: IssueOwnerChange): OwnerChangeKind {
  if (change.newOwnerSessionId === "" && change.newOwnerSessionName === "") return "release"
  if (change.newOwnerSessionId === actingSessionId) {
    return change.previousOwnerSessionId === "" && change.previousOwnerSessionName === "" ? "takeoverUnowned" : "takeover"
  }
  return "handover"
}
