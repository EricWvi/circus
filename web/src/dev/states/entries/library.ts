import { isMacPlatform } from "@/lib/terminal-keys"

import type { Play } from "../play"
import type { Entry } from "../registry"

import { noticeDetails } from "./helpers"

const MIB = 1024 * 1024

/** A file of `size` real bytes (the mock times an upload from its body). */
const file = (name: string, size = 1024) => new File([new Uint8Array(size)], name)

/** A file a folder picker hands over: `path` starts with the folder's name. */
function folderFile(path: string, size = 64): File {
  const f = file(path.slice(path.lastIndexOf("/") + 1), size)
  Object.defineProperty(f, "webkitRelativePath", { value: path })
  return f
}

/**
 * Hands `files` to the Library page's hidden file input (`which`: the files
 * or the folder picker), as the browser's picker would. The input's `files`
 * is replaced by the list itself, so properties set on the files (a
 * folder file's path, a faked size) reach the page.
 */
export async function pick(p: Play, which: "files" | "folder", files: File[]) {
  await p.step(`pick ${files.length} file(s) in the ${which} picker`, async () => {
    const input = document.querySelector<HTMLInputElement>(`input[type=file][data-upload-input="${which}"]`)
    if (!input) throw new Error(`no ${which} picker`)
    Object.defineProperty(input, "files", { configurable: true, get: () => files })
    input.dispatchEvent(new Event("change", { bubbles: true }))
  })
}

/**
 * A file entry of a drop, as `webkitGetAsEntry` gives it; one that
 * `unreadable` fails to read (a file gone or locked since the drag began).
 */
const droppedFile = (name: string, unreadable = false) => ({
  isFile: true,
  isDirectory: false,
  name,
  file: (ok: (f: File) => void, fail: (e: Error) => void) => (unreadable ? fail(new Error("NotReadableError")) : ok(file(name, 64))),
})

/** A directory entry of a drop holding `entries`; one that `broken` can't even be opened. */
const droppedDirectory = (name: string, entries: object[], broken = false) => ({
  isFile: false,
  isDirectory: true,
  name,
  createReader: () => {
    if (broken) throw new Error("NotFoundError")
    let read = false
    return {
      readEntries: (ok: (batch: object[]) => void) => {
        ok(read ? [] : entries)
        read = true
      },
    }
  },
})

/**
 * Drops `entries` on the Library page, as the browser hands a drop of files
 * and folders over (each item's `webkitGetAsEntry`); the entries are made
 * up, so they can fail as real ones rarely do.
 */
async function drop(p: Play, entries: object[]) {
  await p.step(`drop ${entries.length} entries`, async () => {
    const zone = document.querySelector("[data-drop-zone]")
    if (!zone) throw new Error("no drop zone")
    const items = entries.map((entry) => ({ kind: "file", webkitGetAsEntry: () => entry, getAsFile: () => null }))
    const event = new DragEvent("drop", { bubbles: true, cancelable: true })
    Object.defineProperty(event, "dataTransfer", { value: { types: ["Files"], items, files: [], dropEffect: "none" } })
    zone.dispatchEvent(event)
  })
}

/** Waits for the Library's items, so the page is ready to take uploads. */
const ready = (p: Play) => p.find("list", p.t("library.tabs.files"))

/** Opens the row menu of the item `name` and chooses `action`. */
async function itemAction(p: Play, name: string, action: string) {
  await p.click("button", p.t("library.items.rowActions", { name }))
  await p.click("menuitem", p.t(action))
}

/** Renames `build.log` to `name` and waits for the problem. */
async function rename(p: Play, name: string) {
  await itemAction(p, "build.log", "library.items.rename")
  await p.type("textbox", p.t("library.items.nameLabel"), name)
  await p.click("button", p.t("common.save"))
  await p.find("alert")
}

/** Sends "library links" in the session (the reply links Library items) and waits for its chips. */
async function libraryLinks(p: Play) {
  await p.send("library links")
  await p.find("button", p.t("library.ref.open", { name: "notes.md" }))
}

/** After the reply, opens the chip of `name` and waits for its tab in the panel. */
async function open(p: Play, name: string) {
  await libraryLinks(p)
  await p.click("button", p.t("library.ref.open", { name }))
  await p.find("tab", name)
}

/** The attachments demo session, with its attachments seeded. */
const ATTACHMENTS_ROUTE = "/p/circus/s/attachments-demo"

/** A new tab's "Attachments" card: the panel's toggle shows a new tab when it has none, "+" opens one otherwise. */
async function attachmentsCard(p: Play) {
  if (!p.has("region", p.t("tabPanel.open"))) {
    if (p.has("button", p.t("tabPanel.newTab"))) await p.click("button", p.t("tabPanel.newTab"))
    else await p.click("button", p.t("tabPanel.show"))
  }
  await p.click("button", p.t("attachments.title"), { within: await p.find("region", p.t("tabPanel.open")) })
}

/** Opens the session's attachment list from a new tab. */
async function openAttachments(p: Play) {
  await attachmentsCard(p)
  await p.find("list", p.t("attachments.title"))
}

/** Picks `files` with the composer's "Upload files" (its hidden input). */
async function attachFiles(p: Play, files: File[]) {
  const input = () => document.querySelector<HTMLInputElement>("input[data-attach-input]")
  await p.until("the composer's file input", () => input() !== null)
  await p.upload(input()!, files)
}

export const libraryEntries: Entry[] = [
  {
    id: "library.files",
    category: "library",
    title: { en: "Library files", zh: "资料空间文件" },
    route: "/library",
    keys: [
      "library.title",
      "library.upload.button",
      "library.nav",
      "library.tabs.files",
      "library.tabs.sessions",
      "library.usage.label",
      "library.usage.summary",
      "library.usage.files",
      "library.usage.sessions",
      "library.usage.nearlyFull",
      "library.usage.full",
      "library.items.folder",
      "library.items.file",
      "library.items.fileCount_one",
      "library.items.fileCount_other",
      "library.items.uploadedAt",
      "library.items.loadMore",
      "library.items.rowActions",
      "library.items.source.label",
      "library.items.source.deleted",
      "library.items.empty",
      "library.items.emptyHint",
      "library.upload.files",
      "library.upload.folder",
      "library.folder.notFound",
      "library.items.rename",
      "library.items.renameFile",
      "library.items.renameDescription",
      "library.items.download",
      "library.items.downloadZip",
      "library.items.delete",
      "library.items.nameLabel",
      "library.problems.name.slash",
      "library.problems.name.too_long",
      "library.problems.name.empty",
      "library.items.deleteTitle",
      "library.items.deleteFileBody",
      "library.items.deleteFolderBody_other",
    ],
    subStates: [
      { id: "high", title: { en: "Storage nearly full", zh: "存储将满" }, presets: ["storagehigh"] },
      { id: "full", title: { en: "Storage full", zh: "存储已满" }, presets: ["storagefull"] },
      { id: "empty", title: { en: "No files", zh: "没有文件" }, account: "dev" },
      { id: "picked", title: { en: "Show in Library", zh: "在资料空间中定位" }, route: "/library?item=lib_buildlog" },
      { id: "missing", title: { en: "Picked item gone", zh: "定位的条目不存在" }, route: "/library?item=nope" },
      {
        id: "paged",
        title: { en: "More than a page", zh: "超过一页" },
        presets: ["manyitems"],
        play: async (p) => {
          await p.click("button", p.t("library.items.loadMore"))
          await p.find("button", p.t("library.items.rowActions", { name: "meeting-notes-60.md" }))
        },
      },
      {
        id: "menu",
        title: { en: "Item menu", zh: "条目菜单" },
        play: async (p) => {
          await p.click("button", p.t("library.items.rowActions", { name: "project-archive" }))
          await p.find("menu")
        },
      },
      { id: "rename", title: { en: "Name not allowed", zh: "名称不合法" }, play: (p) => rename(p, "a/b") },
      { id: "renamelong", title: { en: "Name too long", zh: "名称过长" }, play: (p) => rename(p, "x".repeat(256)) },
      { id: "renameempty", title: { en: "Empty name", zh: "名称为空" }, play: (p) => rename(p, "") },
      {
        id: "deletefile",
        title: { en: "Delete a file", zh: "删除文件" },
        play: async (p) => {
          await itemAction(p, "build.log", "library.items.delete")
          await p.find("dialog", p.t("library.items.deleteTitle", { name: "build.log" }))
        },
      },
      {
        id: "deletefolder",
        title: { en: "Delete a folder", zh: "删除文件夹" },
        play: async (p) => {
          await itemAction(p, "project-archive", "library.items.delete")
          await p.find("dialog", p.t("library.items.deleteTitle", { name: "project-archive" }))
        },
      },
    ],
  },
  {
    id: "library.uploads",
    category: "library",
    title: { en: "Uploads", zh: "上传" },
    route: "/library",
    // Seven files at once: one long upload, one failing part of the way,
    // three refusals and two waiting for a slot.
    play: async (p) => {
      await ready(p)
      await pick(p, "files", [
        file("design-review.pdf", 60 * MIB),
        file("meeting-notes-fail.md", 15 * MIB),
        file("backup-diskfull.tar", MIB),
        file("export-overloaded.csv", MIB),
        file("photos-busy.zip", MIB),
        file("draft-a.txt", 6 * MIB),
        file("draft-b.txt", 6 * MIB),
      ])
      await p.findText(p.t("library.errors.tooManyUploads"))
    },
    keys: [
      "library.uploads.heading",
      "library.uploads.reloadWarning",
      "library.uploads.waiting",
      "library.uploads.progress",
      "library.uploads.failed",
      "library.uploads.retry",
      "library.uploads.retryNamed",
      "library.uploads.cancelNamed",
      "library.uploads.dismissNamed",
      "library.errors.diskFull",
      "library.errors.busy",
      "library.errors.tooManyUploads",
      "library.uploads.files_other",
      "library.usage.uploading",
      "library.uploads.committing",
      "library.uploads.failedFiles_one",
      "library.uploads.rejected",
      "library.uploads.moreProblems_other",
      "library.problems.duplicate",
      "library.problems.fileAndDirectory",
      "library.problems.path.dot_segment",
      "library.problems.path.control",
      "library.problems.path.too_long",
      "library.problems.tooManyFiles",
      "library.problems.name.control",
      "library.problems.fileTooLarge",
      "library.errors.storageFull",
      "library.errors.freeSpace",
      "library.upload.drop",
      "library.upload.emptyFolder",
      "library.errors.expired",
      "library.errors.fileTooLarge",
      "library.errors.tooManyItems",
      "library.problems.name.empty",
      "library.problems.name.encoding",
      "library.problems.name.too_long",
      "library.problems.path.empty",
      "library.problems.path.encoding",
      "library.problems.path.path_too_long",
      "library.problems.noFiles",
      "library.problems.overFileLimit",
      "library.upload.skipped_other",
      "library.upload.skippedMore_other",
      "library.upload.readFailed",
    ],
    subStates: [
      {
        id: "folder",
        title: { en: "Folder uploads", zh: "上传文件夹" },
        play: async (p) => {
          await ready(p)
          await pick(p, "folder", [
            ...Array.from({ length: 8 }, (_, i) => folderFile(`screens/screen-0${i + 1}.png`, 4 * MIB)),
            folderFile("logs/app.log", 2 * MIB),
            folderFile("logs/app-fail.log", 2 * MIB),
          ])
          await p.findText(p.tp("library.usage.uploading"))
        },
      },
      {
        id: "rejected",
        title: { en: "Rejected before upload", zh: "上传前被拒绝" },
        play: async (p) => {
          await ready(p)
          await pick(p, "folder", [
            folderFile("bad/a.txt"),
            folderFile("bad/a.txt"),
            folderFile("bad/docs"),
            folderFile("bad/docs/x.md"),
            folderFile("bad/../escape.txt"),
            folderFile("bad/tab\tname.txt"),
            folderFile(`bad/${"d".repeat(300)}.txt`),
          ])
          await pick(p, "folder", Array.from({ length: 10_001 }, (_, i) => folderFile(`many/f-${String(i + 1).padStart(5, "0")}.txt`, 0)))
          const large = file("disk.img")
          Object.defineProperty(large, "size", { value: 3 * 1024 * MIB })
          await pick(p, "files", [file("report\u0007.txt"), large])
          await p.until("four rejected uploads", () => p.all("alert").length >= 4)
        },
      },
      {
        id: "storagefull",
        title: { en: "Storage full", zh: "存储已满" },
        presets: ["storagefull"],
        play: async (p) => {
          await ready(p)
          await pick(p, "files", [file("report.pdf", MIB)])
          await p.findText(p.tp("library.errors.storageFull"))
        },
      },
      {
        id: "drop",
        title: { en: "Drop overlay", zh: "拖放遮罩" },
        play: async (p) => {
          await ready(p)
          await p.step("drag a file over the page", async () => {
            const zone = document.querySelector("[data-drop-zone]")
            if (!zone) throw new Error("no drop zone")
            const data = new DataTransfer()
            data.items.add(file("notes.txt"))
            zone.dispatchEvent(new DragEvent("dragenter", { bubbles: true, cancelable: true, dataTransfer: data }))
          })
          await p.findText(p.t("library.upload.drop"))
        },
      },
      {
        id: "expired",
        title: { en: "Folder upload expired", zh: "文件夹上传已过期" },
        play: async (p) => {
          await ready(p)
          await pick(p, "folder", [folderFile("scans/page-1.png", MIB), folderFile("scans/page-2-expire.png", MIB)])
          await p.findText(p.t("library.errors.expired"))
        },
      },
      {
        id: "toolarge",
        title: { en: "Refused as too large", zh: "因过大被拒绝" },
        play: async (p) => {
          await ready(p)
          await pick(p, "files", [file("camera-roll-toolarge.mov", MIB)])
          await p.findText(p.t("library.errors.fileTooLarge"))
        },
      },
      {
        id: "itemsfull",
        title: { en: "Too many items", zh: "条目过多" },
        presets: ["itemsfull"],
        play: async (p) => {
          await ready(p)
          await pick(p, "files", [file("report.pdf", MIB)])
          await p.findText(p.t("library.errors.tooManyItems"))
        },
      },
      {
        id: "moreproblems",
        title: { en: "More refusals before upload", zh: "更多上传前的拒绝" },
        play: async (p) => {
          await ready(p)
          // Files picked without a folder of their own: the folder's name is empty.
          await pick(p, "folder", [folderFile("loose.txt")])
          await pick(p, "folder", [folderFile("\ud800scans/page.png")])
          await pick(p, "folder", [
            folderFile("odd/a//b.txt"),
            folderFile("odd/\ud800c.txt"),
            folderFile(`odd/${`${"d".repeat(200)}/`.repeat(6)}deep.txt`),
          ])
          await pick(p, "files", [file(`${"n".repeat(260)}.txt`)])
          await p.until("four rejected uploads", () => p.all("alert").length >= 4)
        },
      },
      {
        id: "dropped",
        title: { en: "Dropped with problems", zh: "拖入的内容有问题" },
        play: async (p) => {
          await ready(p)
          await drop(p, [
            droppedDirectory("empty-dir", []),
            droppedDirectory("huge-dir", Array.from({ length: 10_001 }, (_, i) => droppedFile(`f-${i}.txt`))),
            ...Array.from({ length: 7 }, (_, i) => droppedFile(`locked-${i + 1}.pdf`, true)),
          ])
          await p.until("two rejected uploads", () => p.all("alert").length >= 2)
          // The files skipped are named in the notice's details.
          const center = await noticeDetails(p, p.tp("library.upload.skipped", {}, { count: 7 }))
          await p.findText(p.tp("library.upload.skippedMore", {}, { count: 2 }), { within: center })
        },
      },
      {
        id: "dropfailed",
        title: { en: "Drop not readable", zh: "拖入的内容无法读取" },
        play: async (p) => {
          await ready(p)
          await drop(p, [droppedDirectory("vanished", [], true)])
          await p.findText(p.t("library.upload.readFailed"))
        },
      },
      {
        id: "emptyfolder",
        title: { en: "Empty folder chosen", zh: "选择了空文件夹" },
        play: async (p) => {
          await ready(p)
          await pick(p, "folder", [])
          await p.findText(p.t("library.upload.emptyFolder"))
        },
      },
    ],
  },
  {
    id: "library.folder",
    category: "library",
    title: { en: "Library folder", zh: "资料空间文件夹" },
    route: "/library/items/lib_archive?dir=docs/design/diagrams",
    keys: [
      "library.folder.breadcrumb",
      "library.folder.actions",
      "library.folder.tree",
      "library.folder.expandDirectory",
      "library.folder.collapseDirectory",
      "library.items.fileCount_other",
      "library.items.downloadNamed",
      "library.items.download",
      "library.items.downloadZip",
      "library.items.rename",
      "library.items.renameFolder",
      "library.items.delete",
      "library.items.deleteFolderBody_other",
      "library.folder.notFound",
      "library.folder.backToLibrary",
      "library.folder.directoryNotFound",
      "library.folder.openTop",
      "library.items.loadMore",
      "library.items.source.session",
    ],
    subStates: [
      { id: "top", title: { en: "Folder top", zh: "文件夹顶层" }, route: "/library/items/lib_archive" },
      { id: "icons", title: { en: "150 entries", zh: "150 个条目" }, route: "/library/items/lib_archive?dir=assets/icons" },
      {
        id: "menu",
        title: { en: "Folder menu", zh: "文件夹菜单" },
        play: async (p) => {
          await p.click("button", p.t("library.folder.actions"))
          await p.find("menu")
        },
      },
      {
        id: "rename",
        title: { en: "Rename the folder", zh: "重命名文件夹" },
        play: async (p) => {
          await p.click("button", p.t("library.folder.actions"))
          await p.click("menuitem", p.t("library.items.rename"))
          await p.find("dialog", p.t("library.items.renameFolder"))
        },
      },
      {
        id: "delete",
        title: { en: "Delete the folder", zh: "删除文件夹" },
        play: async (p) => {
          await p.click("button", p.t("library.folder.actions"))
          await p.click("menuitem", p.t("library.items.delete"))
          await p.find("dialog", p.t("library.items.deleteTitle", { name: "project-archive" }))
        },
      },
      { id: "notfound", title: { en: "Not in the Library", zh: "不在资料空间中" }, route: "/library/items/nope" },
      { id: "nodir", title: { en: "No such directory", zh: "目录不存在" }, route: "/library/items/lib_archive?dir=nope" },
      {
        id: "paged",
        title: { en: "Over 1000 entries", zh: "超过 1000 个条目" },
        presets: ["manyitems"],
        route: "/library/items/lib_photos?dir=raw",
        play: async (p) => {
          await p.click("button", p.t("library.items.loadMore"))
          await p.findText("IMG_1200.jpg")
        },
      },
      { id: "fromsession", title: { en: "Uploaded by a session", zh: "由会话上传" }, presets: ["manyitems"], route: "/library/items/lib_bench" },
    ],
  },
  {
    id: "library.sessions",
    category: "library",
    title: { en: "Session storage", zh: "会话存储" },
    route: "/library/sessions",
    keys: [
      "library.sessions.note",
      "library.sessions.sizeDetail",
      "library.usage.attachments",
      "library.tabs.sessions",
      "sessionList.rowActions",
      "library.sessions.stage.packed",
      "library.sessions.stage.packedHint",
      "library.sessions.stage.cleared",
      "library.sessions.stage.clearedHint",
      "library.items.loadMore",
      "library.sessions.empty",
    ],
    subStates: [
      {
        id: "packed",
        title: { en: "Packed and paged", zh: "已打包与分页" },
        presets: ["archived"],
        play: async (p) => {
          await p.click("button", p.t("library.items.loadMore"))
          await p.until("the next page", () => p.all("button", p.tp("sessionList.rowActions")).length > 50)
        },
      },
      { id: "empty", title: { en: "No sessions", zh: "没有会话" }, account: "dev" },
      {
        id: "attachments",
        title: { en: "With attachments", zh: "含附件" },
        presets: ["attachments"],
        play: async (p) => {
          await p.findText(p.t("library.usage.attachments"))
          await p.hover("link", /Benchmark the thumbnails/)
        },
      },
      {
        id: "cleared",
        title: { en: "Tool results cleared", zh: "工具结果已清除" },
        presets: ["longtext"],
        play: async (p) => {
          await p.findText(p.t("library.sessions.stage.cleared"))
        },
      },
    ],
  },
  {
    id: "library.preview",
    category: "library",
    title: { en: "Library preview", zh: "资料空间预览" },
    route: "/p/circus/s/web-vite",
    play: async (p) => {
      await open(p, "notes.md")
      await p.find("group", p.t("library.panel.view"))
    },
    keys: [
      "library.ref.open",
      "library.ref.deleted",
      "library.ref.deletedNamed",
      "library.panel.showInLibrary",
      "library.panel.resize",
      "library.panel.view",
      "library.panel.rendered",
      "library.panel.source",
      "library.panel.fit",
      "library.panel.actualSize",
      "library.panel.truncated",
      "library.panel.find",
      "library.panel.findIn",
      "find.count",
      "library.panel.separator",
      "library.panel.back",
      "library.panel.noPreview",
      "library.panel.kind",
      "library.panel.size",
      "library.panel.uploaded",
      "library.items.downloadNamed",
    ],
    subStates: [
      {
        id: "source",
        title: { en: "Markdown source", zh: "Markdown 源码" },
        play: async (p) => {
          await open(p, "notes.md")
          await p.click("button", p.t("library.panel.source"))
        },
      },
      {
        id: "image",
        title: { en: "Image", zh: "图片" },
        play: async (p) => {
          await open(p, "screenshot 2026-11-30.png")
          await p.click("button", p.t("library.panel.actualSize"))
        },
      },
      { id: "svg", title: { en: "SVG as an image", zh: "SVG 图片" }, play: (p) => open(p, "logo.svg") },
      { id: "code", title: { en: "Code in a folder", zh: "文件夹中的代码" }, play: (p) => open(p, "auth.ts") },
      {
        id: "find",
        title: { en: "Finding text, matches marked", zh: "查找文本，标出匹配" },
        play: async (p) => {
          await open(p, "auth.ts")
          await p.until("the file's text", () => !!document.querySelector("[data-code-preview]"))
          const content = document.querySelector<HTMLElement>("[data-tab-panel] [role=tabpanel]:not([hidden])")!
          await p.step("press the find key", async () => {
            const mac = isMacPlatform()
            content.focus()
            content.dispatchEvent(new KeyboardEvent("keydown", { key: "f", code: "KeyF", ctrlKey: !mac, metaKey: mac, bubbles: true, cancelable: true }))
          })
          await p.type("textbox", p.t("library.panel.findIn"), "input")
          await p.until("the matches counted", () => /\d/.test(document.querySelector("[data-find-count] [role=status]")?.textContent ?? ""))
        },
      },
      {
        id: "truncated",
        title: { en: "Cut at 1 MB", zh: "截断到 1 MB" },
        play: async (p) => {
          await open(p, "build.log")
          // The note is the tip after the name.
          const note = p.t("library.panel.truncated")
          await p.click("button", note)
          await p.until("the truncation note", () => document.querySelector("[data-truncated]")?.textContent?.includes(note) ?? false)
        },
      },
      {
        id: "folder",
        title: { en: "Folder listing", zh: "文件夹列表" },
        play: async (p) => {
          await open(p, "project-archive")
          await p.click("button", /^assets/)
          await p.find("button", /^fonts/)
        },
      },
      {
        id: "nopreview",
        title: { en: "File of a folder, no preview", zh: "文件夹中的文件，无法预览" },
        play: async (p) => {
          await open(p, "project-archive")
          await p.click("button", /^assets/)
          await p.click("button", /^fonts/)
          await p.click("button", /^geist-bold\.woff2/)
          await p.find("button", p.t("library.panel.back"))
          await p.findText(p.t("library.panel.noPreview"))
        },
      },
    ],
  },
  {
    id: "library.attachments",
    category: "library",
    title: { en: "Session attachments", zh: "会话附件" },
    presets: ["attachments"],
    route: ATTACHMENTS_ROUTE,
    play: openAttachments,
    keys: [
      "attachments.title",
      "attachments.note",
      "attachments.source.user",
      "attachments.source.model",
      "attachments.versions.count_other",
      "attachments.cleared",
      "attachments.clearedNamed",
      "attachments.save.action",
      "attachments.save.actionNamed",
      "attachments.save.title",
      "attachments.save.description",
      "attachments.save.descriptionVersion",
      "attachments.save.confirm",
      "attachments.save.saved",
      "attachments.missing",
      "attachments.notFound",
      "attachments.empty",
      "session.delivery.transferring",
      "session.attachments.percent",
      "session.attachments.sendWaiting",
      "attachments.versions.of",
      "attachments.versions.choose",
      "attachments.versions.short",
      "session.attachments.label",
      "library.ref.open",
    ],
    subStates: [
      {
        id: "links",
        title: { en: "Links in a reply", zh: "回复中的链接" },
        play: async (p) => {
          await p.send("attachment links")
          await p.findText(p.t("attachments.missing"))
        },
      },
      {
        id: "preview",
        title: { en: "Preview and versions", zh: "预览与版本" },
        play: async (p) => {
          // The second: the reply that links the latest version.
          await p.click("button", p.t("library.ref.open", { name: "report.md" }), { index: 1 })
          await p.click("button", p.t("attachments.versions.choose", { version: 3, latest: 3 }))
          await p.find("menuitemradio", p.part(p.t("attachments.versions.latest", { version: 3 })))
        },
      },
      {
        id: "folder",
        title: { en: "Folder attachment", zh: "文件夹附件" },
        play: async (p) => {
          await openAttachments(p)
          await p.click("button", p.t("library.ref.open", { name: "fixtures" }))
          await p.find("button", /^images/)
        },
      },
      {
        id: "save",
        title: { en: "Save to the Library", zh: "存进资料空间" },
        play: async (p) => {
          await openAttachments(p)
          await p.click("button", p.t("attachments.save.actionNamed", { name: "dashboard.png" }))
          await p.find("dialog", p.t("attachments.save.title"))
          await p.findText(p.t("attachments.save.description"))
        },
      },
      {
        id: "saved",
        title: { en: "Saved", zh: "已保存" },
        play: async (p) => {
          await openAttachments(p)
          await p.click("button", p.t("attachments.save.actionNamed", { name: "report.md" }))
          const dialog = await p.find("dialog", p.t("attachments.save.title"))
          await p.click("button", p.t("attachments.save.confirm"), { within: dialog })
          await p.findText(p.t("attachments.save.saved", { name: "report.md" }))
        },
      },
      {
        id: "gone",
        title: { en: "A file that isn't there", zh: "不存在的文件" },
        play: async (p) => {
          await p.send("attachment links")
          await p.click("button", p.t("library.ref.open", { name: "missing.md" }))
          await p.findText(p.t("attachments.notFound"))
        },
      },
      {
        id: "empty",
        title: { en: "No attachments", zh: "没有附件" },
        route: "/p/circus/s/web-vite",
        play: async (p) => {
          await attachmentsCard(p)
          await p.findText(p.t("attachments.empty"))
        },
      },
      {
        id: "uploading",
        title: { en: "Uploading in the composer", zh: "输入框中上传" },
        play: async (p) => {
          await attachFiles(p, [file("benchmark-input.tar", 48 * MIB), file("notes.md", 4_000)])
          await p.find("progressbar", "benchmark-input.tar")
        },
      },
      {
        id: "transfer",
        title: { en: "Moving to the device", zh: "传到设备" },
        play: async (p) => {
          await attachFiles(p, [file("profile.json", 2_000)])
          await p.until("the attachment uploaded", () => document.querySelector("[data-attachment][data-state=ready]") !== null, 20_000)
          await p.submit("Look at this profile, slow transfer")
          await p.findText(p.t("session.delivery.transferring"), { timeout: 20_000 })
        },
      },
      {
        id: "pending",
        title: { en: "New session's attachments", zh: "新会话的附件" },
        route: "/p/circus/new",
        play: async (p) => {
          await attachFiles(p, [file("brief.md", 2_000)])
          await p.until("the attachment uploaded", () => document.querySelector("[data-attachment][data-state=ready]") !== null, 20_000)
        },
      },
    ],
  },
]
