// @vitest-environment happy-dom
import { afterEach, describe, expect, it } from "vitest"

import {
  holdKeyboardNavigation,
  keyboardNavigation,
  lastInputWasKeyboard,
  lastInputWasTouch,
  startKeyboardNavigation,
} from "./input-modality"

const pointer = (pointerType: string) => {
  const event = new Event("pointerdown", { bubbles: true })
  Object.assign(event, { pointerType })
  document.body.dispatchEvent(event)
}

const key = (name: string, init: KeyboardEventInit = {}) =>
  document.body.dispatchEvent(new KeyboardEvent("keydown", { key: name, bubbles: true, ...init }))

/** What the focus ring rule reads: the root's attribute, and the module's state agreeing with it. */
const navigating = () => {
  const shown = document.documentElement.hasAttribute("data-keyboard-nav")
  expect(keyboardNavigation()).toBe(shown)
  return shown
}

afterEach(() => {
  holdKeyboardNavigation(false)
  pointer("mouse")
})

describe("keyboard navigation", () => {
  it.each(["Tab", "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "Home", "End", "PageUp", "PageDown"])(
    "starts on %s",
    (name) => {
      expect(navigating()).toBe(false)
      key(name)
      expect(navigating()).toBe(true)
    },
  )

  it("starts on Shift+Tab, not with Ctrl, Alt or Meta, nor while composing text", () => {
    key("Tab", { ctrlKey: true })
    key("ArrowLeft", { altKey: true })
    key("ArrowRight", { metaKey: true })
    key("ArrowDown", { isComposing: true })
    expect(navigating()).toBe(false)
    key("Tab", { shiftKey: true })
    expect(navigating()).toBe(true)
  })

  it("starts in a text field or a terminal on Tab only: the other keys move the caret there", () => {
    const input = document.createElement("input")
    const textarea = document.createElement("textarea")
    const editable = document.createElement("div")
    editable.contentEditable = "true"
    const terminal = document.createElement("div")
    terminal.className = "xterm"
    const inTerminal = document.createElement("span")
    inTerminal.tabIndex = 0
    terminal.append(inTerminal)
    const readOnly = document.createElement("input")
    readOnly.readOnly = true
    document.body.append(input, textarea, editable, terminal, readOnly)
    const press = (target: Element, name: string) =>
      target.dispatchEvent(new KeyboardEvent("keydown", { key: name, bubbles: true }))
    for (const target of [input, textarea, editable, inTerminal]) {
      for (const name of ["ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "Home", "End", "PageUp", "PageDown"]) {
        press(target, name)
        expect(navigating()).toBe(false)
      }
      press(target, "Tab")
      expect(navigating()).toBe(true)
      pointer("mouse")
    }
    // A read-only field has no caret to move: its arrows start it.
    press(readOnly, "ArrowDown")
    expect(navigating()).toBe(true)
    for (const el of [input, textarea, editable, terminal, readOnly]) el.remove()
  })

  it("is left as it is by Escape, Enter, Space and typing", () => {
    for (const name of ["Escape", "Enter", " ", "a", "Backspace"]) key(name)
    expect(navigating()).toBe(false)
    key("Tab")
    for (const name of ["Escape", "Enter", " ", "a", "Backspace"]) key(name)
    expect(navigating()).toBe(true)
  })

  it.each(["mouse", "touch", "pen"])("ends on a %s press", (type) => {
    key("Tab")
    pointer(type)
    expect(navigating()).toBe(false)
  })

  it("starts for a shortcut that moves focus as a navigation key would", () => {
    startKeyboardNavigation()
    expect(navigating()).toBe(true)
    pointer("mouse")
    expect(navigating()).toBe(false)
  })

  it("holds through pointer input while the states panel's switch is on", () => {
    holdKeyboardNavigation(true)
    expect(navigating()).toBe(true)
    pointer("mouse")
    pointer("touch")
    expect(navigating()).toBe(true)
    holdKeyboardNavigation(false)
    expect(navigating()).toBe(false)
    // Released, it follows the input again.
    key("Tab")
    holdKeyboardNavigation(true)
    holdKeyboardNavigation(false)
    expect(navigating()).toBe(true)
  })
})

describe("last input", () => {
  it("tells touch from mouse and keyboard", () => {
    pointer("touch")
    expect(lastInputWasTouch()).toBe(true)
    pointer("mouse")
    expect(lastInputWasTouch()).toBe(false)
    pointer("pen")
    expect(lastInputWasTouch()).toBe(true)
    // Any key, not only one that navigates: a hardware keyboard.
    key("a")
    expect(lastInputWasKeyboard()).toBe(true)
    expect(lastInputWasTouch()).toBe(false)
    expect(navigating()).toBe(false)
  })
})
