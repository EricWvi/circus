import type { Play } from "../play"
import type { Entry } from "../registry"

import { panelState } from "../switches"

import { agentNamed, endsWithState, openAll, sidebarState } from "./helpers"

/** Every tool group's header, whatever its count. */
const anyGroup = (p: Play) => p.tp("session.tool.group", {}, { exact: true })

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")

/** Codex item headers that end with an auto-review's verdict. */
const reviewed = (p: Play) =>
  new RegExp(
    `(${["approved", "denied", "timed_out", "aborted"].map((s) => escape(p.t(`session.codex.review.status.${s}`))).join("|")})$`,
  )

export const teamEntries: Entry[] = [
  {
    id: "team.main",
    category: "team",
    title: { en: "Main session with agents", zh: "主会话与 agent" },
    presets: ["team"],
    route: "/p/circus/s/agent-team",
    keys: [
      "session.tool.group_other",
      "session.tool.agent.usage.done",
      "session.tool.agent.create.done",
      "session.tool.agent.list.done",
      "session.tool.agent.readLast.done",
      "session.tool.agent.send.done",
      "session.tool.agent.shutdown.done",
      "session.tool.agent.team.done",
      "session.tool.agent.peerSend.done",
      "session.tool.agent.agent",
      "session.tool.agent.prompt",
      "session.tool.agent.message",
      "session.tool.agent.session",
      "session.tool.team.list",
      "session.tool.team.caller",
      "session.tool.team.withArchived",
      "session.tool.peerSend.to",
      "session.tool.peerSend.starts_turn",
      "session.agentNote.status.completed",
      "session.agentNote.status.error",
      "session.agentNote.status.start_failed",
      "session.agentNote.showResult",
      "session.agentNote.showError",
      "session.agentSpeed.ranReason",
      "session.peerNote.from",
      "session.note.memorySynced",
      "session.note.ledgerSynced",
    ],
    play: async (p) => {
      await p.click("button", p.t("session.tool.group", { count: 9 }))
      await p.click("button", p.part(p.t("session.tool.agent.create.done", { name: "opus-12-review" })))
      await p.click("button", p.part(p.t("session.tool.agent.create.done", { name: "lint-fixer" })))
      await p.click("button", p.t("session.tool.group", { count: 3 }))
      await openAll(p, endsWithState(p, "completed"))
      // A failure's text shows in developer mode only.
      if (panelState().switches.developerMode) {
        await p.click("button", p.t("session.agentNote.showError"), { index: 0 })
        await p.click("button", p.t("session.agentNote.showError"), { index: 1 })
      }
      await p.hover("link", "#1")
    },
  },
  {
    id: "team.peers",
    category: "team",
    title: { en: "Main sessions talking", zh: "主会话之间的消息" },
    presets: ["team"],
    route: "/p/circus/s/team-peer",
    keys: [
      "session.tool.agent.team.done",
      "session.tool.team.list",
      "session.tool.team.caller",
      "session.tool.agent.peerSend.failed",
      "session.tool.peerSend.refused",
      "session.tool.agent.peerSend.done",
      "session.tool.peerSend.starts_turn",
      "session.tool.peerSend.held.peer_turn_limit",
      "session.tool.peerSend.to",
      "session.note.memoryMerged",
      "session.peerNote.from",
    ],
    play: async (p) => {
      await p.click("button", p.t("session.tool.group", { count: 2 }))
      await p.click("button", p.t("session.tool.group", { count: 4 }))
      await openAll(p, endsWithState(p, "completed", "error"))
    },
  },
  {
    id: "team.agentList",
    category: "team",
    title: { en: "Agent list", zh: "Agent 列表" },
    presets: ["team"],
    route: "/p/circus/s/agent-team",
    keys: [
      "session.agents.count_other",
      "session.agents.listTitle",
      "session.agents.state.running",
      "session.agents.state.idle",
      "session.agents.state.queued",
      "session.agents.state.shut_down",
      "session.agents.state.read_only",
      "session.queue.quota_exhausted",
      "session.queue.quotaResetsIn",
      "session.agents.codexMark",
      "session.agents.threadLost",
      "session.agents.state.broken",
      "models.speeds.fast",
      "models.speeds.ultrafast",
      "session.agentSpeed.runs",
      "session.agentSpeed.slower",
      "session.agentSpeed.slowerReason",
      "session.agentSpeed.unreported",
      "models.efforts.high",
    ],
    play: async (p) => {
      await p.click("button", p.t("session.agents.count", { count: 6 }))
      await p.find("dialog", p.t("session.agents.listTitle"))
    },
    subStates: [
      {
        id: "edges",
        title: { en: "Broken, read-only and slower than asked", zh: "已损坏、只读和速度低于所要求的" },
        route: "/p/circus/s/team-calls",
        play: async (p) => {
          await p.click("button", p.t("session.agents.count", { count: 5 }))
          await p.find("dialog", p.t("session.agents.listTitle"))
        },
      },
    ],
  },
  {
    id: "team.agentPages",
    category: "team",
    title: { en: "Agent pages", zh: "Agent 页面" },
    presets: ["team"],
    route: "/p/circus/s/agent-docs-sweep",
    keys: [
      "session.agentPage.mark",
      "session.agentPage.codexMark",
      "session.agentPage.onlyMain",
      "session.agentPage.stop",
      "session.agentPage.shutDown",
      "session.agentPage.codexThreadLost",
      "session.queue.quota_exhausted",
      "session.queue.quotaResetsIn",
      "session.queue.openProviders",
      "session.fromMainSession",
      "session.turnFailed",
      "session.readOnly.shutdownLine",
      "session.agentPage.readOnly",
      "session.broken.title",
      "session.readOnly.line",
      "session.turnStopped",
      "session.agentNote.status.stopped",
      "session.rename",
      "session.delete.menu",
    ],
    subStates: [
      { id: "running", title: { en: "Running, with Stop", zh: "运行中，可停止" }, route: "/p/circus/s/agent-opus-review" },
      { id: "queued", title: { en: "Queued, quota used up", zh: "排队，额度已用完" }, route: "/p/circus/s/agent-e2e-flaky" },
      { id: "shutDown", title: { en: "Shut down", zh: "已关停" }, route: "/p/circus/s/agent-quic" },
      { id: "codex", title: { en: "Codex agent", zh: "Codex agent" }, route: "/p/circus/s/agent-thumb-cache" },
      { id: "codexLost", title: { en: "Codex thread lost", zh: "Codex 线程丢失" }, route: "/p/circus/s/agent-codex-legacy" },
      { id: "broken", title: { en: "Broken", zh: "已损坏" }, route: "/p/circus/s/agent-migration-review" },
      { id: "historyFull", title: { en: "History full", zh: "历史已满" }, route: "/p/circus/s/agent-log-scan" },
      {
        id: "menu",
        title: { en: "Agent menu: Rename and Delete only", zh: "Agent 菜单：只有重命名和删除" },
        play: async (p) => {
          await p.click("button", p.t("session.actions"))
          await p.find("menu")
        },
      },
      {
        id: "stopped",
        title: { en: "Stopped, with its note to the main session", zh: "被停止，以及发给主会话的通知" },
        route: "/p/circus/s/agent-opus-review",
        play: async (p) => {
          await p.click("button", p.t("session.agentPage.stop"))
          await p.findText(p.t("session.turnStopped"))
          await p.navigate("/p/circus/s/agent-team")
          await p.findText(p.t("session.agentNote.status.stopped"), { timeout: 20_000 })
        },
      },
    ],
  },
  {
    id: "team.codex",
    category: "team",
    title: { en: "Codex agent items", zh: "Codex agent 的条目" },
    presets: ["team"],
    route: "/p/circus/s/agent-thumb-cache",
    keys: [
      "session.fromMainSession",
      "session.reasoning.thoughtBriefly",
      "session.codex.plan",
      "session.codex.command.cwd",
      "session.codex.command.exitCode",
      "session.codex.command.duration",
      "session.codex.webSearch.search",
      "session.codex.fileChange.title_other",
      "session.codex.fileChange.kinds.add",
      "session.codex.fileChange.kinds.update",
      "session.codex.fileChange.kinds.delete",
      "session.codex.fileChange.one",
      "session.codex.retrying",
      "session.codex.unknown",
      "session.compaction.done",
      "session.readOnly.codexThreadLostLine",
      "session.codex.declined",
      "session.codex.webSearch.openPage",
      "session.codex.webSearch.findInPage",
      "session.codex.webSearch.searchNoQuery",
      "session.codex.fileChange.failed",
      "session.codex.fileChange.movedTo",
      "session.codex.fileChange.noDiff",
      "session.turnFailed",
    ],
    play: async (p) => {
      await p.clickAll("button", anyGroup(p))
      await openAll(p, endsWithState(p, "completed", "error"))
    },
    subStates: [
      {
        id: "failedTurn",
        title: { en: "Declined, failed and moved items, a failed turn", zh: "被拒、失败和移动的条目，失败的回合" },
        route: "/p/circus/s/agent-thumb-resize",
        play: async (p) => {
          await p.clickAll("button", anyGroup(p))
          await openAll(p, endsWithState(p, "completed", "error"))
          await p.click("button", p.part("rm -rf internal/thumbs/testdata/large"))
          await p.findText(p.t("session.codex.declined", agentNamed(p, "codex")))
        },
      },
      {
        id: "threadLost",
        title: { en: "Thread lost", zh: "线程丢失" },
        route: "/p/circus/s/agent-codex-legacy",
        play: async (p) => {
          await p.clickAll("button", anyGroup(p))
        },
      },
    ],
  },
  {
    id: "team.calls",
    category: "team",
    title: { en: "Agent and session tool calls", zh: "Agent 与会话工具调用" },
    presets: ["team"],
    route: "/p/circus/s/team-calls",
    keys: [
      "session.tool.agent.create.failed",
      "session.tool.agent.send.failed",
      "session.tool.agent.stop.failed",
      "session.tool.agent.shutdown.failed",
      "session.tool.agent.read.failed",
      "session.tool.agent.list.failed",
      "session.tool.agent.usage.failed",
      "session.tool.agent.team.failed",
      "session.tool.agent.sendInterrupt.done",
      "session.tool.agent.stop.done",
      "session.tool.agent.read.done",
      "session.tool.agent.create.done",
      "session.tool.agent.peerSend.done",
      "session.tool.agent.peerSend.unknown",
      "session.tool.peerSend.running_turn",
      "session.tool.peerSend.sent",
      "session.tool.peerSend.held.earlier_inputs",
      "session.tool.peerSend.held.target_state",
      "session.tool.peerSend.held.unknown",
      "session.tool.peerSend.delivery_unknown",
      "session.tool.agent.create.running",
      "session.tool.agent.peerSend.running",
      "session.tool.states.running",
      "session.tool.error",
      "session.agentNote.status.interrupted",
      "session.agentNote.status.unknown",
      "session.agentSpeed.ran",
      "session.agentSpeed.ranReason",
    ],
    play: async (p) => {
      await p.clickAll("button", anyGroup(p))
      await openAll(p, endsWithState(p, "completed", "error", "running"))
    },
    subStates: [
      {
        id: "notes",
        title: { en: "Its agents' notes", zh: "它的 agent 发回的通知" },
        play: async (p) => {
          if (panelState().switches.developerMode) await p.click("button", p.t("session.agentNote.showError"), { index: 0 })
          const last = await p.findText(p.t("session.agentNote.status.unknown"))
          last.scrollIntoView({ block: "center" })
        },
      },
      {
        id: "running",
        title: { en: "Calls waiting for their results", zh: "等待结果的调用" },
        play: async (p) => {
          await p.clickAll("button", anyGroup(p))
          const running = await p.find("button", p.part(p.t("session.tool.agent.create.running", { name: "lease-fuzz" })))
          if (running.getAttribute("aria-expanded") === "false") await p.clickOn(running, "open the running call")
          await p.findText(p.part(p.t("session.tool.agent.peerSend.running", { name: "quiet-heron" })))
          running.scrollIntoView({ block: "start" })
        },
      },
    ],
  },
  {
    id: "team.codexMain",
    category: "team",
    title: { en: "Codex main sessions", zh: "Codex 主会话" },
    presets: ["codexmain"],
    route: "/p/circus/s/codex-ask",
    keys: [
      "session.codex.approval.command",
      "session.codex.approval.fileChange",
      "session.codex.approval.permissions",
      "session.codex.approval.noReason",
      "session.codex.approval.retryNote",
      "session.codex.approval.files",
      "session.codex.approval.permissionsLabel",
      "session.approval.outcome.approved",
      "session.approval.outcome.denied",
      "session.approval.outcome.superseded",
      "session.codex.review.status.in_progress",
      "session.codex.review.status.approved",
      "session.codex.review.status.denied",
      "session.codex.review.status.timed_out",
      "session.codex.review.status.aborted",
      "session.codex.review.status.unknown",
      "session.codex.review.risk.low",
      "session.codex.review.risk.medium",
      "session.codex.review.risk.high",
      "session.codex.review.risk.critical",
      "session.codex.review.rationale",
      "session.codex.review.command",
      "session.codex.review.applyPatch",
      "session.codex.review.networkAccess",
      "session.codex.review.mcpToolCall",
      "session.codex.review.requestPermissions",
      "session.codex.review.noAction",
      "session.question.title_other",
      "session.question.answerPlaceholder",
      "session.question.asyncRunning",
      "session.question.asyncIdle",
    ],
    play: async (p) => {
      // The pending approvals, after the decided ones.
      const pending = await p.findText(p.t("session.codex.approval.retryNote", agentNamed(p, "codex")))
      pending.scrollIntoView({ block: "start" })
    },
    subStates: [
      {
        id: "decided",
        title: { en: "Approved, denied and pushed-out requests", zh: "已批准、已拒绝和被挤出的请求" },
        play: async (p) => {
          await p.findText(p.t("session.approval.outcome.denied"))
          await p.findText(p.t("session.approval.outcome.superseded"))
          const approved = await p.findText(p.t("session.approval.outcome.approved"))
          approved.closest("[data-approval]")!.scrollIntoView({ block: "start" })
        },
      },
      {
        id: "reviews",
        title: { en: "Auto-review verdicts", zh: "自动审查的结论" },
        route: "/p/circus/s/codex-review",
        play: async (p) => {
          await p.clickAll("button", anyGroup(p))
          await openAll(p, reviewed(p))
          await p.findText(p.t("session.codex.review.noAction", agentNamed(p, "codex")))
        },
      },
      {
        id: "reviewRows",
        title: { en: "Auto-review verdicts on closed rows", zh: "收起行上的自动审查结论" },
        route: "/p/circus/s/codex-review",
        play: async (p) => {
          // The last turn's two single reviewed commands, their groups closed.
          const row = await p.find("button", /npm run thumbs:build/)
          await p.find("button", /pkill -f vite/)
          row.scrollIntoView({ block: "center" })
        },
      },
      {
        id: "reviewing",
        title: { en: "Auto-review in progress", zh: "自动审查进行中" },
        route: "/p/circus/s/codex-review",
        play: async (p) => {
          await p.submit("Clear the cache: review approved")
          const reviewing = await p.findText(p.t("session.codex.review.status.in_progress"), { timeout: 20_000 })
          reviewing.scrollIntoView({ block: "center" })
        },
      },
      {
        id: "askLive",
        title: { en: "A file change asked about live", zh: "实时询问的文件修改" },
        play: async (p) => {
          await p.send("Tighten the config: approval files", { timeout: 30_000 })
          // The seeded pending change's card, then the one just asked for.
          const asked = await p.findText(p.t("session.codex.approval.fileChange", { device: "devbox" }), { index: 1 })
          asked.scrollIntoView({ block: "start" })
        },
      },
      {
        id: "questions",
        title: { en: "Codex's questions", zh: "Codex 的问题" },
        route: "/p/circus/s/codex-chat",
        play: async (p) => {
          const card = await p.findText(p.t("session.question.title", { count: 2, ...agentNamed(p, "codex") }), { index: 1 })
          card.scrollIntoView({ block: "center" })
        },
      },
      {
        id: "asyncRunning",
        title: { en: "Two async questions while the turn runs", zh: "一轮运行时的两个异步提问" },
        route: "/p/circus/s/codex-async",
        play: async (p) => {
          // Both cards say the answer reaches the running turn.
          await p.findText(p.t("session.question.asyncRunning", agentNamed(p, "codex")), { index: 1 })
          const first = await p.findText("Adding the log; where it goes is up to you.")
          first.scrollIntoView({ block: "start" })
        },
      },
      {
        id: "asyncAnswered",
        title: { en: "Async questions answered while the turn ran", zh: "一轮运行时已回答的异步提问" },
        route: "/p/circus/s/codex-async",
        play: async (p) => {
          await p.findText(p.t("session.question.answered"))
          // From the message before the answered card, down to the answer and the turn's reply.
          const asked = await p.findText("I'll cap the thumbnail cache; one thing to check with you while I work.")
          asked.scrollIntoView({ block: "start" })
        },
      },
      {
        id: "asyncAfterTurn",
        title: { en: "An async question after its turn ended", zh: "一轮结束后的异步提问" },
        route: "/p/circus/s/codex-async",
        play: async (p) => {
          // Stopping the turn leaves both questions pending: the session needs
          // an answer, and either answer starts the next turn.
          await p.click("button", p.t("session.stop"))
          await p.findText(p.t("session.question.asyncIdle"), { index: 1, timeout: 20_000 })
          await sidebarState(p, "awaiting_answer")
          const first = await p.findText("Adding the log; where it goes is up to you.")
          first.scrollIntoView({ block: "start" })
        },
      },
      {
        id: "asyncLive",
        title: { en: "An async question answered live", zh: "实时回答异步提问" },
        route: "/p/circus/s/codex-chat",
        play: async (p) => {
          // Answered while the turn still runs: Codex takes the answer in that turn.
          await p.submit("Cap the cache: async question text")
          await p.type("textbox", "What should the new setting be called?", "thumbs.max_bytes", { timeout: 20_000 })
          // After the seeded question's card, which stays pending: async questions replace nothing.
          await p.click("button", p.t("session.question.submit"), { index: 1 })
          // The turn went on and its reply took the answer.
          await p.findText("The cache is capped at 64 MiB, and I followed your answer.", { timeout: 30_000 })
          p.all("group", p.t("session.question.yourAnswer")).at(-1)?.scrollIntoView({ block: "center" })
        },
      },
      {
        id: "circusTools",
        title: { en: "circus's tool cards", zh: "circus 工具卡片" },
        route: "/p/circus/s/codex-chat",
        play: async (p) => {
          await p.click("button", anyGroup(p), { index: 0 })
          await openAll(p, endsWithState(p, "completed", "error"))
          const first = await p.find("button", p.part(p.t("session.tool.agent.usage.done")))
          first.scrollIntoView({ block: "start" })
        },
      },
    ],
  },
]
