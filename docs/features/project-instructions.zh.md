# 项目指令

[English](project-instructions.md) | 中文

项目指令告诉会话在当前项目里该怎样工作。要让两种 CLI 共用一份指令，可以把内容写在 `AGENTS.md` 里，再在 `CLAUDE.md` 里单独写一行 `@AGENTS.md`。

## 各类会话读什么

会话从哪个目录启动，决定了哪些文件生效。之后在 shell 中切换目录不会改变这个起点。

| 会话 | 指令来源 |
| --- | --- |
| Claude Code 主会话 | circus 逐级读取项目文件，直到会话的起始目录，并展开导入。 |
| Claude Code agent | 规则相同，一直读到 agent 的 `cwd` 指定的目录。关联 worktree 有自己的根目录。 |
| Codex 主会话 | Codex 按原生规则读取项目指令。每一级目录里，如果没有 `AGENTS.md`，就读 `CLAUDE.md`。 |
| Codex agent | Codex 在 agent 所在的目录按同样的原生规则读取。 |

Codex 原样保留 `@` 引用，不展开导入。下文的格式、导入限制和钩子只适用于 Claude Code。本机和远程模式的规则相同。本机由 worker 直接读取，远程由设备上的 daemon 读取后返回给 worker。

## Claude Code 会收到哪些文件

如果起始目录在 Git 仓库中，circus 会在这里向 Git 查询工作树的顶层目录。从顶层到起始目录，每一级都先读 `CLAUDE.md`，再读 `.claude/CLAUDE.md`。无法确认工作树根目录时，只读起始目录。

例如，在 `/repo/app` 启动会话时，以下四个文件会依次生效。

1. `/repo/CLAUDE.md`
2. `/repo/.claude/CLAUDE.md`
3. `/repo/app/CLAUDE.md`
4. `/repo/app/.claude/CLAUDE.md`

共用一个目录的 agent 读到的项目文件相同。`cwd` 是关联 worktree（例如 `/repo/.circus/worktrees/helper`）时，读取从这个 worktree 的根目录开始，不会读主工作树里的那份指令。

与原生 Claude Code 相比，circus 会跳过根目录以上的个人文件、`CLAUDE.local.md` 和 `.claude/rules/`。在会话中打开更深层目录里的文件，也不会自动加载那些目录的指令。

### 导入与限制

在 Markdown 正文中写 `@路径` 可以引入其他文件。原文保留这段引用，被引入的文件紧跟在引用它的文件之后。遇到多层导入时，先读完当前这条链，再处理下一项。每条链最多包含 5 个文件，包括起点。所有文件按真实路径去重。

- 相对路径以引用方文件的真实目录为基准。也可以写绝对路径或用 `~/` 开头。末尾的 `#片段` 会被忽略。
- 所有文件的真实路径，包括符号链接指向的位置，都必须在工作树内。没有 Git 仓库时，范围限于起始目录。circus 不读 `/proc`、`/sys` 和 `/dev`。导入的文件须使用支持的文本扩展名，或没有扩展名。缺失、被拒绝或无法读取的文件不会出现在提示中。
- circus 去掉开头的 UTF-8 BOM 和 HTML 注释。注释、行内代码和代码块中的引用都不会展开。
- 连同导入的文件在内，最多读取 8,183 个文件，内容合计最多 256 KiB。
- 文件路径越长，标题占用的空间就越多。worker 会把排版后的项目指令限制在 300 KiB 以内，按 UTF-8 字节数计算。引言、文件标题、正文、分隔用的换行和截断提示都计入上限。首条消息和两种钩子共用这一限制。外层提醒标签和设备信息另计。

超出限制时，circus 只保留完整的标题和整行正文，另起一行加上 `[This file was truncated.]`，省略后续内容。

## 提示词

CLI 记录的第一条用户消息中有一个独立的项目指令块。远程模式下，[设备块](remote-mode.zh.md)紧跟其后。两种模式都把用户输入放在这些提醒之后。网页只显示原始输入。下面是只有一个文件时的完整示例。

```text
<system-reminder>
Codebase instructions are shown below. Be sure to adhere to these instructions. IMPORTANT: These instructions OVERRIDE any default behavior and you MUST follow them exactly as written.

Contents of /repo/CLAUDE.md (project instructions, checked into the codebase):

Run project checks.

</system-reminder>
```

每多一个文件，就按相同格式增加一个 `Contents of` 标题，写明文件的真实绝对路径。没有可读文件时，省略整个项目指令块。

### 恢复、压缩与清空

修改文件不会改写已有对话，也不会改变系统提示。即使换了 worker，CLI 恢复时也会逐字节重放已记录的指令块。如果第一条输入是 `/help` 这类本地命令，或者 CLI 还没记下消息就退出了，worker 会在下一条输入时重试。

在 Claude Code 主会话和代理会话中，circus 仅支持 `/compact` 和 `/clear`。输入其他已知的内置斜杠命令时，circus 会在消息下方提示暂不支持该命令，不会启动模型轮次。以 `/` 开头的文件路径仍按原文发送。

circus 不支持 Claude Code 内置调度功能，包括 `ScheduleWakeup`、`CronCreate`、`CronList`、`CronDelete`、`RemoteTrigger`、`/loop` 和 `/schedule`。

自动压缩、`/compact` 和 `/clear` 都会让会话重新加载项目指令。`SessionStart` 钩子会请 worker 重新读取文件。如果 2.5 秒内没有读完，就沿用上一次的快照。命令钩子读取私有 JSON 文件，worker 每次都以原子方式替换这个文件。Claude Code 把钩子输出放进一条 system 角色的消息，加上前缀 `SessionStart hook additional context:`，并转义提醒标签。

即使第一条输入就是 `/clear`，也只由钩子提供提醒。如果没有收到提醒，worker 会在下一条输入时重试。本机会话一旦收到回复，哪怕当时没有项目指令，恢复时也会保持原样。主 CLI 和保活分叉都只从最近一次生效的 `/clear` 开始重放，保留这次清空时写入的钩子附件。这样，旧的 `last-prompt` 记录就不会把会话带回清空前的对话。保活分叉本身不运行钩子。

### CLI 子代理

Explore、Plan 等 CLI 子代理各有自己的对话。它们启动时拿到的是 worker 最近一次读取的项目指令，可能来自会话启动时，也可能来自压缩或 `/clear` 后的刷新。因此，子代理读到的版本可能比上级对话中重放的更新。`SubagentStart` 钩子提供的正文以 `Codebase instructions` 开头，外面没有提醒标签。远程模式下，正文前还会依次加上固定的设备规则和当前的设备块。

### 长指令

单次钩子输出超过 10,000 个 UTF-16 码元时，Claude Code 只保留预览。两种钩子都会把长指令分段发送，设备信息单独发送。Claude Code 用换行符连接各段。circus 会尽量在接近上限处沿用原有的换行符。很长的一行可能会多出换行，但模型仍能读到末尾。
