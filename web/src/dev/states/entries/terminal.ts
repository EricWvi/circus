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

/** Waits for the line under the cards to say `key`. */
async function blocked(p: Play, key: string, options?: Record<string, unknown>) {
  await newTab(p)
  await p.findText(p.t(key, options))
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

export const terminalEntries: Entry[] = [
  {
    id: "terminal.tabs",
    category: "terminal",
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
      "terminal.blocked.archived",
      "terminal.blocked.folder",
      "terminal.blocked.offline",
      "terminal.blocked.limit_other",
      "terminal.starting",
      "terminal.startFailed",
      "terminal.offline",
      "terminal.reconnecting",
      "terminal.closeBusy.title",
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
        play: (p) => blocked(p, "terminal.blocked.archived"),
      },
      {
        id: "folder",
        title: { en: "Card disabled: folder not ready", zh: "卡片不可用：工作目录未就绪" },
        presets: ["workspaces"],
        route: "/p/folders/s/folders-slow-link",
        play: (p) => blocked(p, "terminal.blocked.folder"),
      },
      {
        id: "offline",
        title: { en: "Card disabled: device offline", zh: "卡片不可用：设备离线" },
        route: "/p/toolbox/s/dotfiles-go",
        play: (p) => blocked(p, "terminal.blocked.offline"),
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
]
