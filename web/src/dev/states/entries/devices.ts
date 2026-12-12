import type { Play } from "../play"
import type { Entry, SubState } from "../registry"

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")

/** Names that start with `text` (a radio's name is its label plus its hint, a chip's ends in its provider). */
const startsWith = (text: string) => new RegExp(`^${escape(text)}`)

/**
 * Opens the tooltip of the element named `label` by its aria-label (the dial
 * problem line has no role). It is scrolled into view first: a scroll closes
 * Radix tooltips, and the click's own scroll would close the one it opens.
 */
async function openTip(p: Play, label: string) {
  const el = await p.field(label)
  el.scrollIntoView({ block: "center" })
  await p.wait(300)
  await p.clickOn(el, `"${label}"`)
}

/** Scrolls what a play waited for to the middle of the page, for the screenshot and the viewer. */
const reveal = (el: Element) => el.scrollIntoView({ block: "center" })

/** Clicks a control after scrolling it to the middle of the page, so the menu it opens shows in full. */
async function clickCentered(p: Play, role: string, name: string) {
  const el = await p.find(role, name)
  el.scrollIntoView({ block: "center" })
  await p.wait(300)
  await p.clickOn(el, `${role} "${name}"`)
}

/** The worker's agent chips, to click one of several chips of the same name. */
const agentsOf = (p: Play, worker: string) => p.find("list", p.t("devices.agents.listLabel", { worker }))

async function clickChip(p: Play, worker: string, agent: string, state: string) {
  const list = await agentsOf(p, worker)
  await p.click("button", startsWith(p.t("devices.agents.chipLabel", { agent, state: p.t(`devices.agents.states.${state}`) })), {
    within: list,
  })
}

/** Opens the device's address editor on /devices. */
async function editDialAddress(p: Play, name: string) {
  await p.click("button", p.t("devices.dial.editLabel.device", { name }))
  return p.find("textbox", p.t("devices.dial.inputLabel.device", { name }))
}

/** Saves `address` as palace-builder's dial address. */
async function saveDialAddress(p: Play, address: string) {
  const box = await editDialAddress(p, "palace-builder")
  await p.fill(box, address)
  await p.click("button", p.t("common.save"))
}

/**
 * Types each value into `field` and presses `submit`, waiting for the
 * error each one brings: a tour of the field's rules, for the coverage
 * scan; the scenario then shows its own values.
 */
async function tour(p: Play, field: HTMLElement, submit: string | null, cases: [value: string, error: RegExp][]) {
  for (const [value, error] of cases) {
    await p.fill(field, value)
    if (submit) await p.click("button", submit)
    await p.findText(error)
  }
}

async function openAdd(p: Play, item: "devices.addDevice" | "devices.addWorker") {
  await p.click("button", p.t("devices.addAction"))
  await p.click("menuitem", p.t(item))
  return p.find("dialog", p.t(item))
}

/** The add device dialog, server connecting to the machine, with the command loaded. */
async function openListen(p: Play) {
  await openAdd(p, "devices.addDevice")
  await p.click("radio", startsWith(p.t("devices.add.directions.listen")))
  await p.findText(p.t("devices.add.tokenNote"))
}

/** Enters the host (in the address group `group` when both roles are asked for) and the token, and connects. */
async function connect(p: Play, hosts: { daemon?: string; worker?: string } | string, token = "pair-1") {
  if (typeof hosts === "string") {
    await p.type("textbox", p.t("devices.add.host"), hosts)
  } else {
    for (const role of ["daemon", "worker"] as const) {
      const host = hosts[role]
      if (host === undefined) continue
      const group = await p.find("group", p.t(`devices.add.addresses.${role}`))
      await p.type("textbox", p.t("devices.add.host"), host, { within: group })
    }
  }
  await p.type("textbox", p.t("devices.add.pairingToken"), token)
  await p.click("button", p.t("devices.add.connect"))
}

/** Generates a dial-direction link for `role` (from the Add menu, or the dialog `open` opened). */
async function generateLink(p: Play, role: "daemon" | "worker" | "both") {
  await openAdd(p, role === "worker" ? "devices.addWorker" : "devices.addDevice")
  if (role === "both") await p.click("radio", startsWith(p.t("devices.add.roles.both")))
  await p.click("button", p.t("devices.add.generate"))
}

/** The name the mock's join presets give a machine that joins with a link. */
const JOINED = "new-box"

/** A listen-direction dial meeting the problem its host's word makes the mock play. */
function listenProblem(word: string, problem: string, title: { en: string; zh: string }): SubState {
  return {
    id: `listen-${word}`,
    title: { en: `Dial problem: ${title.en}`, zh: `拨号问题：${title.zh}` },
    play: async (p) => {
      await openListen(p)
      await connect(p, `${word}.lan`)
      await p.findText(p.t(`devices.dialProblems.${problem}`), { timeout: 15_000 })
    },
  }
}

export const devicesEntries: Entry[] = [
  {
    id: "devices.machines",
    category: "devices",
    title: { en: "Machine cards", zh: "机器卡片" },
    description: {
      en: "Every machine, role row, machine update and dial address state on one page, with user@host titles, two machines of the same title and a duplicated machine id.",
      zh: "一页列出机器、角色行、机器更新和拨号地址的各种状态，含 user@host 标题、两台同名机器和重复的机器 ID。",
    },
    presets: ["listen", "machines"],
    route: "/devices",
    keys: [
      "devices.title",
      "devices.addAction",
      "devices.machinesHeading",
      "devices.duplicateMachine",
      "devices.roles.device",
      "devices.roles.worker",
      "devices.roleRow.device",
      "devices.roleRow.worker",
      "devices.online",
      "devices.offline",
      "devices.lastSeen",
      "devices.projectsOn",
      "devices.integrator",
      "devices.integratorHint",
      "devices.actionsDevice",
      "devices.actionsWorker",
      "devices.update.action",
      "devices.update.actionLabel",
      "devices.update.updating",
      "devices.update.failedShort",
      "devices.update.timedOutShort",
      "devices.update.unreachableShort",
      "devices.update.failureLabel",
      "devices.update.failedTitle",
      "devices.update.timedOutDetail",
      "devices.update.unreachableDetail",
      "devices.update.retry",
      "devices.update.retryLabel",
      "devices.update.failedShortEmpty",
      "devices.update.announceFailed",
      "devices.dial.address",
      "devices.dial.editLabel.device",
      "devices.dial.editLabel.worker",
      "devices.dial.inputLabel.device",
      "devices.dial.problemLabel",
      "devices.dial.rejectedHint",
      "devices.dialProblemsShort.unreachable",
      "devices.dialProblemsShort.rejected",
      "devices.dialProblemsShort.tls",
      "devices.dialProblems.unreachable",
      "devices.dialProblems.tls",
      "validation.dialAddressScheme",
      "devices.rejoinAction",
      "devices.deleteAction",
      "devices.delete.titleDevice",
      "devices.delete.titleWorker",
      "devices.delete.revoked",
      "devices.delete.nameFreed",
      "devices.delete.locations",
      "devices.delete.providers",
      "devices.delete.otherRoleDevice",
      "devices.delete.otherRoleWorker",
      "devices.delete.service",
      "devices.delete.online",
      "devices.delete.confirm",
      "devices.emptyTitle",
      "devices.addDevice",
      "devices.addWorker",
      "providers.emptyTitle",
      "providers.addProvider",
    ],
    subStates: [
      {
        id: "update-command",
        title: { en: "Update output", zh: "更新失败输出" },
        play: async (p) => {
          await p.click("button", p.tp("devices.update.failureLabel", { name: "eric@erics-mbp.local" }))
          await p.find("dialog", p.t("devices.update.failedTitle", { version: "v0.2.0" }))
        },
      },
      {
        id: "update-timeout",
        title: { en: "Update timed out", zh: "更新超时" },
        play: async (p) => {
          await p.click("button", p.tp("devices.update.failureLabel", { name: "circus@cloud-runner" }))
          await p.findText(p.t("devices.update.timedOutDetail", { version: "v0.2.0" }))
        },
      },
      {
        id: "update-unreachable",
        title: { en: "Machine unreachable", zh: "机器不可达" },
        play: async (p) => {
          await p.click("button", p.tp("devices.update.failureLabel", { name: "eric@ERIC-WIN" }))
          await p.findText(p.t("devices.update.unreachableDetail"))
        },
      },
      {
        id: "update-run",
        title: { en: "Update running", zh: "正在更新" },
        play: async (p) => {
          await p.click("button", p.t("devices.update.actionLabel", { name: "eric@devbox", version: "v0.2.0" }))
          await p.findText(p.t("devices.update.updating", { version: "v0.2.0" }), { index: 1 })
        },
      },
      {
        id: "update-failed",
        title: { en: "Update fails", zh: "更新失败" },
        presets: ["updatefail"],
        play: async (p) => {
          await p.click("button", p.t("devices.update.actionLabel", { name: "eric@devbox", version: "v0.2.0" }))
          reveal(await p.findText(p.t("devices.update.failedShortEmpty"), { timeout: 15_000 }))
        },
      },
      {
        id: "dial-unreachable",
        title: { en: "Dial problem tooltip", zh: "拨号问题提示" },
        play: async (p) => {
          await openTip(p, p.t("devices.dial.problemLabel", { reason: p.t("devices.dialProblemsShort.unreachable") }))
          await p.findText(p.t("devices.dialProblems.unreachable"))
        },
      },
      {
        id: "dial-rejected",
        title: { en: "Token refused tooltip", zh: "令牌被拒提示" },
        play: async (p) => {
          await openTip(p, p.t("devices.dial.problemLabel", { reason: p.t("devices.dialProblemsShort.rejected") }))
          await p.findText(p.t("devices.dial.rejectedHint"))
        },
      },
      {
        id: "dial-edit",
        title: { en: "Edit dial address", zh: "编辑拨号地址" },
        play: async (p) => {
          await editDialAddress(p, "palace-builder")
          reveal(await p.findText(p.t("devices.add.httpWarning")))
        },
      },
      {
        id: "dial-invalid",
        title: { en: "Invalid address", zh: "地址无效" },
        play: async (p) => {
          const box = await editDialAddress(p, "palace-builder")
          await tour(p, box, p.t("common.save"), [
            ["", p.tp("validation.dialAddressRequired")],
            [`https://${"a".repeat(2050)}.lan`, p.tp("validation.dialAddressTooLong")],
            ["https://eric@palace-builder.lan", p.tp("validation.dialAddressUserInfo")],
            ["https://palace-builder.lan/circus", p.tp("validation.dialAddressPath")],
            ["https://palace_builder!.lan", p.tp("validation.dialAddressHost")],
            ["palace-builder.lan", p.tp("validation.dialAddressScheme")],
          ])
          reveal(await p.findText(p.t("validation.dialAddressScheme")))
        },
      },
      {
        id: "dial-saved",
        title: { en: "Dial meets a problem", zh: "拨号遇到问题" },
        play: async (p) => {
          await saveDialAddress(p, "http://tls.lan:28286")
          reveal(await p.findText(p.t("devices.dialProblemsShort.tls")))
        },
      },
      {
        id: "same-title",
        title: { en: "Two machines, one title", zh: "两台同名机器" },
        play: async (p) => {
          // devbox-dev, a second worker instance of eric on devbox, is a machine of its own.
          reveal(await p.find("listitem", p.t("devices.roleRow.worker", { name: "devbox-dev" })))
        },
      },
      {
        id: "duplicate",
        title: { en: "Duplicated machine id", zh: "机器 ID 重复" },
        play: async (p) => {
          // ci-vm's device and worker run on two computers with the same machine id.
          reveal(await p.find("listitem", "ci@ci-vm"))
        },
      },
      {
        id: "menu-offline",
        title: { en: "Offline row menu", zh: "离线行菜单" },
        play: async (p) => {
          await p.click("button", p.t("devices.actionsDevice", { name: "eric-win" }))
          await p.find("menuitem", p.t("devices.rejoinAction"))
        },
      },
      {
        id: "delete-device",
        title: { en: "Delete online device", zh: "删除在线设备" },
        play: async (p) => {
          await p.click("button", p.t("devices.actionsDevice", { name: "devbox" }))
          await p.click("menuitem", p.t("devices.deleteAction"))
          await p.find("dialog", p.t("devices.delete.titleDevice", { name: "devbox" }))
        },
      },
      {
        id: "delete-worker",
        title: { en: "Delete offline worker", zh: "删除离线工作节点" },
        play: async (p) => {
          await p.click("button", p.t("devices.actionsWorker", { name: "eric-win" }))
          await p.click("menuitem", p.t("devices.deleteAction"))
          await p.find("dialog", p.t("devices.delete.titleWorker", { name: "eric-win" }))
        },
      },
      {
        id: "empty",
        title: { en: "No machines", zh: "没有机器" },
        account: "dev",
        play: async (p) => {
          await p.findText(p.t("devices.emptyTitle"))
        },
      },
    ],
  },
  {
    id: "devices.agents",
    category: "devices",
    title: { en: "Worker agents", zh: "工作节点的 agent" },
    description: {
      en: "Claude Code, Codex and opencode on each worker, in every install state, with the install, failure, uninstall and provider dialogs.",
      zh: "每个工作节点上的 Claude Code、Codex 和 opencode：各种安装状态，以及安装、失败、卸载和提供方选择。",
    },
    presets: ["agents"],
    route: "/devices",
    keys: [
      "devices.agents.listLabel",
      "devices.agents.names.claude_code",
      "devices.agents.names.codex",
      "devices.agents.names.opencode",
      "devices.agents.states.unknown",
      "devices.agents.states.not_installed",
      "devices.agents.states.installing",
      "devices.agents.states.installed",
      "devices.agents.states.outdated",
      "devices.agents.states.failed",
      "devices.agents.states.uninstalling",
      "devices.agents.states.notSupported",
      "devices.agents.states.comingSoon",
      "devices.agents.chipLabel",
      "devices.agents.chipLabelVersion",
      "devices.agents.comingSoon",
      "devices.agents.installFailed",
      "devices.agents.unknownHint",
      "devices.agents.unsupportedHint",
      "devices.agents.staleHint",
      "devices.agents.outdatedHint",
      "devices.agents.progress",
      "devices.agents.progressUnknownTotal",
      "devices.agents.progressPercent",
      "devices.agents.progressLabel",
      "devices.agents.pendingInstallOffline",
      "devices.agents.pendingUninstallOffline",
      "devices.agents.pendingInstall",
      "devices.agents.pendingUninstall",
      "devices.agents.failedNoError",
      "devices.agents.neverReported",
      "devices.agents.actions.update",
      "devices.agents.actions.uninstall",
      "devices.agents.actions.cancel",
      "devices.agents.actions.keep",
      "devices.agents.actions.install",
      "devices.agents.actions.retry",
      "devices.agents.actions.dismiss",
      "devices.agents.installTitle",
      "devices.agents.installBody",
      "devices.agents.installOfflineHint",
      "devices.agents.failedTitle",
      "devices.agents.failedBody",
      "devices.agents.uninstallTitle",
      "devices.agents.uninstallBody",
      "devices.agents.holdsSession",
      "devices.agents.provider.button",
      "devices.agents.provider.buttonLabel",
      "devices.agents.provider.menuTitle",
      "devices.agents.provider.none",
      "devices.agents.provider.noProviders",
      "devices.agents.provider.boundElsewhere",
      "devices.agents.provider.chipLabel",
      "devices.agents.provider.chipLabelNone",
      "devices.neverConnected",
    ],
    subStates: [
      {
        id: "install",
        title: { en: "Install dialog", zh: "安装对话框" },
        play: async (p) => {
          await clickChip(p, "cloud-runner", "Codex", "not_installed")
          await p.find("dialog", p.t("devices.agents.installTitle", { agent: "Codex", worker: "cloud-runner" }))
        },
      },
      {
        id: "downloading",
        title: { en: "Download in progress", zh: "正在下载" },
        play: async (p) => {
          await clickChip(p, "cloud-runner", "Codex", "not_installed")
          await p.click("button", p.t("devices.agents.actions.install"))
          await p.find("progressbar", p.t("devices.agents.progressLabel", { agent: "Codex" }))
        },
      },
      {
        id: "install-offline",
        title: { en: "Install on offline worker", zh: "在离线工作节点上安装" },
        play: async (p) => {
          const cancel = p.t("devices.agents.actionLabels.cancel", { agent: "Claude Code", worker: "nas" })
          await p.click("button", cancel)
          // The chip has the same name while the install is still wanted.
          await p.until("the install to be canceled", () => !p.has("button", cancel))
          await clickChip(p, "nas", "Claude Code", "not_installed")
          await p.findText(p.t("devices.agents.installOfflineHint", { agent: "Claude Code", worker: "nas" }))
        },
      },
      {
        id: "failed",
        title: { en: "Install failed", zh: "安装失败" },
        play: async (p) => {
          await clickChip(p, "lab-pi", "Claude Code", "failed")
          await p.find("dialog", p.t("devices.agents.failedTitle", { agent: "Claude Code", worker: "lab-pi" }))
        },
      },
      {
        id: "failed-no-error",
        title: { en: "Failed without a reason", zh: "安装失败但没有原因" },
        play: async (p) => {
          await clickChip(p, "arm-runner", "Claude Code", "failed")
          await p.findText(p.t("devices.agents.failedNoError"))
        },
      },
      {
        id: "pending-online",
        title: { en: "Waiting for an online worker", zh: "等待在线工作节点执行" },
        play: async (p) => {
          const list = await agentsOf(p, "pending-box")
          list.scrollIntoView({ block: "center" })
          await p.wait(300)
          const chip = p.t("devices.agents.chipLabel", { agent: "Claude Code", state: p.t("devices.agents.states.not_installed") })
          await p.hover("button", startsWith(chip), { within: list })
          await p.findText(p.t("devices.agents.pendingInstall"))
        },
      },
      {
        id: "never-reported",
        title: { en: "Install refused: never reported", zh: "安装被拒：从未上报" },
        play: async (p) => {
          await clickChip(p, "new-runner", "Claude Code", "unknown")
          const dialog = await p.find("dialog", p.t("devices.agents.installTitle", { agent: "Claude Code", worker: "new-runner" }))
          await p.findText(p.t("devices.agents.unknownHint"), { within: dialog })
          await p.click("button", p.t("devices.agents.actions.install"), { within: dialog })
          reveal(await p.findText(p.t("devices.agents.neverReported")))
        },
      },
      {
        id: "failed-offline",
        title: { en: "Failed on offline worker", zh: "离线工作节点上的安装失败" },
        play: async (p) => {
          await clickChip(p, "kiosk", "Claude Code", "failed")
          await p.find("dialog", p.t("devices.agents.failedTitle", { agent: "Claude Code", worker: "kiosk" }))
        },
      },
      {
        id: "uninstall",
        title: { en: "Uninstall confirmation", zh: "卸载确认" },
        play: async (p) => {
          await p.click("button", p.t("devices.agents.actionLabels.uninstall", { agent: "Claude Code", worker: "eric-mbp" }))
          await p.find("dialog", p.t("devices.agents.uninstallTitle", { agent: "Claude Code", worker: "eric-mbp" }))
        },
      },
      {
        id: "holds-session",
        title: { en: "Uninstall refused", zh: "卸载被拒" },
        play: async (p) => {
          await p.click("button", p.t("devices.agents.actionLabels.uninstall", { agent: "Claude Code", worker: "devbox" }))
          const dialog = await p.find("dialog", p.t("devices.agents.uninstallTitle", { agent: "Claude Code", worker: "devbox" }))
          await p.click("button", p.t("devices.agents.actions.uninstall"), { within: dialog })
          reveal(await p.findText(p.t("devices.agents.holdsSession", { agent: "Claude Code" })))
        },
      },
      {
        id: "provider-menu",
        title: { en: "Provider menu", zh: "提供方菜单" },
        play: async (p) => {
          await clickCentered(p, "button", p.t("devices.agents.provider.buttonLabel", { agent: "Codex", worker: "eric-mbp" }))
          await p.find("menuitemradio", startsWith("ChatGPT Pro"))
        },
      },
      {
        id: "no-providers",
        title: { en: "No providers for the agent", zh: "该 agent 没有提供方" },
        account: "dev",
        play: async (p) => {
          await p.click("button", p.t("devices.addWorker"))
          await p.click("radio", startsWith(p.t("devices.add.directions.listen")))
          await p.findText(p.t("devices.add.tokenNote"))
          await connect(p, "box.lan")
          await p.findText(p.t("devices.add.connected", { name: "box" }))
          await p.click("button", p.t("common.close"))
          await clickChip(p, "box", "Claude Code", "not_installed")
          await p.click("button", p.t("devices.agents.actions.install"))
          await p.click("button", p.t("devices.agents.provider.buttonLabel", { agent: "Claude Code", worker: "box" }))
          await p.findText(p.t("devices.agents.provider.noProviders", { agent: "Claude Code" }))
        },
      },
    ],
  },
  {
    id: "devices.add",
    category: "devices",
    title: { en: "Add device dialog", zh: "添加设备对话框" },
    description: {
      en: "Adding or rejoining a machine in both directions: links the device dials in with, and every pairing step and dial problem when the server connects.",
      zh: "两个方向添加或重新加入机器：设备连接服务器时的链接，服务器连接设备时的每一步和每种拨号问题。",
    },
    route: "/devices",
    play: async (p) => {
      await openAdd(p, "devices.addDevice")
    },
    keys: [
      "devices.addDevice",
      "devices.add.descriptionDev",
      "devices.add.description",
      "devices.add.direction",
      "devices.add.directions.dial",
      "devices.add.directions.listen",
      "devices.add.role",
      "devices.add.roles.daemon",
      "devices.add.roles.worker",
      "devices.add.roles.both",
      "devices.add.roleHints.daemon",
      "devices.add.name",
      "devices.add.nameHint",
      "devices.add.generate",
      "devices.add.waiting",
      "devices.add.devBuild",
      "devices.add.workerNote",
      "devices.add.workerNoteDev",
      "devices.add.expires",
      "devices.add.platform",
      "devices.add.runOnMachine",
      "devices.copyCommand",
      "devices.rejoin.title",
      "devices.rejoin.descriptionDevice",
      "devices.rejoin.forceNote",
      "devices.rejoin.doneConnected",
      "devices.rejoin.done",
      "devices.rejoin.doneHint",
      "validation.identityNameSpaces",
      "devices.add.descriptionListen",
      "devices.add.listenPort",
      "devices.add.listenPortHint",
      "devices.add.listenPortHintLocal",
      "devices.add.listenLocalOnly",
      "devices.add.listenPorts.daemon",
      "devices.add.stepRun",
      "devices.add.stepConnect",
      "devices.add.tokenNote",
      "devices.add.address",
      "devices.add.addresses.daemon",
      "devices.add.addresses.worker",
      "devices.add.addressHint",
      "devices.add.host",
      "devices.add.pairingToken",
      "devices.add.connect",
      "devices.add.httpWarning",
      "validation.dialHostPort",
      "validation.portInvalid",
      "validation.pairingTokenRequired",
      "devices.dialProblems.unreachable",
      "devices.dialProblems.timeout",
      "devices.dialProblems.tls",
      "devices.dialProblems.rejected",
      "devices.dialProblems.busy",
      "devices.dialProblems.not_circus",
      "devices.dialProblems.already_paired",
      "devices.dialProblems.name_taken",
      "devices.dialProblems.handshake",
      "devices.add.paired.daemon",
      "devices.add.connected",
      "devices.add.connectedHint",
      "devices.add.workerJoinedToo",
      "devices.add.joined",
      "devices.add.notConnectedYet",
      "devices.add.connectedWorkerHint",
      "devices.add.joinedHint",
      "devices.add.joinedWorkerHint",
      "devices.add.workerPending",
      "devices.add.workerFailedHint",
      "devices.add.workerFailedHintNoLink",
      "devices.add.expired",
      "devices.add.expiredHint",
      "devices.add.generateNew",
    ],
    subStates: [
      {
        id: "worker",
        title: { en: "Add worker", zh: "添加工作节点" },
        play: async (p) => {
          await openAdd(p, "devices.addWorker")
        },
      },
      {
        id: "name-error",
        title: { en: "Invalid name", zh: "名称无效" },
        play: async (p) => {
          await openAdd(p, "devices.addDevice")
          const name = await p.find("textbox", startsWith(p.t("devices.add.name")))
          await tour(p, name, null, [
            ["b".repeat(64), p.tp("validation.identityNameTooLong")],
            ["box!", p.tp("validation.identityNameChars")],
          ])
          await p.type("textbox", startsWith(p.t("devices.add.name")), " box")
          await p.findText(p.t("validation.identityNameSpaces"))
        },
      },
      {
        id: "link",
        title: { en: "Link, development build", zh: "链接（开发构建）" },
        play: async (p) => {
          await openAdd(p, "devices.addDevice")
          await p.click("radio", startsWith(p.t("devices.add.roles.both")))
          await p.click("button", p.t("devices.add.generate"))
          await p.findText(p.t("devices.add.waiting"))
        },
      },
      {
        id: "release",
        title: { en: "Link, release build", zh: "链接（正式版本）" },
        presets: ["release"],
        play: async (p) => {
          await openAdd(p, "devices.addDevice")
          await p.click("radio", startsWith(p.t("devices.add.roles.both")))
          await p.click("button", p.t("devices.add.generate"))
          await p.findText(p.t("devices.add.workerNote"))
        },
      },
      {
        id: "rejoin",
        title: { en: "Rejoin by link", zh: "用链接重新加入" },
        play: async (p) => {
          await p.click("button", p.t("devices.actionsDevice", { name: "eric-win" }))
          await p.click("menuitem", p.t("devices.rejoinAction"))
          await p.find("dialog", p.t("devices.rejoin.title", { name: "eric-win" }))
          await p.click("button", p.t("devices.add.generate"))
          await p.findText(p.t("devices.rejoin.forceNote", { name: "eric-win" }))
        },
      },
      {
        id: "join-device",
        title: { en: "Link used: device joined", zh: "链接已用：设备已加入" },
        presets: ["join"],
        play: async (p) => {
          await generateLink(p, "daemon")
          await p.findText(p.t("devices.add.connected", { name: JOINED }), { timeout: 15_000 })
        },
      },
      {
        id: "join-worker",
        title: { en: "Link used: worker joined", zh: "链接已用：工作节点已加入" },
        presets: ["join"],
        play: async (p) => {
          await generateLink(p, "worker")
          await p.findText(p.t("devices.add.connectedWorkerHint"), { timeout: 15_000 })
        },
      },
      {
        id: "join-both",
        title: { en: "Link used: both joined", zh: "链接已用：两个角色都已加入" },
        presets: ["join"],
        play: async (p) => {
          await generateLink(p, "both")
          await p.findText(p.t("devices.add.workerJoinedToo", { name: JOINED }), { timeout: 15_000 })
        },
      },
      {
        id: "join-rejoin",
        title: { en: "Rejoined by link", zh: "已用链接重新加入" },
        presets: ["join"],
        play: async (p) => {
          await p.click("button", p.t("devices.actionsDevice", { name: "eric-win" }))
          await p.click("menuitem", p.t("devices.rejoinAction"))
          await p.find("dialog", p.t("devices.rejoin.title", { name: "eric-win" }))
          await p.click("button", p.t("devices.add.generate"))
          await p.findText(p.t("devices.rejoin.doneConnected", { name: "eric-win" }), { timeout: 15_000 })
        },
      },
      {
        id: "join-rejoin-offline",
        title: { en: "Rejoined, not connected", zh: "已重新加入，未连接" },
        presets: ["joinoffline"],
        play: async (p) => {
          await p.click("button", p.t("devices.actionsDevice", { name: "eric-win" }))
          await p.click("menuitem", p.t("devices.rejoinAction"))
          await p.find("dialog", p.t("devices.rejoin.title", { name: "eric-win" }))
          await p.click("button", p.t("devices.add.generate"))
          await p.findText(p.t("devices.rejoin.done", { name: "eric-win" }), { timeout: 15_000 })
        },
      },
      {
        id: "join-offline",
        title: { en: "Joined, never connected", zh: "已加入，从未连接" },
        presets: ["joinoffline"],
        play: async (p) => {
          await generateLink(p, "daemon")
          await p.findText(p.t("devices.add.joinedHint"), { timeout: 15_000 })
        },
      },
      {
        id: "join-worker-offline",
        title: { en: "Worker joined, never connected", zh: "工作节点已加入，从未连接" },
        presets: ["joinoffline"],
        play: async (p) => {
          await generateLink(p, "worker")
          await p.findText(p.t("devices.add.joinedWorkerHint"), { timeout: 15_000 })
        },
      },
      {
        id: "join-pending",
        title: { en: "Device joined, worker pending", zh: "设备已加入，工作节点未加入" },
        presets: ["joinoffline"],
        play: async (p) => {
          await generateLink(p, "both")
          reveal(await p.findText(p.t("devices.add.workerFailedHint"), { timeout: 15_000 }))
        },
      },
      {
        id: "join-pending-expired",
        title: { en: "Worker pending, link expired", zh: "工作节点未加入，链接已过期" },
        presets: ["joinoffline"],
        play: async (p) => {
          await generateLink(p, "both")
          await p.findText(p.t("devices.add.workerFailedHintNoLink"), { timeout: 40_000 })
        },
      },
      {
        id: "link-expired",
        title: { en: "Link expired", zh: "链接已过期" },
        presets: ["shortlink"],
        play: async (p) => {
          await generateLink(p, "daemon")
          await p.find("button", p.t("devices.add.generateNew"), { timeout: 20_000 })
        },
      },
      {
        id: "listen",
        title: { en: "Listen setup", zh: "监听方向设置" },
        play: openListen,
      },
      {
        id: "listen-both",
        title: { en: "Both roles, local only", zh: "两个角色，仅本机" },
        play: async (p) => {
          await openListen(p)
          await p.click("radio", startsWith(p.t("devices.add.roles.both")))
          await p.click("checkbox", p.t("devices.add.listenLocalOnly"))
          await p.findText(p.t("devices.add.listenPortHintLocal"))
        },
      },
      {
        id: "listen-invalid",
        title: { en: "Invalid address", zh: "地址无效" },
        play: async (p) => {
          await openListen(p)
          const submit = p.t("devices.add.connect")
          await tour(p, await p.find("textbox", p.t("devices.add.listenPort")), submit, [["", p.tp("validation.portRequired")]])
          await tour(p, await p.find("textbox", p.t("devices.add.host")), submit, [
            ["", p.tp("validation.dialHostRequired")],
            ["[::1", p.tp("validation.dialHostInvalid")],
          ])
          await p.type("textbox", p.t("devices.add.listenPort"), "0")
          await p.type("textbox", p.t("devices.add.host"), "box.lan:80")
          await p.click("button", p.t("devices.add.connect"))
          await p.findText(p.t("validation.dialHostPort"))
          await p.findText(p.t("validation.pairingTokenRequired"))
        },
      },
      listenProblem("refused", "unreachable", { en: "unreachable", zh: "不可达" }),
      listenProblem("timeout", "timeout", { en: "no answer", zh: "无应答" }),
      listenProblem("tls", "tls", { en: "TLS failed", zh: "TLS 失败" }),
      listenProblem("rejected", "rejected", { en: "token refused", zh: "令牌被拒" }),
      listenProblem("busy", "busy", { en: "held by another server", zh: "被其他服务器占用" }),
      listenProblem("nginx", "not_circus", { en: "not circus", zh: "不是 circus" }),
      listenProblem("paired", "already_paired", { en: "already paired", zh: "已配对" }),
      listenProblem("taken", "name_taken", { en: "name taken", zh: "名称已占用" }),
      listenProblem("handshake", "handshake", { en: "handshake failed", zh: "握手失败" }),
      {
        id: "listen-partial",
        title: { en: "One role paired", zh: "一个角色已配对" },
        play: async (p) => {
          await openListen(p)
          await p.click("radio", startsWith(p.t("devices.add.roles.both")))
          await connect(p, { daemon: "box.lan", worker: "refused.lan" })
          await p.findText(p.t("devices.add.paired.daemon", { name: "box" }))
        },
      },
      {
        id: "listen-done",
        title: { en: "Joined and connected", zh: "已加入并连接" },
        play: async (p) => {
          await openListen(p)
          await connect(p, "box.lan")
          await p.findText(p.t("devices.add.connected", { name: "box" }))
        },
      },
      {
        id: "listen-done-both",
        title: { en: "Both joined", zh: "两个角色都已加入" },
        play: async (p) => {
          await openListen(p)
          await p.click("radio", startsWith(p.t("devices.add.roles.both")))
          await connect(p, { daemon: "box.lan", worker: "box.lan" })
          await p.findText(p.t("devices.add.workerJoinedToo", { name: "box" }))
        },
      },
      {
        id: "listen-nolink",
        title: { en: "Joined, not connected", zh: "已加入，未连接" },
        play: async (p) => {
          await openListen(p)
          await connect(p, "nolink.lan")
          await p.findText(p.t("devices.add.joined", { name: "nolink" }))
        },
      },
      {
        id: "rejoin-listen",
        title: { en: "Rejoin by address", zh: "用地址重新加入" },
        presets: ["listen"],
        play: async (p) => {
          await p.click("button", p.t("devices.actionsDevice", { name: "lab-nas" }))
          await p.click("menuitem", p.t("devices.rejoinAction"))
          await p.find("dialog", p.t("devices.rejoin.title", { name: "lab-nas" }))
          await p.type("textbox", p.t("devices.add.pairingToken"), "pair-1")
          await p.click("button", p.t("devices.add.connect"))
          await p.findText(p.t("devices.rejoin.doneConnected", { name: "lab-nas" }))
        },
      },
    ],
  },
]
