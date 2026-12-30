// What the Files tab's menus copy and insert (an entry's paths), and how
// the keyboard opens one (see `file-menu.tsx`).

/**
 * The choices of an entry's menu that run once it has closed: a file's
 * Save as attachment, a directory's Open in terminal (its Download is a
 * link, which the browser follows as it is chosen).
 */
export type FileMenuAction = "copyPath" | "copyRelativePath" | "insertPath" | "save" | "openInTerminal"

/**
 * An entry's absolute path on the device: the working directory's (`root`)
 * joined with its path in the tree (`.` the working directory itself), as
 * the tree reaches it (through a link out too: the path the link's name
 * gives, which the device resolves as the tree did).
 */
export function absolutePathOf(root: string, path: string): string {
  if (path === "." || path === "") return root
  return root.endsWith("/") ? `${root}${path}` : `${root}/${path}`
}

/** Marks the `contextmenu` event `openFileMenu` sends: the menu was opened by the keyboard. */
export const FROM_KEYBOARD = "circusFromKeyboard"

/**
 * Opens the menu of `element` (an entry, or what holds focus for it) from
 * the keyboard, under it, as a right click there would; marked as the
 * keyboard's (`FROM_KEYBOARD`), so focus goes back to the entry after it.
 */
export function openFileMenu(element: HTMLElement) {
  const box = element.getBoundingClientRect()
  const event = new MouseEvent("contextmenu", { bubbles: true, cancelable: true, button: 2, clientX: box.left, clientY: box.bottom })
  Object.defineProperty(event, FROM_KEYBOARD, { value: true })
  element.dispatchEvent(event)
}

/** Whether a `contextmenu` event was `openFileMenu`'s (the keyboard's), not a pointer's. */
export const isKeyboardMenu = (event: Event) => (event as Event & Record<string, unknown>)[FROM_KEYBOARD] === true

/** Whether a key opens a menu: the context-menu key, or Shift+F10. */
export const isMenuKey = (event: { key: string; shiftKey: boolean; ctrlKey: boolean; altKey: boolean; metaKey: boolean }) =>
  event.key === "ContextMenu" || (event.key === "F10" && event.shiftKey && !event.ctrlKey && !event.altKey && !event.metaKey)
