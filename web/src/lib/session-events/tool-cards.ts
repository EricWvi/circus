// Whether tool cards, thinking blocks and tool groups are open. Pure: the
// reader's choices are kept per event (or group) id, and the rules below
// turn them into what is shown, so nothing has to run when a turn ends.
//
// - While a turn runs, its tool cards are open and its thinking closed,
//   unless the reader chose otherwise.
// - Once it ended, its tool calls are grouped (`tool-groups.ts`) and the
//   groups are closed, and so is everything in them. Only the group of the
//   card whose preview was opened last while the turn ran stays open, and
//   that card keeps the state it had; the rest of its group closes.
// - Choices made after the turn ended are kept as they are: nothing closes
//   on its own any more.

import type { RowPlace, ToolGroupItem } from "./tool-groups"

export interface ToolCardsState {
  /** What the reader opened or closed while the item's turn ran, by event id. */
  readonly live: ReadonlyMap<string, boolean>
  /** What the reader opened or closed after the item's turn ended, by event id. */
  readonly ended: ReadonlyMap<string, boolean>
  /** What the reader opened or closed of the groups, by group id. */
  readonly groups: ReadonlyMap<string, boolean>
  /** For each turn, the card whose preview was opened last while it ran. */
  readonly kept: ReadonlySet<string>
}

export const emptyToolCards: ToolCardsState = {
  live: new Map(),
  ended: new Map(),
  groups: new Map(),
  kept: new Set(),
}

type Item = Pick<ToolGroupItem, "id" | "kind">

/** Open by default while its turn runs: a tool card is, thinking isn't. */
const liveOpen = (s: ToolCardsState, item: Item) => s.live.get(item.id) ?? item.kind === "tool_call"

/** Whether an item is open; `live`: its turn runs (it isn't in a group). */
export function itemOpen(s: ToolCardsState, item: Item, live: boolean): boolean {
  if (live) return liveOpen(s, item)
  return s.ended.get(item.id) ?? (s.kept.has(item.id) && liveOpen(s, item))
}

/** Whether a group is open: closed, unless it holds the card kept for its turn. */
export function groupOpen(s: ToolCardsState, group: { id: string; items: readonly Item[] }): boolean {
  return s.groups.get(group.id) ?? group.items.some((item) => s.kept.has(item.id))
}

const withEntry = <K, V>(map: ReadonlyMap<K, V>, key: K, value: V) => new Map(map).set(key, value)

/** The reader opened or closed an item; `live`: its turn runs. */
export function setItemOpen(s: ToolCardsState, id: string, open: boolean, live: boolean): ToolCardsState {
  return live ? { ...s, live: withEntry(s.live, id, open) } : { ...s, ended: withEntry(s.ended, id, open) }
}

export function setGroupOpen(s: ToolCardsState, id: string, open: boolean): ToolCardsState {
  return { ...s, groups: withEntry(s.groups, id, open) }
}

/**
 * The reader opened a card's preview. While the card's turn runs, the card
 * becomes the one its turn keeps open when it ends; afterwards it changes
 * nothing.
 */
export function previewOpened(s: ToolCardsState, id: string, openTurn: ReadonlySet<string> | null): ToolCardsState {
  if (!openTurn?.has(id)) return s
  const kept = new Set([...s.kept].filter((k) => !openTurn.has(k)))
  kept.add(id)
  return { ...s, kept }
}

/**
 * Opens what it takes to see an event's card, wherever it is (`placeOf`):
 * its group and, unless it is the group's only card (always open), the
 * card in it; or the card itself.
 */
export function cardShown(s: ToolCardsState, id: string, place: RowPlace): ToolCardsState {
  if (place.group === null) return setItemOpen(s, id, true, place.live)
  const opened = setGroupOpen(s, place.group, true)
  return place.single ? opened : setItemOpen(opened, id, true, false)
}
