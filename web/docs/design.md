# Design rules

English | [中文](design.zh.md)

The rules the Web UI follows so that the same kind of thing looks the same
everywhere. Each kind of interface that has a page here (a dialog, a page
title) gets its look from a shared component, and the numbers live in that
component, not in the places that use it. When a screen needs something the
shared component doesn't give, change the component (and its page here),
rather than adjusting one screen by hand. A layout only one screen has may
set its own spacing.

These rules grow as the UI is reviewed. Each kind of interface has its own
page:

- [Dialogs](design/dialogs.md): structure, spacing, forms, text, size and
  scrolling, exceptions, and how to check a dialog.
- [Pages](design/pages.md): the title of a page without a header bar, its
  subtitle, and the phone's sidebar toggle.
- [Notifications](design/notifications.md): the one-sentence floating
  notice, the bell and the notification center, what floats and stays, and
  how to write a notice.
- [Settings](design/settings.md): sections of settings, one per row, their
  controls and failures, and the dialogs that save with the project's
  version.
- [Code](design/code.md): the code editor and code blocks (fences in
  Markdown among them), their colors and languages, the editor's keyboard,
  a command's output on its tool card (live while it runs), and how code
  loads and is colored without moving anything.
- [Scrollbars](design/scrollbars.md): the thin thumbs drawn where the
  platform's scrollbars take room and on a Mac, when they show, and how to
  check them.
- [The tab panel](design/tab-panel.md): the panel of tabs beside a
  session's conversation, its tab row, its kinds of tab and the new tab,
  a preview's one-row header, its state kept per session, focus, how to
  add a kind and how to check it.
- [The full view](design/full-view.md): the tab panel across a session's
  page, the conversation as a pinned tab, the floating composer's three
  forms and its one draft, what is stored, focus and keys, layering, and
  how to check it.
- [The new session page](design/new-session.md): a project's new
  session page with tabs, the full view's row in a "new session" form, the
  project's draft session that holds them until the first message, the
  cards, the floating composer before the first message, the one panel
  shell both pages share so nothing flashes, switching the location, the
  phone, and how to check it.
- [Terminals](design/terminal.md): a main session's terminals as tabs of
  the panel, the keys and how a keyboard user leaves a terminal, its font
  and colors, unreachable terminals, which terminals are watched, kept or
  dormant, and how to check them.
- [Files](design/files.md): a main session's working directory on its
  device as a tree in the Files tab, its files read only in tabs of their
  own, the keys, what is kept, reading again, the files out of reach, and
  how to check them.
- [Changes](design/changes.md): what changed in the Git repository of a
  session's working directory, as VS Code's source control panel shows it,
  read only: the card, the Changes tab's branch line, groups, rows, keys
  and menu, reading again, and a changed file's diff side by side or
  inline, with its alignment measured.
- [Developer mode](design/developer-mode.md): what only developer mode
  shows, the component it goes through, how the mock marks it, and how to
  check it.
- [An agent's dialog](design/agent-dialog.md): an agent's session in a
  dialog over its main session's page, what it shows and doesn't, its
  size, its address, its data being live only while open, and how to
  check it.
- [Focus rings](design/focus.md): rings only while the user navigates with
  the keyboard, the keys that start it, text fields as the exception, how
  components write rings and never hide one by moving focus, the states
  panel's switch, and how to check them.

Three rules hold for every kind: [nothing jumps](#nothing-jumps), [a box that stands out](#a-box-that-stands-out) takes one border color, and [no sentence names a specific agent](#no-sentence-names-a-specific-agent).

## Nothing jumps

What the user is looking at or about to click must not move because of a
change they didn't make to it: data finishing loading, a notice appearing,
an error coming and going, a choice inside a panel switching what the panel
lists. Seen so far: the model panel changing height as the agent or the
model switched, and the new session page's location row moving down when an
offline notice appeared under it.

A change the user asked for is not a jump: expanding a section, opening a
group of tool calls, a conversation growing as messages arrive. What lies
below may move then.

- **A panel or popover that switches between states keeps one size**
  across them (the model panel). Give it a fixed height and let the part
  whose content varies (a list) take what is left and scroll; don't leave a
  blank reserve instead. Elsewhere, let content size itself: a fixed height
  for no reason clips longer English, larger interface sizes and narrow
  screens.
- **Notes go on the side away from the control.** Above a row anchored to the
  bottom of the page (the composer and the options over it), a notice goes
  above the row, so the row stays where it is; below a row anchored to the
  top, it goes below.
- **Following the end is painted with the growth.** While a conversation
  follows its end, the content's growth (a new card or message, streamed
  text, a live output, a code fence) and the scroll that keeps the end in
  view land in the same frame: `ConversationContent` scrolls in its own
  ResizeObserver on the content, before the frame is painted, as the
  library would only follow in its next animation frame (`followsNow` in
  `conversation.tsx` says when). **Checking it** takes every
  painted frame: a sample taken in `requestAnimationFrame` sees the layout
  before that frame's ResizeObserver callbacks run, so it shows the growth
  a frame ahead of the scroll even when both are painted together. Sample
  in a ResizeObserver on the content made after the app's (it runs after
  them, just before the paint), or compare the screenshots of a Chrome
  trace (`browser.startTracing(page, { screenshots: true })`): no frame may
  show the new content below with the rest not moved yet.
- **Checking**: on a panel that switches between states, and on a row of
  controls with a notice that comes and goes beside it, switch each state
  and measure the controls' positions and the container's height with the
  browser (`boundingBox()`) before and after. A single screenshot can't
  show a jump.

## Centered text

Centered text that wraps has lines of about the same length: a full line
over a short one looks lopsided. `text-center` gives it by itself
(`text-wrap: balance`, set for that class in `src/index.css`), so text
centered with it, and everything inside it, needs nothing more. Text
centered another way (a button's own label that may wrap) takes
`text-balance`.

- This is for the interface's own text: empty states, messages in place of
  content, notes, a dialog's centered lines. Content is left alone: a
  conversation's messages, Markdown, code, a document's body are never
  balanced.
- Don't put `text-pretty` on text inside a centered block: it takes the
  balancing away.
- Where the lines must break at a chosen place, write the break in the
  text (`<br/>` in the catalog, as the model panel's empty state does);
  balancing leaves such lines as they are.
- The browser balances up to six lines; longer text wraps as usual.

## An icon before a line of text

A small icon at the start of a line of text that may wrap (a note in the
conversation, a warning under a field, a notice's sentence) stands in the
middle of the first line, whatever the row's font size and line height.
The row is `flex items-start` with a gap, and the icon takes
`line-icon-<n>` (`src/index.css`), the number as for `size-*`:
`line-icon-3` is 12px, `line-icon-3.5` 14px, `line-icon-4` 16px. It sets
the icon's size, keeps its width and puts it half the difference between
the line's height and its own from the row's top, on a whole pixel.

- Don't place such an icon by hand (`mt-px size-3`, `mt-0.5 size-4`): the
  right margin depends on the row's line height, which follows the
  interface size, and the same pair was written two ways.
- The line height is the icon's own, inherited from the row: set the text
  size on the row, not only on the text beside the icon. Where the row
  can't take it (it holds texts of several sizes), give the icon the size
  class of the text beside it (`line-icon-4 text-sm`).
- An icon whose drawing sits high or low in its box (an arrow with its
  head in a corner) may still look off; move that one in place with
  `relative top-px` or `-top-px` and a comment saying which icon and why.
  There is no table of such offsets.
- A row whose text never wraps centers its icon with `items-center` and
  needs none of this.
- **Checking**: compare the middle of the icon's box with the middle of
  the first line box of the text beside it (`getClientRects()` of a range
  over its first character): within half a pixel.

## Keyboard shortcuts

A shortcut written in the interface (a tooltip that names it, the hint by
the pointer over a path, a menu's or the command list's shortcut slot, a
sentence) reads as the text around it: each key symbol is as tall as a
capital letter, on the same baseline, and several in a row (⇧⌘F) read as
one group, as macOS and VS Code show them.

- **How to write one.** On macOS, the modifiers' symbols in macOS's order
  (⌃ ⌥ ⇧ ⌘) and then the key, with nothing between them: ⌘B, ⇧⌘F. Elsewhere,
  the keys' names joined by +: Ctrl+B, Ctrl+Shift+F. A key held while
  clicking takes a + on both ("⌘+click", "Ctrl+click"). A shortcut that is
  the same on every platform is written in words everywhere (Ctrl+`). The
  code tells the platforms apart with `isMacPlatform` (`lib/terminal-keys.ts`),
  and a sentence that differs has an entry per platform in the catalogs
  (`files.pathHint` and `files.pathHintMac`).
- **The symbols are plain text.** Write the character itself, in the catalog
  or, for a shortcut alone after a label (the sidebar's "⌘B", "Ctrl+B" elsewhere), in the code.
  No component, class, icon, font size or offset of its own. The interface
  font draws them: "Circus Keys" (`src/fonts/README.md`), first in
  `--font-sans`, covers only ⌘ ⇧ ⌥ ⌃ ⎋ ⇪ ↵ ⏎ ↩ ⌫ ⌦ ⇥ ⇤ ← → (Geist Mono
  has ↑ ↓), drawn to Geist Mono's cap height and with its line metrics, so
  the symbols look the same on every machine and a line with one is as tall
  as a line without. Text built outside React (the hints by the pointer)
  gets them the same way, as long as it is set in `font-sans`.
- **A symbol not in that list** falls back to whatever font the machine has,
  at that font's size and height. Add it to the font
  (`scripts/build-key-font.py` and the `unicode-range` of the `@font-face`
  rules in `src/index.css`); don't size or move it in place.
- **Sentences stay whole.** A sentence with a shortcut is one catalog entry
  per language with the symbol written in it. In Chinese a symbol takes a
  space on each side between Chinese words, as Latin letters do
  (「按住 ⌘ 点击打开文件」).
- **Code areas** (code blocks, the editor, the terminal) are in the code
  font and draw what the machine has: a shortcut the interface names goes in
  interface text.
- **Checking**: `shell.sidebar/shortcutTip` shows a tooltip with ⌘B (Ctrl+B off macOS), and
  `tabs.terminal/pathClick` and `tabs.files/pathClick` the hints by a path.
  The states scan's browser isn't a Mac's, so to see ⌘ there open the page
  with a Mac user agent (in Playwright: `userAgent`, and `navigator.platform`
  and `navigator.userAgentData` overridden in an init script). Render at a
  device scale of 2 or more and compare the rows of ink of the symbol with
  those of a capital beside it (Geist Mono's k, l and h are as tall as its
  capitals): tops and bottoms within a device pixel. The tooltip's or hint's
  height is the same as with a shortcut in words. DevTools' Rendered Fonts
  for the element names Circus Keys for the symbol.

## A box that stands out

A box that must stand out from its neighbours (a card that waits for the
user, such as a pending approval or a question that holds the turn; the
chosen one of a set of boxes; a chip whose popup is open) takes the
`border-emphasis` color: the text color at 30%, in both themes. Don't give a
box the full text color as its border (`border-foreground`): it glares, in
light and in dark. What happened to a card afterwards (approved, denied,
answered) goes back to the ordinary border.

A card that waits for the user is drawn two pixels thick: the border plus
`ring-1 ring-emphasis`, a ring of the same color outside it. The ring takes
no room, so the card and what is under it don't move when it is answered.
The chosen one of a set, and a chip, keep the one-pixel border.

## No sentence names a specific agent

A session runs Claude Code or Codex, and the texts that talk to its agent
or about it ("Told Claude: the previous turn was interrupted", "Codex has a
question", the composer's placeholder) say whichever one runs it. No text
in the catalogs has an agent's name written in: it takes the name as
`{{agent}}`, in English and Chinese, and the code fills it in with
`agentName(kind)` (`src/lib/agent-name.ts`) from the session's agent kind.
The short names ("Claude", "Codex") are in one place, `agentNames` in the
catalogs. A sentence about the agent as a program a worker installs and
runs ("No online worker … has Codex installed", a CLI closed with its
session) takes the product's name as `{{product}}` instead, filled with
`agentProductName(kind)` from `devices.agents.names`. Where a view doesn't
know the kind (a session list's row: its summary doesn't carry it), the
text has a form without a name (`…Unnamed`), chosen explicitly. This holds for texts only one agent's sessions reach today too:
a feature of one agent may come to the other. There are no twin texts per
agent that differ only by the name.

The components that show such a text take the session's kind as a required
`agent` prop, passed down from the session view; none falls back to Claude
Code. Texts about a product rather than the session's agent keep its name:
installing Claude Code or Codex, providers and their logins, an agent's
own settings (its permission modes), a Codex thread. `src/i18n/agent-names.test.ts`
fails on a new text that writes a name in; add a key to its list only for
such a product text.

