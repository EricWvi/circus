import type { Play } from "../play"
import type { Entry } from "../registry"
import { productNamed, sidebarRow, sidebarState } from "./helpers"

async function openMenu(p: Play) {
  await p.click("button", p.t("session.actions"))
  await p.find("menu")
}

async function openDelete(p: Play, title: string) {
  await openMenu(p)
  await p.click("menuitem", p.t("session.delete.menu"))
  await p.find("dialog", title)
}

async function rename(p: Play, title: string) {
  await openMenu(p)
  await p.click("menuitem", p.t("session.rename"))
  const field = await p.find("textbox", p.t("session.titleLabel"))
  await p.fill(field, title)
  await p.click("button", p.t("common.save"))
}

// "Model: … Change" matches every form of the trigger's label.
const openModels = async (p: Play) => {
  await p.click("button", p.tp("models.triggerLabelModel"))
  await p.find("dialog", p.t("models.label"))
}

/** Opens the model panel, picks `speed` in it and closes it. */
async function pickSpeed(p: Play, speed: "fast" | "ultrafast") {
  await openModels(p)
  await p.click("radio", p.t(`models.speeds.${speed}`))
  await p.press("Escape")
}

/** Opens the context ring's card. */
const openContext = async (p: Play) => {
  await p.click("button", p.tp("session.context.ring"))
  await p.find("dialog", p.t("session.context.cardLabel"))
}

async function openLibraryPicker(p: Play) {
  await p.click("button", p.t("session.attachments.attach"))
  await p.click("menuitem", p.t("session.attachments.chooseFromLibrary"))
  return p.find("dialog", p.t("library.picker.title"))
}

const DEV_SERVER = "Start the Web UI dev server"
const VET = "Vet the Go packages"
const LOST = "Follow the server log"

/** Opens the header's task list (e2e-speedup has one task running). */
const openTaskList = async (p: Play) => {
  await p.click("button", p.t("session.bgtask.count", { count: 1 }))
  await p.find("dialog", p.t("session.bgtask.listTitle"))
}

/** Opens e2e-speedup's group of five background calls and the dev server's card in it. */
async function openTaskGroup(p: Play) {
  await p.click("button", p.tp("session.tool.group", {}, { count: 5 }))
  await p.click("button", p.part(DEV_SERVER))
}

/** The Show diff button of the Ledger change whose path contains `path`. */
async function showDiff(p: Play, path: string) {
  await p.step(`show the diff of ${path}`, async () => {
    await p.find("button", p.tp("sessionLedger.showDiff"))
    const button = p.all("button", p.tp("sessionLedger.showDiff")).find((b) => b.getAttribute("aria-label")?.includes(path))
    if (!button) throw new Error(`no change of ${path}`)
    await p.clickOn(button, `show the diff of ${path}`)
  })
}

/** Opens the Ledger drawer from the header's button, whatever state it shows. */
async function openAnyLedger(p: Play) {
  const names = [p.tp("sessionLedger.entryMutedLabel"), p.tp("sessionLedger.entryLabelProblems"), p.tp("sessionLedger.entryLabel")]
  await p.until("the Ledger button", () => names.some((n) => p.has("button", n)))
  await p.click("button", names.find((n) => p.has("button", n))!)
  await p.find("dialog", p.t("sessionLedger.title"))
}

/** A `ledgerstates` session: its drawer open, then `then`. */
const ledgerDemo = (id: string, title: { en: string; zh: string }, then: (p: Play) => Promise<unknown>, route = `/p/circus/s/ledger-${id}`) => ({
  id,
  title,
  presets: ["ledgerstates" as const],
  route,
  play: async (p: Play) => {
    await openAnyLedger(p)
    await then(p)
  },
})

/** Merges from the open drawer and waits for the refusal `code`. */
const refusedMerge = (code: string) => async (p: Play) => {
  await p.click("button", p.t("sessionLedger.merge.button"))
  await p.findText(p.t(`sessionLedger.mergeError.${code}`))
}

/** The snapshot errors of the `ledgerstates` demo, each a session of its own. */
const LEDGER_ERRORS = [
  "unspecified",
  "invalid_request",
  "state_dir_unknown",
  "unsupported_os",
  "path_conflict",
  "no_space",
  "absent",
  "stale",
  "busy",
  "io",
  "not_owned",
  "cross_device",
  "work_root_missing",
  "timeout",
]

/** The Ledger panel's line of a merged changeset: its time, and its numbers when `numbered`. */
function mergedLine(p: Play, numbered: boolean): RegExp {
  const esc = (t: string) => t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
  const [before = "", after = ""] = p.t(numbered ? "sessionLedger.mergedAt" : "sessionLedger.mergedNoNumbers", { time: "\u0000" }).split("\u0000")
  return new RegExp(`^${esc(before)}[0-9:.\\sAPMapm上下午]+${esc(after.trim())}`)
}

const openLedger = async (p: Play, count: number) => {
  await p.click("button", p.tp("sessionLedger.entryLabel", {}, { count }))
  await p.find("dialog", p.t("sessionLedger.title"))
}

/** Shows the session page's tab panel from the title row. */
async function showTabs(p: Play) {
  await p.click("button", p.t("tabPanel.show"))
  await p.find("tablist", p.t("tabPanel.label"))
}

/**
 * Sends "library links" and opens each of `names` in a tab of its own. On
 * a phone the panel is a sheet over the page: it is hidden between them,
 * as a user would.
 */
async function openTabs(p: Play, names: string[]) {
  await p.send("library links")
  for (const [i, name] of names.entries()) {
    await p.click("button", p.t("library.ref.open", { name }))
    await p.find("tab", name)
    if (i < names.length - 1 && p.has("dialog", p.t("tabPanel.label"))) {
      await p.click("button", p.t("tabPanel.hide"))
      await p.until("the sheet to close", () => !p.has("dialog", p.t("tabPanel.label")))
    }
  }
}

/** Opens a new tab from the panel's "+" and turns it into the attachments. */
async function attachmentsTab(p: Play) {
  await p.click("button", p.t("tabPanel.newTab"))
  await p.click("button", p.t("attachments.title"), { within: await p.find("region", p.t("tabPanel.open")) })
  await p.find("list", p.t("attachments.title"))
}

export const sessionEntries: Entry[] = [
  {
    id: "session.status",
    category: "session",
    title: { en: "Session states", zh: "会话状态" },
    narrow: true,
    route: "/p/toolbox/s/golangci-v2",
    // The session's state shows in its sidebar row.
    landmark: async (p) => {
      await p.find("img", undefined, { within: await sidebarRow(p) })
    },
    keys: [
      "status.idle",
      "status.running",
      "status.awaiting_approval",
      "status.awaiting_answer",
      "status.interrupted",
      "status.failed",
      "status.broken",
      "status.read_only",
      "session.onDevice",
      "session.deviceOfflineMark",
      "session.archivedMark",
      "session.broken.title",
      "session.broken.body",
      "session.broken.continueWithout",
      "session.broken.deleteSession",
      "session.broken.composerDisabled",
      "session.broken.confirmTitle",
      "session.broken.confirmBody",
      "session.readOnly.notice",
      "session.readOnly.newSession",
      "session.worker.disconnected",
      "session.gone",
      "session.backToProject",
      "session.connection.reconnectingNow",
      "session.connection.disconnected",
    ],
    subStates: [
      {
        id: "running",
        title: { en: "Running", zh: "运行中" },
        play: async (p) => {
          await p.submit("look around")
          await sidebarState(p, "running")
        },
      },
      { id: "approval", title: { en: "Needs approval", zh: "等待审批" }, route: "/p/circus/s/fix-auth-refresh" },
      {
        id: "answer",
        title: { en: "Needs an answer", zh: "等待回答" },
        play: async (p) => {
          await p.submit("Ask me a question first")
          await p.findText(p.tp("session.question.title", {}, { count: 2 }), { timeout: 20_000 })
        },
      },
      {
        id: "interrupted",
        title: { en: "Interrupted, device offline", zh: "已中断，设备离线" },
        route: "/p/toolbox/s/dotfiles-go",
      },
      {
        id: "failed",
        title: { en: "Turn failed", zh: "回合失败" },
        play: async (p) => {
          await p.send("Fix the 401 from the API")
          await sidebarState(p, "failed")
        },
      },
      { id: "broken", title: { en: "Broken", zh: "已损坏" }, route: "/p/palace/s/libvips" },
      {
        id: "broken-confirm",
        title: { en: "Continue without the missing part", zh: "不带缺失部分继续" },
        route: "/p/palace/s/libvips",
        play: async (p) => {
          await p.click("button", p.t("session.broken.continueWithout"))
          await p.find("dialog", p.t("session.broken.confirmTitle"))
        },
      },
      { id: "read-only", title: { en: "Read-only", zh: "只读" }, route: "/p/circus/s/quic-spike" },
      {
        id: "archived",
        title: { en: "Archived", zh: "已归档" },
        presets: ["archived"],
        route: "/p/palace/s/archived-1",
        landmark: "session.archivedMark",
      },
      {
        id: "worker-running",
        title: { en: "Worker lost during a turn", zh: "回合中工作节点断开" },
        presets: ["worker"],
        route: "/p/circus/s/worker-gone-running",
      },
      {
        id: "worker-idle",
        title: { en: "Worker lost while idle", zh: "空闲时工作节点断开" },
        presets: ["worker"],
        route: "/p/palace/s/worker-gone-idle",
      },
      { id: "gone", title: { en: "Session not found", zh: "会话不存在" }, route: "/p/circus/s/nope", landmark: "session.gone" },
      {
        id: "deleted",
        title: { en: "Deleted while open", zh: "打开时被删除" },
        play: async (p) => {
          await p.submit("delete me")
          await p.findText(p.t("session.gone"), { timeout: 20_000 })
        },
      },
      {
        id: "reconnecting",
        title: { en: "Stream lost: reconnecting", zh: "事件流断开：重连中" },
        presets: ["streamdrop"],
        play: async (p) => {
          await p.findText(p.t("session.connection.reconnectingNow"), { timeout: 20_000 })
        },
      },
      {
        id: "disconnected",
        title: { en: "Stream down: actions disabled", zh: "事件流一直断开：操作禁用" },
        presets: ["streamdown"],
        route: "/p/circus/s/fix-auth-refresh",
        play: async (p) => {
          await p.findText(p.t("session.connection.reconnectingNow"), { timeout: 20_000 })
          await p.hover("button", p.t("session.approval.approve"))
          await p.findText(p.t("session.connection.disconnected"))
        },
      },
    ],
  },
  {
    id: "session.queued",
    category: "session",
    title: { en: "Queued sessions", zh: "排队中的会话" },
    presets: ["queue"],
    landmark: "session.queue.provider_full",
    route: "/p/circus/s/queue-full",
    keys: [
      "status.queued",
      "session.queue.provider_full",
      "session.queue.model_unavailable",
      "session.queue.no_provider",
      "session.queue.provider_secrets_unreadable",
      "session.queue.worker_offline",
      "session.queue.agent_not_installed",
      "session.queue.storage_full",
      "session.queue.workers_full",
      "session.queue.openProviders",
      "session.queue.openDevices",
      "session.queue.openLibrary",
      "session.queue.chooseModel",
      "session.queue.device_offline",
      "session.queue.restoring",
      "session.queue.quota_exhausted",
      "session.queue.quotaResetsIn",
      "session.queue.quotaResetsAt",
      "models.unavailable",
    ],
    subStates: [
      {
        id: "model-unavailable",
        title: { en: "Model not offered", zh: "模型无人提供" },
        route: "/p/toolbox/s/queue-model",
        play: async (p) => {
          await p.click("button", p.t("session.queue.chooseModel"))
          await p.find("dialog", p.t("models.label"))
        },
      },
      { id: "no-provider", title: { en: "No provider chosen", zh: "未选提供方" }, route: "/p/palace/s/queue-no-provider", landmark: "session.queue.no_provider" },
      {
        id: "secrets-unreadable",
        title: { en: "Provider secrets unreadable", zh: "提供方密钥不可读" },
        route: "/p/palace/s/queue-secrets",
        landmark: "session.queue.provider_secrets_unreadable",
      },
      { id: "worker-offline", title: { en: "Worker offline", zh: "工作节点离线" }, route: "/p/toolbox/s/queue-offline", landmark: "session.queue.worker_offline" },
      {
        id: "device-offline",
        title: { en: "Remote mode, device offline", zh: "远程模式，设备离线" },
        route: "/p/toolbox/s/queue-device-offline",
        landmark: "session.queue.device_offline",
      },
      { id: "restoring", title: { en: "Restoring its history", zh: "正在恢复历史" }, route: "/p/circus/s/queue-restoring", landmark: "session.queue.restoring" },
      {
        id: "quota-exhausted",
        title: { en: "Quota used up", zh: "额度已用完" },
        route: "/p/circus/s/queue-quota",
        landmark: "session.queue.quota_exhausted",
      },
      {
        id: "agent-not-installed",
        title: { en: "Claude Code not installed", zh: "未安装 Claude Code" },
        presets: ["noagents"],
        route: "/p/toolbox/s/golangci-v2",
        play: async (p) => {
          await p.submit("Bump it")
          await p.findText(p.t("session.queue.agent_not_installed", productNamed(p, "claude_code")))
        },
      },
      {
        id: "storage-full",
        title: { en: "Storage full", zh: "存储已满" },
        route: "/p/toolbox/s/golangci-v2",
        play: async (p) => {
          await p.submit("storage full")
          await p.findText(p.part(p.t("session.queue.storage_full")))
        },
      },
      {
        id: "workers-full",
        title: { en: "All workers busy", zh: "工作节点全忙" },
        route: "/p/toolbox/s/golangci-v2",
        play: async (p) => {
          await p.submit("workers full")
          await p.findText(p.part(p.t("session.queue.workers_full")))
        },
      },
    ],
  },
  {
    id: "session.actions",
    category: "session",
    title: { en: "Session menu, rename and delete", zh: "会话菜单、重命名与删除" },
    route: "/p/toolbox/s/golangci-v2",
    play: openMenu,
    keys: [
      "session.actions",
      "session.rename",
      "session.renameDialog.title",
      "session.renameDialog.description",
      "session.markUnread",
      "session.archive",
      "session.unarchive",
      "session.agents.archiveHint",
      "session.delete.menu",
      "session.titleLabel",
      "validation.sessionTitleRequired",
      "validation.sessionTitleTooLong",
      "session.name.copyNamed",
      "session.name.copied",
      "session.delete.title",
      "session.delete.body",
      "session.delete.runningTitle",
      "session.delete.runningBody",
      "session.delete.ledgerTitle",
      "session.delete.ledgerBody",
      "session.delete.ledgerRunningBody",
      "session.delete.discardAndDelete",
      "session.delete.agents_other",
    ],
    subStates: [
      {
        id: "menu-archived",
        title: { en: "Menu of an archived session", zh: "已归档会话的菜单" },
        presets: ["archived"],
        route: "/p/palace/s/archived-1",
      },
      {
        id: "menu-agents",
        title: { en: "Menu with agents", zh: "带 agent 的菜单" },
        presets: ["team"],
        route: "/p/circus/s/agent-team",
      },
      {
        id: "title-empty",
        title: { en: "Empty title", zh: "标题为空" },
        play: async (p) => {
          await rename(p, "")
          await p.findText(p.t("validation.sessionTitleRequired"))
        },
      },
      {
        id: "title-long",
        title: { en: "Title too long", zh: "标题过长" },
        play: async (p) => {
          await rename(p, "x".repeat(201))
          await p.findText(p.tp("validation.sessionTitleTooLong"))
        },
      },
      {
        id: "name-copied",
        title: { en: "Name copied", zh: "已复制会话名" },
        play: async (p) => {
          await p.click("button", p.tp("session.name.copyNamed"))
          await p.findText(p.t("session.name.copied"))
        },
      },
      {
        id: "delete",
        title: { en: "Delete", zh: "删除" },
        play: (p) => openDelete(p, p.t("session.delete.title")),
      },
      {
        id: "delete-running",
        title: { en: "Delete a running session", zh: "删除运行中的会话" },
        route: "/p/circus/s/e2e-speedup",
        play: (p) => openDelete(p, p.t("session.delete.runningTitle")),
      },
      {
        id: "delete-ledger",
        title: { en: "Delete with unmerged Ledger changes", zh: "删除有未合并 Ledger 改动的会话" },
        route: "/p/circus/s/web-vite",
        play: (p) => openDelete(p, p.t("session.delete.ledgerTitle")),
      },
      {
        id: "delete-ledger-running",
        title: { en: "Ledger changes and a running turn", zh: "有 Ledger 改动且回合运行中" },
        route: "/p/circus/s/web-vite",
        play: async (p) => {
          await p.submit("look around")
          await p.find("button", p.t("session.stop"))
          await openDelete(p, p.t("session.delete.ledgerTitle"))
          await p.findText(p.t("session.delete.ledgerRunningBody"))
        },
      },
      {
        id: "delete-agents",
        title: { en: "Delete with 7 agents", zh: "连同 7 个 agent 删除" },
        presets: ["team"],
        route: "/p/circus/s/agent-team",
        play: async (p) => {
          await openDelete(p, p.t("session.delete.runningTitle"))
          await p.findText(p.part(p.t("session.delete.agents", { count: 7 })))
        },
      },
    ],
  },
  {
    id: "session.composer",
    category: "session",
    title: { en: "Composer and model panel", zh: "输入框与模型面板" },
    route: "/p/toolbox/s/golangci-v2",
    keys: [
      "session.promptPlaceholder",
      "session.send",
      "session.stop",
      "permissionMode.chooseSession",
      "permissionMode.immediateNote",
      "permissionMode.modes.auto.name",
      "session.settingChanged.speed",
      "session.settingChanged.model",
      "session.settingChanged.effort",
      "models.triggerLabel",
      "models.triggerLabelSpeed",
      "models.triggerLabelModel",
      "models.label",
      "models.model",
      "models.effort",
      "models.speed",
      "models.speeds.standard",
      "models.speeds.fast",
      "models.speedNote",
      "models.speedNextTurnNote",
      "models.speedCacheNote",
      "models.noModels",
      "models.noModelsHint",
      "models.leaseProviderGone",
      "models.offlineHint",
      "models.offlineReason",
      "models.reportingHint",
      "models.reportingReason",
      "models.leaseOfflineHint",
      "models.leaseReportingHint",
      "models.uncheckedNow",
      "models.noneOfferedHint",
      "models.noneOfferedReason",
      "session.context.runningOther",
      "session.attachments.attach",
      "session.attachments.chooseFromLibrary",
      "session.attachments.label",
      "session.attachments.removeNamed",
      "session.attachments.limit",
      "library.ref.open",
      "library.picker.title",
      "library.picker.attachNamed",
      "library.picker.attachFolderNamed",
      "library.picker.attached",
      "library.picker.done",
    ],
    subStates: [
      {
        id: "streaming",
        title: { en: "Turn running, Stop", zh: "回合运行中，可停止" },
        play: async (p) => {
          await p.submit("look around")
          await p.find("button", p.t("session.stop"))
        },
      },
      { id: "models", title: { en: "Model panel, local mode", zh: "模型面板（本机模式）" }, play: openModels },
      {
        id: "codex",
        title: { en: "Codex session: mode and speed", zh: "Codex 会话：权限模式与速度" },
        presets: ["codexmain"],
        route: "/p/circus/s/codex-chat",
        play: async (p) => {
          // Both are sent at once and apply from the next turn on.
          await pickSpeed(p, "fast")
          await p.find("button", p.tp("models.triggerLabelSpeed", { speed: p.t("models.speeds.fast") }))
          await p.click("combobox", p.t("permissionMode.chooseSession"))
          await p.find("option", p.part(p.t("permissionMode.codexModes.ask.name")))
          await p.findText(p.t("permissionMode.nextTurnNote"))
        },
      },
      {
        id: "mode",
        title: { en: "Claude Code session: its modes, from the next permission check", zh: "Claude Code 会话：权限模式从下一次权限检查生效" },
        play: async (p) => {
          // Claude Code takes a new mode at its next permission check, also in a running turn.
          await p.click("combobox", p.t("permissionMode.chooseSession"))
          await p.find("option", p.part(p.t("permissionMode.modes.dontAsk.name")))
          await p.findText(p.t("permissionMode.immediateNote"))
        },
      },
      {
        id: "settings",
        title: { en: "Settings the CLI changed or refused", zh: "CLI 改变或拒绝的设置" },
        presets: ["settings"],
        route: "/p/circus/s/settings-demo",
        play: async (p) => {
          // Claude Code refuses Fast here, when the next turn starts it (the session holds no
          // lease): the notice is a row of the conversation, and the control shows Standard again.
          const rows = () => document.querySelectorAll("[data-setting-changed=speed]").length
          const before = rows()
          await pickSpeed(p, "fast")
          await p.submit("Go on")
          await p.until("the refusal in the conversation", () => rows() > before)
        },
      },
      ...(["model", "effort"] as const).map((setting) => ({
        id: `${setting}-refused`,
        title: setting === "model"
          ? { en: "Model switch refused", zh: "模型切换被拒绝" }
          : { en: "Effort switch refused", zh: "推理强度切换被拒绝" },
        presets: ["switchrefused" as const],
        route: "/p/circus/s/web-vite",
        play: async (p: Play) => {
          const chosen = setting === "model" ? "proxy-fable-max" : p.t("models.efforts.high")
          const effective = setting === "model" ? "Opus 5.5" : p.t("models.efforts.medium")
          await openModels(p)
          await p.click("radio", chosen)
          await p.press("Escape")
          await p.find("button", p.tp("models.triggerLabel", { [setting]: chosen }))
          await p.submit("Go on")
          await p.findText(p.tp(`session.settingChanged.${setting}`, { chosen, effective }))
          await p.find("button", p.tp("models.triggerLabel", { [setting]: effective }))
        },
      })),
      {
        id: "codex-models",
        title: { en: "Codex session: its models and efforts", zh: "Codex 会话：它的模型与推理强度" },
        presets: ["codexmain"],
        route: "/p/circus/s/codex-ask",
        play: openModels,
      },
      {
        id: "codex-efforts",
        title: { en: "Codex model with seven efforts in two rows, and Ultra Fast", zh: "七个推理强度分两行、带 Ultra Fast 的 Codex 模型" },
        presets: ["codexmain"],
        route: "/p/circus/s/codex-ask",
        play: async (p) => {
          await openModels(p)
          await p.click("radio", "GPT-6.2 Astra")
          await p.until("the efforts in two rows", () => document.querySelector("[data-effort-columns]")?.getAttribute("data-effort-columns") === "4")
          // Picked for another model than the session's: it goes with the next message.
          await p.click("radio", p.t("models.speeds.ultrafast"))
          await p.find("button", p.tp("models.triggerLabelSpeed", { speed: p.t("models.speeds.ultrafast") }))
        },
      },
      {
        id: "models-no-fast",
        title: { en: "Claude model without Fast", zh: "没有 Fast 的 Claude 模型" },
        play: async (p) => {
          // The team proxy's Sonnet, which its worker names by id.
          await openModels(p)
          await p.click("radio", "proxy-sonnet-medium")
          await p.until("no speed part", () => document.querySelector("[data-speeds]") === null)
        },
      },
      {
        id: "models-no-efforts",
        title: { en: "Claude model without efforts or Fast", zh: "没有推理强度和 Fast 的 Claude 模型" },
        play: async (p) => {
          await openModels(p)
          await p.click("radio", "proxy-haiku-small")
          await p.until("no effort part", () => document.querySelector("[data-effort-columns]") === null)
          await p.find("button", p.tp("models.triggerLabelModel", { model: "proxy-haiku-small" }, { exact: true }))
        },
      },
      {
        id: "models-same-names",
        title: { en: "Two models with one name, each with its id", zh: "两个模型同名，各带 ID" },
        presets: ["codexmain", "samenames"],
        route: "/p/circus/s/codex-ask",
        play: async (p) => {
          await openModels(p)
          await p.until("both models with their ids", () => document.querySelectorAll("[data-model-id]").length === 2)
        },
      },
      {
        id: "models-remote",
        title: { en: "Model panel, remote mode", zh: "模型面板（远程模式）" },
        presets: ["remote"],
        route: "/p/circus/s/remote-importer",
        play: openModels,
      },
      {
        id: "models-none",
        title: { en: "No models", zh: "没有模型" },
        presets: ["noagents"],
        play: openModels,
      },
      {
        id: "models-offline",
        title: { en: "Lease's worker offline", zh: "租约的工作节点离线" },
        presets: ["workersoffline"],
        route: "/p/circus/s/web-vite",
        play: openModels,
      },
      {
        id: "models-reporting",
        title: { en: "Lease's worker reporting its models", zh: "租约的工作节点正在上报模型" },
        presets: ["modelsreporting"],
        route: "/p/circus/s/web-vite",
        play: openModels,
      },
      {
        id: "new-offline",
        title: { en: "New session, workers offline", zh: "新会话，工作节点都离线" },
        presets: ["workersoffline"],
        route: "/p/circus/new",
        play: openModels,
      },
      {
        id: "new-reporting",
        title: { en: "New session, models being reported", zh: "新会话，正在上报模型" },
        presets: ["modelsreporting"],
        route: "/p/circus/new",
        play: openModels,
      },
      {
        id: "new-none-offered",
        title: { en: "New session, no model offered", zh: "新会话，没有提供任何模型" },
        presets: ["nooffers"],
        route: "/p/circus/new",
        play: openModels,
      },
      {
        id: "lease-provider-gone",
        title: { en: "Lease's provider deleted", zh: "租约的提供方已删除" },
        presets: ["queue"],
        route: "/p/circus/s/lease-provider-gone",
        play: openModels,
      },
      {
        id: "fallback",
        title: { en: "Running another model", zh: "正在运行另一个模型" },
        play: async (p) => {
          await p.send("fallback")
          const trigger = await p.find("button", p.tp("models.triggerLabelModel"))
          await p.until("the running model's mark", () => trigger.hasAttribute("aria-describedby"))
        },
      },
      {
        id: "attach-menu",
        title: { en: "Attach menu", zh: "附件菜单" },
        play: async (p) => {
          await p.click("button", p.t("session.attachments.attach"))
          await p.find("menuitem", p.t("session.attachments.chooseFromLibrary"))
        },
      },
      {
        id: "attached",
        title: { en: "Attached from the Library", zh: "从资料空间附加" },
        play: async (p) => {
          await openLibraryPicker(p)
          await p.click("button", p.t("library.picker.attachNamed", { name: "logo.svg" }))
          await p.click("button", p.t("library.picker.attachFolderNamed", { name: "project-archive" }))
          await p.click("button", p.t("library.picker.done"))
          await p.find("button", p.t("library.ref.open", { name: "logo.svg" }))
        },
      },
      {
        id: "attach-limit",
        title: { en: "Attachment limit reached", zh: "附件已达上限" },
        play: async (p) => {
          const picker = await openLibraryPicker(p)
          await p.step("attach every item", async () => {
            const names = [p.tp("library.picker.attachNamed"), p.tp("library.picker.attachFolderNamed")]
            await p.find("button", names[0], { within: picker })
            const buttons = [...new Set(names.flatMap((n) => p.all("button", n, { within: picker })))]
            for (const button of buttons) {
              if (button.getAttribute("aria-disabled") === "true" || (button as HTMLButtonElement).disabled) continue
              await p.clickOn(button, button.getAttribute("aria-label") ?? "item")
            }
          })
          await p.findText(p.tp("session.attachments.limit", { max: 10 }), { within: picker })
        },
      },
    ],
  },
  {
    id: "session.context",
    category: "session",
    title: { en: "Context ring and keepalive", zh: "Context 环与缓存保活" },
    presets: ["cache"],
    route: "/p/circus/s/cache-counting",
    play: openContext,
    keys: [
      "session.context.ring",
      "session.context.ringAndCache",
      "session.context.countdown",
      "session.context.countdownUnderMinute",
      "session.context.cacheLeft",
      "session.context.cacheExpired",
      "session.context.tokens",
      "session.context.autoCompactAt",
      "session.context.usage",
      "session.context.cache.title",
      "session.context.cache.expires",
      "session.context.cache.expired",
      "session.context.cache.ttl.1h",
      "session.context.cache.ttl.5m",
      "session.context.keepalive.label",
      "session.context.keepalive.hint",
      "session.context.keepalive.about",
      "session.context.keepalive.scheduled",
      "session.context.keepalive.running",
      "session.context.keepalive.until",
      "session.context.keepalive.waitingFirstResume",
      "session.context.keepalive.waitingNextTurn",
      "session.context.keepalive.stopped.limit",
      "session.context.keepalive.stopped.prefix_changed",
      "session.context.keepalive.stopped.missed",
      "session.context.keepalive.stopped.provider_unavailable",
      "session.context.keepalive.stopped.unspecified",
      "session.context.keepalive.scheduledUntimed",
      "session.context.keepalive.runningUntimed",
      "session.context.cache.ttl.unspecified",
      "session.keepaliveAttempt.outcome.unknown",
      "session.keepaliveAttempt.ttlValue.unspecified",
      "session.context.keepalive.restart",
      "session.context.keepalive.archived",
      "session.keepaliveAttempt.label",
      "providers.usage.nearLimit",
    ],
    subStates: [
      {
        id: "codex",
        title: { en: "Codex session: no keepalive", zh: "Codex 会话：没有保活" },
        presets: ["codexmain"],
        route: "/p/circus/s/codex-chat",
        play: openContext,
      },
      { id: "short", title: { en: "5-minute tier", zh: "5 分钟档" }, route: "/p/circus/s/cache-short" },
      { id: "last-minute", title: { en: "Under a minute", zh: "不到 1 分钟" }, route: "/p/circus/s/cache-last-minute" },
      { id: "expired", title: { en: "Expired", zh: "已过期" }, route: "/p/circus/s/cache-expired" },
      { id: "scheduled", title: { en: "Keepalive scheduled", zh: "保活已计划" }, route: "/p/circus/s/cache-scheduled" },
      { id: "running", title: { en: "Keepalive running", zh: "保活进行中" }, route: "/p/circus/s/cache-running" },
      {
        id: "first-resume",
        title: { en: "Waits for the first resume", zh: "等待首次恢复" },
        route: "/p/circus/s/cache-first-resume",
      },
      { id: "next-turn", title: { en: "Waits for the next turn", zh: "等待下一回合" }, route: "/p/circus/s/cache-next-turn" },
      { id: "stopped-limit", title: { en: "Stopped at its limit", zh: "已达时限停止" }, route: "/p/circus/s/cache-limit" },
      {
        id: "stopped-prefix",
        title: { en: "Stopped, prefix changed", zh: "前缀变化停止" },
        route: "/p/circus/s/cache-prefix",
      },
      { id: "stopped-missed", title: { en: "Stopped, missed", zh: "未赶上停止" }, route: "/p/circus/s/cache-missed" },
      {
        id: "stopped-provider",
        title: { en: "Stopped, provider unavailable", zh: "提供方不可用停止" },
        route: "/p/circus/s/cache-provider",
      },
      {
        id: "scheduled-untimed",
        title: { en: "Scheduled, no time yet", zh: "已计划，尚无时间" },
        route: "/p/circus/s/cache-scheduled-untimed",
      },
      {
        id: "running-untimed",
        title: { en: "Running, no start time", zh: "进行中，无开始时间" },
        route: "/p/circus/s/cache-running-untimed",
      },
      {
        id: "stopped-unknown",
        title: { en: "Stopped, reason unknown", zh: "已停止，原因未知" },
        route: "/p/circus/s/cache-stopped-unknown",
      },
      {
        id: "unknown-ttl",
        title: { en: "Tier and attempt outcome unknown", zh: "缓存档和尝试结果未知" },
        route: "/p/circus/s/cache-unknown-ttl",
      },
      {
        id: "turn-on",
        title: { en: "Keepalive turned on", zh: "打开保活" },
        play: async (p) => {
          await openContext(p)
          await p.click("checkbox", p.t("session.context.keepalive.label"))
          await p.findText(p.tp("session.context.keepalive.scheduled"))
        },
      },
      {
        id: "archived",
        title: { en: "Archived: switch disabled", zh: "已归档：开关禁用" },
        play: async (p) => {
          await openMenu(p)
          await p.click("menuitem", p.t("session.archive"))
          await p.findText(p.t("session.archivedMark"))
          await openContext(p)
          await p.findText(p.t("session.context.keepalive.archived"))
        },
      },
      {
        id: "usage",
        title: { en: "Account usage in the card", zh: "卡片中的账号用量" },
        route: "/p/palace/new",
        play: async (p) => {
          await p.click("combobox", p.t("projects.location"))
          // Radix Select picks an option on a real pointer's release or on Enter.
          const option = await p.find("option", p.part("palace-builder"))
          option.focus()
          await p.press("Enter", option)
          await p.until("the location to change", () => !p.has("option"))
          await p.submit("Check the usage")
          await p.find("button", p.t("session.stop"), { timeout: 15_000 })
          await p.until("the turn to end", () => !p.has("button", p.t("session.stop")), 30_000)
          await openContext(p)
          await p.findText(p.t("session.context.usage"))
        },
      },
      {
        id: "amber",
        title: { en: "Context at 50 %", zh: "Context 达 50%" },
        route: "/p/toolbox/s/golangci-v2",
        play: async (p) => {
          await p.send("context 50")
          await openContext(p)
        },
      },
      {
        id: "red",
        title: { en: "Context at 90 %", zh: "Context 达 90%" },
        route: "/p/toolbox/s/golangci-v2",
        play: async (p) => {
          await p.send("context 90")
          await openContext(p)
        },
      },
    ],
  },
  {
    id: "session.bgtasks",
    category: "session",
    title: { en: "Background tasks", zh: "后台任务" },
    route: "/p/circus/s/e2e-speedup",
    play: async (p) => {
      await p.click("button", p.t("session.bgtask.ended.lost", { description: LOST }))
      await openTaskGroup(p)
      const group = await p.find("button", p.tp("session.tool.group", {}, { count: 5 }))
      group.scrollIntoView({ block: "start" })
    },
    keys: [
      "session.bgtask.groupBadge",
      "session.bgtask.states.running",
      "session.bgtask.states.completedExit",
      "session.bgtask.states.failedExit",
      "session.bgtask.states.stopped",
      "session.bgtask.states.lost",
      "session.bgtask.states.withSession",
      "session.bgtask.lost",
      "session.bgtask.withSessionReleased",
      "session.bgtask.stop",
      "session.bgtask.stopLabel",
      "session.bgtask.ended.completedExit",
      "session.bgtask.ended.failedExit",
      "session.bgtask.ended.stopped",
      "session.bgtask.ended.lost",
      "session.bgtask.viewOutput",
      "session.bgtask.count_one",
      "session.bgtask.count_other",
      "session.bgtask.listTitle",
      "session.bgtask.elapsed",
      "session.bgtask.showOutput",
      "session.bgtask.waitingForOutput",
    ],
    subStates: [
      { id: "list", title: { en: "Task list", zh: "任务列表" }, play: openTaskList },
      {
        id: "preview-running",
        title: { en: "Live output", zh: "实时输出" },
        play: async (p) => {
          await openTaskList(p)
          await p.click("button", p.t("session.bgtask.showOutput", { description: DEV_SERVER }))
          await p.find("dialog", p.part(DEV_SERVER))
        },
      },
      {
        id: "preview-ended",
        title: { en: "Output of an ended task", zh: "已结束任务的输出" },
        play: async (p) => {
          await openTaskList(p)
          await p.click("button", p.t("session.bgtask.showOutput", { description: VET }))
          await p.find("dialog", p.part(VET))
        },
      },
      {
        id: "stop",
        title: { en: "Stopping a running task", zh: "停止运行中的任务" },
        play: async (p) => {
          await openTaskGroup(p)
          await p.click("button", p.t("session.bgtask.stopLabel", { description: DEV_SERVER }))
          await p.findText(p.t("session.bgtask.ended.stopped", { description: DEV_SERVER }))
        },
      },
      {
        id: "all-ended",
        title: { en: "None running", zh: "没有运行中的任务" },
        play: async (p) => {
          await openTaskList(p)
          await p.click("button", p.t("session.bgtask.stopLabel", { description: DEV_SERVER }))
          await p.find("button", p.t("session.bgtask.count", { count: 0 }))
        },
      },
      {
        id: "live",
        title: { en: "Tasks that end while watched", zh: "当场结束的任务" },
        route: "/p/toolbox/s/golangci-v2",
        play: async (p) => {
          await p.send("background")
          await p.findText(p.t("session.bgtask.groupBadge"))
          await p.findText(p.t("session.bgtask.ended.failedExit", { description: VET, code: 1 }), { timeout: 20_000 })
          await p.findText(p.tp("session.bgtask.ended.completedExit", { code: 0 }), { timeout: 45_000 })
        },
      },
      {
        id: "with-session",
        title: { en: "Ended with the session", zh: "随会话结束" },
        play: async (p) => {
          await p.send("history full")
          await openTaskGroup(p)
          await p.findText(p.t("session.bgtask.withSessionReleased", productNamed(p, "claude_code")))
        },
      },
    ],
  },
  {
    id: "session.ledger",
    category: "session",
    title: { en: "Session Ledger drawer", zh: "会话 Ledger 抽屉" },
    route: "/p/circus/s/web-vite",
    play: (p) => openLedger(p, 5),
    keys: [
      "sessionLedger.entry",
      "sessionLedger.entryLabel_other",
      "sessionLedger.entryLabelProblems_other",
      "sessionLedger.entryMutedLabel",
      "sessionLedger.entryFailed",
      "sessionLedger.title",
      "sessionLedger.state.ready",
      "sessionLedger.collectedAt",
      "sessionLedger.state.failed",
      "sessionLedger.noChanges",
      "sessionLedger.changes",
      "sessionLedger.newBadge",
      "sessionLedger.fileBadge",
      "sessionLedger.change.added",
      "sessionLedger.change.revised",
      "sessionLedger.change.moved",
      "sessionLedger.change.retitled",
      "sessionLedger.change.fileAdded",
      "sessionLedger.problems",
      "sessionLedger.warnings",
      "sessionLedger.showDiff",
      "sessionLedger.hideDiff",
      "sessionLedger.diffTable",
      "sessionLedger.diffSkipped_other",
      "sessionLedger.diffMore_other",
      "sessionLedger.merge.button",
      "sessionLedger.merge.blockedProblems",
      "sessionLedger.merge.blockedRunning",
      "sessionLedger.merge.waiting",
      "sessionLedger.merge.waitingHint",
      "sessionLedger.entryPreparing",
      "sessionLedger.state.preparing",
      "sessionLedger.applying.merge",
      "sessionLedger.applying.discard",
      "sessionLedger.applying.sync",
      "sessionLedger.collectionDue",
      "sessionLedger.collectionDueOffline",
      "sessionLedger.change.deleted",
      "sessionLedger.change.fileChanged",
      "sessionLedger.change.fileMoved",
      "sessionLedger.baseTruncated",
      "sessionLedger.changesetTruncated",
      "sessionLedger.diffTooLarge",
      "sessionLedger.diffTooDifferent",
      "sessionLedger.mergedNoNumbers",
      "sessionLedger.merge.blockedOffline",
      "sessionLedger.mergeError.CHANGESET_CHANGED",
      "sessionLedger.mergeError.NOT_FAST_FORWARD",
      "sessionLedger.mergeError.NO_CHANGES",
    ],
    subStates: [
      {
        id: "changes",
        title: { en: "Changes with a diff", zh: "改动与 diff" },
        play: async (p) => {
          await openLedger(p, 5)
          await showDiff(p, "D10-")
          await p.find("table", p.tp("sessionLedger.diffTable"))
        },
      },
      {
        id: "problems",
        title: { en: "Changes with problems", zh: "有问题的改动" },
        route: "/p/palace/s/palace-new",
        play: async (p) => {
          await p.click("button", p.tp("sessionLedger.entryLabelProblems"))
          await p.find("dialog", p.t("sessionLedger.title"))
        },
      },
      {
        id: "waiting",
        title: { en: "Waiting for an integrator", zh: "等待集成器" },
        route: "/p/circus/s/quic-spike",
        play: async (p) => {
          await p.click("button", p.tp("sessionLedger.entryLabel"))
          await p.hover("button", p.t("sessionLedger.merge.waitingInfo"))
          await p.findText(p.t("sessionLedger.merge.waitingHint"))
        },
      },
      {
        id: "none",
        title: { en: "No changes", zh: "无改动" },
        route: "/p/palace/s/libvips",
        play: async (p) => {
          await p.click("button", p.tp("sessionLedger.entryLabel"))
          await p.findText(p.t("sessionLedger.noChanges"))
        },
      },
      {
        id: "failed",
        title: { en: "Snapshot failed", zh: "快照失败" },
        route: "/p/circus/s/fix-auth-refresh",
        play: async (p) => {
          await p.click("button", p.tp("sessionLedger.entryMutedLabel"))
          await p.findText(p.tp("sessionLedger.state.failed"))
        },
      },
      {
        id: "merged",
        title: { en: "Merged", zh: "已合并" },
        play: async (p) => {
          await openLedger(p, 5)
          await p.click("button", p.t("sessionLedger.merge.button"))
          await p.findText(mergedLine(p, true))
        },
      },
      {
        id: "blocked-running",
        title: { en: "Merge waits for the turn", zh: "合并等回合结束" },
        play: async (p) => {
          await p.submit("look around")
          await p.find("button", p.t("session.stop"))
          await openLedger(p, 5)
          await p.findText(p.t("sessionLedger.merge.blockedRunning"))
        },
      },
      {
        id: "diff-long",
        title: { en: "Diff cut short", zh: "过长的 diff 被截断" },
        presets: ["stress"],
        play: async (p) => {
          await p.click("button", p.tp("sessionLedger.entryLabel"))
          await p.find("dialog", p.t("sessionLedger.title"))
          await showDiff(p, "stress/")
          const more = await p.findText(p.tp("sessionLedger.diffMore_other"))
          more.scrollIntoView({ block: "nearest" })
        },
      },
      ledgerDemo("preparing", { en: "Snapshot being prepared", zh: "快照准备中" }, (p) => p.findText(p.t("sessionLedger.state.preparing"))),
      ledgerDemo("applying-merge", { en: "Applying a merge", zh: "正在应用合并" }, (p) => p.findText(p.t("sessionLedger.applying.merge"))),
      ledgerDemo("applying-discard", { en: "Applying a discard", zh: "正在应用丢弃" }, (p) => p.findText(p.t("sessionLedger.applying.discard"))),
      ledgerDemo("applying-sync", { en: "Syncing with the main line", zh: "正在与主线同步" }, (p) => p.findText(p.t("sessionLedger.applying.sync"))),
      ledgerDemo("due", { en: "Collection due", zh: "待收集" }, (p) => p.findText(p.t("sessionLedger.collectionDue"))),
      ledgerDemo(
        "due-offline",
        { en: "Collection due, device offline", zh: "待收集，设备离线" },
        (p) => p.findText(p.t("sessionLedger.merge.blockedOffline")),
        "/p/toolbox/s/ledger-due-offline",
      ),
      ledgerDemo("files", { en: "Deleted, changed and moved files", zh: "删除、修改和移动的文件" }, (p) =>
        p.findText(p.part(p.t("sessionLedger.change.fileMoved", { from: "ops/probe-notes.txt" }))),
      ),
      ledgerDemo("big", { en: "Diffs too big to show whole", zh: "过大的 diff" }, async (p) => {
        for (const path of ["D9-", "D11-", "D12-"]) await showDiff(p, path)
        await p.findText(p.t("sessionLedger.baseTruncated"), { timeout: 20_000 })
        await p.findText(p.tp("sessionLedger.diffTooLarge"), { timeout: 20_000 })
        await p.findText(p.tp("sessionLedger.diffTooDifferent"), { timeout: 20_000 })
      }),
      ledgerDemo("revise", { en: "Merged, only revisions", zh: "已合并，只有修订" }, async (p) => {
        await p.click("button", p.t("sessionLedger.merge.button"))
        await p.findText(mergedLine(p, false))
      }),
      ledgerDemo("race-changed", { en: "Merge refused: changes changed", zh: "合并被拒：改动已变化" }, refusedMerge("CHANGESET_CHANGED")),
      ledgerDemo("race-behind", { en: "Merge refused: main line moved", zh: "合并被拒：主线已更新" }, refusedMerge("NOT_FAST_FORWARD")),
      ledgerDemo("race-gone", { en: "Merge refused: changes discarded", zh: "合并被拒：改动已丢弃" }, refusedMerge("NO_CHANGES")),
      {
        id: "errors",
        title: { en: "Every snapshot error", zh: "每种快照错误" },
        // Only a session per error, every one in the sidebar, for a person to
        // open one by one: a play that opened each in turn showed each for a
        // moment only. So it opens none.
        presets: ["ledgererrors"],
        route: "/p/circus/new",
        play: async (p) => {
          await p.until("the sessions of the snapshot errors", () =>
            LEDGER_ERRORS.every((code) => document.querySelector(`a[href$="/s/ledger-error-${code.replaceAll("_", "-")}"]`) !== null),
          )
        },
      },
    ],
  },
  {
    id: "session.tabPanel",
    category: "session",
    title: { en: "Tab panel", zh: "标签页面板" },
    narrow: true,
    route: "/p/circus/s/web-vite",
    // Shown with no tabs: a new tab.
    play: async (p) => {
      await showTabs(p)
      await p.find("region", p.t("tabPanel.open"))
    },
    keys: [
      "tabPanel.label",
      "tabPanel.show",
      "tabPanel.hide",
      "tabPanel.withShortcut",
      "tabPanel.newTab",
      "tabPanel.close",
      "tabPanel.maximize",
      "tabPanel.restore",
      "tabPanel.open",
      "tabPanel.terminal",
    ],
    subStates: [
      {
        id: "preview",
        title: { en: "One preview", zh: "一个预览" },
        play: (p) => openTabs(p, ["notes.md"]),
      },
      {
        id: "several",
        title: { en: "Several tabs, one selected", zh: "多个标签页，选中其一" },
        play: async (p) => {
          await openTabs(p, ["notes.md", "auth.ts", "build.log"])
          await p.click("tab", "auth.ts")
          await p.find("tab", "auth.ts")
        },
      },
      {
        id: "many",
        title: { en: "Many tabs, scrolling", zh: "很多标签页，可滚动" },
        play: async (p) => {
          await openTabs(p, ["notes.md", "screenshot 2026-11-30.png", "logo.svg", "auth.ts", "project-archive", "build.log"])
          await p.click("button", p.t("tabPanel.newTab"))
          await p.click("button", p.t("tabPanel.newTab"))
          await p.click("tab", "notes.md")
          await p.find("group", p.t("library.panel.view"))
        },
      },
      {
        id: "maximized",
        title: { en: "Maximized", zh: "放大" },
        play: async (p) => {
          await openTabs(p, ["notes.md", "auth.ts"])
          await p.click("button", p.t("tabPanel.maximize"))
          await p.find("button", p.t("tabPanel.restore"))
        },
      },
      {
        id: "attachments",
        title: { en: "Attachments", zh: "附件" },
        presets: ["attachments"],
        route: "/p/circus/s/attachments-demo",
        play: async (p) => {
          await p.click("button", p.t("library.ref.open", { name: "report.md" }), { index: 1 })
          await p.find("tab", "report.md")
          await attachmentsTab(p)
        },
      },
      {
        id: "phone",
        title: { en: "On a phone (view it 390 px wide)", zh: "手机上（以 390 px 宽查看）" },
        play: async (p) => {
          await openTabs(p, ["notes.md", "auth.ts"])
          await p.click("tab", "notes.md")
          await p.find("group", p.t("library.panel.view"))
        },
      },
    ],
  },
]
