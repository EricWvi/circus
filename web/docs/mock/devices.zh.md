# worker 与 agent

[English](devices.md) | 中文

属于[Web UI 的 API mock](../mock.zh.md)。

## worker 与 agent

worker 只存在于标签页的内存中。演示 worker 都装有 Claude Code（离线的 `eric-win` 显示的是它最后一次上报的状态）。在 `/devices` 上发起的安装和卸载，会像真实 worker 那样执行（`src/api/mock/agents.ts`）：在线 worker 每秒报告一次下载进度，随后安装完成，或者花几秒完成卸载；离线 worker 则保留这个意愿。服务器会拒绝的请求，mock 也拒绝：给从未上报过 agent 的 worker 安装，或给上报结果中没有 Claude Code 的 worker 安装（`?mock=agents` 中的 `fresh-worker` 和 `legacy-runner`，它们的行里没有“安装”），以及在 worker 持有会话租约时卸载（`?mock=queue` 中的 `devbox`）。`?mock=agents` 还会添加：在线的 `pending-box`，它尚未执行用户的意愿（安装 Claude Code、卸载 Codex），所以只要页面开着，这些意愿就一直等着它；从未连接过的 `new-runner`，带有一个它从未上报过的 Claude Code 条目（在它连接之前就为它选好了提供方；给它安装会以从未上报为由被拒绝）；以及 `arm-runner`，它安装失败但没有错误信息。当可以运行某个会话的在线 worker 都没装 Claude Code 时，会话以 `agent_not_installed` 原因等待。如果会话所在位置的设备所属的机器上有 worker，并且该 worker 在创建会话时提供了会话的模型，会话就只在这个 worker 上运行（本机模式）；否则，或者机器上没有 worker 时，任何 worker 都可以接手（远程模式）。会话详情会写明是哪一种（`local`），本机模式的会话只能在本机 worker 的模型中选择。

提供方同样只存在于标签页的内存中。每个提供方记录使用它的 worker，并为每个使用它的在线 worker 记录该 worker 借助它能提供哪些模型（`workerModels`），计算方式与 worker 探测时上报的一致：对 Claude Code，每个别名取提供方映射到的模型 id（不带名称），没有映射时取 worker 的 CLI 版本把别名解析成的模型（2.1.3：Fable 5.2、Opus 5.5、Sonnet 5.5、Haiku 5.5；更旧的版本为 Fable 5.1）；对 Codex，取提供方的模型目录。会话保存的是这些真实的模型 id（种子数据没有指定时为 `claude-opus-5-5`），从不保存别名；持有租约的会话，详情里会写明租约所在的 worker（`leaseWorkerId`）；种子数据中持有租约却没写 worker 的会话，由第一个使用其提供方的在线 worker 持有。Claude Code 在 `cloud-runner` 上使用“Claude Max”（一个 OAuth token），在 `eric-mbp` 上使用“Anthropic”，在 `devbox` 上使用“Team proxy”；`eric-win` 还没有提供方，所以它的标签会注明这一点，位置在它上面的会话会在其他 worker 的模型中选择，并以远程模式运行。新会话列出所有装了 Claude Code 且选好提供方的 worker 的模型，会话所在设备那台机器上的 worker 的模型排在最前。“Claude Max”带有 CLI 上报的用量（五小时窗口 41%；每周窗口 80%，带警告；每周 Opus 窗口已过重置时间，因此显示为已重置；还有一个界面不认识名称的窗口；`?mock=fable` 会添加按模型的每周窗口）。按模型的窗口以如下方式标注：优先用其提供方所提供的、id 转为小写后恰好等于该窗口模型匹配的模型的显示名；其次用 id 包含该匹配的模型（`claude-fable-5-2[1m]`）的显示名；再次用任一提供方的 worker 给这个匹配起的名称；最后用匹配本身。会话的上下文卡片只显示适用于会话模型的按模型窗口。所有模型选项都使用 worker 给出的模型名称。用它取得租约的会话每回复一次，它的用量就略微上升。“Legacy key”的机密无法读取，在 `?mock=queue` 把它分配给 `eric-mbp` 之前，没有 worker 使用它。在 `/devices` 上为 worker 选择提供方，会从它接手的下一个会话开始生效；删除正被某个 worker 使用、或正被某个会话的租约使用的提供方会被拒绝。当可以运行会话的 worker 都没有提供方时，会话以 `no_provider` 等待；当它们都不能用自己的提供方提供会话的模型时，以 `model_unavailable` 等待。持有租约的会话只能切换到租约所在 worker 用租约的提供方能提供的模型。worker 只有在线、且 agent 已按其构建对应的版本安装时，才会提供模型；当所有可能运行某会话的 worker 都提供不了模型时（离线、尚未上报或上报为空），模型选择器会说明原因，页面每 10 秒重新读取一次 worker 和提供方。

### Codex 提供方与 ChatGPT 登录

`devbox` 上装有 Codex（选择了“ChatGPT Pro”），`eric-mbp` 上也装有（还没选提供方，所以它的标签提示选择一个）；其他在线 worker 上报未安装，`eric-win` 从未上报过 Codex。演示自带两个 Codex 提供方：一个是“ChatGPT Pro”，绑定到 `devbox` 的 worker 的 ChatGPT 登录，以 eric@example.com 登录 Pro 套餐，模型目录是 `devbox` 上报的八个模型（默认的 GPT-6.2 Sol、Astra 和 mini，各带推理强度和速度选项，另有五个只知道 id 的旧模型，多到足以让这一行折行），还有 Codex 的五小时窗口和每周窗口；另一个是“OpenAI API”，一个 API key，目录里有其中两个模型。新会话在 Claude Code 的模型之后列出 Codex 的模型，选择其中之一就会创建 Codex 主会话（[Codex 主会话](agent-sessions.zh.md#codex-主会话)）。

新建的 Codex 提供方如果用 API key，会立刻拿到模型目录，每个使用它的 worker 都会上报这个目录。新建的 ChatGPT 提供方必须绑定到一个上报过 Codex 的 worker（离线或没装 Codex 都可以；从未上报过的 worker 会被拒绝）；它一开始未登录，没有模型。绑定的 worker 和 Codex 提供方的凭据都不能更改，Codex 提供方不接受环境变量，worker 的 Codex 标签只提供 Codex 提供方：ChatGPT 登录只能在其绑定的 worker 上选用（在其他 worker 上会列出但禁用，并显示所绑定 worker 的名称；mock 和服务器一样拒绝这种选择）。

登录过程是脚本模拟的（`src/api/mock/codex-login.ts`，只存在于本标签页的内存中）。先退出“ChatGPT Pro”的登录（有会话用它持有租约时会被拒绝），再点登录：一秒半后，worker“给出”一个用于 `https://auth.openai.com/codex/device` 的验证码，有效期 15 分钟；再过二十秒登录成功，模型目录和最新用量随之恢复。取消（或关闭对话框）会让登录以“已取消”结束；绑定的 worker 在给出验证码或完成登录之前离线，登录以失败结束；在 `devbox` 离线、未装 Codex、已经登录或已有另一次登录进行时发起登录，会被拒绝，对话框会说明是哪种情况。登录进行期间删除提供方会被拒绝。如果 Codex agent 的 ChatGPT 提供方未登录，它会以 `model_unavailable` 等待，因为此时提供方没有模型目录。登录进行期间，提供方带有这次登录的 `login_id`（`codexLoginId`）。`?mock=codexlogin` 让“ChatGPT Pro”退出登录，并留下一个进行中却没人跟进的登录，就像登录过程中刷新了页面：它所在的行可以重新查看验证码（对话框会跟踪这次登录；关闭对话框即取消），也可以直接取消。这次登录不会自己完成：它会一直进行，直到被取消或验证码过期。

preset 会改变本次页面加载中所有登录的脚本，包括 `?mock=codexlogin` 留下的那次：加 `?mock=codexlogin-fail` 时，登录在开始五秒半后失败（服务器给出的原因是“绑定的 worker 已断开连接”）；加 `?mock=codexlogin-short` 或 `?mock=codexlogin-expire` 时，没人输入验证码，验证码有效期为 65 或 6 秒，分别用来查看倒计时的最后一分钟和过期。`?mock=codexlease`（配合 `?mock=team`）让 team 演示里的 Codex agent thumb-cache 持有一个使用“ChatGPT Pro”的租约，就像 Codex agent 在轮次结束后仍保留租约那样：因此退出登录会被拒绝。

`?mock=providers` 添加处于边界状态的提供方：“ChatGPT Team”（绑定到 `eric-mbp`，账号需要重新登录）；“ChatGPT Plus”（绑定到 `eric-mbp`，`eric-mbp` 的 Codex 正在用它，已登录但没有邮箱，目录里只有一个模型，Codex 的主窗口用量 86%、次窗口 100%，另有第二个桶的主窗口没有重置时间）；“ChatGPT Home”（绑定到 `eric-win`，它离线，现在上报了 Codex，账号状态未知；ChatGPT 表单把 `eric-win` 标为离线）；“OpenAI staging”（一个无法读取的 Codex API key，还没有模型目录）；“Claude Pro”（一个已达五小时限额的 OAuth token，每周窗口 88% 但没有状态，Sonnet 的每周窗口没有重置时间）；以及“Old Max”（一个无法读取的 OAuth token）。另外加入三个 worker：`old-runner`，它的 Claude Code 版本较旧（2.1.1），用“Claude Max”提供的是 Fable 5.1，而 `cloud-runner` 提供的是 Fable 5.2，它的 Codex 使用“OpenAI staging”，但用它提供不了任何模型；`late-runner`，使用“Anthropic”，尚未上报模型；`stale-runner`，它过时的 Claude Code 用“Anthropic”上报不出任何模型。

### 设备页上的失败

接口失败开关（[全局开关](states-panel.zh.md#全局开关)）可以呈现设备页上的各种失败；在表中所说的步骤之前打开它（加载时就发生的失败，打开后重放场景）：

| 显示 | 要失败的调用 | 错误码 |
| --- | --- | --- |
| 无法加载机器 | `machines.listDevices` | 任意 |
| 无法加载提供方 | `modelProviders.listProviders` | 任意 |
| 添加对话框等待机器加入时，列表加载失败 | 生成链接之后的 `machines.listDevices`（或 `listWorkers`） | 任意 |
| 链接过多 / 没有公开 URL | `machines.createEnrollLink` | `resource_exhausted` / `failed_precondition` |
| 无法加载监听命令 | `machines.getServerVersion` | 任意 |
| 连接失败 / 重新加入的目标在线 / 目标已不存在 | `machines.connectMachine` | `internal` / `failed_precondition` / `not_found` |
| 无法修改拨号地址 | `machines.setDialAddress` | 除 `invalid_argument` 外任意 |
| 设置 integrator 授权失败 / worker 已不存在 | `machines.setWorkerGrant` | `internal` / `not_found` |
| 删除失败 | `machines.deleteDevice`, `machines.deleteWorker` | 除 `not_found` 外任意（`not_found` 算作已删除） |
| 要更新的机器已不存在 / 没有可用的更新 / 更新未能开始 | `machines.updateMachine` | `not_found` / `failed_precondition` / `internal` |
| 安装被拒绝：从未上报 / 不支持 / worker 已不存在 | `machines.setWorkerAgent`（安装） | `failed_precondition` / `invalid_argument` / `not_found` |
| worker 的提供方已不存在 / 已绑定到别的 worker | `machines.setWorkerAgentProvider` | `not_found` / `failed_precondition` |
| 取消登录失败 | `modelProviders.cancelCodexLogin`，配合 `?mock=codexlogin` | 任意 |
| 登录因其他原因被拒绝 | `modelProviders.startCodexLogin` | `failed_precondition`（或其他任意错误，原样显示） |
| 遗留的进行中登录已不存在 | `modelProviders.getCodexLogin`，配合 `?mock=codexlogin`，然后查看验证码 | `not_found` |
| 登录正在重连 / 登录失败但没有原因 | `modelProviders.watchCodexLogin` | `unavailable` / `not_found` |
| 退出登录因其他原因被拒绝 | `modelProviders.logoutCodex` | `failed_precondition`（或除 `unavailable` 和 `deadline_exceeded` 外的其他错误，这两个会显示为 worker 没有答复） |
| 提供方已不存在 / 超过上限 / 在别处被修改 | `modelProviders.updateProvider`（或 `createProvider`） | `not_found` / `resource_exhausted` / `aborted` |
