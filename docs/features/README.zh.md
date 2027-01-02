# 功能

[English](README.md) | 中文

每个和模型打交道的 circus 功能一页：它在会话里做什么、有哪些上限，以及在"提示词"一节逐字列出 circus 就它对模型说的全部内容，覆盖 Claude Code 和 Codex 的主会话与 agent。

"提示词"一节覆盖主会话和 agent。Claude Code 的 CLI 子代理（Explore、Plan、general-purpose 等）经 `SubagentStart` hook 拿到的是另一套更小的上下文：项目指令，远程模式另有固定设备规则和当前租约的设备快照。circus 其他功能的段落（Ledger、附件、记忆、身份）都不带。主会话的记忆可写时，general-purpose 子代理的第一条消息里仍有 Claude Code 原生加载的 `MEMORY.md` 索引（含记忆目录路径），但没有原生的 `# Memory` 写法说明；Explore 没有（2.1.358 抓包）。子代理能调用主线程的 circus 工具，但 issue 和 agent 的写操作除外。见 [agents/claude-code.zh.md，"circus 追加的内容"](../agents/claude-code.zh.md#circus-追加的内容)。

| 页面 | 内容 |
| --- | --- |
| [files.zh.md](files.zh.md) | 浏览主会话的工作目录、访问范围和文件预览限制 |
| [git.zh.md](git.zh.md) | 主会话或草稿所在仓库的 Git 状态和单个文件的差异 |
| [terminal.zh.md](terminal.zh.md) | 会话标签页面板里的交互式 shell：怎样打开、生命周期、页面显示什么、限制和保存的内容。模型无法访问终端。 |
| [live-output.zh.md](live-output.zh.md) | 运行中的 Bash 命令的输出显示在它的工具卡片上：各种会话里它从哪里来、有哪些限制，以及它只用于显示 |
| [agent-issue.zh.md](agent-issue.zh.md) | agent、主会话之间的协作与 issue：编排者、Ledger 与 Issue 开关、工具、身份段提示词 |
| [tools.md](tools.md) | circus MCP 工具、各类会话的可用范围和参数（自动生成，仅英文） |
| [notifications.zh.md](notifications.zh.md) | 运行时通知的来源、接收者、原文和后台事件提示语 |
| [approvals.zh.md](approvals.zh.md) | 审批与提问、一次性授权、异步答复和权限模式切换 |
| [ledger.zh.md](ledger.zh.md) | Ledger：存储、changeset、会话快照、通知、上限 |
| [library-attachment.zh.md](library-attachment.zh.md) | 资料空间与会话附件：上限、向模型投递、附件工具 |
| [memory.zh.md](memory.zh.md) | 项目记忆：存储、快照、发布、导入，以及两种 CLI 的提示词 |
| [project-instructions.zh.md](project-instructions.zh.md) | 各类会话读取的文件、导入限制、指令格式和恢复行为 |
| [remote-mode.zh.md](remote-mode.zh.md) | Claude Code 远程模式的设备环境、Git 快照、时区和 CLI 子代理 |
