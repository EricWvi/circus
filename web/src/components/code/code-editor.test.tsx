// @vitest-environment happy-dom
import { undo } from "@codemirror/commands"
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react"
import { useState } from "react"
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest"

import { editEditor, editorReadOnly, editorText, editorView, preloadCodeEditor } from "@/test/code-editor"

import { CodeEditor } from "./code-editor"
import type { CodeEditorProps } from "./editable"

beforeAll(preloadCodeEditor)
afterEach(() => {
  cleanup()
  vi.useRealTimers()
})

const editor = () => screen.getByRole("textbox")
/** Renders an editor (its text kept in a state, as a form does) and waits for it. */
async function show({ value: initial, onChange, ...props }: CodeEditorProps) {
  let set: (value: string) => void
  function Form(extra: Partial<CodeEditorProps>) {
    const [value, setValue] = useState(initial)
    set = setValue
    return (
      <CodeEditor
        {...props}
        {...extra}
        value={value}
        onChange={(next) => {
          setValue(next)
          onChange?.(next)
        }}
      />
    )
  }
  const { rerender } = render(<Form />)
  await screen.findByRole("textbox")
  return { set: (value: string) => act(() => set(value)), rerender: (extra: Partial<CodeEditorProps>) => rerender(<Form {...extra} />) }
}
/** Presses a key in the editor; returns whether the editor left it to the browser. */
const press = (key: string, keyCode: number, init: KeyboardEventInit = {}) =>
  fireEvent.keyDown(editor(), { key, keyCode, ...init })
const tab = () => press("Tab", 9)
const escape = (init?: KeyboardEventInit) => press("Escape", 27, init)

describe("the text", () => {
  it("shows the value and reports edits", async () => {
    const onChange = vi.fn()
    await show({ value: "a\nb", onChange })
    expect(editorText(editor())).toBe("a\nb")
    editEditor(editor(), "c")
    expect(onChange.mock.calls).toEqual([["c"]])
    expect(editorText(editor())).toBe("c")
  })

  it("takes a new value without reporting it back, as one step to undo", async () => {
    const onChange = vi.fn()
    const { set } = await show({ value: "saved", onChange })
    editEditor(editor(), "mine")
    set("theirs")
    expect(editorText(editor())).toBe("theirs")
    expect(onChange).toHaveBeenCalledTimes(1)
    act(() => void undo(editorView(editor())))
    expect(editorText(editor())).toBe("mine")
    expect(onChange).toHaveBeenLastCalledWith("mine")
  })

  it("follows the value back to one it had before", async () => {
    const { set } = await show({ value: "a" })
    set("b")
    expect(editorText(editor())).toBe("b")
    set("a")
    expect(editorText(editor())).toBe("a")
  })

  it("leaves a value with other line breaks alone until it is edited", async () => {
    const onChange = vi.fn()
    const { rerender } = await show({ value: "a\r\nb", onChange })
    const { doc } = editorView(editor()).state
    rerender({ "aria-invalid": true })
    expect(editorView(editor()).state.doc).toBe(doc)
    expect(onChange).not.toHaveBeenCalled()
  })

  it("can't be edited read-only, but keeps focus and follows the value", async () => {
    const { set, rerender } = await show({ value: "a" })
    editor().focus()
    rerender({ readOnly: true })
    expect(editorReadOnly(editor())).toBe(true)
    expect(editor().getAttribute("aria-readonly")).toBe("true")
    expect(document.activeElement).toBe(editor())
    tab()
    expect(editorText(editor())).toBe("a")
    set("b")
    expect(editorText(editor())).toBe("b")
    rerender({ readOnly: false })
    expect(editorReadOnly(editor())).toBe(false)
  })
})

describe("the element with focus", () => {
  const description = () =>
    (editor().getAttribute("aria-describedby") ?? "").split(" ").map((id) => document.getElementById(id)?.textContent)
  const HINT = "Tab indents. To leave the editor, press Escape, then Tab."

  it("has the name, the description and the state it is given", async () => {
    const { rerender } = await show({ value: "", id: "it", "aria-label": "Script", "aria-describedby": "size", placeholder: "make" })
    expect(screen.getByRole("textbox", { name: "Script" }).id).toBe("it")
    expect(editor().getAttribute("aria-describedby")).toMatch(/^size \S+$/)
    expect(description()[1]).toBe(HINT)
    expect(editor().getAttribute("aria-placeholder")).toBe("make")
    expect(editor().hasAttribute("aria-invalid")).toBe(false)
    expect(editor().getAttribute("spellcheck")).toBe("false")
    expect(editor().getAttribute("autocorrect")).toBe("off")
    rerender({ "aria-invalid": true, "aria-busy": true })
    expect(editor().getAttribute("aria-invalid")).toBe("true")
    expect(editor().getAttribute("aria-busy")).toBe("true")
  })

  it("can be named by another element", async () => {
    render(<span id="name">Setup</span>)
    await show({ value: "", "aria-labelledby": "name" })
    screen.getByRole("textbox", { name: "Setup" })
  })

  it("doesn't speak of Tab where Tab leaves it anyway", async () => {
    await show({ value: "", readOnly: true })
    expect(editor().hasAttribute("aria-describedby")).toBe(false)
  })

  it("takes focus when asked to, but not away from another field", async () => {
    await show({ value: "", autoFocus: true })
    expect(document.activeElement).toBe(editor())
    cleanup()
    render(<input aria-label="other" />)
    screen.getByLabelText("other").focus()
    render(<CodeEditor value="" autoFocus aria-label="late" />)
    await screen.findByRole("textbox", { name: "late" })
    expect(document.activeElement).toBe(screen.getByLabelText("other"))
  })
})

describe("the keyboard", () => {
  it("indents with Tab and takes it back with Shift+Tab", async () => {
    await show({ value: "make" })
    expect(tab()).toBe(false)
    expect(editorText(editor())).toBe("  make")
    press("Tab", 9, { shiftKey: true })
    expect(editorText(editor())).toBe("make")
  })

  describe("indents with what the text is indented with", () => {
    const enter = () => press("Enter", 13)
    /** Puts the cursor at the end of the text. */
    const toEnd = () => {
      const view = editorView(editor())
      act(() => view.dispatch({ selection: { anchor: view.state.doc.length } }))
    }
    const HEREDOC = "cat <<-EOF\n\thello"

    it("is tabs where a line starts with one", async () => {
      await show({ value: HEREDOC })
      toEnd()
      enter()
      expect(editorText(editor())).toBe(`${HEREDOC}\n\t`)
      tab()
      expect(editorText(editor())).toBe(`${HEREDOC}\n\t\t`)
      press("Tab", 9, { shiftKey: true })
      expect(editorText(editor())).toBe(`${HEREDOC}\n\t`)
    })

    it("is two spaces otherwise, a tab further on in a line or not", async () => {
      await show({ value: "if a; then\n  b\t# c" })
      toEnd()
      enter()
      tab()
      expect(editorText(editor())).toBe("if a; then\n  b\t# c\n    ")
    })

    it("follows a new value, and a text put in by hand", async () => {
      const { set } = await show({ value: "a" })
      const indented = () => {
        toEnd()
        tab()
        return editorText(editor()).split("\n").at(-1)
      }
      set("\ta\nb")
      expect(indented()).toBe("\tb")
      set("a\nb")
      expect(indented()).toBe("  b")
      editEditor(editor(), "\ta\nb")
      expect(indented()).toBe("\tb")
      editEditor(editor(), "  a\nb")
      expect(indented()).toBe("  b")
    })

    it("stays tabs when the only indentation is taken back", async () => {
      await show({ value: "\ta" })
      press("Tab", 9, { shiftKey: true })
      expect(editorText(editor())).toBe("a")
      tab()
      expect(editorText(editor())).toBe("\ta")
    })
  })

  it("leaves with Escape, then Tab, for a moment", async () => {
    await show({ value: "make" })
    vi.useFakeTimers()
    escape()
    // Left to the browser, which moves focus on.
    expect(tab()).toBe(true)
    expect(editorText(editor())).toBe("make")
    escape()
    vi.advanceTimersByTime(2001)
    tab()
    expect(editorText(editor())).toBe("  make")
  })

  it("keeps the first Escape to itself, and lets the next one through", async () => {
    // As Radix listens, for its dialogs.
    const around = vi.fn()
    document.addEventListener("keydown", around, true)
    try {
      await show({ value: "" })
      escape()
      expect(around).not.toHaveBeenCalled()
      escape()
      expect(around).toHaveBeenCalledTimes(1)
    } finally {
      document.removeEventListener("keydown", around, true)
    }
  })

  it("keeps an Escape that ends a composition, or is held down, without counting it", async () => {
    const around = vi.fn()
    document.addEventListener("keydown", around, true)
    try {
      await show({ value: "" })
      escape({ isComposing: true })
      escape()
      escape({ repeat: true })
      expect(around).not.toHaveBeenCalled()
    } finally {
      document.removeEventListener("keydown", around, true)
    }
  })

  it("lets Escape through read-only, where Tab isn't its own", async () => {
    const around = vi.fn()
    document.addEventListener("keydown", around, true)
    try {
      await show({ value: "", readOnly: true })
      escape()
      expect(around).toHaveBeenCalledTimes(1)
    } finally {
      document.removeEventListener("keydown", around, true)
    }
  })
})

describe("the coloring", () => {
  const pieces = () =>
    [...editor().querySelectorAll<HTMLElement>('[class^="code-"]')].map((e) => `${e.className.slice(5)}: ${e.textContent}`)

  it("gives a shell script the app's classes", async () => {
    await show({ value: '#!/bin/sh\nif cp -r "$A/b" 3; then # c\nB=$(git)', language: "bash" })
    await vi.waitFor(() =>
      expect(pieces()).toEqual([
        "comment: #!/bin/sh",
        "keyword: if",
        "function: cp",
        "constant: -r",
        'string: "',
        'string: /b"',
        "constant: 3",
        "keyword: then",
        "comment: # c",
        "keyword: =",
      ]),
    )
  })

  it("leaves text in a language it doesn't have plain", async () => {
    await show({ value: "if true", language: "cobol" })
    await act(async () => {})
    expect(pieces()).toEqual([])
  })
})
