/**
 * The element a link within the text points at (`#id`: a footnote and the
 * way back from it), looked for from the link outward, so that of this
 * message is found and not another message's with the same id.
 */
export function inPageTarget(from: Element, href: string): HTMLElement | null {
  let id: string
  try {
    id = decodeURIComponent(href.slice(1))
  } catch {
    return null
  }
  if (id === "") return null
  for (let scope = from.parentElement; scope; scope = scope.parentElement) {
    const found = scope.querySelector<HTMLElement>(`[id="${CSS.escape(id)}"]`)
    if (found) return found
  }
  return null
}

/**
 * Brings `target` to the middle of the box that scrolls it, and scrolls
 * nothing else: `scrollIntoView` would also move every box around it that
 * can be scrolled by script though not by the user (the app's shell, cut
 * with `overflow: hidden`), pushing half the page out of sight.
 */
export function scrollToInPage(target: HTMLElement) {
  for (let box = target.parentElement; box; box = box.parentElement) {
    const overflow = getComputedStyle(box).overflowY
    if (overflow !== "auto" && overflow !== "scroll") continue
    if (box.scrollHeight <= box.clientHeight) continue
    const at = target.getBoundingClientRect()
    const within = box.getBoundingClientRect()
    box.scrollTop += at.top - within.top - (box.clientHeight - at.height) / 2
    return
  }
}
