import { NO_PLAY, type Play } from "../play"
import type { Entry } from "../registry"

import { endsWithState, openAll } from "./helpers"

// The session for magic words: idle on devbox, one exchange, nothing pending.
const IDLE = "/p/toolbox/s/golangci-v2"


/** Asks the two demo questions and waits for their card. */
async function ask(p: Play) {
  await p.submit("question")
  const dismiss = await p.find("button", p.t("session.question.dismiss"), { timeout: 20_000 })
  // The card waits until the questions have reached this view.
  await p.until("the questions to be ready", () => !(dismiss as HTMLButtonElement).disabled)
}

/** The Markdown showcase word (session-words.ts) and its reply's last line. */
const MARKDOWN = "markdown"

export const chatEntries: Entry[] = [
  {
    id: "chat.messages",
    category: "chat",
    title: { en: "Messages and thinking", zh: "消息与思考" },
    description: {
      en: "User bubbles, assistant text, message actions, thinking, a narration summary and tool groups; usage and keepalive lines show with the developer mode switch.",
      zh: "用户气泡、助手文本、消息操作、思考块、叙述摘要和工具组；用量和保活行在开启开发者模式开关时显示。",
    },
    route: IDLE,
    keys: [
      "session.tool.group_other",
      "session.reasoning.thoughtBriefly",
      "session.reasoning.thinking",
      "session.tool.command",
      "session.tool.output",
      "session.tool.enlarge",
      "session.messageActions.label",
      "session.messageActions.copy",
      "session.messageActions.copied",
      "session.messageActions.edit",
      "session.delivery.accepted",
      "session.delivery.tooMany",
      "session.working",
      "session.reasoning.thoughtFor_other",
      "session.viewFull",
      "session.truncated",
      "session.delivery.notKept",
    ],
    play: async (p) => {
      await p.send("look around")
      await p.click("button", p.t("session.tool.group", { count: 2 }))
      await p.click("button", p.t("session.reasoning.thoughtBriefly"))
      await p.click("button", "Show the recent commits")
    },
    subStates: [
      {
        id: "copied",
        title: { en: "Copy and Edit", zh: "复制与编辑" },
        play: async (p) => {
          await p.hover("button", p.t("session.messageActions.edit"))
          await p.click("button", p.t("session.messageActions.copy"))
        },
      },
      {
        id: "queued",
        title: { en: "Delivered, not yet taken", zh: "已送达、未开始" },
        presets: ["queue"],
        route: "/p/circus/s/queue-full",
        play: NO_PLAY,
      },
      {
        id: "thoughtFor",
        title: { en: "Thought for 12 seconds", zh: "思考了 12 秒" },
        play: async (p) => {
          await p.send("think it over")
          await p.click("button", p.t("session.reasoning.thoughtFor", { count: 12 }))
        },
      },
      {
        id: "viewFull",
        title: { en: "History full: not kept", zh: "历史已满：不再保留" },
        presets: ["viewfull"],
        route: "/p/circus/s/view-full",
        play: async (p) => {
          await p.findText(p.t("session.truncated"))
          await p.findText(p.t("session.viewFull"))
          await p.submit("And the next steps?")
          await p.findText(p.t("session.delivery.notKept"))
        },
      },
      {
        id: "tooMany",
        title: { en: "Too many waiting", zh: "等待的消息过多" },
        presets: ["queue"],
        route: "/p/circus/s/queue-full",
        play: async (p) => {
          for (let i = 0; i < 32 && !p.has("button", p.t("session.retry")); i++) await p.submit(`more ${i + 1}`)
          await p.findText(p.t("session.delivery.tooMany"))
        },
      },
    ],
  },
  {
    id: "chat.tools",
    category: "chat",
    title: { en: "Tool cards", zh: "工具卡片" },
    description: {
      en: "Bash, Read (text and image), Edit, Write and a failed call as a remote session ran them, long output, an omitted image and a generic card with an image; sub-states show every native tool, single-call labels, a running call, one cut off and one without a result.",
      zh: "远程会话里的 Bash、Read（文本和图片）、Edit、Write 和失败的调用，另有长输出、过大图片和带图片的通用卡；子状态展示全部原生工具、单个调用的标签、运行中的调用、被中断的调用和没有结果的调用。",
    },
    presets: ["remote"],
    route: "/p/circus/s/remote-importer",
    keys: [
      "session.tool.group_other",
      "session.tool.states.completed",
      "session.tool.states.error",
      "session.tool.states.running",
      "session.tool.error",
      "session.tool.command",
      "session.tool.output",
      "session.tool.workingDirectory",
      "session.tool.parameters",
      "session.tool.result",
      "session.tool.imageOmitted",
      "session.tool.enlarge",
      "session.tool.wrapLines",
      "session.tool.states.interrupted",
      "session.tool.stoppedByUser",
      "session.tool.toldClaude",
      "session.turnStopped",
      "session.tool.states.denied",
      "session.tool.single.read",
      "session.tool.single.edit",
      "session.tool.single.write",
      "session.tool.cutOff",
      "session.tool.noResult",
      "session.turnInterrupted",
    ],
    play: async (p) => {
      await p.send("run the tests")
      await p.send("large image")
      await p.click("button", p.t("session.tool.group", { count: 6 }))
      await p.click("button", p.t("session.tool.group", { count: 2 }))
      await p.click("button", p.part("go test -v ./internal/..."))
      await openAll(p, endsWithState(p, "completed", "error"))
    },
    subStates: [
      {
        id: "allTools",
        title: { en: "Every native tool", zh: "全部原生工具" },
        route: IDLE,
        play: async (p) => {
          await p.send("all tools", { timeout: 60_000 })
          await p.click("button", p.t("session.tool.group", { count: 12 }))
          await openAll(p, endsWithState(p, "completed", "error", "denied"))
        },
      },
      {
        id: "running",
        title: { en: "A call still running", zh: "仍在运行的调用" },
        route: IDLE,
        play: async (p) => {
          await p.submit("tool running")
          await p.click("button", endsWithState(p, "running"), { timeout: 20_000 })
        },
      },
      {
        id: "cutOff",
        title: { en: "Cut off by a lost worker", zh: "工作节点丢失而中断" },
        route: IDLE,
        play: async (p) => {
          await p.submit("tool cut off")
          await p.findText(p.t("session.turnInterrupted"), { timeout: 20_000 })
          await p.click("button", "Migrate every store")
          await p.findText(p.t("session.tool.cutOff"))
        },
      },
      {
        id: "noResult",
        title: { en: "Turn ended without the result", zh: "回合结束时没有结果" },
        route: IDLE,
        play: async (p) => {
          await p.send("tool no result")
          await p.click("button", "Show the build log")
          await p.findText(p.t("session.tool.noResult"))
        },
      },
      {
        id: "enlarge",
        title: { en: "Output preview dialog", zh: "输出预览对话框" },
        play: async (p) => {
          await p.send("run the tests")
          await p.click("button", p.part("go test -v ./internal/..."))
          await p.click("button", p.t("session.tool.enlarge", { title: p.t("session.tool.output") }))
          await p.click("switch", p.t("session.tool.wrapLines"))
        },
      },
      {
        id: "interrupted",
        title: { en: "Call stopped by the user", zh: "用户停止的调用" },
        route: "/p/palace/s/palace-new",
        play: async (p) => {
          await p.click("button", p.part("go test ./..."))
          await p.click("button", p.t("session.tool.toldClaude"))
        },
      },
    ],
  },
  {
    id: "chat.approvals",
    category: "chat",
    title: { en: "Approval cards", zh: "审批卡片" },
    description: {
      en: "A pending Bash approval and what becomes of it, and the Library upload approval. Decided, each stays its approval card in place and says how it ended: approved once for a retry, denied, or pushed out by newer requests.",
      zh: "待审批的 Bash 请求及其结局，以及上传到资料空间的审批。处理之后仍是原地的审批卡，并写明结果：已批准一次并重试、已拒绝，或被更新的请求挤出。",
    },
    route: "/p/circus/s/fix-auth-refresh",
    keys: [
      "session.approval.title",
      "session.approval.approve",
      "session.approval.deny",
      "session.approval.sessionReadOnly",
      "session.approval.outcome.approved",
      "session.approval.outcome.denied",
      "session.approval.outcome.superseded",
      "session.readOnly.line",
      "session.approval.upload.title",
      "session.approval.upload.path",
      "session.approval.upload.kind",
      "session.approval.upload.files",
      "session.approval.upload.size",
      "session.approval.upload.name",
      "session.approval.upload.note",
      "library.ref.open",
      "session.approval.modeDenied",
      "library.items.folder",
    ],
    subStates: [
      {
        id: "approved",
        title: { en: "Approved", zh: "已批准" },
        play: async (p) => {
          await p.click("button", p.t("session.approval.approve"))
          await p.findText(p.part("Pushed. The branch is on the remote now."), { timeout: 20_000 })
          await p.findText(p.t("session.approval.outcome.approved"))
        },
      },
      {
        id: "denied",
        title: { en: "Denied", zh: "已拒绝" },
        play: async (p) => {
          await p.click("button", p.t("session.approval.deny"))
          await p.findText(p.t("session.approval.outcome.denied"))
        },
      },
      {
        id: "decided",
        title: { en: "Approved, denied and pushed out", zh: "已批准、已拒绝和被挤出" },
        presets: ["approvals"],
        route: "/p/circus/s/approvals-demo",
        play: async (p) => {
          await p.findText(p.t("session.approval.outcome.denied"))
          await p.findText(p.t("session.approval.outcome.superseded"))
          const approved = await p.findText(p.t("session.approval.outcome.approved"))
          approved.closest("[data-approval]")!.scrollIntoView({ block: "start" })
        },
      },
      {
        id: "readOnly",
        title: { en: "History full", zh: "历史已满" },
        play: async (p) => {
          await p.send("history full")
          await p.hover("button", p.t("session.approval.approve"))
        },
      },
      {
        id: "upload",
        title: { en: "Library upload", zh: "上传到资料空间" },
        route: IDLE,
        play: async (p) => {
          await p.submit("library upload")
          await p.find("button", p.t("session.approval.approve"), { timeout: 20_000 })
        },
      },
      {
        id: "uploadApproved",
        title: { en: "Upload approved", zh: "上传已批准" },
        route: IDLE,
        play: async (p) => {
          await p.submit("library upload")
          await p.click("button", p.t("session.approval.approve"), { timeout: 20_000 })
          await p.findText(p.part("Uploaded the report to your Library"), { timeout: 20_000 })
        },
      },
      {
        id: "modeDenied",
        title: { en: "Asked by the permission mode", zh: "权限模式要求审批" },
        route: IDLE,
        play: async (p) => {
          await p.submit("mode denied")
          await p.findText(p.t("session.approval.modeDenied", { tool: "Bash" }), { timeout: 20_000 })
        },
      },
      {
        id: "uploadFolder",
        title: { en: "Folder upload", zh: "上传文件夹" },
        route: IDLE,
        play: async (p) => {
          await p.submit("library upload folder")
          await p.find("button", p.t("session.approval.approve"), { timeout: 20_000 })
        },
      },
      {
        id: "remote",
        title: { en: "Remote mode approval", zh: "远程模式审批" },
        presets: ["remote"],
        route: "/p/circus/s/remote-importer",
      },
    ],
  },
  {
    id: "chat.questions",
    category: "chat",
    title: { en: "Question cards", zh: "问题卡片" },
    description: {
      en: "Claude's two questions (single choice with previews, multiple choice, your own answer) and every way they end.",
      zh: "Claude 的两个提问（带预览的单选、多选、自填答案）及其各种结局。",
    },
    route: IDLE,
    keys: [
      "session.question.title_other",
      "session.question.chooseAny",
      "session.question.other",
      "session.question.otherPlaceholder",
      "session.question.otherFor",
      "session.question.preview",
      "session.question.dismiss",
      "session.question.submit",
      "session.question.unanswered",
      "session.question.answered",
      "session.question.yourAnswer",
      "session.question.dismissed",
      "session.question.superseded",
      "session.question.expired",
      "session.question.otherTooLong",
      "session.question.title_one",
      "session.question.notSent",
      "session.question.toldClaude",
      "session.question.unshowable",
    ],
    play: async (p) => {
      await ask(p)
      await p.click("radio", p.part("Tabs"))
    },
    subStates: [
      {
        id: "answered",
        title: { en: "Answered", zh: "已回答" },
        play: async (p) => {
          await ask(p)
          await p.click("radio", p.part("Tabs"))
          await p.click("checkbox", p.part("Unit tests"))
          await p.click("button", p.t("session.question.submit"))
          await p.findText(p.part("Thanks, I'll go with your answers."), { timeout: 20_000 })
        },
      },
      {
        id: "dismissed",
        title: { en: "Dismissed", zh: "已忽略" },
        play: async (p) => {
          await ask(p)
          await p.click("button", p.t("session.question.dismiss"))
          await p.findText(p.t("session.question.dismissed"))
        },
      },
      {
        id: "superseded",
        title: { en: "Replaced by a newer question", zh: "被新问题取代" },
        play: async (p) => {
          await ask(p)
          await p.submit("question")
          await p.findText(p.t("session.question.superseded"), { timeout: 20_000 })
        },
      },
      {
        id: "expired",
        title: { en: "Ended by a full history", zh: "历史已满而结束" },
        play: async (p) => {
          await ask(p)
          await p.submit("history full")
          await p.findText(p.t("session.question.expired"), { timeout: 20_000 })
        },
      },
      {
        id: "one",
        title: { en: "One question", zh: "只有一个问题" },
        play: async (p) => {
          await p.submit("question one")
          await p.findText(p.t("session.question.title", { count: 1 }), { timeout: 20_000 })
        },
      },
      {
        id: "notSent",
        title: { en: "Didn't reach you", zh: "未送达" },
        play: async (p) => {
          await p.send("question unsent")
          await p.click("button", p.t("session.question.toldClaude"))
        },
      },
      {
        id: "unshowable",
        title: { en: "Can't be shown", zh: "无法显示" },
        play: async (p) => {
          await p.submit("question unshowable")
          await p.findText(p.t("session.question.unshowable"), { timeout: 20_000 })
        },
      },
      {
        id: "tooLong",
        title: { en: "Own answer too long", zh: "自填答案过长" },
        play: async (p) => {
          await ask(p)
          await p.type("textbox", p.t("session.question.otherFor", { question: "Which layout should the settings page use?" }), "x".repeat(4100))
          await p.findText(p.t("session.question.otherTooLong"))
        },
      },
    ],
  },
  {
    id: "chat.turns",
    category: "chat",
    title: { en: "Turn boundaries", zh: "回合边界" },
    description: {
      en: "How turns end: a CLI error, read-only from a full history, a stop while text streams, an interruption with Retry and Continue, a broken turn and its history gap, Ledger rows.",
      zh: "回合的各种结束方式：CLI 错误、历史已满转只读、流式输出时停止、可重试或继续的中断、损坏的回合和历史缺口、Ledger 行。",
    },
    route: IDLE,
    keys: [
      "session.turnFailed",
      "session.readOnly.line",
      "session.turnInterrupted",
      "session.unsaved",
      "session.turnStopped",
      "session.retry",
      "session.continue",
      "session.turnError",
      "session.historyGap",
      "session.ledgerMerged",
      "session.ledgerDiscarded",
    ],
    play: async (p) => {
      await p.send("401")
      await p.send("history full")
    },
    subStates: [
      {
        id: "stopped",
        title: { en: "Stopped while streaming", zh: "流式输出时停止" },
        play: async (p) => {
          await p.submit("Show me the working tree")
          await p.findText(p.part("Let me look"), { timeout: 20_000 })
          await p.click("button", p.t("session.stop"))
          await p.findText(p.t("session.turnStopped"))
        },
      },
      {
        id: "interrupted",
        title: { en: "Interrupted, can retry", zh: "中断，可重试" },
        route: "/p/toolbox/s/dotfiles-go",
        play: NO_PLAY,
      },
      {
        id: "broken",
        title: { en: "Broken turn and history gap", zh: "损坏的回合与历史缺口" },
        route: "/p/palace/s/libvips",
        play: async (p) => {
          await p.click("button", p.t("session.broken.continueWithout"))
          await p.click("button", p.t("session.broken.confirm"), { within: await p.find("dialog", p.t("session.broken.confirmTitle")) })
          await p.findText(p.t("session.historyGap"))
        },
      },
      {
        id: "ledgerMerged",
        title: { en: "Ledger merged", zh: "Ledger 已合并" },
        route: "/p/circus/s/web-vite",
        play: async (p) => {
          await p.click("button", p.tp("sessionLedger.entryLabel"))
          await p.click("button", p.t("sessionLedger.merge.button"))
          await p.findText(p.part(p.t("session.ledgerMerged").trim()), { timeout: 20_000 })
          await p.press("Escape")
        },
      },
      {
        id: "ledgerDiscarded",
        title: { en: "Ledger discarded", zh: "Ledger 已丢弃" },
        route: "/p/circus/s/web-vite",
        play: async (p) => {
          await p.send("discard")
          await p.findText(p.tp("session.ledgerDiscarded"), { timeout: 20_000 })
        },
      },
    ],
  },
  {
    id: "chat.notices",
    category: "chat",
    title: { en: "SDK notices", zh: "SDK 通知" },
    description: {
      en: "The SDK notices: API retries, a manual compaction, the five-hour warning and limit, a refusal, a model switch and a decline; sub-states show each retry reason, the other limit windows, automatic compactions and refusals without names.",
      zh: "SDK 通知：API 重试、手动压缩、5 小时额度警告和已达上限、拒答、换模型和拒绝；子状态展示每种重试原因、其他额度窗口、自动压缩和无名称的拒答。",
    },
    route: IDLE,
    keys: [
      "session.compaction.doneManualTokens",
      "session.rateLimit.warning",
      "session.rateLimit.window.five_hour",
      "session.rateLimit.rejected",
      "session.refusal.switched",
      "session.refusal.declined",
      "session.activity.retry.overloaded",
      "session.activity.httpStatus",
      "session.activity.compacting",
      "session.activity.retry.rate_limit",
      "session.activity.retry.server_error",
      "session.activity.retry.other",
      "session.rateLimit.window.seven_day",
      "session.rateLimit.window.seven_day_opus",
      "session.rateLimit.rejectedNoTime",
      "session.rateLimit.rejectedUnnamed",
      "session.rateLimit.warningNoPercent",
      "session.rateLimit.windowInSentence.seven_day_sonnet",
      "session.rateLimit.warningUnnamed",
      "session.rateLimit.warningUnnamedNoPercent",
      "session.compaction.doneTokens",
      "session.compaction.doneBefore",
      "session.compaction.doneManualBefore",
      "session.compaction.doneManual",
      "session.refusal.oneResponse",
      "session.refusal.switchedNoCategory",
      "session.refusal.switchedUnnamed",
      "session.refusal.declinedNoCategory",
      "session.refusal.declinedUnnamed",
    ],
    play: async (p) => {
      for (const word of ["retry", "compact", "ratewarn", "ratelimit", "refusal", "fallback", "declined"]) await p.send(word)
      await p.click("button", p.tp("session.compaction.doneManualTokens"))
    },
    subStates: [
      {
        id: "retrying",
        title: { en: "Retrying the API", zh: "API 重试中" },
        play: async (p) => {
          await p.submit("retry")
          await p.findText(p.tp("session.activity.retry.overloaded"), { timeout: 20_000 })
        },
      },
      ...(
        [
          ["retry429", "rate_limit", "429", { en: "Retrying: rate limited", zh: "重试中：限流" }],
          ["retry500", "server_error", "500", { en: "Retrying: server error", zh: "重试中：服务器错误" }],
          ["retryOther", "other", "other", { en: "Retrying: other reason", zh: "重试中：其他原因" }],
        ] as const
      ).map(([id, reason, word, title]) => ({
        id,
        title,
        play: async (p: Play) => {
          await p.submit(`retry ${word}`)
          await p.findText(p.tp(`session.activity.retry.${reason}`), { timeout: 20_000 })
        },
      })),
      {
        id: "windows",
        title: { en: "Other limit windows", zh: "其他额度窗口" },
        play: async (p) => {
          for (const word of [
            "ratelimit weekly",
            "ratelimit opus notime",
            "ratelimit unnamed",
            "ratelimit unnamed notime",
            "ratewarn weekly",
            "ratewarn sonnet nopercent",
            "ratewarn unnamed",
            "ratewarn unnamed nopercent",
          ])
            await p.send(word)
        },
      },
      {
        id: "compactions",
        title: { en: "Compactions: auto and without tokens", zh: "压缩：自动和无 token 数" },
        play: async (p) => {
          for (const word of ["autocompact", "autocompact pre", "compact pre", "compact bare"]) await p.send(word)
        },
      },
      {
        id: "refusals",
        title: { en: "Refusals without names", zh: "无名称的拒答" },
        play: async (p) => {
          for (const word of ["fallback once", "fallback nocategory", "fallback unnamed", "declined nocategory", "declined unnamed"]) {
            await p.send(word)
          }
        },
      },
      {
        id: "compacting",
        title: { en: "Compacting", zh: "压缩中" },
        play: async (p) => {
          await p.submit("compact")
          await p.findText(p.tp("session.activity.compacting"), { timeout: 20_000 })
        },
      },
    ],
  },
  {
    id: "chat.markdown",
    category: "chat",
    title: { en: "Markdown and links", zh: "Markdown 与链接" },
    description: {
      en: "Every kind of Markdown in a reply (the `markdown` word: tables, long code, Mermaid, math, images, raw HTML, links, issue and decision refs), Library chips and long replies.",
      zh: "回复里的各种 Markdown（`markdown` 魔法词：表格、长代码、Mermaid、公式、图片、原始 HTML、链接、issue 和决策引用）、资料空间 chip 和长回复。",
    },
    route: IDLE,
    keys: [
      "markdown.copyCode",
      "markdown.imageNotAvailable",
      "markdown.downloadFile",
      "markdown.copyTable",
      "markdown.downloadTable",
      "markdown.mermaidAriaLabel",
      "markdown.viewFullscreen",
      "markdown.exitFullscreen",
      "markdown.openExternalLink",
      "markdown.externalLinkWarning",
      "markdown.copyLink",
      "markdown.openLink",
      "markdown.copyTableAsCsv",
      "markdown.tableFormatCsv",
      "markdown.tableFormatTsv",
      "markdown.tableFormatMarkdown",
      "markdown.copyTableAsTsv",
      "markdown.copyTableAsMarkdown",
      "library.ref.open",
      "library.ref.deleted",
      "library.ref.deletedNamed",
      "session.scrollToLatest",
    ],
    play: async (p) => {
      await p.send(MARKDOWN)
      await p.send("library links")
    },
    subStates: [
      {
        id: "externalLink",
        title: { en: "Open an external link", zh: "打开外部链接" },
        play: async (p) => {
          await p.send(MARKDOWN)
          await p.click("button", "external link")
          await p.findText(p.t("markdown.openExternalLink"))
        },
      },
      {
        id: "tableMenu",
        title: { en: "Table copy menu", zh: "表格复制菜单" },
        play: async (p) => {
          await p.send(MARKDOWN)
          await p.click("button", p.t("markdown.copyTable"))
          await p.find("button", p.t("markdown.tableFormatCsv"))
        },
      },
      {
        id: "mermaidFullscreen",
        title: { en: "Diagram full screen", zh: "图表全屏" },
        play: async (p) => {
          await p.send(MARKDOWN)
          await p.click("button", p.t("markdown.viewFullscreen"), { timeout: 20_000 })
          await p.find("button", p.t("markdown.exitFullscreen"))
        },
      },
      {
        id: "chipOpen",
        title: { en: "Chip opens the panel", zh: "chip 打开面板" },
        play: async (p) => {
          await p.send("library links")
          await p.click("button", p.t("library.ref.open", { name: "notes.md" }))
        },
      },
      {
        id: "longReplies",
        title: { en: "Long replies", zh: "长回复" },
        presets: ["unread"],
        route: "/p/circus/s/unread-long",
        // The first of its long replies (demo data).
        play: async (p) => {
          await p.find("heading", "Leases")
        },
      },
    ],
  },
  {
    id: "chat.notes",
    category: "chat",
    title: { en: "Notes to Claude", zh: "写给 Claude 的 note" },
    description: {
      en: "Every note the worker and the control plane write for Claude: recovery, background tasks, device calls, Ledger and memory snapshots, an unknown kind, and agent and peer notes not in their usual shape.",
      zh: "工作节点和控制面写给 Claude 的每种 note：恢复、后台任务、设备调用、Ledger 和记忆快照、未知种类，以及格式不符的 agent 和 peer note。",
    },
    presets: ["notes"],
    route: "/p/circus/s/notes-demo",
    keys: [
      "session.note.historyMissing",
      "session.note.previousTurnInterrupted",
      "session.note.recoveredCall",
      "session.note.lostBgtask",
      "session.note.bgtaskStopped",
      "session.note.callNotice",
      "session.note.ledgerProblems",
      "session.note.ledgerMerged",
      "session.note.ledgerDiscarded",
      "session.note.memoryProblems",
      "session.note.memoryDiscarded",
      "session.note.other",
      "session.note.agentStopped",
      "session.peerNote.fromNoUser",
      "session.peerNote.fromUnknown",
    ],
    play: async (p) => {
      await p.click("button", p.t("session.note.historyMissing"))
      await p.click("button", p.t("session.note.ledgerProblems"))
    },
  },
]
