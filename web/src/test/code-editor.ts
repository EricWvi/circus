// The code editor (components/code/) in DOM tests, which have no layout or
// real typing: its text is read and changed through CodeMirror, on the
// element with the role `textbox`. An edit takes the way a typed one does,
// so the component's `onChange` hears of it.

import { EditorView } from "@codemirror/view"
import { act } from "@testing-library/react"

import { loadLanguage } from "@/components/code/languages"

/**
 * Makes happy-dom announce the selection as browsers do: only when it is
 * another one, and later, in a task. By itself it does at once whenever the
 * selection is set, in the middle of the update in which CodeMirror sets it.
 */
export function announceSelectionAsBrowsersDo() {
  const dispatch = document.dispatchEvent.bind(document)
  const current = () => {
    const s = document.getSelection()
    return [s?.anchorNode, s?.anchorOffset, s?.focusNode, s?.focusOffset]
  }
  let announced = current()
  document.dispatchEvent = (event) => {
    if (event.type !== "selectionchange") return dispatch(event)
    queueMicrotask(() => {
      const now = current()
      if (now.every((part, i) => part === announced[i])) return
      announced = now
      dispatch(event)
    })
    return true
  }
}

/**
 * Readies a test file for the editor, in a `beforeAll`. Loads it and the
 * shell language, so that an editor rendered later shows at once: fake
 * timers don't wait for an import.
 */
export async function preloadCodeEditor() {
  announceSelectionAsBrowsersDo()
  await Promise.all([import("@/components/code/code-editor-view"), loadLanguage("shell")])
}

export function editorView(element: HTMLElement): EditorView {
  const view = EditorView.findFromDOM(element)
  if (!view) throw new Error("not a code editor")
  return view
}

export const editorText = (element: HTMLElement) => editorView(element).state.doc.toString()
export const editorReadOnly = (element: HTMLElement) => editorView(element).state.readOnly

/** Replaces the whole text, as selecting it all and typing would. */
export function editEditor(element: HTMLElement, text: string) {
  const view = editorView(element)
  if (view.state.readOnly) throw new Error("the code editor is read-only")
  act(() => {
    view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: text }, userEvent: "input.type" })
  })
}
