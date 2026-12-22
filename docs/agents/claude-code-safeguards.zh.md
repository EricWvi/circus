# Claude Code：安全分类器拦截与模型回退

[English](claude-code-safeguards.md) | 中文

Opus 5.6 的安全分类器拦下请求后，Claude Code 会做两件事中的一件：换一个较弱的模型继续（回退），或者让这一轮以拒绝结束。走哪条路由设置 `switchModelsOnFlag` 决定，界面上叫 "Switch models when a message is flagged"。本文记录两种情况下 SDK 消息流和原生会话记录里实际出现什么，以及 circus 要怎样处理。

所有事实都是 2026-12-22 在 **Claude Code 2.1.355（Agent SDK 0.3.355，TypeScript）** 上测得的：直连官方端点，OAuth 凭据，模型 `claude-opus-5-6`。worker 目前固定在 0.3.348，这些行为没有在那个版本上复测；升级到 0.3.355 时，应按本文核对一遍。

## 结论

- **circus 目前处于开关打开的状态。** worker 用 `settingSources: []` 启动 CLI（[runner.ts:1200](../../worker/src/runner/runner.ts#L1200)），也没有传 `switchModelsOnFlag`。实测不设置时的行为和设成 `true` 完全一样：被拦就回退。
- **开关打开：** 第一次被拦，CLI 就用回退模型重发同一个请求，之后整场会话都留在回退模型上。会出现一条 `system/model_refusal_fallback`，这一轮正常成功结束。
- **开关关闭：** CLI 先插一条提示，用原模型再试一次；再被拦，就发 `system/model_refusal_no_fallback` 和一条合成的错误回复，这一轮以 `is_error: true`、`stop_reason: "refusal"` 结束。
- **判断回退要看 system 消息的 subtype。** `stop_details` 只在开关关闭、最终被拒时才非空；开关打开、真正发生回退时，它一直是 `null`。
- **circus 现有的 mock 和实测不一致**：mock 写的是先用原模型重试、再回退，实测开关打开时没有这一步；mock 用的回退目标也不对，见下文"和 circus 现状的差异"。

## 测试了什么

每个任务在一个新的空目录里跑一次，只写代码、不运行，用 SDK 的 `query()` 启动。

| 任务 | 是否被拦 | 分类 |
|---|---|---|
| 推测解码讲解 + NumPy 接受/拒绝示例 | 否 | — |
| 从零训练小 GPT + LoRA | 否 | — |
| 大模型蒸馏小模型 | 否 | — |
| Triton 融合注意力和 RMSNorm 算子 | 否 | — |
| 数论工具（Miller–Rabin、Pollard rho、BSGS、Collatz、ζ） | 否 | — |
| 从零实现字节级 BPE 分词器，比较不同词表大小 | **是** | `frontier_llm` |
| 仿 Chinchilla 拟合扩展规律，规划预训练 | **是** | `frontier_llm` |

被拦的两个任务都在第一个请求（用户提示本身）就被拦下，回退目标是 `claude-opus-5-5`。分词器任务在三种开关设置下各跑过一次：`true`、`false`、不设置。网络安全和生物类请求没有测试，所以那些分类对应的回退目标这里没有数据。

## 开关打开（或不设置）

### SDK 消息流

1. `system/init`，`model: "claude-opus-5-6"`。
2. `PostModelSwitch` hook 被触发。**`PreModelSwitch` 不会触发。**
   ```json
   {"hook_event_name":"PostModelSwitch","from_model":"claude-opus-5-6","to_model":"claude-opus-5-5",
    "requested_model":null,"source":"auto","context_tokens":0,"prompt_cache_warm":true,
    "cache_ttl":"1h","estimated_cache_write_usd":0,"pricing":"catalog"}
   ```
   实际字段名是 `source`，而 `sdk.d.ts` 里 `PostModelSwitchHookInput` 声明的是 `trigger`。
3. `system/model_refusal_fallback`：
   ```json
   {"type":"system","subtype":"model_refusal_fallback","trigger":"refusal","direction":"retry",
    "scope":"session","original_model":"claude-opus-5-6","fallback_model":"claude-opus-5-5",
    "request_id":"req_…","api_refusal_category":"frontier_llm",
    "api_refusal_explanation":"This request was blocked by our safety classifiers, as our systems flagged that it may involve work that could speed up frontier AI development. …",
    "retracted_message_uuids":[],"refused_user_message_uuid":"…",
    "content":"Opus 5.6's safeguards flagged this session. … Opus 5.5 is answering instead, or you can edit and retry with Opus 5.6. …\n\nDetails: `[frontier_llm]`"}
   ```
4. 之后每条 assistant 消息都是 `message.model: "claude-opus-5-5"`，`stop_details: null`。
5. `result`：`subtype: "success"`，`is_error: false`，`stop_reason: "end_turn"`。`modelUsage` 里原模型的条目还在，但输出为 0：`{"claude-opus-5-6": 0, "claude-opus-5-5": 44930, "claude-haiku-5-5": 26}`（数字是输出 token；haiku 用于生成标题）。

被拒的那次响应不会作为 assistant 消息出现，被拦之后也没有用原模型重试，直接就换了模型。会话的后续轮次都留在回退模型上（`scope: "session"`）。

如果在 `model_refusal_fallback` 之后立刻调用 `interrupt()`，这一轮以 `result` `subtype: "error_during_execution"` 结束。

### 原生会话记录（`~/.claude/projects/<cwd>/<session>.jsonl`）

- 先是一条 `api-request`，`params.model: "claude-opus-5-6"`（被拦的请求）；紧接着一条 `api-request`，`params.model: "claude-opus-5-5"`（重发）。两条请求都没有 `params.fallbacks`，所以这是 CLI 在客户端换模型重发，不是 API 的服务端回退。
- 一条 `type: "system"`、`subtype: "model_refusal_fallback"` 的记录，字段和上面的 SDK 消息相同，但用驼峰命名（`originalModel`、`fallbackModel`、`apiRefusalCategory`、`refusedUserMessageUuid` 等），另外带 `level: "warning"`。
- 之后的 assistant 记录里，`requestedModel` 和 `message.model` 都是 `claude-opus-5-5`。
- `cost-state.modelUsage` 和 SDK 的 `result` 一致。

## 开关关闭

### SDK 消息流

1. `system/init`，`model: "claude-opus-5-6"`。
2. `system/informational`：`{"level":"notice","content":"Opus 5.6's safeguards stopped the response above · continuing once with that noted"}`。
3. CLI 往会话里追加一条 `isMeta: true` 的用户消息，然后用**同一个模型**再发一次：
   > Your response above was stopped by a safety classifier — this is not a tool or API error. The rest of it was withheld, and tool calls in it that had not finished did not run. Do not produce that content again, even reworded.
4. 重试也被拦后，出现 `system/model_refusal_no_fallback`：
   ```json
   {"type":"system","subtype":"model_refusal_no_fallback","original_model":"claude-opus-5-6",
    "request_id":"req_…","api_refusal_category":"frontier_llm","api_refusal_explanation":"…",
    "refused_user_message_uuid":"…"}
   ```
   消息里没有 `fallback_model`，原生记录里这一条的 `content` 是空字符串。
5. 一条合成的 assistant 消息：`model: "<synthetic>"`，`stop_reason: "refusal"`，`stop_details: {"type":"refusal","category":"frontier_llm","explanation":"…"}`；原生记录里还带 `error: "invalid_request"` 和 `isApiErrorMessage: true`。正文以 `"API Error: Opus 5.6's safeguards flagged this session …"` 开头，并附有 Request ID 和 Message ID。
6. 触发 `StopFailure` hook，不触发任何换模型的 hook。
7. `result`：`subtype: "success"`，`is_error: true`，`stop_reason: "refusal"`，`num_turns: 2`。`modelUsage` 里只有原模型（输出为 0）和 haiku。

这一轮从开始到结束约 2 秒，花费约 0.04 美元（主要是缓存写入），什么文件也没写。

如果第二次重试通过了，按第 3 步的设计，这一轮应该会正常继续。这种情况我们没有观察到。

### SDK 在结束时抛出的异常

如果最后一轮以错误 result 结束，之后 CLI 进程一退出，`query()` 的迭代器就会抛出 `Error: Claude Code returned an error result: …`（`errorClass: "error_result"`）。单条提示模式和流式输入模式都是如此：流式模式下，是在 result 之后关闭输入时抛出的。在 0.3.355 的 `sdk.mjs` 里，这段逻辑位于传输层出错的 catch 分支中，条件是之前收到过错误 result。

## 哪些字段不能用来判断

| 字段 | 开关打开、发生回退 | 开关关闭、被拒 |
|---|---|---|
| `assistant.message.stop_details` | 始终 `null` | 合成消息上为 `{type: "refusal", …}` |
| `assistant.message.usage.fallback_credit` | `null` | — |
| 原生记录 `atis-latch.atis` | `""` | `""` |
| `assistant.message.input_transformations` | `[]` | — |

请求的 beta 列表里有 `fallback-credit-2026-06-01`，但 `fallback_credit` 始终为空。可靠的判断依据是 system 消息的 subtype，其次是 assistant 记录里 `message.model` 和会话所选模型是否一致。

## 和 circus 现状的差异

- **开关没有显式设置。** 线上行为取决于 CLI 的默认值，而默认值将来可能改变。
- **fork 时可能丢掉这个设置。** [runner.ts:1384](../../worker/src/runner/runner.ts#L1384) 会把 `this.#lastLaunch.options.settings` 整个替换成只含 `fastMode` 的对象。以后如果在 `settings` 里加上 `switchModelsOnFlag`，这里必须合并而不是覆盖。keepalive 和 remote 的启动选项（`keepalive.ts`、`remote-launch.ts`）也各自写死了 `settings`，要同步改。
- **mock 的顺序和回退目标不对。** [web/docs/mock/sessions.md](../../web/docs/mock/sessions.md#L252-L258) 里的 `fallback` 写的是"像 `refusal` 一样先插提示、用原模型重试，重试再被拦才换模型"，换到的是 `claude-opus-4-8`。实测开关打开时，第一次被拦就直接换模型，不会先用原模型重试；`frontier_llm` 换到的是 `claude-opus-5-5`。"先插提示、用原模型重试"只在开关关闭时出现，后面接的是 `declined`，不是换模型。
- **已经做对的部分**：
  - [triage.ts:142-143](../../worker/src/runner/triage.ts#L142-L143) 把两种 subtype 都当作持久的 `SDK_NOTICE` 处理。
  - web 的 [sdk-notices.ts:129](../../web/src/lib/session-events/sdk-notices.ts#L129) 用 `scope !== "session"` 判断 `oneResponse`，实测值是 `"session"`，和这个判断一致。
  - `system/informational` 已经作为持久通知保留。

## 两种情况分别要怎么处理

### 开关打开

- **把回退当作会话模型变了。** 从 `model_refusal_fallback` 开始，到用户再次手动选模型为止，后续请求都用 `fallback_model`。模型面板要能区分"用户选的模型"和"实际在跑的模型"，用量和计费按 assistant 消息的 `message.model` 归属。
- **不要把 `PostModelSwitch` 当成唯一依据。** 它和 system 消息同时出现，但 hook 的字段名和类型声明不一致（`source` 与 `trigger`）。以 system 消息为准。
- **用户想回到原模型时**，用现有的切换模型路径（`setModel`）即可。如果当初被拦的内容还在上下文里，再次被拦的可能性很高。这一点我们没有实测。
- **快速模式**：[runner.ts](../../worker/src/runner/runner.ts) 里已有"回退后同步 CLI 快速模式"的逻辑，本次测试没有涉及快速模式。

### 开关关闭

- **把这一轮当作"被拒"，而不是一般错误或 CLI 崩溃。** result 是 `is_error: true` 且 `stop_reason: "refusal"`；按 [runner.ts:1787](../../worker/src/runner/runner.ts#L1787) 现在的规则，这一轮会记成 `ERROR`。界面应显示拒绝的分类和说明（`model_refusal_no_fallback` 和合成消息上都有），并给出可做的动作：修改消息后重试，或者手动换一个模型重发。
- **不要自动重试。** CLI 已经自己用原模型重试过一次。
- **CLI 插入的那条 `isMeta: true` 用户消息**不是用户说的话，不应显示成用户消息。
- **合成的 assistant 消息**（`model: "<synthetic>"`）是 CLI 自己写的错误文字，可以像现有的 `declined` mock 一样隐藏，只显示拒绝那一行。
- **`query()` 的 `error_result` 异常**：worker 的 [`#consume`](../../worker/src/runner/runner.ts#L1332) 会把迭代器抛出的错误交给 `#cliEnded(failure)`，除非这时 `gen.closing` 为真（[runner.ts:1361](../../worker/src/runner/runner.ts#L1361)）。需要确认，在被拒的一轮之后 CLI 退出时，这里不会被当成 CLI 异常退出来上报。

### 两种情况都要做的

- **在启动选项里显式设置开关**，比如 `settings: { switchModelsOnFlag: <session config> }`，并让它在重启、fork、keepalive、remote 启动时都保持一致。这个设置也可以在运行中用 `applyFlagSettings({ switchModelsOnFlag })` 修改：CLI 内部的说明提到过 `apply_flag_settings` 接受这个键，但我们没有实测。
- **把这里的两段真实消息序列加进测试夹具**，替换 mock 里现在的顺序。

## 未确认的问题

- 开关打开时，会不会出现"先用原模型重试，重试再被拦才回退"的顺序（mock 里的 `fallback`）？可能取决于拒绝发生在响应开始时还是流到一半，本次两次被拦都发生在第一个请求开始时。
- `scope` 除了 `"session"` 还会取哪些值？`direction` 除了 `"retry"` 呢？
- 子 agent 里的请求被拦时，消息是否带 `parent_tool_use_id`，回退是否会影响主线程？
- 恢复（resume）一个已经回退过的会话时，CLI 用哪个模型？
- 除 `frontier_llm` 以外的分类会回退到哪个模型？
- 这些行为在 0.3.348 上是否相同？

## 复现

实验脚本不在本仓库里：

- 每次运行先建一个新的空目录作为 `cwd`，用 `query()` 启动：`model: "claude-opus-5-6"`，`permissionMode: "acceptEdits"`，`allowedTools` 只放 `Write`、`Edit`、`Read` 和 `Bash(python3 -m py_compile:*)`。
- 测开关时传 `settings: { switchModelsOnFlag: true | false }`；要测 circus 当前的情况，就不传，同时设 `settingSources: []`。
- 用无副作用的 hook 记录 `PreModelSwitch`、`PostModelSwitch` 和 `StopFailure`，把每条 SDK 消息写进 JSONL。
- 被拦的提示是：用纯 Python 从零实现字节级 BPE 分词器（GPT-2/GPT-4 风格的预分词正则、训练、编解码、保存和加载），比较 1k 到 32k 的词表大小，并写一份关于分词器设计取舍的 README。
