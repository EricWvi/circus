import { fakeCommitId } from "@/mock/ledger"

import type { Play } from "../play"
import type { Entry, SubState } from "../registry"

/**
 * Opens the import dialog of toolbox and chooses the location on `device`.
 * Its first choice depends on which devices are online, known only once
 * they load (the offline mark of `eric-win`).
 */
async function openImport(p: Play, device = "devbox") {
  await p.click("button", p.t("memory.import.action"))
  const dialog = await p.find("dialog", p.t("memory.import.title"))
  await p.findText(p.t("memory.import.offline"), { within: dialog })
  await p.click("radio", p.part(device), { within: dialog })
}

/**
 * Waits until toolbox's settings know the devices (the offline mark of
 * `eric-win`): saving before that only says they aren't available yet.
 */
const devicesKnown = (p: Play) => p.findText(p.t("common.offline"))

/** Saves the project's settings and goes to its memory page. */
async function saveAndOpenMemory(p: Play) {
  await p.click("button", p.t("common.save"))
  await p.findText(p.t("common.saved"))
  await p.navigate("/p/toolbox/memory")
}

/**
 * Points toolbox's devbox location at a path with `word` in it (the mock's
 * import plays the outcome the first such word names), then previews an
 * import from it. Starts on toolbox's settings.
 */
async function previewFrom(p: Play, word: string) {
  await devicesKnown(p)
  await p.type("textbox", p.t("projects.pathForLocation", { n: 2 }), `/home/eric/src/${word}/toolbox`)
  await saveAndOpenMemory(p)
  await openImport(p, `/src/${word}/`)
  await p.click("button", p.t("memory.import.preview"))
}

/** A sub-state that previews an import from a path with `word` and waits for `until`. */
const fromPath = (id: string, title: SubState["title"], word: string, until: (p: Play) => Promise<unknown>): SubState => ({
  id,
  title,
  route: "/p/toolbox/settings",
  play: async (p) => {
    await previewFrom(p, word)
    await until(p)
  },
})

/** Waits for the import's failure `key`. */
const failure = (key: string) => (p: Play) => p.findText(p.tp(`memory.import.failure.${key}`))

/** Waits for a preview's Import button (of `count` files, when given). */
const previewed = (p: Play, count?: number) =>
  p.find("button", p.tp("memory.import.confirm", {}, count === undefined ? {} : { count }))

export const memoryEntries: Entry[] = [
  {
    id: "memory.page",
    category: "memory",
    title: { en: "Memory", zh: "项目记忆" },
    description: {
      en: "The file list with each front matter form and author kind, the changesets waiting for an integrator, and the history tab.",
      zh: "文件列表（各种 front matter 和作者）、等待集成器合并的改动集，以及历史标签页。",
    },
    route: "/p/circus/memory",
    keys: [
      "memory.title",
      "memory.memoryOf",
      "memory.views",
      "memory.tabFiles",
      "memory.tabHistory",
      "memory.files",
      "memory.index",
      "memory.indexTip",
      "memory.updated",
      "memory.by",
      "memory.deletedSession",
      "memory.readOnly",
      "memory.waiting.title",
      "memory.waiting.description",
      "memory.waiting.changes_one",
      "memory.waiting.changes_other",
      "memory.waiting.problems_one",
      "memory.waiting.problems_other",
      "memory.waiting.fastForward",
      "memory.waiting.behind",
      "memory.waiting.opened",
      "memory.waiting.collected",
      "memory.waiting.notFromSession",
      "memory.waiting.notCollected",
      "memory.notFromSession",
      "memory.import.action",
      "memory.import.notEmptyFiles",
      "memory.import.notEmptyIndex",
      "memory.import.noLocations",
      "memory.autoMemoryOff",
      "memory.emptyTitle",
      "memory.emptyDescription",
      "memory.historyTitle",
      "memory.changedFiles",
      "memory.loadMore",
    ],
    subStates: [
      { id: "autooff", title: { en: "Auto memory off", zh: "自动记忆已关闭" }, route: "/p/palace/memory" },
      { id: "empty", title: { en: "Empty memory", zh: "记忆为空" }, route: "/p/toolbox/memory" },
      {
        id: "nolocations",
        title: { en: "No location to import from", zh: "没有可导入的位置" },
        route: "/p/toolbox/settings",
        play: async (p) => {
          await devicesKnown(p)
          await p.click("button", p.t("projects.removeLocation", { n: 2 }))
          await p.click("button", p.t("projects.removeLocation", { n: 1 }))
          await saveAndOpenMemory(p)
          await p.findText(p.t("memory.import.noLocations"))
        },
      },
      {
        id: "history",
        title: { en: "History", zh: "历史" },
        route: "/p/circus/memory?view=history",
        play: async (p) => {
          await p.click("button", p.t("memory.loadMore"))
          await p.until("every commit to load", () => !p.has("button", p.t("memory.loadMore")))
        },
      },
      { id: "historyempty", title: { en: "Empty history", zh: "空历史" }, route: "/p/toolbox/memory?view=history" },
      {
        id: "onlyindex",
        title: { en: "Only an index, changesets not collected", zh: "只有索引，改动集尚未收集" },
        presets: ["memoryedges"],
        route: "/p/toolbox/memory",
        play: async (p) => {
          await p.findText(p.t("memory.waiting.notCollected"))
          await p.findText(p.t("memory.import.notEmptyIndex"))
        },
      },
      {
        id: "notfromsession",
        title: { en: "Commit not from a session", zh: "不是来自会话的提交" },
        presets: ["memoryedges"],
        route: "/p/toolbox/memory?view=history",
        play: async (p) => {
          await p.findText(p.t("memory.notFromSession"))
        },
      },
    ],
  },
  {
    id: "memory.file",
    category: "memory",
    title: { en: "Memory file", zh: "记忆文件" },
    description: {
      en: "A file's header, front matter and untrusted body; the index's 200-line limit; old versions and missing files.",
      zh: "单个文件：头部、front matter 和不可信正文；索引的 200 行上限；旧版本和找不到的文件。",
    },
    route: "/p/circus/memory/MEMORY.md",
    keys: [
      "memory.backToList",
      "memory.index",
      "memory.indexLineLimit",
      "memory.indexCharLimit",
      "memory.indexPartialLine",
      "memory.notLoaded",
      "memory.frontMatter",
      "memory.oldVersion",
      "memory.viewCurrent",
      "memory.versionNotFound",
      "memory.versionNotFoundDescription",
      "memory.noSuchFile",
      "memory.notFoundTitle",
      "memory.notFoundDescription",
    ],
    subStates: [
      { id: "frontmatter", title: { en: "Front matter", zh: "Front matter" }, route: "/p/circus/memory/user_role.md" },
      { id: "chinese", title: { en: "Chinese project file", zh: "中文 project 文件" }, route: "/p/circus/memory/project_release.md" },
      { id: "untrusted", title: { en: "Untrusted HTML", zh: "不可信 HTML" }, route: "/p/circus/memory/untrusted-html.md" },
      { id: "broken", title: { en: "Unreadable front matter", zh: "无法解析的 front matter" }, route: "/p/circus/memory/broken-front-matter.md" },
      { id: "inlimit", title: { en: "Index within limits", zh: "索引未超上限" }, route: "/p/palace/memory/MEMORY.md" },
      {
        id: "old",
        title: { en: "Old version", zh: "旧版本" },
        route: "/p/circus/memory?view=history",
        play: async (p) => {
          await p.click("link", "reference_dashboards.md")
          await p.find("link", p.t("memory.viewCurrent"))
        },
      },
      {
        id: "oldremoved",
        title: { en: "Old version of a removed file", zh: "已删除文件的旧版本" },
        route: "/p/circus/memory?view=history",
        play: async (p) => {
          await p.click("button", p.t("memory.loadMore"))
          // The second link is the commit that added it, on the second page.
          await p.click("link", "old_notes.md", { index: 1 })
          await p.findText(p.tp("memory.oldVersion", { path: "old_notes.md" }))
        },
      },
      {
        id: "removed",
        title: { en: "Not at this commit", zh: "该提交中没有此文件" },
        route: "/p/circus/memory?view=history",
        play: async (p) => {
          // The first link is the commit that removed it.
          await p.click("link", "old_notes.md")
          await p.findText(p.tp("memory.versionNotFound"))
        },
      },
      {
        id: "badcommit",
        title: { en: "Unknown commit", zh: "不存在的提交" },
        route: "/p/circus/memory/user_role.md?at=0000000000000000000000000000000000000000",
      },
      {
        id: "charlimit",
        title: { en: "Index over the character limit", zh: "索引超出字符上限" },
        presets: ["memoryedges"],
        route: "/p/toolbox/memory/MEMORY.md",
        play: async (p) => {
          await p.findText(p.tp("memory.indexCharLimit"))
        },
      },
      {
        id: "partialline",
        title: { en: "First line over the limit", zh: "第一行就超出上限" },
        presets: ["memoryedges"],
        route: `/p/toolbox/memory/MEMORY.md?at=${fakeCommitId("memory:toolbox:0")}`,
        play: async (p) => {
          await p.findText(p.tp("memory.indexPartialLine"))
        },
      },
      { id: "nosuch", title: { en: "Invalid name", zh: "文件名不合法" }, route: "/p/circus/memory/bad%20name" },
      { id: "notfound", title: { en: "No such file", zh: "文件不存在" }, route: "/p/circus/memory/nope.md" },
    ],
  },
  {
    id: "memory.import",
    category: "memory",
    title: { en: "Import memory", zh: "从设备导入记忆" },
    description: {
      en: "The import dialog's steps and every outcome a device or the control plane can answer.",
      zh: "导入对话框的每一步，以及设备和控制面可能给出的每种结果。",
    },
    route: "/p/toolbox/memory",
    play: (p) => openImport(p),
    keys: [
      "memory.import.title",
      "memory.import.chooseDescription",
      "memory.import.locations",
      "memory.import.offline",
      "memory.import.preview",
      "memory.import.description",
      "memory.import.device",
      "memory.import.location",
      "memory.import.nativeDirShort",
      "memory.import.projectMemory",
      "memory.import.memoryEmpty",
      "memory.import.memoryNotEmpty",
      "memory.import.filesTitle_other",
      "memory.import.replacesIndex",
      "memory.import.skippedTitle_other",
      "memory.import.skip.invalidName",
      "memory.import.skip.tooLarge",
      "memory.import.skip.notRegular",
      "memory.import.skip.notUtf8",
      "memory.import.skip.caseCollision",
      "memory.import.confirm_other",
      "memory.import.filesTitle_one",
      "memory.import.skippedTitle_one",
      "memory.import.skip.unspecified",
      "memory.import.confirm_one",
      "memory.imported_one",
      "memory.import.failure.unspecified",
      "memory.import.back",
      "memory.import.reading",
      "memory.import.nativeDir",
      "memory.import.previewAgain",
      "memory.imported_other",
      "memory.import.failure.deviceOffline",
      "memory.import.failure.notGitRepository",
      "memory.import.failure.nativeDirectoryMissing",
      "memory.import.failure.unreadable",
      "memory.import.failure.busy",
      "memory.import.failure.io",
      "memory.import.failure.invalidRequest",
      "memory.import.failure.overLimit",
      "memory.import.failure.timeout",
      "memory.import.failure.nothingToImport",
      "memory.import.failure.memoryNotEmpty",
      "memory.import.failure.locationNotInProject",
      "memory.import.failure.changed",
    ],
    subStates: [
      {
        id: "preview",
        title: { en: "Preview", zh: "预览" },
        play: async (p) => {
          await openImport(p)
          await p.click("button", p.t("memory.import.preview"))
          await previewed(p)
        },
      },
      {
        id: "imported",
        title: { en: "Imported", zh: "导入成功" },
        play: async (p) => {
          await openImport(p)
          await p.click("button", p.t("memory.import.preview"))
          await p.clickOn(await previewed(p), "Import")
          await p.findText(p.tp("memory.imported", { device: "devbox" }, { count: 5 }))
        },
      },
      {
        id: "offline",
        title: { en: "Device offline", zh: "设备离线" },
        play: async (p) => {
          await openImport(p, "eric-win")
          await p.click("button", p.t("memory.import.preview"))
          await failure("deviceOffline")(p)
        },
      },
      fromPath("notgit", { en: "Not a Git repository", zh: "不是 Git 仓库" }, "not-git", failure("notGitRepository")),
      fromPath("nomemory", { en: "No native memory", zh: "没有原生记忆" }, "no-memory", failure("nativeDirectoryMissing")),
      fromPath("unreadable", { en: "Unreadable directory", zh: "目录无法读取" }, "unreadable", failure("unreadable")),
      fromPath("busy", { en: "Device busy", zh: "设备忙" }, "busy", failure("busy")),
      fromPath("io", { en: "Read failed", zh: "读取失败" }, "io-error", failure("io")),
      fromPath("badrequest", { en: "Request refused", zh: "请求被拒绝" }, "bad-request", failure("invalidRequest")),
      fromPath("toomany", { en: "Too many files", zh: "文件过多" }, "too-many", failure("overLimit")),
      fromPath("toolarge", { en: "Too large", zh: "总量过大" }, "too-large", failure("overLimit")),
      fromPath("timeout", { en: "No answer", zh: "设备没有应答" }, "timeout", failure("timeout")),
      fromPath("nothing", { en: "Nothing to import", zh: "没有可导入的文件" }, "nothing", failure("nothingToImport")),
      fromPath("noindex", { en: "Without MEMORY.md", zh: "不含 MEMORY.md" }, "no-index", previewed),
      fromPath("racing", { en: "Memory no longer empty", zh: "记忆已不为空" }, "racing", failure("memoryNotEmpty")),
      fromPath("rebound", { en: "Location left the project", zh: "位置已不在项目中" }, "rebound", failure("locationNotInProject")),
      fromPath("single", { en: "One file", zh: "只有一个文件" }, "single", (p) => previewed(p, 1)),
      fromPath("singleimported", { en: "One file imported", zh: "导入了一个文件" }, "single", async (p) => {
        await p.clickOn(await previewed(p, 1), "Import")
        await p.findText(p.tp("memory.imported", { device: "devbox" }, { count: 1 }))
      }),
      fromPath("mystery", { en: "Unknown failure", zh: "未知的失败" }, "mystery", failure("unspecified")),
      fromPath("changing", { en: "Changed since the preview", zh: "预览后有变化" }, "changing", async (p) => {
        await p.clickOn(await previewed(p), "Import")
        await p.find("button", p.t("memory.import.previewAgain"))
      }),
    ],
  },
]
