import type { Play } from "../play"
import { isMacPlatform } from "@/lib/terminal-keys"

import type { Entry } from "../registry"

import { pick } from "./library"

/** Opens the user menu of `email` on the rail. */
async function openUserMenu(p: Play, email: string) {
  await p.click("button", email)
  await p.find("menu")
}

/** Opens the code font's list, under the button that shows the chosen font. */
async function openFonts(p: Play) {
  await p.step("open the code font list", async () => {
    document.querySelector<HTMLElement>("[data-code-font-trigger]")?.click()
  })
  await p.find("combobox", p.t("settings.codeFont"))
}

/** Types into the code font's filter (cmdk's input, named by the Command's label). */
async function typeFont(p: Play, text: string) {
  await openFonts(p)
  await p.type("combobox", p.t("settings.codeFont"), text)
}

/**
 * Sets the interface and content sizes from their selects, with the
 * keyboard: a synthetic click on an option lands where the trigger was
 * pressed, which Radix takes for the opening press and ignores.
 */
async function chooseSizes(p: Play, size: "small" | "large") {
  for (const setting of ["settings.interfaceSize", "settings.contentSize"]) {
    const trigger = await p.find("combobox", p.t(setting))
    trigger.focus()
    await p.press("Enter", trigger)
    const item = await p.find("option", p.t(`settings.sizes.${size}`))
    item.focus()
    await p.press("Enter", item)
    await p.until(`${setting} to be ${size}`, () => trigger.textContent === p.t(`settings.sizes.${size}`))
  }
}

async function saveName(p: Play, name: string) {
  await p.click("button", p.t("settings.editDisplayName"))
  await p.type("textbox", p.t("settings.displayName"), name)
  await p.click("button", p.t("common.save"))
}

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")

/** The bell, named with or without its dot. */
const bellName = (p: Play) => new RegExp(`^(${escape(p.t("notifications.bell"))}|${escape(p.t("notifications.bellUnseen"))})$`)

/**
 * Opens the notification center from the rail's bell; on a narrow window
 * the bell is in the drawer, opened first.
 */
async function openCenter(p: Play): Promise<HTMLElement> {
  if (!p.has("button", bellName(p))) await p.click("button", p.t("sidebar.toggle"))
  await p.click("button", bellName(p))
  return p.find("dialog", p.t("notifications.title"))
}

/** Raises a local notice on the Library page: a folder without files was chosen. */
async function raiseEmptyFolder(p: Play) {
  await p.find("list", p.t("library.tabs.files"))
  await pick(p, "folder", [])
  await p.find("region", p.t("library.upload.emptyFolder"))
}

/** Waits for the notification written after the page loaded (`notifylater`) to float. */
const floatLater = (p: Play) => p.find("region", p.tp("notifications.projectFoldersLeft", { name: "scratch" }), { timeout: 15_000 })

export const shellEntries: Entry[] = [
  {
    id: "shell.sidebar",
    category: "shell",
    title: { en: "Rail and project sidebar", zh: "导航轨与项目侧栏" },
    narrow: true,
    presets: ["queue", "worker", "unread"],
    // The sidebar is not the page's main area: its project tree.
    landmark: (p) => p.find("button", "circus").then(() => {}),
    route: "/",
    keys: [
      "sidebar.sections",
      "sidebar.sessions",
      "sidebar.library",
      "sidebar.devices",
      "sidebar.search",
      "sidebar.collapse",
      "sidebar.expand",
      "sidebar.projects",
      "sidebar.projectActions",
      "sidebar.projectMenu.manageSessions",
      "sidebar.projectMenu.ledger",
      "sidebar.projectMenu.issues",
      "sidebar.projectMenu.memory",
      "sidebar.projectMenu.settings",
      "projects.newSession",
      "sidebar.resize",
      "sidebar.allSessions",
      "sidebar.noActiveSessions",
      "projects.newProject",
      "status.running",
      "status.queued",
      "status.read_only",
      "workspace.mark.preparing",
      "time.minutes",
      "time.hours",
      "time.days",
    ],
    subStates: [
      {
        id: "default",
        title: { en: "Project tree", zh: "项目树" },
        // The row's menu and new session link show while the row is hovered or holds focus.
        play: async (p) => {
          const menu = await p.find("button", p.t("sidebar.projectActions", { name: "circus" }))
          await p.step("focus circus's menu", async () => menu.focus())
        },
      },
      {
        id: "projectMenu",
        title: { en: "Project menu", zh: "项目菜单" },
        play: async (p) => {
          await p.click("button", p.t("sidebar.projectActions", { name: "circus" }))
          await p.find("menuitem", p.t("sidebar.projectMenu.ledger"))
        },
      },
      {
        id: "projectMenuNoLedger",
        title: { en: "Project menu without a Ledger", zh: "没开 Ledger 的项目菜单" },
        presets: ["ledgeroff"],
        play: async (p) => {
          await p.click("button", p.t("sidebar.projectActions", { name: "toolbox" }))
          await p.find("menuitem", p.t("sidebar.projectMenu.manageSessions"))
        },
      },
      {
        id: "collapsed",
        title: { en: "Collapsed projects", zh: "折叠的项目" },
        play: async (p) => {
          await p.click("button", "circus")
          await p.click("button", "palace")
          await p.until("palace folded", () =>
            [...document.querySelectorAll("button")].some(
              (b) => b.textContent === "palace" && b.getAttribute("aria-expanded") === "false",
            ),
          )
        },
      },
      {
        id: "many",
        title: { en: "More than 10 sessions", zh: "超过 10 个会话" },
        presets: ["many"],
        route: "/p/circus/s/quic-spike",
        play: async (p) => {
          await p.find("link", p.t("sidebar.allSessions"))
        },
      },
      {
        id: "hidden",
        title: { en: "Sidebar hidden and peeking", zh: "侧栏隐藏与浮出" },
        play: async (p) => {
          await p.click("button", p.t("sidebar.collapse"))
          await p.hover("link", p.t("sidebar.sessions"))
          await p.find("button", p.t("sidebar.expand"))
        },
      },
      {
        id: "shortcutTip",
        title: { en: "A tooltip that names a shortcut (⌘B)", zh: "写着快捷键的提示（⌘B）" },
        // The shortcut's symbols stand as tall as the capitals beside them (docs/design.md, "Keyboard shortcuts").
        play: async (p) => {
          await p.hover("button", p.t("sidebar.collapse"))
          await p.find("tooltip", `${p.t("sidebar.collapse")} ${isMacPlatform() ? "⌘B" : "Ctrl+B"}`)
        },
      },
      {
        id: "longtext",
        title: { en: "Long names and old sessions", zh: "长名字与旧会话" },
        presets: ["longtext"],
        route: "/p/long-project/sessions",
      },
      {
        id: "empty",
        title: { en: "No projects", zh: "没有项目" },
        account: "dev",
        landmark: (p) => p.findText(p.t("projects.newProject")).then(() => {}),
      },
    ],
  },
  {
    id: "shell.userMenu",
    category: "shell",
    title: { en: "User menu", zh: "用户菜单" },
    route: "/",
    play: (p) => openUserMenu(p, "eric@example.com"),
    keys: [
      "userMenu.superUser",
      "userMenu.theme",
      "userMenu.themes.light",
      "userMenu.themes.dark",
      "userMenu.themes.system",
      "userMenu.language",
      "userMenu.systemLanguage",
      "userMenu.settings",
      "userMenu.signOut",
    ],
    subStates: [
      { id: "super", title: { en: "Super user", zh: "超级用户" } },
      {
        id: "language",
        title: { en: "Language submenu", zh: "语言子菜单" },
        play: async (p) => {
          await openUserMenu(p, "eric@example.com")
          // The item also shows the current choice.
          await p.click("menuitem", p.part(p.t("userMenu.language")))
          await p.find("menuitemradio", "English")
        },
      },
      {
        id: "user",
        title: { en: "Regular user", zh: "普通用户" },
        account: "dev",
        play: (p) => openUserMenu(p, "dev@example.com"),
      },
    ],
  },
  {
    id: "shell.settings",
    category: "shell",
    title: { en: "Settings page", zh: "设置页" },
    route: "/settings",
    keys: [
      "settings.title",
      "settings.account",
      "settings.displayName",
      "settings.displayNameDescription",
      "settings.editDisplayName",
      "settings.developerMode",
      "settings.developerModeDescription",
      "settings.appearance",
      "settings.theme",
      "settings.themeDescription",
      "settings.language",
      "settings.languageDescription",
      "settings.interfaceSize",
      "settings.interfaceSizeDescription",
      "settings.contentSize",
      "settings.contentSizeDescription",
      "settings.sizes.small",
      "settings.sizes.medium",
      "settings.sizes.large",
      "settings.codeFont",
      "settings.codeFontDescription",
      "settings.defaultFont",
      "settings.filterFonts",
      "settings.showInstalledFonts",
      "settings.useFont",
      "settings.notFontName",
      "settings.fontMissing",
      "settings.fontNotInstalled",
      "settings.appearanceFailed",
      "settings.codeFontSize",
      "settings.codeFontSizeDescription",
      "settings.terminalFont",
      "settings.terminalFontDescription",
      "settings.sameAsCodeFont",
      "settings.terminalFontSize",
      "settings.terminalFontSizeDescription",
      "settings.preview",
      "settings.reset",
      "settings.sessions",
      "settings.autoArchive",
      "settings.autoArchiveDays_other",
      "settings.autoArchiveDescription",
      "validation.displayNameRequired",
      "validation.displayNameTooLong",
    ],
    subStates: [
      { id: "default", title: { en: "Settings", zh: "设置" } },
      {
        id: "terminalFont",
        title: { en: "Terminal font, following the code font", zh: "终端字体，跟随代码字体" },
        play: async (p) => {
          await p.step("open the terminal font list", async () => {
            document.querySelector<HTMLElement>("[data-terminal-font-trigger]")?.click()
          })
          await p.find("combobox", p.t("settings.terminalFont"))
        },
      },
      {
        id: "oldAccount",
        title: { en: "Account without a display name", zh: "没有显示名的账号" },
        presets: ["oldaccount"],
        play: async (p) => {
          await p.until("the name from the email", () => document.querySelector("[data-display-name]")?.textContent === "eric")
        },
      },
      {
        id: "nameRequired",
        title: { en: "Name empty", zh: "名字为空" },
        play: async (p) => {
          await saveName(p, "")
          await p.findText(p.t("validation.displayNameRequired"))
        },
      },
      {
        id: "nameTooLong",
        title: { en: "Name too long", zh: "名字过长" },
        play: async (p) => {
          await saveName(p, "x".repeat(65))
          await p.findText(p.tp("validation.displayNameTooLong"))
        },
      },
      {
        id: "fontList",
        title: { en: "Code font list, with the preview", zh: "代码字体列表和预览" },
        play: async (p) => {
          await openFonts(p)
          await p.findText(p.t("settings.preview"))
        },
      },
      {
        id: "sizePreview",
        title: { en: "Code font size box focused, with the preview", zh: "代码字号框获得焦点，显示预览" },
        play: async (p) => {
          const box = await p.find("spinbutton", p.t("settings.codeFontSize"))
          await p.step("focus the code font size box", async () => box.focus())
          await p.find("group", p.t("settings.preview"))
        },
      },
      {
        id: "sizesLarge",
        title: { en: "Interface and content sizes Large", zh: "界面和内容字号为大" },
        play: (p) => chooseSizes(p, "large"),
      },
      {
        id: "sizesSmall",
        title: { en: "Interface and content sizes Small", zh: "界面和内容字号为小" },
        play: (p) => chooseSizes(p, "small"),
      },
      {
        id: "fontGeneric",
        title: { en: "Generic family typed", zh: "输入了通用字体族" },
        play: async (p) => {
          await typeFont(p, "monospace")
          await p.findText(p.t("settings.notFontName"))
        },
      },
      {
        id: "fontMissing",
        title: { en: "Unknown font typed", zh: "输入了不存在的字体" },
        play: async (p) => {
          await typeFont(p, "Nope Mono")
          await p.findText(p.t("settings.fontMissing"))
        },
      },
      {
        id: "fontNotInstalled",
        title: { en: "A font not installed here chosen", zh: "选了本机没有的字体" },
        play: async (p) => {
          await typeFont(p, "Nope Mono")
          await p.press("Enter")
          await p.findText(p.t("settings.fontNotInstalled"))
        },
      },
      {
        id: "sizeInvalid",
        title: { en: "Size out of range", zh: "字号超出范围" },
        play: async (p) => {
          await p.type("spinbutton", p.t("settings.codeFontSize"), "99")
        },
      },
    ],
  },
  {
    id: "shell.notifications",
    category: "shell",
    title: { en: "Notifications", zh: "通知" },
    narrow: true,
    route: "/",
    // The base view: the center with nothing in it.
    play: async (p) => {
      const center = await openCenter(p)
      await p.findText(p.t("notifications.empty"), { within: center })
    },
    keys: [
      "notifications.title",
      "notifications.terminalsEnded_other",
      "notifications.bell",
      "notifications.bellUnseen",
      "notifications.empty",
      "notifications.clearAll",
      "notifications.clear",
      "notifications.showDetails",
      "notifications.hideDetails",
      "notifications.details",
      "notifications.projectFolderLeft",
      "notifications.projectFoldersLeft",
      "library.upload.emptyFolder",
      "projects.folderKept",
      "projects.folderNotDeleted",
    ],
    subStates: [
      {
        id: "local",
        title: { en: "One notice of this page", zh: "一条本页的提示" },
        route: "/library",
        play: async (p) => {
          await raiseEmptyFolder(p)
          const center = await openCenter(p)
          await p.findText(p.t("library.upload.emptyFolder"), { within: center })
        },
      },
      {
        id: "details",
        title: { en: "Several, with details", zh: "多条，展开详情" },
        presets: ["notifications"],
        play: async (p) => {
          const center = await openCenter(p)
          await p.clickAll("button", p.t("notifications.showDetails"), { within: center })
          await p.findText(p.tp("projects.folderNotDeleted", { device: "palace-builder" }), { within: center })
        },
      },
      {
        id: "unseen",
        title: { en: "Unseen: the bell's dot", zh: "未读：铃铛上的圆点" },
        presets: ["notifications"],
        // On a narrow window the bell is in the drawer.
        play: async (p) => {
          if (!p.has("button", bellName(p))) await p.click("button", p.t("sidebar.toggle"))
          await p.find("button", p.t("notifications.bellUnseen"))
        },
      },
      {
        id: "floating",
        title: { en: "Floating, with Details", zh: "漂浮提示，带详情" },
        presets: ["notifylater"],
        play: async (p) => {
          const notice = await floatLater(p)
          await p.find("button", p.t("notifications.details"), { within: notice })
        },
      },
      {
        id: "floatingPlain",
        title: { en: "Floating, one sentence only", zh: "漂浮提示，只有一句话" },
        route: "/library",
        play: raiseEmptyFolder,
      },
      {
        id: "connection",
        title: { en: "Floating under the connection box", zh: "漂浮在连接提示下方" },
        presets: ["streamdown", "notifylater"],
        route: "/p/circus/s/fix-auth-refresh",
        play: async (p) => {
          await p.findText(p.t("session.connection.reconnectingNow"), { timeout: 20_000 })
          await floatLater(p)
        },
      },
      {
        id: "phone",
        title: { en: "On a phone (open in a narrow window)", zh: "手机上（在窄窗口中打开）" },
        presets: ["notifications"],
        play: async (p) => {
          const center = await openCenter(p)
          await p.click("button", p.t("notifications.showDetails"), { within: center })
          await p.find("button", p.t("notifications.hideDetails"), { within: center })
        },
      },
    ],
  },
]
