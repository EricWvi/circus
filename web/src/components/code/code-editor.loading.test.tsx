// @vitest-environment happy-dom
// An editor whose CodeMirror hasn't loaded yet, which is so only once per
// file: other tests load it first.
import { cleanup, render, screen } from "@testing-library/react"
import { afterEach, beforeAll, expect, it, vi } from "vitest"

import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog"
import { announceSelectionAsBrowsersDo, editorText } from "@/test/code-editor"

import { CodeEditor } from "./code-editor"
import { focusEditorOnOpen } from "./editable"

const arrival = vi.hoisted(() => {
  let resolve = () => {}
  const promise = new Promise<void>((done) => (resolve = done))
  return { promise, resolve }
})
vi.mock("./code-editor-view", async (original) => {
  await arrival.promise
  return original()
})

beforeAll(announceSelectionAsBrowsersDo)
afterEach(cleanup)

it("shows the text at once, and takes focus over from its dialog once loaded", async () => {
  render(
    <Dialog open>
      <DialogContent onOpenAutoFocus={focusEditorOnOpen}>
        <DialogTitle>Edit</DialogTitle>
        <DialogDescription>A script</DialogDescription>
        <CodeEditor value="make" autoFocus aria-label="Script" />
      </DialogContent>
    </Dialog>,
  )
  const dialog = screen.getByRole("dialog")
  await vi.waitFor(() => expect(document.activeElement).toBe(dialog))
  expect(screen.queryByRole("textbox")).toBeNull()
  expect(dialog.textContent).toContain("make")

  arrival.resolve()
  const editor = await screen.findByRole("textbox", { name: "Script" })
  expect(editorText(editor)).toBe("make")
  expect(document.activeElement).toBe(editor)
})
