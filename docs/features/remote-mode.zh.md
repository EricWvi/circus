# 远程模式

[English](remote-mode.md) | 中文

在 Claude Code 远程会话中，CLI 在 worker 上运行，daemon 在用户设备的工作目录中执行文件和 shell 工具。以下规则适用于 Claude Code 的主会话和 agent 会话。本机 Claude Code 和远程 Codex 的行为保持不变。

## 提示词

worker 在系统提示的 Library 和项目指令之间追加以下固定规则，缺失的段落会跳过。

```text
# Device
Every file and shell tool call runs on the user's device, not on the computer running this conversation. The device's environment and git status are in "# Device environment" and "# gitStatus" at the start of the conversation. The "# Environment" and "# Environment update" sections describe the computer running this conversation: don't take a platform, shell or path for a tool call from it. "Today's date" is the date on that computer: convert it to the device's time zone, given in that context, before you use it. The difference is expected: do not run commands to verify which one applies. Paths in "[Image: source: …]" notes are on the computer running this conversation, not on the device: no tool can read them.
```

CLI 记录的第一条用户消息在输入前带一个独立文本块。Web 显示用户原文。下例是干净的关联 worktree，包含两行 worktree 说明。

```text
<system-reminder>
As you answer the user's questions, you can use the following context:
# Device environment
 - Primary working directory: /device/project
 - This is a git worktree — an isolated copy of the repository. Run all commands from this directory. Do NOT `cd` to the original repository root.
 - The git stash stack is shared with the main checkout and all other worktrees, and other Claude sessions may push or pop it concurrently. Never use bare `git stash` / `git stash pop` — you could pop another session's changes. Prefer a temporary WIP commit to set work aside; if you must stash, use `git stash push -u -m "<unique-tag>"`, immediately capture your entry's SHA via `git stash list --format='%H %gs'`, restore with `git stash apply <sha>` (not pop), and afterwards drop the entry, re-finding its current `stash@{n}` by tag first.
 - Is a git repository: true
 - Platform: darwin
 - Architecture: arm64
 - OS Version: Darwin 24.1.0
 - Hostname: device.local
 - Shell: zsh
 - Time zone: Asia/Shanghai
# gitStatus
This is the git status at the start of the conversation. Note that this status is a snapshot in time, and will not update during the conversation.

Current branch: topic

Main branch (you will usually use this for PRs): main

Git user: Alex

Status:
(clean)

Recent commits:
abc1234 init
</system-reminder>
```

daemon 在会话起始目录采集快照。只有关联 worktree 才有那两行说明。时区未知时省略时区行。仓库标志只取决于仓库探测结果。后续 Git 命令失败、超时或跳过时，标志仍为 true，省略整个 `# gitStatus` 段。

分离头指针时，当前分支显示为 `HEAD`。主分支优先用 `origin/HEAD` 的有效目标，再依次查找 `origin/main` 和 `origin/master`，最后默认用 `main`。未设置 `user.name` 时省略 Git 用户行。状态保留 `git status --short` 的列格式，超过 2000 个 UTF-16 码元时截断并另起一行追加以下文字。

```text
... (truncated because it exceeds 2k characters. If you need more information, run "git status" using Bash)
```

最近提交取自 `git log --oneline -n 5`。每行提交、分支名和 Git 用户名各限 512 个字符。daemon 禁用仓库过滤器、钩子、文件系统监视器和交互提示。遇到仓库配置包含其他文件或工作树被重定向到仓库目录外时，跳过快照。详见 [Git 采集限制](../wire/leases.zh.md)。

## 恢复与原生上下文

启动时，worker 检查主对话记录中是否已有设备块。如果 `/help` 等本地命令消耗了输入，或 CLI 在写入前退出，下一条输入会重试，重启或更换租约也一样。正常恢复时，CLI 逐字节重放设备块。全新启动前，worker 会清理该会话在私有项目目录下遗留的本地 JSONL。

自动压缩、`/compact` 和 `/clear` 会开启新的上下文。远程主 CLI 对 `compact` 和 `clear` 运行命令式 `SessionStart` 钩子，从私有 JSON 文件读取当前租约的提醒。Claude Code 在边界后的第一条 system 角色消息里加入设备块，前面带有 `SessionStart hook additional context:`，提醒标签会被转义。轮次内连续调用工具或下一条输入已经排队时同样生效，此前的消息保持原样。

worker 检查当前上下文的镜像记录中是否已有携带设备块的用户消息或 `hook_additional_context` 附件。钩子未提供设备块时，worker 会在下一条输入重试。正常恢复和保活分叉都重放已记录的附件。`/clear` 后 CLI 将使用新 UUID 写入。远程恢复时保留 SDK 暂存目录，确保镜像能跟踪新 JSONL，控制面仍沿用原会话键。

远程模式禁用原生 Git 指令。Claude Code 仍会在首条用户消息后发送一条 system 角色的消息，其中的 `# Environment` 和 `Today's date` 描述 worker。CLI 沿用 worker 时区。固定规则要求模型按设备环境调用工具，将日期换算到设备时区。日期或环境变化时，CLI 在对话末尾追加变化。worker 状态目录下的私有目录由会话 ID 决定，同一台 worker 复用路径，避免目录变化提醒。状态目录根路径改变时仍可能出现 `# Environment update`。

## CLI 子代理

每个子代理都开始一段新对话。`SubagentStart` 钩子依次提供固定规则、当前租约的设备块和项目指令。恢复租约时先探测仓库，随后在后台采集完整状态。采集完成前，边界钩子使用探测结果，省略 `# gitStatus`。子代理最多等待三秒，之后使用相同的降级结果。Claude Code 会转义钩子输出里的提醒标签，并带上原生的 worker 环境和日期。见 [Claude Code](../agents/claude-code.zh.md#circus-追加的内容)。
