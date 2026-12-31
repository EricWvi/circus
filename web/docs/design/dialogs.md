# Dialogs

English | [中文](dialogs.zh.md)

Part of [Design rules](../design.md).

The components are in
[src/components/ui/dialog.tsx](../../src/components/ui/dialog.tsx), on top of
Radix's dialog. Renaming has its own ready-made dialog,
[src/components/rename-dialog.tsx](../../src/components/rename-dialog.tsx):
use it for anything renamed, instead of turning a title into an input in
place.

## Structure

A dialog has three parts, always in this order:

```tsx
<Dialog open={open} onOpenChange={setOpen}>
  <DialogContent showCloseButton={false}>
    <DialogHeader>
      <DialogTitle>{t("…title")}</DialogTitle>
      <DialogDescription>{t("…description")}</DialogDescription>
    </DialogHeader>
    <DialogBody>
      {/* every block of content: fields, lists, notices, an error */}
    </DialogBody>
    <DialogFooter>
      <DialogClose asChild>
        <Button variant="outline">{t("common.cancel")}</Button>
      </DialogClose>
      <Button>{t("…confirm")}</Button>
    </DialogFooter>
  </DialogContent>
</Dialog>
```

- **DialogHeader**: the title, then the description.
- **DialogBody**: everything between the header and the buttons, as a column
  of blocks. A confirmation with nothing but a title and a description may
  leave it out. A body whose only content is conditional (an error that
  isn't there) takes no space, so it can stay in place.
- **DialogFooter**: the buttons, right-aligned; on narrow screens they stack,
  the main action on top. Cancel comes first, the main action last.

## Spacing

All of a dialog's vertical spacing comes from the `spacing` table at the top
of `dialog.tsx`. Changing a value there changes every dialog.
The pixel values below are at the Medium interface size; they are rem-based
and scale with the user's interface size (see the README's
[Appearance](../../README.md#appearance)).

| Where | Value |
| --- | --- |
| Above the title, and on the left and right | 20px |
| Title to description | 12px |
| Between paragraphs of the description | 8px |
| Header to body, and between the body's blocks | 16px |
| Above the buttons (from the body, or from the header when there is no body) | 12px |
| Below the buttons | 12px |

Each part keeps its distance from the part above it with its own margin, so
what you read in the class names is the distance you see.

Don't put `gap-*`, `space-y-*` or margins on `DialogContent`, `DialogForm`
or between the three parts, and don't use a negative margin to take back
space a parent added. Spacing *inside* a block of the body (between a label
and its field, between rows of a list) is the block's own.

## Forms

When the footer's submit button submits a form (and Enter in a field should
too), use `DialogForm` in place of a plain `<form>`: it stands where the
dialog's column is and lays the three parts out the same way.

```tsx
<DialogContent showCloseButton={false}>
  <DialogForm onSubmit={submit} noValidate>
    <DialogHeader>…</DialogHeader>
    <DialogBody>…</DialogBody>
    <DialogFooter>…<Button type="submit">…</Button></DialogFooter>
  </DialogForm>
</DialogContent>
```

A form that wraps only one field inside the body, with buttons that act by
`onClick`, doesn't need `DialogForm`.

A refusal or a failed save shows inside the dialog, under the field or at
the end of the body, and the dialog stays open. While it saves, the dialog
can't be closed and its buttons are disabled.

## Text

| Part | Size | Line height |
| --- | --- | --- |
| Title (`DialogTitle`) | 16px, medium weight | 22px |
| Description and body text | 14px | 20px |

`DialogDescription` holds one line of text, or several paragraphs as
`<p>`s, which it spaces 8px apart; don't build paragraphs out of `<span>`s
with margins. With `asChild` it becomes its child, for a description that is
a list.

Like all UI text, titles, descriptions and button labels come from the i18n
catalogs, in English and Chinese.

## Size and scrolling

- Width: `sm:max-w-sm` unless the dialog sets another; wider dialogs use
  `sm:max-w-md`, `lg`, `xl` or `2xl` on `DialogContent`. Width is the one
  thing a dialog chooses for itself.
- Height: a dialog is at most the window's height minus 32px. A dialog
  taller than that scrolls as a whole, and the 12px under the buttons is
  kept when scrolled to the end.
- A dialog that scrolls only one part (a long list, a preview) gives that
  part of the body `min-h-0 flex-1` or its own `max-h-*` with
  `overflow-y-auto`, and keeps the header and buttons in view.
- The close button (×) in the top right shows unless the dialog passes
  `showCloseButton={false}`; dialogs with a Cancel button pass `false`.

## Exceptions

A few dialogs differ, each for a reason tied to its content:

| Dialog | What differs |
| --- | --- |
| Code preview (`ai-elements/code-preview.tsx`) | Fills the window; its header is a row (title, controls, room for ×) with a 14px monospace title; no buttons. |
| An agent's dialog (`session/agent-dialog.tsx`) | A pane (`DialogContent pane`): it holds a conversation that scrolls on its own across the dialog's whole width, edge to edge. The dialog has no padding; its header pads itself (20px on the left, room for × on the right, its first row centered on ×) and its body fills the rest. One fixed size (see [An agent's dialog](agent-dialog.md)); under 768px a full-screen sheet. The spacing is in the `spacing.pane` table of `dialog.tsx`. |
| Add a device, connected step (`devices/add-device-dialog.tsx`) | A centered status header with 16px more above and below. |
| Provider form (`model-providers/provider-dialog.tsx`) | Its body grows to keep the form's height when switching to a provider with fewer fields, so the buttons don't jump. |
| Library picker, memory import | The list or preview in the body scrolls on its own. |
| ChatGPT login | The body has a minimum height and centers its content, so short steps of the login don't make a cramped dialog. |

A new exception needs the same kind of reason, a short comment where it is
made, and a row here.

## Checking a dialog

When adding or changing a dialog:

- `grep -n "gap-\|space-y-\|mt-\|mb-" <file>` near its `DialogContent`,
  `DialogForm`, `DialogHeader`, `DialogBody` and `DialogFooter`: nothing
  should space the parts.
- Open it from the states panel (see [mock.md](../mock.md)) next to another
  dialog of the same kind, in both languages, and compare; one screenshot on
  its own doesn't show that it differs from the rest.
- Try a short window (390×667): it scrolls, and nothing is cut off.
