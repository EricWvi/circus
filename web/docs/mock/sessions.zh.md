# 会话与项目演示

[English](sessions.md) | 中文

属于[Web UI 的 API mock](../mock.zh.md)。

## 会话

会话由 `src/api/mock/sessions.ts` 管理，每次页面加载时，仍然存在的演示项目都带着各自的演示会话。其中：一个在等待审批（`Fix flaky auth token refresh tests`；和控制面一样，审批会一直等到有人决定，一个会话最多有 32 个待处理请求，工具审批和提问合计，新请求会挤掉最早的那个待处理工具审批）；一个被中断（`Rewrite the dotfiles installer in Go`）；一个已损坏（`Migrate thumbnailer to libvips`）；一个只读，因为它的最后一次回复超出了会话 transcript 上限（`Spike: QUIC transport for the worker link`）；一个里用户停止了正在运行的 Bash 调用（`Add a health check endpoint`）；还有一个带后台 Bash 任务（`Speed up the end-to-end suite`）：一个已完成，一个失败，一个被用户停止，一个随 worker 一起丢失，还有一个开发服务器仍在运行。停止和丢失的备注在这些任务的结束行里。和重新加载后一样，开发服务器的输出预览（从会话标题栏的后台任务列表打开）会一直等待输出，直到有人在看这个会话、mock 的 worker 再次发布输出为止，每两秒一次。每条消息都会得到一段简短的脚本回复：流式文字、一次 Bash 调用和更多文字，文字在 Markdown 中引用这条消息（`About your message ("…")`），所以用 Markdown 写的消息会显示为渲染后的 Markdown（下文的魔法词 `markdown` 一次展示所有种类）。包含“approve”的消息改为请求批准运行它的 Bash 调用，批准后才运行。包含“run the tests”的消息运行一次 Bash 调用，输出长到要在卡片里滚动；运行期间，它到目前为止的输出会实时发布（`tool_output`）三次，和 worker 对前台命令所做的一样，然后才是它的结果。包含“look around”的消息会发起多次调用（Bash 和 Read，有些行比卡片还宽），中间穿插思考，轮次结束后分成两组；最后一次调用之前的文字以叙述摘要的形式出现（一个签名标明这一点的思考块），先作为思考流式显示，然后显示为普通文字。包含“background”的消息启动两个后台 Bash 任务，和 Claude Code 使用 `run_in_background` 时一样：一个是端到端测试套件，输出每两秒增长一次，持续约三十秒后完成（退出码 0）；另一个是 `go vet`，约六秒后失败（退出码 1）。它们的实时输出和 worker 一样每两秒发布一次。如果任务结束时没有轮次在运行，Claude Code 会为它的通知开始一轮，给出简短回复。停止任务（通过卡片上的停止按钮、输出预览上的停止按钮，或会话标题栏后台任务计数背后的列表）会让任务以“已停止”结束，输出末尾加上 `[killed]`，随后这一轮以“用户停止了该任务”的备注开始；停止一个已经不在运行的任务会以 `not_found` 失败。包含“401”的消息会让本轮失败，方式和提供方拒绝 key 时的 Claude Code 一样：它自己的“Failed to authenticate”文字加一个错误结果。新会话需要一个用户的某个提供方能提供的模型，推理强度和速度也必须是该模型支持的；没给推理强度时，和服务器一样采用模型的起始推理强度（模型有默认值就用默认值，比如 Codex 模型目录中的默认值；否则用 `medium`；再否则用第一个）。演示中的 Claude 模型：Fable 和 Opus 支持 Fast，Sonnet 不支持，Haiku 既没有推理强度选项也没有 Fast。每条消息都带上输入框里选的模型和推理强度，它们随即成为会话的设置（为会话模型以外的模型选的速度，也会随下一条消息一起带上）；新模型不支持会话当前的速度时，速度改为 standard；会话的 CLI 原地切换，从下一次回复起，回复和上下文报告里都是新模型的名字。会话持有租约时，提供方不提供的模型会以 `failed_precondition` 被拒绝，和服务器一样。新会话以创建时指定的权限模式开始（未指定时为 `auto`），使用所请求的速度；和控制面一样，mock 接受 Claude Code 的任何模式。请求声明它是编排者时它就是（新会话页面上的复选框，默认勾选），否则不是，和服务器一样；用同一个 key 重试时，这一项必须和原请求相同，请求的其他部分也一样。mock 的 agent 并不依赖这个设置。主会话的输入框会立即修改权限模式和速度（`UpdateSession`，Claude Code 和 Codex 主会话都一样；对 agent 会被拒绝），并实时广播这一修改（`settings`），和控制面一样。没有租约时，生效值立即就是所选的值，下一轮启动的 CLI 会采用它；有租约时，生效值暂时未知（`effective_permission_mode`、`effective_speed` 不设置），直到“CLI”在一个轮次步骤之后采用它，mock 再广播一次。这只发生在当前标签页：其他标签页要等再次读取会话时才知道。停止轮次和让损坏的会话继续，都和服务器一样；删除会话也一样，不论会话处于什么状态：会话立即消失（运行中的轮次及其后台任务随之停止，打开着的流以未找到结束），再删一次会以 `not_found` 失败。删除项目时，其下的会话也按同样方式删除。

归档和服务器一样：在项目的会话列表页（行的右键菜单，若该行已选中则作用于所有选中的行；或选择模式下标题处的操作）或会话的菜单中归档，会话会移到项目的“已归档”部分，该部分每次读取 50 个；给它发消息或处理它的某个审批，会把它恢复回来。两个开关为这些列表添加会话，只在当次页面加载有效：`?mock=many` 给 circus 加 14 个，超过侧栏为单个项目显示的数量（侧栏显示十个，其余给出链接）；`?mock=archived` 给 palace 加 120 个已归档会话，用于“已归档”部分的分页。`Which Vite version does web use?` 和 `Spike: QUIC transport for the worker link` 有尚未合入的 Ledger 改动，所以删除它们时（无论单独删还是和其他会话一起删），都会先要求丢弃这些改动；在 mock 中新开的会话里（项目开启了 Ledger），包含“ledger”的消息会产生这样的改动。

未读状态和服务器一样：轮次结束（无论结果如何）以及新的审批或提问会让会话变为未读，用户自己发的消息和回答不会；会话页面可见、并且对话在屏幕上时会把会话标为已读（全屏视图显示其他标签页、浮动输入框又没有展开时不标）。列表用粗体显示未读会话；只是空闲的未读会话，在状态标记的位置显示一个小的实心圆点，其他状态保留自己的标记。会话列表页上行的右键菜单、列表的选择模式以及会话的菜单都可以把会话标为已读或未读（把当前打开的会话标为未读，会跳到项目的新会话页面）。三个演示会话初始为未读，已读位置在之前某一轮的末尾，所以打开它们的页面时，未读分隔线位于那之后第一条消息的上方：`Fix flaky auth token refresh tests`（在审批卡片上方）、`Migrate thumbnailer to libvips`（在损坏轮次的错误上方）和 `Speed up the end-to-end suite`（在 Claude 关于 `go vet` 的报告上方，任务结束行之后）。每次页面加载都会把它们重新设为未读。`?mock=unread` 给 circus 添加 `Write up the worker protocol`，它是未读的，分隔线下方有四条长回复，所以打开页面时会滚动到分隔线处，而不是末尾。mock 会保存每个用户的自动归档设置（初始为 14 天），但不会据此归档任何东西。

重连由状态面板的会话事件流开关触发（[全局开关](states-panel.zh.md#全局开关)），失败的调用（消息未送达、保活开关或重命名被拒绝）由它的接口失败开关触发：`sessions.sendMessage` 以 `unavailable` 失败时，消息显示为无法连接服务器；以 `failed_precondition` 失败时显示为只读；以其他错误码失败时显示为未发送。更多情况（按需制造损坏的 transcript），请连接控制面并使用脚本化 worker 运行（[control-plane.zh.md](../control-plane.zh.md)）。

`?mock=viewfull` 给 circus 添加 `View full demo: the session's history filled`，它的持久视图已经像服务器达到 64 MiB 上限时那样被填满（`Session.view_truncated`）：早先一个大到无法保留的响应显示为占位，对话以一行“历史过大”的提示结尾，从填满那一刻起，mock 只保留轮次边界，不保留其内容（`Recorder.durable`）。在这里发送的消息会被接收但不保留（`SendMessage` 返回的 `event_seq` 为 0）：消息和其他消息一样显示为已发送（对话末尾那一行说明了它为什么重新加载后不在），回复照常流式显示，但重新加载后就没了。`?mock=notes` 给 circus 添加 `Notes demo: every note Claude gets`，它的两轮里包含视图中以一行显示的每一种备注，措辞与 worker 和控制面相同：新租约的恢复备注（历史缺失、上一轮被中断、一次被恢复的设备调用、一个丢失的后台任务、一个被停止的后台任务）、设备调用的迟到通知、快照收集器的 Ledger 备注（问题、已合入、已丢弃）和记忆备注（问题、已丢弃）、一种 Web 不认识的备注，以及 agent 和另一个主会话发来的、格式不同寻常的备注（没有 `<agent-notification>`；没有用户，也不是 `<peer-notification>`）。`?mock=approvals` 给 circus 添加 `Approvals demo: decided approval cards`，包含 Claude 请求的三次 Bash 审批，每个都仍以审批卡片的形式留在调用原来的位置，并写明结果：一个已批准（重试在下一轮作为独立的调用运行），一个已拒绝，还有一个在有人决定之前就被更新的请求挤掉了。`?mock=settings` 给 circus 添加 `Settings demo: the CLI's answers to settings changes`，一个 Claude Code 主会话，带有控制面在 CLI 实际运行的设置与所选不同时记录的提示（`setting_changed`）：切换模型后退回的权限模式、被 CLI 报错拒绝的模式、与所选不同的模型（按 worker 给出的名称显示），以及与所选不同的速度（有的带 CLI 给出的原因，有的不带；原因只在开发者模式下显示）。它的“CLI”只接受 Standard 速度（`extra_usage_disabled`，相当于关闭了额外用量的账号）：选择 Fast 会再记录一条提示，时机是下一轮启动 CLI 时（在那之前会话不持有租约），若会话持有租约则立即记录，随后会话的速度变回 Standard。这条提示只是对话里的一行，会话的操作错误行里不显示。切换模型的消息会让 Claude Code 退出 auto 模式（变为 `default`），这被记录为 CLI 自己做的修改。

使用 `?mock=switchrefused` 时，`web-vite` 的 CLI 会保留原来的模型和推理强度。选择另一种模型或推理强度并发送消息后，对话中会出现一行 `setting_changed`，写明所选值和生效值。`settings` 事件会触发输入框刷新，恢复显示原值。若你已做了新的选择，输入框会保留新选择。状态面板的 `session.composer` 下可以分别演示这两种情况。

`?mock=turnerrors` 给 circus 添加一个位于 devbox 上的 Codex 主会话 `Turn errors demo: every cause a failed or unstarted turn names`（`turn-errors`）。其中四条消息没能开始一轮，各带一个 scope 为 `start` 的 worker ERROR（租约在轮次开始前结束，消息继续等待）：三条的 code 说明了原因（`agent_not_installed`、`cwd_not_directory`、`device_unavailable`；真实的 worker 会重试同一条消息，这里各用一条自己的消息），一条没有 code（读取设备的项目上下文超时）。九轮失败了：七轮是 Codex 错误，视图能说明其中的 `codexErrorInfo`（额度用完、消费上限、限流、过载、上下文窗口、未授权、模型不存在），一轮的错误信息是视图不认识的，还有一轮是 worker 的内部错误。消息都是 worker 和 Codex 自己的原话，只有开发者模式才显示。`?mock=steperrors` 给 circus 添加一个 Claude Code 主会话 `Step errors demo: what failed while a turn went on`（`step-errors`），它的每一轮里都有一步失败了但轮次继续，各带一个 scope 为 `step` 的 worker ERROR，显示为一行安静的提示：控制面拒绝的一次审批和一次提问、一个太大无法发布的事件、超时后直到轮次结束仍未收到应答的模型切换和推理强度切换（切换模型的那一轮还用一行 `setting_changed` 显示了 CLI 拒绝的速度），以及一个没有 code 的错误（CLI 的 `auto_mode_no_server_check` 通知）。最后一轮在某一步失败之后失败了：安静的提示之后是这一轮自己的失败行。

消息中包含下面这些魔法词时，会展示 Claude Code 自带工具的卡片（`src/api/mock/session-words.ts`）：

- `all tools`：Web 有卡片的每种原生工具各调用一次（Glob、Grep、WebSearch、WebFetch、TodoWrite、Agent、MultiEdit、Skill、ExitPlanMode、TaskStop、Bash、Read、Edit、Write、NotebookEdit），其中一次 WebFetch 失败，还有一次 Bash 调用被权限模式拒绝；然后是 Read、Edit、Write、NotebookEdit、Grep 和一次读取图片的 Read，各自单独夹在文字之间，这样它们所在的分组会显示调用自己的标签；
- `file cards`：Read、Edit 和 Write 卡片，提到的都是 mock 设备上有的文件（[文件](files.zh.md)）：三次读取放在一起（工作目录里的 `src/server/handler.go`、主目录里的 `.gitconfig`、`/etc/hosts`），然后是对 `README.md` 的 Edit 和对 `docs/design.md` 的 Write，各自单独夹在文字之间；每张卡片的文件名都会在标签页中打开这个文件；
- `file paths`：写在文字里、用 ⌘/Ctrl+点击打开的文件路径（[文件](../design/files.zh.md#文本里的路径)）：在正文、行内代码（带 `:12` 行号）和一个代码块里，然后是一张列出 `src/lib` 和 `src/server` 的 Bash 卡片、一张带 `路径:行号:` 行的 Grep 卡片，以及一张列出 `docs` 的 Glob 卡片，都是 mock 设备上有的文件；
- `tool running`：一次会运行十分钟（或直到被停止）的 Bash 调用；
- `tool output`：一次 Bash 调用（`npm run build`），一次写一行，运行期间实时发布（`tool_output`），然后继续运行十分钟（或直到被停止）；
- `tool output long`：同上，但换成一次测试运行，写出的内容远超发布的 8 KiB，所以只显示末尾（`truncated`）；
- `tool output done`：构建写完输出后，它的结果取代实时输出，这一轮再继续运行十分钟；
- `tool cut off`：Bash 调用运行期间 worker 丢失：本轮以中断结束，调用显示为被截断；
- `tool no result`：本轮的结果到达时，某个调用还没有结果（它的结果对视图来说太大）：调用以“没有结果”结束；
- `think`：思考流式显示几秒，然后显示“思考了 12 秒”（来自 Claude Code 的 `thinking_duration_ms`）；
- `markdown`：一段包含各种 Markdown 的回复：标题、列表、任务列表、引用、表格、长代码块、Mermaid 图表、数学公式、一张图片和一张缺失的图片、原始 HTML、issue 引用、一个决策链接（显示为文字）和一个资料空间标签；
- `code fences`：一段包含多种围栏的回复：TypeScript、Python、Bash、JSON、diff、Rust（写作 `rs`）、YAML、一种应用不上色的语言（`hcl`）和不写语言的围栏，另有行内代码；
- `delete me`：一段简短回复，三秒后会话被删除，效果同 DeleteSession，而它的页面仍开着；
- `not installed`：worker 上没有与其版本对应的 Claude Code：轮次开始前它报告一个 scope 为 `start`、code 为 `agent_not_installed` 的 ERROR（“无法开始这一轮：……”），消息继续等待，和真实的 worker 一样。

下面这些魔法词展示提问和审批的边界情况：

- `question one`：单个问题；
- `question unsent`：问题始终没送到用户那里：worker 把这一情况告诉了 Claude，本轮结束（卡片上写着问题没有送达你）；
- `question unshowable`：一个其中的问题无法读取的提问请求：它的卡片只能被关闭；
- `approval without reason`：显示一个来自 `canUseTool`、没有决定原因的 Bash 审批。

消息中包含下面这些魔法词时，会展示会话存储的各种行为：

- `history full`（或 `transcript full`）：回复超出会话的 transcript 上限，会话从此永久只读：待处理的提问过期，worker 关闭它的 CLI（运行中的后台任务以原因 `session_released` 结束）并释放会话，本轮以中断结束；
- `storage full`：消息进入等待，和用户存储（会话、附件和资料空间合计）已满时一样排队，直到删除某个会话或资料空间条目；
- `workers full`：消息进入等待，和所有可以运行该会话的 worker 都满载时一样排队，直到另一个会话的轮次结束或删除某个会话。

包含“large image”的消息会读取设备上一张大到超出会话事件限制的截图，所以结果里用 worker 的 `circus_image_omitted` 块代替图片（卡片提示图片太大，无法预览），随后读取一张附件图片（`mcp__circus__attachment_read`：副本的说明和图片，显示在通用卡片中）。

下面这些魔法词展示链接和模型的附件工具：

- `library links`：一段链接资料空间文件（`circus://library/...`）的回复：一个文件、一张图片、一个 SVG、文件夹中的一个文件、一个文件夹、一个后来被删除的条目，以及一个不属于资料空间的 circus 链接（显示为文字）；
- `attachment links`：一段链接 `?mock=attachments` 会话中附件（`circus://attachment/...`）的回复：报告的最新版本和第一个版本、一张截图、文件夹中的一个文件和这个文件夹、已清除的 trace，以及一个不属于任何会话的附件（在其他会话中读取时都是未找到）；
- `attachment upload`：模型把会话 `.circus/local/` 下的一份报告上传为附件（`mcp__circus__attachment_upload`，无需审批），回复中链接它；`attachment update` 接着上传它的新版本。

带附件的消息会先把附件传到设备上：流会实时报告这一过程（`ATTACHMENT_TRANSFER`，先 active 后 done），持续五个步骤，消息里写了 `slow transfer` 时则持续一分钟，之后本轮才把消息交给模型。

每次回复后，mock 都像 worker 那样报告上下文（`KIND_CONTEXT`）：每个响应之后实时报告，轮次结束时记录下来；用量从 1,000,000 token 窗口中的约 15k token 开始增长，到 967,000 时自动压缩。输入框旁的圆环显示这个用量；当会话的提供方是 Claude 订阅（`Claude Max`，一个 OAuth token）时，圆环的卡片还显示该提供方的用量，比如 `palace-builder` 上的会话，它们由使用该订阅的 `cloud-runner` worker 接手。消息中包含下面这些魔法词时，会展示只有 SDK 通知才会报告的情况（`KIND_SDK_NOTICE`）：

- `context 50` 或 `context 90`（任意数字）：回复后上下文用量为该百分比（圆环从 50 起变为琥珀色，从 90 起变为红色）；
- `compact`：一次手动压缩，和 CLI 处理用户输入的 `/compact` 时一样（轮次开始前显示几秒“正在压缩上下文”，然后边界、摘要和 CLI 的回答都显示在同一行里）；
- `retry`：三次 API 重试，间隔一秒（529，过载），然后回复；
- `ratelimit`：达到五小时限额：限额卡片、CLI 的合成错误（隐藏）和一个失败结果；
- `ratewarn`：警告五小时窗口已用 90%，然后回复；
- `refusal`：安全机制中止了响应；显示 CLI 的一行提示、它给模型的备注，然后是回复；
- `fallback`：同 `refusal`，但重试也被拒绝：CLI 撤回那次响应，并在会话余下的时间里改用 `claude-opus-4-8`（模型按钮上会出现标记）；
- `declined`：被拒绝且没有可换的模型：一行错误和 CLI 的合成错误（隐藏）。

在这些魔法词后面加参数，可以展示其他变体：

- `retry 429`、`retry 500`、`retry other`：分别因限额、服务器错误或其他原因重试两次；
- `ratelimit` 和 `ratewarn` 加上 `weekly`、`opus`、`sonnet` 或 `unnamed`（Web 不认识名称的窗口）：该窗口达到或接近限额（每周窗口在三天后重置，所以时间会连同日期一起显示）；`notime` 去掉已达限额的重置时间，`nopercent` 去掉警告中的百分比；
- `autocompact`：CLI 在轮次中途自行压缩，通知里带有压缩前后的 token 数；`autocompact pre` 只带压缩前的 token 数；`compact pre` 和 `compact bare`：用户输入的 `/compact`，通知里只有压缩前的 token 数，或者什么都没有；
- `fallback once`（只有一次响应换模型，会话保留原模型）、`fallback nocategory`、`fallback unnamed`（不带模型名称）；`declined nocategory`、`declined unnamed`。

每次报告上下文时，mock 还会像控制面那样维护主线程的提示缓存（`src/api/mock/keepalive.ts`）：缓存在报告一小时后过期（即会话的 `Session.cache`，以 `KIND_CACHE` 实时广播），输入框在圆环右侧倒数剩余分钟数，有保活尝试已排期或正在进行时除外。圆环的卡片里有保活开关（`UpdateSession` 带 `keepalive`，对已归档的会话会被拒绝；归档会关闭它，并实时广播）。打开后，尝试遵循服务器的时间安排、重试和上限（[docs/operations.zh.md](../../../docs/operations.zh.md#提示缓存保活)）：如果在窗口期内打开，尝试立即开始，持续四秒，记录为 `KIND_KEEPALIVE`（开发者模式会把它和 API 请求一起列出，但从不算作活动或未读），并让缓存的寿命重新计时。同一次过期连续三次尝试失败后，保活以 missed 停止。缓存已过期时，保活等待下一轮；在会话的第二轮之前（mock 以此代替“已恢复过一次”：此时前缀还不稳定），等待第一次恢复。新的一轮会重新启动已停止的保活。消息中包含下面这些魔法词时，会展示缓存的各种情况：

- `5m cache`：会话的 CLI 从那次回复起要求 5 分钟层级，所以保活尝试在回复 3 分钟后进行；
- `prefix changed`：会话的下一次尝试读到的 token 远少于它的上下文，所以保活停止（`prefix_changed`）；
- `keepalive fails`：会话接下来的三次尝试都失败，所以保活重试两次后停止（`missed`）。

`?mock=cache` 给 circus 添加一组缓存和保活处于各种状态的会话，只在当次页面加载有效，每个会话都以它展示的内容命名：分钟数在倒计时（1 小时层级剩 51 分钟，5 分钟层级剩 4 分钟，以及不到一分钟、看着就会过期的）、已过期，以及开关打开时的：已排期、进行中（会话打开几秒后结束）、等待第一次恢复、等待下一轮，以及因各种原因停止（达到上限、前缀改变、missed、提供方不可用）。保持着缓存的会话带有各种结果的尝试记录。它还添加了 mock 自身的计时永远走不到的状态（`src/api/mock/session-edges.ts`），这些状态保持种子数据的样子，直到下一轮或开关变化：已排期但还没有时间、进行中但没有开始时间、因 Web 不认识的原因停止，以及一个层级 Web 不认识的缓存，带一次结果和层级 Web 都不认识的尝试（在开发者模式中列出）。

`?mock=queue` 还添加一些会话，它们等待的原因是 mock 的调度器自己永远不会给出的，会一直保持，直到被放行：`Update the Windows terminal profile`（toolbox，在离线的 `eric-win` 上以远程模式运行：`device_offline`）、`Revisit the old quota spike`（circus：`restoring`，历史正从冷存储恢复）和 `Draft the v0.3 release notes`（circus，以远程模式使用 Fable 5.2：`quota_exhausted`，在页面加载 2 小时 13 分钟后解除，届时 Claude Max 的 Fable 5.2 窗口（`model_claude_fable_5_2`，被同一个 preset 用完）重置；mock 本身不判断用量）。它还添加 `Lease demo: its provider was deleted`，一个空闲会话，其租约指向一个已不在列表中的提供方，所以它的模型面板会说明这一点。（服务器不允许删除仍被租约使用的提供方；这个场景用来表示 Web 读到这种租约的情况。）

在项目默认位置（空路径）启动的会话，会在设备上等待那个工作目录（`src/api/mock/workspaces.ts`，和会话一样只存在于本标签页的内存中）：先是等待中，一秒后变为准备中，再过几秒就绪（已克隆；没有仓库 URL 时为已新建）；之后会话的消息才会得到回复。项目的仓库 URL 可以选择其他结果：包含 `offline` 的 URL 先等设备几秒，`outdated` 一直等待 circus 更新，`slow` 克隆半分钟（几秒后转入后台），而 `not-empty`、`mismatch`、`clone-fails` 和 `no-space` 会让第一次尝试以相应原因失败（之后点“重试”会成功）。使用 `remove-fails` 时，随项目一起删除工作目录会失败。离线设备（`eric-win`）会一直等到它上线；在线的 Windows 设备以不支持失败。名称包含 `flaky` 的设备，在项目删除请求到达时掉线，所以它的工作目录被保留（删除写入的通知会说明这一点）。

### 草稿会话

项目的草稿会话（`Session.draft`：第一条消息之前新会话页的标签页，见[新会话页](../design/new-session.zh.md)）的行为和控制平面一样，在 `src/api/mock/backend.ts` 里：`CreateDraftSession` 为每个项目在请求的位置创建一个（默认位置的工作目录和会话一样准备），或者原样返回已有的那个（`existing`）；任何列表都没有它（会话列表，包括已归档的，以及资料空间的会话），`SendMessage`、`UpdateSession`、`SetSessionsArchived` 和 `SetSessionsRead` 拒绝它（`failed_precondition`）；`GetSession`、`WatchSession` 和 `DeleteSession` 接受它（带 `draftOnly` 的 `DeleteSession` 只删除草稿会话：它已经是会话时返回 `failed_precondition`）。`MoveDraftSession` 先结束它的终端（以 `session_moved` 关闭），再把它放到新位置，并在它的事件流上记录工作目录在哪里：默认位置的工作目录，或者路径位置上的 `{"state":"none"}`；它自己的位置不做任何改变。创建、移动、打开终端或添加附件都会更新它的最后活动时间。带 `draftSessionId` 的 `CreateSession` 把它就地变成会话（同一个 id、名字、终端和附件；它在别的位置时在 `location_index` 上返回 `failed_precondition`，没有这个草稿会话时返回 `not_found`）。`?mock=draft` 在 `devbox:/home/eric/src/circus` 添加 circus 的草稿会话（`src/api/mock/drafts-demo.ts`），带一个终端，这样新会话页打开时会找到它；`?mock=draftbusy` 添加的草稿会话带一个正在运行 `sleep` 的终端，这样切换位置时会指出它；`?mock=draftfull` 添加的草稿会话带八个终端，即一个会话最多能有的数量；`?mock=draftoffline` 在离线的 eric-win 添加 toolbox 的草稿会话，带一个无法确认是否在运行程序的终端。脚本（状态面板的演示步骤）从 `window.__circus_mock_drafts__` 读取草稿会话：`drafts(projectId)` 给出项目现在的草稿会话 id，`made()` 给出这次页面加载中 `CreateDraftSession` 创建了几个，这样演示步骤可以断言新会话页没有创建草稿会话。

### 默认工作目录演示

`?mock=workspaces`（`src/api/mock/workspaces-demo.ts`）添加两个项目，它们的位置都是默认工作目录，各自位于一台专属的演示设备上（这些设备会加入设备列表并保留下来），每个工作目录里有一个以它展示的内容命名的会话。这些工作目录保持控制面最后一次记录的状态（会话的消息一直等待），直到点“重试”，之后按脚本化的准备流程进行。`folders` 包含：等待开始、等待离线设备（`sleepy-nuc`）、等待 circus 更新（`old-daemon`）、新建中（已进行 20 秒）、克隆中（已超过一分钟）、后台克隆已超过一小时（`slow-link`），就绪的几种：新建、已克隆、使用已有仓库、使用空文件夹，以及就绪但没有记录动作（旧版控制面就是这样记录的）；`gone-dark` 的工作目录已就绪，但设备之后离线了，所以删除项目时会说明工作目录将被保留；`flaky-link` 在删除请求到达时保留了它的工作目录。项目页面打开时停在 `cloned-here`，它所在的机器上有一个名为 `build-runner-7`、没有 Claude Code 的 worker，所以页面会写出这个 worker 的名称。`folder-failures` 为每种失败原因各准备一个失败的工作目录（共十六个，正是一个项目最多能有的位置数）：远端不同（带名称和不带名称各一）、一台在线的 Windows 设备（`win-lab`）、一台后来被移除的设备（`removed-box`，其位置标为已移除），以及 daemon 上报的其他每种错误码，daemon 给出详情的也一并显示。

提到“question”的消息会让 agent 用 `AskUserQuestion` 提问。在开启了 Ledger 的项目中，提到“ledger”或“decision”的消息会让 agent 在会话的 Ledger 快照里添加一条新决策，提到“discard”的消息会像 integrator 那样丢弃会话尚未合入的 Ledger 改动（`src/api/mock/backend.ts`、`session-ledger.ts`）。

每个会话都有一个在项目内唯一的名称（`Session.name`）：种子会话的名称由 id 推导，所以每次加载都相同；新会话的名称是随机的 `<adjective>-<noun>`（`src/api/mock/names.ts`）。会话标题栏会显示它。

`circus` 自带一个 worktree 初始化脚本（在项目设置里），mock 会保存它（最多 16 KiB，不含 NUL；它的对话框和位置对话框一样，保存时带版本校验），但从不运行它。

## 项目演示

`?mock=shared`（`src/api/mock/projects-demo.ts`）添加 `circus-docs`、`circus-web` 和 `circus-site`，它们使用 circus 的目录：circus 在 devbox 上的目录被其中两个共用，在 eric-mbp 上的目录被三个共用，所以 circus 的设置里，一个位置上列出两个项目，另一个位置上显示“另 1 个”。`?mock=longtext` 添加 `Photo archive migration: thumbnails, backups and the new gallery`（64 个字符，项目名称允许的最大长度），它带有很长的仓库 URL 和文件夹路径，以及一些会话：有的标题在长度上限处被截断（其中一个没有空格），有的分别是 9 天、40 天（它的工具结果已在资料空间的“会话”标签页中清除）和 400 天前的（显示为日期）；还添加一个没有空格的 64 字符名称的项目；以及 `empty-project`，既没有会话也没有位置。两者添加的项目都会和其他项目一样保留下来。

## 通知

mock 把每个用户的通知保存在持久化状态里（`src/api/mock/notifications.ts`），和服务器一样：每个用户最多 100 条，不保留 30 天以前的，最新的在前，并带有用户的已读标记（只会前移）；移除一条已不存在的通知也算成功，全部移除只到给出的 id 为止。它的 `DeleteProject` 和服务器一样，在某台设备上的工作目录被保留或删除失败时（使用 `remove-fails`、名称含 `flaky` 的设备，或删除到达时已离线的设备）写入一条 `ProjectFoldersLeft`，只列出这些设备。`?mock=notifications`（`src/api/mock/notifications-demo.ts`）给演示所有者四条：3 分钟前删除的 `old-site`，工作目录留在三台设备上（一台保留，一台删除失败并带有设备的原话，一台被拒绝），尚未读，所以铃铛带圆点；5 小时前的 `sandbox` 和 3 天前的 `prototype`，各留在一台设备上，已读；以及 26 小时前 devbox 上的 daemon 重启、2 个终端随之结束，已读。`?mock=notifylater` 在页面加载 1.5 秒后再写一条（`scratch`，工作目录留在两台设备上），写给那时登录的用户，如同在别处删除了一个项目：页面列出它之后会把它漂浮出来。
