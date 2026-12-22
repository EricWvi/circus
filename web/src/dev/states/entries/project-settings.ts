// Steps on a project's settings page (`/p/<id>/settings`), whose parts are
// edited in dialogs, for the plays of several categories.

import type { Play } from "../play"

/** Presses the pencil labeled by `key` and returns the dialog it opens, which has the same title. */
async function openEditor(p: Play, key: string) {
  await p.click("button", p.t(key))
  return p.find("dialog", p.t(key))
}

export const openLocations = (p: Play) => openEditor(p, "projects.editLocations")

/** Opens the dialog of the worktree setup script; returns it and its field. */
export async function openScript(p: Play) {
  const dialog = await openEditor(p, "projects.setupScript.edit")
  return { dialog, field: await p.find("textbox", p.t("projects.setupScript.title"), { within: dialog }) }
}

/** Opens the dialog of the repository URL; returns it and its field. */
export async function openRepoUrl(p: Play) {
  const dialog = await openEditor(p, "projects.editRepoUrl")
  return { dialog, field: await p.find("textbox", p.part(p.t("projects.repoUrl")), { within: dialog }) }
}

/** Presses Save in the settings dialog. */
export const pressSave = (p: Play, dialog: Element) => p.click("button", p.t("common.save"), { within: dialog })

/** Saves the settings dialog and waits for it to close, as it does once saved. */
export async function saveAndClose(p: Play, dialog: Element) {
  await pressSave(p, dialog)
  await p.until("the dialog to close", () => !p.has("dialog"))
}

/** Presses the page's Delete and returns the dialog that asks, about the project named `name`. */
export async function openDelete(p: Play, name: string) {
  const section = await p.find("region", p.t("projects.archiveAndDelete"))
  await p.click("button", p.t("common.delete"), { within: section })
  return p.find("dialog", p.t("projects.deleteTitle", { name }))
}
