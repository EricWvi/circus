# 开发

[English](development.md) | 中文

本页面向贡献者：工具链、`task` 命令、从源码运行各部分以及测试层级。关于组件是什么以及它们的代码在哪里，请先读 [architecture.zh.md](architecture.zh.md)；包表格在那里。

## 要求

开发需要 `PATH` 上有 Go 1.26、带有 npm 的 Node 24、Buf 1.73.0 和 Task 3。在 `npm ci` 之后从仓库根运行命令（一个 npm workspace 包含 `gen/ts`、`web` 和 `worker`）。

```sh
npm ci
task gen lint test build
npx tsc --noEmit -p gen/ts
task check-gen
./bin/circus version
```

在构建时用 `go build -ldflags "-X main.version=v1.0.0" -o bin/circus ./cmd/circus` 设置 CLI 版本。版本不是 release tag（`vX.Y.Z`，可选带 pre-release；默认是 `dev`）的构建是开发构建：`circus worker install` 在开发构建中拒绝运行（改为从源码运行 worker），开发构建服务器的 **Add device** 对话框只打印 join 和 daemon 行，作为 `task cli --` 命令。

## 文件搜索

普通构建无需下载。搜索时先查找 CLI 同目录的 `circus-rg`，再查找 `PATH` 上的 `rg`。要在本地开发和测试时使用发布版所带的版本，在仓库根目录运行以下命令。

```sh
rgdir=$(scripts/fetch-ripgrep.sh)
export PATH="$rgdir:$PATH"
go test ./internal/daemon/ripgrep
go build -tags embed_rg -o bin/circus ./cmd/circus
```

脚本用 Bash、curl、shasum 和 tar 下载官方归档，按固定的 SHA-256 校验，再将 `rg` 解压至 `internal/daemon/ripgrep/.tmp/<target>/`。默认目标取自 Go。交叉构建时先指定目标，例如运行 `scripts/fetch-ripgrep.sh darwin-arm64`，再用对应的 `GOOS`、`GOARCH` 和 `-tags embed_rg` 构建。CI、`task e2e` 和 `task e2e-race` 自动获取 ripgrep。

## Task 命令

`task --list` 打印每个任务及其描述（[Taskfile.yml](../Taskfile.yml)）。主要的有：

| 任务 | 作用 |
| --- | --- |
| `task gen` | 从 `proto/` 生成 Go 和 TypeScript 代码（`buf generate`） |
| `task check-gen` | 如果生成更改了已跟踪文件或在 `gen/` 下产生未跟踪文件则失败 |
| `task lint` | `buf lint`、`go vet`（也用 `-tags dev` 检查 `cmd/circus-fakeworker`）、gofmt 检查和 worker 的类型检查 |
| `task test` | Go 测试和 worker 的测试 |
| `task race` | 带 race detector 的 Go 测试 |
| `task e2e` | 运行一次进程端到端测试 |
| `task e2e-race` | 带 race detector 的端到端测试（`E2E_COUNT`，默认 3；`E2E_RUN` 将它们限制为 `-run` 模式） |
| `task build` | 不带 Web UI 的 `bin/circus` |
| `task build:webui` | 内嵌 Web UI 的 `bin/circus` |
| `task worker:build`、`task worker:test` | 构建 `worker/dist`，运行 worker 的测试 |
| `task worker:package` | 将 linux-amd64 worker 包构建到 `.tmp/worker-package/`（`TAG`，默认 `v0.0.0-dev`） |
| `task web:dev`、`task web:check`、`task web:build` | Web UI 的开发服务器、检查和生产构建（参见 [web/README.md](../web/README.md)） |
| `task fuzz` | 为 `FUZZTIME`（默认 30s）运行每个 fuzz 目标 |
| `task seeds` | router 的随机序列扫描（`CIRCUS_ROUTER_SEEDS`，默认 500，从 `CIRCUS_ROUTER_FIRST_SEED` 开始） |
| `task mutate PKG=<package>` | 对一个 Go 包进行沙箱化的语法变异（[tools/mutate/README.md](../tools/mutate/README.md)） |
| `task parity-diff`、`task parity-diff-sessions` | 在 bubblewrap 内的差分工具一致性（[tests/parity/diff/README.md](../tests/parity/diff/README.md)） |
| `task cli -- <args>` | 从源码运行 CLI，其文件在 `.tmp/dev` 下（见下文） |

## 生成的代码

协议位于 `proto/circus/v1/`。生成的文件已检入：Go 在 `gen/go/circus/v1/`，TypeScript 在 `gen/ts/`（workspace 包 `@circus/proto`）。`task check-gen` 要求生成后 `gen/` 树是干净的。破坏性检查已配置，但将在有可比较的 release 之后进入 CI。消息所经的 wire 协议是 [wire/](wire/README.zh.md)。

Web UI 和 worker 直接导入 TypeScript 源码；参见 [web/README.md](../web/README.md#generated-protocol-code)。

## 开发 CLI

`task cli -- <args>` 从源码运行 CLI，使用 `CIRCUS_HOME=.tmp/dev`，与已安装的 circus 并列而不共享其凭据（关于 `CIRCUS_HOME` 移动什么，参见 [devices.zh.md](devices.zh.md#本地文件)）：

```sh
task cli -- join --name dev-box     # paste a link from the Web UI
task cli -- daemon
task cli -- doctor
```

用 `task cli -- daemon` 在前台运行开发 daemon。服务安装需要已安装的可执行文件。

## 从源码运行 worker

```sh
npm ci
task worker:build
node worker/dist/main.js
```

worker 需要一个 worker 凭据（`circus join --role worker`）和一个 `circus` 二进制用于其进程守卫（`CIRCUS_BIN`，否则 `PATH` 上的 `circus`）。`task web:dev:real-worker USER_EMAIL=<email>` 构建、注册并针对 Web 开发服务器运行它，其文件在 `.tmp/dev-real-worker` 下。参见 [worker/README.md](../worker/README.md)。

每个 OS 用户和每个控制面运行一个 daemon 和一个 worker：第二个会拒绝启动并指出正在运行的那个。要在同一控制面上运行第二个开发 worker，`task web:dev:real-worker-2 USER_EMAIL=<email>` 使用 `CIRCUS_INSTANCE=dev2` 运行一个，其文件在 `.tmp/dev-real-worker-2` 下。`CIRCUS_INSTANCE`（字母、数字、`-` 和 `_`，最多 32 字节）使该进程成为一台独立的机器，拥有自己的机器 ID 和单实例锁；daemon 只有在以相同值运行时才对那个 worker 是本地的。Go 和 worker 测试设置 `CIRCUS_TEST_LOCK_HOME`（仅在设置时读取），使其启动的 daemon 和 worker 在临时 home 下加锁，绝不在 `~/.local/state/circus/locks` 下。

## 针对控制面的 Web UI

[web/docs/control-plane.md](../web/docs/control-plane.md) 针对本地控制面运行 Web UI（`task web:dev:server` 和 `task web:dev BACKEND=server`），使用脚本化 worker（`task web:dev:worker`，它答复 `/fake` 命令）和设备 daemon（`task web:dev:daemon`）。脚本化 worker 以 `CIRCUS_INSTANCE=fake` 加入，因此它是一台独立的机器，绝不是开发 daemon 的本地 worker；真正的 Node worker（`task web:dev:real-worker`）才是。

对于监听模式，在单独的终端中使用 `task web:dev:daemon LISTEN=1` 和 `task web:dev:worker LISTEN=1`。两者都使用 `.tmp/dev-listen`，并在配对 token 仍可用时打印它。在全新设置中，任一任务都会用一个共享配对 token 为 Web 对话框准备两个凭据。

## 测试层级

| 层级 | 命令 | 位置 |
| --- | --- | --- |
| 单元 | `task test` | 每次 push/PR（CI `check` job） |
| Lint 和生成 | `task lint`、`task check-gen`、`npx tsc --noEmit -p gen/ts` | 每次 push/PR（CI `check` job） |
| Web UI | `npm -w @circus/web run typecheck`、`lint`、`test`、`build` | 每次 push/PR（CI `check` job） |
| 脚本 | `node --test scripts/` | 每次 push/PR（CI `check` job） |
| Race | `task race` | 每次 push/PR（并行 CI `race` job） |
| 进程 e2e | `task e2e`（`-count=1`） | 每次 push/PR（CI `check` job） |
| Worker 包 e2e | `task worker:package`，在仓库外解压，然后 `CIRCUS_E2E_WORKER_PACKAGE=<dir>/circus-worker go test -tags e2e -run '^TestWorkerPackage$' ./tests/e2e/` | 每次 push/PR（CI `worker-package` job） |
| macOS | 对含 macOS 特定代码的包运行 `go test -race`、worker 的测试，以及带 `CIRCUS_REAL_LAUNCHD=1` 的 `TestRealLaunchdServices` | 每次 push/PR（CI `macos` job） |
| E2e race | `task e2e-race`；在 CI 中来自 `scripts/e2e-race-groups.mjs` 的五个组，每组以 `E2E_COUNT=1` 运行三次 | 每晚 |
| 单 CPU race | `go test -race -gcflags='modernc.org/...=-d=checkptr=0' -cpu=1 -count=1 ./internal/...` | 每晚 |
| Router 种子扫描 | `task seeds`（500 个种子） | 每晚，5 个 100 种子分段 |
| Fuzz 目标 | `task fuzz`（FUZZTIME，默认 30s） | 本地，按需 |

所有 race 运行都以 `-d=checkptr=0` 构建 `modernc.org/...`。`-race` 会打开编译器的 checkptr 插桩，它在 race detector 下大约占 SQLite 库（由 C 转译成的 Go）一半的 CPU 时间，却不检查我们自己的任何代码；我们自己的包仍然开着 checkptr。`task e2e-race` 通过 `GOFLAGS` 设置这个参数，所以 e2e harness 构建的 `bin/circus` 也会带上它。手动运行 race 测试时也请使用同样的参数。

目前的 fuzz 目标是 `internal/wire/` 中的 `FuzzDecode` 和 `FuzzReassembly`。测量（`CIRCUS_MEASURE=1`，例如 `internal/controlplane/gateway` 中的 `TestMeasureReceivePoolShare`，参见 [`internal/controlplane/calls/DESIGN.md`](../internal/controlplane/calls/DESIGN.md)）和变异测试仅在本地运行，绝不在 CI 中运行。

每晚工作流将 500 种子扫描拆分为五个分段，以便将挂起归因于某个分段（`CIRCUS_ROUTER_FIRST_SEED`）；用 `CIRCUS_ROUTER_SEED=<n> go test -run TestRandomSequences ./internal/controlplane/calls/` 重放一个失败的种子。每晚扫描以 `CIRCUS_ROUTER_TIMEOUT_SCALE=2` 运行（它乘以序列测试的等待时间以适配慢速运行器）；当重放的失败看起来与时间相关时也设置它。

每晚的 e2e race 组通过测量的 race 时间进行平衡，以适配 `go test` 的 10 分钟超时；`node scripts/e2e-race-groups.mjs --check` 检查每个 e2e 测试恰好在一个组中，`task e2e-race E2E_COUNT=1 E2E_RUN="$(node scripts/e2e-race-groups.mjs part-1)"` 在本地运行一个组。

## 本地门禁

在推送更改以进行 CI 之前，从被测试 worktree 的根运行本地门禁：`scripts/gate/standard.sh` 依次运行在一台机器上较快的 CI 检查（生成、lint、构建、race、e2e、worker、Web、脚本、worker 包、fake worker），`scripts/gate/web.sh` 是仅触及 `web/` 的更改的简短版本。每个步骤写一个日志和一个 `summary.tsv`（步骤、退出码、秒数）到 `.tmp/gate/<branch>` 或作为参数给出的目录。门禁将 e2e race 组和单 CPU race 运行留给每晚工作流。运行期间将其他重负载工作远离机器：步骤在开始前等待负载平均值降到 16 以下，但已在运行的步骤会变慢，其时间敏感的测试会更容易出现不稳定。

## 更多测试文档

- [tests/e2e/README.md](../tests/e2e/README.md)：进程端到端测试，包括针对假模型的真实 worker。
- [tests/parity/NATIVE-BEHAVIOR.md](../tests/parity/NATIVE-BEHAVIOR.md)、
  [tests/parity/native-capture/README.md](../tests/parity/native-capture/README.md)
  和 [tests/parity/diff/README.md](../tests/parity/diff/README.md)：daemon 的工具如何被约束到 Claude Code 的原生行为。
- [internal/daemon/bashtool/TESTING.md](../internal/daemon/bashtool/TESTING.md)：
  Bash 工具的捕获和存储验证。
- [internal/controlplane/calls/DESIGN.md](../internal/controlplane/calls/DESIGN.md)：
  调用路由不变量、背压和容量规划。
- [docs/agents/sdk-upgrade.md](agents/sdk-upgrade.zh.md)：升级 Claude
  Agent SDK 和 Codex。
- [docs/agents/new-agent-checklist.md](agents/new-agent-checklist.zh.md)：新的
  agent 类型必须支持什么。
- [tools/mutate/README.md](../tools/mutate/README.md)：变异驱动器。
