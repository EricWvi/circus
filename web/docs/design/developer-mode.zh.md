# 开发者模式

[English](developer-mode.md) | 中文

属于[设计规则](../design.zh.md)。

开发者模式是每个用户自己的设置（设置 → 账号；`User.developerMode`）。打开后，Web UI 会显示内部细节：对开发 circus 的人有用，对其他人没有意义。凡是只有开发者模式才显示的内容，都通过同一个组件 `DevOnly`（[src/components/dev-only.tsx](../../src/components/dev-only.tsx)），这样 `grep DevOnly` 就能找到全部，mock 也能给它们加上标记。

## 哪些内容属于开发者模式

内部细节：说的是 circus、它的 worker 或 agent 的 CLI 内部怎样工作，而不是用户能处理的事。

- **原始消息**：worker、Claude Code 或 Codex 自己写的英文原话，包括失败回合的消息（以及这一轮后续的失败行，比如 transcript 保存失败之后又修复失败：普通用户只看到一行）、无法开始的回合的消息、回合继续时某一步失败的消息、Codex 重试的错误的消息、agent 启动失败或回合失败的通知背后的错误（「查看错误」），以及权限模式、模型、速度或推理强度与所选的不一致时 CLI 给出的原因。
- **地址和路径**：准备会话的工作目录时的仓库和路径，以及记录工作目录如何准备好的那一行。
- **耗时和缓存用量**：准备工作目录已经用了多久、每次 API 请求的缓存行、每次保活尝试，以及每个 Codex 回合的用量行。

用户能处理的原因不属于内部细节：它会用 UI 自己的话、以各种界面语言告诉所有人。失败或无法开始的回合的错误带 code 时（见 [docs/wire/turns.zh.md](../../../docs/wire/turns.zh.md#worker-事件载荷) 中的 ERROR），所有人都会看到原因（“无法开始这一轮：运行此会话的工作节点没有安装 Codex。”“这一轮因错误而结束：提供方的额度已用完，请等它重置，或切换模型。”），只有它的原始消息仅在开发者模式下显示。没有 code 时，所有人看到的是“这一轮因错误而结束”或“无法开始这一轮”，开发者模式再补上消息。回合继续时某一步失败也是这样：它那一行安静的提示按 code 用 UI 的话说明（“没能向你请求批准，这次工具调用已被拒绝。”），没有 code 时说“出了一个错误，这一轮继续。”，开发者模式在这句话之后补上 worker 的消息。

## 组件

`DevOnly` 只在已登录用户打开了开发者模式时渲染它的子元素。它自己读取这个设置。

- **行内**（`<DevOnly>…</DevOnly>`）：句子中的一段，渲染为 `span`。细节是独立的元素，从不写进句子的文字里，这样去掉它之后句子读起来不变。
- **块**（`<DevOnly block className="-mt-4">…</DevOnly>`）：整行或整张卡片，渲染为 `div`。这一行自己的布局 class 写在 `DevOnly` 上，因为在对话的列里它就是这一行。

开发者模式补充的句子，先是所有人都看到的句子，再是一个 `DevOnly`，里面是细节和它的分隔符，来自 `common`：子句之后用 `detailAfterClause`（英文是 ": {{detail}}"，中文是 "：{{detail}}"，中文冒号两边没有空格），完整的句子之后用 `detailAfterSentence`（英文在句号后加一个空格，中文什么都不加）：

```tsx
<span>
  {t("session.turnFailed")}
  {message && <DevOnly>{t("common.detailAfterClause", { detail: message })}</DevOnly>}
</span>
```

只做判断、不渲染内容的代码（要不要算出请求行、计时器要不要走、对话要不要保留“工作目录已准备好”那一行）读取 `useDeveloperMode()`（[src/hooks/use-developer-mode.ts](../../src/hooks/use-developer-mode.ts)）。开发者模式带来的不属于内容的变化保持原样：始终显示消息操作（`AlwaysShowMessageActions`）是行为，不是文字。

## mock 里的标记

在 mock 构建中（`VITE_CIRCUS_BACKEND=mock`），仅开发者可见的内容会被标记出来，评审 UI 的人一眼就能看到普通用户看不到什么。`MARK_DEV_ONLY` 就是这个构建期常量：server 构建里没有任何标记，内容看起来和不加标记时完全一样。

标记是一层不显眼的紫色底色，这个色相没有哪种状态在用（红色表示错误，琥珀色和绿色是上下文圆环的档位），以 `--dev-only` 定义在 [src/index.css](../../src/index.css) 中其他颜色旁边：

| 主题 | `--dev-only` |
| --- | --- |
| 亮色 | `oklch(0.965 0.028 300)` |
| 暗色 | `oklch(0.26 0.045 300)` |

- **行内**：只在文字背后着色，2px 圆角。底色不向外延伸：一行里的行内背景和文字按顺序绘制，向左延伸的底色会盖住前面文字的末尾。其他东西也都不变：比如 `box-decoration-break: clone` 能让换行片段的每一行各自带圆角，但会改变文字换行的位置。
- **块**：整行背后同样的底色，用阴影向四周延伸 3px。块的背景在所有文字之前绘制，所以阴影不会盖住周围的行。

标记不占位置：没有内边距、边框或外边距，阴影画在盒子外面，不会移动任何东西，所以标记开或关，没有东西会改变位置或尺寸。文字保留自己的颜色：浅灰文字在亮色底色上仍然清晰（约 4.4:1），暗色底色上各种文字颜色都清晰。

## 检查

- `src/components/dev-only.test.tsx`：开发者模式之外什么都不显示，行内和块两种形式，只有设置了 `MARK_DEV_ONLY` 才着色。
- 在浏览器里用 mock：分别在开发者模式打开和关闭时（`mockDev=1`、`mockDev=0`）打开一个场景，比如 `/?mockState=chat.turns&mockVariant=causes&mockDev=1`（失败或无法开始的回合说明的每种原因）、`…&mockVariant=stepErrors`（回合继续时失败的事）或 `…&mockVariant=codexRetry`（Codex 重试的错误）。关闭时没有任何着色，也不显示原始消息；打开时只有仅开发者可见的部分着色。
- 没有东西移动：用 `boundingBox()` 测量每个 `[data-dev-only]` 元素和它周围的行，然后在页面里去掉这些元素上的标记 class（`bg-dev-only` 和阴影），再测一次。盒子完全一样。
- 在亮色和暗色、英文和中文下看一遍：标记要不声张地表明“仅开发者可见”，不能看起来像警告或选中状态。
