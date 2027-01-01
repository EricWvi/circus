# agent 与 issue

[English](agent-issue.md) | 中文

主会话可以运行 **agent**：有名字的后台会话，领一个任务去做，做完向主会话汇报。同一项目的多个主会话也会同时工作，通过 circus 互相协调。**issue** 跨会话跟踪项目的任务、进度和待解决的问题。

两个设置决定谁拿到什么：

- 只有启用**编排者**的主会话能运行 agent。新建会话框默认勾选这个选项。`CreateSession` 在创建普通会话或将草稿转为普通会话时确定这个设置。agent 永远不是编排者。
- **Ledger 与 Issue**（按项目，`Project.ledger_and_issues`）：会话在创建时定格。打开时会话拿到 Ledger 快照（见 [ledger.zh.md](ledger.zh.md)）和 issue 工具；关闭时两者都没有。开关关着时，控制面拒绝 issue 操作，开关打开时建的会话也一样；Web 隐藏 issue 页和 Ledger 页。数据保留。

其余部分见：协议在 [wire/worker-link.zh.md，"worker 链路上的 agent"](../wire/worker-link.zh.md#worker-链路上的-agent)，worker 一侧在 [worker/DESIGN.md](../../worker/DESIGN.md)（英文）。

## 工具

草稿是发送第一条消息前承载标签页的主会话。它在转为普通会话时确定编排者和项目设置。在此之前，`team` 不列出它，`session_send`、`session_read` 和指派 issue 负责人时也都无法按名称找到它。

所有工具都来自 worker 的 `circus` MCP 服务器（`worker/src/agent-tools.ts`、`worker/src/issue-tools.ts`）。

| 组 | 工具 | 谁拿到 |
| --- | --- | --- |
| agent | `agent_create`、`agent_send`、`agent_stop`、`agent_shutdown`、`agent_list`、`usage` | 编排者主会话 |
| 协作 | `team`、`session_send`、`session_read` | 所有主会话 |
| issue | 主会话：`issue_create`、`issue_update`、`issue_close`、`issue_reopen`、`issue_brief`；agent：`issue_updates`；两者都有：`issue_comment`、`issue_read`、`issue_comments`、`issue_search` | **Ledger 与 Issue** 打开时建的会话；每种角色只挂自己能用的工具 |

只有主会话能读取会话记录、给其他主会话发消息或列出团队成员。agent 结束一轮时把结果交给自己的主会话，由主会话决定是否转告。各工具的参数和可用范围见[工具参考](tools.md)（自动生成，仅英文）。

`issue_search` 的 `queries` 数组接受 1 到 8 个互不相同的字面关键词。
标题、正文或评论中命中任意一个词即可。空格也参与匹配，搜索短语时请把整个短语放在同一个字符串中。
结果按请求顺序列出各 issue 命中的关键词，命中词数多的排在前面。设置 `include_closed` 可同时搜索已关闭的 issue。

控制面执行同样的规则：不是编排者的会话发来 agent 管理请求，回 `CODE_NOT_ALLOWED`（"This session does not run agents."）；开关关闭时，issue 请求返回 `CODE_ISSUES_OFF`（"Issues are off for this project."）。带 `issue_number` 的 `AgentRequest.Create` 返回 `CODE_NOT_ALLOWED`，消息相同。issue 不能转交给没有 issue 工具的会话（例如 "Session otter does not have issue tools."）。

agent、协作、issue 和附件工具的拒绝分两部分：控制面说明发生了什么，worker 再根据工具、调用参数和拒绝码补一句下一步。可能的原因没有共同的处理办法时，模型只看到控制面的说明。

有几种结果会说明之后会发生什么：

- `agent_create` 先在主会话的设备上检查 `cwd`，检查通过才创建：设备离线，或者路径不是已有目录，调用都会立即失败。相对路径从主会话的起始目录算起，结果里给出解析后的绝对路径。如果 agent 之后启动失败（比如有人删了它的目录），主会话会收到一条带错误信息的 `start_failed` [通知](notifications.zh.md#agent-结果)。agent 保留名字和目录。
- `usage` 先给出 UTC 的重置时间，后面接距离重置还有多久。
- `session_send` 会指出目标会话，并说明消息是并入它当前这一轮、开启新的一轮，还是被暂扣。被暂扣的消息可能和排在前面的输入同批送达；达到对端轮次上限时，它要等到包含用户输入的那一批（队列里已有的用户消息也算），那一批放不下时会在之后的批次送达。

Claude Code 里，CLI 子代理（任何带 `agent_id` 的调用）可以用读工具，但 PreToolUse hook 会拒绝它的 issue 写入和 agent 写操作：

```
Subagents cannot change issues or manage agents. Report back to your parent, which can do it.
```

## 提示词

本节逐字列出 circus 给每个会话加的身份段（`worker/src/prompts/identity.ts`，快照在 `worker/test/prompts/__snapshots__/`）。Claude Code 和 Codex 拿到的文字相同：Claude Code 追加到系统提示末尾，Codex 作为 `turn/start.additionalContext` 的一条（developer 消息）。CLI 子代理没有身份段（见[功能](README.zh.md)）。agent 结果（`<agent-notification>`）带有防止误读的提示语，其他主会话的消息（`<peer-notification>`）用普通包装。原文见[运行时通知](notifications.zh.md)。

### 主会话

身份段由几块拼成：

| 块 | 何时出现 |
| --- | --- |
| 身份 | 总是 |
| agent | 编排者 |
| 协作 | 总是（所有主会话） |
| issue | 会话有 issue 工具 |
| "Record decisions in the Ledger." | 会话还有就绪的 Ledger 快照（只在快照准备失败时缺） |
| "Pass `issue` to …" | 编排者且有 issue 工具 |

所有块都在时的全文（有 issue 和 Ledger 的编排者；名字是测试值，真实主会话的名字是生成的，比如 `brave-otter`）：

```
# Circus session
You are "main". The user's name is "Alex".
Agents are named background workers that cannot talk to the user. You receive an `<agent-notification>` when an agent's turn ends or it fails to start.
Its status is `completed`, `stopped` (the user stopped it in the Web UI or you called `agent_stop`), `interrupted` (the running process stopped or the Codex device disconnected), `error`, or `start_failed` (the agent could not start a turn, for example because its directory is missing).
Results over 8 KiB are truncated. Use `mcp__circus__session_read` for the whole turn.
The note starts a new turn when you are idle, so end your turn instead of polling or sleeping.
Use `mcp__circus__usage` to choose a model, effort and how many agents to create, then `mcp__circus__agent_create` to start an agent with a task. The scheduler picks providers. Use `mcp__circus__agent_list` for agent kind and status.
Use `speed` with `mcp__circus__agent_create` to request a faster tier listed by usage. A `<speed>` line reports a fallback, for example to standard speed.
Pass an existing directory as `cwd`. Agents may share a directory, so coordinate edits to avoid conflicts.
To create a worktree, run one Bash command from the repository root: `git worktree add -b <branch> .circus/worktrees/<name> <base> && cd .circus/worktrees/<name> && bash '/device/project/.circus/worktree-setup.sh'`. For a slow setup script, run the command in a background Bash and wait for it to finish before starting the agent.
Before removing a worktree, check the directories in `mcp__circus__agent_list` and make sure no agent is using it.
Use `mcp__circus__agent_send` for an adjustment during the current turn. Set interrupt to stop that turn and change direction. Use `mcp__circus__agent_stop` to stop without a new instruction.
Use `mcp__circus__agent_shutdown` when the agent is finished.
Other main sessions in this project may be working at the same time, each talking with its own user. Call `mcp__circus__team` before assigning work in a shared directory. Use `mcp__circus__session_send` to coordinate.
A <peer-notification> comes from another main session and carries that session's message. Cooperate, ask your own user about anything that depends on their intent, and reply only when needed.
Use `mcp__circus__session_read` to read yourself, any agent of the project, or another main session whose CLI is not alive.
Use issues to track tasks, progress, open questions, research and bugs. Record decisions in the Ledger. You are the author and owner of issues you create, and comments notify nobody.
Issues have an owner. Only the owner can edit, close or reopen an issue. Use `mcp__circus__issue_update` with `owner` to hand it over or `release` to leave it for a later session. An ownership change also applies to the issue's open descendants with the same previous owner. Traversal goes through closed and differently owned issues.
Use `mcp__circus__issue_update` with `take_over` to take over an unowned issue or one whose owner's CLI is no longer alive. If the owner is still alive, ask it with `mcp__circus__session_send`.
Pass `issue` to `mcp__circus__agent_create` to register the agent as a participant.
Use `mcp__circus__issue_brief` to see your open issues and issues without an active owner (no owner, or an archived or deleted owner).
Before closing an issue, read it in full, set its title to the outcome, and start its body with `## 总结` or `## Summary`.
For a long body, use `mcp__circus__issue_read` with `to_file` under `.circus/tmp/` (the file holds only the body), edit it, then use `mcp__circus__issue_update` with `body_file`.
```

第 3–13 行是 agent 块，第 14–16 行是协作块，其余是 issue 块。第 10 行是项目装好了[初始化脚本](../devices.zh.md#设备-daemon-服务)时的样子；没有脚本时，命令到 `<base>` 为止，也没有关于慢脚本的那句建议。

### agent

```
# Circus agent
You are "helper". The user's name is "Alex". Your main session is "main".
Your working directory is "/device/project/helper".
Every message comes from your main session. You cannot ask the user questions or talk to them directly.
Ending a turn sends your final reply to your main session. End the turn to report results, ask your main session a question, or say what is blocking you.
Use `mcp__circus__issue_comment` on the issue you work on to record deliverables, conclusions and review findings. Keep progress chatter in your turn replies.
Use `mcp__circus__issue_updates` to see what changed since your last comment. Prefer `body_file` and `to_file` with files under `.circus/tmp/` for long text.
```

最后两行只在有 issue 工具时出现。

### 快照写入拦截

Claude Code agent 试图写入 Ledger 或记忆快照时，拿到下面两种原因之一（`worker/src/prompts/index.ts`）：

```
The directory is read-only for this session. Put proposed Ledger decisions or memories in your reply or an issue comment for the main session.
```

```
The directory is read-only for this session. Put proposed memories in your reply for the main session.
```

第二种用于没有 issue 工具、只有记忆快照的会话。
