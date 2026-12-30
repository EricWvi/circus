// How the find box's count gives way in a narrow box (see `FindCount` in
// `find-box.tsx`).

/** The field's width, natural (`w-44`) and at the least (`min-w-28`, 7rem), at a rem of 16px. */
export const FIELD = { natural: 176, least: 112 }

/**
 * How wide the count's room is, from the room the field and the count
 * share (`shared`) and the count's two forms' widths: the whole count
 * while the field keeps its natural width; then the count gives way, down
 * to the compact form; then the field, down to 7rem; then the count again,
 * cut off, down to nothing. It depends on the box's width and the forms'
 * only, never on the numbers shown.
 */
export function countRoom(shared: number, full: number, compact: number, field = FIELD): { width: number; form: "full" | "compact" } {
  if (shared >= field.natural + full) return { width: full, form: "full" }
  if (shared >= field.natural + compact) return { width: shared - field.natural, form: "compact" }
  if (shared >= field.least + compact) return { width: compact, form: "compact" }
  return { width: Math.max(0, shared - field.least), form: "compact" }
}
