# 远程模式

[English](remote-mode.md) | 中文

在 Claude Code 远程会话里，CLI 运行在 worker 上，文件和 shell 工具则由 daemon 在用户设备上的工作目录里执行。因此 CLI 自己掌握的环境、日期和目录信息描述的是 worker，而不是设备。本页说明 circus 怎样把设备的情况告诉模型，以及这些信息怎样在恢复、压缩和子代理中保留下来。

这些规则适用于 Claude Code 的主会话和 agent 会话。本机 Claude Code 和远程 Codex 的行为不变。

## 设备工具结果

在远程会话里，Bash、Read、Write、Edit 和 TaskStop 通常在设备上运行：daemon 负责执行，worker 再把结果交给 CLI。这些结果力求和原生 Claude Code 读起来一样。[`NATIVE-BEHAVIOR.md`](../../tests/parity/NATIVE-BEHAVIOR.md) 记录了抓取到的原生行为和每一处有意偏离。本节说明设备调用失败时模型看到什么，以及设备工具和原生工具有哪些不同。

### 设备调用失败时

调用失败时，模型收到的是完整的句子，而不是内部错误码。这些句子说明发生了什么、工具有没有执行，以及下一步怎么做：

- **工具没有执行。** 设备离线、请求被拒绝，或调用在下发前被取消。控制面在接受调用之后、下发之前重启，也属于这种情况，因此这次调用可以重试。
- **工具可能已经执行。** worker 不再等待设备、结果丢失，或 daemon 在送达结果前重启。重复修改前先检查文件或进程状态。
- **停止请求中断。** TaskStop 可能已经到达设备。再次停止前先检查任务状态。

需要处理设备本身的问题时，主会话收到的提示是请用户检查设备；agent 会话和 CLI 子代理收到的提示则是向主会话报告问题。

### 参数错误

参数在发往设备之前就会检查，不合法时返回原生的参数校验错误。Read 的 `offset` 和 `limit` 接受数字字符串，负数范围按零处理，正小数和超出安全整数范围的整数则会被拒绝。worker 通过可选的 64 位无符号整数字段 `ReadRequest.offset` 发送校验后的偏移量。偏移量超过文件末尾时，daemon 会在提示中显示完整数值。

如果会话的 [Ledger 快照](ledger.zh.md#会话快照)是只读的，写入快照会被拒绝。格式不对的 Write 或 Edit 仍和原生一样先收到参数校验错误，参数有效时才进行只读检查。

从权限检查到 MCP 派发，worker 按工具调用 ID 保存一张票据。派发时，worker 在等待设备调用名额之前就取走票据。收到 `tool_result` 时，worker 会清除该调用未使用的票据。下一轮的权限钩子可能先于消息循环执行，因此轮次结束时，worker 只清除已处理过 `tool_use` 消息块的前台调用票据。后台调用可以跨轮执行，同一任务也可以恢复运行。任务结束通知只清除消息循环在对应那次运行中见过的调用票据。

### Edit 的文件上下文

Edit 成功后返回什么，取决于调用方看过这个文件的多少，和原生 Claude Code 一样：

- **看过整个文件**（完整的 Read、Write，或者文件是调用方新建的）：结果末尾有一句说明，告诉模型上下文里的文件状态是最新的，不必再读一遍。
- **只看过一部分**（带 `offset` 或 `limit`、没有覆盖全文的 Read）：第一次 Edit 只报告成功，之后的 Edit 返回改动处前后几行带行号的摘录。
- **没看过**：每次 Edit 都返回摘录。

同一个路径，主线程和每个子代理各记各的，一方读过不算另一方读过。执行 `/compact` 或 `/clear` 之后，主线程对它的所有文件都算没看过。这些记录存在控制面，worker 重启或会话换到另一个 worker 后仍然有效。

这和检查文件有没有被外部改动是两回事：不管调用方看过多少，设备都会拿文件和调用方上一次 Read、Write 或 Edit 时的摘要比较，中间被改过就照旧警告或拒绝。

设备端 Edit 和原生一样，按字面匹配 Unicode 转义。查找 `<` 不会改动文件里的 `\u003c`。

### 图片

远程 Read 把原图发给 worker，Claude Code 按原生 Read 的规则缩放并重新编码。图片长边最多为 2000 像素，部分模型对接近正方形的图片有更严格的限制，例如 Sonnet 5.5 下正方形图片最大为 1932×1932 像素。

Claude Code 会把原图保存在 worker 上，PDF 页面和 notebook 输出中的图片也一样。`[Image: source: …]` 提示会给出路径，图片经过缩放时还会说明如何将坐标换算回原图。即使 CLI 将图片替换为 `[media removed: request limit. …]`，旁边的来源提示仍会保留。用 Read 读取这个路径就能再次查看图片。

### 保存的工具结果

Bash 提示 `Full output saved to:` 时，daemon 已把文件保存在设备上。可以用 Read、`grep` 或 `tail` 读取该路径。

对于设备上的文本和保存在 worker 上的文本副本，Read 默认最多读取 256 KiB。文件更大时，用 `offset` 和 `limit` 分段读取。可以用 `allow_large: true` 跳过默认的文件大小检查，读取范围和 MCP 结果大小上限仍然适用。worker 接受的已保存文件最大为 20 MiB，与 daemon 的图片大小上限相同。

worker 只读取当前 CLI 会话的 `tool-results` 文件，拒绝通过符号链接或 `..` 越出目录的路径。会话恢复后，Read 既能识别 worker 的常规目录，也能识别当前 CLI 进程的临时目录。进程结束并清理临时目录后，临时副本就会消失。副本已失效时，请重新读取设备上的原文件。如果之前的进程已保存过图片，恢复后的 CLI 可能既不保存新图片，也不为它们附上来源提示；worker 不会自行补造副本或路径。

Write 和 Edit 无法修改这些文件。只要 Bash 命令中包含上述任一目录的路径，整条命令都不会执行，空格用反斜杠转义的写法也一样。这里仅检查字符串，用变量、通配符或先前 `cd` 后的相对路径拼出的命令可能不会被识别，仍会在设备上执行。要用命令处理图片，请使用设备上的原文件。处理 PDF 页面时，请在设备上用 `pdftoppm` 重新渲染。

### Notebook

Read 按顺序返回 notebook 的单元格及其输出，包括图片。大的 notebook 要分段读取：`offset` 是从 1 开始的单元格序号，`limit` 是正整数的单元格数量。

每个单元格的所有输出共用 10,000 个 UTF-16 单元的上限。Read 优先选用纯文本而不是 HTML；一个单元格的输出合计超限时，会整体替换成一条提取 `.cells[N].outputs` 的 jq 命令，这项检查在分页之前进行。单次结果保留最后 87 张图片，更早的图片替换为已移除的提示。

daemon 逐个单元格地流式读取 notebook，沿用 256 MiB 的整文件上限，并把处理量限制在 50,000 个单元格、50,000 条处理过的输出和一百万个结构分隔符（notebook JSON 里的分隔符）以内。

### PDF

原生 Claude Code 读取 10 页以内的 PDF 时，会把文件本身作为文档块（document block）交给模型，由模型直接阅读。设备工具的结果要经过 MCP 才能到达 CLI，而当前 CLI 无法通过 MCP 把 PDF 文档交给模型。因此远程 Read 换成 MCP 能传递的形式：先是从所选页面提取的文本，然后是每页一张 JPEG 图片。没有文本层的扫描页照样能以图片的形式看到，插图和版式也是如此。

读取 PDF 需要在设备上安装 Poppler：Debian 或 Ubuntu 运行 `apt-get install poppler-utils`，macOS 运行 `brew install poppler`。原生 Claude Code 只在渲染页面时才用到 Poppler，远程模式则读取任何 PDF 都需要它，再小的文件也一样。如果只缺少 `pdftotext`，Read 仍会返回页面图片和一段简短的文件说明，只是没有文本。

读取 `.pdf` 文件时，用 `pages` 选择要读的页：可以是单页，如 `pages: "3"`；也可以是一个范围，如 `pages: "11-20"`。每次最多 20 页。不指定时，Read 最多返回前 10 页；文档更长时，它会说明总页数，并提示下一次可读的范围。

各项上限：

- **文件大小。** 整份读取（10 页以内且未指定页码时的默认方式）的文件上限为 20 MiB，按页渲染（指定了 `pages`，或读取长文档的前几页）的文件上限为 100 MiB。
- **页面尺寸。** 每个所选页面按 100 dpi 渲染时最多允许 5,000 万像素。ARCH E 图纸（36 × 48 英寸）渲染后为 3600 × 4800 像素，在上限以内。只要有一页超限，整次读取就会失败。单页过大时，请先制作尺寸更小的副本。
- **结果大小。** 文本和图片同样计入所有设备工具结果共用的[大小上限](#大小上限和其他偏离)。结果过大时，请减少每次读取的页数。
- **时间。** 设备最多同时处理 2 份 PDF，所有会话共用这个名额。每次读取有 30 秒，等待名额的时间也算在内；超时的读取会提示减少页数。

页码的完整写法、错误文本，以及设备怎样调用 Poppler，见 [`NATIVE-BEHAVIOR.md`](../../tests/parity/NATIVE-BEHAVIOR.md#notebooks-and-pdf-delivery)。

### Bash、rm 和 find 防护

和原生 Claude Code 一样，`BASH_DEFAULT_TIMEOUT_MS`、`BASH_MAX_TIMEOUT_MS` 和 `BASH_DEFAULT_BACKGROUND_TIMEOUT_MS` 要在提供商的环境中设置才会生效，在设备上设置无效。

命令失败时，Bash 会像原生一样从中间截短过长的输出，但不保存结果文件。检查 shell 语法时，它会跳过字面量 heredoc 的正文。

每次在设备上运行 Bash，daemon 都会把自己的 rm 包装脚本放在 `PATH` 最前面。这是 Claude Code rm 防护的本地变体。包装脚本看到的是 shell 展开后的实际参数，拒绝删除主目录、主目录的上级目录、系统目录，也拒绝几乎清空主目录的参数组合。命令语法有歧义时，模型可能在命令运行前收到原生的审批拒绝提示。远程模式没有可以绕过这项检查的交互式审批。

符号链接方面，项目内的符号链接不带尾斜杠时，删除的是链接本身；带尾斜杠时，rm 会检查链接指向的目标。父目录解析为 `/` 的系统目录链接即使不带尾斜杠也受保护，例如使用 merged-usr 的 Linux 上的 `/bin` 和 `/lib`。刷新 shell 配置后，Bash 调用启动的进程仍使用原来的包装脚本。

Bash 加载用户函数和别名后，会用自己的 shell 函数替换已有的 `find` 别名或函数。函数把展开后的参数用空格连接起来。如果其中同时出现以空格为界的 `-prune` 和 `-delete`，函数会直接返回退出码 2，跳过执行。即使两个词在同一个带引号的参数里也会触发检查。临时设置 `PATH` 不影响这项防护。和原生一样，`command find` 会绕过函数。检查通过后，daemon 运行调用方 `PATH` 上的 `find`（原生运行的是内置的 bfs）；`PATH` 上没有 `find` 时，改用系统默认路径上的那个。

### 大小上限和其他偏离

每次设备工具调用最多向 CLI 返回 500,000 个 UTF-16 单元的文本。超过这个上限时，CLI 会把结果存进 worker 的 `tool-results` 目录，只给模型文件路径。Read 能打开这个文件，Bash、Write 和 Edit 却不能（见上文），所以 worker 会拒绝超限的结果，并提示缩小范围。被拒绝的 Read 不会覆盖模型上次读取时留下的文件版本记录，基于旧内容的 Write 仍会失败。

含图片的结果（例如 PDF 页面和 notebook 输出）还要受 CLI 另一项上限的约束，即 MCP 结果的 token 上限。它的默认值容不下长文本加上大量图片，所以 worker 为远程 Claude Code 设置了 `MAX_MCP_OUTPUT_TOKENS=300000`，让完整的文本和所有图片一起送达。原有上限仍然适用，每次最多 500,000 个 UTF-16 单元和 87 张图片，每张图片最多 20 MiB。

远程模式暂不支持 NotebookEdit、Monitor、EnterWorktree 和 ExitWorktree。

## 提示词

模型拿到两段文字：系统提示里的一条固定规则，以及第一条用户消息里描述设备的文本块。

### 固定规则

worker 把这条规则追加到系统提示中，放在附件段落之后、身份说明之前。缺失的段落会跳过（agent 没有附件段落）。

```text
# Device
File and shell tools normally run on the user's device, not on the computer running this conversation. The device's environment and git status are in "# Device environment" and "# gitStatus" at the start of the conversation. The "# Environment" and "# Environment update" sections describe the computer running this conversation: don't take a platform, shell or path for a tool call from it. "Today's date" is the date on that computer: convert it to the device's time zone, given in that context, before you use it. The difference is expected: do not run commands to verify which one applies. To see an image again, use Read on the path in "[Image: source: …]". Commands cannot reach that path. To process the image, use the original file on the device.
```

### 设备块

CLI 记录的第一条用户消息依次包含[项目指令](project-instructions.zh.md)、设备块和用户输入。没有项目指令时，设备块直接放在输入前。Web 显示的是用户的原始输入。下面的例子是一个干净的关联 worktree，所以包含两行 worktree 说明：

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

daemon 在会话的起始目录采集这份快照：

- 只有关联 worktree 才有那两行 worktree 说明。
- 时区未知时省略时区行。
- "Is a git repository" 只取决于仓库探测的结果。之后的 Git 命令失败、超时或被跳过时，这个标志仍为 true，提醒里省略整个 `# gitStatus`。

`# gitStatus` 中：

- 分离头指针时，当前分支显示为 `HEAD`。
- 主分支优先取 `origin/HEAD` 指向的分支（该分支存在时），其次依次是 `origin/main`、`origin/master`，最后默认为 `main`。
- 没有设置 `user.name` 时省略 Git 用户行。
- 最近提交取自 `git log --oneline -n 5`。
- 每行提交、分支名和 Git 用户名各自最多 512 个字符。
- 状态保留 `git status --short` 的列格式。超过 2000 个 UTF-16 码元时，daemon 截断输出并另起一行追加：

```text
... (truncated because it exceeds 2k characters. If you need more information, run "git status" using Bash)
```

采集状态时不运行仓库配置的任何东西：daemon 禁用仓库的过滤器、钩子、文件系统监视器和交互提示。如果仓库配置里用了 include，或把工作树重定向到检出目录之外，daemon 就跳过状态采集，省略 `# gitStatus`。详见 [Git 采集限制](../wire/leases.zh.md)。

## 恢复与原生上下文

设备块必须在整个会话期间留在模型的上下文里：重启、恢复、压缩和 `/clear` 之后都要在。

### 恢复

启动时，worker 检查主对话记录里是否已经有设备块。如果没有（比如 `/help` 这类本地命令消耗了输入，或 CLI 在写入前就退出了），下一条输入会再试一次，重启或更换租约之后也一样。正常恢复时，CLI 逐字节重放记录下的设备块。

全新启动前，worker 会删除该会话在其私有项目目录下遗留的本地 JSONL。

### 压缩与 `/clear`

在 Claude Code 主会话和代理会话中，circus 仅支持 `/compact` 和 `/clear`。输入其他已知的内置斜杠命令时，circus 会在消息下方提示暂不支持该命令，不会启动模型轮次。以 `/` 开头的文件路径仍按原文发送。

circus 不支持 Claude Code 内置调度功能，包括 `ScheduleWakeup`、`CronCreate`、`CronList`、`CronDelete`、`RemoteTrigger`、`/loop` 和 `/schedule`。

自动压缩、`/compact` 和 `/clear` 会开启不含设备块的新上下文。主 CLI 通过 `SessionStart` 钩子先补回项目指令，再单独提供设备块。worker 重新读取项目文件，超过 2.5 秒就沿用上一次的快照。命令钩子从私有 JSON 文件读取设备块。Claude Code 把合并后的内容放进边界之后的第一条 system 角色消息，前缀为 `SessionStart hook additional context:`，提醒标签会被转义。

- 在轮次中连续调用工具时，或下一条输入已经排队时，同样生效。
- 之前的消息保持不变。

worker 会确认设备块确实到了：它在当前上下文中查找镜像下来的、带设备块的用户消息，或 `hook_additional_context` 附件。钩子没有提供设备块时，worker 在下一条输入时重试。正常恢复和保活分叉会重放已记录的附件。

`/clear` 之后，CLI 用新的 UUID 写入。远程恢复时保留 SDK 的暂存目录，让镜像跟上新的 JSONL。控制面沿用原来的会话键。恢复时，主 CLI 和保活分叉只加载最近一次清空以来的对话，保留清空时的钩子附件，避免旧的 `last-prompt` 把会话带回清空前的对话。

### worker 自己的环境

远程模式禁用 Claude Code 原生的 Git 指令。但 Claude Code 仍会在第一条用户消息之后发送一条 system 角色消息，其中的 `# Environment` 和 `Today's date` 描述的是 worker，CLI 也沿用 worker 的时区。固定规则要求模型在设备上调用工具，并把日期换算到设备的时区。

日期或环境变化时，CLI 会在对话末尾追加变化。为了避免不必要的追加，CLI 运行在 worker 状态根目录下的一个私有目录里，目录由会话 ID 决定：在同一台 worker 上复用这个路径，就不会出现目录变化。状态根目录不同时，仍可能出现 `# Environment update`。

## CLI 子代理

每个 CLI 子代理都开始一段新对话，其中没有主对话的设备块。`SubagentStart` 钩子依次补上固定规则、当前租约的设备块和最近一次加载或刷新的项目指令。

恢复租约时，启动阶段先探测仓库，再在后台采集完整状态。完整状态返回后，worker 会以原子方式替换私有文件。在此之前，边界钩子用的是探测结果，不含 `# gitStatus`。子代理最多等三秒完整状态，之后用同样的降级结果。

Claude Code 会转义钩子输出里的提醒标签，并带上它自己的 worker 环境和日期。见 [Claude Code](../agents/claude-code.zh.md#circus-追加的内容)。
