import { NO_PLAY, type Play } from "../play"
import type { Entry } from "../registry"

import { agentNamed, endsWithState, openAll, productNamed } from "./helpers"

// The session for magic words: idle on devbox, one exchange, nothing pending.
const IDLE = "/p/toolbox/s/golangci-v2"


/** Whether the page shows `text` somewhere (a code block's lines aren't one element's own text). */
const shows = (text: string) => document.body.textContent?.includes(text) ?? false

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
    route: IDLE,
    keys: [
      "session.tool.group_other",
      "session.reasoning.thoughtBriefly",
      "session.reasoning.thinking",
      "session.tool.command",
      "session.tool.output",
      "session.tool.enlarge",
      "session.messageActions.label",
      "common.copy",
      "common.copied",
      "session.messageActions.edit",
      "session.delivery.accepted",
      "session.delivery.tooMany",
      "session.working",
      "session.reasoning.thoughtFor_other",
      "session.viewFull",
      "session.truncated",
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
          await p.click("button", p.t("common.copy"))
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
          await p.findText(p.t("session.delivery.accepted"))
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
      "session.tool.toldAgent",
      "session.turnStopped",
      "session.tool.states.denied",
      "session.tool.single.read",
      "session.tool.single.edit",
      "session.tool.single.write",
      "session.tool.cutOff",
      "session.tool.noResult",
      "session.turnInterrupted",
      "session.tool.outputEnd",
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
        id: "liveOutput",
        title: { en: "A command printing while it runs", zh: "运行中持续输出的命令" },
        route: IDLE,
        play: async (p) => {
          await p.submit("tool output")
          await p.until("the build's last line", () => shows("dist/assets/index-Cq3xv9Zk.css"), 20_000)
        },
      },
      {
        id: "liveOutputCut",
        title: { en: "Only the end of a long output", zh: "只显示长输出的末尾" },
        route: IDLE,
        play: async (p) => {
          await p.submit("tool output long")
          await p.findText(p.t("session.tool.outputEnd"), { timeout: 20_000 })
          await p.until("the tests' last line", () => shows("reconnect_case_120 (0.09s)"), 20_000)
        },
      },
      {
        id: "liveOutputDone",
        title: { en: "The result replacing the live output", zh: "结果取代实时输出" },
        route: IDLE,
        play: async (p) => {
          await p.submit("tool output done")
          await p.find("button", endsWithState(p, "completed"), { timeout: 20_000 })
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
          await p.click("button", p.t("session.tool.toldAgent", agentNamed(p, "claude_code")))
        },
      },
    ],
  },
  {
    id: "chat.approvals",
    category: "chat",
    title: { en: "Approval cards", zh: "审批卡片" },
    route: "/p/circus/s/fix-auth-refresh",
    keys: [
      "session.approval.title",
      "session.approval.approve",
      "session.approval.deny",
      "session.approval.outcome.expired",
      "session.approval.outcome.approved",
      "session.approval.outcome.denied",
      "session.approval.outcome.superseded",
      "session.approval.needsApproval",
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
          // The history filling closes the session, which ends the approval: its
          // card says how it ended, and no button is left to press.
          await p.send("history full")
          await p.findText(p.t("session.readOnly.notice"))
          await p.findText(p.t("session.approval.outcome.expired"))
        },
      },
      {
        id: "approvalWithoutReason",
        title: { en: "Approval without a reason", zh: "未提供原因的审批" },
        route: IDLE,
        play: async (p) => {
          await p.submit("approval without reason")
          await p.findText(p.t("session.approval.needsApproval", { tool: "Bash" }), { timeout: 20_000 })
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
      "session.question.toldAgent",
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
          await p.findText(p.t("session.question.title", { count: 1, ...agentNamed(p, "claude_code") }), { timeout: 20_000 })
        },
      },
      {
        id: "notSent",
        title: { en: "Didn't reach you", zh: "未送达" },
        play: async (p) => {
          await p.send("question unsent")
          await p.click("button", p.t("session.question.toldAgent", agentNamed(p, "claude_code")))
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
    route: IDLE,
    keys: [
      "session.turnFailed",
      "session.turnInterrupted",
      "session.unsaved",
      "session.turnStopped",
      "session.retry",
      "session.continue",
      "session.turnError",
      "session.turnErrorCode.agent_not_installed",
      "session.turnErrorCode.cwd_not_directory",
      "session.turnErrorCode.device_unavailable",
      "session.turnErrorCode.usage_limit",
      "session.turnErrorCode.spend_limit",
      "session.turnErrorCode.rate_limit",
      "session.turnErrorCode.overloaded",
      "session.turnErrorCode.context_window",
      "session.turnErrorCode.unauthorized",
      "session.turnErrorCode.model_not_found",
      "session.turnNotStarted",
      "session.turnNotStartedPlain",
      "session.stepError.approval_request_failed",
      "session.stepError.question_request_failed",
      "session.stepError.event_too_large",
      "session.stepError.model_switch_failed",
      "session.stepError.effort_switch_failed",
      "session.stepError.other",
      "common.detailAfterClause",
      "common.detailAfterSentence",
      "session.codex.retrying",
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
        id: "workerError",
        title: { en: "A turn that couldn't start, its cause named", zh: "无法开始的一轮，说明了原因" },
        play: async (p) => {
          await p.submit("Fix the lint: not installed")
          await p.findText(
            p.t("session.turnNotStarted", { reason: p.t("session.turnErrorCode.agent_not_installed", productNamed(p, "claude_code")) }),
            { timeout: 20_000 },
          )
        },
      },
      {
        id: "codexUsageLimit",
        title: { en: "Codex's usage limit", zh: "Codex 的额度用完" },
        presets: ["codexmain"],
        route: "/p/circus/s/codex-chat",
        play: async (p) => {
          await p.submit("Cap the cache: usage limit")
          await p.findText(p.t("session.turnError", { reason: p.t("session.turnErrorCode.usage_limit") }), { timeout: 20_000 })
        },
      },
      {
        id: "codexRetry",
        title: { en: "An error Codex retries", zh: "Codex 重试的错误" },
        presets: ["codexmain"],
        route: "/p/circus/s/codex-chat",
        play: async (p) => {
          await p.send("Cap the cache: retry error", { timeout: 30_000 })
          await p.findText(p.part(p.t("session.codex.retrying", agentNamed(p, "codex"))))
        },
      },
      {
        id: "causes",
        title: { en: "Every cause a failed or unstarted turn names", zh: "失败或无法开始的回合说明的每种原因" },
        presets: ["turnerrors"],
        route: "/p/circus/s/turn-errors",
        play: NO_PLAY,
        landmark: "session.turnErrorCode.model_not_found",
      },
      {
        id: "stepErrors",
        title: { en: "What failed while a turn went on", zh: "回合继续时失败的事" },
        presets: ["steperrors"],
        route: "/p/circus/s/step-errors",
        play: NO_PLAY,
        landmark: "session.stepError.other",
      },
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
          await p.findText(p.t("session.historyGap", agentNamed(p, "claude_code")))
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
    route: IDLE,
    keys: [
      "code.copy",
      "code.blockNamed",
      "code.untitled",
      "session.tool.enlarge",
      "session.tool.wrapLines",
      "markdown.imageNotAvailable",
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
        id: "codeFences",
        title: { en: "Code fences", zh: "代码块" },
        play: async (p) => {
          await p.send("code fences")
        },
      },
      {
        id: "fencePreview",
        title: { en: "A fence enlarged", zh: "放大查看代码块" },
        play: async (p) => {
          await p.send(MARKDOWN)
          await p.click("button", p.t("session.tool.enlarge", { title: "go" }))
          await p.find("dialog", "go")
        },
      },
      {
        id: "chipOpen",
        title: { en: "Chip opens the panel", zh: "chip 打开面板" },
        play: async (p) => {
          await p.send("library links")
          await p.click("button", p.t("library.ref.open", { name: "notes.md" }))
          await p.find("tab", "notes.md")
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
    title: { en: "Notes to the agent", zh: "写给 agent 的 note" },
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
      await p.click("button", p.t("session.note.historyMissing", agentNamed(p, "claude_code")))
      await p.click("button", p.t("session.note.ledgerProblems", agentNamed(p, "claude_code")))
    },
    subStates: [
      {
        id: "codex",
        title: { en: "A Codex session's note and unsaved text", zh: "Codex 会话的 note 与未保存的文字" },
        presets: ["codexmain"],
        route: "/p/circus/s/codex-chat",
        play: async (p) => {
          // The worker is lost while the reply streams; the next turn tells Codex so first.
          await p.submit("Tighten the cache: worker lost")
          await p.findText(p.t("session.unsaved", agentNamed(p, "codex")), { timeout: 20_000 })
          await p.send("Go on", { timeout: 30_000 })
          await p.click("button", p.t("session.note.previousTurnInterrupted", agentNamed(p, "codex")))
        },
      },
    ],
  },
]
