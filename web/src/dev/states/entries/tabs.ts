// The tab panel beside a session's conversation: the panel itself, its
// terminals and its files.

import { MAX_LISTED, setMockFilesOffline } from "@/api/mock/session-files"
import { DEEP_PATH, ETC_FILE, LINKS_OUT, LONG_DIRECTORY, LONG_FILE_NAME, SHARED_LINK } from "@/api/mock/session-files-demo"
import { LONG_TERMINAL_TITLE } from "@/api/mock/terminals-demo"
import { isMacPlatform } from "@/lib/terminal-keys"

import type { Play } from "../play"
import type { Entry } from "../registry"

/** The session the scenarios show (circus's web-vite, on devbox). */
const ROUTE = "/p/circus/s/web-vite"

/** Shows the panel from the title row; with no tabs it shows a new tab. */
async function showTabs(p: Play) {
  await p.click("button", p.t("tabPanel.show"))
  await p.find("tablist", p.t("tabPanel.label"))
}

/** Shows the panel's new tab and waits for its cards. */
async function newTab(p: Play) {
  await showTabs(p)
  return p.find("region", p.t("tabPanel.open"))
}

/** Waits for the line under the cards to say `key` (why the Terminal card, the Files card or both are disabled). */
async function blocked(p: Play, key: string, options?: Record<string, unknown>) {
  await newTab(p)
  await p.findText(p.t(key, options))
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

/** Waits for the sidebar beside the rail to be in `state` (a wide window; a phone has none beside the page). */
async function sidebarState(p: Play, state: "collapsed" | "expanded") {
  if (window.innerWidth < 768) return
  await p.until(`the sidebar ${state}`, () => document.querySelector("[data-slot=sidebar]")?.getAttribute("data-state") === state)
}

/** Opens a new tab from the panel's "+" and turns it into the attachments. */
async function attachmentsTab(p: Play) {
  await p.click("button", p.t("tabPanel.newTab"))
  await p.click("button", p.t("attachments.title"), { within: await p.find("region", p.t("tabPanel.open")) })
  await p.find("list", p.t("attachments.title"))
}

/**
 * Waits until the page has read the session's `count` terminals: their
 * contents stay mounted, out of sight, while the panel is hidden. Showing
 * the panel before would open a new tab first.
 */
async function listed(p: Play, count: number) {
  await p.until(`${count} terminals listed`, () => document.querySelectorAll("[data-terminal]").length >= count)
}

/** Shows the panel once the session's terminal is read, and waits for its area. */
async function showTerminal(p: Play, name = "zsh") {
  await listed(p, 1)
  await showTabs(p)
  await p.find("tab", name)
  return p.find("group", p.t("terminal.region", { name }))
}

/** Presses the terminal's search key (Ctrl+F, ⌘F on macOS) in the focused terminal. */
async function openSearch(p: Play) {
  const focused = () => document.activeElement?.classList.contains("xterm-helper-textarea") === true
  await p.wait(500)
  // Showing the panel gives the terminal focus; a click into it does too.
  if (!focused()) {
    const screen = document.querySelector("[data-terminal-host] .xterm-screen")
    if (screen) await p.clickOn(screen, "the terminal")
  }
  await p.until("the terminal to have focus", focused)
  await p.step("press the search key", async () => {
    const mac = isMacPlatform()
    const init = { key: "f", code: "KeyF", ctrlKey: !mac, metaKey: mac, bubbles: true, cancelable: true }
    document.activeElement?.dispatchEvent(new KeyboardEvent("keydown", init))
  })
  await p.find("search", p.t("terminal.search.label"))
}

/** Opens the Files tab from the new tab's card and waits for the tree's first rows. */
async function filesTab(p: Play) {
  await p.click("button", p.t("tabPanel.files"), { within: await newTab(p) })
  await p.find("treeitem", "src")
}

/** Chooses Refresh in the menu of the tab titled `title` (a Files or a file tab). */
async function refreshFromMenu(p: Play, title: string) {
  await p.rightClick("tab", title)
  await p.click("menuitem", p.t("tabPanel.menu.refresh"))
}

/**
 * Sends "file cards" (Read, Edit and Write cards whose files the mock's
 * device has) and opens `path` from its name in a card, pressing it as a
 * user would; a path among the three reads first opens their group.
 */
async function openFromCard(p: Play, path: string, title: string) {
  await p.send("file cards")
  const name = p.t("session.tool.openFile", { name: path })
  if (!p.has("button", name)) await p.click("button", p.t("session.tool.group", { count: 3 }))
  await p.click("button", name)
  await p.find("tab", title)
}

/** Expands each directory on the way to `path` (and `path` itself when it is one), in the tree. */
async function expand(p: Play, path: string) {
  const parts = path.split("/")
  for (let i = 1; i <= parts.length; i++) {
    const dir = parts.slice(0, i).join("/")
    const row = document.querySelector<HTMLElement>(`[role=treeitem][data-tree-path="${CSS.escape(dir)}"]`)
    if (!row || row.dataset.kind !== "directory") break
    if (row.getAttribute("aria-expanded") !== "true") await p.clickOn(row, dir)
    await p.until(`${dir} to be read`, () => row.getAttribute("aria-busy") === null)
  }
}

/** Scrolls the tree (only it: the page stays where it is) so that `row` is in its middle. */
function scrollTreeTo(row: HTMLElement) {
  const box = row.closest<HTMLElement>("[data-files-scroller]")
  if (!box) return
  box.scrollTop += row.getBoundingClientRect().top - box.getBoundingClientRect().top - (box.clientHeight - row.offsetHeight) / 2
}

/**
 * Presses a link of the tree not found out yet, and waits until its
 * listing says what it is: a failure under it, a folder, or a file (whose
 * tab then takes the tree's place).
 */
async function pressLink(p: Play, path: string) {
  const row = () => document.querySelector<HTMLElement>(`[role=treeitem][data-tree-path="${CSS.escape(path)}"]`)
  await p.until(`${path} in the tree`, () => row()?.dataset.kind === "link")
  await p.step(`scroll to ${path}`, async () => scrollTreeTo(row()!))
  await p.clickOn(row()!, path)
  await p.until(
    `${path} to be found out`,
    () =>
      document.querySelector(`[data-files-failed="${CSS.escape(path)}"]`) !== null ||
      row() === null ||
      (row()!.dataset.kind !== "link" && row()!.getAttribute("aria-busy") === null),
  )
}

/** Opens a file of the tree in its own tab, and waits for the tab. */
async function openFile(p: Play, path: string) {
  await filesTab(p)
  await expand(p, path.slice(0, Math.max(0, path.lastIndexOf("/"))))
  await p.until(`${path} in the tree`, () => !!document.querySelector(`[role=treeitem][data-tree-path="${CSS.escape(path)}"]`))
  await p.clickOn(document.querySelector(`[role=treeitem][data-tree-path="${CSS.escape(path)}"]`)!, path)
  await p.find("tab", path.slice(path.lastIndexOf("/") + 1))
}

export const tabsEntries: Entry[] = [
  {
    id: "tabs.panel",
    category: "tabs",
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
      "tabPanel.menu.pin",
      "tabPanel.menu.close",
      "tabPanel.menu.closeOthers",
      "tabPanel.menu.closeRight",
      "tabPanel.menu.closeAll",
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
        id: "menu",
        title: { en: "A tab's menu open", zh: "打开标签页的菜单" },
        play: async (p) => {
          await openTabs(p, ["notes.md", "auth.ts", "build.log"])
          // On a tab that isn't the selected one: the menu doesn't select it.
          await p.rightClick("tab", "auth.ts")
          await p.find("menu", p.t("tabPanel.menu.label", { name: "auth.ts" }))
        },
      },
      {
        id: "sidebar",
        title: { en: "Shown: the sidebar collapses (view it 1280 px wide)", zh: "显示时侧边栏收起（以 1280 px 宽查看）" },
        play: async (p) => {
          await openTabs(p, ["notes.md"])
          await sidebarState(p, "collapsed")
        },
      },
      {
        id: "sidebarKept",
        title: { en: "Sidebar opened beside the panel: kept for the session", zh: "在面板旁打开侧边栏：这个会话保留它" },
        play: async (p) => {
          await openTabs(p, ["notes.md"])
          await sidebarState(p, "collapsed")
          await p.step("press Ctrl+B", async () => {
            window.dispatchEvent(new KeyboardEvent("keydown", { key: "b", code: "KeyB", ctrlKey: true, bubbles: true, cancelable: true }))
          })
          await sidebarState(p, "expanded")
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
  {
    id: "tabs.terminal",
    category: "tabs",
    title: { en: "Terminal tabs", zh: "终端标签页" },
    narrow: true,
    route: ROUTE,
    // A new tab with the Terminal card enabled.
    play: async (p) => {
      await newTab(p)
      await p.find("button", p.t("tabPanel.terminal"))
    },
    keys: [
      "tabPanel.terminal",
      "terminal.region",
      "tabPanel.blocked.archived",
      "tabPanel.blocked.folder",
      "tabPanel.blocked.offline",
      "terminal.blocked.limit_other",
      "terminal.starting",
      "terminal.startFailed",
      "terminal.offline",
      "terminal.reconnecting",
      "terminal.closeBusy.title",
      "terminal.closeBusyMany.title_other",
      "terminal.closeBusyMany.unknownTitle_other",
      "terminal.closeBusy.description",
      "terminal.closeBusy.confirm",
      "terminal.search.label",
      "terminal.search.placeholder",
      "terminal.search.previous",
      "terminal.search.next",
      "terminal.search.close",
    ],
    subStates: [
      {
        id: "archived",
        title: { en: "Card disabled: session archived", zh: "卡片不可用：会话已归档" },
        presets: ["archived"],
        route: "/p/palace/s/archived-1",
        play: (p) => blocked(p, "tabPanel.blocked.archived"),
      },
      {
        id: "folder",
        title: { en: "Card disabled: folder not ready", zh: "卡片不可用：工作目录未就绪" },
        presets: ["workspaces"],
        route: "/p/folders/s/folders-slow-link",
        play: (p) => blocked(p, "tabPanel.blocked.folder"),
      },
      {
        id: "offline",
        title: { en: "Card disabled: device offline", zh: "卡片不可用：设备离线" },
        route: "/p/toolbox/s/dotfiles-go",
        play: (p) => blocked(p, "tabPanel.blocked.offline"),
      },
      {
        id: "limit",
        title: { en: "Card disabled: 8 terminals", zh: "卡片不可用：已有 8 个终端" },
        presets: ["terminalsfull"],
        play: async (p) => {
          await listed(p, 8)
          await showTabs(p)
          await p.until("8 terminals", () => p.all("tab").length === 8)
          await p.click("button", p.t("tabPanel.newTab"))
          await p.findText(p.t("terminal.blocked.limit", { count: 8 }))
        },
      },
      {
        id: "starting",
        title: { en: "Starting", zh: "正在启动" },
        presets: ["terminalhang"],
        play: async (p) => {
          await p.click("button", p.t("tabPanel.terminal"), { within: await newTab(p) })
          await p.findText(p.t("terminal.starting"))
        },
      },
      {
        id: "output",
        title: { en: "One terminal with output", zh: "一个有输出的终端" },
        presets: ["terminal"],
        play: async (p) => {
          await showTerminal(p)
        },
      },
      {
        id: "several",
        title: { en: "Several terminals", zh: "多个终端" },
        presets: ["terminals"],
        play: async (p) => {
          await listed(p, 3)
          await showTabs(p)
          await p.until("3 terminals", () => p.all("tab").length === 3)
        },
      },
      {
        id: "longTitle",
        title: { en: "A long title", zh: "很长的标题" },
        presets: ["terminals"],
        play: async (p) => {
          await listed(p, 3)
          await showTabs(p)
          await p.click("tab", LONG_TERMINAL_TITLE)
          await p.find("group", p.t("terminal.region", { name: LONG_TERMINAL_TITLE }))
        },
      },
      {
        id: "unreachable",
        title: { en: "Unreachable: device offline", zh: "无法连接：设备离线" },
        presets: ["terminal"],
        route: "/p/toolbox/s/dotfiles-go",
        play: async (p) => {
          await showTerminal(p)
          await p.findText(p.t("terminal.offline"))
        },
      },
      {
        id: "reconnecting",
        title: { en: "Unreachable: reconnecting to the server", zh: "无法连接：正在重连服务器" },
        presets: ["terminal", "streamdown"],
        play: async (p) => {
          await showTerminal(p)
          await p.findText(p.t("terminal.reconnecting"), { timeout: 20_000 })
        },
      },
      {
        id: "startFailed",
        title: { en: "Start failed", zh: "启动失败" },
        presets: ["terminalfail"],
        play: async (p) => {
          await p.click("button", p.t("tabPanel.terminal"), { within: await newTab(p) })
          await p.findText(p.t("terminal.startFailed"))
        },
      },
      {
        id: "busy",
        title: { en: "Close while a program runs", zh: "程序运行时关闭" },
        presets: ["terminalbusy"],
        play: async (p) => {
          await showTerminal(p)
          await p.click("button", p.t("tabPanel.close", { name: "zsh" }))
          await p.find("dialog", p.t("terminal.closeBusy.title", { name: "zsh" }))
        },
      },
      {
        id: "busySeveral",
        title: { en: "Close several while a program runs", zh: "程序运行时关闭多个" },
        presets: ["terminalbusy"],
        play: async (p) => {
          await showTerminal(p)
          await p.click("button", p.t("tabPanel.newTab"))
          await p.rightClick("tab", "zsh")
          await p.click("menuitem", p.t("tabPanel.menu.closeAll"))
          await p.find("dialog", p.t("terminal.closeBusyMany.title", { count: 1 }))
        },
      },
      {
        id: "unknownSeveral",
        title: { en: "Close several on an offline device", zh: "设备离线时关闭多个" },
        presets: ["terminal"],
        route: "/p/toolbox/s/dotfiles-go",
        play: async (p) => {
          await showTerminal(p)
          await p.click("button", p.t("tabPanel.newTab"))
          await p.rightClick("tab", "zsh")
          await p.click("menuitem", p.t("tabPanel.menu.closeAll"))
          await p.find("dialog", p.t("terminal.closeBusyMany.unknownTitle", { count: 1 }))
        },
      },
      {
        id: "search",
        title: { en: "Search open", zh: "打开查找" },
        presets: ["terminal"],
        play: async (p) => {
          await showTerminal(p)
          await openSearch(p)
        },
      },
      {
        id: "phone",
        title: { en: "Phone (open it 390px wide)", zh: "手机（以 390px 宽打开）" },
        presets: ["terminal"],
        play: async (p) => {
          await showTerminal(p)
        },
      },
    ],
  },
  {
    id: "tabs.files",
    category: "tabs",
    title: { en: "Files tab", zh: "文件标签页" },
    narrow: true,
    route: ROUTE,
    // The tree, collapsed.
    play: filesTab,
    keys: [
      "tabPanel.files",
      "tabPanel.blocked.archived",
      "tabPanel.blocked.folder",
      "tabPanel.blocked.offline",
      "files.tree",
      "files.search",
      "files.collapseAll",
      "tabPanel.menu.refresh",
      "library.panel.wrap",
      "session.tool.openFile",
      "files.empty",
      "files.truncated_other",
      "files.symlink",
      "files.other",
      "files.otherLink",
      "files.linkTitle",
      "files.reasons.permissionDenied",
      "files.reasons.pathNotFound",
      "files.reasons.timeout",
      "files.state.offline",
      "files.file.notFound",
      "library.panel.truncated",
    ],
    subStates: [
      {
        id: "deep",
        title: { en: "Expanded deep", zh: "深层展开" },
        play: async (p) => {
          await filesTab(p)
          await expand(p, DEEP_PATH.slice(0, DEEP_PATH.lastIndexOf("/")))
          await p.find("treeitem", DEEP_PATH.slice(DEEP_PATH.lastIndexOf("/") + 1))
        },
      },
      {
        id: "failed",
        title: { en: "A folder that fails", zh: "读取失败的文件夹" },
        play: async (p) => {
          await filesTab(p)
          await expand(p, "private")
          await p.findText(p.t("files.reasons.permissionDenied"))
        },
      },
      {
        id: "truncated",
        title: { en: "A folder cut short", zh: "被截断的文件夹" },
        play: async (p) => {
          await filesTab(p)
          await expand(p, LONG_DIRECTORY)
          const cut = await p.findText(p.t("files.truncated", { count: MAX_LISTED }))
          await p.step("scroll to the cut", async () => cut.scrollIntoView({ block: "center" }))
        },
      },
      {
        id: "empty",
        title: { en: "An empty folder", zh: "空文件夹" },
        play: async (p) => {
          await filesTab(p)
          await expand(p, "empty")
          await p.findText(p.t("files.empty"))
        },
      },
      {
        id: "linkOut",
        title: { en: "Links out of the folder, not opened yet", zh: "指向工作目录之外的链接（尚未打开）" },
        play: async (p) => {
          await filesTab(p)
          const row = () => document.querySelector<HTMLElement>(`[role=treeitem][data-tree-path="${LINKS_OUT.directory}"]`)
          await p.until("the links out", () => row()?.dataset.kind === "link")
          await p.step("scroll to the links", async () => scrollTreeTo(row()!))
        },
      },
      {
        id: "linkDirectory",
        title: { en: "A link opened as a folder, with a link in it", zh: "作为文件夹打开的链接（内含链接）" },
        play: async (p) => {
          await filesTab(p)
          await pressLink(p, LINKS_OUT.directory)
          await pressLink(p, `${LINKS_OUT.directory}/${SHARED_LINK.name}`)
        },
      },
      {
        id: "linkFile",
        title: { en: "A link opened as a file", zh: "作为文件打开的链接" },
        play: async (p) => {
          await filesTab(p)
          await pressLink(p, LINKS_OUT.file)
          await p.find("tab", LINKS_OUT.file)
          await p.until("the file's text", () => !!document.querySelector("[data-code-preview]"))
        },
      },
      {
        id: "linkFailed",
        title: { en: "Links that fail", zh: "打开失败的链接" },
        play: async (p) => {
          await filesTab(p)
          // Not there, not allowed, and a mount that doesn't answer in time.
          await pressLink(p, LINKS_OUT.dangling)
          await pressLink(p, LINKS_OUT.unreadable)
          await pressLink(p, LINKS_OUT.hangs)
          await p.findText(p.t("files.reasons.timeout"))
        },
      },
      {
        id: "markdown",
        title: { en: "File: Markdown", zh: "文件：Markdown" },
        play: async (p) => {
          await openFile(p, "README.md")
          await p.find("group", p.t("library.panel.view"))
        },
      },
      {
        id: "code",
        title: { en: "File: code", zh: "文件：代码" },
        play: (p) => openFile(p, "src/server/handler.go"),
      },
      {
        id: "wrapped",
        title: { en: "File: long lines wrapped", zh: "文件：长行自动换行" },
        play: async (p) => {
          await openFile(p, "logs/thumbnails.log")
          await p.click("button", p.t("library.panel.wrap"))
          await p.until("the lines to wrap", () => document.querySelector("[data-code-preview]")?.getAttribute("data-wrap") === "true")
        },
      },
      {
        id: "cut",
        title: { en: "File: text cut at 1 MB", zh: "文件：截断到 1 MB 的文本" },
        play: async (p) => {
          await openFile(p, "logs/thumbnails.log")
          await p.click("button", p.t("library.panel.truncated"))
          await p.until("the truncation tip", () => !!document.querySelector("[data-truncated]"))
        },
      },
      {
        id: "image",
        title: { en: "File: image", zh: "文件：图片" },
        play: (p) => openFile(p, "assets/logo.png"),
      },
      {
        id: "binary",
        title: { en: "File: no preview", zh: "文件：无法预览" },
        play: async (p) => {
          await openFile(p, "assets/Inter.woff2")
          await p.findText(p.t("library.panel.noPreview"))
        },
      },
      {
        id: "gone",
        title: { en: "File: gone", zh: "文件：已不存在" },
        play: async (p) => {
          await openFile(p, "tmp/scratch.txt")
          await p.findText(p.t("files.file.notFound"))
        },
      },
      {
        id: "archived",
        title: { en: "Card disabled: session archived", zh: "卡片不可用：会话已归档" },
        presets: ["archived"],
        route: "/p/palace/s/archived-1",
        play: (p) => blocked(p, "tabPanel.blocked.archived"),
      },
      {
        id: "folder",
        title: { en: "Card disabled: folder not ready", zh: "卡片不可用：工作目录未就绪" },
        presets: ["workspaces"],
        route: "/p/folders/s/folders-slow-link",
        play: (p) => blocked(p, "tabPanel.blocked.folder"),
      },
      {
        id: "offline",
        title: { en: "Card disabled: device offline", zh: "卡片不可用：设备离线" },
        route: "/p/toolbox/s/dotfiles-go",
        play: (p) => blocked(p, "tabPanel.blocked.offline"),
      },
      {
        id: "offlineOpen",
        title: { en: "Device offline while open", zh: "打开时设备离线" },
        play: async (p) => {
          await filesTab(p)
          await expand(p, "src")
          await p.step("take the device's files offline", async () => setMockFilesOffline(true))
          await refreshFromMenu(p, p.t("tabPanel.files"))
          await p.findText(p.t("files.state.offline"))
        },
      },
      {
        id: "menu",
        title: { en: "The tab's menu, Refresh on top", zh: "标签页的菜单，最上面是刷新" },
        play: async (p) => {
          await filesTab(p)
          await expand(p, "src")
          await p.rightClick("tab", p.t("tabPanel.files"))
          await p.find("menuitem", p.t("tabPanel.menu.refresh"))
        },
      },
      {
        id: "fromCard",
        title: { en: "File: opened from a tool card", zh: "文件：从工具卡片打开" },
        play: (p) => openFromCard(p, "README.md", "README.md"),
      },
      {
        id: "outside",
        title: { en: "File: outside the working directory", zh: "文件：工作目录之外" },
        play: async (p) => {
          await openFromCard(p, ETC_FILE, "hosts")
          await p.findText("/etc")
        },
      },
      {
        id: "longNames",
        title: { en: "Long names", zh: "很长的名称" },
        play: async (p) => {
          await openFile(p, `docs/${LONG_FILE_NAME}`)
        },
      },
      {
        id: "phone",
        title: { en: "Phone (open it 390px wide)", zh: "手机（以 390px 宽打开）" },
        play: async (p) => {
          await filesTab(p)
          await expand(p, "src")
          await expand(p, "src/lib")
        },
      },
    ],
  },
]
