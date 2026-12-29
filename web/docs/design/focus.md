# Focus rings

English | [中文](focus.zh.md)

Part of [Design rules](../design.md).

A focus ring is the outline drawn around the control that has keyboard
focus, so that someone moving around with the keyboard sees where the next
key press goes. Someone using a mouse or a finger sees where they point and
needs no ring; a ring left behind after a click only looks like a mistake.
So the Web UI draws focus rings only while the user navigates with the
keyboard, and on text fields always.

## Keyboard navigation

Keyboard navigation is one state for the whole app, not a property of each
control:

- **It starts** on a key that moves focus or a selection: Tab (with or
  without Shift), the arrow keys, Home, End, PageUp and PageDown. In a
  text field (see [Text fields](#text-fields)) and in a terminal only Tab
  starts it: there the other keys move the caret, not focus. A key pressed
  with Ctrl, Alt or Meta doesn't count, nor one an input method uses while
  it composes text.
- **It ends** on any pointer press: a mouse button, a touch, a pen.
- **Other keys leave it as it is**: Escape, Enter, Space and typing. A menu
  opened with the mouse and closed with Escape gives focus back to its
  trigger without a ring; someone who has been tabbing and closes a menu
  with Escape sees the ring on the trigger.

`src/lib/input-modality.ts` keeps the state and marks the root element with
it (`data-keyboard-nav` on `<html>`). The two shortcuts that leave a
terminal start it on purpose: Ctrl+`, which hides the panel and gives focus
to the title row's toggle, and Ctrl+Shift+`, which moves focus to the
terminal's tab in the tab row. They stand for the Tab key that the
terminal's program takes (see [Terminals](terminal.md)).

The browser's own `:focus-visible` is not enough on its own. It treats
Escape as keyboard use, so a trigger gets a ring when a menu opened with the
mouse is closed with Escape; and it treats focus a script places before any
pointer input (a dialog that opens by itself, the states panel's plays) as
keyboard focus, so the first button of a sheet gets a ring.

## The rule

- **Rings** are written with Tailwind's `focus-visible:` variant, as
  everywhere. `src/index.css` redefines that variant for the whole app: it
  means `:focus-visible` while the root is in keyboard navigation, or on a
  text field. Every `focus-visible:` follows it, and so do its group, peer
  and `has-` forms (`group-focus-visible:`, `peer-focus-visible/name:`,
  `has-focus-visible:`, `group-has-focus-visible/name:`). The redefined
  variant wraps its condition in `:where()`, so its rules weigh what
  Tailwind's own did and win or lose against the other states as before.
- **The browser's default outline** is not drawn outside keyboard
  navigation either: one rule in the base layer of `index.css` removes it
  from every element but text fields. A container that takes focus without
  styling it (a sheet's content when focus lands on it) shows no outline
  after a click. The contents of dialogs and sheets have `outline-none`
  anyway, so they show none in keyboard navigation either.
- **What keyboard focus reveals** follows the same rule: the actions of a
  row or a message that show while it has keyboard focus use
  `has-focus-visible:` (or its group form), not `focus-within:`, which a
  click would trigger as well. A tooltip (`ui/tooltip.tsx`) opens on focus
  only in keyboard navigation, so focus given back to its trigger after a
  pointer closed a menu or a sheet doesn't open it; hover opens it as
  always, and an info tip (`InfoTip`) also on a press. The new session
  page's orchestrator checkbox explains itself on keyboard focus by the
  same test.
- **Arbitrary selectors bypass the variant.** `has-[:focus-visible]:` and
  `[&_.name:focus-visible]:` name the browser's pseudo-class directly, so
  they don't follow the rule: write `has-focus-visible:`,
  `group-has-focus-visible/name:` and `[&_.name]:focus-visible:` instead.
  The only raw ones left are about text fields (a command's search input,
  an input group's control), where the browser's pseudo-class is what the
  exception below asks for.

## Text fields

A text field is an element that takes typing: an input that can be edited,
a textarea or a contenteditable element (CSS `:read-write`). One that has
focus shows its ring always, after a mouse click too, because the user
needs to see where typing goes. A read-only input is not a text field here.

Two exceptions keep what text fields showed before:

- Focus placed on a text field when a page or a dialog opens
  (`useQuietAutoFocus`, which sets `data-quiet-focus`) shows no ring until
  focus has left the field once: it isn't the user's doing.
- A script that moves focus into a text field after an action (the
  composer once an action hands the turn back, a field once its suggestion
  is used) passes `focusVisible: lastInputWasKeyboard()`, so the field
  shows no ring after a click.

## Writing components

- Write a ring with `focus-visible:` and nothing more; don't add a
  condition of your own for keyboard use.
- Never hide a ring by moving focus: neither keep focus from returning to
  an overlay's trigger (`preventDefault` in `onCloseAutoFocus`) nor move
  it elsewhere, nor pass `focusVisible: false`. Where focus goes is decided
  for its own reasons: the next control the user needs, the Tab order, a
  control that is gone. Whether a ring shows is the rule's business.
  `useOverlayFocus` and `useReturnFocus` give focus back to what opened an
  overlay.
- `lastInputWasKeyboard()` and `lastInputWasTouch()`, also in
  `input-modality.ts`, are for deciding where focus goes (carry a keyboard
  user on into a field; don't pop up a touch keyboard), not for rings.

## The states panel

The states panel's global switch "Keyboard navigation" (`mockKeyboard=1`
in a scenario's URL) holds keyboard navigation on for the tab: the page
behaves as if the user navigated with the keyboard, and pointer input
doesn't end it. Turn it on to look at the rings of any scenario. Off, the
default, plays act by script and show no rings, as a mouse user would see
the page. See [The states panel](../mock/states-panel.md).

## Checking

- `src/lib/input-modality.test.ts` covers which keys start keyboard
  navigation, what ends it and the switch's hold.
- In a browser (Playwright), judge a ring by the computed style of the
  focused element, not by `:focus-visible`, which can match while no ring
  is drawn: a Tailwind ring is a `box-shadow` with a spread and no blur;
  the browser's ring is an `outline`; some fields also change
  `border-color`. Take screenshots as well, in light and dark.
- With the mouse: open a menu and close it with Escape, or by clicking
  outside; the trigger has focus and no ring. Open a sheet or a dialog:
  no ring on its close button and no outline around it; click a text field
  in it: the field shows its ring.
- With the keyboard: Tab through a page, and every stop shows its ring.
  Open a menu with Enter and close it with Escape: the trigger shows its
  ring. Press the mouse once anywhere: the ring is gone.
- A play (any scenario with a sheet or a dialog): no rings; with the
  switch on, rings.
- In a production build (`VITE_CIRCUS_BACKEND=server`), the built CSS's
  `focus-visible` rules read `:where([data-keyboard-nav] *,:read-write):focus-visible`.
  A search for `:focus-visible` without `data-keyboard-nav` in it finds
  only the text-field selectors above and `data-quiet-focus`.
