// How the user is moving around the page. One state for the whole app,
// keyboard navigation, decides whether focus rings are drawn: it starts on
// a key that moves focus or a selection (Tab, the arrow keys, Home, End,
// PageUp, PageDown; in a text field or a terminal only Tab, as the others
// move the caret there) and ends on any pointer down. Escape, Enter, Space
// and typing leave it as it is. The root element carries it as
// `data-keyboard-nav`, which the `focus-visible` variant in index.css
// requires (see docs/design/focus.md).
//
// Besides, it remembers whether the last input was the keyboard at all, or
// which kind of pointer, for code that decides where focus goes: whether a
// keyboard user carries on somewhere, and whether moving focus to a text
// field would pop up a touch keyboard.

const ROOT_ATTRIBUTE = "data-keyboard-nav"

/** The keys that start keyboard navigation, but in a text field or a terminal (see `CARET_KEYS`). */
export const NAVIGATION_KEYS: ReadonlySet<string> = new Set([
  "Tab",
  "ArrowUp",
  "ArrowDown",
  "ArrowLeft",
  "ArrowRight",
  "Home",
  "End",
  "PageUp",
  "PageDown",
])

/** The navigation keys that move the caret in a text field or a terminal, and focus nowhere. */
const CARET_KEYS: ReadonlySet<string> = new Set([...NAVIGATION_KEYS].filter((key) => key !== "Tab"))

/** The input types `readonly` applies to: with a textarea, what CSS `:read-write` counts as text fields. */
const TEXT_INPUT_TYPES: ReadonlySet<string> = new Set([
  "text",
  "search",
  "url",
  "tel",
  "email",
  "password",
  "date",
  "month",
  "week",
  "time",
  "datetime-local",
  "number",
])

/**
 * A text field, as the `focus-visible` variant's exception (`:read-write`,
 * spelled out: not every DOM the tests run in knows the pseudo-class), or a
 * terminal (xterm's own element).
 */
function typesHere(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false
  if (target.closest(".xterm")) return true
  if (target instanceof HTMLTextAreaElement) return !target.readOnly && !target.disabled
  if (target instanceof HTMLInputElement) return TEXT_INPUT_TYPES.has(target.type) && !target.readOnly && !target.disabled
  return target.isContentEditable
}

let navigating = false
/** The states panel's switch: navigating whatever the input. */
let held = false
let keyboard = false
let pointerType = "mouse"

function show() {
  const root = document.documentElement
  const on = navigating || held
  if (root.hasAttribute(ROOT_ATTRIBUTE) !== on) root.toggleAttribute(ROOT_ATTRIBUTE, on)
}

if (typeof document !== "undefined") {
  document.addEventListener(
    "keydown",
    (event) => {
      if (event.metaKey || event.ctrlKey || event.altKey) return
      keyboard = true
      if (event.isComposing || !NAVIGATION_KEYS.has(event.key)) return
      if (CARET_KEYS.has(event.key) && typesHere(event.target)) return
      startKeyboardNavigation()
    },
    true,
  )
  document.addEventListener(
    "pointerdown",
    (event) => {
      keyboard = false
      pointerType = event.pointerType
      navigating = false
      show()
    },
    true,
  )
}

/** The user navigates with the keyboard: focus rings are drawn. */
export const keyboardNavigation = () => navigating || held

/**
 * Starts keyboard navigation for a shortcut that moves focus as a
 * navigation key would (leaving a terminal for its tab, where Tab belongs
 * to the program).
 */
export function startKeyboardNavigation() {
  navigating = true
  show()
}

/**
 * The states panel's "Keyboard navigation" switch: while held, the page
 * behaves as if the user navigated with the keyboard, and pointer input
 * doesn't end it.
 */
export function holdKeyboardNavigation(on: boolean) {
  held = on
  show()
}

/** The last input was a key (without Ctrl, Alt or Meta), not a pointer. */
export const lastInputWasKeyboard = () => keyboard

/** The last input was a finger (or pen) on a touch screen. */
export const lastInputWasTouch = () => !keyboard && (pointerType === "touch" || pointerType === "pen")
