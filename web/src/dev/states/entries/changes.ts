// The Changes tab and a changed file's diff, in a session's tab panel:
// what changed in the repository of the session's working directory, read
// only, against the mock's repository (`api/mock/session-git-demo.ts`).

import { GIT_DEMO } from "@/api/mock/session-git-demo"
import { EMPTY_CHANGES, EMPTY_PANEL, savePanel } from "@/lib/tab-panel"

import type { Play } from "../play"
import type { Entry } from "../registry"

/** The session the scenarios show (circus's web-vite, on devbox). */
const ROUTE = "/p/circus/s/web-vite"

/** Shows the panel's new tab and waits for its cards. */
async function cards(p: Play) {
  await p.click("button", p.t("tabPanel.show"))
  await p.find("tablist", p.t("tabPanel.label"))
  return p.find("region", p.t("tabPanel.open"))
}

/** The Changes card, once it is on screen. */
const changesCard = () => document.querySelector<HTMLButtonElement>("[data-changes-card]")

/** Opens the Changes tab from the new tab's card and waits for what it shows. */
async function changesTab(p: Play) {
  await cards(p)
  await p.until("the Changes card", () => changesCard() !== null && !changesCard()!.disabled)
  await p.clickOn(changesCard()!, "the Changes card")
  await settled(p)
}

/** Waits until the Changes tab shows something read: the list, no changes, or why not. */
async function settled(p: Play) {
  await p.until(
    "the Changes tab read",
    () => !!document.querySelector("[data-changes-tab] [role=tree], [data-changes-tab] [data-panel-message], [data-changes-tab] [data-files-unavailable]"),
  )
}

/**
 * The Changes tab as a reload finds it, kept with the panel: for where its
 * card is disabled (no repository, no git). Another session's page first,
 * so the session's panel is read again when the page comes back.
 */
async function keptChanges(p: Play) {
  await p.navigate("/p/circus/s/fix-auth-refresh")
  await p.step("keep the Changes tab with web-vite's panel", async () => {
    savePanel("web-vite", { ...EMPTY_PANEL, shown: true, tabs: [{ id: "changes-kept", kind: "changes", view: EMPTY_CHANGES }], order: ["changes-kept"], selected: "changes-kept" })
  })
  await p.navigate(ROUTE)
  await settled(p)
}

/** store.go's diff as a reload finds it, kept with the panel, once it says why it can't be read. */
async function keptDiff(p: Play) {
  await p.navigate("/p/circus/s/fix-auth-refresh")
  await p.step("keep store.go's diff with web-vite's panel", async () => {
    savePanel("web-vite", {
      ...EMPTY_PANEL,
      shown: true,
      tabs: [{ id: "diff-kept", kind: "diff", path: GIT_DEMO.long, side: "staged" }],
      order: ["diff-kept"],
      selected: "diff-kept",
    })
  })
  await p.navigate(ROUTE)
  await p.until("the failure", () => !!document.querySelector("[data-diff-tab] [data-panel-message]"))
}

/** A file's row in the Changes tab. */
const row = (path: string, side: "staged" | "unstaged") =>
  document.querySelector<HTMLElement>(`[data-changes-file="${CSS.escape(path)}"][data-changes-side=${side}]`)

/**
 * Opens `path`'s diff on `side` from the Changes tab, in the full view when
 * `full` (wide enough there for side by side at 1280), and waits for what
 * it shows: the editors, or the sentence in their place.
 */
async function diffTab(p: Play, path: string, side: "staged" | "unstaged", { full = false } = {}) {
  await changesTab(p)
  if (full && window.innerWidth >= 768) {
    await p.click("button", p.t("tabPanel.fullView"))
    await p.find("button", p.t("tabPanel.exitFullView"))
  }
  await p.until(`${path} in the list`, () => row(path, side) !== null)
  await p.clickOn(row(path, side)!, path)
  await p.until(
    `${path}'s diff`,
    () => !!document.querySelector("[data-diff-tab] .cm-editor, [data-diff-tab] [data-panel-message], [data-diff-tab] [data-diff-references]"),
  )
}

export const changesEntries: Entry[] = [
  {
    id: "tabs.changes",
    category: "tabs",
    title: { en: "Changes tab", zh: "变更标签页" },
    narrow: true,
    route: ROUTE,
    // The demo's changes, as a list.
    play: changesTab,
    keys: [
      "changes.title",
      "changes.cardCount_other",
      "changes.list",
      "changes.refresh",
      "changes.groups.staged",
      "changes.groups.unstaged",
      "changes.layout.label",
      "changes.layout.list",
      "changes.layout.tree",
      "changes.branch.tracking",
      "changes.branch.ahead_other",
      "changes.kind.modified",
      "changes.kind.untracked",
      "changes.renamedFrom",
      "changes.copiedFrom",
    ],
    subStates: [
      {
        id: "card",
        title: { en: "The card with the number of changed files", zh: "卡片带变更文件数" },
        play: async (p) => {
          await cards(p)
          await p.until("the count", () => changesCard()?.querySelector("[data-header-entry-count]") != null)
        },
      },
      {
        id: "cardClean",
        title: { en: "The card, nothing changed: no count", zh: "卡片：没有更改，不显示数量" },
        presets: ["gitclean"],
        play: async (p) => {
          await cards(p)
          await p.until("the summary read", () => changesCard() !== null && !changesCard()!.disabled)
          await p.wait(300)
        },
      },
      {
        id: "cardDisabled",
        title: { en: "The card disabled: not in a repository", zh: "卡片不可用：不在仓库中" },
        presets: ["gitnone"],
        play: async (p) => {
          await cards(p)
          await p.findText(p.t("tabPanel.blocked.notRepository"))
        },
      },
      {
        id: "cardNoGit",
        title: { en: "The card disabled: no Git on the device", zh: "卡片不可用：设备没有 Git" },
        presets: ["nogit"],
        play: async (p) => {
          await cards(p)
          await p.findText(p.t("tabPanel.blocked.noGit"))
        },
      },
      {
        id: "cardUnsafe",
        title: { en: "The card disabled: Git refusing the repository, the command that trusts it", zh: "卡片不可用：Git 拒绝读取仓库，附信任它的命令" },
        presets: ["gitunsafe"],
        play: async (p) => {
          await cards(p)
          await p.until("the command under the cards", () => !!document.querySelector("[data-changes-blocked=unsafe] code"))
        },
      },
      {
        id: "tree",
        title: { en: "As a tree, compact folders", zh: "树形，紧凑目录" },
        play: async (p) => {
          await changesTab(p)
          await p.click("button", p.t("changes.layout.tree"))
          await p.until("the tree", () => document.querySelector("[data-changes-dir]") !== null)
        },
      },
      {
        id: "menu",
        title: { en: "A row's menu", zh: "一行的菜单" },
        play: async (p) => {
          await changesTab(p)
          await p.step("right-click src/main.ts", async () => {
            const element = row("src/main.ts", "unstaged")!
            element.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, button: 2, clientX: 80, clientY: element.getBoundingClientRect().bottom }))
          })
          await p.find("menu", p.t("changes.menu.label", { name: "main.ts" }))
        },
      },
      {
        id: "clean",
        title: { en: "Nothing changed", zh: "没有更改" },
        presets: ["gitclean"],
        play: changesTab,
      },
      {
        id: "notRepository",
        title: { en: "Not in a repository", zh: "不在仓库中" },
        presets: ["gitnone"],
        play: keptChanges,
      },
      {
        id: "noGit",
        title: { en: "No Git on the device", zh: "设备没有 Git" },
        presets: ["nogit"],
        play: keptChanges,
      },
      {
        id: "unsafe",
        title: { en: "Git refusing the repository: another user's", zh: "Git 拒绝读取仓库：属于另一个用户" },
        presets: ["gitunsafe"],
        play: keptChanges,
      },
      {
        id: "failed",
        title: { en: "The read failing", zh: "读取失败" },
        presets: ["gitfail"],
        play: keptChanges,
      },
      {
        id: "slow",
        title: { en: "A slow read: the spinner in the branch line", zh: "读取很慢：分支行里的加载指示" },
        presets: ["gitslow"],
        play: async (p) => {
          await cards(p)
          await p.clickOn(changesCard()!, "the Changes card")
          await p.until("the tab reading", () => document.querySelector("[data-changes-head-icon] [role=status], [data-changes-head-icon] svg.animate-spin") !== null)
        },
      },
      {
        id: "merge",
        title: { en: "A merge with conflicts under way", zh: "正在合并，存在冲突" },
        presets: ["gitmerge"],
        play: changesTab,
      },
      {
        id: "rebase",
        title: { en: "A rebase under way, detached", zh: "正在变基，HEAD 分离" },
        presets: ["gitrebase"],
        play: changesTab,
      },
      {
        id: "detached",
        title: { en: "A detached head", zh: "HEAD 分离" },
        presets: ["gitdetached"],
        play: changesTab,
      },
      {
        id: "noUpstream",
        title: { en: "A branch without an upstream", zh: "分支没有上游" },
        presets: ["gitnoupstream"],
        play: changesTab,
      },
      {
        id: "diverged",
        title: { en: "Ahead of and behind the upstream", zh: "比上游多也比上游少" },
        presets: ["gitdiverged"],
        play: async (p) => {
          await changesTab(p)
          await p.until("both counts", () => (document.querySelector("[data-changes-sync]")?.textContent ?? "").includes("↓"))
        },
      },
      {
        id: "many",
        title: { en: "Cut at 5000 files", zh: "在 5000 个文件处截断" },
        presets: ["gitmany"],
        play: async (p) => {
          await changesTab(p)
          await p.until("the note", () => document.querySelector("[data-changes-truncated]") !== null)
        },
      },
      {
        id: "subdirectory",
        title: { en: "Working in a folder of the repository: changes outside it too (tree)", zh: "在仓库的子目录中工作：也有目录外的更改（树形）" },
        presets: ["gitsubdir"],
        play: async (p) => {
          await changesTab(p)
          await p.click("button", p.t("changes.layout.tree"))
          await p.until("the tree", () => document.querySelector("[data-changes-dir]") !== null)
        },
      },
    ],
  },
  {
    id: "tabs.diff",
    category: "tabs",
    title: { en: "A changed file's diff", zh: "变更文件的差异" },
    narrow: true,
    route: ROUTE,
    // Three changes far apart, side by side in the full view (inline in a narrow window).
    play: (p) => diffTab(p, GIT_DEMO.long, "staged", { full: true }),
    keys: [
      "changes.diff.titleStaged",
      "changes.diff.titleUnstaged",
      "changes.diff.layout",
      "changes.diff.split",
      "changes.diff.inline",
      "changes.diff.previous",
      "changes.diff.next",
      "changes.diff.openFile",
      "changes.diff.oldSide",
      "changes.diff.newSide",
      "changes.diff.unchangedLines",
    ],
    subStates: [
      {
        id: "inline",
        title: { en: "Inline, chosen with the switch", zh: "行内，用开关选择" },
        play: async (p) => {
          await diffTab(p, GIT_DEMO.long, "staged", { full: true })
          if (window.innerWidth >= 768) await p.click("button", p.t("changes.diff.inline"))
          await p.until("inline", () => document.querySelector("[data-diff-view=inline]") !== null)
        },
      },
      {
        id: "narrow",
        title: { en: "Inline in the panel beside the conversation (narrower than 720px)", zh: "在对话旁的面板中为行内（窄于 720px）" },
        play: (p) => diffTab(p, GIT_DEMO.modified, "unstaged"),
      },
      {
        id: "next",
        title: { en: "Moved to the next change", zh: "跳到下一处更改" },
        play: async (p) => {
          await diffTab(p, GIT_DEMO.long, "staged", { full: true })
          await p.click("button", p.t("changes.diff.next"))
          await p.click("button", p.t("changes.diff.next"))
        },
      },
      {
        id: "find",
        title: { en: "The find box open, its matches marked", zh: "打开查找框，标出匹配" },
        play: async (p) => {
          await diffTab(p, GIT_DEMO.long, "staged", { full: true })
          await p.click("button", p.t("library.panel.find"))
          const field = await p.find("textbox", p.t("library.panel.findIn"))
          await p.fill(field, "key ==")
          await p.until("the matches marked", () => document.querySelector(".cm-findCurrent") !== null)
        },
      },
      { id: "added", title: { en: "An added file", zh: "新增的文件" }, play: (p) => diffTab(p, GIT_DEMO.added, "staged", { full: true }) },
      { id: "deleted", title: { en: "A deleted file", zh: "删除的文件" }, play: (p) => diffTab(p, GIT_DEMO.deleted, "unstaged", { full: true }) },
      { id: "untracked", title: { en: "An untracked file", zh: "未跟踪的文件" }, play: (p) => diffTab(p, GIT_DEMO.untracked, "unstaged", { full: true }) },
      { id: "renamed", title: { en: "A renamed file", zh: "重命名的文件" }, play: (p) => diffTab(p, GIT_DEMO.renamed, "staged", { full: true }) },
      { id: "copied", title: { en: "A copied file", zh: "复制的文件" }, play: (p) => diffTab(p, GIT_DEMO.copied, "staged", { full: true }) },
      {
        id: "conflict",
        title: { en: "A file in conflict: its working tree, markers and all", zh: "冲突中的文件：工作区连同冲突标记" },
        presets: ["gitmerge"],
        play: (p) => diffTab(p, GIT_DEMO.conflict, "unstaged", { full: true }),
      },
      {
        id: "lineEndings",
        title: { en: "Only the line endings changed (CRLF → LF)", zh: "只有换行符变了（CRLF → LF）" },
        play: (p) => diffTab(p, GIT_DEMO.lineEndings, "unstaged", { full: true }),
      },
      {
        id: "lineEndingsToo",
        title: { en: "The line endings changed too, and a line", zh: "换行符也变了，还改了一行" },
        play: (p) => diffTab(p, GIT_DEMO.lineEndingsToo, "unstaged", { full: true }),
      },
      {
        id: "longLines",
        title: { en: "Long lines scrolled sideways: both sides together, the bar at the bottom of the view", zh: "长行横向滚动：两侧一起，滚动条在可见区域底部" },
        play: async (p) => {
          await diffTab(p, GIT_DEMO.lineEndingsToo, "unstaged", { full: true })
          // The bar reaches as far as the wider side once it has been laid out (a frame after the editors).
          await p.until("the sideways bar", () => document.querySelector("[data-diff-hscroll][data-wide]") !== null)
          await p.step("scroll sideways", async () => {
            const bar = document.querySelector<HTMLElement>("[data-diff-hscroll]")!
            bar.scrollLeft = 240
          })
          await p.until("both sides scrolled", () => [...document.querySelectorAll<HTMLElement>("[data-diff-tab] .cm-scroller")].every((s) => s.scrollLeft > 0 || s.scrollWidth <= s.clientWidth))
        },
      },
      {
        id: "wrap",
        title: { en: "Long lines wrapped, inline (Wrap lines: side by side never wraps)", zh: "长行自动换行，行内（自动换行：并排时从不换行）" },
        play: async (p) => {
          await diffTab(p, GIT_DEMO.lineEndingsToo, "unstaged", { full: true })
          // Side by side where the tab is wide enough: inline first, where Wrap lines is.
          if (document.querySelector("[data-diff-tab]")?.getAttribute("data-diff-layout") === "split") await p.click("button", p.t("changes.diff.inline"))
          await p.click("button", p.t("library.panel.wrap"))
          await p.until("wrapped", () => document.querySelector("[data-diff-tab] .cm-lineWrapping") !== null)
        },
      },
      { id: "binary", title: { en: "A binary file", zh: "二进制文件" }, play: (p) => diffTab(p, GIT_DEMO.binary, "unstaged") },
      { id: "tooLarge", title: { en: "A file too large", zh: "过大的文件" }, play: (p) => diffTab(p, GIT_DEMO.tooLarge, "unstaged") },
      { id: "submodule", title: { en: "A submodule: its two commits", zh: "子模块：两个提交" }, play: (p) => diffTab(p, GIT_DEMO.submodule, "unstaged") },
      { id: "link", title: { en: "A symbolic link: its two targets", zh: "符号链接：两个目标" }, play: (p) => diffTab(p, GIT_DEMO.link, "unstaged") },
      { id: "typeChanged", title: { en: "A file that became a link", zh: "变成链接的文件" }, play: (p) => diffTab(p, GIT_DEMO.typeChanged, "unstaged") },
      { id: "same", title: { en: "No differences left", zh: "已经没有差异" }, play: (p) => diffTab(p, GIT_DEMO.same, "unstaged") },
      { id: "gone", title: { en: "The change gone, with Close tab", zh: "更改已不在，带关闭标签页" }, play: (p) => diffTab(p, GIT_DEMO.gone, "unstaged") },
      { id: "failed", title: { en: "The read failing", zh: "读取失败" }, play: keptDiff, presets: ["gitfail"] },
      { id: "unsafe", title: { en: "Git refusing the repository: another user's", zh: "Git 拒绝读取仓库：属于另一个用户" }, play: keptDiff, presets: ["gitunsafe"] },
    ],
  },
]
