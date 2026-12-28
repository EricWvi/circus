import { NO_PLAY, type Play } from "../play"
import type { Entry } from "../registry"
import { PANEL_ID } from "../runner"
import { panelState } from "../switches"

import { noticeDetails } from "./helpers"
import { createElsewhere, editElsewhere, scriptElsewhere } from "./other-tab"
import { openDelete, openLocations, openRepoUrl, openScript, pressSave, saveAndClose } from "./project-settings"

/** A setup script with every color a shell script can have. */
const COLORFUL_SCRIPT = `#!/usr/bin/env bash
# Environment, dependencies, then a first build.
set -euo pipefail
if [ -f "$CIRCUS_PROJECT_DIR/.env" ]; then
  cp "$CIRCUS_PROJECT_DIR/.env" "$CIRCUS_WORKTREE/"
fi
export NODE_ENV=development PORT=3000
npm ci --no-audit && npm run build
echo 'ready'`

/** A script another tab saves while the dialog is open. */
const FOLLOWED_SCRIPT = `set -euo pipefail
# Python dependencies, exactly as locked.
uv sync --frozen
cp "$CIRCUS_PROJECT_DIR/.env" "$CIRCUS_WORKTREE/" 2>/dev/null || true`

/** The app's visible text, without the panel's. */
function pageText(): string {
  return [...document.body.children]
    .filter((el) => el.id !== PANEL_ID && !el.querySelector(`#${PANEL_ID}`))
    .map((el) => el.textContent ?? "")
    .join("\n")
}

/** Waits until the page shows text matching `pattern` (it may span links and other elements). */
function seeText(p: Play, pattern: RegExp, timeout?: number) {
  return p.until(`text ${pattern}`, () => pattern.test(pageText()), timeout)
}

/** Waits for the folder's notice while it prepares: a few words, or with developer mode the repository, path and time. */
function seePreparing(p: Play, cloning: boolean) {
  const brief = p.t(cloning ? "workspace.location.cloning" : "workspace.location.creating")
  const detailed = p.tp(cloning ? "workspace.cloning" : "workspace.creating")
  return p.until("the folder being prepared", () => pageText().includes(brief) || detailed.test(pageText()))
}

/**
 * Waits for a session whose folder is ready: with developer mode the line
 * recording how it was made ready, otherwise the conversation without any
 * line about the folder.
 */
const seeReadyFolder = (key: string) => (p: Play) =>
  p.until(`the ready folder (${key})`, () =>
    panelState().switches.developerMode
      ? p.tp(key).test(pageText())
      : document.querySelector('[role="log"]') !== null && document.querySelector("[data-workspace-state]") === null,
  )

const location = (p: Play, kind: "device" | "path", n: number) =>
  p.t(kind === "device" ? "projects.deviceForLocation" : "projects.pathForLocation", { n })

/**
 * Picks an option of a Radix select by keyboard: a synthetic pointer press
 * on an option lands where the trigger was pressed (0, 0), which Radix
 * takes for the opening press and ignores.
 */
async function choose(p: Play, combobox: string, option: RegExp) {
  const trigger = await p.find("combobox", combobox)
  await p.until(`${combobox} to be enabled`, () => !(trigger as HTMLButtonElement).disabled)
  trigger.focus()
  await p.press("Enter", trigger)
  const item = await p.find("option", option)
  item.focus()
  await p.press("Enter", item)
}

/** Deletes the device `name` on /devices. */
async function deleteDevice(p: Play, name: string) {
  await p.click("button", p.t("devices.actionsDevice", { name }))
  await p.click("menuitem", p.t("devices.deleteAction"))
  const dialog = await p.find("dialog", p.part(name))
  await p.click("button", p.t("devices.delete.confirm"), { within: dialog })
  await p.until(`${name} to be deleted`, () => !p.has("button", p.t("devices.actionsDevice", { name })))
}

/**
 * Waits until the devices have loaded, as the enabled Browse button of a
 * location on `device` shows: saving or creating sooner is refused.
 */
async function devicesReady(p: Play, device = "devbox") {
  const button = await p.find("button", p.t("folders.browse", { device }))
  await p.until("the devices to load", () => !(button as HTMLButtonElement).disabled)
}

/**
 * Types each value into the field (in `within`) and presses the submit
 * button, waiting for the error each one brings: a tour of the field's
 * rules, for the coverage scan; the scenario then shows its own values.
 */
async function tour(p: Play, field: HTMLElement, submit: string, cases: [value: string, error: RegExp][], within?: Element) {
  for (const [value, error] of cases) {
    await p.fill(field, value)
    await p.click("button", submit, { within })
    await p.findText(error)
  }
  await p.fill(field, "")
}

/** The new project dialog's rules the server's own checks don't decide, field by field. */
async function tourProjectRules(p: Play, dialog: Element) {
  const create = p.t("common.create")
  const long = (n: number) => "a".repeat(n)
  await tour(p, await p.find("textbox", p.t("common.name"), { within: dialog }), create, [
    [long(65), p.tp("validation.projectNameTooLong")],
    ["photo\u0007archive", p.tp("validation.projectNameControlChars")],
  ], dialog)
  await tour(p, await p.find("textbox", p.part(p.t("projects.repoUrl")), { within: dialog }), create, [
    [`https://example.com/${long(2050)}.git`, p.tp("validation.repoUrlTooLong")],
    ["https://example.com/my repo.git", p.tp("validation.repoUrlChars")],
  ], dialog)
  await tour(p, await p.find("textbox", location(p, "path", 1), { within: dialog }), create, [
    ["/home/eric/src/\u0007", p.tp("validation.pathControlChars")],
    [`/home/${long(4100)}`, p.tp("validation.pathTooLong")],
  ], dialog)
  await choose(p, location(p, "device", 1), /^eric-win/)
  await tour(p, await p.find("textbox", location(p, "path", 1), { within: dialog }), create, [
    ["\\\\?\\C:\\src\\app", p.tp("validation.pathDeviceNamespace")],
  ], dialog)
  await choose(p, location(p, "device", 1), /^devbox/)
}

/** Leaves a field, as Tab or a click elsewhere would. */
const leave = (p: Play, field: HTMLElement) =>
  p.step("leave the field", async () => {
    field.blur()
    await new Promise((resolve) => setTimeout(resolve, 150))
  })

/** Opens the new project dialog; for a user with devices, waits for devbox to be preselected. */
async function openNewProject(p: Play, devices = true) {
  await p.click("button", p.t("projects.newProject"))
  const dialog = await p.find("dialog", p.t("projects.newProject"))
  if (devices) await devicesReady(p)
  return dialog
}

/** Starts a session from the new session page's composer and waits for its page. */
async function startSession(p: Play, message: string) {
  const send = await p.find("button", p.t("session.send"))
  const box = send.closest("form")?.querySelector("textarea")
  if (!box) throw new Error("the composer has no text field")
  await p.fill(box, message)
  await p.clickOn(send, "send")
  await p.until("the session page", () => /\/s\//.test(window.location.pathname), 15_000)
}

/** Opens the folder picker of devbox's location from /p/circus/settings, with `path` typed in first if given. */
async function openPicker(p: Play, path?: string) {
  await openLocations(p)
  await devicesReady(p)
  if (path !== undefined) await p.type("textbox", location(p, "path", 2), path)
  await p.click("button", p.t("folders.browse", { device: "devbox" }))
  return p.find("dialog", p.t("folders.title", { device: "devbox" }))
}

/** Opens the folder picker, then goes to `path` by typing it. */
async function browse(p: Play, path: string, enter = false) {
  const dialog = await openPicker(p)
  const input = await p.find("combobox", p.t("folders.path"), { within: dialog })
  await p.fill(input, path)
  if (enter) await p.press("Enter", input)
  return dialog
}

/**
 * Makes toolbox's devbox location its default folder (and sets the
 * repository URL), then starts a session there from the new session page.
 */
async function prepareFolder(p: Play, repoUrl: string, device: "devbox" | "eric-win" = "devbox") {
  const locations = await openLocations(p)
  await devicesReady(p)
  await p.type("textbox", location(p, "path", device === "devbox" ? 2 : 1), "")
  await saveAndClose(p, locations)
  if (repoUrl) {
    const { dialog, field } = await openRepoUrl(p)
    await p.fill(field, repoUrl)
    await saveAndClose(p, dialog)
  }
  await p.navigate("/p/toolbox/new")
  await choose(p, p.t("projects.location"), p.part(`${device}:`))
  await startSession(p, "Prepare the folder")
}

/** Picks a row in selection mode. */
const selectRow = (p: Play, title: string) => p.click("checkbox", p.part(title))

/** Puts the session list in selection mode and picks two rows. */
const selection = async (p: Play) => {
  await p.click("button", p.t("sessionList.selectSessions"))
  await selectRow(p, "Which Vite version does web use?")
  await selectRow(p, "Spike: QUIC transport for the worker link")
}

const bulkDelete = async (p: Play) => {
  await selection(p)
  await selectRow(p, "Run the full end-to-end suite")
  await p.click("button", p.t("sessionList.delete"))
  await p.find("dialog", p.t("sessionList.deleteTitle", { count: 3 }))
}

/** Opens the page of the default folders demo's session on `device` (`?mock=workspaces`). */
const folderSession = (project: "folders" | "folder-failures", device: string) => `/p/${project}/s/${project}-${device}`

/** Waits for a session row of the sessions page to carry its folder's mark (an icon, named by its label). */
async function seeFolderMark(p: Play, failed: boolean) {
  const main = await p.find("main")
  await p.find("img", p.t(failed ? "workspace.mark.failed" : "workspace.mark.preparing"), { within: main })
}

/** Opens the delete dialog of the default folders demo's project `folders`, once the devices are known. */
async function deleteFolders(p: Play) {
  const dialog = await openDelete(p, "folders")
  await p.findText(p.tp("projects.folderStaysOffline", { device: "gone-dark" }), { within: dialog })
  return dialog
}

/** Saves the edits in circus's settings `dialog` after another tab saved the project, which refuses them. */
async function saveAfterAnotherTab(p: Play, dialog: Element) {
  await editElsewhere(p, "circus", "git@github.com:eric/circus.git")
  await pressSave(p, dialog)
  await p.findText(p.t("projects.changedElsewhere"), { within: dialog })
  await p.find("button", p.t("projects.discardAndReload"), { within: dialog })
}

/** Right-clicks a row outside selection mode (not the sidebar's link to the same session). */
const contextMenu = async (p: Play) =>
  p.rightClick("link", p.part("Fix flaky auth token refresh tests"), { within: await p.find("main") })

export const projectsEntries: Entry[] = [
  {
    id: "projects.sessionList",
    category: "projects",
    title: { en: "All sessions page", zh: "全部会话页" },
    narrow: true,
    presets: ["queue", "worker", "unread"],
    route: "/p/circus/sessions",
    keys: [
      "projects.allSessions",
      "projects.sessions",
      "projects.noSessions",
      "status.awaiting_approval",
      "status.read_only",
      "status.interrupted",
      "status.broken",
      "session.queue.stateWithReason",
      "session.queue.quota_exhaustedUnnamed",
      "session.queue.no_providerUnnamed",
      "session.queue.agent_not_installedUnnamed",
      "sessionList.states.running",
      "sessionList.states.needsYou",
      "sessionList.states.queued",
      "sessionList.unread",
      "sessionList.selectMode",
      "sessionList.selectSessions",
      "sessionList.selected",
      "sessionList.selectAll",
      "sessionList.done",
      "sessionList.markRead",
      "sessionList.markUnread",
      "sessionList.archive",
      "sessionList.delete",
      "session.rename",
      "session.renameDialog.title",
      "session.renameDialog.description",
      "session.archive",
      "session.delete.menu",
      "session.titleLabel",
      "validation.sessionTitleRequired",
      "sessionList.deleteTitle_other",
      "sessionList.deleteBody",
      "sessionList.deleteAgentsUnknown",
      "sessionList.running_one",
      "sessionList.deleteConfirm_other",
      "session.delete.ledgerTitle",
      "sessionList.ledgerBody_other",
      "session.delete.discardAndDelete",
      "projects.archived",
      "projects.noArchived",
      "projects.loadMore",
    ],
    subStates: [
      { id: "rows", title: { en: "Rows", zh: "会话行" } },
      {
        id: "noProvider",
        title: { en: "Queued for a provider: the row's hover", zh: "等提供方的排队会话：行的悬停文字" },
        route: "/p/palace/sessions",
        play: async (p) => {
          // A row's summary doesn't say which agent runs it: the reason names none.
          const text = p.t("session.queue.stateWithReason", { state: p.t("status.queued"), reason: p.t("session.queue.no_providerUnnamed") })
          await p.until("the row's hover text", () => document.querySelector(`[title="${CSS.escape(text)}"]`) !== null)
        },
      },
      {
        id: "agentMissing",
        title: { en: "Queued for its agent: the row's hover", zh: "等 agent 安装的排队会话：行的悬停文字" },
        presets: ["noagents"],
        route: "/p/toolbox/s/golangci-v2",
        play: async (p) => {
          await p.submit("Bump it")
          await p.findText(p.tp("session.queue.agent_not_installed"))
          await p.navigate("/p/toolbox/sessions")
          const text = p.t("session.queue.stateWithReason", { state: p.t("status.queued"), reason: p.t("session.queue.agent_not_installedUnnamed") })
          await p.until("the row's hover text", () => document.querySelector(`[title="${CSS.escape(text)}"]`) !== null)
        },
      },
      {
        id: "selection",
        title: { en: "Selection mode", zh: "多选模式" },
        play: async (p) => {
          await selection(p)
          await p.findText(p.t("sessionList.selected", { n: 2 }))
        },
      },
      {
        id: "contextMenu",
        title: { en: "Right-click menu", zh: "右键菜单" },
        play: async (p) => {
          await contextMenu(p)
          await p.find("menuitem", p.t("session.rename"))
        },
      },
      {
        id: "selectionMenu",
        title: { en: "Right-click on the selection", zh: "选中行的右键菜单" },
        play: async (p) => {
          await selection(p)
          await p.rightClick("checkbox", p.part("Which Vite version does web use?"))
          await p.find("menuitem", p.t("sessionList.markRead"))
        },
      },
      {
        id: "rename",
        title: { en: "Rename with an error", zh: "重命名出错" },
        play: async (p) => {
          await contextMenu(p)
          await p.click("menuitem", p.t("session.rename"))
          await p.type("textbox", p.t("session.titleLabel"), "")
          await p.click("button", p.t("common.save"))
          await p.findText(p.t("validation.sessionTitleRequired"))
        },
      },
      {
        id: "bulkDelete",
        title: { en: "Bulk delete", zh: "批量删除" },
        play: bulkDelete,
      },
      {
        id: "bulkDeleteLedger",
        title: { en: "Unmerged Ledger changes", zh: "未合并的 Ledger 改动" },
        play: async (p) => {
          await bulkDelete(p)
          await p.click("button", p.t("sessionList.deleteConfirm", { count: 3 }))
          await p.find("dialog", p.t("session.delete.ledgerTitle"))
        },
      },
      {
        id: "archivedEmpty",
        title: { en: "No archived sessions", zh: "没有归档会话" },
        play: async (p) => {
          await p.click("button", p.t("projects.archived"))
          await p.findText(p.t("projects.noArchived"))
        },
      },
      {
        id: "archivedPages",
        title: { en: "Archived pages", zh: "归档分页" },
        presets: ["archived"],
        route: "/p/palace/sessions",
        play: async (p) => {
          await p.click("button", p.t("projects.archived"))
          await p.click("button", p.t("projects.loadMore"))
        },
      },
      {
        id: "toolbox",
        title: { en: "Interrupted and queued", zh: "中断与排队" },
        route: "/p/toolbox/sessions",
      },
      {
        id: "longtext",
        title: { en: "Long names and old sessions", zh: "长名字与旧会话" },
        presets: ["longtext"],
        route: "/p/long-project/sessions",
      },
      {
        id: "empty",
        title: { en: "No sessions", zh: "没有会话" },
        presets: ["longtext"],
        route: "/p/empty-project/sessions",
        play: (p) => p.findText(p.t("projects.noSessions")).then(() => {}),
      },
    ],
  },
  {
    id: "projects.newSession",
    category: "projects",
    title: { en: "New session page", zh: "新对话页" },
    // The location picker, whose chosen device is offline (the notice under it says so).
    landmark: (p) => p.find("combobox", p.t("projects.location")).then(() => {}),
    route: "/p/toolbox/new",
    keys: [
      "projects.newSession",
      "projects.location",
      "projects.orchestrator",
      "projects.orchestratorExplanation",
      "common.offline",
      "projects.defaultPathMark",
      "projects.deviceRemoved",
      "projects.startPlaceholder",
      "projects.noLocationsNotice",
      "projects.locationMeaning",
      "projects.locationOfflineNotice",
      "models.agentNoModels.notInstalled",
      "models.agentNoModelsLink.notInstalled",
      "projects.allRevokedNotice",
    ],
    subStates: [
      {
        id: "picker",
        title: { en: "Location picker", zh: "位置选择器" },
        play: async (p) => {
          await p.click("combobox", p.t("projects.location"))
          await p.find("option", p.part("eric-win"))
        },
      },
      {
        id: "orchestrator",
        title: { en: "Orchestrator explanation", zh: "编排者说明" },
        play: async (p) => {
          await p.hoverText(p.t("projects.orchestrator"))
          await p.find("tooltip", p.t("projects.orchestratorExplanation"))
        },
      },
      {
        id: "notOrchestrator",
        title: { en: "Not an orchestrator", zh: "不是编排者" },
        play: async (p) => {
          const box = await p.click("checkbox", p.t("projects.orchestrator"))
          await p.until("unchecked", () => box.getAttribute("aria-checked") === "false")
        },
      },
      {
        id: "codexModel",
        title: { en: "A Codex model: Codex's modes and speed", zh: "Codex 模型：Codex 的权限模式与速度" },
        route: "/p/circus/new",
        play: async (p) => {
          // Both kinds, one list at a time; a Codex model links Codex's modes and its speeds.
          await p.click("button", p.tp("models.triggerLabelModel"))
          await p.click("radio", p.t("models.kinds.codex"))
          await p.click("radio", p.part("GPT-6.2 Sol"))
          await p.click("radio", p.t("models.speeds.fast"))
          await p.press("Escape")
          await p.find("button", p.tp("models.triggerLabelSpeed", { speed: p.t("models.speeds.fast") }))
          await p.click("combobox", p.t("permissionMode.choose"))
          await p.find("option", p.part(p.t("permissionMode.codexModes.autoReview.name")))
        },
      },
      {
        id: "codexModels",
        title: { en: "Claude Code and Codex models", zh: "Claude Code 与 Codex 的模型" },
        route: "/p/circus/new",
        play: async (p) => {
          await p.click("button", p.tp("models.triggerLabelModel"))
          await p.click("radio", p.t("models.kinds.codex"))
          await p.click("radio", p.part("GPT-6.2 Astra"))
          await p.find("radio", p.t("models.kinds.claude_code"))
        },
      },
      {
        id: "noAgentAny",
        title: { en: "No Claude Code on any worker", zh: "所有工作节点都没有 Claude Code" },
        presets: ["noagents"],
        route: "/p/palace/new",
        play: async (p) => {
          await choose(p, p.t("projects.location"), p.part("palace-builder:/srv/palace"))
          await p.click("button", p.tp("models.triggerLabelModel"))
          // The sentence may break in the middle (<br/>), so the hint is found by its reason.
          await p.until("the hint that no worker has it installed", () => document.querySelector("[data-no-models=notInstalled]") !== null)
        },
      },
      {
        id: "singleOffline",
        title: { en: "Only location offline", zh: "唯一的位置离线" },
        route: "/",
        play: async (p) => {
          const dialog = await openNewProject(p)
          await choose(p, location(p, "device", 1), p.part("eric-win"))
          await p.type("textbox", location(p, "path", 1), "C:\\src\\winproj", { within: dialog })
          await p.type("textbox", p.t("common.name"), "winproj", { within: dialog })
          await p.click("button", p.t("common.create"), { within: dialog })
          await seeText(p, p.tp("projects.locationOfflineNotice", { device: "eric-win" }))
        },
      },
      {
        id: "deviceRemoved",
        title: { en: "Removed device in the picker", zh: "选择器里有已移除的设备" },
        route: "/devices",
        play: async (p) => {
          await deleteDevice(p, "devbox")
          await p.navigate("/p/toolbox/new")
          await p.click("combobox", p.t("projects.location"))
          await p.find("option", p.part(p.t("projects.deviceRemoved")))
        },
      },
      {
        id: "emptyProject",
        title: { en: "Seeded project without locations", zh: "预置的没有位置的项目" },
        presets: ["longtext"],
        route: "/p/empty-project/new",
        play: (p) => seeText(p, p.tp("projects.noLocationsNotice")),
      },
      {
        id: "allRevoked",
        title: { en: "Every location's device removed", zh: "所有位置的设备都已移除" },
        route: "/devices",
        play: async (p) => {
          await deleteDevice(p, "palace-builder")
          await deleteDevice(p, "eric-mbp")
          await p.navigate("/p/palace/new")
          await seeText(p, p.tp("projects.allRevokedNotice"))
        },
      },
    ],
  },
  {
    id: "projects.newProject",
    category: "projects",
    title: { en: "New project dialog", zh: "新建项目对话框" },
    route: "/",
    play: async (p) => {
      await openNewProject(p)
    },
    keys: [
      "projects.newProject",
      "projects.locations",
      "projects.deviceForLocation",
      "projects.pathForLocation",
      "projects.removeLocation",
      "projects.addLocation",
      "projects.defaultPathMark",
      "projects.defaultPathHint",
      "projects.repoUrl",
      "projects.optional",
      "projects.repoUrlPlaceholder",
      "projects.repoUrlForms",
      "projects.repoUrlReadFrom",
      "projects.locationSharedOne",
      "projects.repoUrlFolderUses",
      "projects.useRepoUrl",
      "projects.noDevices",
      "projects.noDevicesToAdd",
      "common.name",
      "common.create",
      "validation.pathNotAbsolute",
      "validation.projectNameTaken",
      "validation.repoUrlInvalid",
      "validation.deviceRequired",
    ],
    subStates: [
      { id: "default", title: { en: "Empty form", zh: "空表单" } },
      {
        id: "fromFolder",
        title: { en: "Filled from a folder", zh: "根据文件夹填写" },
        play: async (p) => {
          const dialog = await openNewProject(p)
          const path = await p.type("textbox", location(p, "path", 1), "/home/eric/src/circus", { within: dialog })
          await leave(p, path)
          await seeText(p, p.tp("projects.repoUrlReadFrom"))
        },
      },
      {
        id: "urlDiffers",
        title: { en: "Folder uses another URL", zh: "文件夹用的是另一个 URL" },
        play: async (p) => {
          const dialog = await openNewProject(p)
          await p.type("textbox", p.part(p.t("projects.repoUrl")), "https://example.com/other.git", { within: dialog })
          const path = await p.type("textbox", location(p, "path", 1), "/home/eric/src/dotfiles", { within: dialog })
          await leave(p, path)
          await p.find("button", p.t("projects.useRepoUrl"))
        },
      },
      {
        id: "invalid",
        title: { en: "Validation errors", zh: "校验错误" },
        play: async (p) => {
          const dialog = await openNewProject(p)
          await tourProjectRules(p, dialog)
          await p.type("textbox", location(p, "path", 1), "relative", { within: dialog })
          await p.type("textbox", p.part(p.t("projects.repoUrl")), "not-a-url", { within: dialog })
          await p.type("textbox", p.t("common.name"), "palace", { within: dialog })
          await p.click("button", p.t("common.create"), { within: dialog })
          await p.findText(p.tp("validation.pathNotAbsolute"))
        },
      },
      {
        id: "nameRace",
        title: { en: "Name taken in another tab", zh: "名字在另一个标签页被占用" },
        play: async (p) => {
          const dialog = await openNewProject(p)
          await p.type("textbox", location(p, "path", 1), "/home/eric/src/photos", { within: dialog })
          // A name of its own: one taken from the folder would move on to "-2".
          await p.type("textbox", p.t("common.name"), "photo-archive", { within: dialog })
          await createElsewhere(p, "photo-archive")
          await p.click("button", p.t("common.create"), { within: dialog })
          await p.findText(p.tp("validation.projectNameTaken", { name: "photo-archive" }))
        },
      },
      {
        id: "noDevices",
        title: { en: "User without devices", zh: "没有设备的用户" },
        account: "dev",
        play: async (p) => {
          const dialog = await openNewProject(p, false)
          await p.hover("button", p.t("projects.addLocation"), { within: dialog })
          await p.click("button", p.t("common.create"), { within: dialog })
          await p.findText(p.t("validation.deviceRequired"))
        },
      },
    ],
  },
  {
    id: "projects.settings",
    category: "projects",
    title: { en: "Project settings", zh: "项目设置" },
    route: "/p/circus/settings",
    keys: [
      "projects.projectSettings",
      "projects.general",
      "common.name",
      "projects.nameDescription",
      "projects.renameProject",
      "projects.repoUrl",
      "projects.repoUrlDescription",
      "projects.notSet",
      "projects.editRepoUrl",
      "projects.repoUrlFolderUses",
      "projects.repoUrlReadFrom",
      "projects.useRepoUrl",
      "projects.sessionSettings",
      "projects.locations",
      "projects.locationsDescription",
      "projects.locationsMore_other",
      "projects.editLocations",
      "projects.setupScript.title",
      "projects.setupScript.rowDescription",
      "projects.setupScript.lines_one",
      "projects.setupScript.lines_other",
      "projects.setupScript.edit",
      "projects.setupScript.description",
      "projects.setupScript.variables",
      "projects.setupScript.worktreeVariable",
      "projects.setupScript.projectDirVariable",
      "common.copyNamed",
      "code.leaveHint",
      "projects.setupScript.size",
      "projects.setupScript.sizeOver",
      "projects.ledgerAndIssues",
      "projects.ledgerAndIssuesDescription",
      "common.save",
      "projects.archiveAndDelete",
      "projects.archiveProject",
      "projects.archiveDescription",
      "projects.archive",
      "projects.deleteProject",
      "projects.deleteDescription",
      "projects.deleteTitle",
      "projects.deleteAllData",
      "validation.projectNameTaken",
      "validation.repoUrlInvalid",
      "validation.setupScriptTooLong",
      "projects.changedElsewhere",
      "projects.discardAndReload",
    ],
    subStates: [
      { id: "circus", title: { en: "With a setup script", zh: "有启动脚本" } },
      {
        id: "palace",
        title: { en: "Without a setup script", zh: "没有启动脚本" },
        route: "/p/palace/settings",
      },
      {
        id: "rename",
        title: { en: "Rename dialog with a taken name", zh: "重命名对话框，名字已被占用" },
        play: async (p) => {
          await p.click("button", p.t("projects.renameProject"))
          const dialog = await p.find("dialog", p.t("projects.renameProject"))
          await p.type("textbox", p.t("common.name"), "palace", { within: dialog })
          await p.click("button", p.t("common.save"), { within: dialog })
          await p.findText(p.tp("validation.projectNameTaken", { name: "palace" }))
        },
      },
      {
        id: "repoUrl",
        title: { en: "Repository URL dialog with a folder's URL", zh: "仓库地址对话框，有文件夹的地址" },
        play: async (p) => {
          const { dialog } = await openRepoUrl(p)
          await p.find("button", p.t("projects.useRepoUrl"), { within: dialog })
        },
      },
      {
        id: "repoUrlUsed",
        title: { en: "Folder's URL used", zh: "已改用文件夹的地址" },
        play: async (p) => {
          const { dialog } = await openRepoUrl(p)
          await p.click("button", p.t("projects.useRepoUrl"), { within: dialog })
          await seeText(p, p.tp("projects.repoUrlReadFrom"))
        },
      },
      {
        id: "repoUrlInvalid",
        title: { en: "Invalid repository URL", zh: "仓库地址无效" },
        play: async (p) => {
          const { dialog, field } = await openRepoUrl(p)
          await p.fill(field, "not-a-url")
          await pressSave(p, dialog)
          await p.findText(p.tp("validation.repoUrlInvalid"))
        },
      },
      {
        id: "locations",
        title: { en: "Locations dialog", zh: "位置对话框" },
        play: async (p) => {
          await openLocations(p)
          await devicesReady(p)
        },
      },
      {
        id: "script",
        title: { en: "Setup script dialog", zh: "初始化脚本对话框" },
        play: async (p) => {
          await openScript(p)
        },
      },
      {
        id: "scriptHighlighted",
        title: { en: "Setup script dialog with every color", zh: "初始化脚本对话框，各种语法颜色" },
        play: async (p) => {
          const { field } = await openScript(p)
          await p.fill(field, COLORFUL_SCRIPT)
          await p.until("the script to be colored", () =>
            ["comment", "keyword", "function", "constant", "string"].every((kind) => field.querySelector(`.code-${kind}`) !== null),
          )
        },
      },
      {
        id: "saved",
        title: { en: "Setup script saved", zh: "初始化脚本已保存" },
        play: async (p) => {
          const { dialog, field } = await openScript(p)
          await p.fill(field, "npm ci")
          await saveAndClose(p, dialog)
          await p.findText(p.t("projects.setupScript.lines", { count: 1 }))
        },
      },
      {
        id: "scriptOver",
        title: { en: "Script over the limit", zh: "脚本超出上限" },
        play: async (p) => {
          const { dialog, field } = await openScript(p)
          // First a NUL character, which a script can't hold either.
          await p.fill(field, "echo \u0000")
          await pressSave(p, dialog)
          await p.findText(p.t("validation.setupScriptNul"))
          await p.fill(field, `echo ${"x".repeat(16_500)}`)
          await pressSave(p, dialog)
          await p.findText(p.tp("validation.setupScriptTooLong"))
          await seeText(p, p.tp("projects.setupScript.sizeOver"))
        },
      },
      {
        id: "delete",
        title: { en: "Delete dialog", zh: "删除对话框" },
        play: async (p) => {
          await openDelete(p, "circus")
        },
      },
      {
        id: "changedElsewhere",
        title: { en: "Changed in another tab", zh: "在另一个标签页被修改" },
        play: async (p) => {
          const { dialog, field } = await openScript(p)
          await p.fill(field, "npm ci")
          await saveAfterAnotherTab(p, dialog)
        },
      },
      {
        id: "discarded",
        title: { en: "Edits discarded and reloaded", zh: "已放弃修改并重新载入" },
        play: async (p) => {
          const { dialog, field } = await openScript(p)
          const saved = field.textContent
          await p.fill(field, "npm ci")
          await saveAfterAnotherTab(p, dialog)
          await p.click("button", p.t("projects.discardAndReload"), { within: dialog })
          await p.until("the saved script to be back", () => field.textContent === saved)
        },
      },
      {
        id: "followed",
        title: { en: "Script dialog follows another tab", zh: "脚本对话框跟随另一个标签页" },
        play: async (p) => {
          // Open and untouched, the dialog takes what another tab saves.
          const { field } = await openScript(p)
          await scriptElsewhere(p, "circus", FOLLOWED_SCRIPT)
          await p.until("the script saved elsewhere to show", () => field.textContent?.includes("uv sync --frozen") === true)
        },
      },
    ],
  },
  {
    id: "projects.locations",
    category: "projects",
    title: { en: "Location editor", zh: "位置编辑器" },
    route: "/p/toolbox/settings",
    play: async (p) => {
      await openLocations(p)
      await devicesReady(p)
    },
    keys: [
      "projects.editLocations",
      "projects.locationsDescription",
      "projects.device",
      "projects.deviceForLocation",
      "projects.pathForLocation",
      "projects.removeLocation",
      "projects.addLocation",
      "common.offline",
      "folders.browse",
      "folders.deviceOffline",
      "projects.defaultPathMark",
      "projects.defaultPathHint",
      "projects.locationSharedOne",
      "projects.locationSharedTwo",
      "projects.locationSharedMany",
      "validation.pathNotAbsolute",
      "validation.locationDuplicate",
      "validation.defaultLocationDuplicate",
      "projects.removedMark",
      "validation.deviceRevoked",
      "projects.maxLocations",
      "projects.changedElsewhere",
      "projects.discardAndReload",
    ],
    subStates: [
      {
        id: "changedElsewhere",
        title: { en: "Changed in another tab", zh: "在另一个标签页被修改" },
        route: "/p/circus/settings",
        play: async (p) => {
          const dialog = await openLocations(p)
          await devicesReady(p)
          await p.type("textbox", location(p, "path", 2), "/home/eric/src/palace")
          await saveAfterAnotherTab(p, dialog)
        },
      },
      {
        id: "offline",
        title: { en: "Offline device row", zh: "离线设备的行" },
        play: async (p) => {
          await openLocations(p)
          await devicesReady(p)
          await p.hover("button", p.t("folders.browse", { device: "eric-win" }))
          await p.findText(p.t("folders.deviceOffline", { device: "eric-win" }))
        },
      },
      {
        id: "variety",
        title: { en: "Every row state at once", zh: "同时显示各种行状态" },
        play: async (p) => {
          const dialog = await openLocations(p)
          await devicesReady(p)
          await p.type("textbox", location(p, "path", 2), "")
          await p.type("textbox", location(p, "path", 1), "relative")
          await p.click("button", p.t("projects.addLocation"))
          await p.type("textbox", location(p, "path", 3), "/Users/eric/src/circus")
          await p.click("button", p.t("projects.addLocation"))
          await p.type("textbox", location(p, "path", 4), "/Users/eric/src/circus")
          await p.click("button", p.t("projects.addLocation"))
          await choose(p, location(p, "device", 5), p.part("devbox"))
          await pressSave(p, dialog)
          await p.findText(p.tp("validation.locationDuplicate"))
        },
      },
      {
        id: "removed",
        title: { en: "Removed device", zh: "已移除的设备" },
        route: "/devices",
        play: async (p) => {
          await deleteDevice(p, "devbox")
          await p.navigate("/p/toolbox/settings")
          const dialog = await openLocations(p)
          // Saved locations aren't checked until one of them changes.
          await p.type("textbox", location(p, "path", 1), "C:\\src\\toolbox")
          await pressSave(p, dialog)
          await p.findText(p.tp("validation.deviceRevoked"))
        },
      },
      {
        id: "shared",
        title: { en: "Shared with two and more projects", zh: "与两个及更多项目共用" },
        presets: ["shared"],
        route: "/p/circus/settings",
        play: async (p) => {
          await openLocations(p)
          await seeText(p, p.tp("projects.locationSharedTwo", { first: "circus-docs", second: "circus-web" }))
          await seeText(p, p.tp("projects.locationSharedMany", { more: 1 }))
        },
      },
      {
        id: "max",
        title: { en: "16 locations", zh: "16 个位置" },
        play: async (p) => {
          await openLocations(p)
          await devicesReady(p)
          for (let i = 0; i < 14; i++) await p.click("button", p.t("projects.addLocation"))
          // Focus moves to the reason's wrapper as the button turns
          // disabled, which can keep the first hover's tooltip shut.
          for (let i = 0; ; i++) {
            await p.hover("button", p.t("projects.addLocation"))
            if (p.has("tooltip", p.tp("projects.maxLocations"))) break
            if (i === 4) await p.findText(p.tp("projects.maxLocations"))
          }
        },
      },
    ],
  },
  {
    id: "projects.folderPicker",
    category: "projects",
    title: { en: "Folder picker", zh: "文件夹选择器" },
    route: "/p/circus/settings",
    play: async (p) => {
      await openPicker(p)
    },
    keys: [
      "folders.title",
      "folders.path",
      "folders.list",
      "folders.parent",
      "folders.gitRepository",
      "folders.symlink",
      "folders.showHidden",
      "folders.select",
      "folders.empty",
      "folders.noMatch",
      "folders.openTyped",
      "folders.truncated",
      "folders.startFailed",
      "folders.pathError.invalid_path",
      "folders.pathError.not_found",
      "folders.pathError.not_directory",
      "folders.pathError.permission_denied",
      "folders.pathError.timeout",
      "folders.requestError.busy",
      "folders.requestError.unavailable",
      "folders.requestError.timeout",
      "folders.requestError.offline",
      "folders.requestError.gone",
      "folders.pathError.io",
      "errors.generic",
      "common.tryAgain",
    ],
    subStates: [
      {
        id: "repos",
        title: { en: "Repositories and links", zh: "仓库与链接" },
        play: async (p) => {
          const dialog = await browse(p, "~/src/")
          await p.find("option", p.part("shared"), { within: dialog })
        },
      },
      {
        id: "hidden",
        title: { en: "Hidden folders", zh: "隐藏文件夹" },
        play: async (p) => {
          const dialog = await browse(p, "~/")
          const box = await p.find("checkbox", p.t("folders.showHidden"), { within: dialog })
          if (box.getAttribute("aria-checked") !== "true") await p.clickOn(box, "show hidden folders")
          await p.find("option", p.part(".config"), { within: dialog })
        },
      },
      {
        id: "empty",
        title: { en: "Empty folder", zh: "空文件夹" },
        play: async (p) => {
          await browse(p, "~/Downloads/")
          await p.findText(p.t("folders.empty"))
        },
      },
      {
        id: "noMatch",
        title: { en: "No match", zh: "没有匹配" },
        play: async (p) => {
          await browse(p, "~/src/zzz")
          await p.findText(p.t("folders.noMatch", { filter: "zzz" }))
        },
      },
      {
        id: "openTyped",
        title: { en: "A hidden folder typed", zh: "输入了隐藏文件夹" },
        play: async (p) => {
          await browse(p, "~/.cache")
          await p.findText(p.tp("folders.openTyped"))
        },
      },
      {
        id: "truncated",
        title: { en: "Over 1000 folders", zh: "超过 1000 个文件夹" },
        play: async (p) => {
          await browse(p, "~/many-folders/")
          await p.findText(p.tp("folders.truncated"))
        },
      },
      {
        id: "slow",
        title: { en: "Slow listing", zh: "列表加载缓慢" },
        play: async (p) => {
          const dialog = await browse(p, "/mnt/slow/")
          await p.click("button", p.t("folders.select"), { within: dialog })
        },
      },
      {
        id: "startFailed",
        title: { en: "Start folder failed", zh: "起始文件夹打不开" },
        play: async (p) => {
          await openPicker(p, "/home/eric/nope")
          await p.findText(p.tp("folders.startFailed"))
        },
      },
      {
        id: "notFound",
        title: { en: "Not found", zh: "文件夹不存在" },
        play: async (p) => {
          await browse(p, "/nope/")
          await p.findText(p.t("folders.pathError.not_found"))
        },
      },
      {
        id: "notDirectory",
        title: { en: "A file", zh: "是文件而不是文件夹" },
        play: async (p) => {
          await browse(p, "~/README.md", true)
          await p.findText(p.t("folders.pathError.not_directory"))
        },
      },
      {
        id: "invalidPath",
        title: { en: "Invalid path", zh: "路径无效" },
        play: async (p) => {
          await browse(p, "foo", true)
          await p.findText(p.t("folders.pathError.invalid_path"))
        },
      },
      {
        id: "denied",
        title: { en: "Permission denied", zh: "没有权限" },
        play: async (p) => {
          await browse(p, "~/private/")
          await p.findText(p.t("folders.pathError.permission_denied"))
        },
      },
      {
        id: "pathTimeout",
        title: { en: "Folder timed out", zh: "读取文件夹超时" },
        play: async (p) => {
          await browse(p, "/mnt/stale-nfs/")
          await p.findText(p.t("folders.pathError.timeout"))
        },
      },
      {
        id: "busy",
        title: { en: "Device busy", zh: "设备繁忙" },
        play: async (p) => {
          await browse(p, "/mnt/busy/")
          await p.findText(p.t("folders.requestError.busy", { device: "devbox" }))
        },
      },
      {
        id: "unavailable",
        title: { en: "Device not answering", zh: "设备没有应答" },
        play: async (p) => {
          await browse(p, "/mnt/unreachable/")
          await p.findText(p.t("folders.requestError.unavailable", { device: "devbox" }))
        },
      },
      {
        id: "requestTimeout",
        title: { en: "Request timed out", zh: "请求超时" },
        play: async (p) => {
          await browse(p, "/mnt/hung/")
          await p.findText(p.t("folders.requestError.timeout", { device: "devbox" }))
        },
      },
      {
        id: "linkedRepo",
        title: { en: "Link to a repository", zh: "指向仓库的链接" },
        play: async (p) => {
          const dialog = await browse(p, "~/src/")
          await p.find("option", p.part("repo-link"), { within: dialog })
        },
      },
      {
        id: "io",
        title: { en: "Folder unreadable", zh: "文件夹读取失败" },
        play: async (p) => {
          await browse(p, "/mnt/bad-disk/")
          await p.findText(p.t("folders.pathError.io"))
        },
      },
      {
        id: "offline",
        title: { en: "Device went offline", zh: "设备已离线" },
        play: async (p) => {
          await browse(p, "/mnt/drops-offline/")
          await p.findText(p.t("folders.requestError.offline", { device: "devbox" }))
        },
      },
      {
        id: "gone",
        title: { en: "Device removed", zh: "设备已移除" },
        play: async (p) => {
          await browse(p, "/mnt/removed-device/")
          await p.findText(p.t("folders.requestError.gone", { device: "devbox" }))
        },
      },
      {
        id: "other",
        title: { en: "Other request error", zh: "其他请求错误" },
        play: async (p) => {
          await browse(p, "/mnt/strange/")
          await p.findText(p.t("errors.generic"))
        },
      },
    ],
  },
  {
    id: "projects.workspace",
    category: "projects",
    title: { en: "Default folder preparation", zh: "默认文件夹准备" },
    route: "/p/toolbox/settings",
    keys: [
      "workspace.creating",
      "workspace.cloning",
      "workspace.event.creating",
      "workspace.event.created",
      "workspace.event.cloning",
      "workspace.event.cloned",
      "workspace.mark.preparing",
      "workspace.mark.failed",
      "workspace.waiting.deviceOffline",
      "workspace.waiting.retry",
      "workspace.waiting.daemonOutdated",
      "workspace.failed",
      "workspace.details",
      "workspace.retry",
      "workspace.reason.notEmpty",
      "workspace.reason.remoteMismatch",
      "workspace.reason.cloneFailed",
      "workspace.reason.noSpace",
      "projects.alsoDeleteFolder",
      "notifications.projectFolderLeft",
      "notifications.details",
      "projects.folderNotDeleted",
      "time.elapsedSeconds",
    ],
    // The base view: a folder being created (no repository URL).
    play: async (p) => {
      await prepareFolder(p, "")
      await seePreparing(p, false)
    },
    subStates: [
      {
        id: "cloning",
        title: { en: "Cloning", zh: "克隆中" },
        play: async (p) => {
          await prepareFolder(p, "https://github.com/eric/toolbox.git")
          await seePreparing(p, true)
        },
      },
      {
        id: "slow",
        title: { en: "Slow clone", zh: "克隆缓慢" },
        play: async (p) => {
          await prepareFolder(p, "https://example.com/slow.git")
          await seePreparing(p, true)
        },
      },
      {
        id: "waitingDevice",
        title: { en: "Waiting for the device", zh: "等待设备上线" },
        play: async (p) => {
          await prepareFolder(p, "https://example.com/offline.git")
          await seeText(p, p.tp("workspace.waiting.deviceOffline"))
        },
      },
      {
        id: "offlineForever",
        title: { en: "Device offline", zh: "设备离线" },
        play: async (p) => {
          await prepareFolder(p, "", "eric-win")
          await seeText(p, p.tp("workspace.waiting.deviceOffline", { device: "eric-win" }))
        },
      },
      {
        id: "outdated",
        title: { en: "Needs a circus update", zh: "需要更新 circus" },
        play: async (p) => {
          await prepareFolder(p, "https://example.com/outdated.git")
          await seeText(p, p.tp("workspace.waiting.daemonOutdated"))
        },
      },
      {
        id: "failedNotEmpty",
        title: { en: "Folder not empty", zh: "文件夹不为空" },
        play: async (p) => {
          await prepareFolder(p, "https://example.com/not-empty.git")
          await seeText(p, p.tp("workspace.reason.notEmpty"), 15_000)
        },
      },
      {
        id: "failedMismatch",
        title: { en: "Different remote", zh: "远程仓库不同" },
        play: async (p) => {
          await prepareFolder(p, "https://example.com/mismatch.git")
          await seeText(p, p.tp("workspace.reason.remoteMismatch"), 15_000)
        },
      },
      {
        id: "failedClone",
        title: { en: "Clone failed", zh: "克隆失败" },
        play: async (p) => {
          await prepareFolder(p, "https://example.com/clone-fails.git")
          await seeText(p, p.tp("workspace.reason.cloneFailed"), 15_000)
        },
      },
      {
        id: "failedNoSpace",
        title: { en: "Out of space", zh: "空间不足" },
        play: async (p) => {
          await prepareFolder(p, "https://example.com/no-space.git")
          await seeText(p, p.tp("workspace.reason.noSpace"), 15_000)
        },
      },
      {
        id: "deleteFails",
        title: { en: "Folder not deleted", zh: "文件夹未能删除" },
        play: async (p) => {
          await prepareFolder(p, "https://example.com/remove-fails.git")
          await seeText(p, p.tp("workspace.event.cloned"), 15_000)
          await p.navigate("/p/toolbox/settings")
          const dialog = await openDelete(p, "toolbox")
          await p.click("checkbox", p.tp("projects.alsoDeleteFolder", { device: "devbox" }), { within: dialog })
          await p.click("button", p.t("common.delete"), { within: dialog })
          const center = await noticeDetails(p, p.tp("notifications.projectFolderLeft", { device: "devbox" }))
          await p.findText(p.tp("projects.folderNotDeleted", { device: "devbox" }), { within: center })
        },
      },
    ],
  },
  {
    id: "projects.folders",
    category: "projects",
    title: { en: "Every default folder state", zh: "默认文件夹的所有状态" },
    presets: ["workspaces"],
    route: "/p/folders/sessions",
    // The base view: the sessions waiting for their folders.
    play: (p) => seeFolderMark(p, false),
    keys: [
      "workspace.mark.preparing",
      "workspace.mark.failed",
      "workspace.waiting.retry",
      "workspace.waiting.deviceOffline",
      "workspace.waiting.daemonOutdated",
      "workspace.creating",
      "workspace.cloning",
      "workspace.failed",
      "workspace.details",
      "workspace.retry",
      "workspace.event.creating",
      "workspace.event.cloning",
      "workspace.event.created",
      "workspace.event.cloned",
      "workspace.event.usedRepository",
      "workspace.event.usedEmpty",
      "workspace.event.ready",
      "workspace.location.creating",
      "workspace.location.cloning",
      "workspace.reason.notEmpty",
      "workspace.reason.remoteMismatch",
      "workspace.reason.remoteMismatchUnknown",
      "workspace.reason.pathConflict",
      "workspace.reason.gitUnavailable",
      "workspace.reason.cloneFailed",
      "workspace.reason.noSpace",
      "workspace.reason.permissionDenied",
      "workspace.reason.homeUnknown",
      "workspace.reason.unsupportedOs",
      "workspace.reason.timeout",
      "workspace.reason.interrupted",
      "workspace.reason.deviceRevoked",
      "workspace.reason.refused",
      "workspace.reason.busy",
      "workspace.reason.other",
      "time.elapsedSeconds",
      "time.elapsedMinutes",
      "time.elapsedHours",
      "projects.alsoDeleteFolder",
      "projects.folderStaysOffline",
      "notifications.projectFolderLeft",
      "projects.folderKept",
    ],
    subStates: [
      {
        id: "failedList",
        title: { en: "Sessions whose folder failed", zh: "文件夹准备失败的会话" },
        route: "/p/folder-failures/sessions",
        play: (p) => seeFolderMark(p, true),
      },
      { id: "retry", title: { en: "Starts shortly", zh: "即将开始" }, route: folderSession("folders", "fresh-box"), play: NO_PLAY, landmark: "workspace.waiting.retry" },
      { id: "waitingDevice", title: { en: "Waiting for the device", zh: "等待设备上线" }, route: folderSession("folders", "sleepy-nuc"), play: NO_PLAY, landmark: "workspace.waiting.deviceOffline" },
      { id: "outdated", title: { en: "Waiting for an update", zh: "等待更新" }, route: folderSession("folders", "old-daemon"), play: NO_PLAY, landmark: "workspace.waiting.daemonOutdated" },
      { id: "creating", title: { en: "Creating", zh: "创建中" }, route: folderSession("folders", "blank-box"), play: NO_PLAY, landmark: (p) => seePreparing(p, false) },
      { id: "hours", title: { en: "Cloning for over an hour", zh: "克隆超过一小时" }, route: folderSession("folders", "slow-link"), play: NO_PLAY, landmark: (p) => seePreparing(p, true) },
      {
        id: "usedRepository",
        title: { en: "Existing repository used", zh: "使用已有仓库" },
        route: folderSession("folders", "had-repo"),
        play: NO_PLAY,
        landmark: seeReadyFolder("workspace.event.usedRepository"),
      },
      { id: "usedEmpty", title: { en: "Empty folder used", zh: "使用空文件夹" }, route: folderSession("folders", "had-empty"), play: NO_PLAY, landmark: seeReadyFolder("workspace.event.usedEmpty") },
      {
        id: "readyUnknown",
        title: { en: "Ready, no action recorded", zh: "就绪但没有记录操作" },
        route: folderSession("folders", "old-ready"),
        play: NO_PLAY,
        landmark: seeReadyFolder("workspace.event.ready"),
      },
      {
        id: "failedDetails",
        title: { en: "Failed with details", zh: "失败及详情" },
        route: folderSession("folder-failures", "clone-fail-box"),
        play: async (p) => {
          await p.click("button", p.t("workspace.details"))
          await p.findText(p.part("Repository not found"))
        },
      },
      { id: "windows", title: { en: "Windows device", zh: "Windows 设备" }, route: folderSession("folder-failures", "win-lab"), play: NO_PLAY, landmark: "workspace.failed" },
      {
        id: "mismatchUnknown",
        title: { en: "Another remote, not named", zh: "远程不同但未说明" },
        route: folderSession("folder-failures", "fork-box-2"),
        play: NO_PLAY,
        landmark: "workspace.reason.remoteMismatchUnknown",
      },
      {
        id: "deleteDialog",
        title: { en: "Deleting with folders", zh: "连同文件夹一起删除" },
        route: "/p/folders/settings",
        play: async (p) => {
          await deleteFolders(p)
        },
      },
      {
        id: "folderKept",
        title: { en: "Folder kept on deletion", zh: "删除时保留了文件夹" },
        route: "/p/folders/settings",
        play: async (p) => {
          const dialog = await deleteFolders(p)
          await p.click("checkbox", p.tp("projects.alsoDeleteFolder", { device: "flaky-link" }), { within: dialog })
          await p.click("checkbox", p.tp("projects.alsoDeleteFolder", { device: "cloned-here" }), { within: dialog })
          await p.click("button", p.t("common.delete"), { within: dialog })
          const center = await noticeDetails(p, p.tp("notifications.projectFolderLeft", { device: "flaky-link" }))
          await p.findText(p.tp("projects.folderKept", { device: "flaky-link" }), { within: center })
        },
      },
    ],
  },
]
