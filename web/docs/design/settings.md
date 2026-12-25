# Settings

English | [中文](settings.zh.md)

Part of [Design rules](../design.md).

The user's settings (`/settings`) and a project's (`/p/:projectId/settings`)
are laid out the same way: under the page's title (see [Pages](pages.md)),
sections with a heading, and in each section one setting per row. The
components are in
[src/components/setting-row.tsx](../../src/components/setting-row.tsx), and
all of the spacing and text sizes below live there: a page that uses them
writes none of its own.

## Structure

```tsx
<div className="mx-auto flex w-full max-w-190 flex-col gap-10 px-4 py-8">
  <PageTitle title={t("settings.title")} />
  <SettingSection id="settings-account" title={t("settings.account")}>
    <SettingRows>
      <SettingRow
        title={<label htmlFor="developer-mode">{t("…")}</label>}
        description={t("…")}
        descriptionId="developer-mode-description"
        busy={pending}
        control={<Switch id="developer-mode" aria-describedby="developer-mode-description" … />}
        problem={failed && <SettingProblem>{t("…")}</SettingProblem>}
      />
    </SettingRows>
  </SettingSection>
</div>
```

- **`SettingSection`**: a heading (`h2`) and what belongs under it, set in a
  little from the page's title. The heading names the section for screen
  readers.
- **`SettingRows`**: the section's rows, with a line between them. A section
  with one row keeps it.
- **`SettingRow`**: the setting's name and description on the left, its
  control on the right.

## Spacing

The pixel values are at the Medium interface size.

| Where | Value |
| --- | --- |
| Between sections | 40px (the page's column) |
| A section's indent from the page's title | 4px |
| Heading | 18px, semibold |
| Heading to the first row (or block) | 24px |
| Above and below a row, up to the line | 16px |
| Name to description | 4px, both 14px |
| Text to control | 64px at least, 32px on a phone |
| Row to the failure under it | 8px |

## The control

- It stands at the right edge, centered on the text. The text is at most
  576px wide. On a phone, a control with no room beside the text (192px at
  least) goes under it.
- **A choice, a switch, a number**: the control itself, saved as soon as it
  changes. While it saves, it shows the new value, stays enabled so it keeps
  focus, and ignores further changes; `busy` puts a spinner by the name.
- **Text, or something too big for a row** (a name, a URL, a list of
  locations, a script): `SettingValue`, at most 240px wide (`wide`, for
  a URL, the locations or a script: 320px), then
  `SettingEditButton`, a pencil that opens a dialog (see
  [Dialogs](dialogs.md); `RenameDialog` for a name). Something too big for
  the row shows a summary (the first location and how many there are, a
  script's number of lines). When nothing is set, the value says so ("Not
  set"). Don't turn the value into an input in place.
  On anything wider than a phone (640px), a value with less room than its
  text truncates and stays on the right with its pencil. It goes under the
  text only where not even 96px are left for the two, such as at the Large
  interface size in a small window with the sidebar open.
- **An action** (deleting a project): its button, with the description
  saying what it does.
- **A setting that follows another while unset** (the terminal font follows
  the code font): it is built as the one it follows, and its unset state
  names what it follows ("Same as the code font"); an empty number field
  means the followed value, which shows as its placeholder.

A failure goes under the row, as a `SettingProblem`, until the next try. The
row above it stays where it is, and the control shows the saved value again.
A setting changed in a dialog shows its failure in the dialog.

## Saving with the project's version

A part of a project's settings edited at length (the locations, the setup
script) is saved with the version of the project its dialog opened on, so it
never overwrites a change made elsewhere. Its dialog is
[ProjectSectionDialog](../../src/components/projects/project-section-dialog.tsx),
mounted afresh at each opening: the fields, then why a save failed, or that
the project was changed elsewhere with a button that starts the fields over
from the project as it is now ("Discard and reload" while there are edits,
which it drops without asking again; "Reload" once there are none), then
Cancel and Save. Save with nothing changed only closes; a save that goes
through closes the dialog; while it saves, nothing does. A dialog without
edits follows the project when it changes elsewhere. A folder
picker in it centers on the dialog, as in the new project dialog. An error
about one field of several (a location's path) shows under that field.

The setup script is edited in a [code editor](code.md), under a table of the
environment variables it gets: each name with a button that copies it
([CopyButton](../../src/components/copy-button.tsx)), and what it is, which
goes under the name on a phone. This dialog sets `keepsSize`: what a refused
save says takes its room from the editor, and the dialog keeps its size.

## Checking

Take a screenshot of the page next to the user's settings, in both languages
and at a phone's width: headings, rows and lines are at the same distances.
Then measure the controls (`boundingBox()`) before and after a failure under
a row, and in a dialog before and after a refused save.
