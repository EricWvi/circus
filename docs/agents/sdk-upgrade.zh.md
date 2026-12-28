# 升级 Claude Agent SDK

[English](sdk-upgrade.md) | 中文

worker 在 `worker/package.json` 中固定 `@anthropic-ai/claude-agent-sdk`（参见 `worker/README.md` 中的 "Claude Agent SDK"）；每个 SDK release 捆绑一个 Claude Code 版本，也就是 worker 安装和运行的唯一版本。升级应告诉我们 SDK 新增支持什么，而不仅仅是我们代码是否仍能编译。其中许多仅陈述在 `sdk.d.ts` 的文档注释中（新的消息子类型、`Query` 对象实现但未声明的控制请求、新选项、`system/init` capabilities），因此升级检查五个层面。

## 每周升级流程

每周开工时，先读最新的 [Claude 升级记录](sdk-upgrades/claude-agent-sdk-0.3.358.md)和 [Codex 升级记录](sdk-upgrades/codex-0.180.0.md)，再运行 `task sdk-check`。npm 上有新版本时安排一次升级即可，不必每个补丁都跟。

### 运行收集器

在 Linux 上准备一个干净的工作树，装好 Node 24、npm、Go、Task、Bash 和 bubblewrap，然后运行下面其中一个入口，把示例版本换成这次要升级到的精确版本：

```sh
task sdk-upgrade KIND=claude VERSION=0.3.358
task sdk-upgrade KIND=codex VERSION=0.180.0
```

这条命令（下文称收集器）会修改工作树，但只负责收集证据：不提交，不替你选择要采用的功能，也不自动接受测试变化。即使退出码为零，也要看 `.tmp/sdk-upgrade/<kind>-<version>/summary.md` 和各步日志。

两个入口都会先按旧锁文件安装并抓取提示词，再更新选定的依赖版本和锁文件，重新生成 manifest，比较前后的 API 接口；之后运行类型检查、提示词比较，以及 worker 和夹具测试。worker 测试使用系统正常的临时目录。

- **Claude 入口**还会把原生采集器的 SDK 版本同步到新版本，重录 SDK 事件流，把全部原生用例各抓两次并逐字节比较（包括 tools.json），运行全部测量脚本和默认差分语料。两轮原生抓取都必须成功，并且用例集合完整、步骤数和文件摘要一致、包含 tools.json；否则报告 `cannot verify`。
- **Codex 入口**重新生成 worker 用到的协议类型，之后按 [Codex 专项检查](#升级-codex)逐项核对。

工作树有未提交的改动，或者已经固定到目标版本时，收集器会在安装前停下。运行过程中，安装失败会中止依赖这次安装的步骤；检查失败则只记录下来，其余检查照常进行。

需要重跑时，加上 `REUSE_BASELINE=<可信的升级前 Git 版本>`。收集器会在 `.tmp/` 下临时克隆这个版本，按它的锁文件安装，并从中抓取旧的提示词和接口快照。两边都使用当前的 `worker/capture/` 探针，让场景和归一化修复也适用于旧版本。如果这个基线已经是目标版本，同样会拒绝。目标版本的步骤仍然修改当前工作树，每次重跑的报告放在版本目录下新建的 `run-<timestamp>/` 子目录里。

联网与凭据：`sdk-check` 读取 npm dist-tags，总是正常退出，查询不到时会明确显示不可用。安装和版本查询需要联网，私有镜像还可能需要 npm 凭据；下载缓存中没有的构建依赖、查阅上游发布记录也需要联网。本机模拟 API 的抓包、SDK 录制、生成和回放都不需要模型凭据。

### 审阅与记录

- 内置工具的变化看 [Claude Code 变更日志](https://github.com/anthropics/claude-code/blob/main/CHANGELOG.md)，接口和事件看 [SDK 变更日志](https://github.com/anthropics/claude-agent-sdk-typescript/blob/main/CHANGELOG.md)，两个版本之间的每一条都要看。结论以本仓库实测的请求、原生结果和 sdk-surface 差异为准：上游记录可能不提措辞、工具描述、压缩提示和环境方面的变化。
- 按下文各层逐一处理：区分实测和推断，把新功能列出来交给负责人决定，修复对标差异，再跑一遍门禁。
- 最后写一份英文[升级记录](sdk-upgrades/README.zh.md)，留给下一次升级。

## 采集模型请求

收集器会自己完成这些抓包。如果要单独抓包，先在仓库根目录运行 `npm ci`。抓包优先使用 worker 的 agent 目录里对应版本的 CLI，找不到再用 npm 安装的同版本二进制。两处都没有时，收集器会把这次抓包和依赖它的比较标记为跳过：到 circus Web UI 的 `/devices` 页面，在对应 worker 那一行安装提示中指明的 CLI 版本和平台，再核对日志里的文件路径。

升级命令会从子进程环境中删掉 `CIRCUS_CAPTURE_CLAUDE_TOKEN`。只有单独抓包并显式设置这个 OAuth 变量时，才会向真实 API 发送两条请求、消耗用量。

```sh
npm -w worker run capture
npm -w worker run capture -- --compare <runA> <runB>
```

用升级前后打印的运行名称进行比较。每次采集都用独立的空主目录和本机模拟服务连续运行全部场景两次。确认两次 keepalive 提示前缀检查和归一化比对均为 PASS。Codex 的两个切换场景都先修改租约配置并发送设置变更通知，等 worker 确认目标模式生效后再发送第二条输入。检查两者都保留第一次请求的前缀并追加原生权限更新。`codex-ask-switch` 从 Ask 切到 Full Access，不追加 circus 条目。`codex-full-switch` 从 Full Access 切到 Ask，只追加审批说明。`codex-ask-steer` 检查插入消息后再开一轮是否重复追加条目。`codex-main-resume` 检查恢复后的请求前缀；如果首轮发过的某个 circus 条目在恢复后又按同一个键发了一遍，检查就失败。另行检查[完整请求体的差异](claude-code.zh.md#测量)。每个场景在 `worker/.tmp/prompt-capture/<run>/` 下生成脱敏请求（JSON）、归一化文本（TXT）和大小表（TSV）。大小按原始 UTF-8 字节数和 Unicode 字符数统计，文本块按纯文本计，工具、整条消息和整个 input 条目按紧凑 JSON 计。父子行的统计范围有重叠。在升级说明里记录变化的部分、大小差异和前缀检查结果。采集独立于测试套件运行。

对比时，Claude 分类器元数据 `text_provenance.instructions` 中的 32 位十六进制指纹会按各自场景中首次出现的顺序替换为带编号的占位符。同一场景内，相同指纹跨请求也沿用同一个编号。原始 JSON 和大小统计保留原值。

## 1. 表面快照

`worker/sdk-surface.generated.md` 记录 SDK 的 API 表面及每个条目的文档注释：SDK 和 Claude Code 版本、每个 `SDKMessage` 成员按判别符及其字段（以及到达它的联合别名，如 `SDKResultMessage`，及其文档）、每个控制请求（`SDKControlRequestInner`）及其发送方法和响应类型、`sdk.mjs` 发送但联合未列出的控制请求、`sdk.d.ts` 中每个名称以 `Response` 或 `Result` 结尾的类型（这样即使没有请求链接到它，响应变化也会出现在 diff 中）、`Query` 方法、`Options` 键、`BUILTIN_TOOL_NAMES` 以及 `sdk-tools.d.ts` 中每个工具输入 schema。

名称通过 checker 解析，穿过 SDK 自身文件中的别名、交集、扩展接口和合并声明，因此声明的等价重构不会改变内容。响应类型是按请求命名的那个（`SDKControl<Name>Response`），否则是发送 `Query` 方法解析到的声明类型，否则是该方法的返回类型文本，否则是 "not declared"；哪个方法发送哪个子类型通过扫描捆绑的 `sdk.mjs` 中的 `request({subtype:"..."})` 调用来找到（一种启发式：在别处构建的请求，如 `initialize`，会显示为没有方法发送）。当应该很大的某个部分（`SDKMessage`、控制请求、`sdk.mjs` 扫描、响应和结果、`Query`、`Options`、工具输入）变得很小或为空时，脚本会失败。

快照是审查辅助，不是证明。已知缺口：带类型参数的基础类型（`extends Base<string>`、`Base<T> & {...}`）以及任何声明在 SDK 自身文件之外的类型都保留为文本而不展开；方法以包装形式返回的响应（`Promise<X[]>`、`Promise<A | B>`）或通过选项回调返回的响应不会链接到其请求（如果其名称以 `Response` 或 `Result` 结尾，仍会列在 "Responses and results" 下）。

用 `npm -w @circus/worker run sdk-surface` 重新生成它（`worker/scripts/sdk-surface.mjs`）。`worker/test/sdk-surface.test.ts` 在已提交文件与所安装 SDK 给出的内容不同时失败，因此 bump 会使 `npm -w @circus/worker test` 失败，直到快照重新生成；将其 diff 与 bump 一起提交。缺少快照也会以相同方式失败。测试在子进程中运行脚本（`--stdout`），子进程在其自己的进程组中，30 秒后被杀死，因此挂起的编译器会使测试失败，而不是挂起运行或留在后台。该文件仅 LF（`.gitattributes`）。脚本使用 TypeScript 的 `typescript/unstable/sync` API 读取声明；当 TypeScript 升级破坏它时，修复脚本而非快照。

它是 Markdown 而不是 JSON，因为 diff 由人阅读：文档注释保留其源代码行，因此更改的句子显示为该行，类型文本无需转义。字段保持其声明顺序；消息、控制请求、工具和联合别名的成员按名称排序，因此重新排序的联合不产生 diff。

阅读整个 diff。重要的是：

- **新的消息类型或子类型**（`SDKMessage` 下的 `### ` 标题）：
  每个还会使下方的编译时 triage 失败。
- **新的控制请求或 Query 方法**：一个请求可能由 SDK 实现，而 `Query` 尚未为其声明方法（`get_task_output` 就是；`sdk.mjs` 有 `getTaskOutput`）：查找 "not declared on `Query`" 以及不在 `SDKControlRequestInner` 中的请求部分。
- **新的 `Options` 键**，尤其是改变 CLI 发送内容的键（例如 `perTaskStopAffordance`）。
- **worker 使用的任何内容的文档注释更改**：某个字段现在在某些情况下缺失、消息顺序或含义改变、某个 capability 现在门控某个行为。
- **新的工具输入字段和新的内置工具**：Web UI 渲染什么以及批准显示什么（尤其是 `AskUserQuestion`）。

## 2. 编译时 triage

`worker/src/runner/triage.ts` 中的 `SDK_MESSAGES` 为每个 SDK 消息判别符给出一种处置：作为哪个事件转发到视图、由运行器处理（`worker/src/runner/runner.ts` 中的 `SessionRunner.#onMessage`）以及如何处理，或有意忽略。判别符是消息的 `type`，或对于带 `subtype` 字段的消息是 `<type>/<subtype>`（system 和 result 消息：`system/init`、`result/success`、`result/error_max_turns`、……；可选 subtype 为每个值给出一个键）。该表通过 `satisfies Record<SdkDiscriminant, Disposition>` 对照 SDK 的 `SDKMessage` 联合进行检查，因此在 bump 之后 `tsc`（`npm -w @circus/worker run typecheck`，以及 `task lint`）会失败：

- `Property '"system/<new>"' is missing ...`（或 `"result/<new>"`）：SDK 添加了一个消息或 result 子类型。阅读快照中的文档注释并决定：忽略（视图不需要它时的默认值；如果不明显，说明原因）、转发（一种 view event 类型，需要控制面和 Web UI 认识它），或由运行器处理（在 `#onMessage` 中编写处理）。
- `Object literal may only specify known properties, and '"..."' does not exist`：SDK 移除或重命名了一个；删除或重命名该条目及其处理。
- `Type '"none"' is not assignable to type '"<name>"'`：SDK 现在声明了 `Undeclared` 中列出的消息（CLI 发送、SDK 未声明就传递的消息，如 `command_lifecycle`）；将其移出 `Undeclared`。
- `unkeyable` 处指明成员类型的错误：其 `type` 或 `subtype` 不是字符串字面量（`string`、模板字面量类型、数字、只能为 `undefined` 的 subtype），或其 `type` 包含 `/`，因此没有运行时键能区分它。`mixed` 处指明类型的错误：其成员既有带 subtype 的也有不带 subtype 的。两者都无法按原样键控：有意扩展 `triage.ts`。

新的 result 子类型无论其键是什么都是给运行器的 result：当 `terminal_reason` 表示它被中止时轮次以 `STOPPED`（或 `ERROR`）结束，否则仅对不带 `is_error` 的 `success` 为 `COMPLETED`，其他情况为 `ERROR`。给它共享的 `RESULT` 处置，除非它需要更多。

转发的条目驱动 `sdkEvent`（`worker/src/runner/events.ts`）；运行器条目描述 `#onMessage` 中的代码，因此保持两者同步。

## 3. 运行时特性检测

已实现：表不认识的消息（CLI 发送类型缺少的东西）会被忽略，并按每个 worker 进程每个类型记录一次：`unknown SDK message ignored`，包含 `type`、`subtype` 和 `claude_code_version`，绝不包含 payload。只查找不带 `/` 的字符串 `type`（以及 system 消息的字符串 `subtype`）；其他任何内容都是未知。其子类型表不认识的 result（新的、缺失的或不是字符串）按每个 result 的方式处理：转发，并按上述规则确定轮次（因此是 `STOPPED` 或 `ERROR`，因为它不是 `success`）；记录为 `unknown SDK result subtype handled as a result`。类型通过其整个值区分；记录的值截断为 128 个字符。每个进程最多记录 1024 个类型：之后记录一行 `too many unknown SDK message kinds`，后续新类型不再记录。升级后在这些 worker 日志中搜索。

**已计划，未实现：** 记录每个会话的 `system/init` 的 `capabilities`（CLI 自身的特性列表；其文档说应进行特性检测而非版本嗅探）和 `claude_code_version`，并在存在 capability 的地方基于 capability 而非版本门控行为（例如用于中断响应的 `interrupt_receipt_v1`）。

## 4. 实时探测

**已计划，未实现：** 一个脚本，在固定场景（带输出轮询和停止的后台 Bash、一个 subagent、一次中断、一个批准、一个 AskUserQuestion）通过 SDK 运行捆绑的 CLI，记录原始消息流并将运行特定的值（ID、路径、时间）替换为占位符，然后与上一版本的记录进行 diff。它消耗 API 用量，因此每次升级手动运行。

在此之前：`worker/test/fixtures/sdk/` 中的重放记录（参见其 README）是针对假 Messages API 制作的，当 SDK 版本变化时应重新记录。还要阅读 SDK 和 Claude Code 在两个版本之间的上游 changelog 条目。

[真实 worker 对照测试](../../tests/e2e/README.md)用真实 worker 核对事件字段、拒绝文案和中断顺序；设置 `CIRCUS_E2E_RECORD_REAL=.tmp/real-events.json` 可以把真实 worker 发出的事件录下来。两者不一致时以真实 worker 为准：先照着更新 Go 模拟 worker，再用下面的命令重新生成它的 SDK 样本和 Web 事件夹具。重新生成前先保存 Web 侧单独维护的场景（如 `approval_expired`），生成后再恢复，并对它们做同样的字段改动。最后用更新后的录制运行 `task e2e` 和 `task web:check`。

```sh
go test ./internal/testutil/fakeworker -count=1 -run '^(TestSDKMessages|TestWebEventFixture)$' -update-sdk-golden -update
```

## 5. 原生工具对标

远程模式下，设备工具（Bash、Read、Write、Edit、TaskStop）经 daemon 执行，返回的内容要和原生 Claude Code 一致。对照的标准是 `tests/parity/fixtures/native/` 里的 fixture：它们由 `tests/parity/native-capture/`（见其 README）驱动真实的内置工具抓下来，汇总在 `tests/parity/NATIVE-BEHAVIOR.md`。parity 测试拿 daemon 和这些存下来的 fixture 比对，不会重新运行原生 Claude Code，所以原生行为变了，测试照样是绿的，直到重新抓一次 fixture。

抓取工具和 worker 必须固定同一个精确的 SDK 版本，脚本测试会同时检查两边的 `package.json`。SDK 要定期升级，每次升级都重新抓 fixture：

- 把抓取工具的 SDK 升到 worker 的新版本，对全部用例运行 `node capture.mjs`，再跑各个 `measure-*` 脚本，逐个看结果为 `changed` 的用例。
- 安装配套的 CLI 后运行 `npm -w @circus/worker test -- test/runner/remote.test.ts -t read-imgsize`，确认 19 个用例都已执行。按模型核对图片字节和来源提示，尤其是接近正方形的图片在缩放边界上的表现。daemon 测试检查的是 CLI 处理前的原始字节。
- 新 fixture 和原来不一致的地方，改 daemon（以及 worker）去跟上原生，不要为了让测试保持绿色而留着旧 fixture。有意的偏离只保留 `NATIVE-BEHAVIOR.md` 里已经列出的那些。
- 更新 `NATIVE-BEHAVIOR.md` 和抓取工具 README 里的版本号与测得的数值。
- 跟进 changelog 里 Claude Code 的新功能：新的内置工具、工具的新参数、结果或上限的变化，为它们补抓取用例。

对照的标准只有 Claude Code，Codex 没有原生抓取。某个功能强依赖 Claude Code 时，想办法让 circus 运行的所有 CLI 都能用上（例如经 worker 或 circus MCP 工具实现），而不是只留给 Claude Code。

## 清单

1. 在 `worker/package.json` 中 bump `@anthropic-ai/claude-agent-sdk`（及其 peer `@anthropic-ai/sdk`、`@modelcontextprotocol/sdk`、`zod`，如果它要求），然后在仓库根运行 `npm install`，使 `package-lock.json` 具有新的 SDK 和平台包。
2. `npm -w @circus/worker run manifest`（重写被忽略的 `worker/src/agents/claude-code.generated.ts`；构建、类型检查和测试也会运行它）和 `npm -w @circus/worker run sdk-surface`。
3. `npm -w @circus/worker run typecheck`；triage `SDK_MESSAGES` 中的每个错误（第 2 层）并修复其他类型错误。
4. 阅读表面 diff（第 1 层）和 changelog；记录什么是新的以及 worker 应使用什么。
   对照新版 CLI 的 `system/init.slash_commands`，逐项确定新增命令是否支持，并将其加入 `worker/src/runner/slash-commands.ts` 中对应的集合。用隔离配置和本地模拟 Messages API 运行随 SDK 捆绑的 `claude`，分别设置虚拟的 `ANTHROPIC_API_KEY` 和 `CLAUDE_CODE_OAUTH_TOKEN`，比较两次的 `slash_commands` 和 `skills`，核对仅在 OAuth 下可用的名称。运行 `remote.test.ts` 中的命令清单测试。
5. 更新版本引用：`worker/README.md`、`worker/DESIGN.md` 中测量的行为、`worker/test/fixtures/sdk/` 中的记录（重新记录），以及指明版本的测试（用 `git grep` 查找旧 SDK 和 Claude Code 版本）。
6. 用新 SDK 重新抓原生工具 fixture（第 5 层），不一致的地方改 daemon，并更新 `NATIVE-BEHAVIOR.md`。
7. 更新手写文档（`docs/`、`web/DESIGN.md` 等，中英文两个版本）里的版本引用。用 `git grep -n -F -e <旧 Claude Code 版本> -e <旧 SDK 版本> -- '*.md'` 查找，`docs/agents/sdk-upgrades/` 下的升级记录除外。新的录制、fixture 或抓包能证实的说法，改成新版本；不能证实的，注明是在哪个版本上测得的。
8. `npm -w @circus/worker test`，然后 CI 门禁：`task lint test check-gen` 和 `task e2e`。
9. 一旦探测（第 4 层）存在就进行探测；同时在使用会话时检查 worker 日志中的 `unknown SDK message ignored` 和 `unknown SDK result subtype`。
10. 在本地前台运行一条持续数秒、每秒打印一行的 Bash 命令。确认 CLI 发出 `system/task_started`，其中 `task_type: "local_bash"` 且 `is_backgrounded: false`。确认多次调用 `getTaskOutput(task_id)` 会返回不断增长的输出。测量启动延迟，检查大段输出只返回末尾 8 KiB 且 `truncated` 为真。并行读取不同的 FIFO，确认重叠的命令各有独立的任务 ID。转入后台时，确认 `patch.is_backgrounded` 为真的 `task_updated` 先于工具结果到达。若启动事件或输出缺失，实时输出将不再显示，命令、最终结果和轮次仍然正常。请记录这一变化，留待后续修复。
11. 在本地模拟 API 上用相同的显式模型和设置比较两个版本的拒绝处理。记录每次尝试和下一轮请求的模型、切换钩子、系统通知和结果。区分本地模拟结果和官方服务上的观察。
12. 在提交或更改描述中记录发现（新特性、语义变化、后续工作）。

# 升级 Codex

运行[每周升级流程](#每周升级流程)中的 Codex 入口。逐条阅读两个版本之间的[发布说明](https://github.com/openai/codex/releases)，对比相应标签的源码。用两个版本的 `codex app-server generate-ts --experimental --out <dir>` 分别生成完整协议。worker 选取的类型只覆盖部分审批请求和通知。

升级前后都要[采集模型请求](#采集模型请求)，确认所有 Codex 请求中都没有 `<skills_instructions>` 或 `<subagents>`。Codex 会延迟加载一部分工具：请求里只写出它们的命名空间，不附带工具说明，模型要通过 Code Mode 的 `ALL_TOOLS` 查找。因此主会话和 agent 探针还会列出 `ALL_TOOLS`。除了这份列表，也要检查顶层 `tools` 和 `input[].tools`，并通过 `exec` 测试同步提问。

`x-codex-turn-metadata` 请求头带有测试项目的 Git 快照。这份快照由 Codex 异步生成，即使两次运行其他内容完全相同，它也可能不同。比较时，采集工具会在两侧先核对快照里的提交是否与测试项目一致，再略去快照。原始请求保留快照，所以字节数统计包含它。

对照目标版本 CLI 的旧字段白名单检查 worker 的 `-c` 参数。未知字段会导致 app-server 启动失败。用固定版本的二进制文件运行[启动测试](../../worker/test/codex-config.test.ts)。测试会在本地和远程的 `config.toml` 中写入冲突值，再用 `config/read` 确认六项生效值都来自命令行。

如果 Codex 移除 `-c` 或某个字段不再列入白名单，worker 就要在每次启动前原子重写每个受管 `CODEX_HOME` 下的 `config.toml`，本地目录也一样。写法参照 `processes.ts` 中的远程 `environments.toml`。文件的优先级低于 `-c`，还需明确如何处理 Codex 在运行时通过 `config/write` 或保存默认值改写文件的情况。

worker 在 `worker/package.json` 中固定 `@openai/codex` 并驱动 `codex app-server`（生成的协议类型在 `worker/src/codex/protocol/`）。除了重新生成协议和运行 Codex 测试外，还要检查 worker 在 Codex 本地线程存储中依赖什么，因为其中没有一个公共接口：

- **Rollout 文件。** worker 逐行上传每个会话的 rollout
  （`CODEX_HOME/sessions/YYYY/MM/DD/rollout-<timestamp>-<thread id>.jsonl`），并在另一个 worker 或提供方上重建它
  （`worker/src/runner/codex-rollout.ts`）。在 Codex 源代码中检查文件名方案、`session_meta` 首行，以及 worker 使用的每个 app-server 方法（线程启动和恢复、轮次启动、steer、中断、压缩、设置更新）的仅追加写入是否不变，以及新特性是否会重写、移动或压缩 rollout（`local_thread_store_compression`，在 0.180.0 中默认关闭，将冷 rollout 变为 `.zst` 文件）。确认 `rollout_image_blobs` 仍默认关闭。worker 只传输 JSONL，无法恢复单独存放在 `rollout-images/images_1.sqlite` 中的图片。检查分页 rollout 是否仍将完成的用户条目录为 `event_msg` / `item_completed`，并带有 `UserMessage` 条目的 `client_id`。worker 使用这一确切记录在追加被确认后将输入标记为已持久化。
- **历史投影。** 在替换 rollout 之前，worker 删除线程在 `thread_history_1.sqlite` 中的行（表 `thread_items`、`thread_realtime_items`、`thread_turns`、`thread_history_projection_state`），因为 Codex 保留指向旧文件的字节偏移。公共的 `thread/delete` 可以删除生成的子树，并拒绝已附加或引用的线程，因此不适合替换这个投影。worker 在 `_sqlx_migrations` 中检查预期版本（0.180.0 中为 11），并要求清理事务中的每个表。全新的 home 可能还没有投影数据库。在提高预期版本之前，对照新的 Codex 源代码检查 `codex-rollout.ts` 中的数据库文件名、位置、迁移和清理表。还要检查当 `thread/read` 无法解析本地元数据时使用的 `state_5.sqlite` 路径查找。运行真实二进制的 rollout 测试（`worker/test/codex-rollout.test.ts`），包括替换后按 ID 恢复和 `thread/turns/list`。
- **轮次元数据。** Codex 删除线程历史后还会发出 `TurnChange::Deleted`，其处理逻辑会从可选的轮次元数据缓存中清除该线程，缓存文件是 SQLite 主目录下的 `turn_metadata_1.sqlite`。worker 在自己清理历史之后照做：按 `turns.rollout` 删除 `turns` 中的行，再由外键级联删除对应的 `facts`。确认文件、表和级联关系都没有变化。在真实二进制的崩溃恢复测试中，确认被丢弃的轮次在替换前两类记录都存在，替换后都已删除。对投影数据库，分别测试版本低于、等于和高于预期版本的完整 schema，缺表的情况单独测试。
- **冷存储。** 冷存储用 `internal/controlplane/coldstorage/clear_codex.go` 清除已存 rollout 中的工具输出，清理后的结果仍须能被 Codex 恢复。对照目标版本的 `RolloutItem`、`ResponseItem` 和 `TurnItem` 变体检查这个清理器，包括压缩后的历史和扩展工具结果。安装锁定的二进制后运行 `go test -count=1 -v ./internal/controlplane/coldstorage -run TestClearCodexRolloutResume`。确认测试确实运行而不是被跳过，并且按线程 ID 恢复出了清理后的条目：Codex 可能跳过格式错误的记录，却仍报告恢复成功。
- **提供方名称。** 恢复的线程使用其 rollout 中保存的 `model_provider` 名称；每个受管理的 `CODEX_HOME` 必须定义相同的名称。
- **问题与批准。** 主会话问题依赖开发中的 `features.default_mode_request_user_input` 标志。每次升级都重新检查该标志以及 `item/tool/requestUserInput` 请求和回复。重新检查 `thread/settings/update` 及其实验性 capability、启动、恢复和轮次启动时的权限覆盖，以及命令、文件更改、权限和 MCP elicitation 请求与回复的形状。使用假 Responses API 运行真实二进制的主会话测试，以检查问题、拒绝、重试和模式更改流程。即使 Codex 可能默认自动审批，也要确认 Ask 明确指定用户审批。检查重试时的回调 ID。
- **实时命令输出。** 对比 `item/commandExecution/outputDelta` 通知及其字符串字段 `threadId`、`turnId`、`itemId` 和 `delta`。运行[主会话测试](../../worker/test/codex-main.test.ts)，确认命令仍在运行时 worker 就会发布输出。
- **原生 subagent。** Circus 在 app-server 启动时禁用 V1 回退、显式 V2 覆盖和模型选择的后端。检查 `features.multi_agent=false`、`features.multi_agent_v2=false` 和 `agents.enabled=false` 是否仍会移除原生协作工具。审查特性定义、工具注册和 fork RPC，寻找新的模型可访问的生成 subagent 或 fork 线程的方式。为全新的和恢复的本地与远程会话运行 Responses fixture 检查。
