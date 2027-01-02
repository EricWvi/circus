// The tab panel beside a session's conversation: the panel itself, its
// terminals and its files.

import { MAX_LISTED, setMockFilesOffline, setMockFilesRefusing } from "@/api/mock/session-files"
import { DEEP_PATH, ETC_FILE, LINKS_OUT, LONG_DIRECTORY, LONG_FILE_NAME, SEARCH_DEMO, SHARED_LINK } from "@/api/mock/session-files-demo"
import { LONG_TERMINAL_TITLE } from "@/api/mock/terminals-demo"
import { DRAFTS_INSPECT_GLOBAL } from "@/api/mock/backend"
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

/** Opens the Files tab and turns its search on. */
async function searchOn(p: Play) {
  await filesTab(p)
  await p.click("button", p.t("files.search"))
  return p.find("combobox", p.t("files.find.placeholderFiles"))
}

/** Searches the files by name for `query`. */
async function searchFiles(p: Play, query: string) {
  const field = await searchOn(p)
  await p.fill(field, query)
}

/** Searches the files' contents for `pattern`, with the options named on. */
async function searchContent(p: Play, pattern: string, options: ("files.find.matchCase" | "files.find.wholeWord" | "files.find.regex")[] = []) {
  await searchOn(p)
  await p.click("button", p.t("files.find.content"))
  for (const option of options) await p.click("button", p.t(option))
  const field = await p.find("combobox", p.t("files.find.placeholderContent"))
  await p.fill(field, pattern)
}

/** Waits until the search shows what it found and no newer one runs: the × in the spinner's place. */
async function searched(p: Play, check: () => boolean) {
  await p.until("the search's results", () => !document.querySelector("[data-files-search-spinner]") && !!document.querySelector("[data-files-search-clear]") && check())
}

/** Opens a contents search's line of `path` from the results. */
async function openLine(p: Play, path: string) {
  await searched(p, () => !!document.querySelector(`[data-search-file="${CSS.escape(path)}"]`))
  const file = document.querySelector(`[data-search-file="${CSS.escape(path)}"]`)!
  let line = file.nextElementSibling
  while (line && !line.hasAttribute("data-search-line")) line = line.nextElementSibling
  await p.clickOn(line!, `a line of ${path}`)
  await p.find("tab", path.slice(path.lastIndexOf("/") + 1))
}

/**
 * Holds the platform's key for links (⌘ on macOS, Ctrl elsewhere) over the
 * text `needle` in `scope` (its middle) and clicks there: a path in the
 * conversation opens.
 */
async function clickPath(p: Play, needle: string, scope: string) {
  const at = () => {
    for (const element of document.querySelectorAll(scope)) {
      const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT)
      for (let node = walker.nextNode() as Text | null; node; node = walker.nextNode() as Text | null) {
        const i = node.data.indexOf(needle)
        if (i < 0) continue
        const range = document.createRange()
        range.setStart(node, i + Math.floor(needle.length / 2))
        range.setEnd(node, i + Math.floor(needle.length / 2) + 1)
        return { range, element: node.parentElement! }
      }
    }
    return null
  }
  await p.until(`the text ${needle}`, () => at() !== null)
  await p.step(`hold the key over ${needle}`, async () => {
    at()!.element.scrollIntoView({ block: "center" })
    await new Promise((resolve) => setTimeout(resolve, 300))
    const { range, element } = at()!
    const box = range.getBoundingClientRect()
    const mac = isMacPlatform()
    const init = { bubbles: true, cancelable: true, clientX: box.left + box.width / 2, clientY: box.top + box.height / 2, ctrlKey: !mac, metaKey: mac }
    element.dispatchEvent(new PointerEvent("pointermove", init))
  })
  await p.until("the path's hint", () => document.querySelector("[data-text-path-hint]") !== null)
  await p.step(`click ${needle}`, async () => {
    const { range, element } = at()!
    const box = range.getBoundingClientRect()
    const mac = isMacPlatform()
    const init = { bubbles: true, cancelable: true, button: 0, clientX: box.left + box.width / 2, clientY: box.top + box.height / 2, ctrlKey: !mac, metaKey: mac }
    element.dispatchEvent(new MouseEvent("mousedown", init))
    element.dispatchEvent(new MouseEvent("mouseup", init))
    element.dispatchEvent(new MouseEvent("click", init))
  })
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

/** Enters the full view from the panel's row. */
async function enterFullView(p: Play) {
  await p.click("button", p.t("tabPanel.fullView"))
  await p.find("button", p.t("tabPanel.exitFullView"))
}

/** The full view's floating composer in the form `form` (the line, the card, or put away). */
async function floatingForm(p: Play, form: "line" | "card" | "away") {
  await p.until(`the floating composer as ${form}`, () => document.querySelector("[data-floating-composer]")?.getAttribute("data-floating-composer") === form)
}

/** The floating composer's card (a region named for the agent). */
const floatingCard = (p: Play) => p.find("region", p.t("tabPanel.floating.label", { agent: "Claude" }))

/** Opens notes.md and enters the full view: the file with the floating composer's one line over it. */
async function fullViewOnFile(p: Play) {
  await openTabs(p, ["notes.md"])
  await enterFullView(p)
  await floatingForm(p, "line")
}

/** Clicks into the floating composer's editor: the card. */
async function openCard(p: Play) {
  const card = await floatingCard(p)
  await p.clickOn(card.querySelector("textarea")!, "the floating composer's editor")
  await floatingForm(p, "card")
}

/** Points at the floating composer and presses its "–": put away into the corner. */
async function putAway(p: Play) {
  await p.hover("region", p.t("tabPanel.floating.label", { agent: "Claude" }))
  await p.click("button", p.t("tabPanel.floating.putAway"))
  await floatingForm(p, "away")
}


/** The new session page of circus. */
const NEW_SESSION = "/p/circus/new"

/** A window under the panel's breakpoint: the new session page's tabs are a sheet, with no cards on the page. */
const phone = () => window.innerWidth < 768

/** On a phone: the sheet of tabs, shown. */
async function sheetShown(p: Play) {
  if (!p.has("dialog", p.t("tabPanel.label"))) await showTabs(p)
  return p.find("dialog", p.t("tabPanel.label"))
}

/** On a phone: the sheet of tabs, hidden (back to the page, where messages are sent). */
async function sheetHidden(p: Play) {
  if (!p.has("dialog", p.t("tabPanel.label"))) return
  await p.click("button", p.t("tabPanel.hide"))
  await p.until("the sheet to close", () => !p.has("dialog", p.t("tabPanel.label")))
}

/**
 * The cards that open the new session page's tabs: above its composer (the
 * pinned tab's content), or on a phone a new tab's in the sheet; once they
 * can be used (the models read) unless `enabled` is false.
 */
async function pageCards(p: Play, { enabled = true } = {}) {
  let cards: HTMLElement
  if (phone()) {
    const sheet = await sheetShown(p)
    if (!sheet.querySelector("[data-new-tab]")) await p.click("button", p.t("tabPanel.newTab"), { within: sheet })
    cards = await p.find("region", p.t("tabPanel.open"), { within: sheet })
  } else cards = await p.find("region", p.t("tabPanel.open"))
  if (enabled) await p.until("the cards enabled", () => !cards.querySelector("[data-attachments-card]")?.hasAttribute("disabled"))
  return cards
}

/** Back to the new session page itself: its pinned tab, "New session" (a phone: the sheet hidden). */
async function pinnedTab(p: Play) {
  if (phone()) {
    await sheetHidden(p)
    await p.find("region", p.t("projects.newSession"))
    return
  }
  await p.click("tab", p.t("projects.newSession"))
  await pageCards(p)
}

/** A tab of the draft the page found, in the row (a phone: in the sheet, which hides again). */
async function draftTab(p: Play, name: string) {
  if (!phone()) return void (await p.find("tab", name))
  await sheetShown(p)
  await p.find("tab", name)
  await sheetHidden(p)
}

/** Chooses the Terminal card above the new session page's composer: the draft is made, and its terminal opens in a tab. */
async function pageTerminal(p: Play) {
  await p.click("button", p.t("tabPanel.terminal"), { within: await pageCards(p) })
  await p.find("group", p.t("terminal.region", { name: "zsh" }))
}

/** Chooses the Files card above the new session page's composer, and opens a file of the tree. */
async function pageFile(p: Play, path = "README.md") {
  await p.click("button", p.t("tabPanel.files"), { within: await pageCards(p) })
  await p.find("treeitem", "src")
  await p.until(`${path} in the tree`, () => !!document.querySelector(`[role=treeitem][data-tree-path="${CSS.escape(path)}"]`))
  await p.clickOn(document.querySelector(`[role=treeitem][data-tree-path="${CSS.escape(path)}"]`)!, path)
  await p.find("tab", path.slice(path.lastIndexOf("/") + 1))
}

/** The new session page with its draft's terminal and a file open, the file selected. */
async function pageTabs(p: Play) {
  await pageTerminal(p)
  await pinnedTab(p)
  await pageFile(p)
}

/** The floating composer's editor (the new session page's, or a session's). */
const floatingEditor = async (p: Play, agent = "Claude") =>
  (await p.find("region", p.t("tabPanel.floating.label", { agent }))).querySelector("textarea")!

/** Switches the new session page's location to the one starting with `device` (as `devbox:`), and waits for the question. */
async function switchTo(p: Play, device: string) {
  // By keyboard: a synthetic press on an option lands where the trigger was pressed, which Radix ignores.
  const trigger = await p.find("combobox", p.t("projects.location"))
  trigger.focus()
  await p.press("Enter", trigger)
  const item = await p.find("option", p.part(device))
  item.focus()
  await p.press("Enter", item)
  await p.find("dialog", p.t("projects.switchLocation.title"))
}


/** The mock's drafts of circus now, and how many were made on this page load. */
function mockDrafts() {
  const inspect = (window as unknown as Record<string, { drafts: (projectId: string) => string[]; made: () => number } | undefined>)[DRAFTS_INSPECT_GLOBAL]
  return { drafts: inspect?.drafts("circus") ?? [], made: inspect?.made() ?? 0 }
}

/** Checks through the mock that the new session page made no draft. */
async function noDraft(p: Play) {
  await p.step("the mock made no draft", async () => {
    const { drafts, made } = mockDrafts()
    if (drafts.length > 0 || made > 0) throw new Error(`a draft was made: ${drafts.join(", ")} (${made} made)`)
  })
}

/** The name of a project page's card (the issues' may have its count after it). */
const projectCardName = (p: Play, kind: "ledger" | "issues" | "memory") => new RegExp(`^${p.t(`${kind}.title`)}`)

/** A project page's tab's content, once it shows. */
async function projectContent(p: Play, kind: ProjectKind) {
  const selector = `[data-project-tab=${kind}]`
  await p.until(`the ${kind} tab's content`, () => document.querySelector(selector) !== null)
  return document.querySelector<HTMLElement>(selector)!
}

/** Where each project page's tab waits, in its content: its list, and a detail of it (the demo's, `?mock=team` for issues). */
const PROJECT_PLACES = {
  ledger: {
    list: (p: Play, within: HTMLElement) => p.find("tree", p.t("ledger.tree"), { within }),
    detail: async (p: Play, within: HTMLElement) => {
      await p.click("treeitem", p.part("SQLite as the only database"), { within })
      await p.find("heading", p.part("SQLite as the only database"), { within })
    },
  },
  issues: {
    list: (p: Play, within: HTMLElement) => p.find("list", p.t("issues.title"), { within }),
    detail: async (p: Play, within: HTMLElement) => {
      await p.click("link", p.part("Review the worker protocol before v0.3"), { within })
      await p.find("heading", p.part("Review the worker protocol before v0.3"), { within })
    },
  },
  memory: {
    list: (p: Play, within: HTMLElement) => p.find("list", p.t("memory.files"), { within }),
    detail: async (p: Play, within: HTMLElement) => {
      await p.click("link", "MEMORY.md", { within })
      await p.find("heading", p.part("MEMORY.md"), { within })
    },
  },
} as const

type ProjectKind = "ledger" | "issues" | "memory"

/** A session's new tab, turned into a project page's tab: at its list, or `detail`. */
async function sessionProjectTab(p: Play, kind: ProjectKind, detail = false) {
  await p.click("button", projectCardName(p, kind), { within: await newTab(p) })
  await p.find("tab", p.t(`${kind}.title`))
  const content = await projectContent(p, kind)
  await PROJECT_PLACES[kind].list(p, content)
  if (detail) await PROJECT_PLACES[kind].detail(p, content)
}

/** The new session page's card of a project page: its tab, at its list, or `detail`. */
async function pageProjectTab(p: Play, kind: ProjectKind, detail = false) {
  await p.click("button", projectCardName(p, kind), { within: await pageCards(p) })
  await p.find("tab", p.t(`${kind}.title`))
  const content = await projectContent(p, kind)
  await PROJECT_PLACES[kind].list(p, content)
  if (detail) await PROJECT_PLACES[kind].detail(p, content)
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
      "tabPanel.fullView",
      "tabPanel.exitFullView",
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
        id: "fullView",
        title: { en: "Full view (see the entry Full view)", zh: "全屏视图（见「全屏视图」条目）" },
        play: async (p) => {
          await openTabs(p, ["notes.md", "auth.ts"])
          await enterFullView(p)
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
    id: "tabs.newSession",
    category: "tabs",
    title: { en: "New session page's tabs", zh: "新会话页的标签页" },
    narrow: true,
    route: NEW_SESSION,
    // No tab yet: no row, the cards above the composer; on a phone, "Show tabs" at the page's top right.
    play: async (p) => {
      if (phone()) await p.find("button", p.t("tabPanel.show"))
      else await pageCards(p)
      await p.find("region", p.t("projects.newSession"))
    },
    keys: [
      "projects.newSession",
      "projects.tabFailed",
      "projects.switchLocation.title",
      "projects.switchLocation.description",
      "projects.switchLocation.busy",
      "projects.switchLocation.unknown",
      "projects.switchLocation.confirm",
      "projects.switchLocation.failed",
      "tabPanel.blocked.noLocation",
      "tabPanel.blocked.noModel",
      "tabPanel.blocked.locationOffline",
      "tabPanel.blocked.locationFolder",
      "tabPanel.blocked.newLimit_other",
      "tabPanel.open",
    ],
    subStates: [
      {
        id: "tabs",
        title: { en: "A file and a terminal open", zh: "打开了一个文件和一个终端" },
        play: pageTabs,
      },
      {
        id: "floating",
        title: { en: "The floating composer: one line", zh: "浮动输入框：一行" },
        play: async (p) => {
          await pageTerminal(p)
          // A phone has no floating composer: the terminal in the sheet.
          if (phone()) return
          await floatingForm(p, "line")
          // Focus in its editor keeps it one line: no conversation to open into before the first message.
          await p.clickOn(await floatingEditor(p), "the floating composer's editor")
          await p.wait(300)
          await floatingForm(p, "line")
        },
      },
      {
        id: "floatingRow",
        title: { en: "The floating composer pointed at: its row", zh: "指向浮动输入框：显示其标题行" },
        play: async (p) => {
          await pageTerminal(p)
          if (phone()) return
          await floatingForm(p, "line")
          await p.hover("region", p.t("tabPanel.floating.label", { agent: "Claude" }))
          await p.find("button", p.t("tabPanel.floating.putAway"))
        },
      },
      {
        id: "floatingAway",
        title: { en: "The floating composer put away", zh: "浮动输入框已收起" },
        play: async (p) => {
          await pageTerminal(p)
          if (phone()) return
          await putAway(p)
        },
      },
      {
        id: "switch",
        title: { en: "Switching the location closes tabs: asked", zh: "切换位置会关闭标签页：询问" },
        play: async (p) => {
          await pageTabs(p)
          await pinnedTab(p)
          await switchTo(p, "devbox:")
        },
      },
      {
        id: "switchBusy",
        title: { en: "Switching asks, naming the terminal that runs a program", zh: "切换时询问，并指出有程序在运行的终端" },
        // The draft found at devbox, its terminal running sleep.
        presets: ["draftbusy"],
        play: async (p) => {
          await draftTab(p, "zsh")
          await switchTo(p, "eric-mbp:")
          await p.findText(p.t("projects.switchLocation.busy"))
        },
      },
      {
        id: "switchUnknown",
        title: { en: "Switching asks, a terminal on an offline device unchecked", zh: "切换时询问，离线设备上的终端无法确认" },
        // toolbox's draft found at eric-win, offline.
        presets: ["draftoffline"],
        route: "/p/toolbox/new",
        play: async (p) => {
          await draftTab(p, "zsh")
          await switchTo(p, "devbox:")
          await p.findText(p.t("projects.switchLocation.unknown"))
        },
      },
      {
        id: "sentFromPage",
        title: { en: "Just after the first message, sent from the pinned tab", zh: "刚发出首条消息（从固定标签页）" },
        play: async (p) => {
          await pageTerminal(p)
          await pinnedTab(p)
          await p.submit("Look at the repository's layout")
          await p.until("the session's page", () => location.pathname.includes("/s/"))
          // Its full view; on a phone its page, the sheet left as it was (hidden).
          await p.find("button", p.t(phone() ? "tabPanel.show" : "tabPanel.exitFullView"))
        },
      },
      {
        id: "sentFromFloating",
        title: { en: "Just after the first message, sent from the floating composer", zh: "刚发出首条消息（从浮动输入框）" },
        play: async (p) => {
          await pageTerminal(p)
          if (phone()) {
            // No floating composer on a phone: sent from the page.
            await pinnedTab(p)
            await p.submit("Look at the repository's layout")
            await p.until("the session's page", () => location.pathname.includes("/s/"))
            return
          }
          const editor = await floatingEditor(p)
          await p.clickOn(editor, "the floating composer's editor")
          await p.fill(editor, "Look at the repository's layout")
          await p.press("Enter", editor)
          await p.until("the session's page", () => location.pathname.includes("/s/"))
          await floatingForm(p, "card")
        },
      },
      {
        id: "foundDraft",
        title: { en: "A draft found on opening: its tabs, its location", zh: "打开时找到草稿：恢复其标签页和位置" },
        presets: ["draft"],
        play: async (p) => {
          await draftTab(p, "zsh")
          await p.until("the draft's location chosen", () => document.querySelector("[role=combobox]")?.textContent?.includes("devbox:") === true)
        },
      },
      {
        id: "disabled",
        title: { en: "Cards disabled: the location's device offline", zh: "卡片不可用：位置所在设备离线" },
        route: "/p/toolbox/new",
        play: async (p) => {
          await pageCards(p)
          await p.findText(p.t("tabPanel.blocked.locationOffline"))
        },
      },
      {
        id: "folder",
        title: { en: "Cards disabled: the chosen location's folder being prepared", zh: "卡片不可用：所选位置的工作目录正在准备" },
        presets: ["workspaces"],
        route: "/p/folders/new",
        play: async (p) => {
          // slow-link's folder clones for over an hour: a draft made there waits for it.
          const trigger = await p.find("combobox", p.t("projects.location"))
          trigger.focus()
          await p.press("Enter", trigger)
          const item = await p.find("option", p.part("slow-link:"))
          item.focus()
          await p.press("Enter", item)
          await p.click("button", p.t("attachments.title"), { within: await pageCards(p) })
          await p.find("tab", p.t("attachments.title"))
          if (phone()) await pageCards(p, { enabled: false })
          else await pinnedTab(p)
          await p.findText(p.t("tabPanel.blocked.locationFolder"))
        },
      },
      {
        id: "limit",
        title: { en: "Terminal card disabled: 8 terminals", zh: "终端卡片不可用：已有 8 个终端" },
        presets: ["draftfull"],
        play: async (p) => {
          await listed(p, 8)
          if (phone()) await pageCards(p, { enabled: false })
          else await pinnedTab(p)
          await p.findText(p.t("tabPanel.blocked.newLimit", { count: 8 }))
        },
      },
      {
        id: "noModel",
        title: { en: "Cards disabled: no model offered", zh: "卡片不可用：没有可用的模型" },
        presets: ["nooffers"],
        play: async (p) => {
          await pageCards(p, { enabled: false })
          await p.findText(p.t("tabPanel.blocked.noModel"))
        },
      },
      {
        id: "noLocation",
        title: { en: "Cards disabled: no location", zh: "卡片不可用：没有位置" },
        presets: ["longtext"],
        route: "/p/empty-project/new",
        play: async (p) => {
          await pageCards(p, { enabled: false })
          await p.findText(p.t("tabPanel.blocked.noLocation"))
        },
      },
      {
        id: "phone",
        title: { en: "On a phone: the tabs in a sheet (view it 390 px wide)", zh: "手机上：标签页在面板里（以 390 px 宽查看）" },
        play: async (p) => {
          await p.find("region", p.t("projects.newSession"))
          if (window.innerWidth < 768) {
            await showTabs(p)
            await p.find("region", p.t("tabPanel.open"))
          }
        },
      },
    ],
  },
  {
    id: "tabs.projectPages",
    category: "tabs",
    title: { en: "The project's pages as tabs", zh: "项目页面作为标签页" },
    narrow: true,
    route: ROUTE,
    // A session's new tab: six cards, the project's Ledger, issues and memory after the session's.
    play: async (p) => {
      const cards = await newTab(p)
      await p.find("button", projectCardName(p, "memory"), { within: cards })
    },
    keys: ["ledger.title", "issues.title", "memory.title", "tabPanel.openIssues", "tabPanel.open"],
    subStates: [
      {
        id: "issueCount",
        title: { en: "The issues' card with its count", zh: "Issue 卡片带数量" },
        presets: ["team"],
        play: async (p) => {
          const cards = await newTab(p)
          await p.until("the open issues counted", () => cards.querySelector("[data-project-card=issues] [data-header-entry-count]") !== null)
        },
      },
      {
        id: "off",
        title: { en: "Ledger and issues off: four cards", zh: "关闭 Ledger 与 Issue：四张卡片" },
        presets: ["ledgeroff"],
        route: "/p/toolbox/new",
        play: async (p) => {
          const cards = await pageCards(p)
          await p.find("button", projectCardName(p, "memory"), { within: cards })
          await p.until("no Ledger or issues card", () => !cards.querySelector("[data-project-card=ledger], [data-project-card=issues]"))
        },
      },
      { id: "ledger", title: { en: "Ledger: the tree", zh: "Ledger：目录树" }, play: (p) => sessionProjectTab(p, "ledger") },
      { id: "ledgerDecision", title: { en: "Ledger: a decision", zh: "Ledger：一个决策" }, play: (p) => sessionProjectTab(p, "ledger", true) },
      { id: "issues", title: { en: "Issues: the list", zh: "Issue：列表" }, presets: ["team"], play: (p) => sessionProjectTab(p, "issues") },
      { id: "issue", title: { en: "Issues: an issue", zh: "Issue：一个 Issue" }, presets: ["team"], play: (p) => sessionProjectTab(p, "issues", true) },
      { id: "memory", title: { en: "Memory: its files", zh: "记忆：文件列表" }, play: (p) => sessionProjectTab(p, "memory") },
      { id: "memoryFile", title: { en: "Memory: a file", zh: "记忆：一个文件" }, play: (p) => sessionProjectTab(p, "memory", true) },
      {
        id: "newLedger",
        title: { en: "New session page, no draft: the Ledger's tree", zh: "新会话页，没有草稿：Ledger 目录树" },
        route: NEW_SESSION,
        play: async (p) => {
          await pageProjectTab(p, "ledger")
          await noDraft(p)
        },
      },
      {
        id: "newLedgerDecision",
        title: { en: "New session page, no draft: a decision", zh: "新会话页，没有草稿：一个决策" },
        route: NEW_SESSION,
        play: async (p) => {
          await pageProjectTab(p, "ledger", true)
          await noDraft(p)
        },
      },
      {
        id: "newIssues",
        title: { en: "New session page, no draft: the issues", zh: "新会话页，没有草稿：Issue 列表" },
        presets: ["team"],
        route: NEW_SESSION,
        play: async (p) => {
          await pageProjectTab(p, "issues")
          await noDraft(p)
        },
      },
      {
        id: "newIssue",
        title: { en: "New session page, no draft: an issue", zh: "新会话页，没有草稿：一个 Issue" },
        presets: ["team"],
        route: NEW_SESSION,
        play: async (p) => {
          await pageProjectTab(p, "issues", true)
          await noDraft(p)
        },
      },
      {
        id: "newMemory",
        title: { en: "New session page, no draft: memory's files", zh: "新会话页，没有草稿：记忆文件列表" },
        route: NEW_SESSION,
        play: async (p) => {
          await pageProjectTab(p, "memory")
          await noDraft(p)
        },
      },
      {
        id: "newMemoryFile",
        title: { en: "New session page, no draft: a memory file", zh: "新会话页，没有草稿：一个记忆文件" },
        route: NEW_SESSION,
        play: async (p) => {
          await pageProjectTab(p, "memory", true)
          await noDraft(p)
        },
      },
      {
        id: "newOnly",
        title: { en: "New session page with only these tabs: no draft", zh: "新会话页只有这些标签页：没有草稿" },
        route: NEW_SESSION,
        play: async (p) => {
          await pageProjectTab(p, "ledger")
          await pinnedTab(p)
          await pageProjectTab(p, "memory")
          await noDraft(p)
        },
      },
      {
        id: "newWithDraft",
        title: { en: "New session page with a draft and these tabs", zh: "新会话页有草稿和这些标签页" },
        route: NEW_SESSION,
        play: async (p) => {
          await pageProjectTab(p, "ledger")
          await pinnedTab(p)
          await p.click("button", p.t("attachments.title"), { within: await pageCards(p) })
          await p.find("tab", p.t("attachments.title"))
          await p.until("the draft made", () => mockDrafts().drafts.length === 1)
          await p.find("tab", p.t("ledger.title"))
        },
      },
      {
        id: "newSentWithout",
        title: { en: "After the first message without a draft: the session without them", zh: "没有草稿时发出首条消息：会话不带这些标签页" },
        route: NEW_SESSION,
        play: async (p) => {
          await pageProjectTab(p, "ledger")
          await pinnedTab(p)
          await p.submit("Look at the repository's layout")
          await p.until("the session's page", () => location.pathname.includes("/s/"))
          await p.until("no tab taken along", () => !document.querySelector("[data-tab=ledger], [data-tab-content=ledger]"))
          await noDraft(p)
        },
      },
      {
        id: "newSentWith",
        title: { en: "After the first message with a draft: the session with them", zh: "有草稿时发出首条消息：会话带着这些标签页" },
        route: NEW_SESSION,
        play: async (p) => {
          await pageProjectTab(p, "memory")
          await pinnedTab(p)
          await p.click("button", p.t("attachments.title"), { within: await pageCards(p) })
          await p.find("tab", p.t("attachments.title"))
          await pinnedTab(p)
          await p.submit("Look at the repository's layout")
          await p.until("the session's page", () => location.pathname.includes("/s/"))
          // On a phone the sheet stays as it was left: hidden.
          if (phone()) await sheetShown(p)
          await p.find("tab", p.t("memory.title"))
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
      "find.placeholder",
      "find.previous",
      "find.next",
      "find.close",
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
        id: "pathClick",
        title: { en: "A file's path in the output, opened by ⌘/Ctrl+click", zh: "输出里的文件路径，用 ⌘/Ctrl+点击打开" },
        presets: ["terminal"],
        play: async (p) => {
          await showTerminal(p)
          await p.until("the terminal's output", () => !!document.querySelector("[data-terminal-host] .xterm-screen"))
          await p.wait(1000)
          // Ctrl (⌘) held, the pointer goes along the first rows until it is over a path (`ls` printed some).
          const found = await p.step("find a path with the key held", async () => {
            const screen = document.querySelector<HTMLElement>("[data-terminal-host] .xterm-screen")!
            const box = screen.getBoundingClientRect()
            const mac = isMacPlatform()
            const hint = () => document.querySelector<HTMLElement>("[data-terminal-hint]")
            for (let y = box.top + 6; y < box.top + 160; y += 6) {
              for (let x = box.left + 2; x < box.right - 2; x += 4) {
                screen.dispatchEvent(new MouseEvent("mousemove", { bubbles: true, clientX: x, clientY: y, ctrlKey: !mac, metaKey: mac }))
                const shown = hint()
                if (shown && !shown.classList.contains("hidden") && shown.textContent === p.t(mac ? "files.pathHintMac" : "files.pathHint")) return { x, y }
              }
            }
            return null
          })
          if (!found) throw new Error("no path found in the terminal's output")
          await p.step("click the path with the key held", async () => {
            const screen = document.querySelector<HTMLElement>("[data-terminal-host] .xterm-screen")!
            const mac = isMacPlatform()
            const init = { bubbles: true, cancelable: true, button: 0, clientX: found.x, clientY: found.y, ctrlKey: !mac, metaKey: mac }
            screen.dispatchEvent(new MouseEvent("mousedown", init))
            screen.dispatchEvent(new MouseEvent("mouseup", init))
            screen.dispatchEvent(new MouseEvent("click", init))
          })
          await p.until("a file's tab", () => !!document.querySelector("[data-file-tab]"))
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
      "files.state.timeout",
      "files.state.unreachable",
      "files.file.notFound",
      "files.file.showInFiles",
      "files.file.outsideFiles",
      "library.panel.truncated",
      "library.panel.find",
      "library.panel.findIn",
      "find.count",
      "find.countCompact",
      "find.none",
      "files.find.placeholderFiles",
      "files.find.placeholderContent",
      "files.find.mode",
      "files.find.files",
      "files.find.content",
      "files.find.matchCase",
      "files.find.wholeWord",
      "files.find.regex",
      "files.find.more",
      "files.find.summary",
      "files.find.incomplete",
      "files.find.noFiles",
      "files.find.noResults",
      "files.find.unavailable",
      "files.find.timeout",
      "files.find.tooLongFiles",
      "files.find.tooLongContent",
      "library.panel.pastLine",
      "files.menu.label",
      "files.menu.copyPath",
      "files.menu.copyRelativePath",
      "files.menu.insertPath",
      "files.pathHint",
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
        id: "find",
        title: { en: "File: finding text, matches marked", zh: "文件：查找文本，标出匹配" },
        play: async (p) => {
          await openFile(p, "src/server/handler.go")
          await p.until("the file's text", () => !!document.querySelector("[data-code-preview]"))
          await p.click("button", p.t("library.panel.find"))
          await p.type("textbox", p.t("library.panel.findIn"), "err")
          await p.press("Enter")
          const count = p.t("find.count", { current: 2, total: 6 })
          await p.until("the matches counted", () => document.querySelector("[data-find-count] [role=status]")?.textContent === count)
        },
      },
      {
        id: "showInFiles",
        title: { en: "Show in Files: a file's row, from its tab", zh: "在文件中定位：从文件标签页定位到它的行" },
        play: async (p) => {
          // A Read card names the file by its absolute path, inside the working directory.
          await p.send("file cards")
          await p.click("button", p.t("session.tool.group", { count: 3 }))
          const open = () => p.all("button", p.tp("session.tool.openFile")).find((button) => button.getAttribute("aria-label")?.includes("/src/server/handler.go"))
          await p.until("the Read card's file", () => open() !== undefined)
          await p.clickOn(open()!, "handler.go")
          await p.find("tab", "handler.go")
          await p.click("button", p.t("files.file.showInFiles"))
          await p.until("the file's row with focus", () => document.activeElement?.getAttribute("data-tree-path") === "src/server/handler.go")
        },
      },
      {
        id: "rowMenu",
        title: { en: "A file's menu", zh: "文件的菜单" },
        play: async (p) => {
          await filesTab(p)
          await expand(p, "src")
          await p.rightClick("treeitem", "main.ts")
          await p.find("menuitem", p.t("files.menu.save"))
        },
      },
      {
        id: "rowMenuDirectory",
        title: { en: "A folder's menu", zh: "文件夹的菜单" },
        play: async (p) => {
          await filesTab(p)
          await p.rightClick("treeitem", "src")
          await p.find("menuitem", p.t("files.menu.openInTerminal"))
        },
      },
      {
        id: "openInTerminal",
        title: { en: "A terminal opened in a folder", zh: "在文件夹中打开的终端" },
        play: async (p) => {
          await filesTab(p)
          await expand(p, "src")
          await p.rightClick("treeitem", "lib")
          await p.click("menuitem", p.t("files.menu.openInTerminal"))
          await p.find("tab", "zsh")
          await p.find("group", p.t("terminal.region", { name: "zsh" }))
        },
      },
      {
        id: "take",
        title: { en: "File: Save as attachment and Download, no preview", zh: "文件：另存为附件和下载，无法预览" },
        play: async (p) => {
          await openFile(p, "assets/Inter.woff2")
          await p.findText(p.t("library.panel.noPreview"))
          await p.find("link", p.t("files.take.download"))
        },
      },
      {
        id: "saving",
        title: { en: "File: saving as an attachment", zh: "文件：正在另存为附件" },
        presets: ["saveslow"],
        play: async (p) => {
          await openFile(p, "Cargo.toml")
          await p.click("button", p.t("files.take.save"))
          await p.until("the save running", () => document.querySelector("[data-file-save=saving]") !== null)
        },
      },
      {
        id: "saved",
        title: { en: "File: saved as an attachment", zh: "文件：已另存为附件" },
        play: async (p) => {
          await openFile(p, "Cargo.toml")
          await p.click("button", p.t("files.take.save"))
          await p.findText(p.tp("files.take.saved", { name: "Cargo.toml" }), { timeout: 10_000 })
          await p.find("button", p.t("files.take.showAttachments"))
        },
      },
      {
        id: "saveFailed",
        title: { en: "File: a save failed, the file changed", zh: "文件：另存失败，文件发生了变化" },
        presets: ["savechanged"],
        play: async (p) => {
          await openFile(p, "Cargo.toml")
          await p.click("button", p.t("files.take.save"))
          await p.findText(p.t("files.take.saveFailed", { name: "Cargo.toml" }), { timeout: 10_000 })
        },
      },
      {
        id: "pathClick",
        title: { en: "Paths in the conversation, one opened by ⌘/Ctrl+click", zh: "对话里的路径，用 ⌘/Ctrl+点击打开一个" },
        play: async (p) => {
          await p.send("file paths")
          // A path in prose, with a line: the inline code's are links of their own.
          await clickPath(p, "docs/design.md#L3", "[data-assistant-text] p")
          await p.find("tab", "design.md")
          await p.until("the line marked", () => !!document.querySelector("[data-line-mark]"))
        },
      },
      {
        id: "pathCode",
        title: { en: "A path written as code, opened by a plain click", zh: "写成代码的路径，直接点击打开" },
        play: async (p) => {
          await p.send("file paths")
          const code = () => document.querySelector<HTMLElement>("[data-assistant-text] code[data-code-path='src/server/handler_test.go']")
          await p.until("the path's code", () => code() !== null)
          await p.clickOn(code()!, "src/server/handler_test.go:12")
          await p.find("tab", "handler_test.go")
          await p.until("line 12 marked", () => {
            const marked = document.querySelector("[data-line-mark]")
            return !!marked?.parentElement && [...marked.parentElement.children].indexOf(marked) === 11
          })
        },
      },
      {
        id: "findNarrow",
        title: { en: "File: finding text in the narrowest panel", zh: "文件：在最窄的面板里查找文本" },
        play: async (p) => {
          await openFile(p, "logs/thumbnails.log")
          await p.until("the file's text", () => !!document.querySelector("[data-code-preview]"))
          const edge = await p.find("separator", p.t("library.panel.resize"))
          for (let i = 0; i < 12; i++) await p.press("ArrowRight", edge)
          await p.click("button", p.t("library.panel.find"))
          await p.type("textbox", p.t("library.panel.findIn"), "1")
          await p.until("the count, compact", () => document.querySelector("[data-find-count]")?.getAttribute("data-form") === "compact")
        },
      },
      {
        id: "search",
        title: { en: "Search: on, nothing typed", zh: "查找：已打开，未输入" },
        play: async (p) => {
          await searchOn(p)
        },
      },
      {
        id: "searchFiles",
        title: { en: "Search: files by name", zh: "查找：按名字查找文件" },
        play: async (p) => {
          await searchFiles(p, "docs claude")
          await searched(p, () => !!document.querySelector(`[data-search-path="${SEARCH_DEMO.agentsFile}"]`))
        },
      },
      {
        id: "searchFilesMore",
        title: { en: "Search: more files than shown", zh: "查找：匹配的文件比显示的多" },
        play: async (p) => {
          await searchFiles(p, "icon")
          await searched(p, () => !!document.querySelector("[data-files-search-more]"))
        },
      },
      {
        id: "searchContent",
        title: { en: "Search: in the contents, with options, a file collapsed", zh: "查找：在内容中查找，带选项，折叠一个文件" },
        play: async (p) => {
          await searchContent(p, "Handler", ["files.find.matchCase", "files.find.wholeWord"])
          await searched(p, () => !!document.querySelector("[data-search-file='src/server/handler_test.go']"))
          await p.clickOn(document.querySelector("[data-search-file='src/server/handler_test.go'] [data-search-toggle]")!, "collapse handler_test.go")
        },
      },
      {
        id: "searchCleared",
        title: { en: "Search: cleared by its ×", zh: "查找：用 × 清除" },
        play: async (p) => {
          await searchContent(p, "Handler")
          await searched(p, () => !!document.querySelector("[data-search-file='src/server/handler.go']"))
          await p.click("button", p.t("files.find.clear"))
          await p.until("the tree, the field focused and empty", () => {
            const field = document.querySelector<HTMLInputElement>("[data-files-search-input]")
            return !document.querySelector("[data-files-search-results]") && field?.value === "" && document.activeElement === field
          })
        },
      },
      {
        id: "searchContentCut",
        title: { en: "Search: incomplete, long lines, a cut line", zh: "查找：结果不完整、长行、被截取的行" },
        play: async (p) => {
          await searchContent(p, "thumbnail")
          await searched(p, () => !!document.querySelector("[data-search-lead]") && (document.querySelector("[data-files-search-summary]")?.textContent ?? "").includes(p.t("files.find.incomplete")))
        },
      },
      {
        id: "searchNone",
        title: { en: "Search: nothing found", zh: "查找：没有结果" },
        play: async (p) => {
          await searchFiles(p, "zzzz")
          await p.findText(p.t("files.find.noFiles"))
          await p.click("button", p.t("files.find.content"))
          await searched(p, () => document.querySelector("[data-files-search-summary]")?.textContent === p.t("files.find.noResults"))
        },
      },
      {
        id: "searchInvalid",
        title: { en: "Search: a pattern that isn't valid", zh: "查找：无效的模式" },
        play: async (p) => {
          await searchContent(p, "(thumb", ["files.find.regex"])
          await searched(p, () => !!document.querySelector("[data-files-search-invalid]"))
        },
      },
      {
        id: "searchTooLong",
        title: { en: "Search: too long to send", zh: "查找：太长，无法发送" },
        play: async (p) => {
          // By name, past 256 bytes; then in the contents, past 1,024.
          await searchFiles(p, "thumbnail ".repeat(30))
          await p.findText(p.t("files.find.tooLongFiles"))
          await p.click("button", p.t("files.find.content"))
          await p.fill(await p.find("combobox", p.t("files.find.placeholderContent")), "thumbnail ".repeat(110))
          await p.findText(p.t("files.find.tooLongContent"))
        },
      },
      {
        id: "searchUnavailable",
        title: { en: "Search: the device has no search", zh: "查找：设备无法查找" },
        presets: ["nosearch"],
        play: async (p) => {
          await searchFiles(p, "docs")
          await p.findText(p.t("files.find.unavailable"))
        },
      },
      {
        id: "searchTimeout",
        title: { en: "Search: timed out", zh: "查找：超时" },
        presets: ["searchtimeout"],
        play: async (p) => {
          await searchFiles(p, "docs")
          await p.findText(p.t("files.find.timeout"), { timeout: 10_000 })
        },
      },
      {
        id: "searchLine",
        title: { en: "Search: a file opened at a line", zh: "查找：在某一行打开文件" },
        play: async (p) => {
          await searchContent(p, "ServeHTTP")
          await openLine(p, "src/server/handler.go")
          await p.until("the line marked", () => !!document.querySelector("[data-line-mark]"))
        },
      },
      {
        id: "searchLinePast",
        title: { en: "Search: a line past what is shown", zh: "查找：超出显示范围的行" },
        play: async (p) => {
          await searchContent(p, SEARCH_DEMO.pastWord)
          await openLine(p, SEARCH_DEMO.table)
          await p.until("the tip after the name", () => !!document.querySelector("[data-file-tab] [data-preview-tip]"))
          await p.clickOn(document.querySelector("[data-file-tab] [data-preview-tip]")!, "the tip after the name")
          await p.until("the tip about the line", () => !!document.querySelector("[data-past-line]"))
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
        id: "timeoutOpen",
        title: { en: "A re-read timed out while open", zh: "打开时重读超时" },
        play: async (p) => {
          await filesTab(p)
          await expand(p, "src")
          await p.step("the device stops answering in time", async () => setMockFilesRefusing("timeout"))
          await refreshFromMenu(p, p.t("tabPanel.files"))
          await p.findText(p.t("files.state.timeout"))
        },
      },
      {
        id: "unreachableOpen",
        title: { en: "Server out of reach while open", zh: "打开时连不上服务器" },
        play: async (p) => {
          await filesTab(p)
          await expand(p, "src")
          await p.step("the server goes out of reach", async () => setMockFilesRefusing("unreachable"))
          await refreshFromMenu(p, p.t("tabPanel.files"))
          await p.findText(p.t("files.state.unreachable"))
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
  {
    id: "tabs.fullView",
    category: "tabs",
    title: { en: "Full view", zh: "全屏视图" },
    route: ROUTE,
    // A file's tab across the page, the floating composer's one line over it.
    play: fullViewOnFile,
    keys: [
      "tabPanel.fullView",
      "tabPanel.exitFullView",
      "tabPanel.restoreSplit",
      "tabPanel.conversation",
      "tabPanel.floating.label",
      "tabPanel.floating.putAway",
      "tabPanel.floating.open",
    ],
    subStates: [
      {
        id: "hoverRow",
        title: { en: "Pointed at: the row over the line", zh: "指向时：输入行上方的一行" },
        play: async (p) => {
          await fullViewOnFile(p)
          await p.hover("region", p.t("tabPanel.floating.label", { agent: "Claude" }))
          await p.find("button", p.t("tabPanel.floating.putAway"))
        },
      },
      {
        id: "card",
        title: { en: "The card, a long conversation scrolling in it", zh: "展开的卡片，里面是可滚动的长对话" },
        presets: ["unread"],
        route: "/p/circus/s/unread-long",
        play: async (p) => {
          await showTabs(p)
          await enterFullView(p)
          await openCard(p)
        },
      },
      {
        id: "cardEnlarge",
        title: { en: "A code block of the card enlarged over it", zh: "放大查看卡片里的代码块" },
        play: async (p) => {
          await fullViewOnFile(p)
          await openCard(p)
          // Sent from the card, which stays open: a reply with a fence too long to show whole.
          await p.send("markdown")
          await p.click("button", p.t("session.tool.enlarge", { title: "go" }), { within: await floatingCard(p) })
          await p.find("dialog", "go")
        },
      },
      {
        id: "approval",
        title: { en: "The card with an approval waiting", zh: "展开的卡片里有待审批的请求" },
        route: "/p/circus/s/fix-auth-refresh",
        play: async (p) => {
          await showTabs(p)
          await enterFullView(p)
          await openCard(p)
          await p.find("button", p.t("session.approval.approve"), { within: await floatingCard(p) })
        },
      },
      {
        id: "away",
        title: { en: "Put away in the corner", zh: "收起到角落" },
        play: async (p) => {
          await fullViewOnFile(p)
          await putAway(p)
        },
      },
      {
        id: "pinned",
        title: { en: "The conversation's pinned tab selected", zh: "选中对话的固定标签页" },
        play: async (p) => {
          await fullViewOnFile(p)
          await p.click("tab", p.part("Which Vite"))
          await p.until("the page under the row", () => !document.querySelector("[data-floating-composer]"))
        },
      },
      {
        id: "running",
        title: { en: "Running: Stop in the line", zh: "运行中：输入行里是停止按钮" },
        play: async (p) => {
          await fullViewOnFile(p)
          await p.submit("look around")
          await p.find("button", p.t("session.stop"))
          // The editor had focus for the text: back to one line, as a click on the file would.
          await p.clickOn(document.querySelector("[data-tab-content=preview]")!, "the file")
          await floatingForm(p, "line")
          await p.find("button", p.t("session.stop"))
        },
      },
      {
        id: "runningAway",
        title: { en: "Running, put away: the corner button marked", zh: "运行中并收起：角落按钮带标记" },
        play: async (p) => {
          await fullViewOnFile(p)
          await p.submit("look around")
          await p.find("button", p.t("session.stop"))
          await putAway(p)
          await p.until("the corner button's mark", () => !!document.querySelector("[data-floating-mark] [data-state=running]"))
        },
      },
      {
        id: "readOnly",
        title: { en: "A read-only session: no composer", zh: "只读会话：没有输入框" },
        route: "/p/circus/s/quic-spike",
        play: async (p) => {
          await showTabs(p)
          await enterFullView(p)
          await p.until("no floating composer", () => !document.querySelector("[data-floating-composer]"))
        },
      },
      {
        id: "terminal",
        title: { en: "A terminal under the line", zh: "输入行下方是终端" },
        presets: ["terminal"],
        play: async (p) => {
          await showTerminal(p)
          await enterFullView(p)
          await floatingForm(p, "line")
        },
      },
    ],
  },
]
