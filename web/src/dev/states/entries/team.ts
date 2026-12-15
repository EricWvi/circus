import type { Play } from "../play"
import type { Entry } from "../registry"

import { endsWithState, openAll } from "./helpers"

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
    description: {
      en: "brave-otter's conversation: the agent tool cards, the agent_stopped cards (finished, error, setup failed, fast mode off), peer cards, sync notes and issue references.",
      zh: "brave-otter 的对话：agent 工具卡、agent_stopped 卡（完成、出错、准备失败、fast 模式关闭）、peer 卡、同步 note 和 issue 引用。",
    },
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
      "session.agentNote.status.setup_failed",
      "session.agentNote.showResult",
      "session.agentNote.showError",
      "session.fastMode.offReason",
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
      await p.click("button", p.t("session.agentNote.showError"), { index: 0 })
      await p.click("button", p.t("session.agentNote.showError"), { index: 1 })
      await p.hover("link", "#1")
    },
  },
  {
    id: "team.peers",
    category: "team",
    title: { en: "Main sessions talking", zh: "主会话之间的消息" },
    description: {
      en: "quiet-heron's side: the team lookup, a session_send refused by an archived session, sends that start turns and one held by the peer turn limit, a memory merge note and peer cards.",
      zh: "quiet-heron 一侧：查看团队、发给已归档会话被拒、开启回合的发送和被 peer 回合上限扣住的一条、记忆合并 note 和 peer 卡。",
    },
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
    description: {
      en: "A main session's agent count and the list behind it: every agent state, a used-up quota with its reset, the provider of a running agent's lease, Codex marks, a lost thread, fast mode on and off; keen-lark's list has the broken and read-only agents and fast mode paused or not reported yet.",
      zh: "主会话的 agent 计数及其列表：每种 agent 状态、额度用完及其重置时间、运行中 agent 租约的提供方、Codex 标记、线程丢失、fast 模式开和关；keen-lark 的列表里有已损坏和只读的 agent，以及 fast 模式暂停或尚未报告。",
    },
    presets: ["team"],
    route: "/p/circus/s/agent-team",
    keys: [
      "session.agents.count_other",
      "session.agents.listTitle",
      "session.agents.state.running",
      "session.agents.state.idle",
      "session.agents.state.queued",
      "session.agents.state.preparing",
      "session.agents.state.shut_down",
      "session.agents.state.read_only",
      "session.queue.quota_exhausted",
      "session.queue.quotaResetsIn",
      "session.agents.codexMark",
      "session.agents.threadLost",
      "session.agents.fastMark",
      "session.agents.state.broken",
      "session.fastMode.on",
      "session.fastMode.offReason",
      "session.fastMode.off",
      "session.fastMode.cooldown",
      "session.fastMode.cooldownReason",
      "session.fastMode.unreported",
      "models.efforts.high",
    ],
    play: async (p) => {
      await p.click("button", p.t("session.agents.count", { count: 6 }))
      await p.find("dialog", p.t("session.agents.listTitle"))
    },
    subStates: [
      {
        id: "edges",
        title: { en: "Broken, read-only and fast mode paused", zh: "已损坏、只读和 fast 模式暂停" },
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
    description: {
      en: "An agent's own page, one agent per state: its badge and mark, the link to its main session, the notice in place of the composer, its conversation, its menu and a stop.",
      zh: "agent 自己的页面，每种状态一个 agent：徽标与标记、主会话链接、取代输入框的提示、它的对话、它的菜单和停止。",
    },
    presets: ["team"],
    route: "/p/circus/s/agent-docs-sweep",
    keys: [
      "session.agentPage.mark",
      "session.agentPage.codexMark",
      "session.agentPage.onlyMain",
      "session.agentPage.stop",
      "session.agentPage.preparing",
      "session.agentPage.shutDown",
      "session.agentPage.codexThreadLost",
      "session.queue.quota_exhausted",
      "session.queue.quotaResetsIn",
      "session.queue.openProviders",
      "session.fromMainSession",
      "session.turnError",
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
      { id: "preparing", title: { en: "Preparing its worktree", zh: "正在准备工作树" }, route: "/p/circus/s/agent-bench" },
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
    description: {
      en: "thumb-cache's Codex turn with every item type the mock records; its usage line shows with the developer mode switch. thumb-resize's failed turn has the rarer items.",
      zh: "thumb-cache 的 Codex 回合，含 mock 记录的每种条目；它的用量行在开启开发者模式开关时显示。thumb-resize 失败的回合里有较少见的条目。",
    },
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
      "session.codex.retryingNoMessage",
      "session.turnError",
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
          await p.findText(p.t("session.codex.declined"))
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
    description: {
      en: "keen-lark's calls in every form: failed ones, an interrupting send, a stop, a numbered turn read, a call without a name, each session_send outcome, and a running turn whose calls wait for their results; before them, its agents' notes with unusual statuses and fast lines.",
      zh: "keen-lark 各种形态的调用：失败的调用、打断式发送、停止、读取指定回合、缺少名字的调用、session_send 的每种结果，以及调用还在等结果的运行中回合；在这之前是它的 agent 发回的通知，带少见的状态和 fast 行。",
    },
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
      "session.fastMode.cooldownReason",
      "session.fastMode.off",
      "session.fastMode.unknown",
      "session.fastMode.unknownReason",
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
          await p.click("button", p.t("session.agentNote.showError"), { index: 0 })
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
    description: {
      en: "Codex main sessions: swift-kestrel (ask mode) with approved and denied requests and one pending approval of each kind; amber-finch (auto-review mode) with the reviewer's verdicts on tool cards, on closed rows and as notes; bold-marten (full access) with circus's tool cards and Codex's questions, one without options; keen-osprey (full access, running with only async questions pending, so the sidebar shows it running) with Codex's async questions: one answered while its turn ran, and two pending at once, from a turn that ended and from the turn that still runs.",
      zh: "Codex 主会话：swift-kestrel（需要批准模式）里有已批准和已拒绝的请求，以及每种类型各一个待批准请求；amber-finch（替我批准模式）里有审查者在工具卡片上、收起行上和作为提示的结论；bold-marten（完全访问模式）里有 circus 工具卡片和 Codex 的问题，其中一个没有选项；keen-osprey（完全访问模式，正在运行，只有异步提问待回答，所以侧边栏显示为运行中）里有 Codex 的异步提问：一个在一轮运行时已回答，两个同时等待回答，分别来自已结束的一轮和仍在运行的一轮。",
    },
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
      "session.codex.approval.permissionsTitle",
      "session.codex.approval.fileChangeTitle",
      "session.tool.approvedRetried",
      "session.tool.deniedByYou",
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
      "session.question.codexTitle_other",
      "session.question.answerPlaceholder",
      "session.question.asyncRunning",
      "session.question.asyncIdle",
    ],
    play: async (p) => {
      await p.clickAll("button", anyGroup(p))
      await openAll(p, endsWithState(p, "completed", "denied", "approvalResponded"))
      // The pending approvals, after the turns' groups.
      const pending = await p.findText(p.t("session.codex.approval.retryNote"))
      pending.scrollIntoView({ block: "start" })
    },
    subStates: [
      {
        id: "decided",
        title: { en: "Approved and denied requests", zh: "已批准和已拒绝的请求" },
        play: async (p) => {
          const group = await p.click("button", anyGroup(p), { index: 0 })
          await openAll(p, endsWithState(p, "completed", "denied", "approvalResponded"))
          group.scrollIntoView({ block: "start" })
        },
      },
      {
        id: "reviews",
        title: { en: "Auto-review verdicts", zh: "自动审查的结论" },
        route: "/p/circus/s/codex-review",
        play: async (p) => {
          await p.clickAll("button", anyGroup(p))
          await openAll(p, reviewed(p))
          await p.findText(p.t("session.codex.review.noAction"))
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
          const card = await p.findText(p.t("session.question.codexTitle", { count: 2 }), { index: 1 })
          card.scrollIntoView({ block: "center" })
        },
      },
      {
        id: "asyncRunning",
        title: { en: "Two async questions while the turn runs", zh: "一轮运行时的两个异步提问" },
        route: "/p/circus/s/codex-async",
        play: async (p) => {
          // Both cards say the answer reaches the running turn.
          await p.findText(p.t("session.question.asyncRunning"), { index: 1 })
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
          await p.findText(p.t("status.awaiting_answer"))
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
