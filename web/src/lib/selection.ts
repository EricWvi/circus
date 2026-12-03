/**
 * The sessions picked in one of a project page's lists. Picking in the
 * other list starts over there: the two lists never share a selection.
 */
export interface Selection<List extends string> {
  list: List | null
  ids: ReadonlySet<string>
  /** The row a shift-click ranges from: the one toggled last. */
  anchor: string | null
}

export const emptySelection = <List extends string>(): Selection<List> => ({ list: null, ids: new Set(), anchor: null })

/**
 * Toggles `id` in `list`, whose rows are `order` (as shown). With `range`
 * (a shift-click), every row from the anchor to `id` is selected instead.
 * Rows no longer shown leave the selection.
 */
export function toggleSelection<List extends string>(
  selection: Selection<List>,
  list: List,
  id: string,
  order: readonly string[],
  range: boolean,
): Selection<List> {
  const same = selection.list === list
  const shown = new Set(order)
  const ids = new Set(same ? [...selection.ids].filter((x) => shown.has(x)) : [])
  const from = same && selection.anchor !== null ? order.indexOf(selection.anchor) : -1
  const to = order.indexOf(id)
  if (range && from >= 0 && to >= 0) {
    for (const x of order.slice(Math.min(from, to), Math.max(from, to) + 1)) ids.add(x)
  } else if (ids.has(id)) ids.delete(id)
  else ids.add(id)
  return ids.size === 0 ? emptySelection() : { list, ids, anchor: id }
}

/** Every row of `list` selected. */
export function selectAll<List extends string>(list: List, order: readonly string[]): Selection<List> {
  return order.length === 0 ? emptySelection() : { list, ids: new Set(order), anchor: null }
}

/** The rows of `list` that are selected, in the order shown. */
export function selectedIn<List extends string>(
  selection: Selection<List>,
  list: List,
  order: readonly string[],
): string[] {
  return selection.list === list ? order.filter((id) => selection.ids.has(id)) : []
}

/** The selection without `removed`. */
export function deselect<List extends string>(selection: Selection<List>, removed: readonly string[]): Selection<List> {
  const gone = new Set(removed)
  const ids = new Set([...selection.ids].filter((id) => !gone.has(id)))
  if (ids.size === 0) return emptySelection()
  return { ...selection, ids, anchor: selection.anchor !== null && gone.has(selection.anchor) ? null : selection.anchor }
}
