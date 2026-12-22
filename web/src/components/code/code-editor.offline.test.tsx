// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen } from "@testing-library/react"
import { afterEach, beforeEach, expect, it, vi } from "vitest"

import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog"

import { CodeEditor } from "./code-editor"
import { focusEditorOnOpen } from "./editable"

vi.mock("./code-editor-view", () => {
  throw new Error("offline")
})

beforeEach(() => {
  vi.spyOn(console, "error").mockImplementation(() => {})
})
afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

// First: the import fails only once in this file.
it("takes focus over from its dialog once loading has failed", async () => {
  render(
    <Dialog open>
      <DialogContent onOpenAutoFocus={focusEditorOnOpen}>
        <DialogTitle>Edit</DialogTitle>
        <DialogDescription>A script</DialogDescription>
        <CodeEditor value="make" autoFocus aria-label="Script" />
      </DialogContent>
    </Dialog>,
  )
  expect(screen.queryByRole("textbox")).toBeNull()
  const field = await screen.findByRole("textbox", { name: "Script" })
  expect(document.activeElement).toBe(field)
  expect(console.error).toHaveBeenCalledWith("Failed to load the code editor:", expect.anything())
})

it("doesn't take focus away from another field", async () => {
  render(<input aria-label="other" />)
  screen.getByLabelText("other").focus()
  render(<CodeEditor value="" autoFocus aria-label="Script" />)
  await screen.findByRole("textbox", { name: "Script" })
  expect(document.activeElement).toBe(screen.getByLabelText("other"))
})

it("is a plain text field", async () => {
  const onChange = vi.fn()
  render(<CodeEditor value="make" onChange={onChange} aria-label="Script" aria-describedby="size" aria-invalid />)
  const field = await screen.findByRole<HTMLTextAreaElement>("textbox", { name: "Script" })
  expect(field.value).toBe("make")
  expect(field.getAttribute("aria-invalid")).toBe("true")
  // Nothing of Tab and Escape, which do here what they do in any field.
  expect(field.getAttribute("aria-describedby")).toBe("size")
  expect(screen.queryByText(/Tab indents/)).toBeNull()
  fireEvent.change(field, { target: { value: "make deps" } })
  expect(onChange).toHaveBeenCalledWith("make deps")
})
