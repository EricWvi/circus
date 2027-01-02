# Scrollbars

English | [中文](scrollbars.zh.md)

Part of [Design rules](../design.md).

Classic scrollbars (Windows, most Linux desktops, macOS set to always show
them) stand on every box that scrolls and take room from its content. Where
they do, the app hides them all and draws thin thumbs over the content
instead. On a Mac with a mouse or a trackpad it does the same, though the
system's scrollbars take no room by default: they are thick and dark over
the content, and this way the desktop platforms look alike. On phones and
tablets (touch screens, an iPad that calls itself a Mac included) nothing
is installed and the platform's own stay.

It is in [src/lib/overlay-scrollbars.ts](../../src/lib/overlay-scrollbars.ts),
which `main.tsx` installs once, and in `.overlay-scrollbar` in
`src/index.css`. Which kind the platform has is measured when the page loads
(what a hidden box loses to its scrollbar; a Mac by its platform name, no
touch points and a pointer that hovers), so a change of the system's
setting shows after a reload.

## What a scrolling box needs

Nothing: `overflow-auto` or `overflow-scroll`, on one axis or both, and it
has its thumbs. That goes for boxes of libraries too (CodeMirror's
`.cm-scroller`, Radix's select). Don't style scrollbars in place, don't
leave room for one (`scrollbar-gutter`, padding on one side), and don't add
a scroll area component.

`data-scrollbar-x="none"` on a box that scrolls sideways says another bar
stands for its own: it gets no thumb along its bottom, though it scrolls
sideways by itself as before. A diff's two editors have it: the bar over the
bottom of what is in view moves both, and has the thumb.

`no-scrollbar` (the sidebar, the command list) hides the platform's own
scrollbar on every platform. A thumb takes no room, so where thumbs are
drawn these boxes have them as well.

## What it does

- **Shows while its box scrolls**, whether by wheel, keyboard, drag or the
  app itself, down the right edge or along the bottom. It fades 0.9 seconds
  after the last scroll. Pointed at or dragged, it stays and grows a little
  thicker, inward.
- **Can be dragged while shown.** The press, the drag and the click (or
  double click) after it reach nothing of the box under the thumb: no link
  is followed, no focus or selection changes, and a dialog, menu or popover
  stays open. A finger scrolls the box itself and doesn't take the thumb.
- **Takes only its own box's presses.** Where something that isn't in the box
  lies over its edge, that is pressed and not the thumb: the handles that
  resize the sidebar and the tab panel, the button in a code block's
  corner, a menu. Beside those handles 3 to 4px of the thumb, and the 3px
  next to it, are left to take it by.
- **Goes at once** when its box stops scrolling, is hidden or is removed.
  A box that isn't drawn (`visibility: hidden`, its own or an ancestor's)
  never gets one: the session page stays mounted under the [full
  view](full-view.md)'s other tabs and goes on following its end there.
  While shown it follows its box each frame, so it keeps to one that moves
  or zooms, such as a dialog closing.
- **Belongs to its box.** Where a box around it cuts the box (a code block
  scrolled half out of the conversation), it is cut as well, and when the
  edge it hangs on is out of sight, it isn't shown. Nor is it while a
  dialog, menu, popover or preview card lies over any part of it, although
  the page behind may go on scrolling.
- **Stays at the end** of a conversation that follows a streaming reply, and
  gets shorter as the conversation grows. Dragged away from the end, the
  conversation stops following, as with the wheel.
- **Moves nothing**: thumbs are fixed on the body and never take the pointer.
- There is no track, so no clicking beside the thumb to turn a page.

| | Value at the Medium interface size |
| --- | --- |
| Thickness | 6px; 8px pointed at or dragged |
| From the box's edge | 2px |
| Least length | 32px, or half the track if that is less |
| Color | `--muted-foreground` at 50%; 70% pointed at or dragged |

The sizes are in rem and follow the interface size.

## Text fields

A `Textarea` that has grown to its greatest height scrolls and has a thumb
like any other box: its native scrollbar would take room from the text as
well. A one-line field scrolls with its text and has none, as natively.

## Checking

- Headless Chromium draws no scrollbars at all, so nothing is installed
  there. Launch it with classic ones: in Playwright,
  `chromium.launch({ ignoreDefaultArgs: ["--hide-scrollbars"] })`. Then
  `<html>` has `data-scrollbar="thin"`. Without the option, there must be
  neither that attribute nor any `.overlay-scrollbar`.
- Scroll the box with `page.mouse.wheel`, take the thumb
  (`.overlay-scrollbar[data-visible]:not([hidden])`) and compare its
  `boundingBox()` with the box's: 2px from the edge, with the length and
  offset the scroll position gives. Then drag it with `page.mouse`: the box
  scrolls, and what it is in stays open.
- Measure what is around the box before, while the thumb shows and after it
  has faded: nothing may move.
- With a handle or a button along the box's edge, press each pixel of it
  while the thumb shows: it must do what it does without the thumb.
- A new kind of layer over the page must be a child of the body after the
  app's root, as Radix's portals are: that is how a thumb tells what lies
  over it. One rendered inside the app would have thumbs drawn over it.
- Thumbs are looked at each frame while they show, so what
  `overlay-scrollbars.ts` does there must not depend on how long the page
  is: no `elementFromPoint` but under the pointer. Once nothing has changed
  for half a second (the pointer rests on a thumb), it stops until
  something does.
