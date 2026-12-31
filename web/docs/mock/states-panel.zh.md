# 状态面板

[English](states-panel.md) | 中文

属于[Web UI 的 API mock](../mock.zh.md)。

## 状态面板

使用 mock 后端时，每个页面右下角都有一个“状态”按钮；点它或按 <kbd>Shift</kbd>+<kbd>S</kbd>（在输入框里打字时不响应）会在右侧打开一个抽屉。页面让出抽屉的宽度，在旁边照常可用（窗口窄于 720 px 时抽屉盖住页面）。让出宽度时，应用自己的浮层（抽屉、弹窗、悬浮通知）也限制在页面的区域里：贴右边的抽屉停在面板左侧，弹窗在页面区域里居中，不会被面板盖住。只要有开关让 mock 表现异常（慢网络、接口失败、会话事件流或时钟偏差），按钮上就有一个红点，悬停提示会列出这些开关。自动化浏览器（`navigator.webdriver`，比如 Playwright）不显示面板，除非 URL 带 `?states=show`，标签页会记住这个设置（`?states=hide` 可再次隐藏）。

### 条目与子状态

一个条目就是一个展示：一个尽量同时呈现某类东西多种状态的视图，比如项目的会话列表页，每种状态各有一个会话；又如设备页，呈现所有机器状态和 agent 状态。同一处互斥的变体（对话框的各个步骤、登录页的各种错误）是条目的子状态。加载和失败状态不设条目：全局开关可以把它们叠加到任何条目上。

抽屉按类别列出条目，当前条目高亮并滚动到可见处。每一行显示条目的名称和 id；展开后显示条目的说明、每个子状态的标签（“默认”即条目本身；鼠标停在标签上显示它的 id，`条目/子状态`）以及条目显示的 i18n key。搜索框可以按名称（中英文均可）、id、子状态和 i18n key 筛选，所以搜一个 key 就能找到它的文字显示在哪里。查询按空格分成几个词，每个词都要找到，不分大小写。按自己的名称或 id 找到的条目照原样显示；按子状态（子状态的 id，也可以写成 `条目/子状态`，或它的标题）或 i18n key 找到的，展开后只显示匹配的那几个子状态标签和那几个 key，所以搜 `pathClick` 时，每个有这个子状态的条目下只列出它；搜一个 key 时，每个显示它的条目下只列出这个 key。

点击条目或标签，会把场景写进 URL 并重新加载页面：

```text
/?[mock=<presets>&]mockState=<entry>[&mockVariant=<sub-state>][&mockKeep=1][&<switches>]
```

这次加载时，mock 从种子重建数据（同 `?mock=reset`；如果条目针对的是未初始化的服务器，则同 `?mock=fresh`），应用 preset，登录条目指定的账号（`eric@example.com`、`dev@example.com` 或不登录），进入条目的路由，然后执行它的 play：一段脚本，负责打开对话框、菜单和弹出层，填写表单，或者发一条带魔法词的消息并等待回复。没有 play 的场景会一直等，直到 mock 已答复所有调用并过了片刻，而且它的地标（或所属条目的某个 i18n key）出现在页面主区域或盖在其上的对话框、菜单、弹出层里（导航栏和侧栏不算，那里的通用词在任何页面都能匹配上）。play 和测试一样，按角色和可见文字查找元素；应用的组件没有为它留任何 hook。play 执行期间，抽屉底部显示当前步骤；play 失败时，用红色显示失败在哪一步（并打印到控制台）。底部还有“重放”（重新布置场景）和“复制链接”（即上面的 URL，在另一个标签页或浏览器里打开同一场景）。

打开“切换时保留数据”后，切换场景时既不重建数据，也不重新登录：如果场景需要的 preset 都已生效，面板只跳转到它的路由并执行 play，不重新加载；否则带 `mockKeep=1` 重新加载，把 preset 应用到现有数据上（项目、设备和账号会保留；会话、worker、提供方和其他内存中的数据反正每次加载都从种子开始）。

场景参数的命名避开了页面自己的参数（比如 issue 列表的 `state` 筛选），读取后就从地址栏中移除。因此后退和前进会离开场景：它们在现有数据上加载之前的地址，不执行 play，而面板显示的仍是上次切换到的场景。

### 全局开关

| 开关 | 作用 | URL 参数 |
| --- | --- | --- |
| 主题 | 本标签页使用浅色、深色或跟随系统，优先于已登录用户的设置（登录前也有效）；“账户的”则使用用户的设置 | |
| 语言 | 本标签页使用英文、中文或跟随浏览器，优先于已登录用户的设置（登录前也有效）；“账户的”则使用用户的设置 | |
| 慢网络 | 除登录相关调用（`auth.*`，保证应用仍能渲染）外，每个调用多等 3 秒，或者一直等到关掉开关（“永远挂起”，用来查看骨架屏和等待状态；之后被挂住的调用会继续） | `mockSlow=3000`, `mockSlow=hang` |
| 接口失败 | 让选中的调用以选定的错误码失败：任意客户端方法（`service.method`）、整个服务（`service.*`）、所有查询（`get…`、`list…`、`watch…`、`preview…`、`search…`、`whoAmI`）或所有变更（其余全部）；以 `-` 开头的目标表示排除它指定的调用；流会在第一个事件之前失败 | `mockFail=<targets>:<code>`，目标用逗号分隔：`mockFail=queries:unavailable`, `mockFail=sessions.getSession,ledger.getLedger:not_found`, `mockFail=queries,-auth.*:internal` |
| 会话事件流 | 会话事件流（WatchSession）保持连接；或者打开四秒后断开，接下来三次重连都失败，之后保持连接（“断开一次”）；或者断开后再不恢复（“一直断开”），用来查看连接提示和按钮禁用时的“已断开”原因；终端通道也同样断开。重放时生效；preset `streamdrop` 和 `streamdown` 为单个场景实现同样的效果 | `mockStream=flaky`, `mockStream=down` |
| 开发者模式 | 每次加载时设置已登录用户的开发者模式；“保持原样”则沿用已存的值 | `mockDev=1`, `mockDev=0` |
| 时钟偏差 | mock 服务器的时钟比浏览器快多少秒（负数为慢） | `mockClockSkew=<seconds>` |
| 键盘导航 | 页面表现得像用户在用键盘导航，指针输入也不会结束它：任何场景里都显示焦点环。关闭时，play（用脚本操作）不显示焦点环（见[焦点环](../design/focus.zh.md)） | `mockKeyboard=1` |
| 切换时保留数据 | 见上文 | |

慢网络和接口失败对之后的调用立即生效（`src/api/mock/faults.ts` 包装了 mock 的客户端）；要让整个页面在它们的作用下加载，需重放场景。键盘导航也立即生效。会话事件流、开发者模式和时钟偏差在页面加载时生效，所以修改它们会重放当前场景。开关按标签页保存（`sessionStorage`），刷新后仍在；切换场景时它们会写进 URL，所以复制的链接也带着它们；URL 参数优先于已保存的开关。

脚本可以从 `window.__circus_states__` 读取面板状态：play 的 `status`（`idle`、`running`、`done` 或 `failed`）及其 `entry`、`subState`、`step` 和 `error`；`entries`（每个条目及其子状态的 id）；`rendered()`（场景开始以来应用解析过的 i18n key，形式与 i18next 解析时一致，带复数和上下文后缀；不含面板自己的 `devStates` key，也不含 play 为查找元素而查询的 key）；`mutations()`（页面加载以来向 mock 发起了多少次变更）；`landmarkKey()`（让上一个没有 play 的场景判定完成的那个 key）。脚本可以逐个打开场景 URL，等待 `done` 或 `failed`。会复制文字（会话名、Markdown 代码）的 play 需要剪贴板：在 Playwright 中，给浏览器上下文授予 `clipboard-read` 和 `clipboard-write` 权限。

### 添加条目

条目放在 `src/dev/states/entries/`，每个类别一个文件（类别和 `Entry` 类型定义在 `src/dev/states/registry.ts`）。一个条目包含：

- `id`：`<category>.<name>`，也是它在 URL 中的代号（`mockState`）；
- `category`、`title`，以及每个子状态的 `title`：英文和中文文字，面板把它们放进自己的 `devStates` 命名空间加入 i18n（面板自身的文字在 `src/dev/states/i18n.ts`；这些都不在应用的文案目录里）；
- `presets`：它需要的 mock preset（`src/api/mock/presets.ts`）；
- `account`：`eric`（默认）、`dev`、`signedOut`（已预置数据的服务器，不登录）或 `none`（未初始化的服务器）；
- `route`：要进入的路径，包括查询参数；
- `narrow`（可选）：条目有窄窗口布局，所以 `--shots` 还会按 390 px 宽再截一张；
- `play`（可选）：页面渲染后要做的事，使用 `src/dev/states/play.ts` 中的辅助函数（查找、点击、悬停、输入、发送消息并等待轮次结束、跳转、等待）；用应用的文案（`p.t("key")`）指代元素，不要写英文字面量，这样 play 在两种语言下都能执行。`src/dev/states/entries/other-tab.ts` 模拟浏览器的另一个标签页：它修改存储中的项目，并通过 `storage` 事件通知本标签页，和真实的第二个标签页一样（项目在别处被保存、删除或创建）；
- `keys`：它显示的主要 i18n key，来自 `src/i18n/locales/en.ts`；
- `landmark`（可选）：没有 play 的场景加载完成的标志，代替 `keys` 中的任意一个：一个 i18n key，或者一个自定义检查（`(p) => …`），用于判断主区域之外的东西，比如侧栏；当 `keys` 都是通用词或被多个子状态共用时，应当提供它；
- `subStates`（可选）：每个子状态有 `id`（即 URL 中的 `mockVariant`）、`title`，以及自己的 `presets`（叠加在条目的 preset 上）、`account`、`route`、`landmark` 和 `play`（各自替换条目的对应项；用 `play.ts` 中的 `NO_PLAY` 可以只显示子状态的路由，不执行条目的 play）。

规则：一个展示一个条目，互斥的变体做成子状态，加载和失败状态不设条目，每个类别最多八个条目（子状态不计）。`src/dev/states/registry.test.ts` 检查 id、类别上限、key 和 preset 是否存在，以及中文文字的风格。mock 还展示不了的数据，靠新增 preset（`src/api/mock/presets.ts` 中 `MOCK_PRESETS` 的一项：修改页面加载时构建的状态以及 mock 服务器的选项）、种子数据或魔法词来补，绝不改应用的组件。

### 覆盖率扫描

“覆盖了每个状态”是靠检查得出的，而不是数出来的：`task web:states`（`web/scripts/states.mjs`）在一个空闲端口上以 mock 后端启动 Vite 开发服务器，用 Playwright 分别以英文和中文执行每个条目和子状态，并收集每个场景渲染过的 i18n key（即上面的 `rendered()`）。然后它在全局开关的作用下，用英文再执行一遍：

- 除登录相关外的所有查询失败，每个条目一次（页面本身加载不出来）；再额外放过项目列表，每个条目的每个路由一次（各页面自己的部分失败）；所有查询都失败，一次（应用连不上服务器）；
- 变更失败（`unavailable`），针对每个 play 发起过变更的场景，从开始持续到第一次变更之后片刻；
- 所有调用挂起，每个条目一次，用于加载状态；
- 打开开发者模式，每个会话路由一次，没有会话路由的条目各一次。

play 在英文或中文下失败，扫描就失败；在制造失败的开关下，大多数 play 会提前停止，这在预期之中。随后它把收集到的 key 与 `src/i18n/locales/en.ts` 中的全部 key 对比（同一个复数的各种形式算一个 key），写出 `.tmp/states/coverage.md` 和 `coverage.json`：各项计数、按命名空间列出的未渲染 key、每个 key 由哪些场景渲染，以及遇到的页面错误。任何场景都渲染不出来的 key 放进 `src/dev/states/coverage-allowlist.ts`，按原因分组（只有真实服务器或竞态才会出现、服务器不会发送的枚举值、由浏览器决定、只有屏幕阅读器能读到、等待状态、没有 play 去做的操作失败、mock 尚未持有的数据，或某个场景摆出来让人逐个打开看的文字，例如 Ledger 抽屉的各种快照错误：每种一个会话，没有 play 去打开它们）。以下情况扫描失败：某个 key 既没被渲染也不在允许列表里；允许列表中的 key 实际上被渲染了；允许列表里写了文案目录中没有的 key。

```sh
task web:states                     # the whole scan, about nine minutes with 12 cores
task web:states -- --only devices.  # the entries whose id starts so; no verdict on the catalog
task web:states -- --shard 1/2      # half the entries; then --shard 2/2, and --merge 2 judges both
task web:states -- --shots          # also screenshots, into .tmp/states/shots/
task web:states -- --jobs 6         # fewer browser pages at once (default: the cores, at most 12)
```

`--shots` 在每个场景完成后截下页面，浅色和深色各一张（`<entry>[.<sub-state>].<language>.<light|dark>.png`），标记了 `narrow` 的条目再加一张 390 px 宽的（`….narrow.png`）。浏览器会获得复制类 play 所需的剪贴板权限。

Playwright 不是 Web UI 的依赖。脚本依次尝试 `PLAYWRIGHT_MODULE` 指定的包、工作区 `node_modules` 里的包、主检出目录下的 `.tmp/node_modules/playwright`（在那里用 `npm i --prefix .tmp playwright` 安装，再用 `npx --prefix .tmp playwright install chromium` 安装 Chromium）。

### 不进入生产构建

`VITE_CIRCUS_BACKEND` 在构建产物里是常量（由 `vite.config.ts` 定义，且只接受 `mock` 和 `server`），`src/api/backend.ts` 在一个分支里用动态 `import()` 加载 mock，而服务器构建会把这个分支当作死代码删掉，所以服务器构建不会产出 mock 的 chunk。面板只从 mock 的入口（`src/api/mock/index.ts`）加载。mock 入口和面板各留有一个哨兵字符串（`__circus_mock__`、`__circus_states__`）；`src/test/production-build.test.ts`（`npm -w @circus/web run test` 的一部分）以服务器模式构建 UI，只要有产出文件包含哨兵字符串，或包含 `brave-otter`、`eric@example.com` 这类演示名称，测试就失败。
