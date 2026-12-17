# 审批与提问

[English](approvals.md) | 中文

主会话里的模型干活时，可能需要你做两件事：批准，或回答问题。批准一次，模型就能把被 circus 拦下的那个操作原样重试一次；回答问题，则是给模型补充信息。只有主会话能向你申请审批或提问，agent 不能。Codex 还能异步提问：你可以在它继续工作时回答，也可以等它结束后再答。

## 四种会话的区别

会话类型决定了模型能不能问你、工具审批怎么走，以及你的答复从哪里送到模型。下文的 worker 指运行会话 CLI 的 circus 进程。

| 会话 | 工具审批 | 提问 |
| --- | --- | --- |
| Claude Code 主会话 | SDK 的权限回调 `canUseTool` 拒绝调用，并告诉模型接下来怎么做。你批准后，模型会收到一条用户消息，让它重试。 | `AskUserQuestion` 的结果让模型结束这一轮。你的答案会开启新一轮。 |
| Claude Code agent | 从不向你申请审批。仍需批准的调用会被拒绝。 | worker 移除 `AskUserQuestion`。 |
| Codex 主会话 | Ask 和 Auto-review 模式下，模型会收到一条开发者指令。worker 立即拒绝每个原生审批请求，转而向你申请。你批准后，模型会收到一条用户消息，让它重试。 | `request_user_input` 让模型结束这一轮。`request_user_input_async` 让模型继续工作。 |
| Codex agent | 以 Full Access 运行。worker 直接接受原生审批请求和 MCP 的信息征询（elicitation）请求。 | 两个提问工具都被关闭。`send_message_to_user_async` 仍然可用，但消息只留在 agent 自己的记录里。 |

表格之外还有几种情况：

- Claude Code 可能在权限回调运行前就拒绝调用。如果拒绝来自权限模式（例如 Auto 的分类器拦下了调用），circus 仍会发起审批。如果来自明确的拒绝规则或钩子，拒绝保持有效。
- 在 `dontAsk` 模式下，CLI 可能在 worker 看到之前就拒绝提问。
- 主会话里的 Claude Code CLI 子代理（CLI 自带的子代理，不是 circus agent）也不能提问。

两种 circus agent 的身份说明里都有这条规则：

```text
Every message comes from your main session. You cannot ask the user questions or talk to them directly.
```

## 回答

本节说明请求能保留多久、最多能同时等待多少条，以及客户端如何通过 API 回答。

### 有效期与上限

- 已登记的问题在本轮结束、被中断或换了 worker 之后仍能回答。
- 每个异步请求各自保留，互不影响。只有新的同步提问才会取代上一个同步提问。
- 忽略问题时，模型不会收到任何消息。
- 工具审批和问题都没有倒计时。会话转为只读（包括 Codex 线程丢失）或被删除时，所有待批工具请求和待答问题都会失效。
- 相同操作的重复请求共用一张卡片和一次重试机会。
- 批准后，重试消息按普通优先级排队。一次性授权随消息等待，换 worker 也不受影响。只有收到消息的那一轮能使用授权。Claude 可以在轮次中途接收，Codex 会留到下一轮。重试输入已持久化时，该轮完成、中断、失败或丢失租约都会使授权作废。若输入退回队列，未用的授权会随它等待再次投递。已用授权不会恢复。会话只读或删除时撤销所有授权。资料库上传同样处理，文件指纹仍须匹配。
- 待答问题和待批工具请求共用 32 个名额。名额用满时，最早的待批工具请求被挤出（superseded）。如果 32 个名额全是问题，控制面会拒绝需要新名额的请求。

### 通过 API 回答

客户端通过 `ListApprovals` 和 `APPROVAL_PENDING` 事件看到问题，用 `ResolveApproval` 回答。

- 在 `ListApprovals` 里，类型是枚举值 `APPROVAL_KIND_QUESTION`；在 `APPROVAL_PENDING` 的 JSON 载荷里，写作 `"kind":"question"`。
- 两处都用 `tool=request_user_input_async` 标识异步请求，`tool_use_id` 是发起提问的那条 Codex 消息的 ID。
- 异步请求的 `input_json.questions` 沿用 Codex 同步提问的格式：标题放进 `question`，每个选项成为一个 `label`，`isOther=true` 表示可以自由填写。
- 每组问题最多 32 KiB、4 道题，每题最多 4 个选项。如果 worker 无法登记一组异步问题（例如超出上限），就把这条消息按普通文本显示。

回答时调用 `ResolveApproval`，传入审批 ID，设置 `approve=true`，并按题目顺序填写 `answers` 数组。每个答案都要原样带上题目，然后在 `selected` 里给出选项、在 `other` 里填写回答，或两者都填。异步问题只能二选一：在 `selected` 里选一个选项，或在 `other` 里填写回答。

忽略问题时，设置 `approve=false`，不传 `answers`。回答或忽略问题都不会产生授权。

### 中断和租约丢失

Codex 运行时，你发的答案和其他消息会以插入消息（steer，即 `turn/steer`）的方式进入当前轮次。Codex 可能在写入记录之前就确认收到，所以 worker 要等 rollout 证实后，才算投递成功。rollout 是 Codex 的会话记录，worker 会把它同步到控制面。

- 如果你发送紧急消息中断本轮，替代的轮次会带上尚未写入的插入消息。
- 如果只是按停止，控制面会保留这些消息和答案，等下一条能开启轮次的输入到来时一起投递。它们自己不会开启新一轮，即使连接恢复或换了 worker 也一样。等待期间，会话可以释放空闲租约并转入冷存储。

worker 凭租约运行会话。worker 失去租约时，仍有两处已知缺口：

- 如果 Codex 已接受提问，但 worker 还没来得及登记，接手的 worker 不会补登记。
- 如果 worker 已把含答案的 rollout 记录同步出去，但还没把答案标记为已持久化，而接手的 worker 又读不到线程历史，同一答案可能被投递两次。

## 权限模式和原生客户端的区别

circus 的审批比原生 CLI 更窄：

- 一次批准只允许同一操作原样重试一次。两个 CLI 原生的“以后不再询问”选项在这里都没有。
- 两个 CLI 在 circus 里都不支持计划模式（Plan mode）。
- 在主会话里，每次[上传到 Library](library.zh.md) 都需要单独批准一次。agent 没有上传工具。

### Codex 的权限模式

- **Ask** 使用审批策略 `on-request`，不设沙箱（`danger-full-access`）。原生 Codex 的 Ask 则使用 `workspace-write` 沙箱。因此在 circus 里，Ask 不能保证每次写入前都会询问。
- **Auto-review** 把原生请求交给 Codex 的自动审查。
- **Full Access** 使用审批策略 `never`。

### 权限和速度切换何时生效

主会话会立即保存这两项设置，空闲时也一样。Claude Code 从下一次工具权限检查起使用新模式，包括当前轮次内的检查。已在等待的审批保持不变。Codex 从下一轮开始使用新权限模式。两种 CLI 的快速模式都从下一轮生效。Agent 会话始终使用创建时的权限模式和速度。

如果 CLI 拒绝切换或自行改变模式，会话会采用实际生效的值并记录通知。例如，更换模型可能让 Claude Code 退出自动模式。

快速和标准速度使用不同的缓存。首次开启快速模式时，已有对话会按快速模式的价格写入缓存。进入或退出 Claude Code 自动模式会改变 beta 请求头和安全防护措施，目前尚不清楚这是否会影响提供商的缓存。

### Codex 指令

circus 通过 `additionalContext` 向 Codex 提供说明，它是一组带键名的开发者消息。Codex 会记住已经收到过哪些条目。

- 审批说明是 circus 的最后一条*指令*。之后可能还有记忆条目，使用各自的键名。
- 从 Full Access 切到 Ask 时，只追加审批说明。
- 切回 Full Access 时，circus 不追加任何条目。旧的审批说明仍留在历史里，所以它开头就写明只适用于 Ask 和 Auto-review。Codex 也会更新它自己的权限说明。
- 每次插入消息都会重发当前轮次的 `additionalContext`，让 Codex 记住已经收到的条目。插入消息只投递文本，不会改变当前模式。

## 提示词

审批重试和问题答复各有自己的输入类型（`APPROVAL` 和 `ANSWER`）。worker 直接发送正文，不加[运行时通知](notifications.zh.md)使用的 `<system-reminder>`。Web 事件用 `approval_retry` 和 `question_answer` 标识这两类消息。

以下是 circus 提供的原文。模板中用尖括号标出的位置会替换为请求中的实际值。

### 等待审批

circus 把调用交给你审批时，Claude Code 收到第一段作为工具结果；处于 Ask 或 Auto-review 模式的 Codex 主会话收到第二段作为开发者指令。Full Access 没有审批或提问相关的条目。

```text
This call was sent to the user for approval. Do not retry it until approved. Continue with work that does not need it, then end your turn and tell the user what you are waiting for. If the user approves it, a later message will ask you to retry it unchanged.
```

```text
In Ask for approval or Auto-review mode, Circus sends any call it declines to the user for approval. Do not retry it until approved. Continue with work that does not need it, then end your turn and tell the user what you are waiting for. If the user approves it, a later message will ask you to retry it unchanged.
```

你批准后，控制面会发一条用户消息。第一种用于本地会话，第二种用于远程会话。

```text
The user approved this <action> once: <display>
Retry it now.
```

```text
The user approved this <action> on device "<device>" once: <display>
Retry it now.
```

`<display>` 是审批时展示的调用内容。对 Claude Code 和 MCP 工具，`<action>` 写成 `<tool> call`。Codex 原生请求使用下表中的名称：

| 存储的工具名 | 提示词中的操作名 |
| --- | --- |
| `commandExecution` | `command` |
| `fileChange` | `file change (apply_patch)` |
| `permissions` | `permission request` |

### 提问后结束这一轮

Claude Code 收到第一段作为拒绝消息。在 `request_user_input` 的结果里，Codex 的每个问题 ID 各对应一份第二段。

```text
Your questions were shown to the user. End your turn now, without guessing the answers: the user's answers will arrive as the next user message.
```

```text
The user will answer in a later message. End your turn now.
```

你的答案会作为下一条用户消息送达，每道题目和答案都写成 JSON 字符串。Claude Code 的多个选项用英文逗号加空格连接。Codex 还会给每道题带上 ID。

```text
The user answered your questions: "Which color?"="Blue, Green". Continue with these answers in mind.
```

```text
The user answered your questions: "Which color?" (id "color")="Blue". Continue with these answers in mind.
```

### 异步提问与进度消息

两个异步工具都会立即向 Codex 返回 `{"accepted":true}`。只有 `request_user_input_async` 带有题目。它的答案是普通用户文本：轮次运行中时，worker 用 `turn/steer` 插入当前轮次；会话空闲时，用 `turn/start` 开启新一轮。

- `questionItemId` 由工具名、消息 ID 和题目从 0 开始的序号组成。
- 题目按完整字符截取前 512 个 UTF-8 字节，换行替换为空格。
- 一次提交可以包含多道题的答案。

```text
<send_user_message_question_reply>
[{"answer":"Blue","question":"Color?","questionItemId":"[\"request_user_input_async\",\"call_color\",0]"}]
</send_user_message_question_reply>
```

模型目录也为 agent 提供了 `send_message_to_user_async`。worker 把它的消息显示在发出消息的会话里。两个异步工具的消息都不会成为这一轮的最终答复。

### 失败与工具不可用

如果 worker 无法登记 Codex 的同步提问，模型会收到下面的结果：

```text
Your question could not be shown to the user. Ask it in your reply instead.
```

Claude Code 对输入过大、输入无效和请求失败分别给出提示。`<reason>` 最多保留 512 个 JavaScript 字符串单位（UTF-16 码元）。

```text
Your questions were not shown to the user: their input is larger than 32 KiB. Ask again with shorter questions and options.
```

```text
Your questions were not shown to the user: <reason>. Ask again with a corrected AskUserQuestion call.
```

```text
Your questions could not be shown to the user. Continue without the answers, and tell the user what you wanted to ask.
```

下面第一段发给 Claude Code CLI 子代理。后两段是针对 circus agent 的兜底拦截。

```text
Only the main conversation can ask the user questions; AskUserQuestion is not available to subagents. Continue without asking, and say in your result what you would have asked.
```

```text
Agents cannot ask the user questions.
```

```text
Agents cannot request user approval.
```

下面两条分别用于申请审批失败和会话正在关闭的情况。

```text
This call was not allowed, and asking the user for approval failed. Do not retry it; continue with work that does not need it, and tell the user it was not run.
```

```text
The session is ending.
```

Library 上传有专用的消息。下面依次是 Claude Code 的拒绝消息、Codex 的错误消息、给 agent 的拒绝消息，以及 Claude Code 的授权确认。

```text
Upload denied pending user approval. This call was sent to the user for approval. Do not retry it until approved. Continue with work that does not need it, then end your turn and tell the user what you are waiting for. If the user approves it, a later message will ask you to retry it unchanged.
```

```text
Upload was sent to the user for approval. Do not retry it until approved. Continue with work that does not need it, then end your turn and tell the user what you are waiting for. If the user approves it, a later message will ask you to retry it unchanged.
```

```text
Agents cannot ask the user for upload approval. Tell your main session what to upload.
```

```text
The user approved this upload once.
```
