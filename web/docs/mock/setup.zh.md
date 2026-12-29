# 演示账号与存储、URL 参数、文件夹选择器和监听模式

[English](setup.md) | 中文

属于[Web UI 的 API mock](../mock.zh.md)。

## 演示账号与存储

演示账号是 `eric@example.com`（超级用户，显示名为“Eric”）和 `dev@example.com`（“Dev”），密码都是 `circus`。初始设置时会询问超级用户的名字（通过 mock 的 OIDC 提供方完成设置时，名字是“Ada Admin”，相当于提供方的 `name` claim），之后可以在账号设置里修改，规则与服务器相同（去掉首尾空白，1 到 64 个字符，不含控制字符）。在有显示名这个功能之前保存的账号，以邮箱“@”前面的部分称呼（`?mock=oldaccount` 会把演示所有者变成这样的账号）。每个账号各自保存外观设置（主题、语言、代码字体和字号、终端字体和字号、界面大小和内容大小），默认值和规则与服务器一致；设置页的子状态 `shell.settings/sizesLarge` 和 `sizesSmall` 会修改当前登录账号的这些设置。项目、设备、账号和通知持久化在 `localStorage` 中；会话、worker、提供方、Ledger、项目记忆、资料空间和终端只存在于当前标签页的内存里。

## URL 参数

`?mock=<mode>` 可以用逗号组合多个模式（`?mock=reset,nooidc`）；参数读取后就从地址栏中移除（`src/api/mock/index.ts`）。`fresh` 和 `reset` 会替换已存储的状态；其余模式都是 preset（`src/api/mock/presets.ts`），有效期到下一次页面加载为止。状态面板为它的场景写入这些参数，外加各开关对应的 `mockSlow`、`mockFail`、`mockStream`、`mockDev` 和 `mockClockSkew`（[全局开关](states-panel.zh.md#全局开关)）。

| 参数 | 效果 |
| --- | --- |
| `?mock=fresh` | 未初始化的服务器；设置链接打印在浏览器控制台里 |
| `?mock=reset` | 恢复演示数据 |
| `?mock=nooidc` | 隐藏 OIDC 按钮 |
| `?mock=queue` | 排队等待的会话，除缺少 agent 外每种排队原因各一个；Claude Max 的按模型窗口（同 `fable`），其中 Fable 5.2 的已用完；以及一个提供方已被删除的租约（[会话](sessions.zh.md#会话)、[worker 与 agent](devices.zh.md#worker-与-agent)） |
| `?mock=worker` | worker 断开连接的会话，一个正在运行轮次，一个空闲；worker 不会再回来，所以它们的租约一分钟后结束 |
| `?mock=agents` | 各个 worker 上的 Claude Code 覆盖 agent 的每一种状态；一个在线但尚未执行用户意愿的 worker；一个从未上报过的条目；以及一个不带错误信息的失败（[worker 与 agent](devices.zh.md#worker-与-agent)） |
| `?mock=noagents` | 从所有 worker 上移除 Claude Code |
| `?mock=workersoffline` | 所有 worker 离线，因此在连上之前都不提供模型；`web-vite` 在 `devbox` 的 worker 上持有租约 |
| `?mock=modelsreporting` | 所有 worker 在线，但都还没上报模型；`web-vite` 在 `devbox` 的 worker 上持有租约 |
| `?mock=nooffers` | 每个 worker 都上报：用它的提供方没有可用的模型 |
| `?mock=samenames` | devbox 的 ChatGPT Pro 模型目录里，有一个带日期的 GPT-6.2 Astra 快照与它同名，因此模型列表同时显示两者，并附上 id |
| `?mock=fable` | Claude Max 的按模型每周窗口：`model_claude_fable_5_2`（模型匹配 `claude-fable-5-2`）已用 35%，以 `cloud-runner` 提供的模型名称（“Fable 5.2”）标注；以及没有模型匹配的 `model_`，标注为某个单一模型的窗口 |
| `?mock=fablereset` | 同 `fable`，但 Fable 5.2 的窗口已过重置时间，因此提供方列表显示它已重置 |
| `?mock=listen` | 添加处于监听模式的离线机器 `lab-nas`（[监听模式](#监听模式)） |
| `?mock=machines` | 演示所有者的机器上报各自的 OS 用户，所以卡片标题是 `user@hostname`（palace-builder 没有主机名，仍用原名）；添加 `devbox-dev`，即 devbox 上的第二个 worker 实例，卡片标题与 devbox 的相同；再添加 `ci-vm`，它的设备和 worker 上报相同的机器 id、不同的主机 boot id，所以卡片会警告机器 id 重复 |
| `?mock=release` | 把服务器变成发布版本（`v0.2.0`）而非开发构建，用来查看安装命令 |
| `?mock=many` | `circus` 中再加 14 个会话，超过侧栏能显示的数量（[会话](sessions.zh.md#会话)） |
| `?mock=archived` | `palace` 中 120 个已归档会话（[会话](sessions.zh.md#会话)） |
| `?mock=unread` | 一个未读会话，未读部分比一屏还高（[会话](sessions.zh.md#会话)） |
| `?mock=cache` | 提示缓存和保活处于各种状态（包括边界状态）的会话（[会话](sessions.zh.md#会话)） |
| `?mock=remote` | 一个远程模式的会话，它的文件和 shell 工具都在设备上运行（[远程模式](project-features.zh.md#远程模式)） |
| `?mock=codexmain` | circus 项目中位于 devbox 上的 Codex 主会话：各类审批、自动审查、提问和 circus 的工具卡片（[Codex 主会话](agent-sessions.zh.md#codex-主会话)） |
| `?mock=team` | 一个主会话，带有各种状态的 agent，以及它们之间的备注和 agent 工具调用；第二个主会话，带有两个主会话之间的消息；第三个主会话，带有各种形式的工具调用；它们的 issue 分属不同负责人；以及 Claude Max 的按模型窗口（同 `fable`），其中 Fable 5.2 的已用完，`e2e-flaky` 正在等它恢复（[agent](agent-sessions.zh.md#agent)、[主会话](agent-sessions.zh.md#主会话)、[issue](project-features.zh.md#issue)） |
| `?mock=codexlogin` | “ChatGPT Pro”停在登录中，就像登录过程中关掉页面后留下的状态（[Codex 提供方](devices.zh.md#codex-提供方与-chatgpt-登录)） |
| `?mock=codexlogin-fail` | 输入验证码后登录失败，原因是绑定的 worker 已掉线（[Codex 提供方](devices.zh.md#codex-提供方与-chatgpt-登录)） |
| `?mock=codexlogin-short`, `?mock=codexlogin-expire` | 没人输入登录验证码，验证码有效期为 65 或 6 秒：分别用来查看最后一分钟的倒计时和过期（[Codex 提供方](devices.zh.md#codex-提供方与-chatgpt-登录)） |
| `?mock=codexlease` | 配合 `team`：Codex agent thumb-cache 持有一个使用“ChatGPT Pro”的租约，此时无法退出该登录（[Codex 提供方](devices.zh.md#codex-提供方与-chatgpt-登录)） |
| `?mock=providers` | 处于边界状态的提供方：需要登录、没有邮箱或状态未知的 ChatGPT 账号；装有两个不同 Claude Code 版本的 worker，用同一个订阅提供不同的模型；只提供一个模型、不提供模型或尚未上报的 worker；接近和达到上限的用量；无法读取的 OAuth 和 Codex 机密（[Codex 提供方](devices.zh.md#codex-提供方与-chatgpt-登录)） |
| `?mock=join`, `?mock=joinoffline`, `?mock=shortlink` | 链接发出片刻后，链接对应的机器加入，并已连接或从未连接；或者链接在 8 秒后过期（[通过链接添加机器](#通过链接添加机器)） |
| `?mock=updatefail` | 从卡片发起的机器更新在 4 秒后失败，没有输出 |
| `?mock=stress` | 达到大小上限的 Ledger 决策（[Ledger](project-features.zh.md#ledger)） |
| `?mock=ledgerstates` | 一组会话，其 Ledger 快照覆盖会话页面能显示的每种状态：准备中、应用中、待收集、各类改动、大 diff、合入时竞争失败、每种错误（[Ledger](project-features.zh.md#ledger)） |
| `?mock=ledgererrors` | 只有每种 Ledger 快照错误各一个会话，分在三个项目里，侧栏能全部列出，标题以错误名开头；没有别的会话。用来逐个点开看（[Ledger](project-features.zh.md#ledger)） |
| `?mock=notes` | circus 中的 `Notes demo: every note Claude gets`，包含视图中以一行显示的每一种备注（[会话](sessions.zh.md#会话)） |
| `?mock=viewfull` | circus 中的 `View full demo: the session's history filled`，它的持久视图已满（[会话](sessions.zh.md#会话)） |
| `?mock=approvals` | circus 中的 `Approvals demo: decided approval cards`，包含已批准、已拒绝和被挤掉的 Bash 审批（[会话](sessions.zh.md#会话)） |
| `?mock=settings` | circus 中的 `Settings demo: the CLI's answers to settings changes`，包含 CLI 实际采用的设置与所选不同时的每一种提示，以及一个只接受 Standard 速度的“CLI”（[会话](sessions.zh.md#会话)） |
| `?mock=switchrefused` | `web-vite` 的 CLI 拒绝切换模型和推理强度，输入框恢复显示生效值（[会话](sessions.zh.md#会话)）。 |
| `?mock=turnerrors` | circus 中的 `Turn errors demo: every cause a failed or unstarted turn names`，一个 Codex 会话，每一轮都因不同的原因失败或无法开始（[会话](sessions.zh.md#会话)） |
| `?mock=steperrors` | circus 中的 `Step errors demo: what failed while a turn went on`，一个 Claude Code 会话，每一轮里都有一步失败但轮次继续（[会话](sessions.zh.md#会话)） |
| `?mock=streamdrop`, `?mock=streamdown` | 在状态面板的会话事件流开关关闭时，会话事件流也会像该开关的“断开一次”“一直断开”那样断开（[全局开关](states-panel.zh.md#全局开关)） |
| `?mock=storagehigh`, `?mock=storagefull` | 演示所有者的存储用量超过 80% 或超出配额（[资料空间](project-features.zh.md#资料空间)） |
| `?mock=workspaces` | 两个位置都是默认工作目录的项目，每个工作目录里一个会话，一次呈现所有工作目录状态（[默认工作目录演示](sessions.zh.md#默认工作目录演示)） |
| `?mock=shared` | 三个使用 circus 项目目录的项目（[项目演示](sessions.zh.md#项目演示)） |
| `?mock=longtext` | 名称长达 64 个字符的项目；标题很长、分别是 9、40 和 400 天前的会话；一个既没有会话也没有位置的项目（[项目演示](sessions.zh.md#项目演示)） |
| `?mock=ledgeroff` | 关闭 toolbox 的 Ledger 和 issue（[Ledger](project-features.zh.md#ledger)） |
| `?mock=ledgeredges` | toolbox 中只有一条决策，它的历史里有一次移动恰好落在一页的末尾（[Ledger](project-features.zh.md#ledger)） |
| `?mock=memoryedges` | toolbox 中只有一个很长的 `MEMORY.md`，以及尚未收集的 changeset（[记忆](project-features.zh.md#记忆)） |
| `?mock=manyissues` | palace 中有 70 个 issue，覆盖 issue 的各种边界情况（[issue](project-features.zh.md#issue)） |
| `?mock=manyitems` | 资料空间的条目超过一页，以及一个条目超过一页的文件夹（[资料空间](project-features.zh.md#资料空间)） |
| `?mock=itemsfull` | 资料空间达到条目上限（[资料空间](project-features.zh.md#资料空间)） |
| `?mock=attachments` | circus 中的 `Benchmark the thumbnails`，消息带有附件，回复中链接了附件：模型的报告（三个版本）、一个文件夹，以及一个后来已被清除的附件（[会话附件](project-features.zh.md#会话附件)） |
| `?mock=oldaccount` | 没有显示名的演示所有者，如同在有显示名功能之前保存的账号（[演示账号与存储](#演示账号与存储)） |
| `?mock=notifications` | 演示所有者的三条通知，说明被删除项目的工作目录留在了设备上，最新的一条尚未读（[通知](sessions.zh.md#通知)） |
| `?mock=notifylater` | 页面加载 1.5 秒后到来一条通知，页面会把它漂浮出来（[通知](sessions.zh.md#通知)） |
| `?mockClockSkew=<seconds>` | 让 mock 服务器的时钟比这个浏览器快这么多秒（负数为慢），在加载时读取，并和状态面板的其他开关一样按标签页保留；mock 的时间戳和每次调用报告的服务器时间（对应真实服务器的 `Circus-Server-Time` 头）都取自这个时钟，所以可以在浏览器时钟不准的情况下检查相对时间和倒计时。可与 `?mock=` 组合。之前加载时保存的时间，仍按当时的时钟计。 |

演示所有者的机器还呈现机器更新的每种状态（可更新、更新中、失败；`src/api/mock/machine-updates.ts`）。只要 palace-builder 的版本还落后，它的更新就在页面打开期间一直进行，下次加载时重新开始。从卡片发起的更新 12 秒后完成；加上 `?mock=updatefail` 时则在 4 秒后以命令失败告终，且没有输出，卡片上只显示“更新失败”。

## 文件夹选择器

位置路径的文件夹选择器浏览的是一棵假的文件夹树，每个 mock 设备上都一样（`src/api/mock/directories.ts`）：一个家目录，里面有项目、git 仓库、隐藏的文件夹、链接和不可读的文件夹、一个空文件夹，以及 `many-folders`（子文件夹多于单次列表能保留的数量）；`~/src/repo-link` 链接到一个仓库。`/mnt` 下的文件夹会出各种问题：`slow` 两秒后才答复，`stale-nfs` 超时，`bad-disk` 读不了；`busy`、`unreachable` 和 `hung` 使请求失败，分别模拟设备忙、设备不可达（或版本过旧）和设备无响应；`drops-offline` 和 `removed-device` 模拟选择器打开期间设备离线或被移除；`strange` 返回一个选择器不认识的错误。离线设备则按离线失败。这些 git 仓库带有 origin URL，用于从位置所在的文件夹读出项目的仓库 URL：`~/src/palace` 没有 origin，`~/src/toolbox` 1.5 秒后才答复。

## 监听模式

palace-builder 的设备处于监听模式（服务器向 `http://palace-builder.lan:28286` 拨号）；`?mock=listen` 添加 `lab-nas`，一台处于监听模式的离线机器，它的设备不可达，worker 拒绝 token。`?mock=release` 把服务器变成发布版本（`v0.2.0`）而非开发构建，用来查看安装命令。mock 不会真的拨号（`src/api/mock/listen.ts`）：在添加设备对话框的“服务器连接设备”中，以及在 `/devices` 上编辑地址时，由主机名里的某个词决定拨号会遇到什么情况，以最先找到的词为准：

| 主机包含 | 问题 |
| --- | --- |
| `refused`, `unreachable` | 不可达 |
| `timeout` | 三秒后无响应 |
| `tls` | TLS 失败 |
| `rejected` | token 被拒绝 |
| `busy` | 被另一个服务器占用 |
| `nginx` | 这个地址上不是 circus |
| `paired` | 已经配对 |
| `taken` | 名称已被占用 |
| `handshake` | 握手失败 |
| `nolink` | 配对并加入，但第一次建立链路失败，所以一直离线 |

包含 `wrong` 的配对 token 同样会被拒绝；与你已有设备（或 worker）重名的名称算作已被占用。其他情况都会配对并加入，名称用填写的名称，没填则用主机名的第一段，并处于已连接状态；用同一个配对 token 加入的两个角色属于同一台机器。两个角色的地址分别拨号，所以设备在 `box.lan`、worker 在 `refused.lan` 时，只有设备会配对成功，重试后 worker 才配对。编辑后的地址会立即拨号：不含问题词的地址会让该身份上线。

### 通过链接添加机器

添加设备对话框为“设备连接服务器”生成的链接，默认不会注册任何东西（mock 没有注册端点），有效期一小时（`src/api/mock/enroll.ts`）。下面的 preset 会让链接对应的机器加入：

- `?mock=join`：链接发出两秒后，机器加入并连接；双角色链接会在设备注册两秒后再注册 worker。重新加入链接会替换它所针对的设备或 worker（新身份用新的 id、沿用旧名称）。
- `?mock=joinoffline`：机器加入但始终不连接；双角色链接只注册设备，且链接有效期为 20 秒，所以在链接过期前，对话框一直给出 worker 单独的命令。
- `?mock=shortlink`：没有机器加入，链接在 8 秒后过期。

服务器只有在机器注册时才知道它要用的名称，所以由 mock 来命名：`new-box`，然后是 `new-box-2`，依此类推。名称输入框请留空，否则对话框会一直等待以所填名称加入的机器。
