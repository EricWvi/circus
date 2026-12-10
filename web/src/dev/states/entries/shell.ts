import type { Play } from "../play"
import type { Entry } from "../registry"

/** Opens the user menu of `email` on the rail. */
async function openUserMenu(p: Play, email: string) {
  await p.click("button", email)
  await p.find("menu")
}

/** Types into the code font's filter (cmdk's input, named by the Command's label). */
async function typeFont(p: Play, text: string) {
  await p.type("combobox", p.t("settings.codeFont"), text)
}

async function saveName(p: Play, name: string) {
  await p.type("textbox", p.t("settings.displayName"), name)
  await p.click("button", p.t("common.save"))
}

export const shellEntries: Entry[] = [
  {
    id: "shell.sidebar",
    category: "shell",
    title: { en: "Rail and project sidebar", zh: "导航轨与项目侧栏" },
    description: {
      en: "The rail, the project tree and session rows in every state, the 10-row limit, the empty tree, hiding and peeking, and a narrow window's layout.",
      zh: "导航轨、项目树和各种状态的会话行，10 行上限、空的项目树、隐藏与悬停浮出，以及窄窗口的布局。",
    },
    presets: ["queue", "worker", "unread"],
    // The sidebar is not the page's main area: its project tree.
    landmark: (p) => p.find("button", p.tp("sidebar.collapseProject", { name: "circus" })).then(() => {}),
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
      "sidebar.collapseProject",
      "sidebar.expandProject",
      "sidebar.allSessions",
      "sidebar.noActiveSessions",
      "projects.newProject",
      "issues.issuesOf",
      "memory.memoryOf",
      "ledger.ledgerOf",
      "sessionList.states.needsYou",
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
        // The row's Issues, Memory and Ledger links show while the row is hovered or holds focus.
        play: async (p) => {
          const issues = await p.find("link", p.t("issues.issuesOf", { name: "circus" }))
          await p.step("focus circus's row actions", async () => issues.focus())
        },
      },
      {
        id: "collapsed",
        title: { en: "Collapsed projects", zh: "折叠的项目" },
        play: async (p) => {
          await p.click("button", p.t("sidebar.collapseProject", { name: "circus" }))
          await p.click("button", p.t("sidebar.collapseProject", { name: "palace" }))
          await p.find("button", p.t("sidebar.expandProject", { name: "palace" }))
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
        id: "longtext",
        title: { en: "Long names and old sessions", zh: "长名字与旧会话" },
        presets: ["longtext"],
        route: "/p/long-project",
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
    description: {
      en: "The account menu on the rail: email, super user badge, theme, language, settings and sign out.",
      zh: "导航轨底部的账号菜单：邮箱、超级用户标记、主题、语言、设置和登出。",
    },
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
    description: {
      en: "Account name, developer mode, appearance, the code font and its size, and auto-archive.",
      zh: "账号名字、开发者模式、外观、代码字体与字号，以及自动归档。",
    },
    route: "/settings",
    keys: [
      "settings.title",
      "settings.account",
      "settings.displayName",
      "settings.displayNameDescription",
      "settings.developerMode",
      "settings.developerModeDescription",
      "settings.appearance",
      "settings.theme",
      "settings.language",
      "settings.codeFont",
      "settings.codeFontDescription",
      "settings.defaultFont",
      "settings.filterFonts",
      "settings.showInstalledFonts",
      "settings.useFont",
      "settings.notFontName",
      "settings.fontMissing",
      "settings.codeFontSize",
      "settings.smaller",
      "settings.larger",
      "settings.sizeRange",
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
        id: "oldAccount",
        title: { en: "Account without a display name", zh: "没有显示名的账号" },
        presets: ["oldaccount"],
        play: async (p) => {
          await p.until("the name from the email", () =>
            p.all("textbox", p.t("settings.displayName")).some((el) => (el as HTMLInputElement).value === "eric"),
          )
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
        id: "sizeInvalid",
        title: { en: "Size out of range", zh: "字号超出范围" },
        play: async (p) => {
          await p.type("spinbutton", p.t("settings.codeFontSize"), "99")
        },
      },
    ],
  },
]
