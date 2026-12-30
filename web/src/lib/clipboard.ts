// Copying text where the Clipboard API may be missing (a page not served
// over https): the browser's copy command on a hidden field first, which
// works without a secure context, then the Clipboard API. A terminal's
// copy and the Files tab's menu share it.

/** The browser's copy command on `text` in a hidden field; focus (and the selection it had) goes back after. */
function copyByCommand(text: string): boolean {
  const doc = document
  const active = doc.activeElement instanceof HTMLElement ? doc.activeElement : null
  const field = doc.createElement("textarea")
  field.value = text
  field.setAttribute("readonly", "")
  field.setAttribute("aria-hidden", "true")
  // Out of sight, and nothing scrolls to it.
  field.style.cssText = "position:fixed;top:0;left:0;width:1px;height:1px;opacity:0;pointer-events:none"
  doc.body.appendChild(field)
  let copied = false
  try {
    field.focus({ preventScroll: true })
    field.select()
    copied = typeof doc.execCommand === "function" && doc.execCommand("copy")
  } catch {
    copied = false
  } finally {
    field.remove()
    active?.focus({ preventScroll: true })
  }
  return copied
}

/** Copies `text` to the clipboard; resolves whether it got there. */
export async function copyText(text: string): Promise<boolean> {
  if (copyByCommand(text)) return true
  try {
    if (!navigator.clipboard) return false
    await navigator.clipboard.writeText(text)
    return true
  } catch {
    return false
  }
}
