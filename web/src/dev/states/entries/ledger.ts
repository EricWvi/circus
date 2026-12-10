import { EDGE_OLD_TITLE } from "@/mock/ledger"

import { NO_PLAY, type Play } from "../play"
import type { Entry } from "../registry"

/** Opens D6's first version ("Import existing decisions") from its history. */
async function openFirstVersion(p: Play) {
  await p.click("link", "Import existing decisions")
  // The old version's note links back to the current one.
  await p.find("link", p.t("ledger.viewCurrent"))
}

export const ledgerEntries: Entry[] = [
  {
    id: "ledger.tree",
    category: "ledger",
    title: { en: "Ledger tree", zh: "Ledger 决策树" },
    description: {
      en: "The Ledger page with nested folders, the filter, the view switch and the count; also an empty Ledger and a Ledger turned off.",
      zh: "Ledger 页面：嵌套目录、筛选、视图切换和计数，以及空 Ledger 和未开启的 Ledger。",
    },
    route: "/p/circus/ledger",
    // The view persists in this browser: start from the folders.
    play: async (p) => {
      await p.click("button", p.t("ledger.viewTree"))
    },
    keys: [
      "ledger.title",
      "ledger.ledgerOf",
      "ledger.tree",
      "ledger.filterLabel",
      "ledger.filterPlaceholder",
      "ledger.viewLabel",
      "ledger.viewTree",
      "ledger.viewNewest",
      "ledger.selectPrompt",
      "ledger.summary_one",
      "ledger.summary_other",
      "ledger.decisionInDir",
      "ledger.noMatches",
      "ledger.emptyTitle",
      "ledger.emptyDescription",
      "ledger.offTitle",
      "ledger.offDescription",
    ],
    subStates: [
      {
        id: "newest",
        title: { en: "Newest first", zh: "最新优先" },
        play: async (p) => {
          await p.click("button", p.t("ledger.viewNewest"))
          await p.find("listbox", p.t("ledger.tree"))
        },
      },
      {
        id: "filter",
        title: { en: "Filtering", zh: "筛选中" },
        play: async (p) => {
          await p.click("button", p.t("ledger.viewTree"))
          await p.type("searchbox", p.t("ledger.filterLabel"), "D1")
        },
      },
      {
        id: "nomatch",
        title: { en: "No matches", zh: "没有匹配" },
        play: async (p) => {
          await p.type("searchbox", p.t("ledger.filterLabel"), "zzz")
          await p.findText(p.t("ledger.noMatches"))
        },
      },
      { id: "empty", title: { en: "Empty Ledger", zh: "空 Ledger" }, route: "/p/toolbox/ledger", play: NO_PLAY },
      {
        id: "off",
        title: { en: "Ledger off", zh: "未开启 Ledger" },
        presets: ["ledgeroff"],
        route: "/p/toolbox/ledger",
        play: async (p) => {
          await p.findText(p.t("ledger.offTitle"))
        },
      },
      {
        id: "one",
        title: { en: "One decision", zh: "只有一个决策" },
        presets: ["ledgeredges"],
        route: "/p/toolbox/ledger",
        play: async (p) => {
          await p.click("button", p.t("ledger.viewTree"))
          await p.findText(p.tp("ledger.summary", { next: 1 }, { count: 1 }))
        },
      },
    ],
  },
  {
    id: "ledger.decision",
    category: "ledger",
    title: { en: "Decision", zh: "决策正文" },
    description: {
      en: "A decision's header, tabs and untrusted Markdown body with references, tables, code and links; stress bodies and the not-found states.",
      zh: "决策的头部、标签页和不可信 Markdown 正文（引用、表格、代码、链接），以及压力正文和找不到的几种情况。",
    },
    route: "/p/circus/ledger/D1",
    keys: [
      "ledger.updated",
      "ledger.views",
      "ledger.tabDecision",
      "ledger.tabHistory",
      "ledger.rootDir",
      "ledger.unknownDecision",
      "ledger.unknownProject",
      "ledger.footnotes",
      "ledger.footnoteBack",
      "ledger.noSuchDecision",
      "ledger.notFoundTitle",
      "ledger.notFoundDescription",
      "ledger.versionNotFound",
      "ledger.viewCurrent",
    ],
    subStates: [
      {
        id: "preview",
        title: { en: "Reference preview", zh: "引用预览" },
        play: async (p) => {
          await p.hover("link", "D2")
          await p.until(
            "the preview of D2",
            () => document.querySelector('[data-slot="decision-preview"]')?.textContent?.includes("WebSocket") ?? false,
          )
        },
      },
      { id: "untrusted", title: { en: "Untrusted Markdown", zh: "不可信 Markdown" }, route: "/p/circus/ledger/D10" },
      { id: "missing", title: { en: "Missing reference", zh: "不存在的引用" }, route: "/p/circus/ledger/D5" },
      { id: "chinese", title: { en: "Chinese, code block, cross-project", zh: "中文、代码块、跨项目引用" }, route: "/p/circus/ledger/D4" },
      { id: "root", title: { en: "Root decision", zh: "根目录决策" }, route: "/p/circus/ledger/D0" },
      { id: "torture", title: { en: "Layout torture", zh: "排版压力" }, presets: ["stress"], route: "/p/palace/ledger/D2" },
      { id: "large", title: { en: "Large body", zh: "超大正文" }, presets: ["stress"], route: "/p/palace/ledger/D3" },
      { id: "nosuch", title: { en: "Not a number", zh: "不是编号" }, route: "/p/circus/ledger/abc" },
      { id: "notfound", title: { en: "No such decision", zh: "编号不存在" }, route: "/p/circus/ledger/D99" },
      { id: "noversion", title: { en: "Version not found", zh: "版本不存在" }, route: "/p/circus/ledger/D3?at=bad" },
    ],
  },
  {
    id: "ledger.history",
    category: "ledger",
    title: { en: "Decision history", zh: "决策历史" },
    description: {
      en: "Versions with what changed, authors from live, deleted or no sessions, code commits, paging and old versions.",
      zh: "版本列表：变更内容，来自现有会话、已删除会话或非会话的作者，代码提交，分页和旧版本。",
    },
    route: "/p/circus/ledger/D6?view=history",
    keys: [
      "ledger.historyTitle",
      "ledger.current",
      "ledger.codeCommit",
      "ledger.change.added",
      "ledger.change.content",
      "ledger.change.retitled",
      "ledger.change.moved",
      "ledger.loadMore",
      "ledger.oldVersion",
      "ledger.viewing",
      "memory.by",
      "memory.deletedSession",
      "memory.notFromSession",
      "ledger.change.movedTo",
      "ledger.change.retitledUnknown",
    ],
    subStates: [
      {
        id: "paged",
        title: { en: "Paged history", zh: "分页历史" },
        route: "/p/circus/ledger/D0?view=history",
        play: async (p) => {
          await p.click("button", p.t("ledger.loadMore"))
          await p.until("every version to load", () => !p.has("button", p.t("ledger.loadMore")))
        },
      },
      { id: "moved", title: { en: "Moved", zh: "移动" }, route: "/p/circus/ledger/D3?view=history" },
      {
        id: "boundary",
        title: { en: "Move at a page's end", zh: "移动位于一页末尾" },
        presets: ["ledgeredges"],
        route: "/p/toolbox/ledger/D0?view=history",
        play: async (p) => {
          await p.findText(p.tp("ledger.change.movedTo", { to: "scripts/install" }))
        },
      },
      {
        id: "boundaryLoaded",
        title: { en: "Move with the next page", zh: "加载下一页后的移动" },
        presets: ["ledgeredges"],
        route: "/p/toolbox/ledger/D0?view=history",
        play: async (p) => {
          await p.click("button", p.t("ledger.loadMore"))
          await p.findText(p.tp("ledger.change.retitled", { from: EDGE_OLD_TITLE }))
        },
      },
      { id: "old", title: { en: "Old version", zh: "旧版本" }, play: openFirstVersion },
      {
        id: "viewing",
        title: { en: "Viewing an old version", zh: "正在查看旧版本" },
        play: async (p) => {
          await openFirstVersion(p)
          await p.click("link", p.t("ledger.tabHistory"))
          await p.findText(p.t("ledger.viewing"))
        },
      },
    ],
  },
]
