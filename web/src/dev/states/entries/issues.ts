import type { Play } from "../play"
import type { Entry } from "../registry"

/** Waits until the page shows `key`'s text, whose parts may sit in several elements (links in a `Trans`). */
async function untilText(p: Play, key: string, values: Record<string, unknown>) {
  const text = p.t(key, values).replace(/<\/?\w+>/g, "")
  await p.until(`"${text}"`, () => document.body.textContent?.includes(text) ?? false)
}

export const issuesEntries: Entry[] = [
  {
    id: "issues.list",
    category: "issues",
    title: { en: "Issue list", zh: "Issue 列表" },
    description: {
      en: "The filters and rows with state, type, priority, sub-issue progress and each kind of owner; the empty and filtered-empty lists, and a project with the Ledger and issues off.",
      zh: "筛选栏，以及带状态、类型、优先级、子 issue 进度和各种 owner 的行；空列表和筛选后为空的列表，以及关闭了 Ledger 与 issue 的项目。",
    },
    presets: ["team"],
    route: "/p/circus/issues",
    keys: [
      "issues.title",
      "issues.issuesOf",
      "issues.filters",
      "issues.stateLabel",
      "issues.state.open",
      "issues.state.closed",
      "issues.state.all",
      "issues.typeLabel",
      "issues.anyType",
      "issues.priorityLabel",
      "issues.anyPriority",
      "issues.type.task",
      "issues.type.bug",
      "issues.type.idea",
      "issues.priority.p1",
      "issues.type.unspecified",
      "issues.priority.unspecified",
      "issues.loadMore",
      "issues.priorityTitle",
      "issues.childrenProgress",
      "issues.owner",
      "issues.noOwner",
      "issues.updated",
      "issues.readOnly",
      "issues.emptyFiltered",
      "issues.clearFilters",
      "issues.emptyTitle.open",
      "issues.emptyTitle.closed",
      "issues.emptyTitle.all",
      "issues.emptyDescription",
      "issues.offTitle",
      "issues.offDescription",
    ],
    subStates: [
      { id: "all", title: { en: "All issues", zh: "全部 issue" }, route: "/p/circus/issues?state=all" },
      {
        id: "off",
        title: { en: "Ledger and issues off", zh: "未开启 Ledger 与 issue" },
        presets: ["ledgeroff"],
        route: "/p/toolbox/issues",
        play: async (p) => {
          await p.findText(p.t("issues.offTitle"))
        },
      },
      { id: "filtered", title: { en: "No matches", zh: "筛选后为空" }, route: "/p/circus/issues?state=closed&type=bug" },
      { id: "empty", title: { en: "No open issues", zh: "没有未关闭的 issue" }, route: "/p/palace/issues" },
      { id: "emptyclosed", title: { en: "No closed issues", zh: "没有已关闭的 issue" }, route: "/p/palace/issues?state=closed" },
      { id: "emptyall", title: { en: "No issues yet", zh: "还没有 issue" }, route: "/p/palace/issues?state=all" },
      {
        id: "paged",
        title: { en: "More than a page", zh: "超过一页" },
        presets: ["manyissues"],
        route: "/p/palace/issues",
        play: async (p) => {
          await p.click("button", p.t("issues.loadMore"))
          await p.until("the second page", () => !p.has("button", p.t("issues.loadMore")))
        },
      },
    ],
  },
  {
    id: "issues.issue",
    category: "issues",
    title: { en: "Issue", zh: "Issue 详情" },
    description: {
      en: "An issue's header, body with references, relations, agents and a timeline with each kind of owner change.",
      zh: "单个 issue：头部、带引用的正文、关联、agent，以及含各种 owner 变更的时间线。",
    },
    presets: ["team"],
    route: "/p/circus/issues/1",
    keys: [
      "issues.backToList",
      "issues.opened",
      "issues.owner",
      "issues.updated",
      "issues.children",
      "issues.childrenProgress",
      "issues.participants",
      "issues.openAgent",
      "issues.timeline",
      "issues.parent",
      "issues.dependencies",
      "issues.closedAt",
      "issues.loadMore",
      "issues.ownerChange.handover",
      "issues.ownerChange.takeover",
      "issues.ownerChange.takeoverUnowned",
      "issues.ownerChange.release",
      "issues.noOwner",
      "issues.noComments",
      "issues.noBody",
      "issues.unknownIssue",
      "issues.type.unspecified",
      "issues.priority.unspecified",
      "issues.noParticipants",
      "issues.noSuchIssue",
      "issues.notFoundTitle",
      "issues.notFoundDescription",
    ],
    subStates: [
      {
        id: "preview",
        title: { en: "Reference preview", zh: "引用预览" },
        play: async (p) => {
          await p.hover("link", "#3")
          await p.until(
            "the preview of #3",
            () => document.querySelector('[data-slot="issue-preview"]')?.textContent?.includes("Docs describe") ?? false,
          )
        },
      },
      { id: "relations", title: { en: "Parent and dependency", zh: "父 issue 与依赖" }, route: "/p/circus/issues/2" },
      { id: "closed", title: { en: "Closed", zh: "已关闭" }, route: "/p/circus/issues/3" },
      {
        id: "handover",
        title: { en: "Paged timeline, handover", zh: "时间线分页与移交" },
        route: "/p/circus/issues/4",
        play: async (p) => {
          await p.click("button", p.t("issues.loadMore"))
          await untilText(p, "issues.ownerChange.handover", { from: "brave-otter", to: "quiet-heron" })
        },
      },
      { id: "released", title: { en: "Released, no owner", zh: "已释放，无 owner" }, route: "/p/circus/issues/5" },
      { id: "takeover", title: { en: "Taken over when unowned", zh: "接手无主 issue" }, route: "/p/circus/issues/6" },
      { id: "takeoverfrom", title: { en: "Taken over from a session", zh: "从会话接手" }, route: "/p/circus/issues/7" },
      { id: "quiet", title: { en: "No comments", zh: "没有评论" }, route: "/p/circus/issues/8" },
      { id: "nobody", title: { en: "No body", zh: "没有正文" }, presets: ["manyissues"], route: "/p/palace/issues/1" },
      {
        id: "unknownref",
        title: { en: "Reference to a missing issue", zh: "引用不存在的 issue" },
        presets: ["manyissues"],
        route: "/p/palace/issues/2",
        play: async (p) => {
          const title = p.t("issues.unknownIssue", { ref: "#99" })
          await p.until("the missing #99", () => [...document.querySelectorAll("[title]")].some((el) => el.getAttribute("title") === title))
        },
      },
      { id: "unspecified", title: { en: "Type and priority unknown", zh: "类型和优先级未知" }, presets: ["manyissues"], route: "/p/palace/issues/3" },
      { id: "nosuch", title: { en: "Not a number", zh: "不是编号" }, route: "/p/circus/issues/abc" },
      { id: "notfound", title: { en: "No such issue", zh: "issue 不存在" }, route: "/p/circus/issues/99" },
    ],
  },
]
